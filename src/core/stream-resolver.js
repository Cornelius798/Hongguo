'use strict';
// stream-resolver.js — 取流编排（Phase 2）。
//
// 主通道 video_model/v1/（app-source.fetchVideoModelPlayUrl）→ 回退整条
// guoapp 链（hongguo.fetchPlayUrlSingle：openhongguo → sdk → app → djapi → web）。
// multi_video_model/v1/ 仍在回退链内（hongguo 链的 app 环用它），三方说法
// 冲突未决——调研判已死、unilei/xiaoguoguo 与 superhuluwa 仍当主通道。
// 本模块不写死任何一方的定论：主通道是 video_model，multi_video_model
// 只作回退候选；冲突状态见 getRoutesStatus() / stream.routes，需真机真网
// 实测判定，沙盒无法判定。
//
// 签名双轨（sign-track.js，借鉴 superhuluwa 的双轨共识，融合为本项目形态）：
// 本地 JS 签名优先；本地连败 3 次切远程；远程模式下每次主通道成功后做
// 一次本地探测（全量取流、5 秒预算），连续 2 次本地探测成功切回本地。
// 探测成功时直接用本地结果（更新、且不依赖远程）；探测失败只清零探测
// 连胜，不影响远程轨。远程未配置时留在本地，如实上报，不伪装切轨。
// 每次签名换新随机设备身份（写死指纹会被静默拉黑：HTTP 200 + 0 字节空包），
// 身份生成在 app-source.fetchVideoModelPlayUrl 内（freshRandomIdentity）。
//
// 本模块只做取流编排，不建播放计划、不碰缓存：播放计划见
// streaming-playback.tryCreateStreamingPlan（service 的 playback.* 动作调）。
const appSource = require('./app-source');
const hongguo = require('./hongguo');
const { createSignTrack, requestRemoteSignature } = require('./sign-track');
const routeHealth = require('./route-health');

const PRIMARY_CHANNEL = 'video_model';
const FALLBACK_CHANNEL = 'provider-chain';
const LOCAL_PROBE_TIMEOUT_MS = 5000;

let signTrack = createSignTrack();
let deps = {
  fetchVideoModelPlayUrl: appSource.fetchVideoModelPlayUrl,
  fetchPlayUrlSingle: hongguo.fetchPlayUrlSingle,
  playbackModelRequest: appSource.playbackModelRequest,
  requestRemoteSignature,
};

function configure(options = {}) {
  if (options.signTrack) signTrack = options.signTrack;
  if (typeof options.fetchVideoModelPlayUrl === 'function') deps.fetchVideoModelPlayUrl = options.fetchVideoModelPlayUrl;
  if (typeof options.fetchPlayUrlSingle === 'function') deps.fetchPlayUrlSingle = options.fetchPlayUrlSingle;
  if (typeof options.playbackModelRequest === 'function') deps.playbackModelRequest = options.playbackModelRequest;
  if (typeof options.requestRemoteSignature === 'function') deps.requestRemoteSignature = options.requestRemoteSignature;
  if (typeof options.remoteSignerUrl === 'string') signTrack.setRemoteSignerUrl(options.remoteSignerUrl);
  return getSignTrackStatus();
}

function getSignTrackStatus() {
  return signTrack.status();
}

function __resetForTests() {
  signTrack = createSignTrack();
  deps = {
    fetchVideoModelPlayUrl: appSource.fetchVideoModelPlayUrl,
    fetchPlayUrlSingle: hongguo.fetchPlayUrlSingle,
    playbackModelRequest: appSource.playbackModelRequest,
    requestRemoteSignature,
  };
}

// 回退链结果没有 qualities 时，从 variants 现场推一份有序画质列表
//（与 parseAppPlayModel 的 buildQualityList 同一排序：像素降序，
// 同像素按编码兼容度 h264 < hevc < bytevc2；同档去重）。
function qualitiesFromVariants(variants) {
  const rank = (codec) => {
    const c = String(codec || '').toLowerCase();
    return ['h264', 'avc', 'avc1'].includes(c) ? 0
      : ['hevc', 'h265', 'hvc1', 'hev1', 'bytevc1'].includes(c) ? 1
      : c === 'bytevc2' ? 2 : 3;
  };
  const seen = new Set();
  const rows = [];
  for (const variant of Array.isArray(variants) ? variants : []) {
    const width = Number(variant?.width) || 0;
    const height = Number(variant?.height) || 0;
    const pixels = width && height ? Math.min(width, height)
      : Number(String(variant?.quality || '').match(/\d+/)?.[0] || 0);
    if (!pixels) continue;
    const label = `${pixels}p`;
    const key = `${label}:${String(variant?.codec || '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ label, pixels, codec: String(variant?.codec || '') });
  }
  rows.sort((a, b) => b.pixels - a.pixels || rank(a.codec) - rank(b.codec));
  return rows;
}

function normalizeResult(result, channel, attempts) {
  const variants = Array.isArray(result?.variants) ? result.variants : [];
  const qualities = Array.isArray(result?.qualities) && result.qualities.length
    ? result.qualities
    : qualitiesFromVariants(variants);
  const labels = [...new Set(qualities.map((item) => item.label).filter(Boolean))];
  return {
    vid: String(result?.vid || ''),
    url: typeof result?.url === 'string' ? result.url : '',
    contentKey: typeof result?.contentKey === 'string' ? result.contentKey : null,
    spadeA: typeof result?.spadeA === 'string' ? result.spadeA : null,
    codec: typeof result?.codec === 'string' ? result.codec : '',
    source: typeof result?.source === 'string' ? result.source : channel,
    channel,
    variants,
    qualities,
    defaultQuality: typeof result?.defaultQuality === 'string' && result.defaultQuality
      ? result.defaultQuality
      : labels[0] || '',
    fallbackChain: Array.isArray(result?.fallbackChain) && result.fallbackChain.length
      ? result.fallbackChain
      : [...labels, 'auto'],
    endpoint: typeof result?.endpoint === 'string' ? result.endpoint : '',
    signed: result?.signed ?? null,
    attempts,
  };
}

// 远程轨的 buildRequest：沿用 playbackModelRequest 的 sign 注入缝，
// 把签名一步交给远程签名服务；返回 { url, headers, body, method }。
function buildRemoteRequest(identity, videoId, base, contentType, routeId) {
  return deps.playbackModelRequest(identity, videoId, base, contentType, routeId, {
    sign: async (signBase, values, body) => {
      const signed = await deps.requestRemoteSignature({ base: signBase, values, body });
      if (!signed || signed.ok !== true) {
        throw Object.assign(new Error(`远程签名失败：${signed?.error || '未知原因'}`), { code: 'REMOTE_SIGN_FAILED' });
      }
      return { url: signed.url, headers: signed.headers, body, method: 'POST' };
    },
  });
}

// 远程模式下的本地探测：一次全量主通道取流（本地签名，5 秒预算）。
// 成功返回取流结果（调用方直接用）；失败返回 null（只记账，不抛错）。
async function probeLocal(vid, { quality, contentType, allowLowerQuality, signal }) {
  try {
    const result = await deps.fetchVideoModelPlayUrl(vid, {
      quality, contentType, allowLowerQuality, signal, timeoutMs: LOCAL_PROBE_TIMEOUT_MS,
    });
    return result;
  } catch (_) {
    return null;
  }
}

async function resolveStream({ vid, seriesId = '', quality = 'auto', contentType = '1004', allowLowerQuality = false, signal } = {}) {
  if (!/^\d{1,30}$/.test(String(vid || ''))) throw new Error('分集编号无效');
  const attempts = [];
  const remote = signTrack.mode() === 'remote' && signTrack.isRemoteAvailable();
  const primaryOptions = { quality, contentType, allowLowerQuality, signal };
  let primary = null;
  let primaryError = null;
  try {
    primary = await deps.fetchVideoModelPlayUrl(String(vid), remote
      ? { ...primaryOptions, buildRequest: buildRemoteRequest }
      : primaryOptions);
  } catch (error) {
    primaryError = error;
  }
  if (primary?.url) {
    if (remote) {
      signTrack.recordRemoteSuccess();
      // 远程成功后做一次本地探测：连续 2 次成功切回本地；探测成功直接用本地结果。
      const probed = await probeLocal(String(vid), { quality, contentType, allowLowerQuality, signal });
      if (probed?.url) {
        signTrack.recordLocalSuccess();
        if (Array.isArray(primaryError?.attempts)) attempts.push(...primaryError.attempts);
        return normalizeResult(probed, PRIMARY_CHANNEL, attempts);
      }
      signTrack.recordLocalFailure();
    } else {
      signTrack.recordLocalSuccess();
    }
    if (Array.isArray(primaryError?.attempts)) attempts.push(...primaryError.attempts);
    return normalizeResult(primary, PRIMARY_CHANNEL, attempts);
  }
  // 主通道失败：记账（本地轨连败满 3 切远程；远程轨只记远程失败数），
  // 再走回退链。主通道的 attempts（若有）带进回退结果，供排查用。
  if (primaryError) {
    if (Array.isArray(primaryError.attempts)) attempts.push(...primaryError.attempts);
    attempts.push({ channel: PRIMARY_CHANNEL, code: primaryError.code || '', message: String(primaryError.message || '').slice(0, 200) });
    if (remote) signTrack.recordRemoteFailure();
    else signTrack.recordLocalFailure();
  }
  const fallback = await deps.fetchPlayUrlSingle(String(vid), String(seriesId || ''), {
    quality, contentType, allowLowerQuality, signal,
  });
  if (!fallback?.url) {
    const error = new Error(fallback?.error || primaryError?.message || '本集暂无可用片源');
    error.code = fallback?.code || primaryError?.code || 'SOURCE_UNAVAILABLE';
    error.attempts = attempts;
    if (fallback?.sources) error.sources = fallback.sources;
    throw error;
  }
  attempts.push({ channel: FALLBACK_CHANNEL, source: fallback.source || '', code: '', message: '' });
  return normalizeResult(fallback, FALLBACK_CHANNEL, attempts);
}

// 取流路由总览（service stream.routes 用）：主通道 + 回退链 + 签名轨状态
// + 各路由熔断状态 + multi_video_model 冲突未决标注。
function getRoutesStatus() {
  return {
    primary: { channel: PRIMARY_CHANNEL, endpoint: 'video_model/v1/', status: 'primary' },
    fallback: { channel: FALLBACK_CHANNEL, order: ['openhongguo', 'sdk', 'app', 'djapi', 'web'], status: 'fallback' },
    signTrack: getSignTrackStatus(),
    routeHealth: ['model_0', 'model_1'].map((route) => ({
      route,
      ...(routeHealth.getState(route) || {}),
      inBackoff: routeHealth.isInBackoff(route),
    })),
    multiVideoModelConflict: 'unresolved: 调研判 multi_video_model/v1/ 已死，unilei/xiaoguoguo 与 superhuluwa 仍当主通道；'
      + '本项目主通道为 video_model/v1/，multi_video_model/v1/ 只在回退链（hongguo app 环）内作候选，'
      + '死活需真机真网实测判定，沙盒无法判定。',
  };
}

module.exports = {
  resolveStream,
  configure,
  getSignTrackStatus,
  getRoutesStatus,
  qualitiesFromVariants,
  normalizeResult,
  __resetForTests,
  PRIMARY_CHANNEL,
  FALLBACK_CHANNEL,
};
