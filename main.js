// main.js — Electron 主进程薄壳（Phase 0）。
// 只做：建窗、IPC 桥（core:call -> src/core/service.js）、退出清理。
// 业务全部在 src/core/ 的核心服务里，不在这里长逻辑。
'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const service = require('./src/core/service');

let mainWindow = null;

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

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, 'dist-react', 'index.html'));
  }

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
}

ipcMain.handle('core:call', async (_event, action, params) => service.call(action, params));

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  try { service.shutdown(); } catch (_) { /* Phase 0：无后台服务需回收 */ }
});
