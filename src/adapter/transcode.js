// transcode.js — HEVC 兼容转码（Phase 5）。
//
// 用户那台 Windows 电脑没有 HEVC 扩展（免费 OEM 版装不上），H.265 内容基本都走
// 这条路：播放器解不出画面 → tryAutoCompat → 本模块把解密后的流经 FFmpeg
// 转成 H.264 再播。这是他的主路径，不是边缘情况（见 docs/product-decisions.md）。
//
// 输入：咱们自己的流式解密代理。FFmpeg 读不到 Chromium 内的 hongguo-stream://，
// 所以为 plan 起一个 127.0.0.1 临时 HTTP 服务（stream-protocol.js），
// FFmpeg 边拉边转、不等整集下完；加密片源走 serveRange 逐样本解密，不落盘。
// 已下载的整集文件（解密后的可播 mp4）是另一路输入：FFmpeg 直接读文件，
// 不走流式计划——contentKey-only/无 spadeA 的源流式建不起来，但整集文件能转。
// 输出：<userData>/compat-cache/<sha1(seriesId:vidIndex:quality)>.mp4，
// 同一集同画质只转一次（命中直接回 file:// URL）。
// 不支持的输入：contentKey-only（无 spadeA）的整集加密源、且本机又没有已下载
// 文件时——流式计划建不起来，这里返回明确错误，不产出坏文件、不假装成功。
// ByteVC2：无 librempeg 时 isCodecPlayable('bytevc2') 为 false，取流侧已过滤，
// 不会走到这里要求转码 bytevc2。
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const service = require('../core/service');
const streamingPlayback = require('../core/streaming-playback');
const codecCapability = require('../core/codec-capability');
const streamProtocol = require('./stream-protocol');

let compatDir = '';
const preparing = new Map(); // key -> job
const requests = new Map(); // requestId -> { key, job, cancelled }

function configure({ userDataDir }) {
  if (typeof userDataDir === 'string' && userDataDir) compatDir = path.join(userDataDir, 'compat-cache');
}

function compatKeyFor(seriesId, vidIndex, quality) {
  return crypto.createHash('sha1').update(`${seriesId}:${vidIndex}:${quality || 'auto'}`).digest('hex').slice(0, 16);
}

function compatFileFor(key) {
  return path.join(compatDir, `${key}.mp4`);
}

function resolveFfmpegPath() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [];
  try {
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'bin', exe));
  } catch (_) { /* 未打包时无 resourcesPath */ }
  candidates.push(path.join(__dirname, '..', '..', 'build', 'ffmpeg', exe));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).size > 1024 * 1024) return candidate;
    } catch (_) { /* 继续找 */ }
  }
  return null;
}

function getFfmpegStatus() {
  const ffmpegPath = resolveFfmpegPath();
  return {
    available: Boolean(ffmpegPath),
    path: ffmpegPath || '',
    librempegAvailable: codecCapability.isLibrempegAvailable(),
    note: ffmpegPath ? '' : '未找到 FFmpeg（转码不可用）；打包前执行 node scripts/setup-ffmpeg.js',
  };
}

async function compatCacheStatus() {
  let files = 0;
  let bytes = 0;
  try {
    await fsp.mkdir(compatDir, { recursive: true });
    for (const name of await fsp.readdir(compatDir)) {
      if (!name.endsWith('.mp4')) continue;
      try {
        const stat = await fsp.stat(path.join(compatDir, name));
        files++;
        bytes += stat.size;
      } catch (_) { /* 跳过坏项 */ }
    }
  } catch (_) { /* 目录不存在即为空 */ }
  return { success: true, files, bytes };
}

async function clearCompatCache() {
  let count = 0;
  let freed = 0;
  try {
    for (const name of await fsp.readdir(compatDir)) {
      if (!name.endsWith('.mp4')) continue;
      const file = path.join(compatDir, name);
      try {
        freed += (await fsp.stat(file)).size;
        await fsp.unlink(file);
        count++;
      } catch (_) { /* 跳过 */ }
    }
  } catch (_) { /* 目录不存在 */ }
  return { success: true, count, freed };
}

function decodeCapability() {
  const cap = codecCapability.getCodecCapability();
  return {
    h264: cap?.h264 ?? null,
    hevc: cap?.hevc ?? null,
    softwareDecode: cap?.softwareDecode ?? false,
    librempegAvailable: codecCapability.isLibrempegAvailable(),
    ffmpeg: getFfmpegStatus(),
  };
}

function cancelCompatJob(job) {
  if (!job || job.cancelled) return;
  job.cancelled = true;
  try { job.controller.abort(); } catch (_) { /* 已关 */ }
  try { job.child?.kill('SIGTERM'); } catch (_) { /* 已退出 */ }
}

// 退出时取消全部在途转码并杀掉 ffmpeg 子进程：Windows 下父进程退出不会
// 自动带走子进程，不杀会在任务管理器里留一个 ffmpeg.exe。before-quit 调
// 用；进程级兜底见文件末尾的 process.once('exit')。
function cancelAllTranscodes() {
  for (const job of [...preparing.values()]) cancelCompatJob(job);
  preparing.clear();
}

async function transcodeForPlayback(payload, { onProgress } = {}) {
  const seriesId = String(payload?.seriesId || '');
  const vidIndex = Number(payload?.vidIndex);
  const vid = String(payload?.vid || '');
  const quality = typeof payload?.quality === 'string' && payload.quality ? payload.quality : 'auto';
  const requestId = String(payload?.requestId || crypto.randomUUID());
  const filePath = typeof payload?.filePath === 'string' ? payload.filePath : '';
  if (!seriesId || !Number.isFinite(vidIndex) || !vid) return { success: false, error: '缺少剧集信息' };
  const existing = requests.get(requestId);
  if (existing) return existing.key === compatKeyFor(seriesId, vidIndex, quality) ? existing.promise : { success: false, error: '请求标识已用于其他剧集' };
  const key = compatKeyFor(seriesId, vidIndex, quality);
  const outFile = compatFileFor(key);
  const tmpFile = `${outFile}.tmp-${process.pid}`;

  // 已转好的直接复用（不重复转码）。
  try {
    const stat = await fsp.stat(outFile);
    if (stat.size > 1024 * 1024) return { success: true, url: pathToFileURL(outFile).href, cached: true, requestId };
  } catch (_) { /* 未转过 */ }

  let job = preparing.get(key);
  if (job && !job.cancelled && job.sourceVid !== vid) return { success: false, error: '该集已有不同来源的准备请求，请稍后重试' };
  if (!job || job.cancelled) {
    job = { controller: new AbortController(), cancelled: false, requests: new Map(), sourceVid: vid, key };
    job.promise = runTranscode({ seriesId, vidIndex, vid, quality, key, outFile, tmpFile, job, onProgress, filePath })
      .catch((error) => ({
        success: false,
        error: error?.code === 'ERR_CANCELED' ? '兼容转换已取消。' : (error?.message || '本机未能生成兼容视频，请重新连接片源或稍后重试。'),
        code: error?.code || 'TRANSCODE_FAILED',
      }))
      .finally(() => { if (preparing.get(key) === job) preparing.delete(key); });
    preparing.set(key, job);
  }
  const request = { key, job, requestId, cancelled: false };
  job.requests.set(requestId, request);
  requests.set(requestId, request);
  request.promise = job.promise.then((result) => ({ ...(request.cancelled ? { success: false, cancelled: true } : result), requestId }))
    .finally(() => {
      job.requests.delete(requestId);
      if (requests.get(requestId) === request) requests.delete(requestId);
    });
  return request.promise;
}

async function resolveTranscodeInput({ filePath, vid, seriesId, quality }) {
  // 本地整集文件优先：已下载的文件是解密后的可播 mp4，FFmpeg 直接读，
  // 不取流、不建流式计划（无 spadeA 的源流式建不起来，但文件能转）。
  if (typeof filePath === 'string' && filePath) {
    try {
      const stat = await fsp.stat(filePath);
      if (stat.isFile() && stat.size > 0) {
        return { url: pathToFileURL(filePath).href, totalBytes: stat.size, planKey: null, close: async () => {} };
      }
    } catch (_) { /* 文件不可用时回落到流式路径 */ }
  }
  // 取流 + 建流式计划（与播放同一条链路；流式建不起来说明该源不适合在线转码）。
  const prepared = await service.call('playback.prepare', { vid, seriesId, quality });
  if (!prepared.ok || !prepared.result?.streaming?.ready) {
    throw Object.assign(new Error(prepared.ok ? '该片源不支持流式转码（需整集解密路径，当前版本未接）' : `取流失败：${prepared.error || ''}`), { code: 'NO_COMPATIBLE_SOURCE' });
  }
  const planKey = prepared.result.streaming.planKey;
  const plan = streamingPlayback.getCachedStreamingPlan(planKey);
  const totalBytes = plan?.size || 0;
  const input = await streamProtocol.createTranscodeInputServer(planKey);
  return { url: input.url, totalBytes, planKey, close: () => input.close().catch(() => {}) };
}

async function runTranscode({ seriesId, vidIndex, vid, quality, key, outFile, tmpFile, job, onProgress, filePath }) {
  const signal = job.controller.signal;
  const throwIfCancelled = () => { if (signal.aborted || job.cancelled) throw Object.assign(new Error('已取消转码'), { code: 'ERR_CANCELED' }); };
  const ffmpegPath = resolveFfmpegPath();
  if (!ffmpegPath) {
    throw Object.assign(new Error('本机视频组件不可用（未找到 FFmpeg），请修复安装后重试。'), { code: 'LOCAL_MEDIA_TOOL_ERROR' });
  }
  await fsp.mkdir(compatDir, { recursive: true });
  // 1. 转码输入：本地整集文件优先，否则取流 + 建流式计划。
  const input = await resolveTranscodeInput({ filePath, vid, seriesId, quality });
  const planKey = input.planKey;
  const totalBytes = input.totalBytes;
  try {
    throwIfCancelled();
    const result = await new Promise((resolve, reject) => {
      const args = ['-y', '-i', input.url,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart', tmpFile];
      const child = spawn(ffmpegPath, args, { signal, windowsHide: true });
      job.child = child;
      let stderr = '';
      let lastPercent = -1;
      const report = (percent) => {
        const p = Math.max(0, Math.min(99, Math.floor(percent)));
        if (p !== lastPercent) {
          lastPercent = p;
          try { onProgress?.({ vidIndex, percent: p, phase: 'transcoding' }); } catch (_) { /* 忽略 */ }
        }
      };
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 200000) stderr = stderr.slice(-100000);
        // 进度估算：已写出字节 / 计划总字节（粗估，仅供进度条参考）。
        try {
          const size = fs.existsSync(tmpFile) ? fs.statSync(tmpFile).size : 0;
          if (totalBytes > 0) report((size / totalBytes) * 100);
        } catch (_) { /* 忽略 */ }
      });
      child.once('error', (error) => reject(Object.assign(new Error(`FFmpeg 启动失败：${error.message}`), { code: 'LOCAL_MEDIA_TOOL_ERROR' })));
      child.once('close', (code, sig) => {
        if (signal.aborted || job.cancelled) return reject(Object.assign(new Error('已取消转码'), { code: 'ERR_CANCELED' }));
        if (code === 0) return resolve({ code: 0 });
        const tooLarge = /too large|File too large/i.test(stderr);
        reject(Object.assign(new Error(tooLarge ? '当前视频超出在线播放限制，请改用下载后播放。' : 'FFmpeg 转码失败'), { code: tooLarge ? 'MEDIA_TOO_LARGE' : 'TRANSCODE_FAILED', stderr: stderr.slice(-2000) }));
      });
    });
    throwIfCancelled();
    // 3. 发布：临时文件改名成缓存文件（同目录 rename 是原子的，不会半截可用）。
    const stat = await fsp.stat(tmpFile);
    if (stat.size < 1024 * 1024) throw Object.assign(new Error('转码输出过小，可能不完整'), { code: 'TRANSCODE_FAILED' });
    await fsp.rename(tmpFile, outFile);
    try { onProgress?.({ vidIndex, percent: 100, phase: 'done' }); } catch (_) { /* 忽略 */ }
    return { success: true, url: pathToFileURL(outFile).href, cached: false };
  } finally {
    await input.close().catch(() => {});
    try { await fsp.unlink(tmpFile); } catch (_) { /* 已改名或不存在 */ }
    if (planKey) streamingPlayback.releaseStreamingPlan(planKey);
  }
}

function cancelTranscodeForPlayback(payload) {
  if (!payload?.seriesId || payload.vidIndex == null) return { success: false };
  const key = compatKeyFor(String(payload.seriesId), Number(payload.vidIndex), payload.quality || 'auto');
  const request = payload.requestId ? requests.get(String(payload.requestId)) : null;
  if (payload.requestId && (!request || request.key !== key)) return { success: true };
  const job = request ? request.job : preparing.get(key);
  if (request) request.cancelled = true;
  if (job && (!request || [...job.requests.values()].every((item) => item.cancelled))) cancelCompatJob(job);
  return { success: true };
}

module.exports = {
  configure,
  resolveFfmpegPath,
  getFfmpegStatus,
  compatCacheStatus,
  clearCompatCache,
  decodeCapability,
  transcodeForPlayback,
  resolveTranscodeInput,
  cancelTranscodeForPlayback,
  cancelAllTranscodes,
  compatKeyFor,
};

// 进程级兜底：崩溃/强制退出也杀掉在途的 ffmpeg 子进程，不留孤儿。
process.once('exit', () => {
  for (const job of [...preparing.values()]) {
    try { job.child?.kill('SIGTERM'); } catch (_) { /* 已退出 */ }
  }
});
