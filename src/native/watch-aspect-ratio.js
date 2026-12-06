// SPDX-License-Identifier: GPL-3.0-only
'use strict';

// 独立播放页窗口比例锁：播放页（watchMode）内，窗口按当前视频的画面比例缩放，
// 拖边框只改大小不改形状，视频永远铺满窗口——不凭空加黑边、不裁切、不拉伸。
// 比例来自渲染进程上报的 videoWidth/videoHeight（loadedmetadata 时上报，
// 切集/换源后重新上报）；主界面不锁，退出播放页即解除。
// 进播放页前记下主界面窗口的尺寸与位置，点 X 回主界面时恢复原样
// （播放页拉大拉小都不影响主界面）；全屏/最大化时不记不恢复。
// 全屏/最大化时只记比例不改尺寸（Electron 在全屏下忽略比例锁）；
// 最小尺寸 300×200 照常生效（Electron 会同时满足最小尺寸与比例，
// 与 v1.0.5 的窗口下限一致：竖屏 300×400、横屏 300×200）。
const MAX_DIMENSION = 32768;
const MIN_RATIO = 0.1;
const MAX_RATIO = 10;
const MIN_CONTENT_WIDTH = 300;
const MIN_CONTENT_HEIGHT = 200;
const RATIO_EPSILON = 0.005;

function validSize(size) {
  if (!size || typeof size !== 'object' || Array.isArray(size)) return null;
  const width = size.width, height = size.height;
  if (typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(width) || !Number.isFinite(height)
    || width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
  return { width, height };
}

function ratioOf(size) {
  const valid = validSize(size);
  if (!valid) return null;
  const ratio = valid.width / valid.height;
  return ratio >= MIN_RATIO && ratio <= MAX_RATIO ? ratio : null;
}

function sameRatio(a, b) {
  return a !== null && b !== null && Math.abs(a - b) <= RATIO_EPSILON * b;
}

function attachWatchAspectRatio(mainWindow, { isTrustedUrl, screen, isEnabled } = {}) {
  // 比例锁是体验增强，绝不能因为窗口不支持 setAspectRatio（个别 BaseWindow
  // 形态或测试替身）就阻断窗口创建：不支持时静默跳过，只记一条警告。
  if (!mainWindow || typeof mainWindow.setAspectRatio !== 'function'
    || !mainWindow.webContents || typeof mainWindow.webContents.on !== 'function') {
    try { console.warn('[WatchAspect] 当前窗口不支持比例锁，已跳过'); } catch { /* 日志失败不影响启动 */ }
    const noop = () => {};
    noop.setEnabled = () => {};
    return noop;
  }
  const contents = mainWindow.webContents;
  let inWatchMode = false;
  let ratio = null;
  let appliedRatio = null;
  let detached = false;
  // “窗口跟随视频比例”设置（默认开）：关掉后不加锁、不记不恢复窗口尺寸，
  // 用户可在播放页自由拉伸窗口。isEnabled 不传时默认开，保持旧行为。
  let enabled = true;
  try { enabled = typeof isEnabled === 'function' ? isEnabled() !== false : true; } catch { enabled = true; }
  // 进播放页前的主界面窗口尺寸与位置；退出播放页时恢复到这里。
  let savedBounds = null;

  function readBounds() {
    if (detached || mainWindow.isDestroyed?.()) return null;
    if (mainWindow.isFullScreen?.() || mainWindow.isMaximized?.() || mainWindow.isMinimized?.()) return null;
    let bounds = null;
    try {
      bounds = typeof mainWindow.getBounds === 'function' ? mainWindow.getBounds() : null;
    } catch { return null; }
    if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)
      || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
      || bounds.width <= 0 || bounds.height <= 0) return null;
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }

  function saveBounds() {
    savedBounds = readBounds();
  }

  // 把窗口放回进播放页前的尺寸与位置；显示器换了就夹到当前工作区内。
  // 全屏/最大化/最小化时不动（不跟用户当前状态抢窗口）。
  function restoreBounds() {
    if (!savedBounds) return false;
    const target = savedBounds;
    savedBounds = null;
    if (detached || mainWindow.isDestroyed?.()) return false;
    if (mainWindow.isFullScreen?.() || mainWindow.isMaximized?.() || mainWindow.isMinimized?.()) return false;
    let next = { ...target };
    try {
      const area = screen?.getDisplayMatching?.(next)?.workArea;
      if (area && Number.isFinite(area.width) && Number.isFinite(area.height) && area.width > 0 && area.height > 0) {
        const width = Math.min(next.width, area.width);
        const height = Math.min(next.height, area.height);
        next = {
          x: Math.min(Math.max(next.x, area.x), area.x + area.width - width),
          y: Math.min(Math.max(next.y, area.y), area.y + area.height - height),
          width, height,
        };
      }
    } catch { /* 工作区读不到时按原样恢复 */ }
    try {
      if (typeof mainWindow.setBounds === 'function') mainWindow.setBounds(next);
      else if (typeof mainWindow.setContentBounds === 'function') mainWindow.setContentBounds(next);
      else return false;
    } catch { return false; }
    return true;
  }

  function trusted(event) {
    return event && event.sender === contents && event.senderFrame
      && event.senderFrame === contents.mainFrame
      && (!isTrustedUrl || isTrustedUrl(contents.getURL?.()));
  }

  function setLock(value) {
    if (detached || mainWindow.isDestroyed?.()) return false;
    try { mainWindow.setAspectRatio(value); } catch { return false; }
    appliedRatio = value === 0 ? null : value;
    return true;
  }

  // 按新比例调整窗口内容尺寸：尽量保持当前宽度、居中；同时满足 480×320 下限
  // 与当前显示器工作区。全屏/最大化/最小化时不改尺寸（只记比例锁）。
  function resizeToRatio(next) {
    if (detached || mainWindow.isDestroyed?.()) return false;
    if (mainWindow.isFullScreen?.() || mainWindow.isMaximized?.() || mainWindow.isMinimized?.()) return false;
    let bounds = null;
    try {
      bounds = typeof mainWindow.getContentBounds === 'function'
        ? mainWindow.getContentBounds() : mainWindow.getBounds?.();
    } catch { return false; }
    if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
      || bounds.width <= 0 || bounds.height <= 0) return false;
    if (sameRatio(bounds.width / bounds.height, next)) return false;
    let width = bounds.width;
    let height = Math.round(width / next);
    if (height < MIN_CONTENT_HEIGHT) { height = MIN_CONTENT_HEIGHT; width = Math.round(height * next); }
    if (width < MIN_CONTENT_WIDTH) { width = MIN_CONTENT_WIDTH; height = Math.round(width / next); }
    try {
      const area = screen?.getDisplayMatching?.(mainWindow.getBounds?.())?.workArea;
      if (area && Number.isFinite(area.width) && Number.isFinite(area.height) && area.width > 0 && area.height > 0) {
        if (width > area.width) { width = Math.max(MIN_CONTENT_WIDTH, area.width); height = Math.round(width / next); }
        if (height > area.height) { height = Math.max(MIN_CONTENT_HEIGHT, area.height); width = Math.round(height * next); }
      }
    } catch { /* 工作区读不到时只按最小尺寸算 */ }
    const centerX = bounds.x + bounds.width / 2;
    const centerY = bounds.y + bounds.height / 2;
    const nextBounds = { x: Math.round(centerX - width / 2), y: Math.round(centerY - height / 2), width, height };
    try {
      if (typeof mainWindow.setContentBounds === 'function') mainWindow.setContentBounds(nextBounds);
      else if (typeof mainWindow.setBounds === 'function') mainWindow.setBounds(nextBounds);
      else return false;
    } catch { return false; }
    return true;
  }

  function applyLock() {
    if (!enabled || !inWatchMode || ratio === null) return false;
    if (sameRatio(appliedRatio, ratio)) return false;
    if (!setLock(ratio)) return false;
    resizeToRatio(ratio);
    return true;
  }

  function clearLock() {
    if (appliedRatio === null) return false;
    return setLock(0);
  }

  // 设置开关运行时切换：关掉时只解除比例锁、不恢复窗口尺寸（用户还在播放页，
  // 窗口留在当前大小自由拉伸）；打开时若正在播放页、比例已知，立即重新上锁。
  function setEnabled(value) {
    enabled = value !== false;
    if (detached || mainWindow.isDestroyed?.()) return false;
    if (!enabled) return clearLock();
    return applyLock();
  }

  const onIpcMessage = (event, channel, value) => {
    if (!trusted(event)) return;
    if (channel === 'watch-mode-changed') {
      if (typeof value !== 'boolean') return;
      // 关掉跟随比例时不记主界面尺寸：退出播放页也不恢复，用户在播放页
      // 自由拉伸后的窗口尺寸原样保留。
      if (value && !inWatchMode && enabled) saveBounds();
      inWatchMode = value;
      if (inWatchMode) applyLock();
      else { clearLock(); restoreBounds(); }
      return;
    }
    if (channel !== 'watch-aspect-ratio') return;
    const next = ratioOf(value);
    if (next === null) return;
    const changed = !sameRatio(ratio, next);
    ratio = next;
    if (inWatchMode && changed) applyLock();
  };
  contents.on('ipc-message', onIpcMessage);
  const detach = () => {
    if (detached) return;
    detached = true;
    contents.removeListener?.('ipc-message', onIpcMessage);
  };
  detach.setEnabled = setEnabled;
  mainWindow.once?.('closed', detach);
  return detach;
}

module.exports = { attachWatchAspectRatio };
module.exports.attachWatchAspectRatio = attachWatchAspectRatio;
