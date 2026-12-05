// 独立播放页点窗口 X 回主界面（不关应用）；主界面点 X 正常关闭。
// 渲染进程通过 'watch-mode-changed' 回推播放页状态；主进程只在 close 事件里拦截，
// 不在退出流程（quitReady）中拦——真正退出时窗口必须能关。
function attachWatchCloseGuard(mainWindow, {
  platform = process.platform,
  isTrustedUrl,
  isQuitting,
  onExitWatch,
  onRequestQuit,
} = {}) {
  if (!mainWindow || typeof mainWindow.on !== 'function'
    || !mainWindow.webContents || typeof mainWindow.webContents.on !== 'function'
    || typeof onExitWatch !== 'function' || typeof onRequestQuit !== 'function') {
    throw new TypeError('attachWatchCloseGuard requires a window, an exit-watch callback and a quit callback');
  }
  const contents = mainWindow.webContents;
  let inWatchMode = false;
  const onIpcMessage = (event, channel, value) => {
    if (channel !== 'watch-mode-changed' || event.sender !== contents
      || !event.senderFrame || event.senderFrame !== contents.mainFrame
      || (isTrustedUrl && !isTrustedUrl(contents.getURL?.()))
      || typeof value !== 'boolean') return;
    inWatchMode = value;
  };
  const onClose = event => {
    if (inWatchMode && !isQuitting?.()) {
      // 播放页点 X：回主界面，不关应用（与旧“返回剧库”一致）。
      event.preventDefault();
      onExitWatch();
      return;
    }
    if (platform !== 'darwin' && !isQuitting?.()) {
      event.preventDefault();
      onRequestQuit();
    }
  };
  contents.on('ipc-message', onIpcMessage);
  mainWindow.on('close', onClose);
  return () => {
    contents.removeListener?.('ipc-message', onIpcMessage);
    mainWindow.removeListener?.('close', onClose);
  };
}

module.exports = { attachWatchCloseGuard };
