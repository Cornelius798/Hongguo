// yuchen-api.js — preload 契约适配器（Phase 5）。
//
// 渲染层（yuchen 壳的 App.jsx / Player.jsx / Browse.jsx 等）只认
// `window.electronAPI` 上那 119 个方法名 + 28 个 on* 事件；
// 引擎这边只有 service.call(Action+JSON) 与 store。
// 本模块是两者之间的翻译层：每个方法标明三态——
//   直通：直接调 service.call / store；
//   翻译：把 UI 要的形状（分集 detail、下载任务视图、观看记录…）
//         从 registry / playback / download-runner 里拼出来；
//   stub：引擎里没有对应能力，返回明确的未接线错误或安全空值，
//         绝不编数据、绝不假装成功。
// 事件推送：主进程调 ctx.emit(name, payload)，经 'yuchen:event' 通道
// 发给渲染进程；preload 按 name 分发给各 on* 订阅。
// 下载进度：引擎没有推送，适配器每秒轮询 download.list 做差分推送
// （yuchen 原来也是轮询思路；频率 1s，任务为空时不发事件）。
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const service = require('../core/service');
const store = require('../store');
const settingsAdapter = require('./settings');
const streamProtocol = require('./stream-protocol');
const transcode = require('./transcode');
const watchHistory = require('./watch-history');
const codecCapability = require('../core/codec-capability');
const customSource = require('../core/custom-source');
const { createMediaAccess } = require('../native/media-access');

const NOT_WIRED = (what) => ({ success: false, error: `${what}未接线` });
const APP_ID = 'io.github.Cornelius798.Hongguo';
const RELEASE_NOTES = [
  {
    version: '1.0.3',
    date: '2026-12-06',
    notes: [
      '修复：详情页点“立即播放”直接进独立播放页，不再跳到剧库网格。',
      '修复：HEVC-only 的集自动走 H.265→H.264 转码播放，不再卡在“只有 HEVC 片源”；提示卡上加了“转码后播放”。',
      '修复：横屏播放页视频铺满窗口，提示不再与控制条重叠。',
      '移除：顶栏 QQ 群入口与上游发布页/参考链接。',
      '修复：剧库卡片集数按登记集数显示，不再是“共 0 集”。',
      '修复：点 X 默认真正退出应用，任务管理器不再残留进程；转码子进程随主进程一起退出。',
    ],
  },
  {
    version: '1.0.0',
    date: '2026-12-05',
    notes: [
      '全新 Hongguo：红果短剧剧库、详情、搜索与榜单。',
      '独立播放页：流式解密播放、画质阶梯、无缝连播、自动找下一季。',
      '本机无法解码 HEVC 时自动转码为 H.264 播放。',
      '下载管理：断点续传、批量下载、已下载剧集本地播放。',
    ],
  },
];

const CATEGORIES = [
  { id: 'real-drama', label: '真人剧' },
  { id: 'comic-drama', label: '漫剧' },
  { id: 'ai-drama', label: 'AI 短剧' },
  { id: 'comic', label: '漫画' },
  { id: 'hot-drama', label: '热门短剧' },
  { id: 'hot-real-drama', label: '热门真人剧' },
  { id: 'hot-comic-drama', label: '热门漫剧' },
  { id: 'hot-ai-drama', label: '热门 AI 短剧' },
];

const isSeriesId = (value) => /^\d{1,30}$/.test(String(value || ''));

// ---- 小工具 ----

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function pickEpisodeFields(episode) {
  return {
    vid: String(episode?.vid || ''),
    vid_index: Number(episode?.vid_index ?? episode?.vidIndex ?? 0),
    ep_title: episode?.ep_title || episode?.episodeTitle || episode?.title || '',
    locked: episode?.locked === true,
    status: 'none',
    fileUrl: '',
    fileSize: 0,
    taskId: '',
    actualQuality: episode?.actualQuality ?? null,
  };
}

function seriesToListItem(entry) {
  return {
    series_id: String(entry.series_id),
    series_title: entry.series_title || '',
    cover: entry.cover || '',
    total: Number(entry.total || entry.episodes?.length || 0),
    episode_count: Number(entry.episodes?.length || entry.total || 0),
    updatedAt: entry.updatedAt || 0,
    dismissed: entry.dismissed === true,
    forgotten: entry.forgotten === true,
  };
}

async function serviceCall(action, params) {
  try {
    const res = await service.call(action, params || {});
    return res;
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

function unwrap(res) {
  // service.call 返回 { ok, result?, error? }；取 result，失败时抛错给上层转 {success:false}。
  if (!res || res.ok !== true) throw new Error(res?.error || '引擎调用失败');
  return res.result;
}

// 取流失败透传（Phase 6）：service.call 失败时带的 code/sources（已按白名单
// 脱敏，只留 {source, code}）原样交给 Player，供画质梯/显式拒绝决策用
// （EMPTY_RESPONSE 停降档、HTTP_403/429 停重试）；不透传 message 等诊断文本。
function failureFromService(prepared, fallbackMessage) {
  return {
    success: false,
    error: prepared?.error || fallbackMessage,
    ...(typeof prepared?.code === 'string' && prepared.code ? { code: prepared.code } : {}),
    ...(Array.isArray(prepared?.sources) ? { sources: prepared.sources } : {}),
  };
}

// ---- 适配器工厂 ----

function createAdapter(deps) {
  const app = deps.app;
  const getWindow = deps.getWindow;
  const mediaAccess = createMediaAccess(deps.devUrl || '');
  const state = {
    layout: 'landscape',
    stealth: false,
    alwaysOnTop: false,
    episodePanelOpen: false,
    bossKey: null,
    lastDownloadTasks: new Map(),
    pollTimer: null,
    watchRefresh: null,
  };

  function emit(name, payload) {
    try {
      const win = getWindow();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('yuchen:event', name, payload);
      }
    } catch (_) { /* 窗口已关 */ }
  }

  function readSettings() {
    let stored = {};
    try { stored = store.getSettings() || {}; } catch (_) { /* 读不到用默认 */ }
    return { ...settingsAdapter.getDefaultSettings(app), ...stored };
  }

  function writeSettings(next) {
    store.saveSettings(next);
    return next;
  }

  // ---- 设置 ----
  async function getSettings() {
    const settings = readSettings();
    return settings;
  }

  async function saveSettings(draft) {
    const before = readSettings();
    const next = { ...before, ...(draft || {}) };
    // 死键清理：自动检查更新已取消（app_updates_enabled）、流式常开无开关
    // （streaming_enabled），即使旧配置或旧 UI 提交了也丢掉，不留死键。
    delete next.app_updates_enabled;
    delete next.streaming_enabled;
    // 审计第 2 项修法：只有代理相关键真的变了才校验/应用；
    // 代理失败只警告不阻塞落盘（其余设置照常保存）。
    let proxyWarning = '';
    if (settingsAdapter.proxyKeysChanged(before, next)) {
      try {
        settingsAdapter.validateProxyDraft(next);
        await settingsAdapter.applyProxyWithTimeout(next, 15000);
      } catch (error) {
        proxyWarning = error?.message || '代理设置未生效，已按直连保存。';
      }
    }
    writeSettings(next);
    emit('settings-changed', { settings: next, proxyWarning });
    return { success: true, settings: next, ...(proxyWarning ? { proxyWarning } : {}) };
  }

  async function testProxy(draft) {
    const { session, net } = require('electron');
    const settings = { ...readSettings(), ...(draft || {}) };
    try { settingsAdapter.validateProxyDraft(settings); } catch (error) {
      return { success: false, error: error.message };
    }
    const resolved = settingsAdapter.resolveProxyConfig(settings);
    if (resolved.mode === 'direct' || !resolved.url) return { success: true, mode: resolved.mode, url: null, note: '当前为直连，无需测试代理。' };
    const testSession = session.fromPartition(`proxy-test-${crypto.randomUUID()}`);
    try {
      // 用独立 session 应用同一条规则，再真实请求一次，测的是连通性不是规则文本。
      const rule = (() => {
        try {
          const url = new URL(resolved.url);
          const protocol = url.protocol.replace(/:$/, '');
          return `${protocol}://${url.hostname}${url.port ? `:${url.port}` : ''}`;
        } catch (_) { return null; }
      })();
      if (!rule) return { success: false, error: '代理地址无效' };
      await testSession.setProxy({ mode: 'fixed_servers', proxyRules: rule });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await net.fetch('https://www.baidu.com', { session: testSession, signal: controller.signal });
        await res.arrayBuffer().catch(() => null);
        if (!res.ok) return { success: false, error: `代理连通但目标返回 HTTP ${res.status}` };
        return { success: true, mode: resolved.mode, url: settingsAdapter.publicProxyUrl(resolved.url) };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return { success: false, error: error?.name === 'AbortError' ? '代理连接超时（10 秒）' : (error?.message || '代理连接失败') };
    } finally {
      try { await testSession.clearStorageData(); } catch (_) { /* 忽略 */ }
    }
  }

  // ---- 账号（状态查通；扫码登录本体待账号 phase，见 service account.*） ----
  async function getAccountStatus() {
    const res = await serviceCall('account.status');
    if (!res.ok) return { loggedIn: false, error: res.error };
    return res.result || { loggedIn: false };
  }

  async function startAccountLogin() {
    const res = await serviceCall('account.login');
    if (!res.ok) return { success: false, error: res.error, code: 'ACCOUNT_LOGIN_NOT_WIRED' };
    return res.result;
  }

  async function pollAccountLogin() {
    const res = await serviceCall('account.login', { poll: true });
    if (!res.ok) return { success: false, error: res.error, code: 'ACCOUNT_LOGIN_NOT_WIRED' };
    return res.result;
  }

  async function cancelAccountLogin() {
    return { success: true };
  }

  async function logoutAccount() {
    const res = await serviceCall('account.logout');
    if (!res.ok) return { success: false, error: res.error };
    emit('account-updated', { loggedIn: false });
    return res.result ?? { success: true };
  }

  async function openAccountWebLogin() {
    const { shell } = require('electron');
    await shell.openExternal('https://www.hongguo.com/');
    return { success: true };
  }

  async function getAccountHistory() {
    const status = await getAccountStatus();
    if (!status.loggedIn) return { success: false, error: '未登录红果账号', code: 'ACCOUNT_NOT_LOGGED_IN' };
    return { success: true, items: [] };
  }

  async function playAccountHistory(item) {
    const status = await getAccountStatus();
    if (!status.loggedIn) return { success: false, error: '未登录红果账号', code: 'ACCOUNT_NOT_LOGGED_IN' };
    if (!item?.series_id) return { success: false, error: '缺少剧集信息' };
    return playSeries({ seriesId: String(item.series_id), vidIndex: Number(item.vid_index) || 1 });
  }

  // ---- 封面 ----
  async function getCover(params = {}) {
    const res = await serviceCall('cover.resolve', {
      url: params.url || '',
      seriesId: params.seriesId || '',
      title: params.title || '',
      episodeCount: params.episodeCount || 0,
      size: params.size || 'card',
    });
    if (!res.ok) return { success: false, error: res.error };
    const result = res.result || {};
    return { success: true, url: result.url || '', candidates: result.candidates || [] };
  }

  async function evictCover(params = {}) {
    const url = typeof params === 'string' ? params : (params.url || '');
    if (!url) return { success: false, error: '缺少封面地址' };
    // 封面磁盘缓存是内容寻址的（cover-resolver），单条逐出无对应接口；
    // 这里只做内存侧无操作，返回成功让调用方刷新即可，不假装逐出了磁盘。
    return { success: true, evicted: false, note: '封面缓存为内容寻址，未做单条逐出；刷新后会重新解析。' };
  }

  // ---- 窗口 / 托盘 / 老板键 ----
  // 注意返回形状必须与 yuchen 原版一致（渲染层直接拿返回值当状态用）：
  //   getWindowLayout → 布局字符串本身（'landscape' | 'portrait'）；
  //   setWindowLayout(mode: string) → { success, mode }；
  //   getAlwaysOnTop / setAlwaysOnTop → 布尔值本身；
  //   setStealthMode(enabled: boolean) → { success }。
  function getWindowLayout() {
    return state.layout;
  }

  async function setWindowLayout(mode) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return { success: false, error: '窗口不存在' };
    const next = typeof mode === 'string' ? mode : (mode?.layout || mode?.mode || '');
    if (!['portrait', 'landscape'].includes(next)) return { success: false, error: '无法切换窗口布局' };
    if (state.stealth) return { success: false, error: '请先退出隐身小窗' };
    if (next === state.layout) return { success: true, mode: next };
    state.layout = next;
    const { fitWindowBounds } = require('./window-layout');
    try {
      const { screen } = require('electron');
      const bounds = win.getBounds();
      const display = screen.getDisplayMatching(bounds);
      const fitted = fitWindowBounds(next, bounds, display.workArea);
      if (fitted) win.setBounds(fitted);
    } catch (_) { /* 布局切换失败不阻塞 */ }
    emit('window-layout-changed', { layout: next });
    return { success: true, mode: next };
  }

  async function setStealthMode(enabled) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return { success: false, error: '窗口不存在' };
    const on = enabled === true || enabled?.enabled === true;
    if (on && win.isFullScreen()) return { success: false, error: '请先退出全屏，再开启隐身小窗' };
    state.stealth = on;
    try {
      if (on) {
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setSize(430, 760);
        win.setMinimumSize(430, 760);
      } else {
        win.setAlwaysOnTop(state.alwaysOnTop, 'normal');
        win.setMinimumSize(480, 320);
        const { fitWindowBounds } = require('./window-layout');
        const { screen } = require('electron');
        const bounds = win.getBounds();
        const fitted = fitWindowBounds(state.layout, bounds, screen.getDisplayMatching(bounds).workArea);
        if (fitted) win.setBounds(fitted);
      }
    } catch (_) { /* 忽略 */ }
    emit('stealth-state', { enabled: on, concealed: false });
    return { success: true };
  }

  function getAlwaysOnTop() {
    const win = getWindow();
    return win && !win.isDestroyed() ? win.isAlwaysOnTop() : state.alwaysOnTop;
  }

  async function setAlwaysOnTop(value) {
    const win = getWindow();
    const enabled = value === true || value?.enabled === true;
    state.alwaysOnTop = enabled;
    try { if (win && !win.isDestroyed()) win.setAlwaysOnTop(enabled, 'floating'); } catch (_) { /* 忽略 */ }
    return enabled;
  }

  function windowIsMaximized() {
    const win = getWindow();
    return Boolean(win && !win.isDestroyed() && win.isMaximized());
  }

  async function windowMinimize() {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.minimize();
    return { success: true };
  }

  async function windowToggleMaximize() {
    const win = getWindow();
    if (!win || win.isDestroyed()) return { success: false, error: '窗口不存在' };
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return { success: true, maximized: win.isMaximized() };
  }

  async function windowClose() {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.close();
    return { success: true };
  }

  function getBossKeyState() {
    if (state.bossKey) return { success: true, ...state.bossKey.getState() };
    return { success: true, enabled: false, accelerator: '', registered: false, hidden: false };
  }

  async function setBossKey(payload = {}) {
    const { globalShortcut } = require('electron');
    const { normalizeBossKey, createBossKeyController } = require('./boss-key');
    const config = normalizeBossKey({ enabled: payload.enabled === true, accelerator: payload.accelerator || '' });
    if (!state.bossKey) {
      state.bossKey = createBossKeyController({
        globalShortcut,
        getWindows: () => {
          const { BrowserWindow } = require('electron');
          return BrowserWindow.getAllWindows();
        },
        getMainWindow: getWindow,
        store,
        dock: null,
      });
      try { state.bossKey.start(); } catch (_) { /* 启动时注册失败只记错，不阻塞 */ }
    }
    const result = state.bossKey.set(config);
    return { success: true, ...result };
  }

  async function changeWindowZoom(payload = {}) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return { success: false, error: '窗口不存在' };
    const zoom = Number(payload.zoom ?? payload.value);
    if (!Number.isFinite(zoom) || zoom < 0.5 || zoom > 2) return { success: false, error: '缩放比例无效' };
    try {
      win.webContents.setZoomFactor(zoom);
      const settings = readSettings();
      settings.ui_zoom = zoom;
      writeSettings(settings);
      emit('interface-zoom-changed', { zoom });
      return { success: true, zoom };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async function setEpisodePanelOpen(payload = {}) {
    state.episodePanelOpen = payload.open === true;
    return { success: true, open: state.episodePanelOpen };
  }

  async function searchWindowShow() {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    emit('navigate', { page: 'download' });
    return { success: true };
  }

  // ---- 应用信息 / 更新 / 诊断 / 存储 ----
  function getAppInfo() {
    return {
      success: true,
      name: 'Hongguo',
      productName: 'Hongguo',
      brand: '红果',
      version: (() => { try { return app.getVersion(); } catch (_) { return '1.0.3'; } })(),
      appId: APP_ID,
      platform: process.platform,
      arch: process.arch,
      preview: false,
    };
  }

  function getReleaseNotes() {
    return { success: true, notes: RELEASE_NOTES };
  }

  async function checkAppUpdate() {
    return { success: false, error: '自动检查更新已取消（用户决定：不做自动更新）。', code: 'UPDATE_CHECK_DISABLED' };
  }

  function getAppUpdateState() {
    return { success: true, state: 'disabled', note: '自动检查更新已取消。' };
  }

  async function openAppUpdate() {
    return { success: false, error: '自动检查更新已取消。', code: 'UPDATE_CHECK_DISABLED' };
  }

  async function getPlaybackDiagnostics() {
    const res = await serviceCall('observability.health');
    const online = streamProtocol.onlineCacheStatus();
    return {
      success: true,
      health: res.ok ? res.result : { ok: false, error: res.error },
      onlineCache: online,
      compat: transcode.getFfmpegStatus(),
      codec: codecCapability.getCodecCapability(),
    };
  }

  async function exportDiagnostics() {
    const diag = await getPlaybackDiagnostics();
    const dir = app.getPath('userData');
    const file = path.join(dir, `diagnostics-${new Date().toISOString().slice(0, 10)}.json`);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(file, JSON.stringify(diag, null, 2), 'utf8');
    return { success: true, path: file };
  }

  // 渲染层 ErrorBoundary 落盘：真机再崩，错进 userData/logs/crash-<日>.log，
  // 不用再靠用户截图猜。只记错，不弹框、不阻塞；写盘失败也只回 success:false。
  async function logRendererError(payload = {}) {
    try {
      const message = String(payload?.message || 'unknown renderer error');
      const stack = String(payload?.stack || '');
      const componentStack = String(payload?.componentStack || '');
      const day = new Date().toISOString().slice(0, 10);
      let dir = '';
      try { dir = app.getPath('userData'); } catch (_) { /* 未就绪退到临时目录 */ }
      const file = dir
        ? path.join(dir, 'logs', `crash-${day}.log`)
        : path.join(os.tmpdir(), `hongguo-crash-${day}.log`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${new Date().toISOString()} [renderer-ui-error] ${message}\n${stack}\n${componentStack}\n`, 'utf8');
      return { success: true, file };
    } catch (error) {
      return { success: false, error: error?.message || String(error) };
    }
  }

  async function getStorageUsage() {
    const dir = app.getPath('userData');
    const breakdown = {};
    let total = 0;
    const names = ['state.json', 'playback.json', 'download-tasks.json', 'merge-tasks.json', 'announcements.json'];
    for (const name of names) {
      try {
        const stat = await fsp.stat(path.join(dir, name));
        breakdown[name] = stat.size;
        total += stat.size;
      } catch (_) { breakdown[name] = 0; }
    }
    try {
      const compat = await transcode.compatCacheStatus();
      breakdown['compat-cache'] = compat.bytes;
      total += compat.bytes;
    } catch (_) { breakdown['compat-cache'] = 0; }
    return { success: true, total, breakdown, dir };
  }

  function getStorageRecovery() {
    return { success: true, hasBackup: false, note: '本版本没有自动存储备份；数据文件损坏时需手动恢复。' };
  }

  async function restoreStorageBackup() {
    return { success: false, error: '没有可用的存储备份。', code: 'NO_BACKUP' };
  }

  // ---- 文件 / 外部 ----
  async function selectFolder() {
    const { dialog } = require('electron');
    const win = getWindow();
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return { success: false, canceled: true };
    return { success: true, path: res.filePaths[0] };
  }

  async function openFolder(payload = {}) {
    const { shell } = require('electron');
    const dir = payload.path || payload.dir || readSettings().root || app.getPath('downloads');
    await shell.openPath(dir);
    return { success: true };
  }

  async function showInFolder(payload = {}) {
    const { shell } = require('electron');
    const file = typeof payload === 'string' ? payload : (payload.path || payload.filePath || '');
    if (!file) return { success: false, error: '缺少文件路径' };
    shell.showItemInFolder(file);
    return { success: true };
  }

  async function openExternalUrl(payload = {}) {
    const { shell } = require('electron');
    const url = typeof payload === 'string' ? payload : (payload.url || '');
    if (!/^https?:\/\//.test(url)) return { success: false, error: '只支持 http(s) 链接' };
    await shell.openExternal(url);
    return { success: true };
  }

  async function openEpisodeExternal(payload = {}) {
    return openExternalUrl(payload);
  }

  async function openLocalPlayback(payload = {}) {
    const file = typeof payload === 'string' ? payload : (payload.filePath || payload.path || '');
    if (!file) return { success: false, error: '缺少文件路径' };
    try {
      const stat = await fsp.stat(file);
      if (!stat.isFile()) return { success: false, error: '不是文件' };
    } catch (_) {
      return { success: false, error: '文件不存在' };
    }
    const url = mediaAccess.localUrl(file, (candidate) => { try { return fs.existsSync(candidate); } catch (_) { return false; } });
    return { success: true, url };
  }

  async function releaseLocalPlayback() {
    return { success: true };
  }

  async function checkLocalFile(payload = {}) {
    const file = typeof payload === 'string' ? payload : (payload.filePath || payload.path || '');
    if (!file) return { success: false, error: '缺少文件路径' };
    try {
      const stat = await fsp.stat(file);
      return { success: true, exists: stat.isFile(), size: stat.size };
    } catch (_) {
      return { success: true, exists: false, size: 0 };
    }
  }

  // ---- 剧库 / 分集 ----
  function getSeries() {
    try { return asArray(store.getSeries()); } catch (_) { return []; }
  }

  function saveSeriesList(list) {
    store.saveSeries(list);
  }

  function findSeriesEntry(seriesId) {
    return getSeries().find((item) => String(item.series_id) === String(seriesId)) || null;
  }

  function upsertSeries(entry) {
    const list = getSeries();
    const index = list.findIndex((item) => String(item.series_id) === String(entry.series_id));
    const merged = index >= 0 ? { ...list[index], ...entry, updatedAt: Date.now() } : { ...entry, updatedAt: Date.now() };
    if (index >= 0) list[index] = merged;
    else list.unshift(merged);
    saveSeriesList(list);
    return merged;
  }

  async function getSeriesList() {
    return getSeries()
      .filter((item) => item.dismissed !== true && item.forgotten !== true)
      .map(seriesToListItem);
  }

  async function addSeries(payload = {}) {
    const seriesId = String(payload.series_id || payload.seriesId || '');
    if (!isSeriesId(seriesId)) return { success: false, error: '剧集编号无效' };
    const title = String(payload.series_title || payload.seriesTitle || '').trim();
    if (!title) return { success: false, error: '剧名不能为空' };
    upsertSeries({
      series_id: seriesId,
      series_title: title,
      cover: payload.cover || '',
      total: Number(payload.total || payload.episode_count || 0),
      episodes: asArray(payload.episodes),
    });
    emit('watch-history-updated', { seriesId });
    return { success: true };
  }

  async function removeSeries(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    if (!seriesId) return { success: false, error: '缺少剧集编号' };
    saveSeriesList(getSeries().filter((item) => String(item.series_id) !== seriesId));
    try {
      const playback = store.getPlayback() || {};
      delete playback[seriesId];
      store.savePlayback(playback);
    } catch (_) { /* 忽略 */ }
    emit('watch-history-updated', { seriesId, removed: true });
    return { success: true };
  }

  async function dismissSeries(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    upsertSeries({ ...entry, dismissed: true });
    return { success: true };
  }

  async function forgetSeries(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    upsertSeries({ ...entry, forgotten: true });
    return { success: true };
  }

  async function restoreSeries(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    upsertSeries({ ...entry, dismissed: false, forgotten: false });
    return { success: true };
  }

  async function updateSeriesInfo(payload = {}) {
    const seriesId = String(payload.series_id || payload.seriesId || '');
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    const patch = {};
    if (typeof payload.series_title === 'string') patch.series_title = payload.series_title;
    if (typeof payload.cover === 'string') patch.cover = payload.cover;
    if (Number(payload.total) > 0) patch.total = Number(payload.total);
    upsertSeries({ ...entry, ...patch });
    return { success: true };
  }

  async function updateWatchHistoryCover(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    const url = typeof payload === 'object' ? (payload.cover || payload.url || '') : '';
    const entry = findSeriesEntry(seriesId);
    if (!entry || !url) return { success: false, error: '缺少剧集或封面' };
    upsertSeries({ ...entry, cover: url });
    return { success: true };
  }

  async function updateSeriesCover(payload = {}) {
    return updateWatchHistoryCover(payload);
  }

  async function moveSeriesToTop(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    const list = getSeries();
    const index = list.findIndex((item) => String(item.series_id) === seriesId);
    if (index < 0) return { success: false, error: '剧集不在剧库中' };
    const [entry] = list.splice(index, 1);
    list.unshift({ ...entry, updatedAt: Date.now() });
    saveSeriesList(list);
    return { success: true };
  }

  async function getDownloadTasksForSeries(seriesId) {
    const res = await serviceCall('download.list', { seriesId: String(seriesId) });
    if (!res.ok) return [];
    const tasks = res.result;
    return Array.isArray(tasks) ? tasks : (Array.isArray(tasks?.tasks) ? tasks.tasks : []);
  }

  function mergeTasksIntoEpisodes(episodes, tasks) {
    const byIndex = new Map();
    for (const task of tasks) {
      const info = task.hongguoInfo || {};
      const vidIndex = Number(info.vid_index ?? task.vidIndex);
      if (Number.isFinite(vidIndex)) byIndex.set(vidIndex, task);
    }
    return episodes.map((episode) => {
      const out = pickEpisodeFields(episode);
      const task = byIndex.get(out.vid_index);
      if (!task) return out;
      out.taskId = task.id || '';
      out.status = task.status || 'none';
      if (task.status === 'completed' && task.savePath) {
        try {
          if (fs.existsSync(task.savePath)) {
            out.fileUrl = mediaAccess.localUrl(task.savePath, (candidate) => { try { return fs.existsSync(candidate); } catch (_) { return false; } });
            out.fileSize = Number(task.fileSize || 0) || fs.statSync(task.savePath).size;
            out.actualQuality = task.actualQuality ?? out.actualQuality;
          } else {
            out.status = 'failed';
          }
        } catch (_) { out.fileUrl = ''; }
      }
      return out;
    });
  }

  async function getSeriesEpisodes(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || ''));
    if (!isSeriesId(seriesId)) return { success: false, error: '剧集编号无效' };
    const entry = findSeriesEntry(seriesId);
    const tasks = await getDownloadTasksForSeries(seriesId);
    if (entry && Array.isArray(entry.episodes) && entry.episodes.length) {
      const episodes = mergeTasksIntoEpisodes(entry.episodes, tasks);
      return {
        success: true,
        data: {
          series_id: seriesId,
          series_title: entry.series_title || '',
          cover: entry.cover || '',
          total: Math.max(Number(entry.total || 0), episodes.length),
          episodes,
          completedCount: episodes.filter((ep) => ep.status === 'completed').length,
        },
      };
    }
    const res = await serviceCall('catalog.detail', { seriesId });
    if (!res.ok) return { success: false, error: res.error || '无法获取分集信息，请重试' };
    const detail = res.result || {};
    const episodes = asArray(detail.episodes).map((episode) => ({
      vid: String(episode.vid || episode.vid_id || ''),
      vid_index: Number(episode.vid_index ?? episode.vidIndex ?? 0),
      ep_title: episode.ep_title || episode.title || '',
      locked: episode.locked === true,
    })).filter((episode) => episode.vid && episode.vid_index > 0);
    if (!episodes.length) return { success: false, error: '该剧暂无分集信息' };
    upsertSeries({
      series_id: seriesId,
      series_title: detail.series_title || entry?.series_title || '',
      cover: detail.cover || entry?.cover || '',
      total: Number(detail.total || episodes.length),
      episodes,
    });
    const merged = mergeTasksIntoEpisodes(episodes, tasks);
    return {
      success: true,
      data: {
        series_id: seriesId,
        series_title: detail.series_title || entry?.series_title || '',
        cover: detail.cover || entry?.cover || '',
        total: Number(detail.total || episodes.length),
        episodes: merged,
        completedCount: merged.filter((ep) => ep.status === 'completed').length,
        web_accessible_episodes: detail.web_accessible_episodes ?? null,
      },
    };
  }

  async function searchResolve(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.series_id || payload.seriesId || payload || ''));
    if (!isSeriesId(seriesId)) return { success: false, error: '剧集编号无效' };
    return getSeriesEpisodes(seriesId);
  }

  async function hongguoResolve(payload = {}) {
    const value = String(typeof payload === 'string' ? payload : (payload.value || payload.url || payload.text || '')).trim();
    if (!value) return { success: false, error: '请粘贴红果剧集链接或剧名' };
    const idMatch = value.match(/(\d{6,30})/);
    if (idMatch && isSeriesId(idMatch[1])) return searchResolve(idMatch[1]);
    const res = await serviceCall('search.query', { query: value });
    if (!res.ok) return { success: false, error: res.error || '无法解析该内容' };
    const results = asArray(res.result?.results);
    if (!results.length) return { success: false, error: '没有找到相关剧集' };
    return searchResolve(String(results[0].series_id));
  }

  async function playSeries(payload = {}) {
    const seriesId = String(payload.seriesId || payload.series_id || '');
    if (!isSeriesId(seriesId)) return { success: false, error: '剧集编号无效' };
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, code: 'SERIES_NOT_FOUND', error: '剧集不在剧库中' };
    let vidIndex = Number(payload.vidIndex ?? payload.episodeIndex ?? 0);
    if (payload.resume === true) {
      try {
        const record = (store.getPlayback() || {})[seriesId];
        if (Number.isInteger(record?.vid_index) && record.vid_index > 0) vidIndex = record.vid_index;
      } catch (_) { /* 忽略 */ }
    }
    if (!Number.isFinite(vidIndex) || vidIndex < 1) vidIndex = 1;
    emit('navigate', { page: 'player', payload: { seriesId, vidIndex, resume: payload.resume === true } });
    return { success: true, seriesId, vidIndex };
  }

  // ---- 观看记录 / 续播 ----
  function getPlaybackMap() {
    try { return store.getPlayback() || {}; } catch (_) { return {}; }
  }

  async function getWatchHistory() {
    const items = watchHistory.listHistory(getSeries(), getPlaybackMap(), true);
    return items;
  }

  async function updateWatchHistory(payload = {}) {
    const seriesId = String(payload.seriesId || payload.series_id || '');
    const vidIndex = Number(payload.vidIndex ?? payload.vid_index);
    const currentTime = Number(payload.currentTime ?? 0);
    if (!seriesId || !Number.isInteger(vidIndex) || vidIndex < 1 || !Number.isFinite(currentTime) || currentTime < 0) {
      return { success: false, error: '无效的播放进度' };
    }
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    const playback = getPlaybackMap();
    try {
      playback[seriesId] = watchHistory.recordPlayback(playback[seriesId], entry, vidIndex, currentTime, Date.now(), {
        duration: Number(payload.duration) || undefined,
        ended: payload.ended === true,
      });
    } catch (error) {
      return { success: false, error: error.message };
    }
    store.savePlayback(playback);
    return { success: true };
  }

  async function savePlaybackPosition(payload = {}) {
    return updateWatchHistory(payload);
  }

  async function getPlaybackPosition(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    const record = getPlaybackMap()[seriesId];
    if (!record) return { success: true, position: null };
    return {
      success: true,
      position: { vid_index: record.vid_index, currentTime: record.currentTime, updatedAt: record.updatedAt },
    };
  }

  async function getSeriesProgress(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    const entry = findSeriesEntry(seriesId);
    const record = getPlaybackMap()[seriesId];
    return {
      success: true,
      seriesId,
      total: Number(entry?.total || entry?.episodes?.length || record?.knownTotal || 0),
      currentIndex: Number(record?.vid_index || 0),
      currentTime: Number(record?.currentTime || 0),
      completedEpisode: Number(record?.completedEpisode || 0),
      updatedAt: Number(record?.updatedAt || 0),
    };
  }

  async function warmSeriesProgress(payload = {}) {
    const ids = asArray(payload.seriesIds || payload.ids || []);
    const out = {};
    for (const id of ids.slice(0, 20)) {
      const progress = await getSeriesProgress(id);
      out[String(id)] = progress;
    }
    return { success: true, progress: out };
  }

  async function removeWatchHistory(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    if (!seriesId) return { success: false, error: '缺少剧集编号' };
    const playback = getPlaybackMap();
    delete playback[seriesId];
    store.savePlayback(playback);
    emit('watch-history-updated', { seriesId, removed: true });
    return { success: true };
  }

  async function removeWatchHistoryBatch(payload = {}) {
    const ids = asArray(payload.seriesIds || payload.ids || []);
    const playback = getPlaybackMap();
    for (const id of ids) delete playback[String(id)];
    store.savePlayback(playback);
    emit('watch-history-updated', { removed: ids });
    return { success: true, removed: ids.length };
  }

  async function refreshWatchHistory() {
    if (state.watchRefresh) return state.watchRefresh;
    const run = (async () => {
      const items = await getWatchHistory();
      const playback = getPlaybackMap();
      const series = getSeries();
      let updated = 0;
      let failed = 0;
      for (let i = 0; i < items.length; i += 5) {
        const chunk = items.slice(i, i + 5);
        const results = await Promise.allSettled(chunk.map(async (item) => {
          const res = await serviceCall('catalog.detail', { seriesId: String(item.series_id) });
          if (!res.ok) throw new Error(res.error || '详情加载失败');
          const detail = res.result || {};
          const entry = series.find((candidate) => String(candidate.series_id) === String(item.series_id));
          if (!entry) return;
          const fresh = {
            series_id: item.series_id,
            series_title: detail.series_title || entry.series_title,
            cover: detail.cover || entry.cover,
            total: Number(detail.total || 0),
            episodes: asArray(detail.episodes),
          };
          const record = playback[String(item.series_id)];
          if (!record) return;
          playback[String(item.series_id)] = watchHistory.applyEpisodeUpdate(record, entry, fresh, Date.now());
          if (fresh.episodes.length) upsertSeries({ ...entry, ...fresh });
          updated++;
        }));
        for (const result of results) if (result.status === 'rejected') failed++;
        emit('watch-history-progress', { done: Math.min(i + 5, items.length), total: items.length });
      }
      store.savePlayback(playback);
      emit('watch-history-updated', { refreshed: updated, failed });
      return { success: true, updated, failed };
    })();
    state.watchRefresh = run;
    try { return await run; } finally { state.watchRefresh = null; }
  }

  async function checkWatchHistoryItem(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    const entry = findSeriesEntry(seriesId);
    const record = getPlaybackMap()[seriesId];
    if (!entry || !record) return { success: false, error: '没有该剧的观看记录' };
    const res = await serviceCall('catalog.detail', { seriesId });
    if (!res.ok) return { success: false, error: res.error || '详情加载失败' };
    const detail = res.result || {};
    const fresh = {
      series_id: seriesId,
      series_title: detail.series_title || entry.series_title,
      cover: detail.cover || entry.cover,
      total: Number(detail.total || 0),
      episodes: asArray(detail.episodes),
    };
    const playback = getPlaybackMap();
    playback[seriesId] = watchHistory.applyEpisodeUpdate(record, entry, fresh, Date.now());
    store.savePlayback(playback);
    if (fresh.episodes.length) upsertSeries({ ...entry, ...fresh });
    emit('watch-history-updated', { seriesId });
    return { success: true };
  }

  async function acknowledgeWatchUpdates(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    const playback = getPlaybackMap();
    const record = playback[seriesId];
    if (!record) return { success: false, error: '没有该剧的观看记录' };
    const knownTotal = Number(record.knownTotal || 0);
    playback[seriesId] = {
      ...record,
      acknowledgedTotal: knownTotal,
      unreadEpisodes: 0,
      seenSequelIds: asArray(record.sequels).map((item) => String(item.series_id)),
    };
    store.savePlayback(playback);
    emit('watch-history-updated', { seriesId });
    return { success: true };
  }

  async function findSeriesSequels(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    const record = getPlaybackMap()[seriesId] || {};
    const stored = asArray(record.sequels);
    const res = await serviceCall('catalog.nextSeason', { seriesId, seriesTitle: entry.series_title || '' });
    const sequels = [...stored];
    if (res.ok && res.result?.found && res.result.nextSeriesId) {
      if (!sequels.some((item) => String(item.series_id) === String(res.result.nextSeriesId))) {
        sequels.push({ series_id: String(res.result.nextSeriesId), series_title: res.result.nextTitle || '', season: res.result.season || 0 });
      }
    }
    return { success: true, sequels };
  }

  async function findSeriesSeasons(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    const entry = findSeriesEntry(seriesId);
    if (!entry) return { success: false, error: '剧集不在剧库中' };
    const family = watchHistory.familyKey(entry);
    if (!family) return { success: true, seasons: [{ series_id: seriesId, series_title: entry.series_title, season: 1 }] };
    const seasons = getSeries()
      .filter((item) => watchHistory.familyKey(item) === family)
      .map((item) => ({ series_id: String(item.series_id), series_title: item.series_title, season: watchHistory.seasonOf(item) }))
      .sort((a, b) => a.season - b.season);
    return { success: true, seasons };
  }

  // ---- 搜索 / 目录 / 榜单 ----
  async function searchSeries(keyword, options = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) return { success: false, error: '请输入搜索关键词' };
    const source = String(options.source || 'hongguo');
    if (source !== 'hongguo') return { success: false, error: `来源 ${source} 未接线`, code: 'SOURCE_NOT_WIRED' };
    const res = await serviceCall('search.query', { query: kw });
    if (!res.ok) return { success: false, error: res.error || '搜索失败，请重试' };
    const results = asArray(res.result?.results).map((item) => ({
      series_id: String(item.series_id),
      series_title: item.series_title || '',
      cover: item.cover || '',
      episode_count: Number(item.episode_count || item.total || 0),
      tags: asArray(item.tags),
      source: 'hongguo',
    }));
    return { success: true, results, total: res.result?.total ?? results.length };
  }

  async function searchSeriesMore(keyword, options = {}) {
    const kw = String(keyword || '').trim();
    const page = Number(options.page || 2);
    const res = await serviceCall('search.query', { query: kw, page });
    if (!res.ok) return { success: true, results: [], hasMore: false };
    const results = asArray(res.result?.results);
    return { success: true, results, hasMore: res.result?.hasMore === true };
  }

  async function browseCategories() {
    // 渲染层（Browse.jsx 分类 tab）只认 `slug`：key、active 比对、switchCategory
    // 全用 c.slug。CATEGORIES 本体只有 id/label，这里补 slug=id，否则首屏
    // 分类 tab 在 `c.slug.startsWith('hot-')` 处抛 TypeError、整页崩进
    // ErrorBoundary（1.0.1 真机启动即崩的根因）。
    return CATEGORIES.map((item) => ({ ...item, slug: item.id }));
  }

  async function browseList(params = {}) {
    const source = String(params.source || 'hongguo');
    if (source !== 'hongguo') {
      return { success: false, error: `来源 ${source} 未接线`, code: 'SOURCE_NOT_WIRED', unsupported: true, results: [] };
    }
    const category = String(params.category || 'real-drama');
    const genre = typeof params.genre === 'string' && params.genre ? params.genre : undefined;
    const page = Number(params.page) > 0 ? Number(params.page) : 1;
    const res = await serviceCall('catalog.home', { category, genre, page, forceRefresh: params.forceRefresh === true });
    if (!res.ok) return { success: false, error: res.error || '来源暂时不可用', results: [] };
    const result = res.result || {};
    return {
      success: true,
      results: asArray(result.results),
      total: Number(result.total || 0),
      totalPages: Number(result.totalPages || 0),
      genres: asArray(result.genres),
      hasMore: page < Number(result.totalPages || 0),
      sourceUrl: result.sourceUrl || '',
      pageTitle: result.pageTitle || '',
    };
  }

  async function getPublicDetails(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.id || ''));
    const episodeId = typeof payload === 'object' ? (payload.episodeId || undefined) : undefined;
    if (!isSeriesId(seriesId)) return { success: false, error: '剧集编号无效' };
    const res = await serviceCall('catalog.detail', { seriesId, episodeId });
    if (!res.ok) return { success: false, error: res.error || '详情加载失败' };
    return { success: true, data: res.result || {} };
  }

  // ---- 来源 ----
  async function getMediaSources() {
    return [{ id: 'hongguo', label: '红果短剧', enabled: true }];
  }

  async function setBuiltinSourceEnabled() {
    // 只有一个内置来源（红果），常开；忽略开关调用。
    return { success: true };
  }

  async function getCustomSources() {
    const settings = readSettings();
    return asArray(settings.custom_sources).map((item) => ({
      id: String(item.id || item.url || ''),
      label: item.label || item.url || '',
      url: item.url || '',
      enabled: item.enabled !== false,
    }));
  }

  async function saveCustomSource(payload = {}) {
    const url = String(payload.url || '').trim();
    const label = String(payload.label || payload.name || url).trim();
    if (!url) return { success: false, error: '请填写来源地址' };
    const checked = customSource.validateSource({ url, label });
    if (!checked.ok) return { success: false, error: checked.error || '来源地址无效' };
    const settings = readSettings();
    const list = asArray(settings.custom_sources);
    const id = String(payload.id || crypto.randomUUID());
    const index = list.findIndex((item) => String(item.id) === id || String(item.url) === url);
    const entry = { id, label, url, enabled: payload.enabled !== false };
    if (index >= 0) list[index] = { ...list[index], ...entry };
    else list.push(entry);
    settings.custom_sources = list;
    writeSettings(settings);
    emit('media-sources-changed', { sources: list });
    return { success: true, source: entry };
  }

  async function deleteCustomSource(payload = {}) {
    const id = String(typeof payload === 'string' ? payload : (payload.id || payload.url || ''));
    const settings = readSettings();
    settings.custom_sources = asArray(settings.custom_sources).filter((item) => String(item.id) !== id && String(item.url) !== id);
    writeSettings(settings);
    emit('media-sources-changed', { sources: settings.custom_sources });
    return { success: true };
  }

  async function testCustomSource(payload = {}) {
    const url = String(payload.url || '').trim();
    if (!url) return { success: false, error: '请填写来源地址' };
    try {
      const result = await customSource.testCustomSource({ url });
      return result;
    } catch (error) {
      return { success: false, error: error?.message || '来源测试失败' };
    }
  }

  // ---- 在线播放 ----
  async function prepareOnlinePlay(payload = {}) {
    const vid = String(payload.vid || '');
    const seriesId = String(payload.seriesId || payload.series_id || '');
    const vidIndex = Number(payload.vidIndex ?? payload.vid_index ?? 0);
    const quality = typeof payload.quality === 'string' && payload.quality ? payload.quality : 'auto';
    const requestId = String(payload.requestId || crypto.randomUUID());
    if (!vid || !isSeriesId(seriesId)) return { success: false, error: '缺少剧集信息' };
    const force = payload.force === true;
    let prepared = await serviceCall('playback.prepare', { vid, seriesId, quality });
    if (!prepared.ok) return failureFromService(prepared, '取流失败');
    let result = prepared.result || {};
    // 过期计划进了缓存：作废后重新取一次（最多一次，避免循环）。
    if (result.streaming?.cached === true && result.streaming.planKey && streamProtocol.isPlanExpired(result.streaming.planKey)) {
      streamProtocol.dropPlan(result.streaming.planKey);
      streamProtocol.clearExpiredPlan(result.streaming.planKey);
      prepared = await serviceCall('playback.prepare', { vid, seriesId, quality });
      if (!prepared.ok) return failureFromService(prepared, '取流失败');
      result = prepared.result || {};
    }
    if (force && result.streaming?.planKey) {
      // 强制重取：先把旧计划引用清掉再取新签名（只在 force 时做，不影响正常缓存命中）。
      streamProtocol.dropPlan(result.streaming.planKey);
      streamProtocol.clearExpiredPlan(result.streaming.planKey);
      prepared = await serviceCall('playback.prepare', { vid, seriesId, quality });
      if (!prepared.ok) return failureFromService(prepared, '取流失败');
      result = prepared.result || {};
    }
    const streaming = result.streaming || {};
    if (!streaming.ready || !streaming.planKey) {
      // 流式计划建不起来不是编解码问题：片源已取到，只是缺 spadeA/计划失败，
      // 不能谎报 NO_COMPATIBLE_SOURCE（会误触“只有 HEVC 片源”卡片并跳过下载
      // 兜底）。用独立码 STREAM_NOT_READY 走通用恢复：下载整集后本地播。
      const planError = String(result.streaming?.error || '');
      return {
        success: false,
        error: planError === 'not eligible for streaming'
          ? '本集不支持在线流式播放，将尝试下载后播放'
          : (planError || '该片源不支持在线流式播放，将尝试下载后播放'),
        code: 'STREAM_NOT_READY',
      };
    }
    const plan = streamingPlayback_getPlan(streaming.planKey);
    if (!plan) return { success: false, error: '流式计划已失效，请重试', code: 'PLAN_EXPIRED' };
    // 会话持有一份引用；releaseOnlinePlay 时释放。
    try { require('../core/streaming-playback').retainStreamingPlan(streaming.planKey, plan); } catch (_) { /* 忽略 */ }
    const session = streamProtocol.createSession({
      planKey: streaming.planKey,
      meta: { seriesId, vid, vidIndex, quality },
      requestId,
    });
    return {
      success: true,
      url: `hongguo-stream://play/${session.streamId}`,
      streamId: session.streamId,
      quality: result.quality || quality,
      actualQuality: result.actualQuality ?? null,
      requestId,
    };
  }

  function streamingPlayback_getPlan(planKey) {
    try { return require('../core/streaming-playback').getCachedStreamingPlan(planKey); } catch (_) { return null; }
  }

  async function releaseOnlinePlay(payload = {}) {
    const streamId = String(typeof payload === 'string' ? payload : (payload.streamId || ''));
    if (!streamId) return { success: false, error: '缺少 streamId' };
    const released = streamProtocol.releaseSession(streamId);
    return { success: released };
  }

  async function promoteOnlinePlay(payload = {}) {
    // 会话建好即是可用态，无需额外提升；保留方法供 Player 调用。
    return { success: true, streamId: String(payload.streamId || '') };
  }

  async function onlineCacheStatus() {
    return { success: true, ...streamProtocol.onlineCacheStatus() };
  }

  async function clearOnlineCache() {
    const result = streamProtocol.clearOnlineCache();
    return { success: true, ...result };
  }

  async function clearSeriesPlaybackCache(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || ''));
    if (!seriesId) return { success: false, error: '缺少剧集编号' };
    const result = streamProtocol.clearSeriesPlaybackCache(seriesId);
    return { success: true, ...result };
  }

  async function transcodeForPlayback(payload = {}) {
    try {
      const result = await transcode.transcodeForPlayback(payload, {
        onProgress: (progress) => emit('transcode-progress', progress),
      });
      return result;
    } catch (error) {
      return { success: false, error: error?.message || '转码失败' };
    }
  }

  async function cancelTranscodeForPlayback(payload = {}) {
    return transcode.cancelTranscodeForPlayback(payload);
  }

  async function compatCacheStatus() {
    return transcode.compatCacheStatus();
  }

  async function clearCompatCache() {
    return transcode.clearCompatCache();
  }

  async function checkCompat() {
    return { success: true, ...transcode.decodeCapability() };
  }

  async function decodeCapability() {
    return { success: true, ...transcode.decodeCapability() };
  }

  async function setCodecCapability(payload = {}) {
    try {
      codecCapability.setCodecCapability({
        h264: payload.h264,
        hevc: payload.hevc,
        softwareDecode: payload.softwareDecode,
      });
      if (typeof payload.librempegAvailable === 'boolean') codecCapability.setLibrempegAvailable(payload.librempegAvailable);
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async function checkMediaAccess(payload = {}) {
    const file = typeof payload === 'string' ? payload : (payload.filePath || payload.path || '');
    if (!file) return { success: false, error: '缺少文件路径' };
    return checkLocalFile({ filePath: file });
  }

  // ---- 下载 ----
  async function getDownloadTasks() {
    const res = await serviceCall('download.list');
    if (!res.ok) return [];
    const result = res.result;
    return Array.isArray(result) ? result : asArray(result?.tasks);
  }

  async function getQueueStatus() {
    const tasks = await getDownloadTasks();
    const active = tasks.filter((task) => task.status === 'downloading').length;
    const queued = tasks.filter((task) => task.status === 'pending').length;
    return {
      success: true,
      active,
      queued,
      downloading: active,
      total: tasks.length,
      maxConcurrent: Number(readSettings().max_concurrent || 3),
    };
  }

  async function downloadSingleEpisode(payload = {}) {
    const seriesId = String(payload.seriesId || payload.series_id || '');
    const vid = String(payload.vid || '');
    const vidIndex = Number(payload.vidIndex ?? payload.vid_index);
    if (!isSeriesId(seriesId) || !vid || !Number.isInteger(vidIndex)) {
      return { success: false, error: '缺少剧集或分集信息' };
    }
    const res = await serviceCall('download.create', {
      seriesId,
      seriesTitle: payload.seriesTitle || payload.series_title || '',
      vid,
      vidIndex,
      episodeTitle: payload.episodeTitle || payload.ep_title || '',
      quality: payload.quality || readSettings().download_quality || 'auto',
      episodeCount: Number(payload.episodeCount || payload.total || 0),
      coverUrl: payload.coverUrl || payload.cover || undefined,
    });
    if (!res.ok) return { success: false, error: res.error || '创建下载任务失败' };
    const result = res.result || {};
    const created = asArray(result.created);
    if (created.length) return { success: true, task: created[0] };
    if (asArray(result.skipped).length) return { success: false, error: result.skipped[0].reason || '任务已存在', code: 'TASK_EXISTS' };
    return { success: false, error: asArray(result.errors)[0]?.error || '创建下载任务失败' };
  }

  async function hongguoDownloadBatch(payload = {}) {
    const seriesId = String(payload.seriesId || payload.series_id || '');
    const episodes = asArray(payload.episodes);
    if (!isSeriesId(seriesId) || !episodes.length) return { success: false, error: '缺少剧集或分集列表' };
    const res = await serviceCall('download.create', {
      seriesId,
      seriesTitle: payload.seriesTitle || payload.series_title || '',
      episodes: episodes.map((episode) => ({
        vidIndex: Number(episode.vidIndex ?? episode.vid_index),
        vid: String(episode.vid || ''),
        episodeTitle: episode.episodeTitle || episode.ep_title || '',
        coverUrl: episode.coverUrl || episode.cover || undefined,
      })),
      selection: typeof payload.selection === 'string' ? payload.selection : undefined,
      quality: payload.quality || readSettings().download_quality || 'auto',
      episodeCount: Number(payload.episodeCount || payload.total || 0),
    });
    if (!res.ok) return { success: false, error: res.error || '批量下载创建失败' };
    const result = res.result || {};
    return {
      success: true,
      created: asArray(result.created),
      skipped: asArray(result.skipped),
      errors: asArray(result.errors),
    };
  }

  async function downloadFollowingEpisodes(payload = {}) {
    const seriesId = String(payload.seriesId || payload.series_id || '');
    const fromIndex = Number(payload.fromIndex ?? payload.vidIndex ?? 1);
    if (!isSeriesId(seriesId)) return { success: false, error: '缺少剧集编号' };
    const detail = await getSeriesEpisodes(seriesId);
    if (!detail.success) return { success: false, error: detail.error || '分集加载失败' };
    const episodes = detail.data.episodes
      .filter((episode) => episode.vid_index >= fromIndex && episode.status !== 'completed')
      .slice(0, Number(payload.count || 10));
    if (!episodes.length) return { success: true, created: [], note: '后续剧集均已下载完成。' };
    return hongguoDownloadBatch({ seriesId, seriesTitle: detail.data.series_title, episodes, episodeCount: detail.data.total });
  }

  async function downloadSeriesToNas() {
    return { success: false, error: 'NAS 下载未接线。', code: 'NAS_NOT_WIRED' };
  }

  async function stopDownload(payload = {}) {
    const id = String(typeof payload === 'string' ? payload : (payload.taskId || payload.id || ''));
    if (!id) return { success: false, error: '缺少任务编号' };
    const res = await serviceCall('download.pause', { taskId: id });
    if (!res.ok) return { success: false, error: res.error };
    return { success: true, task: res.result };
  }

  async function retryTask(payload = {}) {
    const id = String(typeof payload === 'string' ? payload : (payload.taskId || payload.id || ''));
    if (!id) return { success: false, error: '缺少任务编号' };
    const res = await serviceCall('download.resume', { taskId: id });
    if (!res.ok) return { success: false, error: res.error };
    return { success: true, task: res.result };
  }

  async function retryTasks() {
    const tasks = await getDownloadTasks();
    const failed = tasks.filter((task) => task.status === 'failed');
    const results = [];
    for (const task of failed) {
      const res = await serviceCall('download.resume', { taskId: task.id });
      results.push({ id: task.id, ok: res.ok, error: res.ok ? '' : res.error });
    }
    return { success: true, retried: results.filter((item) => item.ok).length, failed: results.filter((item) => !item.ok) };
  }

  async function pauseAll() {
    const tasks = await getDownloadTasks();
    for (const task of tasks.filter((item) => item.status === 'downloading' || item.status === 'pending')) {
      await serviceCall('download.pause', { taskId: task.id });
    }
    return { success: true };
  }

  async function resumeAll() {
    const tasks = await getDownloadTasks();
    for (const task of tasks.filter((item) => item.status === 'stopped' || item.status === 'failed')) {
      await serviceCall('download.resume', { taskId: task.id });
    }
    return { success: true };
  }

  async function rescanDownloads() {
    const tasks = await getDownloadTasks();
    let checked = 0;
    let missing = 0;
    for (const task of tasks) {
      if (task.status !== 'completed' || !task.savePath) continue;
      checked++;
      try { if (!fs.existsSync(task.savePath)) missing++; } catch (_) { missing++; }
    }
    return { success: true, checked, missing, note: missing ? `${missing} 个已完成任务的文件已不在磁盘上（未自动改状态，请在下载管理里处理）。` : '文件均在。' };
  }

  async function deleteTaskFiles(taskIds) {
    let deleted = 0;
    for (const id of taskIds) {
      const tasks = await getDownloadTasks();
      const task = tasks.find((item) => String(item.id) === String(id));
      if (task?.savePath) {
        try { await fsp.unlink(task.savePath); deleted++; } catch (_) { /* 文件已不在 */ }
      }
      await serviceCall('download.cancel', { taskId: String(id) });
    }
    return deleted;
  }

  async function deleteTasksWithFiles(payload = {}) {
    const ids = asArray(payload.taskIds || payload.ids || (typeof payload === 'string' ? [payload] : []));
    if (!ids.length) return { success: false, error: '缺少任务编号' };
    const deleted = await deleteTaskFiles(ids.map(String));
    return { success: true, deleted };
  }

  async function deleteAllDownloaded() {
    const tasks = await getDownloadTasks();
    const completed = tasks.filter((task) => task.status === 'completed');
    const deleted = await deleteTaskFiles(completed.map((task) => task.id));
    return { success: true, deleted, total: completed.length };
  }

  async function deleteSeriesFiles(payload = {}) {
    const seriesId = String(typeof payload === 'string' ? payload : (payload.seriesId || payload.series_id || ''));
    if (!seriesId) return { success: false, error: '缺少剧集编号' };
    const tasks = await getDownloadTasks();
    const targets = tasks.filter((task) => String(task.hongguoInfo?.series_id) === seriesId && task.status === 'completed');
    const deleted = await deleteTaskFiles(targets.map((task) => task.id));
    return { success: true, deleted, total: targets.length };
  }

  async function cleanupWatchedEpisode(payload = {}) {
    const seriesId = String(payload.seriesId || payload.series_id || '');
    const vidIndex = Number(payload.vidIndex ?? payload.vid_index);
    if (!seriesId || !Number.isInteger(vidIndex)) return { success: false, error: '缺少剧集或分集信息' };
    const record = getPlaybackMap()[seriesId];
    const watched = record && (Number(record.completedEpisode) >= vidIndex || (record.vid_index === vidIndex && Number(record.currentTime) > 0));
    if (!watched && payload.force !== true) return { success: false, error: '该集尚未看完，不自动删除。' };
    const tasks = await getDownloadTasks();
    const target = tasks.find((task) => String(task.hongguoInfo?.series_id) === seriesId && Number(task.hongguoInfo?.vid_index) === vidIndex);
    if (!target) return { success: true, deleted: 0, note: '没有对应的本地文件。' };
    const deleted = await deleteTaskFiles([target.id]);
    return { success: true, deleted };
  }

  // ---- 合并（分段合并执行器未接；只做任务记录的读写） ----
  async function getMergeTasks() {
    try { return asArray(store.getMergeTasks()); } catch (_) { return []; }
  }

  async function mergeSeries() {
    return { success: false, error: '分段合并执行器未接线：当前版本不支持把多段视频合并成一集。', code: 'MERGE_NOT_WIRED' };
  }

  async function deleteMergeTask(payload = {}) {
    const id = String(typeof payload === 'string' ? payload : (payload.id || payload.taskId || ''));
    try {
      const list = asArray(store.getMergeTasks()).filter((item) => String(item.id) !== id);
      store.saveMergeTasks(list);
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async function cancelMerge(payload = {}) {
    return deleteMergeTask(payload);
  }

  // ---- 投屏 / 画中画（未接） ----
  async function discoverCastDevices() {
    return { success: true, devices: [] };
  }

  async function startCasting() {
    return { success: false, error: '投屏未接线。', code: 'CAST_NOT_WIRED' };
  }

  async function controlCasting() {
    return { success: false, error: '投屏未接线。', code: 'CAST_NOT_WIRED' };
  }

  async function nativePictureInPicture() {
    return { success: false, error: '系统画中画未接线，使用内置悬浮窗。', code: 'PIP_NOT_WIRED' };
  }

  async function enterNativePictureInPicture() {
    return nativePictureInPicture();
  }

  // ---- 下载进度轮询（差分推送） ----
  function pollDownloads() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(async () => {
      try {
        const win = getWindow();
        if (!win || win.isDestroyed()) return;
        const tasks = await getDownloadTasks();
        const seen = new Map();
        for (const task of tasks) {
          seen.set(String(task.id), task);
          const prev = state.lastDownloadTasks.get(String(task.id));
          if (!prev) {
            emit('download-task-added', { task });
          } else if (prev.status !== task.status || Number(prev.progress || 0) !== Number(task.progress || 0)) {
            emit('download-progress', { task });
            if (task.status === 'completed' && prev.status !== 'completed') emit('download-completed', { task });
            if (task.status === 'failed' && prev.status !== 'failed') emit('download-failed', { task });
            if (task.status === 'stopped' && prev.status !== 'stopped') emit('download-stopped', { task });
          }
        }
        if (seen.size !== state.lastDownloadTasks.size) emit('download-queue-changed', { total: seen.size });
        state.lastDownloadTasks = seen;
      } catch (_) { /* 轮询失败不打扰 */ }
    }, 1000);
    if (typeof state.pollTimer.unref === 'function') state.pollTimer.unref();
  }

  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  // 退出清理（before-quit 调）：取消在途转码、杀掉 ffmpeg 子进程。
  // 不进 handlers——渲染层无权调它，只由主进程退出流程调。
  function shutdown() {
    try { transcode.cancelAllTranscodes(); } catch (_) { /* 退出清理失败不阻塞退出 */ }
  }

  const handlers = {
    // 设置 / 账号
    getSettings, saveSettings, testProxy,
    getAccountStatus, startAccountLogin, pollAccountLogin, cancelAccountLogin, logoutAccount,
    openAccountWebLogin, getAccountHistory, playAccountHistory,
    // 封面
    getCover, evictCover,
    // 窗口
    getWindowLayout, setWindowLayout, setStealthMode, getAlwaysOnTop, setAlwaysOnTop,
    windowIsMaximized, windowMinimize, windowToggleMaximize, windowClose,
    getBossKeyState, setBossKey, changeWindowZoom, setEpisodePanelOpen, searchWindowShow,
    // 应用信息 / 更新 / 诊断 / 存储
    getAppInfo, getReleaseNotes, checkAppUpdate, getAppUpdateState, openAppUpdate,
    getPlaybackDiagnostics, exportDiagnostics, logRendererError, getStorageUsage, getStorageRecovery, restoreStorageBackup,
    // 文件 / 外部
    selectFolder, openFolder, showInFolder, openExternalUrl, openEpisodeExternal,
    openLocalPlayback, releaseLocalPlayback, checkLocalFile, checkMediaAccess,
    // 剧库 / 分集
    getSeriesList, addSeries, removeSeries, dismissSeries, forgetSeries, restoreSeries,
    updateSeriesInfo, updateWatchHistoryCover, updateSeriesCover, moveSeriesToTop,
    getSeriesEpisodes, searchResolve, hongguoResolve, playSeries,
    // 观看记录
    getWatchHistory, updateWatchHistory, savePlaybackPosition, getPlaybackPosition,
    getSeriesProgress, warmSeriesProgress, removeWatchHistory, removeWatchHistoryBatch,
    refreshWatchHistory, checkWatchHistoryItem, acknowledgeWatchUpdates,
    findSeriesSequels, findSeriesSeasons,
    // 搜索 / 目录
    searchSeries, searchSeriesMore, browseCategories, browseList, getPublicDetails,
    // 来源
    getMediaSources, setBuiltinSourceEnabled, getCustomSources, saveCustomSource,
    deleteCustomSource, testCustomSource,
    // 在线播放
    prepareOnlinePlay, releaseOnlinePlay, promoteOnlinePlay,
    onlineCacheStatus, clearOnlineCache, clearSeriesPlaybackCache,
    transcodeForPlayback, cancelTranscodeForPlayback,
    compatCacheStatus, clearCompatCache, checkCompat, decodeCapability, setCodecCapability,
    // 下载
    getDownloadTasks, getQueueStatus, downloadSingleEpisode, hongguoDownloadBatch,
    downloadFollowingEpisodes, downloadSeriesToNas, stopDownload, retryTask, retryTasks,
    pauseAll, resumeAll, rescanDownloads, deleteTasksWithFiles, deleteAllDownloaded,
    deleteSeriesFiles, cleanupWatchedEpisode,
    // 合并
    getMergeTasks, mergeSeries, deleteMergeTask, cancelMerge,
    // 投屏 / 画中画
    discoverCastDevices, startCasting, controlCasting,
    nativePictureInPicture, enterNativePictureInPicture,
  };

  return {
    emit,
    readSettings,
    handlers,
    pollDownloads,
    stopPolling,
    shutdown,
    mediaAccess,
    getBossKeyController: () => state.bossKey,
    _internals: { state, getSettings: readSettings, writeSettings },
  };
}

function initAdapter(deps) {
  const { ipcMain } = require('electron');
  const adapter = createAdapter(deps);
  transcode.configure({ userDataDir: deps.app.getPath('userData') });
  ipcMain.handle('yuchen:call', async (_event, method, ...args) => {
    const handler = adapter.handlers[method];
    if (typeof handler !== 'function') return { success: false, error: `未知方法：${method}`, code: 'UNKNOWN_METHOD' };
    try {
      const result = await handler(...args);
      return result === undefined ? { success: true } : result;
    } catch (error) {
      return { success: false, error: error?.message || String(error) };
    }
  });
  adapter.pollDownloads();
  return adapter;
}

module.exports = { createAdapter, initAdapter, CATEGORIES, RELEASE_NOTES };

