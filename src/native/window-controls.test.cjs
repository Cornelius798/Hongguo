// No network or user data; exercise the frameless window controls with a fake window.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createWindowControls } = require('./window-controls');

const main = new EventEmitter();
main.webContents = new EventEmitter();
main.webContents.mainFrame = {};
main.isDestroyed = () => false;
let maximized = false;
let minimizedCalls = 0, maximizeCalls = 0, unmaximizeCalls = 0, closeCalls = 0;
main.minimize = () => { minimizedCalls++; };
main.maximize = () => { maximizeCalls++; maximized = true; };
main.unmaximize = () => { unmaximizeCalls++; maximized = false; };
main.isMaximized = () => maximized;
main.isFullScreen = () => !!main.fullscreen;
main.close = () => { closeCalls++; };
const handlers = {};
const ipcMain = { handle: (name, fn) => { handlers[name] = fn; }, on() {} };
let maximizeChanged = [];
const controls = createWindowControls({
  ipcMain,
  getMainWindow: () => main,
  onMaximizeChanged: value => { maximizeChanged.push(value); },
});
controls.attach(main);
const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };

assert.equal(handlers['window-is-maximized'](event), false);
assert.equal(handlers['window-toggle-maximize'](event), true);
assert.equal(maximizeCalls, 1);
assert.equal(handlers['window-is-maximized'](event), true);

// 全屏状态查询（圆角窗口：全屏时四角归零，渲染进程据此切 class）。
assert.equal(handlers['window-is-fullscreen'](event), false);
main.fullscreen = true;
assert.equal(handlers['window-is-fullscreen'](event), true);
main.fullscreen = false;
assert.equal(handlers['window-toggle-maximize'](event), false);
assert.equal(unmaximizeCalls, 1);
assert.equal(handlers['window-minimize'](event), true);
assert.equal(minimizedCalls, 1);
assert.equal(handlers['window-close'](event), true);
assert.equal(closeCalls, 1);

// 最大化状态变化会回推渲染进程（还原/最大化图标切换）。
main.emit('maximize');
main.emit('unmaximize');
assert.deepEqual(maximizeChanged, [true, false]);

// 非主窗口的请求一律拒绝。
assert.throws(() => handlers['window-minimize']({ sender: {}, senderFrame: {} }));
assert.throws(() => handlers['window-toggle-maximize']({ sender: main.webContents, senderFrame: {} }));
assert.throws(() => handlers['window-close']({ sender: {}, senderFrame: main.webContents.mainFrame }));
assert.equal(minimizedCalls, 1, 'rejected requests must not minimize');
assert.equal(closeCalls, 1, 'rejected requests must not close');

console.log('window controls: minimize, maximize toggle, close, state push and permissions passed');
