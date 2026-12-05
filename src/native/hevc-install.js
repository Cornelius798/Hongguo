// hevc-install.js — HEVC 视频扩展（微软官方免费包）首次启动自动安装。
//
// 背景：用户那台 Windows 没有 HEVC 扩展（免费 OEM 版装不上），H.265 内容只能走
// 转码回落。把微软官方免费扩展的 .appx 随包附带，首次启动检测到本机没有就自动装上，
// 装完重启程序即可直接播 H.265，无需转码。
//
// 只做“缺了就装”：不改系统其他设置，不碰付费版。检测/安装失败都不阻塞启动
// （转码回落那条路还在）。所有入口都不抛错，只返回结果对象。
//
// 本模块只依赖 node 内置模块（不直接 require electron），Electron 侧的
// shell/dialog/app 由调用方（main.js）注入，方便单元测试。
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const PACKAGE_NAME = 'Microsoft.HEVCVideoExtension';
const APPX_FILE = 'HEVCVideoExtension.appx';
const APPX_VERSION = '2.1.451.0'; // 随包 .appx 的版本（微软官方免费扩展，x64）
const DETECT_TIMEOUT_MS = 15000;
const INSTALL_TIMEOUT_MS = 120000;

function defaultExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

// 找随包 .appx：打包后在 resources/bin/（extraResources），开发时在 build/。
// 返回第一个真实存在的位置；都不存在时返回打包后的期望位置（供报错定位）。
function resolveAppxPath({ resourcesPath = '', projectRoot = '', existsSync = fs.existsSync } = {}) {
  const candidates = [];
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'bin', APPX_FILE));
  if (projectRoot) candidates.push(path.join(projectRoot, 'build', APPX_FILE));
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch (_) { /* 存在性检查失败就当不存在 */ }
  }
  return candidates[0] || path.join('build', APPX_FILE);
}

// PowerShell 单引号转义：' 写成 ''。
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// 本机有没有 HEVC 扩展：Get-AppxPackage 查包名。先查当前用户；查不到再查
// -AllUsers（提权装到管理员名下的包，当前用户查不到时会漏掉）。
// 两路都调不通才抛错（调用方定性为 unknown，不安装）；一路通了但没包即未装。
async function isPackagePresent({ execFn = defaultExecFile } = {}) {
  let sawSuccess = false;
  for (const scope of ['', '-AllUsers']) {
    try {
      const { stdout } = await execFn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command',
          `Get-AppxPackage ${scope ? `${scope} ` : ''}-Name ${PACKAGE_NAME} | Select-Object -ExpandProperty Name`],
        { timeout: DETECT_TIMEOUT_MS, windowsHide: true });
      sawSuccess = true;
      if (String(stdout || '').toLowerCase().includes(PACKAGE_NAME.toLowerCase())) return true;
    } catch (_) { /* 这一路查不到就试下一路（-AllUsers 没权限时也会报错） */ }
  }
  if (!sawSuccess) throw new Error('HEVC 检测失败：Get-AppxPackage 两路均未返回');
  return false;
}

// 静默安装随包 .appx（微软签名包、按用户安装，一般不用管理员）。
// 成功返回 true；失败抛错（调用方退到 App Installer）。
async function installAppx(appxPath, { execFn = defaultExecFile } = {}) {
  await execFn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command',
      `Add-AppxPackage -Path ${psQuote(appxPath)}`],
    { timeout: INSTALL_TIMEOUT_MS, windowsHide: true });
  return true;
}

// 设置里记“已处理过”（装完并提示过，或已弹过 App Installer）；
// 只用来拦重复弹 App Installer，不拦静默重装（见 ensure 里的 promptedBefore）。
function markPrompted(settings, saveSettings) {
  try {
    const next = {
      ...(settings || {}),
      hevc_extension: { prompted: true, version: APPX_VERSION, at: new Date().toISOString() },
    };
    saveSettings(next);
  } catch (_) { /* 标记写失败不阻塞 */ }
}

// 首次启动自动安装的编排。永不抛错，只返回结果对象；调用方 fire-and-forget。
async function ensureHevcExtension(deps = {}) {
  const {
    platform = process.platform,
    execFn = defaultExecFile,
    shellOpenPath = null, // (appxPath) => Promise<string>，'' 表示已打开
    showRestartPrompt = null, // () => Promise<'restart'|'later'>
    relaunchApp = null, // () => void
    getSettings = () => ({}),
    saveSettings = () => {},
    resolveAppx = null, // () => string
    log = () => {},
  } = deps;
  try {
    if (platform !== 'win32') return { status: 'skipped', reason: 'not-windows' };

    // 1）检测：包在就什么都不做（每次启动只查包在不在，不重复装）。
    let present = false;
    try {
      present = await isPackagePresent({ execFn });
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      log(`HEVC 检测失败（不安装、不阻塞）：${detail}`);
      return { status: 'unknown', error: 'detect-failed' };
    }
    if (present) return { status: 'already-installed' };

    // prompted 只记“已弹过 App Installer / 已提示过重启”，不再拦静默重装：
    // 上次没装上不代表这次装不上（上次 App Installer 可能没点完）；包还在缺
    // 就每次启动都静默试一次，成功了再提示重启。
    let settings = {};
    try {
      settings = getSettings() || {};
    } catch (_) {
      settings = {};
    }
    const promptedBefore = Boolean(settings.hevc_extension && settings.hevc_extension.prompted);

    const appxPath = resolveAppx ? resolveAppx() : null;
    if (!appxPath || !fs.existsSync(appxPath)) {
      log(`HEVC 安装包缺失，不安装：${appxPath || APPX_FILE}`);
      return { status: 'skipped', reason: 'no-appx' };
    }

    // 2）静默安装。
    try {
      await installAppx(appxPath, { execFn });
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      log(`HEVC 静默安装失败：${detail}，改用 App Installer 打开`);
      // 之前已弹过 App Installer 就不再重复弹窗：只静默重试，不打扰。
      if (promptedBefore) {
        log('HEVC 安装失败：之前已弹过 App Installer，本次不再重复打开');
        return { status: 'failed', error: 'install-failed' };
      }
      // 3）退到 App Installer：用系统默认方式打开 .appx，让用户点一下安装。
      let opened = false;
      try {
        if (shellOpenPath) {
          await shellOpenPath(appxPath);
          opened = true;
        }
      } catch (_) {
        opened = false;
      }
      if (opened) {
        markPrompted(settings, saveSettings);
        return { status: 'manual-install', opened: true };
      }
      log('HEVC 安装失败：静默安装与 App Installer 均未成功');
      return { status: 'failed', error: 'install-failed' };
    }

    // 4）装完一次性提示重启（HEVC 扩展刚装上要重启程序才生效）。
    let choice = 'later';
    try {
      if (showRestartPrompt) choice = await showRestartPrompt();
    } catch (_) {
      choice = 'later';
    }
    markPrompted(settings, saveSettings);
    if (choice === 'restart' && relaunchApp) {
      try {
        relaunchApp();
      } catch (_) { /* 重启失败也不阻塞 */ }
    }
    log(`HEVC 扩展已安装（${APPX_VERSION}），用户选择：${choice === 'restart' ? '立即重启' : '稍后'}`);
    return { status: 'installed', method: 'silent', restart: choice === 'restart' };
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    log(`HEVC 检查异常（不阻塞启动）：${detail}`);
    return { status: 'error', error: detail };
  }
}

module.exports = {
  PACKAGE_NAME,
  APPX_FILE,
  APPX_VERSION,
  resolveAppxPath,
  isPackagePresent,
  installAppx,
  ensureHevcExtension,
};
