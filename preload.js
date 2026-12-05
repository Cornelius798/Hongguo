// preload.js — contextBridge 最小暴露（Phase 1）。
// 渲染层只拿到 hongguoCore.call(action, params) + hongguoCore.platform，
// 不直接碰 Node/Electron。
//   - platform：渲染层判断 Windows/macOS/Linux 用；之前漏暴露导致
//     window.electronAPI.platform 永远是 undefined（审计 3.0.2 残留 bug 项），
//     现由 bridge 直接给 process.platform。
//   - 本项目没有 get-app-info 动态 import() 加载 asar 内 .mjs 的旧路
//     （duanju-zero 旧壳才有），故该审计项在新薄壳无对应处理点；
//     后续如需应用信息，走 core.* 动作经 IPC 取，不在 preload 里动态 import。
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hongguoCore', {
  platform: process.platform,
  call: (action, params) => ipcRenderer.invoke('core:call', action, params),
});
