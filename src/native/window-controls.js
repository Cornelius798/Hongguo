// 窗口控制（无边框窗口的最小化 / 最大化切换 / 关闭）：渲染进程经 preload 调用。
// 关闭走 mainWindow.close()，播放页的 X 回主界面由 watch-close-guard 在 close 事件里拦截。
function createWindowControls({ ipcMain, getMainWindow, onMaximizeChanged }) {
  const requireMain = event => {
    const win = getMainWindow();
    if (!win || win.isDestroyed?.() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('窗口请求无效');
    return win;
  };
  ipcMain.handle('window-minimize', event => { requireMain(event).minimize(); return true; });
  ipcMain.handle('window-toggle-maximize', event => {
    const win = requireMain(event);
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle('window-is-maximized', event => requireMain(event).isMaximized());
  ipcMain.handle('window-is-fullscreen', event => requireMain(event).isFullScreen());
  ipcMain.handle('window-close', event => { requireMain(event).close(); return true; });
  return {
    attach(main) {
      main.on('maximize', () => onMaximizeChanged?.(true));
      main.on('unmaximize', () => onMaximizeChanged?.(false));
    },
  };
}

module.exports = { createWindowControls };
