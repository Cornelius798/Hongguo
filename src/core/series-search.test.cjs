'use strict';
/**
 * series-search（Phase 2 按季关联找下一季）的测试。
 *
 * 覆盖：季名解析（中文数字/阿拉伯数字/第X季/第X部/Season N/无季号默认第 1 季）、
 * 同源同 base 才算续作（不同 base、不同来源、低季号、当前季本身都不算）、
 * findNextSeason 只取季号最小的下一季并给第 1 集、找不到时 found:false
 * （调用方停在季末）、本机候选命中时 localOnly 不联网、联网失败时保留
 * 本机候选并标 partial。
 *
 * 全部用注入的 fake search，不联网。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  searchSeries, findSeriesSequels, findNextSeason, seasonTitle, sourceOf, findSequels,
} = require('./series-search');

const S = (series_id, series_title) => ({ series_id, series_title });

test('seasonTitle：中文数字 / 阿拉伯数字 / 季部 / Season / 无季号', () => {
  // NFKC 会把全角 ？ 归一为半角 ?，base 是归一化后的形态（3.0.2 原行为）。
  assert.deepEqual(seasonTitle('谁说没灵根不能修仙的？之无灵证道第15季'), { base: '谁说没灵根不能修仙的?之无灵证道', season: 15, explicit: true });
  assert.deepEqual(seasonTitle('某某剧第2季'), { base: '某某剧', season: 2, explicit: true });
  assert.deepEqual(seasonTitle('某某剧第十六季'), { base: '某某剧', season: 16, explicit: true });
  assert.deepEqual(seasonTitle('某某剧第二部'), { base: '某某剧', season: 2, explicit: true });
  assert.deepEqual(seasonTitle('某某剧Season 3'), { base: '某某剧', season: 3, explicit: true });
  const plain = seasonTitle('某某剧');
  assert.equal(plain.base, '某某剧');
  assert.equal(plain.season, 1);
  assert.equal(plain.explicit, false);
  assert.equal(seasonTitle('某某剧（2024）').season, 1, '括号年份不是季号');
});

test('sourceOf：纯数字是红果，其它来源按前缀识别，未知返回 null', () => {
  assert.equal(sourceOf('738291029384756'), 'hongguo');
  assert.equal(sourceOf('xifan:abc:123'), 'xifan');
  assert.equal(sourceOf('hema:123'), 'hema');
  assert.equal(sourceOf('other-1'), null);
  assert.equal(sourceOf(''), null);
});

test('findSequels：只认同源同 base、季号更大的显式季', () => {
  const current = S('100001', '某某剧第2季');
  const candidates = [
    S('100002', '某某剧第3季'),
    S('100003', '某某剧第5季'),
    S('100004', '某某剧第4季'),
    S('100005', '某某剧第1季'), // 低季号不算
    S('100006', '某某剧'), // 无季号不算
    S('100007', '某某剧第2季'), // 当前季本身不算
    S('100008', '其它剧第3季'), // 不同 base 不算
    S('xifan:a:b', '某某剧第3季'), // 不同来源不算
    S('100001', '某某剧第9季'), // 同 id 不算
  ];
  const found = findSequels(current, candidates);
  assert.deepEqual(found.map((f) => f.series_id), ['100002', '100004', '100003'], '按季号升序，只取更高季');
});

test('findNextSeason：取季号最小的下一季，给第 1 集续播信息', async () => {
  const search = async () => ({ success: true, results: [] });
  const current = S('100001', '某某剧第2季');
  const local = [S('100003', '某某剧第5季'), S('100002', '某某剧第3季')];
  const next = await findNextSeason(current, local, search);
  assert.equal(next.found, true);
  assert.equal(next.nextSeriesId, '100002');
  assert.equal(next.nextTitle, '某某剧第3季');
  assert.equal(next.season, 3);
  assert.equal(next.episodeIndex, 1, '下一季从第 1 集续播');
});

test('findNextSeason：找不到下一季时 found:false，调用方停在季末', async () => {
  const search = async () => ({ success: true, results: [] });
  const current = S('100001', '某某剧第2季');
  const next = await findNextSeason(current, [], search);
  assert.equal(next.found, false);
  assert.equal(next.nextSeriesId, undefined);
});

test('findSeriesSequels：本机候选命中时 localOnly 不联网', async () => {
  let searchCalls = 0;
  const search = async () => { searchCalls += 1; return { success: true, results: [] }; };
  const current = S('100001', '某某剧第2季');
  const local = [S('100002', '某某剧第3季')];
  const found = await findSeriesSequels(current, local, search, { localOnly: true });
  assert.equal(found.success, true);
  assert.deepEqual(found.results.map((r) => r.series_id), ['100002']);
  assert.equal(searchCalls, 0, 'localOnly 不应联网');
});

test('findSeriesSequels：联网搜索补到下一季（主搜 base 命中 + 补搜下一季）', async () => {
  const search = async (keyword) => {
    if (keyword === '某某剧') {
      return { success: true, results: [S('100001', '某某剧第2季'), S('100002', '某某剧第3季')] };
    }
    return { success: true, results: [] };
  };
  const current = S('100001', '某某剧第2季');
  const found = await findSeriesSequels(current, [], search, { deadline: Date.now() + 30000 });
  assert.equal(found.success, true);
  assert.deepEqual(found.results.map((r) => r.series_id), ['100002']);
});

test('findSeriesSequels：联网失败时保留本机候选并标 partial', async () => {
  const search = async () => ({ success: false, results: [], error: '搜索暂不可用' });
  const current = S('100001', '某某剧第2季');
  const local = [S('100002', '某某剧第3季')];
  const found = await findSeriesSequels(current, local, search);
  assert.equal(found.success, true, '有本机候选时整体仍算成功');
  assert.equal(found.partial, true);
  assert.deepEqual(found.results.map((r) => r.series_id), ['100002']);
  const none = await findSeriesSequels(current, [], search);
  assert.equal(none.success, false, '无本机候选且联网失败时整体失败');
  assert.deepEqual(none.results, []);
});

test('findSeriesSequels：未知来源 / 无法解析的季名直接给明确错误', async () => {
  const search = async () => ({ success: true, results: [] });
  const unknown = await findSeriesSequels(S('other-1', '某某剧第2季'), [], search);
  assert.equal(unknown.success, false);
  assert.match(unknown.error, /来源暂不支持/);
});
