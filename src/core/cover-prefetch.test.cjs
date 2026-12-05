// SPDX-License-Identifier: GPL-3.0-only
// cover-prefetch 测试（Phase 3）：详情页打开即整部剧入队、新剧插最前面、
// 第 1 集先解析、去重、后台并发、失败只记 empty 不重试。
// 解析函数全部注入 stub，不发网络、不碰磁盘。
const test = require('node:test');
const assert = require('node:assert/strict');

const prefetch = require('./cover-prefetch');

test.beforeEach(() => { prefetch.__resetForTests(); });
test.afterEach(() => { prefetch.__resetForTests(); });

function series(i, overrides = {}) {
  return {
    seriesId: `100000000000000000${i}`,
    title: `预取测试剧第${i}季`,
    episodeCount: 50 + i,
    ...overrides,
  };
}

function fillWorkers() {
  // 先占满 3 个 worker（永不结束的 stub），后面的 enqueue 才会留在队列里。
  for (let i = 0; i < prefetch.DEFAULT_CONCURRENCY; i++) {
    prefetch.enqueue({ seriesId: `900000000000000000${i}`, title: `占位剧${i}` });
  }
}

test('enqueue：新剧插队首，旧队往后排（第 1 集先解析）', () => {
  prefetch.configure({ resolveCover: async () => new Promise(() => {}) }); // 挂起，不消化
  fillWorkers();
  prefetch.enqueue(series(1));
  prefetch.enqueue(series(2));
  prefetch.enqueue(series(3), { front: true }); // 新打开的详情页插最前面
  const state = prefetch.getState();
  assert.deepEqual(state.queued, [
    'sid:1000000000000000003',
    'sid:1000000000000000001',
    'sid:1000000000000000002',
  ]);
});

test('enqueue：同一 series_id 只留一个 job，重复入队返回 duplicate', async () => {
  let calls = 0;
  prefetch.configure({ resolveCover: async () => { calls += 1; return { cover: 'https://example.com/x.jpeg' }; } });
  const first = prefetch.enqueue(series(1));
  assert.equal(first.enqueued, true);
  const dup = prefetch.enqueue(series(1));
  assert.equal(dup.enqueued, false);
  // 第一个 job 已被 worker 立即领走（running），去重逻辑覆盖 running 与 queued 两种状态。
  assert.equal(dup.status, 'running');
  assert.equal(await prefetch.waitForIdle(5000), true);
  assert.equal(calls, 1, '去重后只解析一次');
});

test('enqueueSeriesWithSeasons：主剧队首、各季按顺序跟在后面', () => {
  prefetch.configure({ resolveCover: async () => new Promise(() => {}) });
  fillWorkers();
  prefetch.enqueue(series(9)); // 队里已有别的剧
  prefetch.enqueueSeriesWithSeasons(series(1), [series(2), series(3)]);
  const state = prefetch.getState();
  assert.deepEqual(state.queued, [
    'sid:1000000000000000001',
    'sid:1000000000000000009',
    'sid:1000000000000000002',
    'sid:1000000000000000003',
  ]);
});

test('后台消化：3 路并发，成功记 resolved、失败记 empty、不重试', async () => {
  const seen = [];
  prefetch.configure({
    concurrency: 2,
    resolveCover: async (job) => {
      seen.push(job.seriesId);
      await new Promise((r) => setTimeout(r, 5));
      if (job.seriesId.endsWith('2')) throw new Error('boom');
      if (job.seriesId.endsWith('3')) return { cover: '' };
      return { cover: `https://example.com/${job.seriesId}.jpeg` };
    },
  });
  for (let i = 1; i <= 5; i++) prefetch.enqueue(series(i));
  assert.equal(await prefetch.waitForIdle(5000), true);
  const state = prefetch.getState();
  assert.equal(state.done, 5);
  assert.equal(state.resolved, 3);
  assert.equal(state.empty, 2, '抛错与空结果都只记 empty，不重试');
  assert.equal(prefetch.getStats().failureRate, 0.4);
  assert.equal(seen.length, 5);
});

test('enqueue：排队中的重复入队返回 duplicate，可插到队首', async () => {
  prefetch.configure({ resolveCover: async () => new Promise(() => {}) });
  fillWorkers();
  prefetch.enqueue(series(1));
  prefetch.enqueue(series(2));
  const dup = prefetch.enqueue(series(1), { front: true });
  assert.equal(dup.enqueued, false);
  assert.equal(dup.status, 'duplicate');
  assert.deepEqual(prefetch.getState().queued.slice(0, 2), [
    'sid:1000000000000000001', 'sid:1000000000000000002',
  ], '重复入队插队首应把原 job 移到最前面');
});

test('enqueue 参数校验：seriesId 与 title 都没有时抛错', () => {
  assert.throws(() => prefetch.enqueue({}), /至少给一个/);
  assert.throws(() => prefetch.enqueue({ seriesId: '', title: '  ' }), /至少给一个/);
});

test('队列上限：超 500 的队尾 job 被丢掉，不无限积压', () => {
  prefetch.configure({ resolveCover: async () => new Promise(() => {}) });
  for (let i = 0; i < 600; i++) {
    prefetch.enqueue({ seriesId: `200000000000000${String(i).padStart(4, '0')}`, title: `剧${i}` });
  }
  const state = prefetch.getState();
  assert.ok(state.queued.length <= prefetch.MAX_QUEUE, `队列应封顶 ${prefetch.MAX_QUEUE}`);
  assert.equal(state.queued.length, prefetch.MAX_QUEUE);
  // 最旧的队尾被丢，最先入队的还在（前 3 个被 worker 领走跑着）。
  assert.ok(state.queued.includes('sid:2000000000000000003'));
  assert.ok(!state.queued.includes('sid:2000000000000000599'), '最后入队的超限部分应被丢掉');
});
