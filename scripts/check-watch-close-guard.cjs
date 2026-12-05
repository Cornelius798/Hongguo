// No network or user data; exercise the player-page X-close guard with a fake window.
// 播放页点 X 回主界面（不关应用）；主界面点 X 正常关闭；真正退出时不拦截。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { attachWatchCloseGuard } = require('../src/native/watch-close-guard');

class FakeContents extends EventEmitter {
  mainFrame = {};
  getURL() { return 'file:///dist-react/index.html'; }
}
class FakeWindow extends EventEmitter {
  webContents = new FakeContents();
}

function setup({ platform = 'linux', trusted = true, quitting = false } = {}) {
  const win = new FakeWindow();
  let exitWatchCalls = 0;
  let requestQuitCalls = 0;
  let quittingState = quitting;
  const detach = attachWatchCloseGuard(win, {
    platform,
    isTrustedUrl: () => trusted,
    isQuitting: () => quittingState,
    onExitWatch: () => { exitWatchCalls++; },
    onRequestQuit: () => { requestQuitCalls++; },
  });
  const sendWatchMode = (value, { sender, senderFrame } = {}) => {
    win.webContents.emit('ipc-message',
      { sender: sender ?? win.webContents, senderFrame: senderFrame ?? win.webContents.mainFrame },
      'watch-mode-changed', value);
  };
  const close = () => {
    let prevented = false;
    win.emit('close', { preventDefault: () => { prevented = true; } });
    return prevented;
  };
  return {
    win, detach, sendWatchMode, close,
    setQuitting: value => { quittingState = value; },
    get exitWatchCalls() { return exitWatchCalls; },
    get requestQuitCalls() { return requestQuitCalls; },
  };
}

let checks = 0;
function check(name, fn) { fn(); checks++; }

check('main interface close quits the app', () => {
  const t = setup();
  assert.equal(t.close(), true, 'close is intercepted to drive app.quit()');
  assert.equal(t.exitWatchCalls, 0);
  assert.equal(t.requestQuitCalls, 1);
  t.detach();
});

check('player page close goes back to the library instead of quitting', () => {
  const t = setup();
  t.sendWatchMode(true);
  assert.equal(t.close(), true, 'close is intercepted');
  assert.equal(t.exitWatchCalls, 1);
  assert.equal(t.requestQuitCalls, 0);
  // 渲染进程回推已回主界面后，再点 X 正常退出。
  t.sendWatchMode(false);
  assert.equal(t.close(), true);
  assert.equal(t.exitWatchCalls, 1);
  assert.equal(t.requestQuitCalls, 1);
  t.detach();
});

check('a real quit is never blocked by the guard', () => {
  const t = setup();
  t.sendWatchMode(true);
  t.setQuitting(true);
  assert.equal(t.close(), false, 'close proceeds when the app is really quitting');
  assert.equal(t.exitWatchCalls, 0);
  assert.equal(t.requestQuitCalls, 0);
  t.detach();
});

check('untrusted watch-mode reports are ignored', () => {
  const t = setup();
  t.sendWatchMode(true, { sender: new FakeContents() });
  t.sendWatchMode(true, { senderFrame: {} });
  t.sendWatchMode('yes');
  t.win.webContents.emit('ipc-message',
    { sender: t.win.webContents, senderFrame: t.win.webContents.mainFrame },
    'other-channel', true);
  assert.equal(t.close(), true);
  assert.equal(t.exitWatchCalls, 0, 'no trusted watch-mode report arrived');
  assert.equal(t.requestQuitCalls, 1);
  t.detach();
});

check('untrusted renderer URL is ignored', () => {
  const t = setup({ trusted: false });
  t.sendWatchMode(true);
  assert.equal(t.close(), true);
  assert.equal(t.exitWatchCalls, 0);
  assert.equal(t.requestQuitCalls, 1);
  t.detach();
});

check('macOS still intercepts the player-page close but never drives app.quit()', () => {
  const t = setup({ platform: 'darwin' });
  assert.equal(t.close(), false, 'macOS library close lets the window close');
  assert.equal(t.requestQuitCalls, 0);
  t.sendWatchMode(true);
  assert.equal(t.close(), true, 'macOS player-page close is intercepted');
  assert.equal(t.exitWatchCalls, 1);
  assert.equal(t.requestQuitCalls, 0);
  t.detach();
});

check('detach removes both listeners', () => {
  const t = setup();
  t.detach();
  t.sendWatchMode(true);
  assert.equal(t.close(), false, 'no close handler left after detach');
  assert.equal(t.exitWatchCalls, 0);
  assert.equal(t.requestQuitCalls, 0);
});

check('invalid arguments throw', () => {
  assert.throws(() => attachWatchCloseGuard(null, { onExitWatch: () => {}, onRequestQuit: () => {} }), TypeError);
  assert.throws(() => attachWatchCloseGuard(new FakeWindow(), { onExitWatch: () => {} }), TypeError);
});

console.log(`PASS watch close guard: ${checks} checks`);
