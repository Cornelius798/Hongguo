'use strict';
/**
 * window-layout.fitWindowBounds 的测试（Phase 4，竖屏窗口自动收窄）。
 * 纯函数，不碰 Electron、不碰屏幕：进刷剧（portrait）时窗口收窄到竖屏
 * 比例，出刷剧（landscape）时恢复进入前的尺寸。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fitWindowBounds } = require('./window-layout');

const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
// 进入刷剧前的横屏窗口（居中 1100x750）
const landscape = { x: 410, y: 145, width: 1100, height: 750 };

test('portrait：收窄到竖屏比例（宽 ≤620、高 ≤940，宽 ≈ 高 × 0.74），居中', () => {
  const bounds = fitWindowBounds('portrait', landscape, workArea, null);
  assert.equal(bounds.height, 940);
  assert.equal(bounds.width, Math.min(620, Math.round(940 * 0.74)));
  assert.equal(bounds.width, 620);
  // 居中：x = 410 + (1100 - 620) / 2 = 650；y = 145 + (750 - 940) / 2 = 50
  assert.equal(bounds.x, 650);
  assert.equal(bounds.y, 50);
  assert.ok(bounds.width / bounds.height < 0.75, '竖屏比例');
});

test('portrait：工作区比 940 矮时按工作区高度收（不溢出屏幕）', () => {
  const small = { x: 0, y: 0, width: 1366, height: 700 };
  const bounds = fitWindowBounds('portrait', { x: 100, y: 50, width: 1100, height: 600 }, small, null);
  assert.equal(bounds.height, 700);
  assert.equal(bounds.width, Math.min(620, Math.round(700 * 0.74)));
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 1366);
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 700);
});

test('landscape：恢复进入前的尺寸与位置（previous 原样奉还）', () => {
  const portrait = fitWindowBounds('portrait', landscape, workArea, null);
  const back = fitWindowBounds('landscape', portrait, workArea, landscape);
  assert.deepEqual(back, landscape);
});

test('landscape：没有 previous 时用默认 1100x750，居中', () => {
  const bounds = fitWindowBounds('landscape', landscape, workArea, null);
  assert.equal(bounds.width, 1100);
  assert.equal(bounds.height, 750);
  assert.equal(bounds.x, 410);
  assert.equal(bounds.y, 145);
});

test('非法 mode 抛错', () => {
  assert.throws(() => fitWindowBounds('square', landscape, workArea, null), /Invalid window layout/);
  assert.throws(() => fitWindowBounds('', landscape, workArea, null), /Invalid window layout/);
});
