const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const file = path.resolve(__dirname, '../main.js'), req = createRequire(file);
const app = new EventEmitter();
Object.assign(app, { getVersion: () => '1.2.0', getPath: () => '/synthetic', commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }) });
let settings = {}, response, requests = 0, requestOptions, responses = [];
const handlers = {}, opened = [], events = [], sender = {};
const store = { setErrorHandler() {}, getSettings: () => settings, saveSettings: v => { settings = v; } };
const electron = { app, ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, protocol: { registerSchemesAsPrivileged() {} },
  shell: { openExternal: async url => { opened.push(url); } },
  session: { defaultSession: { setProxy: async () => {}, clearAuthCache: async () => {}, closeAllConnections: async () => {} } } };
const axios = { get: async (url, options) => { requests++; requestOptions = { url, ...options }; const next = responses.length ? responses.shift() : response; if (next instanceof Error) throw next; return next?.httpResponse || { data: await next }; } };
const context = vm.createContext({ require: name => name === 'electron' ? electron : name === 'axios' ? axios : name === './src/store' ? store : req(name), __dirname: path.dirname(file), process, Buffer, URL, AbortController, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} } });
vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
vm.runInContext('mainWindow = { webContents: testSender };', Object.assign(context, { testSender: sender }));
require('./fixtures/trusted-ipc.cjs')(context, handlers);
context.sendToRenderer = (name, value) => events.push([name,value]);
context.applyProxySettings = async () => {};
const ipc = (name, ...args) => handlers[name]({}, ...args);
(async()=>{
  assert.equal(typeof handlers['check-app-update'], 'function', 'update detection IPC must exist');
  assert.equal(typeof handlers['download-app-update'], 'function', 'in-app download IPC must exist');
  assert.equal(typeof handlers['cancel-app-update'], 'function', 'cancellation IPC must exist');
  assert.equal((await ipc('cancel-app-update')).success, true);
  assert.equal(typeof handlers['install-app-update'], 'function', 'explicit installation IPC must exist');
  assert.equal((await ipc('get-app-update-state')).supported, false, 'development app must not update itself');
  assert.equal((await ipc('download-app-update')).success, false);
  assert.equal((await ipc('install-app-update')).success, false);
  assert.equal((await ipc('get-settings')).app_updates_enabled, false);
  settings.app_updates_enabled=false;
  assert.equal((await ipc('check-app-update')).enabled,false);assert.equal(requests,0);
  settings.app_updates_enabled=true;
  // 更新检查已移除（2.0.7）：私库 releases API 未授权返回 404，version.json 也已从
  // proxy-pool 删除，永远查不到新版。check-app-update 直接返回未启用，不发任何请求，
  // 即使设置里还开着也不例外。
  let result = await ipc('check-app-update');
  assert.equal(result.enabled, false, 'update check is removed and must always report disabled');
  assert.equal(result.release, null);
  assert.equal(requests, 0, 'removed update check must not fetch version.json or any endpoint');
  assert.equal((await ipc('open-app-update')).success, true, 'failed checks must retain a fixed manual fallback');
  assert.equal(opened.at(-1), 'https://github.com/Cornelius798/duanju-zero/releases/latest');
  let resolve; response = new Promise(r => { resolve = r; }); const pending = ipc('check-app-update');
  await ipc('save-settings', { app_updates_enabled: false }); resolve({ latestVersion: '3.0' });
  assert.equal((await pending).enabled, false); assert.ok(events.some(([n, v]) => n === 'app-update-preference' && v === false));
  assert.equal((await ipc('open-app-update')).success, false);
  settings.app_updates_enabled = true;
  let finishFallback;
  responses = [new Promise(resolve => { finishFallback = resolve; })];
  const lateFallback = ipc('check-app-update');
  await Promise.resolve();
  await ipc('save-settings', { app_updates_enabled: false });
  finishFallback({ latestVersion: '3.0' });
  assert.equal((await lateFallback).enabled, false, 'disabled setting must suppress late results');
  vm.runInContext("appUpdateInstaller = {getState:()=>({status:'installing'}),cancel:()=>{throw Error('must not cancel installation')}}", context);
  assert.equal((await ipc('cancel-app-update')).success, false, 'cannot cancel once installation starts');
  console.log('PASS update IPC: removed check always reports disabled without fetching, opt-out, persisted preference, manual fallback and late-response suppression');
})().catch(e => { console.error(e); process.exitCode = 1; });
