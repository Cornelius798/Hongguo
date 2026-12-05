// preload.js — contextBridge 暴露（Phase 5）。
// 渲染层拿到两套桥：
//   - window.electronAPI：yuchen 壳契约（120 方法 + platform + 28 on* 事件），
//     方法经 'yuchen:call' 走 src/adapter/yuchen-api.js；
//     事件经 'yuchen:event'（name, payload）分发，唯一例外是老板键：
//     boss-key 控制器直接发 'boss-key-state' 通道（暂停走播放器通道，
//     见 src/adapter/boss-key.js），onBossKeyState 单独订阅它。
//   - window.hongguoCore：Phase 1 旧桥（core:call），保留给核心服务直调。
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const METHODS = [
  'getSettings', 'saveSettings', 'testProxy',
  'getAccountStatus', 'startAccountLogin', 'pollAccountLogin', 'cancelAccountLogin',
  'logoutAccount', 'openAccountWebLogin', 'getAccountHistory', 'playAccountHistory',
  'getCover', 'evictCover',
  'getWindowLayout', 'setWindowLayout', 'setStealthMode', 'getAlwaysOnTop', 'setAlwaysOnTop',
  'windowIsMaximized', 'windowMinimize', 'windowToggleMaximize', 'windowClose',
  'getBossKeyState', 'setBossKey', 'changeWindowZoom', 'setEpisodePanelOpen', 'searchWindowShow',
  'getAppInfo', 'getReleaseNotes', 'checkAppUpdate', 'getAppUpdateState', 'openAppUpdate',
  'getPlaybackDiagnostics', 'exportDiagnostics', 'logRendererError', 'getStorageUsage', 'getStorageRecovery',
  'restoreStorageBackup',
  'selectFolder', 'openFolder', 'showInFolder', 'openExternalUrl', 'openEpisodeExternal',
  'openLocalPlayback', 'releaseLocalPlayback', 'checkLocalFile', 'checkMediaAccess',
  'getSeriesList', 'addSeries', 'removeSeries', 'dismissSeries', 'forgetSeries',
  'restoreSeries', 'updateSeriesInfo', 'updateWatchHistoryCover', 'updateSeriesCover',
  'moveSeriesToTop', 'getSeriesEpisodes', 'searchResolve', 'hongguoResolve', 'playSeries',
  'getWatchHistory', 'updateWatchHistory', 'savePlaybackPosition', 'getPlaybackPosition',
  'getSeriesProgress', 'warmSeriesProgress', 'removeWatchHistory', 'removeWatchHistoryBatch',
  'refreshWatchHistory', 'checkWatchHistoryItem', 'acknowledgeWatchUpdates',
  'findSeriesSequels', 'findSeriesSeasons',
  'searchSeries', 'searchSeriesMore', 'browseCategories', 'browseList', 'getPublicDetails',
  'getMediaSources', 'setBuiltinSourceEnabled', 'getCustomSources', 'saveCustomSource',
  'deleteCustomSource', 'testCustomSource',
  'prepareOnlinePlay', 'releaseOnlinePlay', 'promoteOnlinePlay',
  'onlineCacheStatus', 'clearOnlineCache', 'clearSeriesPlaybackCache',
  'transcodeForPlayback', 'cancelTranscodeForPlayback',
  'compatCacheStatus', 'clearCompatCache', 'checkCompat', 'decodeCapability', 'setCodecCapability',
  'getDownloadTasks', 'getQueueStatus', 'downloadSingleEpisode', 'hongguoDownloadBatch',
  'downloadFollowingEpisodes', 'downloadSeriesToNas', 'stopDownload', 'retryTask', 'retryTasks',
  'pauseAll', 'resumeAll', 'rescanDownloads', 'deleteTasksWithFiles', 'deleteAllDownloaded',
  'deleteSeriesFiles', 'cleanupWatchedEpisode',
  'getMergeTasks', 'mergeSeries', 'deleteMergeTask', 'cancelMerge',
  'discoverCastDevices', 'startCasting', 'controlCasting',
  'nativePictureInPicture', 'enterNativePictureInPicture',
];

// 事件名（主进程 emit 用）→ preload 上的 on* 方法名。
const EVENTS = {
  onNavigate: 'navigate',
  onWatchHistoryUpdated: 'watch-history-updated',
  onWatchHistoryProgress: 'watch-history-progress',
  onTranscodeProgress: 'transcode-progress',
  onOnlinePlayProgress: 'online-play-progress',
  onDownloadProgress: 'download-progress',
  onDownloadTaskAdded: 'download-task-added',
  onDownloadCompleted: 'download-completed',
  onDownloadFailed: 'download-failed',
  onDownloadStopped: 'download-stopped',
  onDownloadQueueChanged: 'download-queue-changed',
  onStorageError: 'storage-error',
  onStealthState: 'stealth-state',
  onNativePictureInPicture: 'native-picture-in-picture',
  onMergeTaskAdded: 'merge-task-added',
  onMergeProgress: 'merge-progress',
  onMergeFailed: 'merge-failed',
  onMergeCompleted: 'merge-completed',
  onMediaSourcesChanged: 'media-sources-changed',
  onInterfaceZoomChanged: 'interface-zoom-changed',
  onAppUpdateState: 'app-update-state',
  onAppUpdatePreference: 'app-update-preference',
  onAccountUpdated: 'account-updated',
  onWindowMaximizeChanged: 'window-maximize-changed',
};

const electronAPI = { platform: process.platform };

for (const method of METHODS) {
  electronAPI[method] = (...args) => ipcRenderer.invoke('yuchen:call', method, ...args);
}

for (const [onName, eventName] of Object.entries(EVENTS)) {
  electronAPI[onName] = (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, name, payload) => { if (name === eventName) callback(payload); };
    ipcRenderer.on('yuchen:event', handler);
    return () => ipcRenderer.removeListener('yuchen:event', handler);
  };
}

// 老板键：控制器直接发 'boss-key-state' 通道，不走 'yuchen:event'。
electronAPI.onBossKeyState = (callback) => {
  if (typeof callback !== 'function') return () => {};
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on('boss-key-state', handler);
  return () => ipcRenderer.removeListener('boss-key-state', handler);
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);

contextBridge.exposeInMainWorld('hongguoCore', {
  platform: process.platform,
  call: (action, params) => ipcRenderer.invoke('core:call', action, params),
});
