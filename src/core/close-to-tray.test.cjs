// close-to-tray.test.cjs — 1.0.3 回归：点 X 默认真正退出，不收托盘。
//
// 根因：main.js 用 `close_to_tray !== false` 判定，设置缺失（undefined）即
// 当作收托盘；Settings 默认也是 true。点 X 后窗口只隐藏，主进程/渲染进程/
// GPU/托盘全留着，任务管理器剩一串 Hongguo 进程。修法：默认一律真退出，
// 只在设置里明确开启 close_to_tray 时才收托盘。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveCloseAction } = require('../adapter/close-to-tray');
const { getDefaultSettings } = require('../adapter/settings');

test('close action defaults to a real quit, tray only on explicit opt-in', () => {
  assert.equal(resolveCloseAction({ platform: 'win32' }), 'quit', 'no setting must quit');
  assert.equal(resolveCloseAction({ platform: 'win32', closeToTray: false }), 'quit');
  assert.equal(resolveCloseAction({ platform: 'win32', closeToTray: undefined }), 'quit');
  assert.equal(resolveCloseAction({ platform: 'win32', closeToTray: true }), 'hide', 'explicit opt-in still hides to tray');
  assert.equal(resolveCloseAction({ platform: 'darwin', closeToTray: true }), 'destroy', 'macOS keeps its native close behavior');
  assert.equal(resolveCloseAction({ platform: 'win32', closeToTray: true, quitReady: true }), 'destroy', 'quit flow must not re-hide');
  assert.equal(resolveCloseAction({ platform: 'win32', closeToTray: true, isQuitting: true }), 'destroy', 'tray quit must not re-hide');
});

test('settings default leaves close_to_tray off', () => {
  const defaults = getDefaultSettings({ getPath: () => '/tmp/hongguo-test' });
  assert.equal(defaults.close_to_tray, false, 'fresh installs must quit on X by default');
});

test('main window close handler only hides when the setting is explicitly true', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', '..', 'main.js'), 'utf8');
  assert.ok(main.includes('close_to_tray === true'), 'close handler must opt in with === true');
  assert.equal(main.includes('close_to_tray !== false'), false, 'the old !== false default must be gone');
});

test('shutdown path can cancel in-flight transcodes (no orphaned ffmpeg)', () => {
  const transcode = require('../adapter/transcode');
  assert.equal(typeof transcode.cancelAllTranscodes, 'function', 'cancel-all must exist for before-quit');
  assert.doesNotThrow(() => transcode.cancelAllTranscodes(), 'cancel-all with no jobs must be a no-op');
});
