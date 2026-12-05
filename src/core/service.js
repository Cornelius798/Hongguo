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

function register(action, handler, { timeoutMs = DEFAULT_ACTION_TIMEOUT_MS, implemented = true } = {}) {
  if (typeof action !== 'string' || !action || typeof handler !== 'function') {
    throw new Error('service.register: action 与 handler 必填');
  }
  if (actions.has(action)) throw new Error(`service.register: 动作已注册：${action}`);
  actions.set(action, { handler, timeoutMs, implemented });
}

function registerPlaceholder(action) {
  register(action, () => {
    throw new Error(`not implemented: ${action}`);
  }, { implemented: false });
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
    return { ok: false, error: sanitizeErrorMessage(error && error.message ? error.message : String(error)) };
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

function init({ userDataDir, profileRemoteUrl: remoteUrl, appVersion = '', publicKey, baselinePath, remoteSignerUrl, streamingFetchImpl: fetchImpl } = {}) {
  if (started) return profileStatus();
  started = true;
  if (typeof remoteUrl === 'string' && remoteUrl.trim()) profileRemoteUrl = remoteUrl.trim();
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
register('observability.health', () => {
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
});

// ---- 占位动作（§9 命名空间齐全，业务留给对应 phase；只注册、不实现） ----

registerPlaceholder('search.query');
registerPlaceholder('search.suggest');

registerPlaceholder('catalog.home');
registerPlaceholder('catalog.detail');
registerPlaceholder('catalog.ranking');

registerPlaceholder('library.history');
registerPlaceholder('library.favorites');
registerPlaceholder('library.resume');

registerPlaceholder('account.status');
registerPlaceholder('account.login');
registerPlaceholder('account.logout');
registerPlaceholder('account.sync');

registerPlaceholder('danmaku.fetch');
registerPlaceholder('danmaku.send');

registerPlaceholder('download.create');
registerPlaceholder('download.list');
registerPlaceholder('download.pause');
registerPlaceholder('download.resume');
registerPlaceholder('download.cancel');

registerPlaceholder('shell.bossKey');
registerPlaceholder('shell.toggleTray');
registerPlaceholder('shell.toggleMiniWindow');

registerPlaceholder('observability.selfCheck');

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
  actions,
  SERVICE_VERSION,
  DEFAULT_ACTION_TIMEOUT_MS,
  __resetForTests,
  __setSeasonSearchForTests,
};
