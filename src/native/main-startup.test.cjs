// Static contract tests for main-process fixes that cannot run headless:
// #4 startup order (window before proxy), #5 exception safety net,
// #8 exit verification (3.0.2 exit was already clean; verify the original
// cancel-on-timeout logic is intact and no 1.0.3 cleanup was ported in).
// These read main.js source; they do not require Electron.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');

test('#4 window is created before proxy init (no 20s black screen)', () => {
  const ready = main.indexOf('app.whenReady()');
  assert.ok(ready >= 0, 'whenReady block exists');
  const body = main.slice(ready);
  const createAt = body.indexOf('createWindow();');
  const proxyAt = body.indexOf('await applyProxyForStartup(settings)');
  assert.ok(createAt >= 0 && proxyAt >= 0, 'both calls present');
  assert.ok(createAt < proxyAt, 'createWindow() must come before the proxy await');
  // The later createWindow (after proxy init) must be guarded, not unconditional.
  const later = body.indexOf('createWindow();', proxyAt);
  assert.ok(later >= 0, 'a later createWindow guard exists');
  assert.ok(body.slice(Math.max(0, later - 120), later).includes('if (!mainWindow || mainWindow.isDestroyed())'),
    'later createWindow must be guarded so no second window is created');
});

test('#5 uncaughtException / unhandledRejection handlers exist', () => {
  assert.ok(/process\.on\('uncaughtException'/.test(main), 'uncaughtException handler');
  assert.ok(/process\.on\('unhandledRejection'/.test(main), 'unhandledRejection handler');
  assert.ok(/writeCrashLog\('uncaughtException'/.test(main) || /fatalErrorExit\('uncaughtException'/.test(main),
    'uncaughtException must log to the crash file');
});

test('#5 main page load has a guarded .catch and single-instance lock failure is reported', () => {
  assert.ok(/loadFile\(path\.join\(__dirname, 'dist-react', 'index\.html'\)\)/.test(main),
    'main page loadFile present');
  assert.ok(/typeof loaded\.catch === 'function'/.test(main),
    'load .catch must be guarded so test doubles returning undefined do not throw');
  assert.ok(/onLoadFailed/.test(main), 'load failure handler present');
  const lock = main.indexOf('requestSingleInstanceLock()');
  const lockBlock = main.slice(lock, lock + 400);
  assert.ok(/showErrorBox/.test(lockBlock), 'lock failure must show a dialog instead of quitting silently');
});

test('#8 original 3.0.2 exit logic is intact: timeout cancels quit, children die via abort', () => {
  // 3.0.2 的退出本来就是干净的（用户 2026-12-06 04:38 亲口）；1.0.3 那套
  // 没生效的退出清理不往旧代码上搬。这里只验原逻辑还在。
  assert.ok(!/mediaChildren/.test(main), 'no 1.0.3 media-children mechanism was ported');
  const quit = main.indexOf("app.on('before-quit'");
  assert.ok(quit >= 0, 'before-quit handler exists');
  const quitBlock = main.slice(quit, quit + 3000);
  assert.ok(/setTimeout\(\(\) => resolve\(false\), 10000\)/.test(quitBlock), '10s cleanup timeout still present');
  assert.ok(/已取消本次退出。应用未强制关闭/.test(quitBlock),
    'timeout must still cancel the quit and tell the user (original 3.0.2 behavior)');
  assert.ok(/cancelCompatJob\(job\)/.test(quitBlock), 'stalled compat jobs are still aborted on quit');
  assert.ok(/stopMergeChildren\(task\)/.test(quitBlock), 'running merges still stop their children on quit');
  assert.ok(/pauseAllTasks\(\)/.test(quitBlock), 'downloads are still paused and saved on quit');
});
