// main.js — Electron 主进程薄壳（Phase 5）。
// Phase 1 的底子（建窗、core:call 桥、全局异常处理、退出清理）+ Phase 5 壳行为：
//   - 适配器接线：src/adapter/yuchen-api.js（'yuchen:call' 通道 + 'yuchen:event' 推送）；
//   - 自定义协议：hongguo-stream://（在线播放会话，流式解密供片）、
//     hongguo-local://（已下载文件的本地播放，media-access 发证）；
//   - 单实例、窗口位置/大小记忆、托盘（含“最近看过”）、老板键（走适配器，
//     触发时经 boss-key-state 事件让 Player 自己暂停 + 隐藏窗口）、
//     430×760 小窗置顶（stealth）、代理启动应用与登录认证。
// 业务全部在 src/core/ 与 src/adapter/，不在这里长逻辑。
// 不要更新检查与下载拦截（用户已定：自动更新取消）。
//
// 全局异常处理（审计 3.0.2 残留 bug 项，Phase 1 落地）：
//   - process.on('uncaughtException' / 'unhandledRejection')：写崩溃日志文件，
//     再 dialog.showErrorBox 告知用户，然后退出。主进程静默退出、不留报错的问题
//     不再出现；处理函数本身加防重入，写日志/弹框失败也不再抛第二轮异常。
//   - createWindow() 里页面加载失败（loadFile/loadURL）加 .catch：记日志 + 弹框 + 退出，
//     不留空白窗口。
// IPC 安全：
//   - 白名单：core:call 的 action 必须是在核心服务注册过的动作名，未知动作在 IPC 层
//     直接拒绝，不进服务；yuchen:call 的方法名必须在适配器 handlers 表里；
//   - 参数脱敏与错误脱敏在 service.call 内做（敏感键替换、内部路径抹除），
//     渲染层永远拿不到内部路径与会话/签名值。
// 退出清理：before-quit 调 service.shutdown()（关后台任务与临时文件）；
// 崩溃隔离：单个动作异常只影响本次 IPC 调用（service.call 内兜底），不致命。
'use strict';

const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, protocol, screen, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const service = require('./src/core/service');
const store = require('./src/store');
const settingsAdapter = require('./src/adapter/settings');
const streamProtocol = require('./src/adapter/stream-protocol');
const { resolveCloseAction } = require('./src/adapter/close-to-tray');
const hevcInstall = require('./src/native/hevc-install');
const { restoreMainWindowBounds, rememberMainWindowBounds } = require('./src/adapter/window-layout');
const { initAdapter } = require('./src/adapter/yuchen-api');

// 自定义协议必须在 app ready 之前声明为特权协议。
streamProtocol.registerSchemesAsPrivileged(protocol);

let mainWindow = null;
let adapter = null;
let tray = null;
let quitting = false;
let fatalErrorReported = false;

function crashLogPath() {
  const day = new Date().toISOString().slice(0, 10);
  try {
    const dir = app.getPath('userData');
    if (dir) return path.join(dir, 'logs', `crash-${day}.log`);
  } catch (_) { /* app 未就绪时退到系统临时目录 */ }
  return path.join(os.tmpdir(), `hongguo-crash-${day}.log`);
}

function appendCrashLog(kind, message) {
  try {
    const file = crashLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()} [${kind}] ${message}\n`, 'utf8');
    return file;
  } catch (_) {
    return '';
  }
}

// 未捕获异常 / 未处理拒绝的唯一出口：记日志、弹框、退出。
// 防重入：处理中再抛错直接退出，不递归进本函数。
function reportFatalError(kind, error) {
  if (fatalErrorReported) {
    try { process.exit(1); } catch (_) { /* 已无路可退 */ }
    return;
  }
  fatalErrorReported = true;
  const detail = error && error.stack ? error.stack : String(error);
  const logFile = appendCrashLog(kind, detail);
  try {
    dialog.showErrorBox(
      'Hongguo 遇到错误',
      `程序遇到未捕获的错误，即将退出。\n\n${logFile ? `详情已写入日志文件：\n${logFile}` : '日志文件写入失败，未能记录详情。'}`,
    );
  } catch (_) { /* 弹框失败也不阻塞退出 */ }
  try { service.shutdown(); } catch (_) { /* 退出清理失败不阻塞退出 */ }
  process.exit(1);
}

process.on('uncaughtException', (error) => reportFatalError('uncaughtException', error));
process.on('unhandledRejection', (reason) => reportFatalError('unhandledRejection', reason));

function iconPath() {
  const candidates = [
    path.join(__dirname, 'build', 'icon.png'),
    path.join(__dirname, 'build', 'icon.ico'),
  ];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch (_) { /* 继续找 */ }
  }
  return '';
}

function recentWatchItems() {
  try {
    const playback = store.getPlayback() || {};
    const series = store.getSeries() || [];
    const byId = new Map(series.map((item) => [String(item.series_id), item]));
    return Object.entries(playback)
      .filter(([, record]) => record && Number.isFinite(record.updatedAt) && Number(record.vid_index) > 0)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 5)
      .map(([seriesId, record]) => ({
        seriesId,
        title: byId.get(seriesId)?.series_title || seriesId,
        vidIndex: record.vid_index,
      }));
  } catch (_) {
    return [];
  }
}

function buildTrayMenu() {
  const recent = recentWatchItems();
  const template = [
    {
      label: '显示主窗口',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    ...(recent.length
      ? [
          ...recent.map((item) => ({
            label: `继续看《${item.title}》第 ${item.vidIndex} 集`,
            click: async () => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show();
                mainWindow.focus();
              }
              try { await adapter?.handlers?.playSeries?.({ seriesId: item.seriesId, vidIndex: item.vidIndex }); } catch (_) { /* 忽略 */ }
            },
          })),
          { type: 'separator' },
        ]
      : []),
    {
      label: '退出 Hongguo',
      click: () => { quitting = true; app.quit(); },
    },
  ];
  return Menu.buildFromTemplate(template);
}

function createTray() {
  if (tray || process.platform === 'darwin') return;
  const icon = iconPath();
  if (!icon) return;
  try {
    tray = new Tray(nativeImage.createFromPath(icon));
    tray.setToolTip('Hongguo');
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isVisible()) mainWindow.hide();
        else {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      }
    });
    // “最近看过”每次打开菜单时重建，保证是最新进度。
    tray.on('right-click', () => { try { tray.setContextMenu(buildTrayMenu()); } catch (_) { /* 忽略 */ } });
  } catch (_) {
    tray = null;
  }
}

function createWindow() {
  const restored = restoreMainWindowBounds(store, screen);
  mainWindow = new BrowserWindow({
    width: restored.width || 1280,
    height: restored.height || 800,
    x: restored.x,
    y: restored.y,
    minWidth: restored.minWidth || 960,
    minHeight: restored.minHeight || 600,
    show: false,
    frame: process.platform === 'darwin',
    icon: iconPath() || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const loadPromise = process.env.VITE_DEV_SERVER_URL
    ? mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
    : mainWindow.loadFile(path.join(__dirname, 'dist-react', 'index.html'));
  Promise.resolve(loadPromise).catch((error) => {
    const detail = error && error.stack ? error.stack : String(error);
    const logFile = appendCrashLog('window-load-failed', detail);
    try {
      dialog.showErrorBox(
        'Hongguo 无法启动',
        `界面加载失败，程序即将退出。\n\n${logFile ? `详情已写入日志文件：\n${logFile}` : '日志文件写入失败，未能记录详情。'}`,
      );
    } catch (_) { /* 弹框失败也不阻塞退出 */ }
    app.quit();
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.on('maximize', () => adapter?.emit('window-maximize-changed', true));
  mainWindow.on('unmaximize', () => adapter?.emit('window-maximize-changed', false));
  // 关闭按钮：close_to_tray 明确开启时才收进托盘（下载不中断），默认直接退出。
  // 旧默认是收托盘（设置缺失即 true），点 X 后主进程/渲染进程/托盘全留着，
  // 任务管理器里剩一串 Hongguo 进程——用户要求点 X 必须是真退出，一个不留。
  mainWindow.on('close', (event) => {
    let closeToTray = false;
    try { closeToTray = store.getSettings()?.close_to_tray === true; } catch (_) { /* 默认直接退出 */ }
    const action = resolveCloseAction({ platform: process.platform, quitReady: quitting, closeToTray });
    if (action === 'hide') {
      event.preventDefault();
      mainWindow.hide();
    } else if (action === 'quit') {
      quitting = true;
      app.quit();
    }
    // destroy：放行默认销毁。
  });
  rememberMainWindowBounds(mainWindow, {
    store,
    screen,
    isNormal: () => !mainWindow.isMaximized() && !mainWindow.isFullScreen() && !mainWindow.isMinimized(),
  });
}

// IPC 桥：渲染层唯一通道 `core:call`。
// 白名单校验 action 名（只放行核心服务已注册的动作）；参数序列化脱敏与错误
// 脱敏在 service.call 内完成；返回形状统一 { ok, result, error }。
ipcMain.handle('core:call', async (_event, action, params) => {
  if (typeof action !== 'string' || !service.isKnownAction(action)) {
    return { ok: false, error: `unknown action: ${String(action)}` };
  }
  return service.call(action, params);
});

// 代理认证：Chromium 的 proxyRules 忽略 URL 里的账号密码，窗口请求改由 login 事件提供。
app.on('login', (event, _webContents, _details, authInfo, callback) => {
  if (!settingsAdapter.matchesProxyAuth(authInfo)) return;
  event.preventDefault();
  const auth = settingsAdapter.getActiveProxyAuth();
  callback(auth.username, auth.password);
});

// 单实例：第二个实例只唤起已有窗口。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(async () => {
  // store 必须先初始化（adapter 与 service 的 library.* 都读它）：
  // 数据文件 <userData>/state.json，safeStorage 由 Electron 提供（代理密码加密用）。
  try {
    const { safeStorage } = require('electron');
    store.init(path.join(app.getPath('userData'), 'state.json'), { safeStorage });
  } catch (error) {
    appendCrashLog('store-init-failed', error?.stack || String(error));
  }
  service.init({
    userDataDir: app.getPath('userData'),
    // 远端 profile 覆盖：自托管地址，默认关闭。设置后才启用，见 service.js。
    profileRemoteUrl: process.env.HONGUO_PROFILE_REMOTE_URL || '',
    // 远程签名服务地址（Phase 2 签名双轨）：未配置时留在本地轨，如实上报。
    remoteSignerUrl: process.env.HONGUO_REMOTE_SIGNER_URL || '',
    appVersion: app.getVersion(),
  });
  // 启动时远端覆盖检查走后台，不阻塞建窗；未配置时立即返回，不发任何请求。
  service.refreshRemoteProfile().catch(() => { /* 结果记在 core.profile 里 */ });

  // 存储错误推送给渲染层（App.jsx 的 onStorageError 订阅）。
  store.setErrorHandler((data) => {
    try { adapter?.emit('storage-error', data); } catch (_) { /* 忽略 */ }
  });

  // 启动时应用已保存的代理；坏配置临时直连，保证窗口能打开让用户修复。
  try {
    const settings = { ...settingsAdapter.getDefaultSettings(app), ...(store.getSettings() || {}) };
    const startup = await settingsAdapter.applyProxyForStartup(settings);
    if (startup.fallback) {
      appendCrashLog('proxy-startup-fallback', `代理启动失败，已临时直连：${startup.reason}`);
    }
  } catch (_) { /* 代理失败不阻塞建窗 */ }

  // 自定义协议：在线播放会话 + 本地文件播放。
  streamProtocol.registerStreamProtocol(protocol);

  adapter = initAdapter({
    app,
    store,
    service,
    getWindow: () => mainWindow,
  });
  // 壳层动作注入 service（Phase 6）：service 层只认注入的函数，不直接碰窗口；
  // 未注入时 shell.* 返回 SHELL_NOT_WIRED。老板键走适配器的 boss-key 控制器
  // （隐藏窗口 + 暂停播放），托盘显隐走主窗口，迷你窗走适配器的 setStealthMode。
  service.setShellActions({
    bossKey: () => {
      const controller = adapter?.getBossKeyController?.();
      if (!controller) return { success: false, error: '老板键未初始化', code: 'SHELL_NOT_WIRED' };
      controller.toggle();
      return { success: true, hidden: controller.hidden === true };
    },
    toggleTray: () => {
      if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '窗口不存在', code: 'SHELL_NOT_WIRED' };
      if (mainWindow.isVisible()) { mainWindow.hide(); return { success: true, visible: false }; }
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      return { success: true, visible: true };
    },
    toggleMiniWindow: async () => {
      if (!adapter) return { success: false, error: '适配器未初始化', code: 'SHELL_NOT_WIRED' };
      const on = adapter._internals?.state?.stealth !== true;
      const result = await adapter.handlers.setStealthMode(on);
      return result?.success === true ? { ...result, enabled: on } : result;
    },
  });
  streamProtocol.registerLocalProtocol(protocol, adapter.mediaAccess);

  createWindow();
  createTray();
  // HEVC 扩展首次启动自动安装（后台跑，不阻塞建窗；装不上也不影响启动，
  // H.265 继续走转码回落）。只做“缺了就装”微软官方免费包。
  try {
    hevcInstall.ensureHevcExtension({
      platform: process.platform,
      getSettings: () => {
        try {
          return store.getSettings() || {};
        } catch (_) {
          return {};
        }
      },
      saveSettings: (next) => {
        try {
          store.saveSettings(next);
        } catch (_) { /* 标记写失败不阻塞 */ }
      },
      resolveAppx: () => hevcInstall.resolveAppxPath({
        resourcesPath: process.resourcesPath,
        projectRoot: __dirname,
      }),
      shellOpenPath: (appxPath) => shell.openPath(appxPath),
      showRestartPrompt: async () => {
        try {
          const target = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
          const { response } = await dialog.showMessageBox(target, {
            type: 'info',
            title: 'HEVC 视频扩展已安装',
            message: '已自动安装微软官方 HEVC 视频扩展。重启 Hongguo 后即可直接播放 H.265 视频，无需转码。',
            detail: '如果现在不想重启也可以继续使用，H.265 视频会继续走转码播放。',
            buttons: ['立即重启', '稍后'],
            defaultId: 1,
            cancelId: 1,
          });
          return response === 0 ? 'restart' : 'later';
        } catch (_) {
          return 'later';
        }
      },
      relaunchApp: () => {
        app.relaunch();
        app.quit();
      },
      log: (message) => {
        try {
          appendCrashLog('hevc-install', message);
        } catch (_) { /* 日志写失败不阻塞 */ }
      },
    }).catch(() => { /* HEVC 检查永不阻塞启动 */ });
  } catch (_) { /* HEVC 接线失败也不阻塞启动 */ }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  try { adapter?.stopPolling(); } catch (_) { /* 忽略 */ }
  try { adapter?.shutdown(); } catch (_) { /* 退出清理失败不阻塞退出 */ }
  try { adapter?.getBossKeyController()?.dispose(); } catch (_) { /* 忽略 */ }
  try { tray?.destroy(); } catch (_) { /* 忽略 */ }
  try { service.shutdown(); } catch (_) { /* 退出清理失败不阻塞退出 */ }
});
