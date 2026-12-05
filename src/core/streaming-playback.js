'use strict';
/**
 * 流式解密播放接入层（duanju-zero v3.0 Phase 3，2-1 接入）。
 *
 * 本模块是 `stream-decrypt-proxy.js`（计划与解密引擎）和 main.js
 * （播放链路）之间的接线层：把代理模块的 plan 变成协议 handler 能直接
 * 供片的 Response，并管 plan 的共享与释放。不启动 HTTP 服务、不改
 * 播放地址——播放地址仍是 `hongguo-stream://play/${streamId}`。
 *
 * 链路（成功时）：
 *   prepare-online-play 的 consume 里 playInfo 有 spadeA →
 *   tryCreateStreamingPlan 建计划（探针只拉 64 KiB + moov）→
 *   plan 挂到 entry 上（entry.streamingPlan / size / complete，
 *   不设 entry.buffer）→ 协议 handler 见 entry.streamingPlan 直接
 *   serveRange 按 Range 供已解密区间。
 * 链路（失败时）：建计划任何失败 → 返回 { plan: null, error }，
 * 调用方原样走现有 fetchDecryptedEpisodeOnce 整集路径；供片中途
 * readRange 出错 → serveRange 抛错。401/403 是签名过期（URL_EXPIRED），
 * handler 作废计划、重新取新签名再播；其它错误仍回 502，不中途切换。
 *
 * 边界（写清楚，免得后人误会）：
 * - 只试 spadeA 片源。contentKey-only 的片源仍走已验证的 FFmpeg
 *   整集路径：代理模块的 senc v0 / AES-128-CTR 逐样本解密只对照过
 *   spadeA 整文件路径（hongguo.js decryptMp4Buffer）；contentKey
 *   若以不同布局/密钥语义出现，流式解密可能静默出脏数据且中途无法
 *   回退，所以不试（见 isStreamingEligible）。
 * - bytevc2 永远不进流式（走现有转码路径）；HLS 不进流式。
 * - 上游请求一律走注入的 requestMedia（main.js 的应用内入口，带
 *   代理配置 / 安全校验 / 重试），绝不用代理模块的 defaultFetchImpl
 *   （它走全局 fetch，不走应用代理配置）。plan 上挂的 fetchImpl
 *   就是这层适配器；serveRange 拒绝没有 fetchImpl 的 plan，
 *   防止静默绕过代理配置。
 * - plan 只放内存，不进 onlineCache 序列化；同一 cacheKey 的多
 *   session 共享一个 plan 对象，引用计数见 acquire/release：
 *   缓存项持有一份（onlineCache.set 时 register），每个持有该
 *   entry 的 session 持有一份（setSessionEntry 时 retain），
 *   releaseOnlineSession / deleteOnlineCacheEntry 各释放一份，
 *   计数归零时从表里删掉。plan 对象本身由 entry 引用续命，
 *   表里删掉不等于对象失效——正在播的 session 不受影响。
 * - 记账（Phase 2，审计第 5 项）：流式条目只占 moov + 64KB 探针的内存，
 *   在线缓存预算必须按 plan.memoryBytes（见 streamingMemoryBytes）记，
 *   绝不能按 plan.size（整集大小）记；本项目薄壳暂无 onlineCache，
 *   播放 phase 建缓存时按此规则落。
 * - prefetch（投屏准备 / 下集后台预取）不走流式：投屏要整集
 *   buffer/filePath（casting.start 无 buffer 会直接报错），预取
 *   的语义就是提前备好整集。main.js 里 prefetch 命中流式缓存项
 *   时逐出重备，见 prepare-online-play。
 *
 * 许可证：本文件为 duanju-zero 自有代码（GPL-3.0，随项目）。
 */
const {
  createStreamingPlan,
  readRange,
  parseRangeHeader,
  StreamingProxyError,
  STREAMING_ERRORS,
  TRANSPORT_SLICE_BYTES,
} = require('./stream-decrypt-proxy');

// ---------------------------------------------------------------- 准入判定
// 纯函数（可单测）：main.js 的 tryAttachStreamingPlan 与它同步。
function isStreamingEligible(playInfo, settings) {
  if (!playInfo || typeof playInfo !== 'object') return false;
  if (!playInfo.url || typeof playInfo.url !== 'string') return false;
  if (playInfo.format === 'hls') return false;
  if (playInfo.codec === 'bytevc2') return false;
  if (!playInfo.spadeA) return false;
  if (settings && settings.streaming_enabled === false) return false;
  return true;
}

// ---------------------------------------------------------------- 上游请求适配器
// 把 main.js 的 requestMedia 包成 fetch 兼容的 Response，供
// createStreamingPlan / readRange 用。requestMedia 由调用方注入，
// 不要在这里 require main.js（循环依赖）。
function createRequestMediaFetchImpl(requestMedia, playInfo) {
  if (typeof requestMedia !== 'function') {
    throw new TypeError('createRequestMediaFetchImpl 需要 main.js 的 requestMedia');
  }
  if (!playInfo || typeof playInfo.url !== 'string') {
    throw new TypeError('createRequestMediaFetchImpl 需要 playInfo.url');
  }
  return async function requestMediaFetch(url, opts = {}) {
    const response = await requestMedia(playInfo, {
      signal: opts.signal,
      headers: opts.headers || {},
      // 206 是正常分片；416 由代理模块判为 RANGE_MISMATCH 后回退整集。
      // 其余状态仍按 requestMedia 原有逻辑走（重试 / 抛错）。
      validateStatus: (status) => [200, 206, 416].includes(status),
    });
    const data = response.data;
    let body;
    if (Buffer.isBuffer(data)) {
      body = data;
    } else if (data && typeof data[Symbol.asyncIterator] === 'function') {
      const chunks = [];
      for await (const chunk of data) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      body = Buffer.concat(chunks);
    } else if (data && typeof data.arrayBuffer === 'function') {
      body = Buffer.from(await data.arrayBuffer());
    } else {
      throw new Error('requestMedia 返回了无法读取的响应体');
    }
    const headers = response.headers || {};
    return {
      status: response.status,
      headers: {
        get(name) {
          if (typeof name !== 'string') return null;
          if (typeof headers.get === 'function') {
            const value = headers.get(name);
            return value == null ? null : String(value);
          }
          const value = headers[name.toLowerCase()];
          return value == null ? null : String(value);
        },
      },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
  };
}

// ---------------------------------------------------------------- 建计划（不抛错版）
// 成功 → { plan, error: null }；失败 → { plan: null, error: { code, message } }，
// 调用方凭 plan 为空回退整集路径。唯一抛错是取消（信号已 abort）：
// 取消不应回退整集（整集路同样会被同一信号取消），直接透传。
async function tryCreateStreamingPlan({ url, spadeA, key, fetchImpl, signal } = {}) {
  let plan = null;
  let error = null;
  try {
    plan = await createStreamingPlan({ url, spadeA, key, fetchImpl, signal });
    // serveRange 后续拉片用同一入口（走应用代理配置），不要 defaultFetchImpl。
    plan.fetchImpl = fetchImpl;
  } catch (e) {
    if (signal?.aborted || (e && e.name === 'AbortError')) {
      throw Object.assign(new Error('已取消播放'), { code: 'ERR_CANCELED' });
    }
    error = {
      code: e instanceof StreamingProxyError ? e.code : 'FETCH_FAILED',
      message: (e && e.message) || String(e),
    };
  }
  return { plan, error };
}

// ---------------------------------------------------------------- 按 Range 供片
// request 是协议 handler 的 Fetch API Request（headers.get / method / signal）。
// 无 Range → 200 全量；有 Range → 206 + Content-Range；非法/越界 → 416。
//
// 流式优先（用户 2026-12-05 22:03 定：点开就能看，不要先看“正在下载”）：
// 响应体是 ReadableStream，按 TRANSPORT_SLICE_BYTES（512 KiB）逐片
// readRange 后 enqueue——第一个切片就绪即开始向播放器供片，后台继续拉
// 剩余片；无 Range 的全量请求也不再一次性 Buffer.alloc 整集内存
// （审计 3.0.2 第 5 项：旧 serveRange 调 readRange(plan, 0, total)，
// readRange 在函数内 Buffer.alloc(clampedEnd - start)，上限 1 GB）。
// 第一片是先拉出来的：拉不到时 serveRange 直接抛错（handler 侧回 502），
// 不给播放器一个先 200 再中途断掉的半截 body；后续片拉取失败时流出错，
// 由消费方（handler）按同一规则处理。
// readRange 出错时抛错（由 handler 处理：URL_EXPIRED 走过期恢复，其它回 502），不返回半截 body。
async function serveRange(plan, request) {
  if (!plan || typeof plan.size !== 'number') {
    throw new Error('serveRange 需要有效的 streaming plan');
  }
  const fetchImpl = plan.fetchImpl;
  if (typeof fetchImpl !== 'function') {
    throw new Error('streaming plan 缺少 fetchImpl，无法拉取分片（未走应用代理配置）');
  }
  const total = plan.size;
  const rangeHeader = request.headers.get('range');
  const range = rangeHeader ? parseRangeHeader(rangeHeader, total) : null;
  if (rangeHeader && !range) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : total - 1;
  const headers = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  if (request.method === 'HEAD') {
    return new Response(null, { status: range ? 206 : 200, headers });
  }
  // 第一片先拉：失败即抛错（旧契约）；成功后剩余片按需拉取（背压由流控制）。
  const firstEnd = Math.min(end + 1, start + TRANSPORT_SLICE_BYTES);
  const first = await readRange(plan, start, firstEnd, { fetchImpl, signal: request.signal });
  let cursor = firstEnd;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(first);
      if (cursor > end) controller.close();
    },
    async pull(controller) {
      if (cursor > end) {
        controller.close();
        return;
      }
      const sliceEnd = Math.min(end + 1, cursor + TRANSPORT_SLICE_BYTES);
      const chunk = await readRange(plan, cursor, sliceEnd, { fetchImpl, signal: request.signal });
      cursor = sliceEnd;
      controller.enqueue(chunk);
      if (cursor > end) controller.close();
    },
  });
  return new Response(stream, { status: range ? 206 : 200, headers });
}

// 流式条目记账（审计 3.0.2 第 5 项，Phase 2）：在线缓存预算按 plan
// 实际内存占用记，不按输出文件总大小记。plan.memoryBytes 由
// createStreamingPlan 给出（moov + ftyp + 样本表估算）；没有该字段
// 的旧 plan 退回 plan.size（偏保守的高估，不会少记）。
function streamingMemoryBytes(plan) {
  if (!plan || typeof plan !== 'object') return 0;
  return Number.isFinite(plan.memoryBytes) && plan.memoryBytes > 0 ? plan.memoryBytes : plan.size || 0;
}

// ---------------------------------------------------------------- plan 缓存（引用计数）
// cacheKey（onlineCacheKey）-> { plan, refs }。refs = 缓存项持有 1 +
// 持有该 entry 的 session 数。计数归零时从表里删掉；plan 对象本身
// 仍由各 entry 引用续命，正在播的 session 不受影响。
const planCache = new Map();

function acquireStreamingPlan(cacheKey, plan) {
  if (!cacheKey || !plan) return null;
  const cur = planCache.get(cacheKey);
  if (cur && cur.plan === plan) {
    cur.refs += 1;
    return plan;
  }
  // 同一 key 换了新 plan（旧缓存项被逐出后重建）：旧 plan 的剩余持有
  // 只影响计数、不影响播放（各 entry 仍直接引用旧 plan 对象）。
  planCache.set(cacheKey, { plan, refs: 1 });
  return plan;
}

// 缓存项持有：onlineCache.set 时调。
function registerStreamingPlan(cacheKey, plan) {
  return acquireStreamingPlan(cacheKey, plan);
}

// session 持有：session.entry 换绑成带 plan 的 entry 时调。
function retainStreamingPlan(cacheKey, plan) {
  return acquireStreamingPlan(cacheKey, plan);
}

// 释放一份持有：releaseOnlineSession / deleteOnlineCacheEntry 时调。
// 返回剩余计数；未知 key 返回 0，不抛错。
function releaseStreamingPlan(cacheKey) {
  const cur = planCache.get(cacheKey);
  if (!cur) return 0;
  cur.refs -= 1;
  if (cur.refs <= 0) {
    planCache.delete(cacheKey);
    return 0;
  }
  return cur.refs;
}

function getCachedStreamingPlan(cacheKey) {
  const cur = planCache.get(cacheKey);
  return cur ? cur.plan : null;
}

function streamingPlanRefs(cacheKey) {
  const cur = planCache.get(cacheKey);
  return cur ? cur.refs : 0;
}

module.exports = {
  isStreamingEligible,
  createRequestMediaFetchImpl,
  tryCreateStreamingPlan,
  serveRange,
  streamingMemoryBytes,
  registerStreamingPlan,
  retainStreamingPlan,
  releaseStreamingPlan,
  getCachedStreamingPlan,
  streamingPlanRefs,
  StreamingProxyError,
  STREAMING_ERRORS,
};
