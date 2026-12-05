// service.js — 核心服务（Phase 1）。
// Action + JSON 驱动：渲染层经主进程 IPC（`core:call`，见 main.js）调 call(action, params)。
//
// 设计（与 docs/parity-checklist.md §9、调研报告 §8.1 对齐；方案级别见 docs/solution-priority.md）：
//   - 统一入口 call(action, params)，统一返回 { ok, result, error }；
//   - 动作注册表按命名空间组织：core.* / cover.* / stream.* / search.* / catalog.* /
//     library.* / account.* / danmaku.* / download.* / playback.* / shell.* / observability.*；
//   - 真实动作只接 Phase 0 已验证的引擎纯函数/服务（融合，2 级）；其余命名空间的动作
//     先注册占位，返回 { ok:false, error: 'not implemented: <action>' }，不提前实现业务；
//   - 单个动作失败（抛错/超时/参数非法）只返回 { ok:false }，不拖垮服务；
//   - 协议 profile（protocol-profile.js）只含协议数据（端点、字段表、超时、重试），
//     不含开关与指令；启动加载随包基线并 Ed25519 强制验签，远端覆盖默认关闭。
// 约定：动作名一律 `<命名空间>.<动词>`；每个动作只收一个 JSON params 对象、只返回 JSON。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const coverResolver = require('./cover-resolver');
const profile = require('./protocol-profile');
const requestLog = require('./app-request-log');
const routeHealth = require('./route-health');
const { SOURCE_IDS } = require('./source-order');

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

function init({ userDataDir, profileRemoteUrl: remoteUrl, appVersion = '', publicKey, baselinePath } = {}) {
  if (started) return profileStatus();
  started = true;
  if (typeof remoteUrl === 'string' && remoteUrl.trim()) profileRemoteUrl = remoteUrl.trim();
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
  requestLog.resetConfiguration();
}

// ---- 真实动作 ----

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
    excludeUrls: params.excludeUrls,
  });
});

register('cover.stats', () => coverResolver.getCoverCacheStats());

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

registerPlaceholder('cover.prefetch');

registerPlaceholder('stream.resolve');
registerPlaceholder('stream.routes');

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

registerPlaceholder('playback.prepare');
registerPlaceholder('playback.quality');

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
};
