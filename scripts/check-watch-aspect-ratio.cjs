// Offline main-process boundary regression; no user data, network or real windows.
// 独立播放页窗口比例锁：进播放页按视频比例锁住窗口形状，退出即解除；
// 切集换源改比例时窗口跟到新比例；比例未知不加锁；全屏不改尺寸；下限 480×320 照常生效。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { attachWatchAspectRatio } = require('../src/native/watch-aspect-ratio');

class FakeWindow extends EventEmitter {
  constructor({ x = 0, y = 0, width = 1100, height = 750 } = {}) {
    super();
    this.destroyed = false;
    this.maximized = false;
    this.fullScreen = false;
    this.minimized = false;
    this.aspectCalls = [];
    this.boundsCalls = [];
    this.bounds = { x, y, width, height };
    this.aspectRatio = 0;
    this.webContents = new EventEmitter();
    this.webContents.mainFrame = {};
    this.webContents.getURL = () => this.url;
  }
  isDestroyed() { return this.destroyed; }
  isMaximized() { return this.maximized; }
  isFullScreen() { return this.fullScreen; }
  isMinimized() { return this.minimized; }
  getBounds() { return { ...this.bounds }; }
  getContentBounds() { return { ...this.bounds }; }
  setBounds(bounds) { this.bounds = { ...this.bounds, ...bounds }; this.boundsCalls.push(['setBounds', { ...this.bounds }]); }
  setContentBounds(bounds) { this.bounds = { ...this.bounds, ...bounds }; this.boundsCalls.push(['setContentBounds', { ...this.bounds }]); }
  setAspectRatio(value) { this.aspectCalls.push(value); this.aspectRatio = value; }
}

const trustedUrl = 'file:///trusted/index.html';
function fixture({ workArea = { x: 0, y: 0, width: 1920, height: 1040 }, bounds, isEnabled } = {}) {
  const mainWindow = new FakeWindow(bounds);
  mainWindow.url = trustedUrl;
  const api = attachWatchAspectRatio(mainWindow, {
    screen: { getDisplayMatching: () => ({ workArea }) },
    isTrustedUrl: url => url === trustedUrl,
    ...(isEnabled !== undefined ? { isEnabled } : {}),
  });
  const send = (channel, value, overrides = {}) => mainWindow.webContents.emit('ipc-message', {
    sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame, ...overrides,
  }, channel, value);
  return {
    mainWindow,
    send,
    api,
    setWatchMode: enabled => send('watch-mode-changed', enabled),
    setRatio: (width, height) => send('watch-aspect-ratio', { width, height }),
  };
}

(async () => {
  let failures = 0;
  const check = async (name, fn) => { try { await fn(); console.log(`PASS ${name}`); } catch (error) { failures++; console.error(`FAIL ${name}: ${error.message}`); } };
  await check('ratio reported outside watch mode is stored but not applied', async () => {
    const { mainWindow, setRatio } = fixture();
    setRatio(1920, 1080);
    assert.deepEqual(mainWindow.aspectCalls, []);
    assert.deepEqual(mainWindow.boundsCalls, []);
  });
  await check('entering watch mode locks the ratio and resizes the window to it', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture({ bounds: { x: 100, y: 100, width: 1100, height: 750 } });
    setRatio(1920, 1080);
    setWatchMode(true);
    assert.deepEqual(mainWindow.aspectCalls, [16 / 9]);
    assert.equal(mainWindow.boundsCalls.length, 1);
    const next = mainWindow.boundsCalls[0][1];
    assert.equal(next.width, 1100);
    assert.equal(next.height, 619, '1100 wide at 16:9 must be 619 tall, not 750 with bars');
    assert.equal(next.x + next.width / 2, 650, 'resize keeps the window centered');
    assert.ok(Math.abs(next.y + next.height / 2 - 475) <= 1, 'resize keeps the window centered (odd heights round to a pixel)');
  });
  await check('leaving watch mode clears the lock and restores the pre-entry bounds', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture({ bounds: { x: 100, y: 100, width: 1100, height: 750 } });
    setRatio(1920, 1080);
    setWatchMode(true);
    const calls = mainWindow.aspectCalls.length, resizes = mainWindow.boundsCalls.length;
    setWatchMode(false);
    assert.equal(mainWindow.aspectCalls.at(-1), 0);
    assert.equal(mainWindow.aspectCalls.length, calls + 1);
    assert.equal(mainWindow.boundsCalls.length, resizes + 1, 'exiting restores the window once');
    assert.deepEqual(mainWindow.boundsCalls.at(-1)[1], { x: 100, y: 100, width: 1100, height: 750 },
      'the main window returns to its pre-watch size and position');
  });
  await check('a maximized window does not save or restore bounds', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture();
    mainWindow.maximized = true;
    setRatio(1920, 1080);
    setWatchMode(true);
    assert.deepEqual(mainWindow.aspectCalls, [16 / 9], 'the ratio lock still applies');
    assert.deepEqual(mainWindow.boundsCalls, [], 'a maximized window is never resized');
    setWatchMode(false);
    assert.equal(mainWindow.aspectCalls.at(-1), 0);
    assert.deepEqual(mainWindow.boundsCalls, [], 'nothing to restore when nothing was saved');
  });
  await check('fullscreen at exit skips the restore', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture({ bounds: { x: 100, y: 100, width: 1100, height: 750 } });
    setRatio(1920, 1080);
    setWatchMode(true);
    const resizes = mainWindow.boundsCalls.length;
    mainWindow.fullScreen = true;
    setWatchMode(false);
    assert.equal(mainWindow.aspectCalls.at(-1), 0, 'the lock is still cleared');
    assert.equal(mainWindow.boundsCalls.length, resizes, 'a fullscreen window is left alone on exit');
  });
  await check('a new video ratio while watching re-locks and resizes to the new ratio', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture({ bounds: { x: 0, y: 0, width: 1100, height: 619 } });
    setRatio(1920, 1080);
    setWatchMode(true);
    setRatio(720, 1280);
    assert.equal(mainWindow.aspectCalls.at(-1), 720 / 1280);
    const next = mainWindow.boundsCalls.at(-1)[1];
    assert.equal(next.height, 1040, '1100 wide at 9:16 would be 1956 tall, so the work area caps the height');
    assert.equal(next.width, 585, 'width follows the capped height at the new ratio');
  });
  await check('the same ratio again does not resize or re-lock', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture();
    setRatio(1920, 1080);
    setWatchMode(true);
    const calls = mainWindow.aspectCalls.length, resizes = mainWindow.boundsCalls.length;
    setRatio(1280, 720);
    assert.equal(mainWindow.aspectCalls.length, calls);
    assert.equal(mainWindow.boundsCalls.length, resizes);
  });
  await check('zero, unknown and absurd ratios are ignored', async () => {
    const { mainWindow, setWatchMode, send } = fixture();
    setWatchMode(true);
    for (const size of [null, {}, { width: 0, height: 1080 }, { width: 1920, height: 0 },
      { width: NaN, height: 1080 }, { width: 1, height: 100 }, { width: 100, height: 1 }, 'x']) {
      send('watch-aspect-ratio', size);
    }
    assert.deepEqual(mainWindow.aspectCalls, []);
    assert.deepEqual(mainWindow.boundsCalls, []);
  });
  await check('untrusted senders, wrong frames and non-boolean watch flags are ignored', async () => {
    const { mainWindow, setRatio, setWatchMode, send } = fixture();
    setRatio(1920, 1080);
    send('watch-mode-changed', true, { senderFrame: {} });
    assert.deepEqual(mainWindow.aspectCalls, []);
    mainWindow.url = 'https://evil.invalid/';
    setWatchMode(true);
    assert.deepEqual(mainWindow.aspectCalls, [], 'untrusted page must not lock the window');
    mainWindow.url = trustedUrl;
    send('watch-mode-changed', 'yes');
    assert.deepEqual(mainWindow.aspectCalls, []);
    send('watch-mode-changed', true, { sender: new EventEmitter() });
    assert.deepEqual(mainWindow.aspectCalls, []);
  });
  await check('fullscreen keeps the ratio lock but never resizes', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture();
    setRatio(1920, 1080);
    setWatchMode(true);
    mainWindow.fullScreen = true;
    setRatio(720, 1280);
    assert.equal(mainWindow.aspectCalls.at(-1), 720 / 1280);
    assert.equal(mainWindow.boundsCalls.length, 1, 'only the enter-watch resize may have happened');
  });
  await check('resize respects the 300x200 minimum window size', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture({ bounds: { x: 0, y: 0, width: 300, height: 300 } });
    setRatio(1920, 1080);
    setWatchMode(true);
    const next = mainWindow.boundsCalls.at(-1)[1];
    assert.equal(next.height, 200, '16:9 at 300 wide would be 169 tall, below the 200 minimum');
    assert.equal(next.width, 356, 'width grows to satisfy both the minimum height and the ratio');
  });
  await check('disabled at attach: entering watch mode locks nothing and restores nothing', async () => {
    const { mainWindow, setRatio, setWatchMode, api } = fixture({ isEnabled: () => false });
    assert.equal(typeof api, 'function');
    assert.equal(typeof api.setEnabled, 'function');
    setRatio(1920, 1080);
    setWatchMode(true);
    assert.deepEqual(mainWindow.aspectCalls, []);
    assert.deepEqual(mainWindow.boundsCalls, []);
    setWatchMode(false);
    assert.deepEqual(mainWindow.aspectCalls, []);
    assert.deepEqual(mainWindow.boundsCalls, [], 'nothing saved, nothing restored when disabled');
  });
  await check('setEnabled(false) mid-watch clears the lock without resizing', async () => {
    const { mainWindow, setRatio, setWatchMode, api } = fixture({ bounds: { x: 100, y: 100, width: 1100, height: 750 } });
    setRatio(1920, 1080);
    setWatchMode(true);
    assert.equal(mainWindow.aspectCalls.at(-1), 16 / 9);
    api.setEnabled(false);
    assert.equal(mainWindow.aspectCalls.at(-1), 0, 'lock cleared on disable');
    const resizes = mainWindow.boundsCalls.length;
    setWatchMode(false);
    assert.equal(mainWindow.boundsCalls.length, resizes + 1, 'exiting still restores the pre-entry bounds');
  });
  await check('setEnabled(true) mid-watch re-applies the lock and resizes', async () => {
    const { mainWindow, setRatio, setWatchMode, api } = fixture({ isEnabled: () => false });
    setRatio(1920, 1080);
    setWatchMode(true);
    assert.deepEqual(mainWindow.aspectCalls, []);
    api.setEnabled(true);
    assert.equal(mainWindow.aspectCalls.at(-1), 16 / 9, 'lock applies on enable');
    assert.equal(mainWindow.boundsCalls.length, 1, 'window resizes to the ratio on enable');
  });
  await check('resize stays inside the display work area', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture({
      workArea: { x: 0, y: 0, width: 800, height: 600 },
      bounds: { x: 0, y: 0, width: 1100, height: 750 },
    });
    setRatio(1920, 1080);
    setWatchMode(true);
    const next = mainWindow.boundsCalls.at(-1)[1];
    assert.equal(next.width, 800);
    assert.equal(next.height, 450);
  });
  await check('closed window detaches and ignores further messages', async () => {
    const { mainWindow, setRatio, setWatchMode } = fixture();
    mainWindow.emit('closed');
    setRatio(1920, 1080);
    setWatchMode(true);
    assert.deepEqual(mainWindow.aspectCalls, []);
  });
  await check('a window without setAspectRatio skips the lock instead of throwing', async () => {
    const bare = new EventEmitter();
    bare.webContents = new EventEmitter();
    bare.webContents.mainFrame = {};
    bare.webContents.getURL = () => trustedUrl;
    assert.equal(typeof attachWatchAspectRatio(bare, { isTrustedUrl: url => url === trustedUrl }), 'function');
    assert.equal(typeof attachWatchAspectRatio(null), 'function');
    bare.webContents.emit('ipc-message', { sender: bare.webContents, senderFrame: bare.webContents.mainFrame }, 'watch-mode-changed', true);
  });
  if (failures) process.exitCode = 1;
})();
