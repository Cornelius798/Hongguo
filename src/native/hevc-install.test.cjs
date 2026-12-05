const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHevcInstaller, PACKAGE_NAME } = require('./hevc-install');

// Fake powershell: records scripts, answers by installed set.
function fakeExecFactory({ installed = new Set(), installFails = false } = {}) {
  const seen = [];
  const fn = (file, args, _options, callback) => {
    seen.push({ file, script: args[args.length - 1] });
    const script = args[args.length - 1];
    if (/Get-AppxPackage/.test(script)) {
      const allUsers = /-AllUsers/.test(script);
      const found = allUsers ? installed.has('all') : installed.has('user');
      callback(null, found ? `${PACKAGE_NAME}_2.1.451.0_x64__8wekyb3d8bbwe\n` : '', '');
      return;
    }
    if (/Add-AppxPackage/.test(script)) {
      if (installFails) { callback(new Error('exit 1'), '', 'Add-AppxPackage : Deployment failed'); return; }
      installed.add('user');
      callback(null, '', '');
      return;
    }
    callback(new Error('unexpected script: ' + script), '', '');
  };
  return { fn, seen, installed };
}

const appx = 'C:\\app\\resources\\HEVCVideoExtension.appx';
const fs = { existsSync: p => p === appx };

test('already installed (current user) skips install', async () => {
  const { fn, seen } = fakeExecFactory({ installed: new Set(['user']) });
  const installer = createHevcInstaller({ platform: 'win32', execFileFn: fn, fs, getAppxPath: () => appx, log: () => {} });
  const result = await installer.ensure({ isPrompted: false });
  assert.deepEqual(result, { supported: true, installed: true, alreadyInstalled: true });
  assert.equal(seen.filter(s => /Add-AppxPackage/.test(s.script)).length, 0, 'no install attempted');
});

test('admin-installed package is found via the AllUsers check', async () => {
  const { fn, seen } = fakeExecFactory({ installed: new Set(['all']) });
  const installer = createHevcInstaller({ platform: 'win32', execFileFn: fn, fs, getAppxPath: () => appx, log: () => {} });
  const result = await installer.ensure({ isPrompted: false });
  assert.equal(result.installed, true);
  assert.equal(result.alreadyInstalled, true);
  assert.ok(seen.some(s => /-AllUsers/.test(s.script)), 'AllUsers check runs');
});

test('missing package installs silently and reports needsRestart', async () => {
  const { fn, seen } = fakeExecFactory({ installed: new Set() });
  const installer = createHevcInstaller({ platform: 'win32', execFileFn: fn, fs, getAppxPath: () => appx, log: () => {} });
  const result = await installer.ensure({ isPrompted: false });
  assert.equal(result.installed, true);
  assert.equal(result.installedNow, true);
  assert.equal(result.needsRestart, true);
  assert.ok(seen.some(s => /Add-AppxPackage/.test(s.script)), 'silent install attempted');
});

test('silent install failure opens App Installer once, then never again', async () => {
  const { fn } = fakeExecFactory({ installed: new Set(), installFails: true });
  let opened = [];
  const openInstaller = async p => { opened.push(p); };
  const installer = createHevcInstaller({ platform: 'win32', execFileFn: fn, fs, getAppxPath: () => appx, log: () => {} });
  const first = await installer.ensure({ isPrompted: false, openInstaller });
  assert.equal(first.installed, false);
  assert.equal(first.openedInstaller, true);
  assert.deepEqual(opened, [appx]);
  // Second run with prompted=true: no installer popup.
  opened = [];
  const second = await installer.ensure({ isPrompted: true, openInstaller });
  assert.equal(second.installed, false);
  assert.equal(second.alreadyPrompted, true);
  assert.equal(opened.length, 0, 'installer must not pop again');
});

test('missing .appx never throws and never blocks', async () => {
  const { fn } = fakeExecFactory({ installed: new Set() });
  const installer = createHevcInstaller({ platform: 'win32', execFileFn: fn, fs: { existsSync: () => false }, getAppxPath: () => appx, log: () => {} });
  const result = await installer.ensure({ isPrompted: false, openInstaller: async () => {} });
  assert.equal(result.installed, false);
  assert.ok(result.error, 'reports the missing appx');
});

test('non-Windows is a no-op', async () => {
  const installer = createHevcInstaller({ platform: 'darwin', log: () => {} });
  const result = await installer.ensure({ isPrompted: false });
  assert.deepEqual(result, { supported: false, installed: false });
});
