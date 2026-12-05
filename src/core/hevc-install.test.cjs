// hevc-install.test.cjs — HEVC 扩展首次启动自动安装的决策逻辑测试。
// 只测决策与回退链（PowerShell/shell/dialog 全部 mock，不碰真系统）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const hevc = require('../native/hevc-install');

// mock exec：按 PowerShell 命令返回预设结果，并记录调用。
// present：当前用户查得到；allUsersPresent：只有 -AllUsers 才查得到。
function mockExec({ present = false, allUsersPresent = false, installOk = true, failDetect = false } = {}) {
  const calls = [];
  const fn = async (file, args) => {
    calls.push({ file, args });
    const cmd = args.join(' ');
    if (cmd.includes('Get-AppxPackage')) {
      if (failDetect) throw new Error('powershell boom');
      const hit = cmd.includes('-AllUsers') ? allUsersPresent : present;
      return { stdout: hit ? 'Microsoft.HEVCVideoExtension\r\n' : '', stderr: '' };
    }
    if (cmd.includes('Add-AppxPackage')) {
      if (!installOk) {
        const err = new Error('Add-AppxPackage failed');
        err.stdout = '';
        throw err;
      }
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
  fn.calls = calls;
  return fn;
}

function baseDeps(overrides = {}) {
  const saved = [];
  return {
    deps: {
      platform: 'win32',
      execFn: mockExec({}),
      shellOpenPath: async () => '',
      showRestartPrompt: async () => 'later',
      relaunchApp: () => {},
      getSettings: () => ({}),
      saveSettings: (s) => { saved.push(s); },
      resolveAppx: () => 'C:\\app\\resources\\bin\\HEVCVideoExtension.appx',
      log: () => {},
      ...overrides,
    },
    saved,
  };
}

// 文件存在性：ensure 里用 fs.existsSync 查 appx——测试里用真 temp 文件代替。
const fs = require('node:fs');
const os = require('node:os');
function realAppx(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hevc-test-'));
  const file = path.join(dir, 'HEVCVideoExtension.appx');
  fs.writeFileSync(file, 'fake-appx');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
}

test('resolveAppxPath：打包路径存在时优先用它', () => {
  const p = hevc.resolveAppxPath({
    resourcesPath: '/res',
    projectRoot: '/proj',
    existsSync: (x) => x === path.join('/res', 'bin', 'HEVCVideoExtension.appx'),
  });
  assert.equal(p, path.join('/res', 'bin', 'HEVCVideoExtension.appx'));
});

test('resolveAppxPath：打包路径没有时用开发路径', () => {
  const p = hevc.resolveAppxPath({
    resourcesPath: '/res',
    projectRoot: '/proj',
    existsSync: (x) => x === path.join('/proj', 'build', 'HEVCVideoExtension.appx'),
  });
  assert.equal(p, path.join('/proj', 'build', 'HEVCVideoExtension.appx'));
});

test('isPackagePresent：输出含包名判为已装，不含判为未装', async () => {
  assert.equal(await hevc.isPackagePresent({ execFn: mockExec({ present: true }) }), true);
  assert.equal(await hevc.isPackagePresent({ execFn: mockExec({ present: false }) }), false);
});

test('isPackagePresent：当前用户查不到但 -AllUsers 查得到也算已装', async () => {
  assert.equal(await hevc.isPackagePresent({ execFn: mockExec({ allUsersPresent: true }) }), true);
  assert.equal(await hevc.isPackagePresent({ execFn: mockExec({}) }), false);
});

test('isPackagePresent：两路都调不通时抛错（调用方定性为 unknown）', async () => {
  await assert.rejects(hevc.isPackagePresent({ execFn: mockExec({ failDetect: true }) }));
});

test('ensure：包只在 -AllUsers 下可见也算已装，不重复装', async (t) => {
  const appx = realAppx(t);
  const execFn = mockExec({ allUsersPresent: true });
  const { deps } = baseDeps({ execFn, resolveAppx: () => appx });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'already-installed');
  assert.equal(execFn.calls.filter((c) => c.args.join(' ').includes('Add-AppxPackage')).length, 0);
});

test('installAppx：命令是 Add-AppxPackage 且路径加单引号', async () => {
  const execFn = mockExec({});
  await hevc.installAppx("C:\\a'b\\HEVCVideoExtension.appx", { execFn });
  const cmd = execFn.calls[0].args.join(' ');
  assert.match(cmd, /Add-AppxPackage/);
  assert.match(cmd, /C:\\a''b\\HEVCVideoExtension\.appx/); // 单引号转义成两个
});

test('ensure：非 Windows 直接跳过，不调检测', async () => {
  const execFn = mockExec({});
  const r = await hevc.ensureHevcExtension({ platform: 'linux', execFn, log: () => {} });
  assert.equal(r.status, 'skipped');
  assert.equal(r.reason, 'not-windows');
  assert.equal(execFn.calls.length, 0);
});

test('ensure：已装就什么都不做', async (t) => {
  const appx = realAppx(t);
  const execFn = mockExec({ present: true });
  const { deps } = baseDeps({ execFn, resolveAppx: () => appx });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'already-installed');
  assert.equal(execFn.calls.filter((c) => c.args.join(' ').includes('Add-AppxPackage')).length, 0);
});

test('ensure：检测失败不装、不抛错', async () => {
  const execFn = mockExec({ failDetect: true });
  const { deps } = baseDeps({ execFn });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'unknown');
  assert.equal(r.error, 'detect-failed');
});

test('ensure：包缺失不装、不弹', async (t) => {
  const execFn = mockExec({});
  const { deps } = baseDeps({ execFn, resolveAppx: () => path.join(t.testRun ? '' : os.tmpdir(), 'no-such-appx.appx') });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'skipped');
  assert.equal(r.reason, 'no-appx');
});

test('ensure：静默安装成功 → 提示重启，用户选立即重启就 relaunch', async (t) => {
  const appx = realAppx(t);
  let relaunched = false;
  const { deps, saved } = baseDeps({
    execFn: mockExec({}),
    resolveAppx: () => appx,
    showRestartPrompt: async () => 'restart',
    relaunchApp: () => { relaunched = true; },
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'installed');
  assert.equal(r.method, 'silent');
  assert.equal(r.restart, true);
  assert.equal(relaunched, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].hevc_extension.prompted, true);
  assert.equal(saved[0].hevc_extension.version, '2.1.451.0');
});

test('ensure：静默安装成功，用户选稍后 → 不重启但记标记', async (t) => {
  const appx = realAppx(t);
  let relaunched = false;
  const { deps, saved } = baseDeps({
    execFn: mockExec({}),
    resolveAppx: () => appx,
    showRestartPrompt: async () => 'later',
    relaunchApp: () => { relaunched = true; },
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'installed');
  assert.equal(r.restart, false);
  assert.equal(relaunched, false);
  assert.equal(saved[0].hevc_extension.prompted, true);
});

test('ensure：静默失败 → 打开 App Installer，记标记', async (t) => {
  const appx = realAppx(t);
  let opened = null;
  const { deps, saved } = baseDeps({
    execFn: mockExec({ installOk: false }),
    resolveAppx: () => appx,
    shellOpenPath: async (p) => { opened = p; return ''; },
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'manual-install');
  assert.equal(r.opened, true);
  assert.equal(opened, appx);
  assert.equal(saved[0].hevc_extension.prompted, true);
});

test('ensure：静默失败且 App Installer 也打不开 → 失败、不抛错', async (t) => {
  const appx = realAppx(t);
  const { deps } = baseDeps({
    execFn: mockExec({ installOk: false }),
    resolveAppx: () => appx,
    shellOpenPath: async () => { throw new Error('no shell'); },
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'install-failed');
});

test('ensure：之前提示过但包还缺 → 静默重装（prompted 只拦 App Installer 弹窗）', async (t) => {
  const appx = realAppx(t);
  const execFn = mockExec({});
  const { deps } = baseDeps({
    execFn,
    resolveAppx: () => appx,
    getSettings: () => ({ hevc_extension: { prompted: true, version: '2.1.451.0' } }),
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'installed');
  assert.equal(r.method, 'silent');
  assert.equal(execFn.calls.filter((c) => c.args.join(' ').includes('Add-AppxPackage')).length, 1);
});

test('ensure：之前提示过、静默重装又失败 → 不再重复弹 App Installer', async (t) => {
  const appx = realAppx(t);
  const execFn = mockExec({ installOk: false });
  let opened = null;
  const { deps } = baseDeps({
    execFn,
    resolveAppx: () => appx,
    getSettings: () => ({ hevc_extension: { prompted: true, version: '2.1.451.0' } }),
    shellOpenPath: async (p) => { opened = p; return ''; },
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'install-failed');
  assert.equal(opened, null, 'App Installer must not pop up again');
  assert.equal(execFn.calls.filter((c) => c.args.join(' ').includes('Add-AppxPackage')).length, 1);
});

test('ensure：getSettings 抛错也不抛到外面', async () => {
  const execFn = mockExec({});
  const { deps } = baseDeps({
    execFn,
    getSettings: () => { throw new Error('store boom'); },
    resolveAppx: () => '/nope/HEVCVideoExtension.appx',
  });
  const r = await hevc.ensureHevcExtension(deps);
  assert.ok(r && typeof r.status === 'string');
});
