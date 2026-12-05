// settings.js — 适配器侧设置（Phase 5）。
//
// getDefaultSettings：以 yuchen 主进程的默认设置为底（同 lineage），按审计清单修：
//   - 补 `show_danmaku_controls: true`（审计小项）；
//   - `streaming_enabled` 不设键（流式常开是产品决定，见 docs/product-decisions.md，
//     不留一个设置页上没有开关的死键）；
//   - `app_updates_enabled` 删除（自动检查更新已取消，死键不留）；
//   - `root`（下载目录）默认 `<userData>/downloads`（便携：跟随程序走，见 Phase 4）。
//
// 代理保存锁死修法（审计第 2 项）：
//   saveSettings 时只在代理相关键（proxy_enabled/mode/host/port/username/password）
//   真的变了才跑 validateProxyDraft + applyProxyWithTimeout；
//   代理校验/应用失败时只警告（返回 { success:true, proxyWarning }），
//   其余键照常落盘——改一个无关设置不再被存量非法代理配置卡住。
//   （旧行为：先对整份设置做校验 + 15 秒代理重应用，任一步失败就抛错不落盘。）
'use strict';

const path = require('node:path');

const PROXY_KEYS = ['proxy_enabled', 'proxy_mode', 'proxy_host', 'proxy_port', 'proxy_username', 'proxy_password'];
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

function getDefaultSettings(app) {
  return {
    root: app ? path.join(app.getPath('userData'), 'downloads') : '',
    // 文件命名模板：可用变量 剧名(series_title) 集数(vid_index) 标题(ep_title)
    name_format: '剧名 集数',
    max_concurrent: 3,
    ui_zoom: 1,
    download_quality: 'auto',
    download_metadata: false,
    custom_sources: [],
    // 看完一集后自动删除本地文件（边看边清，避免占用磁盘）
    auto_delete_watched: false,
    // 兼容模式：本机无法解码 HEVC 时自动转码为 H.264（解决「黑屏有声」）
    compat_mode: true,
    cache_next_episode: true,
    picture_in_picture_mode: 'custom',
    watch_updates_enabled: true,
    watch_sequels_enabled: true,
    watch_notifications_enabled: false,
    // 实验：红果 App 搜索优先；失败/空结果自动回退官网 API。
    search_app_enabled: false,
    // 语言偏好：auto 跟随系统；zh-CN / en-US（导航与部分设置有英文，其余仍中文）。
    locale: 'auto',
    // 播放器是否显示弹幕控制入口（审计小项补键；默认开）。
    show_danmaku_controls: true,
    // ===== 网络代理 =====
    // proxy_enabled: 是否启用代理（关闭时忽略系统代理，直连）
    // proxy_mode:    system=跟随系统/环境变量 · custom=手动指定 · direct=强制直连
    proxy_enabled: false,
    proxy_mode: 'system',
    proxy_host: '127.0.0.1',
    proxy_port: 7890,
    proxy_username: '',
    proxy_password: '',
    // 点关闭按钮时收进系统托盘后台运行（下载不中断），而非直接退出。
    // 默认关闭：点 X 必须是真退出（任务管理器零残留）；只在设置里明确开启时收托盘。
    close_to_tray: false,
  };
}

// ---- 代理：解析 / 校验 / 应用（yuchen 主进程同款逻辑，精简后移入适配器） ----

const originalProxyEnv = Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, process.env[key]]));
let activeProxyAuth = null;
const sessionProxyConfigs = new WeakMap();
let proxyApplyVersion = 0;
let desiredProxyConfig = null;

function snapshotProxyUrl(targetUrl = 'https://www.baidu.com') {
  let target;
  try { target = new URL(targetUrl); } catch (_) { return null; }
  if (!target.host) return null;
  const protocol = target.protocol.split(':', 1)[0];
  const hostname = target.host.replace(/:\d*$/, '');
  const port = parseInt(target.port, 10) || { ftp: 21, gopher: 70, http: 80, https: 443, ws: 80, wss: 443 }[protocol] || 0;
  const env = (key) => originalProxyEnv[key.toLowerCase()] || originalProxyEnv[key.toUpperCase()] || '';
  const bypass = env('no_proxy').toLowerCase();
  if (bypass === '*') return null;
  if (bypass && bypass.split(/[,\s]/).some((entry) => {
    if (!entry) return false;
    const match = entry.match(/^(.+):(\d+)$/);
    const host = match ? match[1] : entry;
    const bypassPort = match ? parseInt(match[2], 10) : 0;
    if (bypassPort && bypassPort !== port) return false;
    if (!/^[.*]/.test(host)) return hostname === host;
    return hostname.endsWith(host.startsWith('*') ? host.slice(1) : host);
  })) return null;
  const proxy = env(`${protocol}_proxy`) || env('all_proxy');
  return proxy ? (proxy.includes('://') ? proxy : `${protocol}://${proxy}`) : null;
}

function resolveProxyConfig(settings) {
  const s = settings || {};
  if (s.proxy_enabled !== true) return { mode: 'direct', url: null };
  const mode = s.proxy_mode || 'system';
  if (mode === 'direct') return { mode: 'direct', url: null };
  if (mode === 'custom') {
    const host = String(s.proxy_host || '').trim();
    const port = String(s.proxy_port || '').trim();
    if (!host) return { mode: 'custom', url: null };
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(host) ? host : `http://${host}`);
      if (!port && !/:\d+\/?$/.test(host)) return { mode: 'custom', url: null };
      if (port) {
        if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return { mode: 'custom', url: null };
        url.port = port;
      }
      if (String(s.proxy_username || '').trim()) {
        url.username = encodeURIComponent(String(s.proxy_username).trim());
        url.password = encodeURIComponent(String(s.proxy_password || ''));
      }
      return { mode: 'custom', url: url.toString().replace(/\/$/, '') };
    } catch (_) { return { mode: 'custom', url: null }; }
  }
  return { mode: 'system', url: snapshotProxyUrl() };
}

function proxyRuleForSession(resolved) {
  let url;
  try { url = new URL(resolved.url); } catch (_) { return null; }
  const protocol = (url.protocol || 'http:').replace(/:$/, '').toLowerCase();
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const hostname = host.includes(':') ? `[${host}]` : host;
  if (!hostname) return null;
  const port = url.port;
  return {
    rule: port ? `${protocol}://${hostname}:${port}` : `${protocol}://${hostname}`,
    auth: url.username ? {
      host,
      port: port ? Number(port) : (protocol === 'https' ? 443 : protocol.startsWith('socks') ? 1080 : 80),
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password || ''),
    } : null,
  };
}

function applyProxyToEnv(resolved) {
  for (const key of PROXY_ENV_KEYS) {
    if (resolved.mode === 'system') {
      if (originalProxyEnv[key] !== undefined) process.env[key] = originalProxyEnv[key];
      else delete process.env[key];
    } else if (resolved.mode === 'custom' && resolved.url && key.toLowerCase() !== 'no_proxy') {
      process.env[key] = resolved.url;
    } else {
      delete process.env[key];
    }
  }
}

async function applyProxyToSession(resolved, sessions, version = proxyApplyVersion) {
  const { session } = require('electron');
  const targets = (sessions && sessions.length ? sessions : [session.defaultSession]).filter(Boolean);
  let auth = null;
  let config = { mode: resolved.mode === 'direct' ? 'direct' : 'system' };
  if (resolved.mode === 'custom' && resolved.url) {
    const built = proxyRuleForSession(resolved);
    if (!built) throw new Error('代理地址无效');
    auth = built.auth;
    config = { mode: 'fixed_servers', proxyRules: built.rule };
  }
  const key = JSON.stringify([config, auth]);
  await Promise.all(targets.map(async (ses) => {
    if (sessionProxyConfigs.get(ses) !== key) {
      await ses.setProxy(config);
      await ses.clearAuthCache?.();
      await ses.closeAllConnections?.();
    }
    if (version !== proxyApplyVersion) {
      sessionProxyConfigs.delete(ses);
      await applyProxyToSession(desiredProxyConfig, [ses], proxyApplyVersion);
      throw new Error('代理设置已被更新');
    }
    sessionProxyConfigs.set(ses, key);
  }));
  if (version === proxyApplyVersion) activeProxyAuth = auth;
}

async function applyProxySettings(settings) {
  const resolved = resolveProxyConfig(settings);
  const version = ++proxyApplyVersion;
  desiredProxyConfig = resolved;
  try { await applyProxyToSession(resolved, undefined, version); }
  catch (_) { throw new Error('设置网络代理失败，请重试。'); }
  if (version !== proxyApplyVersion) throw new Error('代理设置已被更新');
  applyProxyToEnv(resolved);
  return resolved;
}

function validateProxyDraft(settings) {
  const s = settings || {};
  if (s.proxy_enabled !== true) return;
  const mode = s.proxy_mode || 'system';
  if (!['system', 'custom', 'direct'].includes(mode)) throw new Error('不支持的代理模式');
  if (mode !== 'custom') return;
  const resolved = resolveProxyConfig(s);
  if (!resolved.url) throw new Error('请填写完整的代理地址与端口');
  let url;
  try { url = new URL(resolved.url); } catch (_) { throw new Error('代理地址格式无效'); }
  if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(url.protocol)) throw new Error('仅支持 HTTP、HTTPS、SOCKS4 或 SOCKS5 代理');
  if (!url.hostname) throw new Error('代理地址格式无效');
  if (!proxyRuleForSession(resolved)) throw new Error('代理地址无法用于系统网络设置');
}

function applyProxyWithTimeout(settings, timeoutMs) {
  let timer;
  return Promise.race([
    applyProxySettings(settings),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('代理启动超时')), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

/** 启动时先尝试已保存代理；坏配置临时直连，保证窗口能打开让用户修复。 */
async function applyProxyForStartup(settings) {
  try {
    validateProxyDraft(settings);
    await applyProxyWithTimeout(settings, 15000);
    return { fallback: false, reason: '', fallbackError: '' };
  } catch (error) {
    let fallbackError = '';
    try { await applyProxyWithTimeout({ ...settings, proxy_enabled: false, proxy_mode: 'direct' }, 5000); }
    catch (fallback) { fallbackError = fallback.message; }
    return { fallback: true, reason: error.message, fallbackError };
  }
}

function proxyKeysChanged(before, after) {
  return PROXY_KEYS.some((key) => String(before?.[key] ?? '') !== String(after?.[key] ?? ''));
}

function matchesProxyAuth(authInfo) {
  if (!authInfo?.isProxy || !activeProxyAuth) return false;
  const host = String(authInfo.host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === activeProxyAuth.host && Number(authInfo.port) === activeProxyAuth.port;
}

function publicProxyUrl(value) {
  if (!value) return null;
  try { const url = new URL(value); url.username = ''; url.password = ''; return url.toString(); }
  catch (_) { return '(代理地址已隐藏)'; }
}

module.exports = {
  getDefaultSettings,
  PROXY_KEYS,
  resolveProxyConfig,
  validateProxyDraft,
  applyProxySettings,
  applyProxyWithTimeout,
  applyProxyForStartup,
  proxyKeysChanged,
  matchesProxyAuth,
  publicProxyUrl,
  getActiveProxyAuth: () => activeProxyAuth,
};
