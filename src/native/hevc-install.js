// SPDX-License-Identifier: GPL-3.0-only
// HEVC 视频扩展自动安装（融合自 Hongguo 1.0.1）。
// 首次启动检测 Microsoft.HEVCVideoExtension 是否已装：查当前用户与 -AllUsers
// 两路（1.0.3 的教训：单查当前用户会漏掉提权装到管理员名下的包）。
// 缺了就静默 Add-AppxPackage 装随包附带的官方 .appx；静默装失败才弹
// App Installer（且只弹一次，由 hevc_extension_prompted 设置 gate）。
// 装不上绝不阻塞启动：没扩展时播放走转码兜底。
'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

const PACKAGE_NAME = 'Microsoft.HEVCVideoExtension';
const APPX_FILE = 'HEVCVideoExtension.appx';

function defaultAppxPath() {
  // 打包后：extraResources 把 .appx 放到 resources 根目录。
  if (process.resourcesPath) return path.join(process.resourcesPath, APPX_FILE);
  // 开发模式：项目根目录下的 build/。
  return path.join(__dirname, '..', '..', 'build', APPX_FILE);
}

function psCommand(script) {
  return ['-NoProfile', '-NonInteractive', '-Command', script];
}

function createHevcInstaller(deps = {}) {
  const {
    platform = process.platform,
    execFileFn = execFile,
    openPath = null,
    fs = require('node:fs'),
    getAppxPath = defaultAppxPath,
    log = () => {},
  } = deps;

  const supported = platform === 'win32';

  function runPs(script, timeoutMs) {
    return new Promise(resolve => {
      execFileFn('powershell.exe', psCommand(script), { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
        resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  // 查一路：返回 true = 这一路找到了已装的包。
  async function checkOne(allUsers) {
    const flag = allUsers ? ' -AllUsers' : '';
    const { error, stdout } = await runPs(
      `Get-AppxPackage${flag} -Name ${PACKAGE_NAME} | Select-Object -ExpandProperty PackageFullName`,
      30000,
    );
    if (error) { log(`[HEVC] 检测${allUsers ? '（AllUsers）' : '（当前用户）'}失败:`, error.message); return false; }
    return stdout.trim().length > 0;
  }

  async function isInstalled() {
    if (!supported) return false;
    // 当前用户一路 + AllUsers 一路，任一路找到即已装。
    if (await checkOne(false)) return true;
    return checkOne(true);
  }

  async function installSilently() {
    if (!supported) return { success: false, error: '仅 Windows 支持 HEVC 扩展安装' };
    const appx = getAppxPath();
    if (!fs.existsSync(appx)) return { success: false, error: `未找到随包的 HEVC 扩展：${appx}` };
    // 路径里的单引号要双写（PowerShell 单引号字符串转义）。
    const quoted = `'${String(appx).replace(/'/g, "''")}'`;
    const { error, stderr } = await runPs(`Add-AppxPackage -Path ${quoted}`, 120000);
    if (error) {
      const detail = (stderr || error.message || '').trim().split('\n').pop();
      return { success: false, error: detail || error.message };
    }
    return { success: await isInstalled(), error: '' };
  }

  // 主入口：绝不抛错，返回结果由调用方决定是否弹框/记 prompted。
  // isPrompted: 本次启动前 hevc_extension_prompted 是否已为 true。
  // openInstaller: 弹 App Installer 的回调（main 传入 shell.openPath），缺省则不开。
  async function ensure({ isPrompted = false, openInstaller = openPath } = {}) {
    if (!supported) return { supported: false, installed: false };
    try {
      if (await isInstalled()) return { supported: true, installed: true, alreadyInstalled: true };
      const installed = await installSilently();
      if (installed.success) {
        return { supported: true, installed: true, installedNow: true, needsRestart: true };
      }
      log('[HEVC] 静默安装失败:', installed.error);
      if (isPrompted || typeof openInstaller !== 'function') {
        return { supported: true, installed: false, alreadyPrompted: !!isPrompted, error: installed.error };
      }
      const appx = getAppxPath();
      try {
        await openInstaller(appx);
        return { supported: true, installed: false, openedInstaller: true, error: installed.error };
      } catch (error) {
        log('[HEVC] 打开 App Installer 失败:', error?.message || error);
        return { supported: true, installed: false, openedInstaller: false, error: installed.error };
      }
    } catch (error) {
      log('[HEVC] 检测/安装异常（不阻塞启动）:', error?.message || error);
      return { supported: true, installed: false, error: error?.message || String(error) };
    }
  }

  return { PACKAGE_NAME, APPX_FILE, supported, isInstalled, installSilently, ensure, resolveAppxPath: getAppxPath };
}

module.exports = { createHevcInstaller, PACKAGE_NAME, APPX_FILE };
