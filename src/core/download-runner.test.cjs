// download-runner.test.cjs — 下载执行器测试（离线；取流与传输层均注入假实现）。
// 覆盖：建任务 + 命名落盘、明文下载完成（文件/NFO/校验）、
// 暂停/续传（Range 从 offset 起，不重下前缀）、取消清理、
// ByteVC2 降级与无档可降、失败重试计数、崩溃后孤儿恢复、
// contentKey-only 与 HLS 拒绝、并发槽位。
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createDownloadTaskStore } = require('./download-task-store');
const { createDownloadRunner, META_FILE } = require('./download-runner');
const codecCapability = require('./codec-capability');
const { createDownloadTemporary } = require('./download-temporary');
const { buildDownloadPath } = require('./download-naming');

const SERIES = '7503745441910017049';
const VID = '7503780574541122622';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-download-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStore(t, dir) {
  const store = createDownloadTaskStore({ userDataDir: dir });
  store.load();
  t.after(() => codecCapability.reset());
  return store;
}

// 100 字节测试文件：每字节值 = 位置 % 251，便于校验内容正确。
function testFileBytes(total = 100) {
  const buffer = Buffer.alloc(total);
  for (let i = 0; i < total; i++) buffer[i] = i % 251;
  return buffer;
}

// Range 感知的假 HTTP 传输：按 Range 头返回 206 + content-range，
// 否则 200 全量；body 是 web ReadableStream（逐块吐）。
function rangeFetch(data, { chunkSize = 30, delayMs = 0 } = {}) {
  const calls = [];
  const fetchImpl = async (url, { headers = {}, signal } = {}) => {
    const range = headers.Range || headers.range;
    let start = 0;
    let status = 200;
    if (typeof range === 'string') {
      const match = /^bytes=(\d+)-/.exec(range);
      if (match) { start = Number(match[1]); status = 206; }
    }
    calls.push({ url, range: range || null, status, start });
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ERR_CANCELED' });
    const slice = data.subarray(start);
    const stream = new ReadableStream({
      async start(controller) {
        for (let offset = 0; offset < slice.length; offset += chunkSize) {
          if (signal?.aborted) { controller.error(Object.assign(new Error('aborted'), { code: 'ERR_CANCELED' })); return; }
          if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
          controller.enqueue(slice.subarray(offset, Math.min(slice.length, offset + chunkSize)));
        }
        controller.close();
      },
    });
    return {
      status,
      headers: {
        get(name) {
          const lower = String(name).toLowerCase();
          if (lower === 'content-range') return status === 206 ? `bytes ${start}-${data.length - 1}/${data.length}` : null;
          if (lower === 'content-length') return String(data.length);
          return null;
        },
      },
      body: stream,
    };
  };
  return { fetchImpl, calls };
}

function plainResolve(overrides = {}) {
  return async () => ({
    url: 'https://cdn.example.test/v.mp4',
    codec: 'h264',
    qualities: ['1080p', '720p'],
    defaultQuality: '1080p',
    fallbackChain: ['1080p', '720p', 'auto'],
    contentKey: null,
    spadeA: null,
    source: 'test',
    channel: 'test',
    ...overrides,
  });
}

function makeRunner(t, { store, dir, resolve, fetchImpl, streaming, maxConcurrent = 3 } = {}) {
  const runnerStore = store || makeStore(t, dir);
  return createDownloadRunner({
    store: runnerStore,
    userDataDir: dir,
    downloadDir: path.join(dir, 'downloads'),
    resolveStream: resolve || plainResolve(),
    fetchImpl: fetchImpl || rangeFetch(testFileBytes()).fetchImpl,
    streaming,
    ...(maxConcurrent !== undefined ? {} : {}),
  });
}

async function waitFor(t, predicate, { timeoutMs = 5000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
}

test('建任务：命名模板落盘路径 + 同剧同集复用 + 参数校验', async (t) => {
  const dir = tempDir(t);
  const store = makeStore(t, dir);
  const runner = makeRunner(t, { store, dir });
  const { task, created } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 3,
    episodeTitle: '第三集', episodeCount: 78,
  });
  assert.equal(created, true);
  assert.ok(['pending', 'downloading'].includes(task.status), task.status);
  assert.equal(task.savePath, path.join(dir, 'downloads', '剧名', '03 - 第三集.mp4'));
  const again = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 3, episodeTitle: '第三集',
  });
  assert.equal(again.created, false);
  assert.equal(again.task.id, task.id);
  assert.throws(() => runner.create({ seriesId: SERIES, vid: VID, vidIndex: 0 }), /vidIndex/);
  assert.throws(() => runner.create({ seriesId: SERIES, vid: 'abc', vidIndex: 1 }), /vid/);
  assert.throws(() => runner.create({ seriesId: SERIES, vid: VID, vidIndex: 1, quality: '4k' }), /清晰度/);
  // 清理：后台泵可能已开始下载，取消它
  await runner.cancel(task.id).catch(() => {});
});

test('明文下载完成：文件内容正确 + NFO 同层 + 任务 verified + sha256', async (t) => {
  const dir = tempDir(t);
  const data = testFileBytes(100);
  const { fetchImpl } = rangeFetch(data);
  const runner = makeRunner(t, { dir, fetchImpl });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 1,
    episodeTitle: '第一集', episodeCount: 10,
  });
  const done = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && (view.status === 'completed' || view.status === 'failed') ? view : null;
  });
  assert.equal(done.status, 'completed', done.error || '');
  assert.equal(done.verified, true);
  assert.equal(done.downloadedBytes, 100);
  assert.equal(done.totalBytes, 100);
  const finalPath = path.join(dir, 'downloads', '剧名', '01 - 第一集.mp4');
  assert.deepEqual(fs.readFileSync(finalPath), data);
  const nfo = fs.readFileSync(path.join(dir, 'downloads', '剧名', '01 - 第一集.nfo'), 'utf8');
  assert.match(nfo, /<title>第一集<\/title>/);
  assert.match(nfo, /<showtitle>剧名<\/showtitle>/);
  const storeTask = runner.list()[0];
  assert.equal(storeTask.verified, true);
  // 临时目录已清掉，下载目录里只有成品 + NFO
  const leftovers = fs.readdirSync(path.join(dir, 'downloads', '剧名'))
    .filter(name => name.startsWith('.hongguo-download-'));
  assert.equal(leftovers.length, 0);
});

test('暂停/续传：中途暂停留 .part，恢复时 Range 从 offset 起、不重下前缀', async (t) => {
  const dir = tempDir(t);
  const data = testFileBytes(120);
  const { fetchImpl, calls } = rangeFetch(data, { chunkSize: 10, delayMs: 15 });
  const runner = makeRunner(t, { dir, fetchImpl });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 2,
    episodeTitle: '第二集', episodeCount: 10,
  });
  // 等它下出一些字节再暂停
  await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && view.downloadedBytes > 0 && view.downloadedBytes < 120 ? view : null;
  });
  const paused = await runner.pause(task.id);
  assert.equal(paused.status, 'stopped');
  assert.ok(paused.downloadedBytes > 0 && paused.downloadedBytes < 120);
  // .part 续传文件在 userData/download-resume 下，前缀字节数 == 已下载
  const resumeDir = path.join(dir, 'download-resume');
  const parts = fs.readdirSync(resumeDir);
  assert.equal(parts.length, 1);
  const partSize = fs.statSync(path.join(resumeDir, parts[0])).size;
  assert.equal(partSize, paused.downloadedBytes);
  // 恢复：第二次 fetch 必须带 Range 且起点 == 已下载字节
  const resumed = await runner.resume(task.id);
  assert.equal(resumed.started, true);
  assert.equal(resumed.status, 'downloading');
  const done = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && (view.status === 'completed' || view.status === 'failed') ? view : null;
  });
  assert.equal(done.status, 'completed', done.error || '');
  const ranged = calls.filter(call => call.range);
  assert.ok(ranged.length >= 1, '恢复时应发 Range 请求');
  assert.equal(ranged[0].start, paused.downloadedBytes);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'downloads', '剧名', '02 - 第二集.mp4')), data);
});

test('取消：任务从表里移除、.part 删除、成品不存在', async (t) => {
  const dir = tempDir(t);
  const data = testFileBytes(120);
  const { fetchImpl } = rangeFetch(data, { chunkSize: 10, delayMs: 15 });
  const runner = makeRunner(t, { dir, fetchImpl });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 4, episodeTitle: '第四集',
  });
  await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && view.downloadedBytes > 0 ? view : null;
  });
  const removed = await runner.cancel(task.id);
  assert.equal(removed.removed, true);
  assert.equal(runner.get(task.id), null);
  assert.equal(runner.list().length, 0);
  const resumeDir = path.join(dir, 'download-resume');
  assert.equal(fs.existsSync(resumeDir) ? fs.readdirSync(resumeDir).length : 0, 0);
  assert.equal(fs.existsSync(path.join(dir, 'downloads', '剧名', '04 - 第四集.mp4')), false);
});

test('ByteVC2：无 librempeg 时沿 fallbackChain 降档重取；无档可降则任务失败并明说', async (t) => {
  const dir = tempDir(t);
  codecCapability.setLibrempegAvailable(false);
  const data = testFileBytes(50);
  const { fetchImpl } = rangeFetch(data);
  let qualities = [];
  const resolve = async ({ quality }) => {
    qualities.push(quality);
    if (quality === '720p') {
      return { url: 'https://cdn.example.test/v720.mp4', codec: 'h264', qualities: ['1080p', '720p'], defaultQuality: '720p', fallbackChain: ['1080p', '720p', 'auto'], contentKey: null, spadeA: null, source: 'test', channel: 'test' };
    }
    return { url: 'https://cdn.example.test/v1080.mp4', codec: 'bytevc2', qualities: ['1080p', '720p'], defaultQuality: '1080p', fallbackChain: ['1080p', '720p', 'auto'], contentKey: null, spadeA: 'spade', source: 'test', channel: 'test' };
  };
  const runner = makeRunner(t, { dir, resolve, fetchImpl });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 5, episodeTitle: '第五集',
  });
  const done = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && (view.status === 'completed' || view.status === 'failed') ? view : null;
  });
  assert.equal(done.status, 'completed', done.error || '');
  assert.deepEqual(qualities, ['auto', '1080p', '720p']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'downloads', '剧名', '5 - 第五集.mp4')), data);

  // 无档可降：每一档都是 bytevc2
  const dir2 = tempDir(t);
  const resolveAllBytevc2 = async () => ({
    url: 'https://cdn.example.test/v.mp4', codec: 'bytevc2', qualities: ['1080p'],
    defaultQuality: '1080p', fallbackChain: ['1080p', 'auto'],
    contentKey: null, spadeA: 'spade', source: 'test', channel: 'test',
  });
  const runner2 = makeRunner(t, { dir: dir2, resolve: resolveAllBytevc2, fetchImpl });
  const second = runner2.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 6, episodeTitle: '第六集',
  });
  const failed = await waitFor(t, () => {
    const view = runner2.get(second.task.id);
    return view && view.status === 'failed' ? view : null;
  });
  assert.match(failed.error, /ByteVC2/);
  assert.match(failed.error, /无可降级画质/);
});

test('ByteVC2：有 librempeg 时不降档（旧行为保留）', async (t) => {
  const dir = tempDir(t);
  codecCapability.setLibrempegAvailable(true);
  const data = testFileBytes(40);
  const { fetchImpl } = rangeFetch(data);
  let qualities = [];
  const resolve = async ({ quality }) => {
    qualities.push(quality);
    return { url: 'https://cdn.example.test/v.mp4', codec: 'bytevc2', qualities: ['1080p'], defaultQuality: '1080p', fallbackChain: ['1080p', 'auto'], contentKey: null, spadeA: 'spade', source: 'test', channel: 'test' };
  };
  // bytevc2 + 有 librempeg → 流式路径：注入假流式适配器
  const streaming = {
    isStreamingEligible: () => true,
    tryCreateStreamingPlan: async () => ({ plan: { size: 40 }, error: null }),
    serveRange: async (plan, request) => {
      const range = request.headers.get('range');
      const start = range ? Number(/^bytes=(\d+)-/.exec(range)[1]) : 0;
      const slice = data.subarray(start);
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(slice); controller.close(); },
      }), { status: start > 0 ? 206 : 200 });
    },
  };
  const runner = makeRunner(t, { dir, resolve, fetchImpl, streaming });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 7, episodeTitle: '第七集',
  });
  const done = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && (view.status === 'completed' || view.status === 'failed') ? view : null;
  });
  assert.equal(done.status, 'completed', done.error || '');
  assert.deepEqual(qualities, ['auto']); // 未降档
  assert.deepEqual(fs.readFileSync(path.join(dir, 'downloads', '剧名', '7 - 第七集.mp4')), data);
});

test('失败重试：取流 500 → failed；resume 重试计数 +1；超上限抛错', async (t) => {
  const dir = tempDir(t);
  const store = makeStore(t, dir);
  const runner = makeRunner(t, { store, dir, resolve: async () => { throw new Error('上游 500'); } });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 8, episodeTitle: '第八集',
  });
  const failed = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && view.status === 'failed' ? view : null;
  });
  assert.match(failed.error, /上游 500/);
  assert.equal(failed.retries, 0);
  // 默认 maxRetries=3：重试 3 次后第 4 次 resume 抛 MAX_RETRIES_EXCEEDED
  for (let attempt = 1; attempt <= 3; attempt++) {
    await runner.resume(task.id);
    const again = await waitFor(t, () => {
      const view = runner.get(task.id);
      return view && view.status === 'failed' && view.retries === attempt ? view : null;
    });
    assert.equal(again.retries, attempt);
  }
  await assert.rejects(runner.resume(task.id), (error) => error.code === 'MAX_RETRIES_EXCEEDED');
});

test('contentKey-only 与 HLS：不产出播不了的文件，直接失败并明说', async (t) => {
  const dir = tempDir(t);
  const { fetchImpl } = rangeFetch(testFileBytes(10));
  const runner = makeRunner(t, {
    dir, fetchImpl,
    resolve: plainResolve({ contentKey: 'deadbeef', spadeA: null }),
  });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 9, episodeTitle: '第九集',
  });
  const failed = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && view.status === 'failed' ? view : null;
  });
  assert.match(failed.error, /整集解密/);
  assert.equal(fs.existsSync(path.join(dir, 'downloads', '剧名', '9 - 第九集.mp4')), false);

  const dir2 = tempDir(t);
  const runner2 = makeRunner(t, {
    dir: dir2, fetchImpl,
    resolve: plainResolve({ url: 'https://cdn.example.test/v.m3u8' }),
  });
  const second = runner2.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 10, episodeTitle: '第十集',
  });
  const failed2 = await waitFor(t, () => {
    const view = runner2.get(second.task.id);
    return view && view.status === 'failed' ? view : null;
  });
  assert.match(failed2.error, /HLS/);
});

test('并发槽位：maxConcurrent=1 时第二个任务排队，等第一个完成才开始', async (t) => {
  const dir = tempDir(t);
  const store = createDownloadTaskStore({ userDataDir: dir, maxConcurrent: 1 });
  store.load();
  const data = testFileBytes(60);
  const { fetchImpl } = rangeFetch(data, { chunkSize: 10, delayMs: 10 });
  const runner = makeRunner(t, { store, dir, fetchImpl });
  const first = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 11, episodeTitle: '第十一集',
  });
  const second = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: '7503780574541122623', vidIndex: 12, episodeTitle: '第十二集',
  });
  // 第一个完成前，第二个必须是 pending 且 0 字节
  await waitFor(t, () => {
    const view = runner.get(first.task.id);
    return view && view.downloadedBytes > 0 ? view : null;
  });
  const queued = runner.get(second.task.id);
  assert.equal(queued.status, 'pending');
  assert.equal(queued.downloadedBytes, 0);
  const done = await waitFor(t, () => {
    const view = runner.get(second.task.id);
    return view && view.status === 'completed' ? view : null;
  });
  assert.equal(done.status, 'completed');
  assert.equal(runner.get(first.task.id).status, 'completed');
});

test('崩溃后孤儿恢复：临时目录还在、.part 丢了，凭记录找回已收字节再续传', async (t) => {
  const dir = tempDir(t);
  const store = makeStore(t, dir);
  const downloadDir = path.join(dir, 'downloads');
  const finalPath = buildDownloadPath({
    downloadDir, seriesTitle: '剧名', vidIndex: 13, episodeTitle: '第十三集', episodeCount: 20,
  });
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  // 1) 直接建一个临时会话，写 50 字节已收内容，模拟“进程被杀”（只关句柄，不清理）
  const task = store.createTask({
    seriesId: SERIES, vidIndex: 13, title: '第十三集', seriesTitle: '剧名',
    savePath: finalPath, quality: 'auto',
  });
  const owner = { taskId: task.id, seriesId: SERIES, vid: VID, vidIndex: 13, savePath: finalPath };
  let record = null;
  const session = await createDownloadTemporary(path.dirname(finalPath), {
    owner,
    onChange: (next) => { record = next; },
  });
  await session.reserveOutput();
  // 与 runner 一致：reserve 后先截掉 1 字节占位，再写已收内容
  fs.truncateSync(session.output, 0);
  const fd = fs.openSync(session.output, 'a');
  const data = testFileBytes(100);
  fs.writeSync(fd, data.subarray(0, 50));
  fs.closeSync(fd);
  await session.close(); // 只关句柄，不 cleanup：临时目录与记录都留在磁盘上
  assert.ok(record && record.files['decoded.mp4']);

  // 2) store 侧模拟崩溃：任务 downloading + 50 字节已收，load() 打回 queued
  store.tryStart(task.id);
  store.reportProgress(task.id, 50, 100);
  store.flush(); // 进度落盘是 1 秒节流的，崩溃模拟前须先 flush，否则 load 读不到
  const reloaded = store.load();
  const crashed = reloaded.find(entry => entry.id === task.id);
  assert.equal(crashed.state, 'queued');
  assert.equal(crashed.downloadedBytes, 50);

  // 3) meta sidecar 写进 tempRecord（runner 正常运行时由 onChange 写）
  const meta = {
    [task.id]: {
      vid: VID, seriesId: SERIES, episodeTitle: '第十三集',
      downloadDir, episodeCount: 20, contentType: '1004',
      finalPath, tempRecord: record,
    },
  };
  fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({ version: 1, meta }));

  // 4) 新 runner：孤儿恢复应把 50 字节找回成 .part
  const { fetchImpl, calls } = rangeFetch(data, { chunkSize: 10 });
  const runner = makeRunner(t, { store, dir, fetchImpl });
  const recovered = runner.recoverOrphanFromTemp(task.id);
  assert.ok(recovered, '应找回孤儿临时文件');
  assert.equal(recovered.offset, 50);
  assert.equal(recovered.total, 100);

  // 5) resume：从 50 起续传，最终文件 100 字节完整
  await runner.resume(task.id);
  const done = await waitFor(t, () => {
    const view = runner.get(task.id);
    return view && (view.status === 'completed' || view.status === 'failed') ? view : null;
  });
  assert.equal(done.status, 'completed', done.error || '');
  const ranged = calls.filter(call => call.range);
  assert.ok(ranged.length >= 1);
  assert.equal(ranged[0].start, 50);
  assert.deepEqual(fs.readFileSync(finalPath), data);
});

test('list 带实时统计：速度与剩余时间在下载中有值', async (t) => {
  const dir = tempDir(t);
  const data = testFileBytes(200);
  const { fetchImpl } = rangeFetch(data, { chunkSize: 10, delayMs: 20 });
  const runner = makeRunner(t, { dir, fetchImpl });
  const { task } = runner.create({
    seriesId: SERIES, seriesTitle: '剧名', vid: VID, vidIndex: 14, episodeTitle: '第十四集',
  });
  const view = await waitFor(t, () => {
    const entry = runner.list().find(item => item.id === task.id);
    return entry && entry.status === 'downloading' && entry.downloadedBytes > 0 ? entry : null;
  });
  assert.equal(view.status, 'downloading');
  assert.ok(view.downloadedBytes > 0);
  assert.ok(view.totalBytes === 200);
  assert.ok(view.progress >= 0 && view.progress < 100);
  assert.equal(typeof view.speedBytesPerSec, 'number');
  await runner.cancel(task.id);
});
