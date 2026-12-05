// Phase 3（2-4 下载任务本地化）：download-task-store + 临时目录接入 + 校验标记。
// 只测本 phase 的新代码，不跑全量。跑法：node --test src/native/download-task-store.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDownloadTaskStore } = require('./download-task-store');
const { createDownloadTemporary } = require('./download-temporary');
const { markDownloadVerified } = require('./download-quality');

const SHA256 = 'a'.repeat(64);

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-task-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: createDownloadTaskStore({ userDataDir: root, ...options }) };
}

const episode = (seriesId = '100', vidIndex = 1) => ({ seriesId, vidIndex, title: `第${vidIndex}集`, seriesTitle: '测试剧' });

test('同剧同集复用运行中任务；完成后再次下载建新任务', t => {
  const { store } = fixture(t);
  const first = store.getOrCreateTask(episode());
  assert.equal(first.state, 'queued');
  assert.equal(store.getOrCreateTask(episode()).id, first.id, 'queued 复用');
  store.tryStart(first.id);
  assert.equal(store.getOrCreateTask(episode()).id, first.id, 'downloading 复用');
  assert.equal(store.listTasks().length, 1);
  store.pauseTask(first.id);
  assert.equal(store.getOrCreateTask(episode()).id, first.id, 'paused 复用');
  store.resumeTask(first.id);
  store.completeTask(first.id, { checksum: SHA256 });
  const second = store.getOrCreateTask(episode());
  assert.notEqual(second.id, first.id, 'completed 后不再复用');
  assert.equal(store.listTasks().length, 2);
  assert.notEqual(store.getOrCreateTask(episode('100', 2)).id, first.id, '不同集不同任务');
});

test('新建同集运行中任务抛 DUPLICATE_ACTIVE_TASK', t => {
  const { store } = fixture(t);
  store.createTask(episode());
  assert.throws(() => store.createTask(episode()), error => error.code === 'DUPLICATE_ACTIVE_TASK');
});

test('CAS：合法转移通过，非法转移抛 INVALID_TRANSITION', t => {
  const { store } = fixture(t);
  const task = store.createTask(episode());
  assert.throws(() => store.transitionTo(task.id, 'completed'), error => error.code === 'INVALID_TRANSITION');
  assert.throws(() => store.transitionTo(task.id, 'verified'), error => error.code === 'INVALID_TRANSITION');
  assert.throws(() => store.transitionTo(task.id, 'failed'), error => error.code === 'INVALID_TRANSITION');
  assert.throws(() => store.transitionTo(task.id, '不存在的状态'), /未知下载任务状态/);
  assert.equal(store.compareAndTransition(task.id, 'downloading', 'paused'), false, '期望状态不符返回 false 不抛错');
  assert.equal(store.compareAndTransition(task.id, 'queued', 'paused'), true);
  assert.equal(store.getTask(task.id).state, 'paused');
  assert.throws(() => store.transitionTo(task.id, 'completed'), error => error.code === 'INVALID_TRANSITION');
  assert.throws(() => store.transitionTo(task.id, 'failed'), error => error.code === 'INVALID_TRANSITION');
  store.transitionTo(task.id, 'downloading');
  store.completeTask(task.id, { checksum: SHA256 });
  assert.throws(() => store.transitionTo(task.id, 'downloading'), error => error.code === 'INVALID_TRANSITION');
  store.verifyTask(task.id, { checksum: SHA256 });
  assert.equal(store.getTask(task.id).state, 'verified');
  assert.throws(() => store.transitionTo(task.id, 'queued'), error => error.code === 'INVALID_TRANSITION');
  assert.throws(() => store.transitionTo('不存在的 id', 'paused'), error => error.code === 'TASK_NOT_FOUND');
});

test('按集并发上限：拿不到槽位返回 null，完成一个放行一个', t => {
  const { store } = fixture(t, { maxConcurrent: 2 });
  const [a, b, c] = [1, 2, 3].map(index => store.createTask(episode('100', index)));
  assert.ok(store.tryStart(a.id));
  assert.ok(store.tryStart(b.id));
  assert.equal(store.activeDownloadCount(), 2);
  assert.equal(store.canStart(), false);
  assert.equal(store.tryStart(c.id), null, '槽位满了不抛错，返回 null');
  assert.equal(store.getTask(c.id).state, 'queued');
  store.completeTask(a.id, { checksum: SHA256 });
  assert.equal(store.canStart(), true);
  assert.ok(store.tryStart(c.id));
  assert.equal(store.getTask(c.id).state, 'downloading');
});

test('断点续传：进度与字节数只增不减，暂停后保留续传起点', t => {
  const { store } = fixture(t);
  const task = store.createTask(episode());
  assert.throws(() => store.reportProgress(task.id, 10, 100), /只有下载中的任务能更新进度/);
  store.tryStart(task.id);
  let updated = store.reportProgress(task.id, 500, 1000);
  assert.equal(updated.progress, 50);
  assert.equal(updated.downloadedBytes, 500);
  updated = store.reportProgress(task.id, 400, 1000);
  assert.equal(updated.downloadedBytes, 500, '回退的字节数忽略');
  updated = store.reportProgress(task.id, 1500, 1000);
  assert.equal(updated.progress, 99, '下载中进度钳制在 99');
  store.pauseTask(task.id);
  assert.equal(store.getResumeOffset(task.id), 1500);
  assert.equal(store.getResumeOffset(task.id) > 0, true);
  const resumed = store.resumeTask(task.id);
  assert.equal(resumed.state, 'downloading');
  store.reportProgress(task.id, 1500, 1500);
  const done = store.completeTask(task.id, { checksum: SHA256 });
  assert.equal(done.progress, 100);
  assert.equal(done.downloadedBytes, 1500);
  assert.equal(store.getResumeOffset(task.id), 0, '终态任务无续传起点');
});

test('暂停后恢复拿不到槽位时返回 null、保持 paused', t => {
  const { store } = fixture(t, { maxConcurrent: 1 });
  const a = store.createTask(episode('100', 1));
  const b = store.createTask(episode('100', 2));
  store.tryStart(a.id);
  store.tryStart(b.id);
  store.pauseTask(b.id);
  assert.equal(store.resumeTask(b.id), null);
  assert.equal(store.getTask(b.id).state, 'paused');
});

test('失败集单独重试：计数 +1，超上限抛 MAX_RETRIES_EXCEEDED', t => {
  const { store } = fixture(t, { maxRetries: 2 });
  const task = store.createTask(episode());
  assert.throws(() => store.retryTask(task.id), error => error.code === 'INVALID_TRANSITION');
  store.tryStart(task.id);
  const failed = store.failTask(task.id, new Error('网络中断'));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, '网络中断');
  let retried = store.retryTask(task.id);
  assert.equal(retried.state, 'queued');
  assert.equal(retried.retries, 1);
  assert.equal(retried.error, null);
  store.tryStart(task.id);
  store.failTask(task.id, '第二次失败');
  retried = store.retryTask(task.id);
  assert.equal(retried.retries, 2);
  store.tryStart(task.id);
  store.failTask(task.id, '第三次失败');
  assert.throws(() => store.retryTask(task.id), error => error.code === 'MAX_RETRIES_EXCEEDED');
  assert.equal(store.getTask(task.id).state, 'failed');
});

test('心跳超时回收：新鲜的不动，超时的回 queued、字节保留', t => {
  let fakeNow = 10_000;
  const { store } = fixture(t, { staleTimeoutMs: 1000, now: () => fakeNow });
  const task = store.createTask(episode());
  store.tryStart(task.id);
  store.reportProgress(task.id, 700, 1000);
  fakeNow = 10_500;
  assert.deepEqual(store.reclaimStale(), [], '500ms 未超时');
  store.heartbeat(task.id);
  fakeNow = 11_400;
  assert.deepEqual(store.reclaimStale(), [], '心跳后 900ms 未超时');
  fakeNow = 12_500;
  const reclaimed = store.reclaimStale();
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].id, task.id);
  const after = store.getTask(task.id);
  assert.equal(after.state, 'queued');
  assert.equal(after.downloadedBytes, 700, '回收保留已下载字节，可续传');
  assert.equal(store.getResumeOffset(task.id), 700);
});

test('崩溃恢复：load 时把残留 downloading 置回 queued', t => {
  const { root } = fixture(t);
  const first = createDownloadTaskStore({ userDataDir: root });
  const task = first.createTask(episode());
  first.tryStart(task.id);
  first.reportProgress(task.id, 300, 1000);
  first.flush();
  assert.ok(fs.existsSync(path.join(root, 'download-tasks.json')));
  const second = createDownloadTaskStore({ userDataDir: root });
  const loaded = second.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].state, 'queued', '崩溃残留的 downloading 回到 queued');
  assert.equal(loaded[0].downloadedBytes, 300);
  assert.equal(second.getResumeOffset(task.id), 300);
});

test('原子写：落盘是合法 JSON，不留 .tmp；坏文件挪一边、空表起步', t => {
  const { root, store } = fixture(t);
  const task = store.createTask(episode());
  store.flush();
  const file = path.join(root, 'download-tasks.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.tasks[0].id, task.id);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  fs.writeFileSync(file, '{ 不是合法 JSON');
  const reloaded = createDownloadTaskStore({ userDataDir: root });
  assert.deepEqual(reloaded.load(), []);
  assert.ok(reloaded.loadError, '坏文件记在 loadError 上');
  const corrupt = fs.readdirSync(root).find(name => name.startsWith('download-tasks.json.corrupt-'));
  assert.ok(corrupt, '坏文件被挪到一边');
  assert.ok(fs.existsSync(file), '挪走坏文件后写回空表');
});

test('校验：completed → verified 记 checksum；非法校验抛错', t => {
  const { store } = fixture(t);
  const task = store.createTask(episode());
  store.tryStart(task.id);
  assert.throws(() => store.verifyTask(task.id, { checksum: SHA256 }), error => error.code === 'INVALID_TRANSITION');
  store.completeTask(task.id, { checksum: SHA256 });
  assert.throws(() => store.verifyTask(task.id, { checksum: '太短' }), /checksum 必须是 sha256/);
  const verified = store.verifyTask(task.id, { checksum: SHA256, actualQuality: '1080p' });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.checksum, SHA256);
  assert.equal(verified.actualQuality, '1080p');
  assert.throws(() => store.verifyTask(task.id, { checksum: SHA256 }), error => error.code === 'INVALID_TRANSITION');
});

test('DownloadManager 视图映射与 Phase 2 文案对齐', t => {
  const { store } = fixture(t, { maxConcurrent: 10 });
  const rows = {};
  for (const state of ['queued', 'downloading', 'paused', 'completed', 'failed', 'verified']) {
    const task = store.createTask(episode('100', Object.keys(rows).length + 1));
    rows[state] = task;
  }
  store.tryStart(rows.downloading.id);
  store.tryStart(rows.paused.id);
  store.pauseTask(rows.paused.id);
  store.tryStart(rows.completed.id);
  store.completeTask(rows.completed.id, { checksum: SHA256 });
  store.tryStart(rows.failed.id);
  store.failTask(rows.failed.id, 'err');
  store.tryStart(rows.verified.id);
  store.completeTask(rows.verified.id, { checksum: SHA256 });
  store.verifyTask(rows.verified.id, { checksum: SHA256 });
  const view = state => store.toDownloadManagerView(rows[state]);
  assert.equal(view('queued').status, 'pending');
  assert.equal(view('downloading').status, 'downloading');
  assert.equal(view('paused').status, 'stopped');
  assert.equal(view('completed').status, 'completed');
  assert.equal(view('completed').verified, false);
  assert.equal(view('failed').status, 'failed');
  assert.equal(view('verified').status, 'completed');
  assert.equal(view('verified').verified, true, '已校验是 completed + verified:true');
  assert.equal(view('verified').hongguoInfo.series_id, '100');
});

test('取消与删除：运行中可取消，终态只能删除', t => {
  const { store } = fixture(t);
  const a = store.createTask(episode('100', 1));
  const b = store.createTask(episode('100', 2));
  store.tryStart(b.id);
  store.completeTask(b.id, { checksum: SHA256 });
  assert.throws(() => store.cancelTask(b.id), error => error.code === 'INVALID_STATE');
  assert.equal(store.cancelTask(a.id).id, a.id);
  assert.equal(store.getTask(a.id), null);
  assert.equal(store.cancelTask(a.id), null);
  assert.equal(store.removeTask(b.id).id, b.id);
  assert.equal(store.listTasks().length, 0);
});

test('订阅变化：状态转移与进度都通知，可取消订阅', t => {
  const { store } = fixture(t);
  const events = [];
  const unsubscribe = store.onChange(event => events.push(event.type));
  const task = store.createTask(episode());
  store.tryStart(task.id);
  store.reportProgress(task.id, 10, 100);
  unsubscribe();
  store.completeTask(task.id, { checksum: SHA256 });
  assert.deepEqual(events, ['task-created', 'state-changed', 'progress']);
});

test('终态旧任务清理：只清过期的 completed / failed / verified', t => {
  let fakeNow = 1000;
  const { store } = fixture(t, { now: () => fakeNow });
  const a = store.createTask(episode('100', 1));
  store.tryStart(a.id);
  store.completeTask(a.id, { checksum: SHA256 });
  const b = store.createTask(episode('100', 2));
  fakeNow = 1000 + 31 * 24 * 60 * 60 * 1000;
  assert.equal(store.pruneTerminalTasks({ maxAgeMs: 30 * 24 * 60 * 60 * 1000 }), 1);
  assert.equal(store.listTasks().length, 1);
  assert.equal(store.listTasks()[0].id, b.id, 'queued 的不清理');
});

test('临时目录接入 store：建任务、进度、完成；未完成就清理记失败', async t => {
  const { root, store } = fixture(t);
  const owner = { taskId: 'temp-1', seriesId: '100', vid: '11', vidIndex: 1, savePath: path.join(root, 'result.mp4') };
  const temporary = await createDownloadTemporary(root, { owner, taskStore: store });
  try {
    assert.ok(temporary.taskId, '接了 store 就有 taskId');
    const created = store.getTask(temporary.taskId);
    assert.equal(created.state, 'downloading', '建临时目录即开始下载任务');
    assert.equal(created.seriesId, '100');
    assert.equal(created.vidIndex, 1);
    temporary.reportProgress(40, 100);
    assert.equal(store.getTask(temporary.taskId).progress, 40);
    const done = temporary.finishDownload({ checksum: SHA256, actualQuality: '1080p' });
    assert.equal(done.state, 'completed');
    assert.equal(done.progress, 100);
  } finally {
    await temporary.cleanup();
  }
  assert.equal(store.getTask(temporary.taskId).state, 'completed', '已完成再清理不改状态');

  const owner2 = { ...owner, taskId: 'temp-2', vidIndex: 2 };
  const temporary2 = await createDownloadTemporary(root, { owner: owner2, taskStore: store });
  try {
    assert.notEqual(temporary2.taskId, temporary.taskId);
  } finally {
    await temporary2.cleanup();
  }
  assert.equal(store.getTask(temporary2.taskId).state, 'failed', '未完成就清理记为失败');
  assert.match(store.getTask(temporary2.taskId).error, /下载中断/);
});

test('临时目录不接 store 时行为不变：taskId 为 null，任务方法抛错', async t => {
  const { root } = fixture(t);
  const owner = { taskId: 'temp-3', seriesId: '100', vid: '11', vidIndex: 3, savePath: path.join(root, 'result.mp4') };
  const temporary = await createDownloadTemporary(root, { owner });
  try {
    assert.equal(temporary.taskId, null);
    assert.throws(() => temporary.reportProgress(1, 2), /未接入下载任务表/);
    assert.throws(() => temporary.finishDownload({}), /未接入下载任务表/);
  } finally {
    await temporary.cleanup();
  }
  assert.equal(fs.existsSync(temporary.record.directory), false);
});

test('download-quality 的 markDownloadVerified：校验通过才标 verified', t => {
  const { store } = fixture(t);
  assert.throws(() => markDownloadVerified(null, 'x'), /需要下载任务表/);
  const task = store.createTask(episode());
  assert.throws(() => markDownloadVerified(store, task.id, { checksum: SHA256 }),
    error => error.code === 'INVALID_TRANSITION');
  store.tryStart(task.id);
  store.completeTask(task.id, { checksum: SHA256 });
  const verified = markDownloadVerified(store, task.id, { checksum: SHA256, actualQuality: '720p' });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.actualQuality, '720p');
});
