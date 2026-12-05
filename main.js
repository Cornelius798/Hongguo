// main.js — Electron 主进程薄壳（Phase 1）。
// 只做：建窗、IPC 桥（core:call -> src/core/service.js）、全局异常处理、退出清理。
// 业务全部在 src/core/ 的核心服务里，不在这里长逻辑。
//
// 全局异常处理（审计 3.0.2 残留 bug 项，Phase 1 落地）：
//   - process.on('uncaughtException' / 'unhandledRejection')：写崩溃日志文件，
//     再 dialog.showErrorBox 告知用户，然后退出。主进程静默退出、不留报错的问题
//     不再出现；处理函数本身加防重入，写日志/弹框失败也不再抛第二轮异常。
//   - createWindow() 里页面加载失败（loadFile/loadURL）加 .catch：记日志 + 弹框 + 退出，
//     不留空白窗口。
//   - 薄壳里没有 syncMainWindowScale()/getCurrentSettings() 对应逻辑（duanju-zero
//     旧壳才有），故该审计项在新项目无对应处理点。
// IPC 安全：
//   - 白名单：action 必须是在核心服务注册过的动作名，未知动作在 IPC 层直接拒绝，
//     不进服务；
//   - 参数脱敏与错误脱敏在 service.call 内做（敏感键替换、内部路径抹除），
//     渲染层永远拿不到内部路径与会话/签名值。
// 退出清理：before-quit 调 service.shutdown()（关后台任务与临时文件）；
// 崩溃隔离：单个动作异常只影响本次 IPC 调用（service.call 内兜底），不致命。
'use strict';

const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const service = require('./src/core/service');

let mainWindow = null;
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    show: false,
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

app.whenReady().then(() => {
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
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  try { service.shutdown(); } catch (_) { /* 退出清理失败不阻塞退出 */ }
});
