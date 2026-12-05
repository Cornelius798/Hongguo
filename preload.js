// preload.js — contextBridge 最小暴露（Phase 0）。
// 渲染层只拿到 hongguoCore.call(action, params)，不直接碰 Node/Electron。
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hongguoCore', {
  call: (action, params) => ipcRenderer.invoke('core:call', action, params),
});
