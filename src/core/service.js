// service.js — 核心服务（Phase 1）。
// Action + JSON 驱动：渲染层经主进程 IPC（`core:call`，见 main.js）调 call(action, params)。
//
// 设计（与 docs/parity-checklist.md §9、调研报告 §8.1 对齐；方案级别见 docs/solution-priority.md）：
//   - 统一入口 call(action, params)，统一返回 { ok, result, error }；
//   - 动作注册表按命名空间组织：core.* / cover.* / stream.* / search.* / catalog.* /
//     library.* / account.* / danmaku.* / download.* / playback.* / shell.* / observability.*；
//   - 真实动作只接已验证的引擎纯函数/服务（融合，2 级）；其余命名空间的动作
//     先注册占位，返回 { ok:false, error: 'not implemented: <action>' }，不提前实现业务；
//     Phase 2 已接线：stream.resolve / stream.routes / playback.prepare /
//     playback.prefetch / playback.quality / catalog.nextSeason。
//     Phase 3 已接线：cover.prefetch（详情页打开即整部剧入预解析队列，
//     真实动作）/ cover.stats（含失败率埋点与预解析队列状态）。
//     Phase 4 已接线：danmaku.fetch（真实官方源）/ danmaku.layout
//     （渲染规则纯函数）/ danmaku.send（未登录返回明确错误，登录待账号
//     phase）/ download.create / download.list / download.pause /
//     download.resume / download.cancel（下载执行器，断点续传 + 孤儿恢复）。
//     Phase 6 已接线：shell.bossKey / shell.toggleTray / shell.toggleMiniWindow
//     （主进程注入窗口操作后才生效，未注入返回 SHELL_NOT_WIRED，不假装成功）/
//     observability.selfCheck（本机状态聚合：profile/路由熔断/封面/下载/流式
//     计划，全是进程内实测值；联网探针——首页/搜索/播放/联想——仍待补）。
//     失败结构化信息：handler 抛错时若带安全 token 形式的 code 与
//     {source, code} 形式的 sources，call 一并回传（只留白名单字段，
//     message 等诊断文本一律丢弃），供播放器画质梯/显式拒绝决策用。
//     仍占位：search.suggest（联想端点待实测后开通）。
//   - 单个动作失败（抛错/超时/参数非法）只返回 { ok:false }，不拖垮服务；
//   - 协议 profile（protocol-profile.js）只含协议数据（端点、字段表、超时、重试），
//     不含开关与指令；启动加载随包基线并 Ed25519 强制验签，远端覆盖默认关闭。
// 约定：动作名一律 `<命名空间>.<动词>`；每个动作只收一个 JSON params 对象、只返回 JSON。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const coverResolver = require('./cover-resolver');
const coverPrefetch = require('./cover-prefetch');
const profile = require('./protocol-profile');
const requestLog = require('./app-request-log');
const routeHealth = require('./route-health');
const { SOURCE_IDS } = require('./source-order');
const streamResolver = require('./stream-resolver');
const seriesSearch = require('./series-search');
const { searchApp } = require('./hongguo-app-search');
const streamingPlayback = require('./streaming-playback');
const codecCapability = require('./codec-capability');
const danmaku = require('./danmaku');
const danmakuLayout = require('./danmaku-layout');
const { sendDanmaku } = require('./danmaku-send');
const { parseEpisodeSelection } = require('./download-naming');
const { createDownloadTaskStore } = require('./download-task-store');
const { createDownloadRunner } = require('./download-runner');
const { browseList: browseCatalog } = require('./catalog');
const { fetchPublicDetails } = require('./public-details');
const hongguo = require('./hongguo');
const userStore = require('../store');
const { writeJsonAtomic } = require('./atomic-json');

const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', '..', 'package.json');

let SERVICE_VERSION = '1.0.0';
try {
  SERVICE_VERSION = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')).version || SERVICE_VERSION;
} catch (_) { /* package.json 读不到时用硬编码版本兜底 */ }

// 单个动作的最长等待：超时只放行调用方，不取消动作本身的底层工作
//（JS 无法安全取消进行中的网络/磁盘操作；底层函数自带各自的超时与预算）。
// 60 秒是为 cover.resolve 的多源降级留的（镜像搜索单轮预算 30 秒）。
const DEFAULT_ACTION_TIMEOUT_MS = 60 * 1000;
// 远端 profile 拉取的单次超时：启动时后台检查，绝不阻塞建窗。
const REMOTE_PROFILE_TIMEOUT_MS = 10 * 1000;

// IPC 参数里出现以下键时一律脱敏（值替换为 '[redacted]'，键名保留）。
// 覆盖签名/会话类字段；普通业务参数（url / title / seriesId 等）不受影响。
const SENSITIVE_PARAM_KEY = /(token|password|passwd|secret|cookie|auth|api[-_]?key|signature|sig_hash|private|credential|session)/i;

const actions = new Map(); // action -> { handler, timeoutMs, implemented }
let started = false;
let stopped = false;
let initError = '';
let profileRemoteUrl = '';
let lastRemoteCheck = null; // { at, ok, error?, version? }
let serviceUserDataDir = '';
let serviceDownloadDir = '';
let downloadStore = null;
let downloadRunner = null;
let loginStatusProvider = null; // 账号 phase 注入（() => Promise<{loggedIn}>）；未注入时读持久化会话
let shellActions = null; // 主进程注入的窗口操作 { bossKey, toggleTray, toggleMiniWindow }；未注入时 shell.* 返回 SHELL_NOT_WIRED
let downloadDepsOverride = null; // 仅测试注入：{ resolveStream, fetchImpl, streaming }

// ---- 账号会话（Phase 5：状态查通；扫码登录本体待账号 phase） ----
// 会话只存登录态（loggedIn / nickname / userId / updatedAt），
// 不存密码、不存 token 明文。QR 登录未接线前文件不存在即未登录；
// danmaku.send 的登录检查默认读这里，不用再等外部注入。
const ACCOUNT_SESSION_FILE = 'account-session.json';

function accountSessionPath() {
  if (!serviceUserDataDir) return '';
  return path.join(serviceUserDataDir, ACCOUNT_SESSION_FILE);
}

function readAccountSession() {
  const file = accountSessionPath();
  if (!file) return { loggedIn: false };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && data.loggedIn === true) {
      return {
        loggedIn: true,
        nickname: typeof data.nickname === 'string' ? data.nickname : '',
        userId: typeof data.userId === 'string' ? data.userId : '',
        updatedAt: Number(data.updatedAt) || 0,
      };
    }
  } catch (_) { /* 文件损坏即未登录 */ }
  return { loggedIn: false };
}

function writeAccountSession(session) {
  const file = accountSessionPath();
  if (!file) throw new Error('引擎未初始化（无用户数据目录）');
  writeJsonAtomic(file, { ...session, updatedAt: Date.now() });
}

function clearAccountSession() {
  const file = accountSessionPath();
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) { /* 不存在即已清除 */ }
}

function defaultLoginStatusProvider() {
  return Promise.resolve(readAccountSession());
}

function register(action, handler, { timeoutMs = DEFAULT_ACTION_TIMEOUT_MS, implemented = true } = {}) {
  if (typeof action !== 'string' || !action || typeof handler !== 'function') {
    throw new Error('service.register: action 与 handler 必填');
  }
  if (actions.has(action)) throw new Error(`service.register: 动作已注册：${action}`);
  actions.set(action, { handler, timeoutMs, implemented });
}

function registerPlaceholder(action, message) {
  register(action, () => {
    const error = new Error(message || `not implemented: ${action}`);
    error.code = 'NOT_WIRED';
    throw error;
  }, { implemented: false });
}

// ---- 失败结构化信息（Phase 6） ----
//
// 播放器画质梯/显式拒绝决策（Player.jsx 的 rejectsPlaybackSource /
// stopsQualityFallback）读 prepare 结果的 code 与 sources。旧单体里
// prepare-online-play 直接回这些字段；新架构里 service.call 原来只回
// 脱敏后的 message 字符串，code/sources 全丢了——EMPTY_RESPONSE 不停降档、
// HTTP_403 不停重试。补齐：handler 抛错时若带 code/sources，按白名单
// 透传；message 等诊断文本一律不透传（不泄露上游诊断与内部路径）。
// code 只认安全 token（^[A-Z0-9_]{1,64}$）；sources 只留 {source, code}
// 两字段，source 只认小写来源名，条数上限 10；其余一律丢弃。
const FAILURE_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/;
const FAILURE_SOURCE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

function sanitizeFailureCode(code) {
  return typeof code === 'string' && FAILURE_CODE_PATTERN.test(code) ? code : '';
}

function sanitizeFailureSources(sources) {
  if (!Array.isArray(sources)) return null;
  const cleaned = [];
  for (const item of sources.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue;
    const source = typeof item.source === 'string' && FAILURE_SOURCE_PATTERN.test(item.source) ? item.source : '';
    const code = sanitizeFailureCode(item.code);
    if (source && code) cleaned.push({ source, code });
  }
  return cleaned.length ? cleaned : null;
}

function failureInfo(error) {
  const info = {};
  const code = sanitizeFailureCode(error?.code);
  if (code) info.code = code;
  const sources = sanitizeFailureSources(error?.sources);
  if (sources) info.sources = sources;
  return info;
}

function isKnownAction(action) {
  return typeof action === 'string' && actions.has(action);
}

function listActions() {
  return [...actions.entries()].map(([action, meta]) => ({ action, implemented: meta.implemented }));
}

// ---- 参数与错误脱敏（错误不泄露内部路径） ----

function sanitizeParams(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('params must be a JSON object');
  }
  let cloned;
  try {
    cloned = JSON.parse(JSON.stringify(value));
  } catch (_) {
    throw new Error('params must be JSON-serializable');
  }
  const scrub = (node) => {
    if (Array.isArray(node)) { node.forEach(scrub); return; }
    if (node && typeof node === 'object') {
      for (const key of Object.keys(node)) {
        if (SENSITIVE_PARAM_KEY.test(key)) node[key] = '[redacted]';
        else scrub(node[key]);
      }
    }
  };
  scrub(cloned);
  return cloned;
}

function sanitizeErrorMessage(message) {
  let text = String(message || 'unknown error');
  // 已知目录先整体替换（最准），再用通用规则兜底绝对路径。
  const knownDirs = [process.cwd(), os.homedir(), path.resolve(__dirname, '..', '..')];
  for (const dir of knownDirs) {
    if (dir && text.includes(dir)) text = text.split(dir).join('[path]');
  }
  text = text.replace(/[A-Za-z]:\\[^\s"'<>|]*/g, '[path]');
  text = text.replace(/(^|[\s"'(:])(\/(?:[^/\s"'<>]+\/)+[^/\s"'<>]*)/g, '$1[path]');
  return text.slice(0, 500);
}

// ---- 核心服务入口 ----

async function call(action, params) {
  if (stopped) return { ok: false, error: 'service stopped' };
  const entry = actions.get(action);
  if (!entry) return { ok: false, error: `unknown action: ${String(action)}` };
  let cleanParams;
  try {
    cleanParams = sanitizeParams(params);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => entry.handler(cleanParams)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`action timeout: ${action}`)), entry.timeoutMs);
      }),
    ]);
    return { ok: true, result };
  } catch (error) {
    return {
      ok: false,
      error: sanitizeErrorMessage(error && error.message ? error.message : String(error)),
      ...failureInfo(error),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- 协议 profile：加载、状态、远端覆盖 ----
//
// 远端覆盖（默认关闭）：只有 main.js 显式传入自托管地址（环境变量
// HONGUO_PROFILE_REMOTE_URL）时才启用；地址不硬编码、不默认指向任何第三方。
// 远端内容必须同时通过 Ed25519 验签（protocol-profile.activateProfile 内做）
// 与结构/域名白名单校验（validateProfile）才会激活；任一步失败都保留上一份
// 可用的 profile（基线或已验证缓存），服务照常起，失败原因记在 core.profile
// 的 lastError / lastRemoteCheck 里，取流类动作在后续 phase 接线后据此返回明确错误。

function profileStatus() {
  try {
    const status = profile.getStatus();
    return {
      available: true,
      version: status.version,
      source: status.source,
      updatedAt: status.updatedAt,
      routes: status.routes,
      lastError: status.lastError || initError || '',
      initialized: status.initialized,
      publicKeyFingerprint: status.publicKeyFingerprint,
      baselineSignature: status.baselineSignature,
      signatureVerified: status.signatureVerified,
      remote: {
        configured: Boolean(profileRemoteUrl),
        lastCheck: lastRemoteCheck,
      },
    };
  } catch (error) {
    return {
      available: false,
      version: '',
      source: '',
      routes: [],
      lastError: initError || sanitizeErrorMessage(error.message),
      initialized: false,
      publicKeyFingerprint: '',
      baselineSignature: '',
      signatureVerified: false,
      remote: { configured: Boolean(profileRemoteUrl), lastCheck: lastRemoteCheck },
    };
  }
}

async function refreshRemoteProfile() {
  const checkedAt = new Date().toISOString();
  if (!profileRemoteUrl) {
    lastRemoteCheck = { at: checkedAt, ok: false, error: 'remote profile not configured' };
    return { ok: false, error: 'remote profile not configured', checkedAt };
  }
  let url;
  try {
    url = new URL(profileRemoteUrl);
  } catch (_) {
    lastRemoteCheck = { at: checkedAt, ok: false, error: 'remote profile URL 无效' };
    return { ok: false, error: 'remote profile URL 无效', checkedAt };
  }
  if (url.protocol !== 'https:') {
    lastRemoteCheck = { at: checkedAt, ok: false, error: 'remote profile URL 必须是 HTTPS' };
    return { ok: false, error: 'remote profile URL 必须是 HTTPS', checkedAt };
  }
  try {
    const fetchWithTimeout = (target) => fetch(target, {
      signal: AbortSignal.timeout(REMOTE_PROFILE_TIMEOUT_MS),
      headers: { Accept: 'application/json' },
    });
    const [profileResponse, sigResponse] = await Promise.all([
      fetchWithTimeout(url.href),
      fetchWithTimeout(`${url.href}.sig`),
    ]);
    if (!profileResponse.ok) throw new Error(`远端 profile 拉取失败：HTTP ${profileResponse.status}`);
    if (!sigResponse.ok) throw new Error(`远端 profile 签名拉取失败：HTTP ${sigResponse.status}`);
    const profileBytes = Buffer.from(await profileResponse.arrayBuffer());
    const signature = (await sigResponse.text()).trim();
    // 注意：这里不传 appVersion。随包基线的 min_app_version 是 duanju-zero
    // 版本线的 2.0.10，与新项目 1.0.0 版本线不对齐；传了会在 activateProfile
    // 里被版本门挡掉。版本门对齐是 profile 重新发布时（发布位置定后）要做的事，
    // 不是 Phase 1 在激活路径上改的。签名 + 白名单校验仍在 activateProfile 内全量做。
    const activated = profile.activateProfile(profileBytes, signature, { persist: true });
    if (!activated.ok) {
      lastRemoteCheck = { at: checkedAt, ok: false, error: activated.error, keptVersion: activated.keptVersion };
      return { ok: false, error: activated.error, keptVersion: activated.keptVersion, checkedAt };
    }
    lastRemoteCheck = { at: checkedAt, ok: true, version: activated.version };
    return { ok: true, version: activated.version, source: 'remote', checkedAt };
  } catch (error) {
    const message = sanitizeErrorMessage(error && error.message ? error.message : String(error));
    lastRemoteCheck = { at: checkedAt, ok: false, error: message };
    return { ok: false, error: message, checkedAt };
  }
}

// ---- 取流/播放准备状态（Phase 2） ----
//
// preparedStreams：planKey → 取流元数据（vid/画质/编码/来源/密钥引用）。
// 密钥（contentKey/spadeA）只放内存、不进返回体、不进日志：播放 phase 的
// 协议 handler 凭 planKey 取 plan（含 key）供片；渲染层只拿到 URL 与画质信息。
// plan 缓存本身在 streaming-playback（引用计数）；本表不做逐出——
// 逐出与 300MB 在线缓存预算是播放 phase 的事，按 plan.memoryBytes 记账
//（见 streaming-playback.streamingMemoryBytes，审计第 5 项）。
const PREPARE_PLAN_TIMEOUT_MS = 15 * 1000; // 建流式计划单次预算（取 moov + 建解密计划）
const PREFETCH_TIMEOUT_MS = 20 * 1000; // 预取取流单次预算（后台工作，不阻塞当前播放）
const preparedStreams = new Map(); // planKey -> meta
let streamingFetchImpl = null; // init({ streamingFetchImpl }) 注入（未来接 requestMedia）；默认走全局 fetch
let seasonSearchFn = null; // 测试注入；默认接 searchApp

// planKey 按“请求画质”记（与 3.0.2 prefetchKey 同构：[seriesId, vid, quality]）：
// 预取 'auto' 暖好的 plan 只供同为 'auto' 的 prepare 命中；手动切到 '1080p'
// 是另一个 key，会重新取流——画质不同不能共用一个 plan。
function planKeyFor(vid, quality) {
  return `play:${String(vid)}:${quality === 'auto' ? 'auto' : String(quality || 'auto')}`;
}

function publicPrepared(meta) {
  return {
    vid: meta.vid,
    url: meta.url,
    codec: meta.codec,
    source: meta.source,
    channel: meta.channel,
    quality: meta.quality,
    qualities: meta.qualities,
    defaultQuality: meta.defaultQuality,
    fallbackChain: meta.fallbackChain,
    attempts: meta.attempts,
  };
}

// 播放准备（playback.prepare 与 playback.prefetch 共用）：
//   1. plan 缓存命中 → 直接返回（无缝切换下一集的引擎侧保证：预取暖好的
//      plan 在切集时不用重新取流、不重建计划）；
//   2. 取流（stream-resolver：主通道 video_model → 回退链）；
//   3. 流式准入通过 → 建流式计划并注册进 plan 缓存（planKey）；
//      准入不过或建计划失败 → streaming:{ready:false, fallback:'whole-episode'}，
//      调用方走整集回落（原因记在 streaming.error 里，回报也要写清楚）。
// prefetch=true 时取流加 20 秒预算；失败只抛错（service.call 转 {ok:false}），
// 播放器记失败、稍后重试，不影响当前播放。
async function preparePlayback(params, { prefetch = false } = {}) {
  const vid = String(params.vid || '');
  if (!/^\d{1,30}$/.test(vid)) throw new Error('分集编号无效');
  const seriesId = typeof params.seriesId === 'string' ? params.seriesId : '';
  const quality = typeof params.quality === 'string' && params.quality ? params.quality : 'auto';
  const contentType = ['1001', '1004'].includes(String(params.contentType)) ? String(params.contentType) : '1004';
  const allowLowerQuality = params.allowLowerQuality === true;
  const planKey = planKeyFor(vid, quality);
  const cached = streamingPlayback.getCachedStreamingPlan(planKey);
  const cachedMeta = preparedStreams.get(planKey);
  if (cached && cachedMeta && cachedMeta.vid === vid) {
    return {
      ...publicPrepared(cachedMeta),
      streaming: { ready: true, cached: true, planKey, memoryBytes: streamingPlayback.streamingMemoryBytes(cached) },
    };
  }
  const resolved = await streamResolver.resolveStream({
    vid, seriesId, quality, contentType, allowLowerQuality,
    ...(prefetch ? { signal: AbortSignal.timeout(PREFETCH_TIMEOUT_MS) } : {}),
  });
  const meta = {
    vid,
    quality: resolved.quality || resolved.defaultQuality || '',
    channel: resolved.channel,
    codec: resolved.codec,
    source: resolved.source,
    url: resolved.url,
    qualities: resolved.qualities,
    defaultQuality: resolved.defaultQuality,
    fallbackChain: resolved.fallbackChain,
    contentKey: resolved.contentKey,
    spadeA: resolved.spadeA,
    attempts: resolved.attempts,
  };
  // 流式准入（streaming-playback.isStreamingEligible）：主通道给 spadeA
  //（parseAppPlayModel 从模型透出）时可流式；contentKey-only 且无 spadeA
  // 的来源（官网公开片源等）仍走已验证的 FFmpeg 整集路径（3.0.2 原政策，
  // 见 streaming-playback.test.cjs 准入判定）；明文无密钥的也一样。
  const playInfo = { url: resolved.url, spadeA: resolved.spadeA, codec: resolved.codec };
  let streaming = { ready: false, planKey, error: '', fallback: 'whole-episode' };
  if (streamingPlayback.isStreamingEligible(playInfo)) {
    const { plan, error } = await streamingPlayback.tryCreateStreamingPlan({
      url: resolved.url,
      spadeA: resolved.spadeA || undefined,
      key: resolved.contentKey || undefined,
      fetchImpl: streamingFetchImpl || undefined,
      signal: AbortSignal.timeout(PREPARE_PLAN_TIMEOUT_MS),
    });
    if (plan) {
      streamingPlayback.registerStreamingPlan(planKey, plan);
      preparedStreams.set(planKey, meta);
      streaming = { ready: true, cached: false, planKey, memoryBytes: streamingPlayback.streamingMemoryBytes(plan) };
    } else {
      streaming = {
        ready: false, planKey,
        error: error ? `${error.code || ''} ${error.message || ''}`.trim() : '建流式计划失败',
        fallback: 'whole-episode',
      };
    }
  } else {
    streaming = { ready: false, planKey, error: 'not eligible for streaming', fallback: 'whole-episode' };
  }
  return { ...publicPrepared(meta), streaming };
}

// 季末搜索的默认 search 适配器：把 searchApp（抛错式）包成 series-search
// 要的 { success, results } 形状；fuzzy 由 App 搜索本身决定，忽略。
async function defaultSeasonSearch(keyword, { deadline } = {}) {
  try {
    const result = await searchApp(keyword, { deadline: Number(deadline) > 0 ? Number(deadline) : Date.now() + 8000 });
    return {
      success: result?.success === true,
      results: Array.isArray(result?.results) ? result.results : [],
      error: result?.error || '',
    };
  } catch (error) {
    return { success: false, results: [], error: error?.message || String(error) };
  }
}

// 按季关联找下一季（catalog.nextSeason 与 cover.prefetch 共用，不重复造轮子）。
// 找到 → findNextSeason 的原样结果；找不到 → { found:false }。
async function findNextSeasonFor(seriesId, seriesTitle, localCandidates = [], deadline) {
  const search = seasonSearchFn || defaultSeasonSearch;
  return seriesSearch.findNextSeason(
    { series_id: seriesId, series_title: seriesTitle },
    localCandidates,
    search,
    { deadline: Number(deadline) > 0 ? Number(deadline) : Date.now() + 15000 },
  );
}

// ---- 服务生命周期 ----
//
// init：加载 profile 基线（Ed25519 验签在 protocol-profile.init/loadBaseline 内做；
// 基线签名无效是硬失败）、配置引擎的 user-data 目录。永不抛错：基线加载失败时
// 服务照常起，失败原因记在 initError，core.profile 如实上报，取流类动作在后续
// phase 接线后据此返回明确错误而不是静默走错误协议。幂等，多次调用只生效一次。
// shutdown：标记停服（此后 call 一律返回 service stopped），释放可释放的后台资源；
// 当前核心服务无常驻后台任务（解密代理等按需启动、随用随停），故只做标记。
// 崩溃隔离：单个动作异常/超时只影响本次调用（见 call 的 try/catch 与竞态超时）；
// 主进程全局异常处理在 main.js（uncaughtException / unhandledRejection 写日志 + 弹框 + 退出）。

function init({ userDataDir, profileRemoteUrl: remoteUrl, appVersion = '', publicKey, baselinePath, remoteSignerUrl, streamingFetchImpl: fetchImpl, downloadDir, loginStatusProvider: loginProvider } = {}) {
  if (started) return profileStatus();
  started = true;
  if (typeof remoteUrl === 'string' && remoteUrl.trim()) profileRemoteUrl = remoteUrl.trim();
  if (typeof userDataDir === 'string' && userDataDir) serviceUserDataDir = userDataDir;
  if (typeof downloadDir === 'string' && downloadDir.trim()) serviceDownloadDir = downloadDir.trim();
  if (typeof loginProvider === 'function') loginStatusProvider = loginProvider;
  else if (!loginStatusProvider) loginStatusProvider = defaultLoginStatusProvider;
  // 远程签名服务地址（Phase 2 签名双轨）：main.js 从环境变量
  // HONGUO_REMOTE_SIGNER_URL 传入；未配置时留在本地轨，如实上报。
  if (typeof remoteSignerUrl === 'string' && remoteSignerUrl.trim()) {
    try {
      streamResolver.configure({ remoteSignerUrl: remoteSignerUrl.trim() });
    } catch (error) {
      if (!initError) initError = `远程签名地址无效：${sanitizeErrorMessage(error.message)}`;
    }
  }
  if (typeof fetchImpl === 'function') streamingFetchImpl = fetchImpl;
  // librempeg 探测（Phase 2，bytevc2 修法②）：启动时探一次，决定
  // isCodecPlayable('bytevc2')。探不到文件时为 false（bytevc2 候选被过滤）；
  // 探测本身失败时保持 unknown（null），按旧行为放行 bytevc2。
  try {
    const available = codecCapability.detectLibrempegAvailable({
      resourcesPath: process.resourcesPath || '',
      rootDir: path.resolve(__dirname, '..', '..'),
    });
    codecCapability.setLibrempegAvailable(available);
  } catch (_) { /* 探测失败不阻塞启动 */ }
  try {
    if (userDataDir) {
      coverResolver.configure({ userDataDir });
      requestLog.configure({ userDataDir });
    }
  } catch (error) {
    initError = `引擎目录配置失败：${sanitizeErrorMessage(error.message)}`;
  }
  try {
    // publicKey / baselinePath 主要供测试与密钥轮换用；生产只传前三个参数。
    profile.init({ userDataDir, appVersion: appVersion || SERVICE_VERSION, publicKey, baselinePath });
  } catch (error) {
    if (!initError) initError = `协议 profile 加载失败：${sanitizeErrorMessage(error.message)}`;
  }
  return profileStatus();
}

function shutdown() {
  stopped = true;
}

function __resetForTests() {
  started = false;
  stopped = false;
  initError = '';
  profileRemoteUrl = '';
  lastRemoteCheck = null;
  serviceUserDataDir = '';
  serviceDownloadDir = '';
  downloadStore = null;
  downloadRunner = null;
  loginStatusProvider = null;
  shellActions = null;
  downloadDepsOverride = null;
  profile.__resetForTests();
  coverResolver.resetConfiguration();
  coverPrefetch.__resetForTests();
  requestLog.resetConfiguration();
  streamResolver.__resetForTests();
  preparedStreams.clear();
  streamingFetchImpl = null;
  seasonSearchFn = null;
}

function __setSeasonSearchForTests(fn) {
  seasonSearchFn = typeof fn === 'function' ? fn : null;
}

// ---- 下载执行器（Phase 4，懒加载） ----
//
// 首次调用下载动作时建 store + runner，并做启动恢复：
// store.load() 把上次崩溃残留的 downloading 打回 queued（字节数保留，
// 可续传），任务本身不自动开下——paused/queued 是用户显式状态，
// 由用户点恢复或新建下载时泵统一调度。
function getDownloadRunner() {
  if (!serviceUserDataDir) throw new Error('下载服务未初始化（service.init 未传 userDataDir）');
  if (!downloadRunner) {
    downloadStore = createDownloadTaskStore({ userDataDir: serviceUserDataDir });
    downloadRunner = createDownloadRunner({
      store: downloadStore,
      userDataDir: serviceUserDataDir,
      downloadDir: serviceDownloadDir || undefined,
      streamingFetchImpl: streamingFetchImpl || undefined,
      ...(downloadDepsOverride || {}),
    });
    downloadRunner.recoverOnStartup();
  }
  return downloadRunner;
}

function __setLoginStatusProviderForTests(fn) {
  loginStatusProvider = typeof fn === 'function' ? fn : null;
}

// shell.* 的窗口操作由主进程注入（main.js 在 initAdapter 之后调
// setShellActions，见 main.js）。service 本身是纯 Node 层，不直接碰
// Electron 窗口；未注入时 shell.* 返回明确的 SHELL_NOT_WIRED，不假装成功。
function setShellActions(actions) {
  shellActions = actions && typeof actions === 'object' ? actions : null;
}

function __setDownloadDepsForTests(deps) {
  downloadDepsOverride = deps && typeof deps === 'object' ? deps : null;
}

// ---- 真实动作（Phase 4 接线：弹幕 + 下载） ----

// danmaku.fetch：接真实官方弹幕源（danmaku.js，带时间轴，按集取）。
// params：{ seriesId, vid, fresh?, limit? }。
register('danmaku.fetch', async (params = {}) => {
  const result = await danmaku.fetchDanmaku({
    seriesId: typeof params.seriesId === 'string' ? params.seriesId : '',
    vid: typeof params.vid === 'string' ? params.vid : '',
    fresh: params.fresh === true,
    limit: Number.isInteger(params.limit) ? params.limit : undefined,
  });
  return result;
});

// danmaku.layout：弹幕渲染规则（danmaku-layout.js，纯函数，不发网络）。
// 播放器 UI phase 的接线点：取到 danmaku.fetch 的 items 后，
// 按当前播放时间 + 容器尺寸调本动作，拿 placed（轨道/入场时刻/字号）渲染。
// params：{ items, now, width?, trackCount?, speedPxPerSec?, fontSize? }。
register('danmaku.layout', (params = {}) => {
  if (!Array.isArray(params.items)) throw new Error('danmaku.layout 需要 items 数组');
  return danmakuLayout.layoutDanmaku(params.items, Number(params.now) || 0, {
    width: Number(params.width) > 0 ? Number(params.width) : undefined,
    trackCount: Number(params.trackCount) > 0 ? Math.trunc(Number(params.trackCount)) : undefined,
    speedPxPerSec: Number(params.speedPxPerSec) > 0 ? Number(params.speedPxPerSec) : undefined,
    fontSize: Number(params.fontSize) > 0 ? Number(params.fontSize) : undefined,
  });
});

// danmaku.send：发弹幕需登录（用户已定）。本 phase 不做登录系统：
// 未登录时返回明确的 NOT_LOGGED_IN 错误（sendDanmaku 内做，绝不静默失败）；
// 登录状态由账号 phase 注入（init 的 loginStatusProvider）；
// 已登录但发送通道未接线时返回 SEND_NOT_WIRED（端点待账号 phase 实测确认）。
register('danmaku.send', async (params = {}) => {
  const result = await sendDanmaku({
    seriesId: typeof params.seriesId === 'string' ? params.seriesId : '',
    vid: typeof params.vid === 'string' ? params.vid : '',
    text: typeof params.text === 'string' ? params.text : '',
    time: params.time === undefined ? 0 : Number(params.time),
    color: typeof params.color === 'string' ? params.color : undefined,
    mode: typeof params.mode === 'string' ? params.mode : undefined,
    ...(loginStatusProvider ? { getLoginStatus: loginStatusProvider } : {}),
  });
  return result;
});

// download.create：建下载任务（单个或批量）。
// 单集 params：{ seriesId, seriesTitle, vid, vidIndex, episodeTitle?,
//   quality?, contentType?, downloadDir?, template?, episodeCount?, coverUrl? }。
// 批量 params：episodes: [{ vidIndex, vid, episodeTitle?, coverUrl? }]，
//   可配 selection（复合区间语法 "1-10, 25, 30-45"，见 download-naming.js）
//   只下选中的集；selection 越界直接报错，不静默截断。
// 返回 { created: [视图], skipped: [{vidIndex, reason}], errors: [{vidIndex, error}] }；
// 建好即入泵（槽位默认 3，满了排队）。
register('download.create', async (params = {}) => {
  const runner = getDownloadRunner();
  const seriesId = typeof params.seriesId === 'string' ? params.seriesId : '';
  const seriesTitle = typeof params.seriesTitle === 'string' ? params.seriesTitle : '';
  const episodeCount = Number(params.episodeCount) > 0 ? Math.trunc(Number(params.episodeCount)) : 0;
  let episodes = [];
  if (Array.isArray(params.episodes) && params.episodes.length) {
    episodes = params.episodes.map((episode) => ({
      vidIndex: Number(episode?.vidIndex),
      vid: typeof episode?.vid === 'string' ? episode.vid : '',
      episodeTitle: typeof episode?.episodeTitle === 'string' ? episode.episodeTitle : (typeof episode?.title === 'string' ? episode.title : ''),
      coverUrl: typeof episode?.coverUrl === 'string' ? episode.coverUrl : undefined,
    }));
  } else {
    episodes = [{
      vidIndex: Number(params.vidIndex),
      vid: typeof params.vid === 'string' ? params.vid : '',
      episodeTitle: typeof params.episodeTitle === 'string' ? params.episodeTitle : (typeof params.title === 'string' ? params.title : ''),
      coverUrl: typeof params.coverUrl === 'string' ? params.coverUrl : undefined,
    }];
  }
  if (typeof params.selection === 'string' && params.selection.trim()) {
    const wanted = new Set(parseEpisodeSelection(params.selection, episodeCount));
    episodes = episodes.filter((episode) => wanted.has(episode.vidIndex));
    const have = new Set(episodes.map((episode) => episode.vidIndex));
    const missing = [...wanted].filter((index) => !have.has(index));
    if (missing.length) {
      throw new Error(`选集里第 ${missing.join('、')} 集没有可用的分集编号（vid），无法建下载任务`);
    }
  }
  if (!episodes.length) throw new Error('download.create 需要至少一集（episodes 或 vid/vidIndex）');
  const created = [];
  const skipped = [];
  const errors = [];
  for (const episode of episodes) {
    try {
      const result = runner.create({
        seriesId,
        seriesTitle,
        vid: episode.vid,
        vidIndex: episode.vidIndex,
        episodeTitle: episode.episodeTitle,
        quality: typeof params.quality === 'string' ? params.quality : 'auto',
        contentType: typeof params.contentType === 'string' ? params.contentType : '1004',
        downloadDir: typeof params.downloadDir === 'string' ? params.downloadDir : undefined,
        template: typeof params.template === 'string' ? params.template : undefined,
        episodeCount,
        coverUrl: episode.coverUrl,
      });
      if (result.created) created.push(result.task);
      else skipped.push({ vidIndex: episode.vidIndex, reason: result.reason || '已存在' });
    } catch (error) {
      errors.push({ vidIndex: episode.vidIndex, error: error?.message || String(error) });
    }
  }
  return { created, skipped, errors };
});

// download.list：任务列表 + 实时统计（速度/进度/剩余时间，下载中才有值）。
register('download.list', (params = {}) => {
  const runner = getDownloadRunner();
  const filter = {};
  if (typeof params.state === 'string' && params.state) filter.state = params.state;
  if (typeof params.seriesId === 'string' && params.seriesId) filter.seriesId = params.seriesId;
  return runner.list(Object.keys(filter).length ? filter : undefined);
});

// download.pause / download.resume / download.cancel：
// 状态机转移（见 download-task-store.js）；pause/resume/cancel 返回任务视图
// （cancel 返回 { removed: true, id }）。
register('download.pause', async (params = {}) => {
  const runner = getDownloadRunner();
  return runner.pause(String(params.taskId || params.id || ''));
});

register('download.resume', async (params = {}) => {
  const runner = getDownloadRunner();
  return runner.resume(String(params.taskId || params.id || ''));
});

register('download.cancel', async (params = {}) => {
  const runner = getDownloadRunner();
  return runner.cancel(String(params.taskId || params.id || ''));
});

// ---- 真实动作（Phase 2 接线） ----

// stream.resolve：取流编排（主通道 video_model → 回退链），只返回归一化结果；
// 密钥（contentKey/spadeA）不出返回体，改给 hasDecryptKey 供调用方判断。
register('stream.resolve', async (params = {}) => {
  const resolved = await streamResolver.resolveStream({
    vid: String(params.vid || ''),
    seriesId: typeof params.seriesId === 'string' ? params.seriesId : '',
    quality: typeof params.quality === 'string' ? params.quality : 'auto',
    contentType: typeof params.contentType === 'string' ? params.contentType : '1004',
    allowLowerQuality: params.allowLowerQuality === true,
  });
  const { contentKey, spadeA, ...rest } = resolved;
  return { ...rest, hasDecryptKey: Boolean(contentKey || spadeA) };
});

// stream.routes：取流路由总览（主通道 + 回退链 + 签名轨状态 + 熔断状态 +
// multi_video_model/v1/ 冲突未决标注）。
register('stream.routes', () => streamResolver.getRoutesStatus());

// catalog.nextSeason：按季关联找下一季（series-search.findNextSeason）。
// 找到 → { found:true, nextSeriesId, nextTitle, season, episodeIndex:1 }；
// 找不到 → { found:false }，调用方停在当前季末，别乱跳到不相关的剧。
register('catalog.nextSeason', async (params = {}) => {
  const seriesId = String(params.seriesId || '');
  const seriesTitle = String(params.seriesTitle || '');
  if (!/^\d{1,30}$/.test(seriesId)) throw new Error('剧集编号无效');
  if (!seriesTitle.trim()) throw new Error('剧名不能为空');
  const localCandidates = Array.isArray(params.localCandidates) ? params.localCandidates : [];
  const deadline = Number(params.deadline) > 0 ? Number(params.deadline) : Date.now() + 15000;
  return findNextSeasonFor(seriesId, seriesTitle, localCandidates, deadline);
});

// playback.prepare：取流 + 建流式计划（主路径）；流式建不起来时返回
// streaming:{ready:false, fallback:'whole-episode'}，调用方走整集回落。
register('playback.prepare', async (params = {}) => preparePlayback(params, { prefetch: false }));

// playback.prefetch：下一集预取（无缝切换下一集的引擎侧动作，3.0.2
// Player.jsx prepareNextEpisode + prepareOnlinePlay 的引擎对应物）。
// 与 prepare 同一条准备链路（取流 + 建流式计划 + 注册进 plan 缓存），
// 区别：只返回就绪状态，不返回 URL；切集时播放器再调 playback.prepare，
// 命中已建好的 plan 直接续上。失败只返回 {ok:false}，不影响当前播放。
// 播放器侧按 3.0.2 的做法：当前集开播后对后面 2 集各调一次本动作；
// 季末（最后一集）改调 catalog.nextSeason 做季末预取。
register('playback.prefetch', async (params = {}) => {
  const prepared = await preparePlayback(params, { prefetch: true });
  return {
    ready: prepared.streaming.ready,
    vid: prepared.vid,
    planKey: prepared.streaming.planKey,
    quality: prepared.quality,
    channel: prepared.channel,
    cached: prepared.streaming.cached === true,
    streaming: prepared.streaming,
  };
});

// playback.quality：取流返回的有序画质列表 + 默认最高档 + 降档链
//（默认最高画质，用户 2026-12-05 21:57 定；每档带编码信息，供播放器与
// 转码路径判断；手动切画质优先于默认——播放器侧规则，引擎只交列表）。
register('playback.quality', async (params = {}) => {
  const resolved = await streamResolver.resolveStream({
    vid: String(params.vid || ''),
    seriesId: typeof params.seriesId === 'string' ? params.seriesId : '',
    quality: 'auto', // 取全列表：默认最高档在 defaultQuality 里
    contentType: typeof params.contentType === 'string' ? params.contentType : '1004',
    allowLowerQuality: false,
  });
  return {
    vid: resolved.vid,
    qualities: resolved.qualities,
    defaultQuality: resolved.defaultQuality,
    fallbackChain: resolved.fallbackChain,
    current: typeof params.quality === 'string' && params.quality ? params.quality : resolved.defaultQuality,
  };
});

register('core.ping', () => ({
  status: 'ok',
  service: 'hongguo-core',
  version: SERVICE_VERSION,
  profileAvailable: profileStatus().available,
}));

register('core.profile', () => profileStatus());

register('core.profile.refresh', async () => {
  // refreshRemoteProfile 自带 { ok } 形状；失败时转抛错，让 call() 的统一信封承载，
  // 不出现 { ok:true, result:{ ok:false } } 双层信封。
  const refreshed = await refreshRemoteProfile();
  if (!refreshed.ok) throw new Error(refreshed.error);
  return refreshed;
});

// cover.resolve：接完整 cover-resolver（多源降级 + 严格匹配 + 双层缓存）。
// 只给原 URL（无 seriesId/title）时保持 Phase 0 行为：返回纯函数降级候选列表，
// 不发网络请求。
register('cover.resolve', async (params = {}) => {
  const url = typeof params.url === 'string' ? params.url : '';
  const seriesId = typeof params.seriesId === 'string' ? params.seriesId : '';
  const title = typeof params.title === 'string' ? params.title : '';
  if (url && !seriesId && !title) {
    return {
      url,
      candidates: coverResolver.coverCandidates(url, params.size || 'card'),
    };
  }
  return coverResolver.getCover(seriesId, {
    title,
    episodeCount: Number(params.episodeCount) > 0 ? Math.trunc(Number(params.episodeCount)) : 0,
    size: params.size === 'large' ? 'large' : 'card',
    storedCover: typeof params.storedCover === 'string' ? params.storedCover : '',
    firstVid: typeof params.firstVid === 'string' ? params.firstVid : '',
    excludeUrls: params.excludeUrls,
  });
});

// cover.prefetch：详情页打开即把整部剧加进预解析队列（真实动作，Phase 3）。
// 入队立即返回，不阻塞调用方；队列后台 3 路并发消化（见 cover-prefetch.js）。
// params：{ seriesId, title, episodeCount?, storedCover?, firstVid?,
//   seasons?: [{ seriesId, title, episodeCount?, storedCover?, firstVid? }],
//   prefetchNextSeason?: boolean }。
// seasons 是调用方已知的其它季（如下一季）；prefetchNextSeason=true 时
// 另用 catalog.nextSeason 同一套找季逻辑（findNextSeasonFor）现找下一季
// 一并入队，找不到不报错、只记 nextSeason:{found:false}。
register('cover.prefetch', async (params = {}) => {
  const seriesId = typeof params.seriesId === 'string' ? params.seriesId : '';
  const title = typeof params.title === 'string' ? params.title : '';
  if (!seriesId && !title.trim()) throw new Error('剧集编号与剧名至少给一个');
  const episodeCount = Number(params.episodeCount) > 0 ? Math.trunc(Number(params.episodeCount)) : 0;
  const seasons = (Array.isArray(params.seasons) ? params.seasons : []).map((season) => ({
    seriesId: typeof season?.seriesId === 'string' ? season.seriesId : '',
    title: typeof season?.title === 'string' ? season.title : '',
    episodeCount: Number(season?.episodeCount) > 0 ? Math.trunc(Number(season.episodeCount)) : 0,
    storedCover: typeof season?.storedCover === 'string' ? season.storedCover : '',
    firstVid: typeof season?.firstVid === 'string' ? season.firstVid : '',
  }));
  const enqueued = coverPrefetch.enqueueSeriesWithSeasons(
    {
      seriesId,
      title,
      episodeCount,
      storedCover: typeof params.storedCover === 'string' ? params.storedCover : '',
      firstVid: typeof params.firstVid === 'string' ? params.firstVid : '',
    },
    seasons,
  );
  let nextSeason = { found: false };
  if (params.prefetchNextSeason === true && /^\d{1,30}$/.test(seriesId) && title.trim()) {
    try {
      const found = await findNextSeasonFor(seriesId, title, [], Date.now() + 15000);
      if (found && found.found) {
        coverPrefetch.enqueue({
          seriesId: found.nextSeriesId,
          title: found.nextTitle || '',
          episodeCount: 0,
        }, { front: false });
        nextSeason = { found: true, nextSeriesId: found.nextSeriesId, nextTitle: found.nextTitle || '' };
      }
    } catch (_) { /* 下一季找不着不影响本次预取 */ }
  }
  return { enqueued: enqueued.enqueued, queue: coverPrefetch.getState(), nextSeason };
});

register('cover.stats', () => ({
  ...coverResolver.getCoverCacheStats(),
  prefetch: coverPrefetch.getStats(),
}));

// observability.log：当日 [AppRequest] 诊断日志汇总（只含计数与最后失败 outcome，
// 不含 Cookie/签名/响应正文/URL query——隐私边界在 app-request-log.js 内保证）。
register('observability.log', () => requestLog.getTodayLogSummary());

// observability.health：各取源路由的熔断状态（route-health.js，内存态，重启清零）。
function healthStatus() {
  let order = [...SOURCE_IDS];
  try {
    const routes = profile.getActiveProfile().routes;
    if (Array.isArray(routes) && routes.length) order = routes;
  } catch (_) { /* profile 不可用时用默认路由表 */ }
  return {
    routes: order.map((route) => ({
      route,
      ...(routeHealth.getState(route) || {}),
      inBackoff: routeHealth.isInBackoff(route),
      remainingBackoffMs: routeHealth.remainingBackoffMs(route),
    })),
    effectiveOrder: routeHealth.filterOrder(order),
  };
}

register('observability.health', () => healthStatus());

// ---- 真实动作（Phase 5 接线：搜索 / 目录 / 详情 / 观看记录 / 账号） ----

// search.query：App 搜索（searchApp）。分页靠游标（cursor），
// page>1 无游标时 searchApp 抛 APP_CURSOR，调用方回到第 1 页重搜。
register('search.query', async (params = {}) => {
  const query = typeof params.query === 'string' ? params.query : '';
  const page = Number(params.page) > 0 ? Math.trunc(Number(params.page)) : 1;
  const cursor = params.cursor && typeof params.cursor === 'object' ? params.cursor : null;
  return searchApp(query, { page, cursor });
});

// catalog.home / catalog.ranking：官网目录与榜单（catalog.browseList）。
// hot-* 分类走榜单解析；forceRefresh 绕过 5 分钟缓存。
register('catalog.home', async (params = {}) => {
  const result = await browseCatalog({
    category: typeof params.category === 'string' ? params.category : 'real-drama',
    genre: typeof params.genre === 'string' ? params.genre : '',
    page: Number(params.page) > 0 ? Number(params.page) : 1,
    forceRefresh: params.forceRefresh === true,
  });
  if (!result || result.success !== true) throw new Error(result?.error || '目录加载失败');
  return result;
});

register('catalog.ranking', async (params = {}) => {
  const category = typeof params.category === 'string' ? params.category : 'hot-drama';
  const result = await browseCatalog({
    category,
    genre: '',
    page: Number(params.page) > 0 ? Number(params.page) : 1,
    forceRefresh: params.forceRefresh === true,
  });
  if (!result || result.success !== true) throw new Error(result?.error || '榜单加载失败');
  return result;
});

// catalog.detail：公开详情（标题/封面/简介/评分）+ 分集（vid_list）。
// 两路并行取：详情失败但分集成功时仍返回分集（播放页只靠分集也能工作）；
// 两路都失败才抛错。注意：2026-11-27 后官网 vid_list 有混淆风险，
// fetchEpisodeList 内含 creator-album 兜底；分集仍拿不到时如实报错，不编集数。
register('catalog.detail', async (params = {}) => {
  const seriesId = String(params.seriesId || params.series_id || '');
  if (!/^\d{1,30}$/.test(seriesId)) throw new Error('剧集编号无效');
  const vid = typeof params.episodeId === 'string' ? params.episodeId : '';
  const [meta, eps] = await Promise.allSettled([
    fetchPublicDetails(seriesId, vid),
    hongguo.fetchEpisodeList(seriesId),
  ]);
  const detail = meta.status === 'fulfilled' && meta.value?.success === true ? meta.value : null;
  const episodeList = eps.status === 'fulfilled' ? eps.value : null;
  if (!detail && !episodeList) {
    throw new Error((eps.status === 'rejected' ? eps.reason?.message : '') || (meta.status === 'rejected' ? meta.reason?.message : '') || '详情加载失败');
  }
  const episodes = Array.isArray(episodeList?.episodes)
    ? episodeList.episodes
      .map((episode) => ({
        vid: String(episode?.vid || ''),
        vid_index: Number(episode?.vid_index ?? episode?.vidIndex ?? 0),
        ep_title: episode?.ep_title || episode?.title || '',
        locked: episode?.locked === true,
      }))
      .filter((episode) => episode.vid && episode.vid_index > 0)
    : [];
  return {
    series_id: seriesId,
    series_title: detail?.series_title || episodeList?.series_title || '',
    cover: detail?.cover || episodeList?.cover || '',
    description: detail?.description || '',
    total: Number(detail?.total || episodes.length || episodeList?.total || 0),
    episodes,
    rating: detail?.rating ?? null,
    rating_count: detail?.rating_count ?? null,
    episode_label: detail?.episode_label || '',
    completion_status: detail?.completion_status || 'unknown',
    sourceUrl: detail?.sourceUrl || '',
  };
});

// library.history：观看记录（store 的 playback + series registry，
// 按 updatedAt 倒序；续作/相似推荐是 UI 侧的 enrichment，不在这里做）。
register('library.history', () => {
  let playback = {};
  let series = [];
  try { playback = userStore.getPlayback() || {}; } catch (_) { /* store 未初始化即空 */ }
  try { series = Array.isArray(userStore.getSeries()) ? userStore.getSeries() : []; } catch (_) { /* 同上 */ }
  const byId = new Map(series.map((item) => [String(item.series_id), item]));
  return {
    items: Object.entries(playback)
      .filter(([, record]) => record && Number.isFinite(record.updatedAt) && Number(record.vid_index) > 0)
      .map(([seriesId, record]) => {
        const entry = byId.get(seriesId);
        return {
          series_id: seriesId,
          series_title: entry?.series_title || '',
          cover: entry?.cover || '',
          total: Number(entry?.total || entry?.episodes?.length || record.knownTotal || 0),
          vid_index: record.vid_index,
          currentTime: record.currentTime,
          updatedAt: record.updatedAt,
          completed: Number(record.completedEpisode || 0) >= Number(entry?.total || 0) && Number(entry?.total || 0) > 0,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt),
  };
});

// library.favorites：收藏即剧库（本项目没有独立的收藏标记，
// 进了剧库的剧就是用户留下的；返回 registry 全量）。
register('library.favorites', () => {
  let series = [];
  try { series = Array.isArray(userStore.getSeries()) ? userStore.getSeries() : []; } catch (_) { /* store 未初始化即空 */ }
  return {
    items: series
      .filter((item) => item.dismissed !== true && item.forgotten !== true)
      .map((item) => ({
        series_id: String(item.series_id),
        series_title: item.series_title || '',
        cover: item.cover || '',
        total: Number(item.total || item.episodes?.length || 0),
      })),
  };
});

// library.resume：指定剧的断点；不指定则返回最近一次观看的断点。
register('library.resume', (params = {}) => {
  let playback = {};
  try { playback = userStore.getPlayback() || {}; } catch (_) { /* store 未初始化即空 */ }
  const seriesId = String(params.seriesId || params.series_id || '');
  if (seriesId) {
    const record = playback[seriesId];
    if (!record) return { found: false };
    return { found: true, seriesId, vid_index: record.vid_index, currentTime: record.currentTime, updatedAt: record.updatedAt };
  }
  const latest = Object.entries(playback)
    .filter(([, record]) => record && Number.isFinite(record.updatedAt) && Number(record.vid_index) > 0)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
  if (!latest) return { found: false };
  return { found: true, seriesId: latest[0], vid_index: latest[1].vid_index, currentTime: latest[1].currentTime, updatedAt: latest[1].updatedAt };
});

// account.status：读持久化会话（文件不存在即未登录）。
register('account.status', () => readAccountSession());

// account.login：扫码登录本体未接线（账号 phase 实测后开通，
// 需移植 account-session + official-web-playback + media-url-manager）。
// 返回明确的未接线错误，不假装登录成功；danmaku.send 仍走 SEND_NOT_WIRED 语义。
register('account.login', () => {
  const status = readAccountSession();
  if (status.loggedIn) return { success: true, ...status };
  return { success: false, error: '扫码登录尚未接线（账号 phase 实测后开通）。', code: 'ACCOUNT_LOGIN_NOT_WIRED' };
});

register('account.logout', () => {
  clearAccountSession();
  return { success: true };
});

// account.sync：云端书架/历史同步需登录态；未登录时明确报错，
// 已登录时当前版本无可同步内容（同步端点待账号 phase），如实返回。
register('account.sync', () => {
  const status = readAccountSession();
  if (!status.loggedIn) return { success: false, error: '未登录红果账号', code: 'ACCOUNT_NOT_LOGGED_IN' };
  return { success: true, note: '云端同步端点待账号 phase 接线，当前无可同步内容。' };
});

// ---- 壳层动作（Phase 6：真实动作，主进程注入窗口操作） ----
//
// service 是纯 Node 层，不直接碰 Electron 窗口；bossKey/toggleTray/
// toggleMiniWindow 的真实实现由 main.js 在 initAdapter 之后经
// setShellActions 注入（老板键走适配器的 boss-key 控制器、托盘显隐走
// 主窗口、迷你窗走适配器的 setStealthMode）。未注入时（纯 Node 测试、
// 或主进程尚未就绪）返回明确的 SHELL_NOT_WIRED，不假装成功。
async function shellAction(name, params) {
  const fn = shellActions?.[name];
  if (typeof fn !== 'function') {
    const error = new Error(`壳层动作 ${name} 尚未接线（主进程未注入窗口操作）。`);
    error.code = 'SHELL_NOT_WIRED';
    throw error;
  }
  return fn(params || {});
}

register('shell.bossKey', (params) => shellAction('bossKey', params));
register('shell.toggleTray', (params) => shellAction('toggleTray', params));
register('shell.toggleMiniWindow', (params) => shellAction('toggleMiniWindow', params));

// ---- 可观测自检（Phase 6：真实动作，本机状态聚合） ----
//
// 只读进程内实测值，不发任何网络请求、不编数据：profile 基线状态、
// 路由熔断状态、封面统计（请求/失败率）、下载任务计数（执行器已启动时）、
// 已备流式计划数、服务版本。status：ok（正常）/ warn（有路由在退避或
// 封面失败率过半）/ error（子系统不可用）/ unknown（暂无数据，如 0 封面
// 请求、下载执行器尚未启动）。联网探针（首页/搜索/播放/联想三态检测，
// parity §8.1 后半段）仍待补，不在本动作里假装测过。
function selfCheckStatus() {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail: String(detail || '') });
  try {
    const p = profileStatus();
    add('profile', p.available ? 'ok' : 'error',
      p.available ? `基线 v${p.version}（${p.source}）` : '协议 profile 不可用');
  } catch (error) {
    add('profile', 'error', sanitizeErrorMessage(error?.message));
  }
  try {
    const health = healthStatus();
    const backingOff = health.routes.filter((route) => route.inBackoff);
    add('routes', backingOff.length ? 'warn' : 'ok',
      backingOff.length
        ? `${backingOff.length} 条路由在退避：${backingOff.map((route) => route.route).join('、')}`
        : `${health.routes.length} 条路由正常，有效顺序 ${health.effectiveOrder.join(' → ') || '（空）'}`);
  } catch (error) {
    add('routes', 'error', sanitizeErrorMessage(error?.message));
  }
  try {
    const stats = coverResolver.getCoverCacheStats();
    if (!stats.requests) add('cover', 'unknown', '暂无封面请求');
    else if (stats.failureRate > 0.5) add('cover', 'warn', `封面失败率 ${(stats.failureRate * 100).toFixed(0)}%（${stats.empty}/${stats.requests} 张无图）`);
    else add('cover', 'ok', `封面 ${stats.requests} 次请求，失败率 ${(stats.failureRate * 100).toFixed(0)}%`);
  } catch (error) {
    add('cover', 'error', sanitizeErrorMessage(error?.message));
  }
  if (!downloadRunner) {
    add('download', 'unknown', '下载执行器尚未启动');
  } else {
    try {
      const tasks = downloadRunner.list() || [];
      const byState = {};
      for (const task of tasks) byState[task.state || task.status || 'unknown'] = (byState[task.state || task.status || 'unknown'] || 0) + 1;
      add('download', 'ok', tasks.length
        ? `${tasks.length} 个任务：${Object.entries(byState).map(([state, count]) => `${state} ${count}`).join('、')}`
        : '无下载任务');
    } catch (error) {
      add('download', 'error', sanitizeErrorMessage(error?.message));
    }
  }
  add('streaming', 'ok', `${preparedStreams.size} 个已备流式计划`);
  add('service', started ? 'ok' : 'warn', started ? `hongguo-core ${SERVICE_VERSION}` : '服务未初始化');
  const overall = checks.some((item) => item.status === 'error') ? 'error'
    : checks.some((item) => item.status === 'warn') ? 'warn'
    : checks.every((item) => item.status === 'unknown') ? 'unknown' : 'ok';
  return { overall, at: new Date().toISOString(), checks };
}

register('observability.selfCheck', () => selfCheckStatus());

// ---- 占位动作（§9 命名空间齐全，业务留给对应 phase；只注册、不实现） ----

// search.suggest：搜索联想需联想端点实测后开通；渲染层目前用本机联想
// （SearchPanel 按搜索历史与已浏览剧名联想，不调本动作）。返回明确的
// NOT_WIRED，不编联想词、不假装成功。
registerPlaceholder('search.suggest', '搜索联想尚未接线（联想端点待实测后开通）。');

module.exports = {
  call,
  register,
  registerPlaceholder,
  isKnownAction,
  listActions,
  sanitizeParams,
  sanitizeErrorMessage,
  init,
  shutdown,
  refreshRemoteProfile,
  profileStatus,
  setShellActions,
  __setLoginStatusProviderForTests,
  __setDownloadDepsForTests,
  actions,
  SERVICE_VERSION,
  DEFAULT_ACTION_TIMEOUT_MS,
  __resetForTests,
  __setSeasonSearchForTests,
};
