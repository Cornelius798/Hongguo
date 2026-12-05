// SPDX-License-Identifier: GPL-3.0-only
// 签名双轨状态机（Phase 2；调研报告 §8.2 第 5 条，superhuluwa 状态机 +
// a312354805 1.1.22 的“本地签名优先、失败回退远程”）。
//
// 规则：
//   - 本地轨优先；本地连续 3 次取址失败 → 切远程轨；
//   - 远程轨时并行探测本地（调用方在远程请求之余发一次本地签名请求，
//     结果只记账、不参与本次取流返回）；本地连续 2 次探测成功 → 切回本地；
//   - 远程轨失败不自动切回（只记账），切回只由本地探测成功驱动。
//
// 本地轨是什么：现有纯 JS 签名（playback-signature.js 的 Argus/Ladon、
// playback-v5.js 的 V5 Medusa/Helios），与 unidbg 算的是同一套签名算法，
// 只是实现语言不同。unidbg jar 本身没有随包（需要 JDK + jar + 首次下载
// 校验，见 docs/solution-priority.md Phase 2 一节）；本 phase 的“本地”
// 就是这套已验证的 JS 签名，远程轨是下面定义的 HTTP 签名服务契约。
//
// 远程轨是什么：调用方配置的 HTTP 签名服务地址（openhongguo-signer 兼容
// 形态），默认未配置 → 远程不可用，切远程的条件满足时仍停留本地，并在
// status() 里如实上报 remoteConfigured: false。绝不硬编码任何第三方地址。
// 远程签名服务契约（本项目定义，启用前需与服务方联调、真机验证）：
//   POST {signerUrl}，JSON 体 { base, values, bodyBase64 }
//     base：待签名的 API 地址（字符串）；values：查询字段对象；
//     bodyBase64：gzip 后的请求体（base64，空体传 ""）。
//   200 返回 { url, headers }：url 为签好名的完整请求地址（须为
//   fqnovel.com / snssdk.com 的 HTTPS 地址），headers 为签名字段对象。
//   其它状态 / 超时 / 格式不符一律按远程失败记账，不抛错到取流链外。
'use strict';

const LOCAL_FAIL_THRESHOLD = 3; // 本地连续失败几次切远程
const LOCAL_SUCCESS_TO_RETURN = 2; // 远程时本地连续探测成功几次切回
const DEFAULT_REMOTE_TIMEOUT_MS = 8000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createSignTrack({
  localFailThreshold = LOCAL_FAIL_THRESHOLD,
  localSuccessToReturn = LOCAL_SUCCESS_TO_RETURN,
  remoteSignerUrl = '',
} = {}) {
  if (!Number.isSafeInteger(localFailThreshold) || localFailThreshold < 1) {
    throw new Error('本地失败阈值须为正整数');
  }
  if (!Number.isSafeInteger(localSuccessToReturn) || localSuccessToReturn < 1) {
    throw new Error('本地切回阈值须为正整数');
  }
  let mode = 'local';
  let consecutiveLocalFailures = 0;
  let consecutiveLocalProbeSuccesses = 0;
  let switches = 0;
  let totalLocalFailures = 0;
  let totalRemoteFailures = 0;
  let signerUrl = '';
  setRemoteSignerUrl(remoteSignerUrl);

  function setRemoteSignerUrl(url) {
    const text = String(url || '').trim();
    if (!text) {
      signerUrl = '';
      return '';
    }
    let parsed;
    try {
      parsed = new URL(text);
    } catch (_) {
      throw new Error('远程签名服务地址无效');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new Error('远程签名服务地址须为无凭据的 HTTPS 地址');
    }
    signerUrl = parsed.href;
    return signerUrl;
  }

  function maybeSwitchToRemote() {
    if (mode !== 'local' || consecutiveLocalFailures < localFailThreshold) return false;
    if (!signerUrl) return false; // 远程未配置：留在本地，如实上报
    mode = 'remote';
    consecutiveLocalFailures = 0;
    consecutiveLocalProbeSuccesses = 0;
    switches += 1;
    return true;
  }

  function maybeSwitchToLocal() {
    if (mode !== 'remote' || consecutiveLocalProbeSuccesses < localSuccessToReturn) return false;
    mode = 'local';
    consecutiveLocalFailures = 0;
    consecutiveLocalProbeSuccesses = 0;
    switches += 1;
    return true;
  }

  // 本地轨一次取址成功：本地模式下清零连败；远程模式下按探测成功记账。
  function recordLocalSuccess() {
    if (mode === 'remote') {
      consecutiveLocalProbeSuccesses += 1;
      return maybeSwitchToLocal();
    }
    consecutiveLocalFailures = 0;
    return false;
  }

  // 本地轨一次取址失败：本地模式下累计，连败到阈值切远程；远程模式下
  // 本地探测失败只清零探测连胜（远程轨本身不受影响）。
  function recordLocalFailure() {
    totalLocalFailures += 1;
    if (mode === 'remote') {
      consecutiveLocalProbeSuccesses = 0;
      return false;
    }
    consecutiveLocalFailures += 1;
    return maybeSwitchToRemote();
  }

  function recordRemoteSuccess() {
    return mode === 'remote';
  }

  function recordRemoteFailure() {
    totalRemoteFailures += 1;
    return false;
  }

  function status() {
    return {
      mode,
      remoteConfigured: Boolean(signerUrl),
      remoteSignerUrl: signerUrl ? '[configured]' : '',
      localFailThreshold,
      localSuccessToReturn,
      consecutiveLocalFailures,
      consecutiveLocalProbeSuccesses,
      totalLocalFailures,
      totalRemoteFailures,
      switches,
    };
  }

  return {
    mode: () => mode,
    isRemoteAvailable: () => Boolean(signerUrl),
    setRemoteSignerUrl,
    recordLocalSuccess,
    recordLocalFailure,
    recordRemoteSuccess,
    recordRemoteFailure,
    status,
  };
}

// ---- 远程签名服务客户端（契约见模块头；失败返回 { ok:false, error }，不抛错） ----

async function requestRemoteSignature({ base, values, body } = {}, {
  url: signerUrl = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
} = {}) {
  if (!signerUrl || typeof signerUrl !== 'string') {
    return { ok: false, error: 'remote signer not configured' };
  }
  if (typeof base !== 'string' || !base) return { ok: false, error: '远程签名缺少 base' };
  if (typeof fetchImpl !== 'function') return { ok: false, error: '远程签名缺少 fetch' };
  const bodyBase64 = body == null ? ''
    : Buffer.isBuffer(body) ? body.toString('base64')
    : Buffer.from(String(body), 'utf8').toString('base64');
  let response;
  try {
    response = await fetchImpl(signerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ base, values: isPlainObject(values) ? values : {}, bodyBase64 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, error: `远程签名请求失败：${error?.message || String(error)}`.slice(0, 200) };
  }
  if (!response || response.status !== 200) {
    return { ok: false, error: `远程签名服务返回 HTTP ${response?.status ?? '?'}` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch (_) {
    return { ok: false, error: '远程签名服务返回了无效数据' };
  }
  if (!isPlainObject(payload) || typeof payload.url !== 'string' || !isPlainObject(payload.headers)) {
    return { ok: false, error: '远程签名服务返回格式无效' };
  }
  let signedUrl;
  try {
    signedUrl = new URL(payload.url);
  } catch (_) {
    return { ok: false, error: '远程签名返回的地址无效' };
  }
  if (signedUrl.protocol !== 'https:' || signedUrl.username || signedUrl.password
    || !['fqnovel.com', 'snssdk.com'].some(host => signedUrl.hostname === host
      || signedUrl.hostname.endsWith(`.${host}`))) {
    return { ok: false, error: '远程签名返回了不受支持的服务地址' };
  }
  const headers = {};
  for (const [name, value] of Object.entries(payload.headers)) {
    if (typeof name !== 'string' || typeof value !== 'string' || /[\r\n\0]/.test(value)) continue;
    headers[name] = value;
  }
  if (!Object.keys(headers).length) return { ok: false, error: '远程签名未返回任何签名字段' };
  return { ok: true, url: signedUrl.href, headers };
}

module.exports = {
  createSignTrack,
  requestRemoteSignature,
  LOCAL_FAIL_THRESHOLD,
  LOCAL_SUCCESS_TO_RETURN,
  DEFAULT_REMOTE_TIMEOUT_MS,
};
