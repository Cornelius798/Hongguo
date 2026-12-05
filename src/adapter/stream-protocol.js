// stream-protocol.js — 在线播放会话仿真（Phase 5，评估报告 §4 方案 A）。
//
// yuchen/3.0.2 的 Player 只认 `hongguo-stream://play/<streamId>` 这种会话式 URL，
// 而咱们的引擎是 `playback.prepare` 建流式计划 + `serveRange(plan, request)` 按
// Range 供片。适配器在这里维护 streamId → planKey 会话表：
//   prepareOnlinePlay 调 playback.prepare 建好计划后登记会话，返回
//   hongguo-stream://play/<streamId>；协议 handler 按 streamId 找到 plan，
//   交 serveRange 供片；releaseOnlinePlay 释放会话与计划引用。
// URL 过期（serveRange 抛 URL_EXPIRED，分片回 401/403）时作废计划并回 502，
// Player 的 reconnectOnce 会重新 prepare（新会话、新签名），不直接卡死。
// 记账按 plan.memoryBytes（审计第 5 项），不按 plan.size。
'use strict';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const streamingPlayback = require('../core/streaming-playback');

const STREAM_SCHEME = 'hongguo-stream';

const onlineSessions = new Map(); // streamId -> session
const expiredPlanKeys = new Set();

function registerSchemesAsPrivileged(electronProtocol) {
  // protocol 由主进程传入（依赖注入）：测试夹具在 vm 里跑 main.js 时，
  // electron 是 mock 对象；本模块自己 require('electron') 在纯 node 下
  // 只拿到一个路径字符串，protocol 会是 undefined。调用方在真实 Electron
  // 里传进来的才是真 protocol。
  if (!electronProtocol?.registerSchemesAsPrivileged) throw new Error('registerSchemesAsPrivileged 需要 Electron protocol 对象');
  electronProtocol.registerSchemesAsPrivileged([{
    scheme: STREAM_SCHEME,
    privileges: { standard: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  }]);
}

function withCors(response) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Headers', 'Range, Content-Type');
  headers.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function registerStreamProtocol(electronProtocol) {
  if (!electronProtocol?.handle) throw new Error('registerStreamProtocol 需要 Electron protocol 对象');
  const protocol = electronProtocol;
  protocol.handle(STREAM_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      const streamId = url.pathname.replace(/^\/+/, '');
      const session = url.hostname === 'play' ? onlineSessions.get(streamId) : null;
      if (!session) return withCors(new Response('not ready', { status: 404 }));
      if (!['GET', 'HEAD'].includes(request.method)) return withCors(new Response(null, { status: 405 }));
      const plan = streamingPlayback.getCachedStreamingPlan(session.planKey);
      if (!plan) return withCors(new Response('not ready', { status: 404 }));
      session.lastUsed = Date.now();
      session.mediaStarted = true;
      try {
        return withCors(await streamingPlayback.serveRange(plan, request));
      } catch (error) {
        if (error && (error.code === 'URL_EXPIRED' || /URL_EXPIRED/.test(String(error.message || '')))) {
          dropPlan(session.planKey);
          return withCors(new Response('media url expired', { status: 502 }));
        }
        return withCors(new Response('media error', { status: 502 }));
      }
    } catch (_) {
      return withCors(new Response('bad stream request', { status: 400 }));
    }
  });
}

function createSession({ planKey, meta, requestId }) {
  const streamId = randomUUID();
  const session = {
    streamId, planKey, requestId: requestId || '',
    seriesId: meta?.seriesId || '', vid: meta?.vid || '', vidIndex: meta?.vidIndex ?? null,
    quality: meta?.quality || '', createdAt: Date.now(), lastUsed: Date.now(), mediaStarted: false,
  };
  onlineSessions.set(streamId, session);
  return session;
}

function getSession(streamId) {
  return onlineSessions.get(String(streamId)) || null;
}

function releaseSession(streamId) {
  const session = onlineSessions.get(String(streamId));
  if (!session) return false;
  onlineSessions.delete(String(streamId));
  streamingPlayback.releaseStreamingPlan(session.planKey);
  return true;
}

function dropPlan(planKey) {
  expiredPlanKeys.add(planKey);
  // 逐出缓存：把所有持有计数清零（同 planKey 的会话共用一个 plan，
  // 过期 URL 对它们全部失效，一起作废是正确的）。
  let guard = 0;
  while (streamingPlayback.streamingPlanRefs(planKey) > 0 && guard++ < 100) {
    streamingPlayback.releaseStreamingPlan(planKey);
  }
}

function isPlanExpired(planKey) {
  return expiredPlanKeys.has(planKey);
}

function clearExpiredPlan(planKey) {
  expiredPlanKeys.delete(planKey);
}

function onlineCacheStatus() {
  let count = 0;
  let bytes = 0;
  for (const session of onlineSessions.values()) {
    const plan = streamingPlayback.getCachedStreamingPlan(session.planKey);
    if (!plan) continue;
    count++;
    bytes += streamingPlayback.streamingMemoryBytes(plan);
  }
  return { count, bytes, sessions: onlineSessions.size };
}

function clearOnlineCache() {
  const ids = [...onlineSessions.keys()];
  for (const id of ids) releaseSession(id);
  expiredPlanKeys.clear();
  return { cleared: ids.length };
}

function clearSeriesPlaybackCache(seriesId) {
  let cleared = 0;
  for (const [id, session] of [...onlineSessions.entries()]) {
    if (String(session.seriesId) === String(seriesId)) {
      releaseSession(id);
      cleared++;
    }
  }
  return { cleared };
}

// ---- 转码输入：本地 HTTP 代理（只供本机 FFmpeg 读解密后的流，不对外暴露） ----
//
// FFmpeg 直接读 hongguo-stream:// 拿不到数据（自定义协议只在 Chromium 内有效），
// 所以转码时为 plan 起一个 127.0.0.1 临时 HTTP 服务，路径 /stream，
// 同样走 serveRange（Range + 流式解密 + 逐样本解密，不落盘、不整集读入内存）。
// 服务只绑回环地址、只服务这一个 planKey，用完即关。
function createTranscodeInputServer(planKey) {
  const plan = streamingPlayback.getCachedStreamingPlan(planKey);
  if (!plan) throw new Error('转码输入计划不存在（可能已被释放）');
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url !== '/stream') { res.writeHead(404); res.end(); return; }
      const headers = new Headers();
      if (req.headers.range) headers.set('range', req.headers.range);
      const request = new Request('http://127.0.0.1/stream', {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, signal: AbortSignal.timeout(120000),
      });
      const response = await streamingPlayback.serveRange(plan, request);
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (req.method === 'HEAD' || !response.body) { res.end(); return; }
      const reader = response.body.getReader();
      req.on('close', () => { try { reader.cancel(); } catch (_) { /* 已关 */ } });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) await new Promise((resolve) => res.once('drain', resolve));
      }
      res.end();
    } catch (_) {
      try { if (!res.headersSent) res.writeHead(502); res.end(); } catch (_) { /* 已关 */ }
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}/stream`, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

// ---- 本地文件协议 hongguo-local://f/<id>（已下载剧集的播放入口） ----
//
// Player 的分集里已下载集的 fileUrl 就是这种 URL（media-access 登记后发证）。
// 协议 handler 按 id 找回文件路径，按 Range 分片供片（<video> seek 必需），
// 文件不存在/被改动（isValidAsync 不通过）时回 404/410，不回坏数据。
function registerLocalProtocol(electronProtocol, mediaAccess) {
  if (!electronProtocol?.handle) throw new Error('registerLocalProtocol 需要 Electron protocol 对象');
  const protocol = electronProtocol;
  const fs = require('node:fs');
  protocol.handle('hongguo-local', async (request) => {
    try {
      const headers = mediaAccess.corsHeaders(request);
      if (!headers) return new Response('forbidden', { status: 403 });
      const file = mediaAccess.resolveLocal(request.url);
      if (!file) return new Response('not found', { status: 404, headers });
      const valid = await mediaAccess.isValidAsync(request.url);
      if (!valid) return new Response('file changed', { status: 410, headers });
      const stat = await fs.promises.stat(file);
      const total = stat.size;
      const range = request.headers.get('range');
      const match = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      let start = 0;
      let end = total - 1;
      let status = 200;
      if (match) {
        start = match[1] ? Number(match[1]) : 0;
        end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          return new Response('range not satisfiable', { status: 416, headers: { ...headers, 'Content-Range': `bytes */${total}` } });
        }
        status = 206;
      }
      const stream = fs.createReadStream(file, { start, end });
      const body = new ReadableStream({
        start(controller) {
          stream.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk)));
          stream.on('end', () => controller.close());
          stream.on('error', (error) => controller.error(error));
        },
        cancel() { stream.destroy(); },
      });
      return new Response(body, {
        status,
        headers: {
          ...headers,
          'Content-Type': 'video/mp4',
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes',
          ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
        },
      });
    } catch (_) {
      return new Response('local file error', { status: 500 });
    }
  });
}

module.exports = {
  STREAM_SCHEME,
  registerSchemesAsPrivileged,
  registerStreamProtocol,
  registerLocalProtocol,
  createSession,
  getSession,
  releaseSession,
  dropPlan,
  isPlanExpired,
  clearExpiredPlan,
  onlineCacheStatus,
  clearOnlineCache,
  clearSeriesPlaybackCache,
  createTranscodeInputServer,
  __sessionsForTests: onlineSessions,
};
