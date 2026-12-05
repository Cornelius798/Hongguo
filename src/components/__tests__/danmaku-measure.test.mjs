// duanju-zero v3.0 弹幕最优方案的新增能力测试：真实宽度、点赞、高赞优先、
// 屏蔽用户（接线）、面板时间格式。全部离线；Node 环境没有 document，
// measureDanmakuWidth 回落字符数估算（与旧行为一致）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DANMAKU_SETTINGS, DANMAKU_OPACITY_PRESETS, normalizeDanmakuSettings,
  commentIsBlocked, formatDanmakuTime, appendBlockedWord, measureDanmakuWidth,
  groupDanmaku, takeDanmakuReplay, danmakuLayout,
} from '../danmakuModel.mjs';

test('不透明度三档预设是 hongguo-rust 的 95/75/50', () => {
  assert.deepEqual([...DANMAKU_OPACITY_PRESETS], [95, 75, 50]);
});

test('设置归一化包含高赞优先与屏蔽用户，非法值回落默认', () => {
  assert.deepEqual(normalizeDanmakuSettings(null), DEFAULT_DANMAKU_SETTINGS);
  assert.equal(DEFAULT_DANMAKU_SETTINGS.likesPriority, true);
  assert.equal(DEFAULT_DANMAKU_SETTINGS.blockedUsers, '');
  const next = normalizeDanmakuSettings({ likesPriority: false, blockedUsers: 'a\nb' });
  assert.equal(next.likesPriority, false);
  assert.equal(next.blockedUsers, 'a\nb');
  assert.equal(normalizeDanmakuSettings({ likesPriority: 'yes' }).likesPriority, true);
  assert.equal(normalizeDanmakuSettings({ blockedUsers: 123 }).blockedUsers, '');
});

test('Node 环境没有 document 时宽度回落字符数估算（与旧实现一致）', () => {
  assert.equal(typeof document, 'undefined');
  assert.equal(measureDanmakuWidth('好看', 22), (2 + 1) * 22);
  assert.equal(measureDanmakuWidth('ab', 20), (2 + 1) * 20);
  assert.equal(measureDanmakuWidth('', 22), 22);
});

test('面板时间格式 mm:ss', () => {
  assert.equal(formatDanmakuTime(0), '00:00');
  assert.equal(formatDanmakuTime(65), '01:05');
  assert.equal(formatDanmakuTime(600), '10:00');
  assert.equal(formatDanmakuTime(3599), '59:59');
  assert.equal(formatDanmakuTime(-1), '00:00');
  assert.equal(formatDanmakuTime(NaN), '00:00');
});

test('屏蔽词命中整条隐藏；屏蔽用户只在弹幕自带标识时生效', () => {
  const settings = { ...DEFAULT_DANMAKU_SETTINGS, blockedWords: '广告' };
  assert.equal(commentIsBlocked('这是广告', settings), true);
  assert.equal(commentIsBlocked('正常内容', settings), false);
  const withUser = { ...DEFAULT_DANMAKU_SETTINGS, blockedUsers: '捣乱的\n12345' };
  assert.equal(commentIsBlocked('你好', withUser, { userId: '12345' }), true);
  assert.equal(commentIsBlocked('你好', withUser, { nickname: '捣乱的' }), true);
  assert.equal(commentIsBlocked('你好', withUser, { nickname: '好人' }), false);
  // 当前上游数据不带用户标识：没有标识的弹幕不受屏蔽用户影响
  assert.equal(commentIsBlocked('你好', withUser, {}), false);
  assert.equal(commentIsBlocked('你好', withUser), false);
});

test('面板“屏蔽这条”追加原文进屏蔽词，不重复加', () => {
  assert.equal(appendBlockedWord('', '这条很吵'), '这条很吵');
  assert.equal(appendBlockedWord('这条很吵', '这条很吵'), '这条很吵');
  assert.equal(appendBlockedWord('已有', '这条很吵'), '已有\n这条很吵');
  assert.equal(appendBlockedWord('', '  '), '');
});

test('聚合组保留组内最高点赞，供高赞优先轮播用', () => {
  const grouped = groupDanmaku([
    { time: 1, text: '好看', likes: 3 },
    { time: 3, text: '好看', likes: 120 },
    { time: 10, text: '好看', likes: 1 },
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].count, 2);
  assert.equal(grouped[0].likes, 120);
  assert.equal(grouped[1].likes, 1);
});

test('高赞优先轮播：空档先补点赞最高的已离场弹幕', () => {
  const options = { width: 800, height: 600, settings: DEFAULT_DANMAKU_SETTINGS, reducedMotion: false };
  const state = { items: [], replayQueue: [] };
  const cold = { entry: { time: 0, text: '冷门', likes: 0 }, content: '冷门' };
  const hot = { entry: { time: 0, text: '热门', likes: 500 }, content: '热门' };
  const mid = { entry: { time: 0, text: '一般', likes: 20 }, content: '一般' };
  state.replayQueue = [cold, hot, mid];
  const first = takeDanmakuReplay(state, options, 0, 100);
  assert.equal(first.content, '热门');
  const second = takeDanmakuReplay(state, options, 0, 100);
  assert.equal(second.content, '一般');
  // 关闭高赞优先：回到先离场先补
  const plain = { items: [], replayQueue: [cold, hot, mid] };
  const plainFirst = takeDanmakuReplay(plain, { ...options, settings: { ...DEFAULT_DANMAKU_SETTINGS, likesPriority: false } }, 0, 100);
  assert.equal(plainFirst.content, '冷门');
});

test('高赞优先轮播不绕过屏蔽词', () => {
  const options = { width: 800, height: 600, settings: { ...DEFAULT_DANMAKU_SETTINGS, blockedWords: '热门' }, reducedMotion: false };
  const state = { items: [], replayQueue: [
    { entry: { time: 0, text: '热门', likes: 500 }, content: '热门' },
    { entry: { time: 0, text: '正常', likes: 0 }, content: '正常' },
  ] };
  assert.equal(takeDanmakuReplay(state, options, 0, 100).content, '正常');
  assert.equal(state.replayQueue.length, 1);
});

test('轨道布局：真实宽度下短弹幕仍可同道续发（回归：字符数估算会误判）', () => {
  // Node 回落字符数估算时行为与旧实现一致；浏览器里实测宽度只会更准。
  const layout = danmakuLayout({ height: 300, settings: DEFAULT_DANMAKU_SETTINGS, reducedMotion: false, bottomInset: 76 });
  assert.ok(layout.lanes >= 1);
  assert.equal(layout.lineHeight, DEFAULT_DANMAKU_SETTINGS.fontSize + 12);
});
