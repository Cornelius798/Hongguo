// SPDX-License-Identifier: GPL-3.0-only
/**
 * 封面预解析队列（Phase 3）。
 *
 * 触发点（调研报告 §6.3 第 4 条；Emby 服已验证的模式）：
 * 打开剧集详情即把整部剧加进预解析清单——新剧插最前面，第 1 集先解析。
 *
 * 语义说明（别误读）：
 *  - 封面按 series_id 解析（cover-resolver 的缓存键就是 series_id），
 *    一部剧（不管多少集）只有一个封面 job；所谓“第 1 集先解析”是指
 *    新打开的这部剧的封面 job 排在队首——详情页第 1 集卡片最先要图。
 *    各集卡片共用同一张 series 封面（hongguo.js 里每集的 cover 字段
 *    本就是同一张 series_cover 的拷贝）。
 *  - seasons：同剧其它季（不同 series_id）跟在后面按季排队；调用方可
 *    以把 catalog.nextSeason 的结果放进来，不用自己再找一遍季。
 *
 * 行为：
 *  - 去重：同一 series_id 只留一个 job（排队中或进行中都算）；
 *  - 后台跑：enqueue 只入队、立即返回，不阻塞调用方；3 路并发慢慢消化，
 *    失败只记 empty，不重试、不掀重试风暴（15 秒失败缓存已在 resolver 里）；
 *  - 队列上限 500：超了丢最旧的未开始 job，剧库再大也不无限积压；
 *  - 解析走 cover-resolver.getCover（真实动作，测试可注入 resolveCover）。
 */
'use strict';

const coverResolver = require('./cover-resolver');

const DEFAULT_CONCURRENCY = 3;
const MAX_QUEUE = 500;

let configuredResolveCover = null;
let configuredConcurrency = null;
const queue = []; // [{ key, series }]
const running = new Map(); // key -> job
let workersActive = 0;
const prefetchCounts = { done: 0, resolved: 0, empty: 0 };

function resolveCover(job) {
  if (configuredResolveCover) return configuredResolveCover(job);
  return coverResolver.getCover(job.seriesId, {
    title: job.title,
    episodeCount: job.episodeCount,
    storedCover: job.storedCover || '',
    firstVid: job.firstVid || '',
  });
}

function jobKey(series) {
  return coverResolver.coverCacheKey(series.seriesId, series.title, series.episodeCount);
}

function normalizeSeries(series) {
  return {
    seriesId: String(series?.seriesId || ''),
    title: String(series?.title || '').trim(),
    episodeCount: Number(series?.episodeCount) > 0 ? Math.trunc(Number(series.episodeCount)) : 0,
    storedCover: typeof series?.storedCover === 'string' ? series.storedCover : '',
    firstVid: typeof series?.firstVid === 'string' ? series.firstVid : '',
  };
}

function pump() {
  while (workersActive < concurrency() && queue.length > 0) {
    const job = queue.shift();
    workersActive += 1;
    running.set(job.key, job);
    Promise.resolve()
      .then(() => resolveCover(job.series))
      .then((result) => {
        prefetchCounts.done += 1;
        if (result && typeof result.cover === 'string' && result.cover) prefetchCounts.resolved += 1;
        else prefetchCounts.empty += 1;
      })
      .catch(() => { prefetchCounts.done += 1; prefetchCounts.empty += 1; })
      .finally(() => {
        running.delete(job.key);
        workersActive -= 1;
        pump();
      });
  }
}

function concurrency() {
  return Number.isInteger(configuredConcurrency) && configuredConcurrency > 0 ? configuredConcurrency : DEFAULT_CONCURRENCY;
}

function configure({ resolveCover: fn, concurrency: n } = {}) {
  if (typeof fn === 'function') configuredResolveCover = fn;
  if (Number.isInteger(n) && n > 0) configuredConcurrency = n;
}

function __resetForTests() {
  configuredResolveCover = null;
  configuredConcurrency = null;
  queue.length = 0;
  running.clear();
  workersActive = 0;
  prefetchCounts.done = 0;
  prefetchCounts.resolved = 0;
  prefetchCounts.empty = 0;
}

/**
 * 入队一部剧的封面解析。
 * @param {object} series { seriesId, title, episodeCount?, storedCover?, firstVid? }
 * @param {object} [opts]
 * @param {boolean} [opts.front] true = 插队首（新打开的详情页）；false = 队尾
 * @returns {{enqueued:boolean, key:string, status:'queued'|'running'|'duplicate'}}
 */
function enqueue(series, { front = false } = {}) {
  const normalized = normalizeSeries(series);
  if (!normalized.seriesId && !normalized.title) throw new Error('cover.prefetch: seriesId 与 title 至少给一个');
  const key = jobKey(normalized);
  if (running.has(key)) return { enqueued: false, key, status: 'running' };
  const at = queue.findIndex((job) => job.key === key);
  if (at !== -1) {
    if (front && at !== 0) {
      const [job] = queue.splice(at, 1);
      queue.unshift(job);
    }
    return { enqueued: false, key, status: 'duplicate' };
  }
  const job = { key, series: normalized };
  if (front) queue.unshift(job);
  else queue.push(job);
  while (queue.length > MAX_QUEUE) queue.pop(); // 超限丢最旧的队尾 job
  pump();
  return { enqueued: true, key, status: 'queued' };
}

/**
 * 入队一部剧 + 它的其它季（详情页打开时的整部剧形态）。
 * 主剧插队首，各季按传入顺序跟在后面。
 */
function enqueueSeriesWithSeasons(series, seasons = []) {
  const main = enqueue(series, { front: true });
  let enqueued = main.enqueued ? 1 : 0;
  for (const season of Array.isArray(seasons) ? seasons : []) {
    if (enqueue(season, { front: false }).enqueued) enqueued += 1;
  }
  return { enqueued, key: main.key };
}

function getState() {
  return {
    queued: queue.map((job) => job.key),
    running: [...running.keys()],
    done: prefetchCounts.done,
    resolved: prefetchCounts.resolved,
    empty: prefetchCounts.empty,
  };
}

function getStats() {
  const state = getState();
  return {
    ...state,
    failureRate: state.done ? state.empty / state.done : 0,
  };
}

function waitForIdle(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (queue.length === 0 && running.size === 0) { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

module.exports = {
  enqueue,
  enqueueSeriesWithSeasons,
  getState,
  getStats,
  waitForIdle,
  configure,
  __resetForTests,
  DEFAULT_CONCURRENCY,
  MAX_QUEUE,
};
