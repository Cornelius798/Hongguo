// danmaku-layout.test.cjs — 弹幕渲染规则测试（纯函数，离线）。
// 覆盖：固定速度时长公式、尾随入场不叠字、轨道轮转铺满、轨满丢弃、
// 密度只筛当时可显示的（未来弹幕不丢）、同秒高赞优先、
// 高密度自动降字号、top/bottom 固定槽。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const layout = require('./danmaku-layout');

const item = (overrides = {}) => ({
  time: 1, text: '好家伙', color: '#FFFFFF', mode: 'scroll', likes: 0, id: '',
  ...overrides,
});

test('滚动时长按固定像素速度算：（容器宽 + 文本宽）/ 速度', () => {
  const { placed } = layout.assignTracks([item({ text: 'ab', widthPx: 100 })],
    { width: 1280, trackCount: 1, speedPxPerSec: 100, fontSize: 20 });
  assert.equal(placed.length, 1);
  // (1280 + 100) / 100 = 13.8 秒
  assert.equal(placed[0].durationMs, 13800);
  assert.equal(placed[0].track, 0);
});

test('滚动时长有下限：小容器里也不加速', () => {
  const { placed } = layout.assignTracks([item({ text: 'a', widthPx: 10 })],
    { width: 100, trackCount: 1, speedPxPerSec: 1000, fontSize: 20 });
  assert.equal(placed[0].durationMs, layout.MIN_SCROLL_DURATION_MS);
});

test('尾随入场不叠字：上一条尾巴未出右边缘时换轨，轨满则丢弃', () => {
  // 速度 100px/s，轨宽 1280，第一条宽 200：第二条需等 (200+24)/100 = 2.24 秒
  const first = item({ time: 0, text: '第一条', widthPx: 200 });
  const early = item({ time: 1, text: '第二条', widthPx: 100 });
  const late = item({ time: 3, text: '第三条', widthPx: 100 });
  const { placed, dropped } = layout.assignTracks([first, early, late],
    { width: 1280, trackCount: 1, speedPxPerSec: 100, minGapPx: 24 });
  assert.deepEqual(placed.map(entry => entry.text), ['第一条', '第三条']);
  assert.equal(placed[1].track, 0);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].text, '第二条');
  assert.equal(dropped[0].dropReason, 'no-track');
});

test('轨道轮转铺满：多条同时入场分到不同轨', () => {
  const rows = [0, 1, 2].map(index => item({ time: 0, text: `第${index}条`, widthPx: 100 }));
  const { placed, dropped } = layout.assignTracks(rows,
    { width: 1280, trackCount: 3, speedPxPerSec: 100 });
  assert.equal(placed.length, 3);
  assert.deepEqual(placed.map(entry => entry.track), [0, 1, 2]);
  assert.equal(dropped.length, 0);
});

test('轨满且都接不下时丢弃，不挤占', () => {
  const rows = [0, 1, 2, 3].map(index => item({ time: 0, text: `第${index}条`, widthPx: 100 }));
  const { placed, dropped } = layout.assignTracks(rows,
    { width: 1280, trackCount: 2, speedPxPerSec: 100 });
  assert.equal(placed.length, 2);
  assert.equal(dropped.length, 2);
});

test('密度过滤只筛当时可显示的：窗口外的弹幕进 future，不丢', () => {
  const rows = [
    item({ time: 1, text: '窗口内' }),
    item({ time: 100, text: '未来' }),
    item({ time: 200, text: '更远未来' }),
  ];
  const { visible, future, dropped } = layout.filterDensity(rows, 0, { windowSec: 10, maxPerSec: 8 });
  assert.deepEqual(visible.map(entry => entry.text), ['窗口内']);
  assert.deepEqual(future.map(entry => entry.text), ['未来', '更远未来']);
  assert.equal(dropped.length, 0);
});

test('密度过滤：同秒超量时留点赞多的，低赞的进 dropped', () => {
  const rows = Array.from({ length: 5 }, (_, index) => item({
    time: 1, text: `第${index}条`, likes: index,
  }));
  const { visible, dropped } = layout.filterDensity(rows, 0, { windowSec: 10, maxPerSec: 2 });
  // 留下的是点赞最多的两条；显示顺序仍按时间（同秒内按原顺序）
  assert.deepEqual(visible.map(entry => entry.text), ['第3条', '第4条']);
  assert.equal(dropped.length, 3);
  assert.ok(dropped.every(entry => entry.dropReason === 'density'));
});

test('密度过滤跳过已播过的弹幕（时钟回拨也不重复入场）', () => {
  const rows = [item({ time: 1, text: '已播' }), item({ time: 5, text: '未播' })];
  const { visible, future } = layout.filterDensity(rows, 3, { windowSec: 10 });
  assert.deepEqual(visible.map(entry => entry.text), ['未播']);
  assert.equal(future.length, 0);
});

test('高密度自动降字号：密度越高字越小，有下限', () => {
  assert.equal(layout.fontSizeForDensity(5), 20);
  assert.equal(layout.fontSizeForDensity(20), 16); // 0.8 档
  assert.equal(layout.fontSizeForDensity(30), 13); // 0.65 档，20*0.65=13
  assert.ok(layout.fontSizeForDensity(1000) >= layout.MIN_FONT_SIZE_PX);
});

test('顶部/底部固定弹幕占固定槽，槽满丢弃，时长固定', () => {
  const rows = [
    item({ time: 0, text: '顶1', mode: 'top' }),
    item({ time: 1, text: '顶2', mode: 'top' }),
    item({ time: 2, text: '顶3', mode: 'top' }),
    item({ time: 0, text: '底1', mode: 'bottom' }),
  ];
  const { placed, dropped } = layout.assignTracks(rows, { fixedTrackCount: 2, fixedDurationMs: 4000 });
  assert.equal(placed.filter(entry => entry.mode === 'top').length, 2);
  assert.equal(placed.filter(entry => entry.mode === 'bottom').length, 1);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].text, '顶3');
  assert.equal(placed.find(entry => entry.text === '顶1').durationMs, 4000);
  // 固定槽到期后可复用：5 秒后 top 槽空了
  const reuse = layout.assignTracks(
    [item({ time: 0, text: '顶1', mode: 'top' }), item({ time: 5, text: '顶后', mode: 'top' })],
    { fixedTrackCount: 1, fixedDurationMs: 4000 });
  assert.equal(reuse.placed.length, 2);
  assert.equal(reuse.dropped.length, 0);
});

test('layoutDanmaku 一站式：密度筛 + 降字号 + 轨道分配', () => {
  const rows = Array.from({ length: 20 }, (_, index) => item({
    time: 1, text: `弹幕${index}`, likes: index,
  }));
  const result = layout.layoutDanmaku(rows, 0, {
    width: 1280, trackCount: 4, windowSec: 10, maxPerSec: 8,
  });
  // 20 条同秒 → 密度筛留 8 条；8 条 / 10 秒 = 0.8/s，未触发降字号
  assert.equal(result.stats.visible, 8);
  assert.equal(result.placed.length, 4); // 4 条轨同时入场只能放 4 条
  assert.equal(result.dropped.length, 20 - 4);
  assert.equal(result.stats.fontSize, 20);
  assert.equal(result.future.length, 0);
});

test('layoutDanmaku 高密度时字号下降', () => {
  // 300 条分布在 10 秒窗口内：30/s，触发 0.65 档
  const rows = Array.from({ length: 300 }, (_, index) => item({
    time: index / 30, text: `弹${index}`,
  }));
  const result = layout.layoutDanmaku(rows, 0, { width: 1280, trackCount: 8, windowSec: 10 });
  assert.equal(result.stats.fontSize, 13);
});

test('estimateTextWidth：中文按 1em、拉丁按 0.55em', () => {
  assert.equal(layout.estimateTextWidth('中文', 20), 40);
  assert.equal(layout.estimateTextWidth('ab', 20), 22);
  assert.equal(layout.estimateTextWidth('', 20), 0);
});

test('非法条目被跳过，不影响其它弹幕', () => {
  const rows = [item(), null, { time: -1, text: '负时间' }, { time: 2, text: '' }, item({ time: 3, text: '有效' })];
  const { placed } = layout.assignTracks(rows, { trackCount: 4 });
  assert.deepEqual(placed.map(entry => entry.text), ['好家伙', '有效']);
});

test('颜色归一复用 danmaku.normalizeColor：非法值变白', () => {
  const { placed } = layout.assignTracks([item({ color: '乱七八糟' })], { trackCount: 2 });
  assert.equal(placed[0].color, '#FFFFFF');
  const ok = layout.assignTracks([item({ color: '#00ff00' })], { trackCount: 2 });
  assert.equal(ok.placed[0].color, '#00FF00');
});
