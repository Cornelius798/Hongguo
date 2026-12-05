const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { fetchPublicDetails, parsePublicDetails } = require('./public-details');

const SID = '7503745441910017049';
const VID = '7503780574541122622';
const html = (seriesId = SID, vid = '') => {
  const reviews = { total_count: '15536', reviews: Array.from({ length: 1200 }, (_, i) =>
    ({ content: `评${i}`, user_name: `u${i}`, create_time: '123', digg_count: '2', rating: 5 })) };
  return `window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail: {
    seriesDetail: { series_id: seriesId }, vid, seriesSocialInfo: { reviews }, episodeSocialInfo: { reviews },
  } } })};`;
};

test('公开详情默认仍为50条，导出可取1000条，不改字段协议和身份校验', () => {
  const small = parsePublicDetails(html(SID, VID), SID, VID);
  assert.equal(small.reviews.items.length, 50);
  assert.equal(small.episode_reviews.items.length, 50);
  const big = parsePublicDetails(html(SID, VID), SID, VID, { reviewsLimit: 1000 });
  assert.equal(big.reviews.items.length, 1000);
  assert.equal(big.episode_reviews.items.length, 1000);
  assert.equal(big.reviews.total, 15536);
  assert.deepEqual(big.reviews.items[0], { author: 'u0', avatar: '', content: '评0', created_at: 123000, likes: 2, rating: 5 });
  assert.throws(() => parsePublicDetails(html(), '1234567'), /剧集不匹配/);
  assert.throws(() => parsePublicDetails(html(SID, VID), SID, '1234567'), /分集不匹配/);
});

test('50与1000条缓存独立，同上限并发去重，失败后可重新请求', async t => {
  let calls = 0;
  let fail = false;
  t.mock.method(axios, 'get', async url => {
    calls++;
    if (fail) throw new Error('offline');
    return { data: html(new URL(url).searchParams.get('series_id')) };
  });
  const small = await fetchPublicDetails(SID);
  assert.equal(small.reviews.items.length, 50);
  const [a, b] = await Promise.all([
    fetchPublicDetails(SID, '', { reviewsLimit: 1000 }), fetchPublicDetails(SID, '', { reviewsLimit: 1000 }),
  ]);
  assert.equal(a.reviews.items.length, 1000);
  assert.deepEqual(b, a);
  assert.equal(calls, 2);
  assert.equal((await fetchPublicDetails(SID)).reviews.items.length, 50);
  assert.equal(calls, 2);
  const other = '7503745441910017050';
  fail = true;
  assert.equal((await fetchPublicDetails(other, '', { reviewsLimit: 1000 })).success, false);
  fail = false;
  assert.equal((await fetchPublicDetails(other, '', { reviewsLimit: 1000 })).reviews.items.length, 1000);
  // 失败那部多了一次播放页兜底请求：详情页 1 次 + 播放页 1 次。
  assert.equal(calls, 5);
});

test('取封面时详情页挂了换播放页再试；详情页成功（即使没封面）不换；取评论时不换', async t => {
  const detailHtml = (sid, cover) => `window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail: {
    seriesDetail: { series_id: sid, series_cover: cover }, seriesSocialInfo: {}, episodeSocialInfo: {},
  } } })};`;
  let detailFails = true;
  let detailCover = '';
  let failAll = false;
  let calls = 0;
  t.mock.method(axios, 'get', async url => {
    calls++;
    if (failAll) throw new Error('offline');
    const parsed = new URL(url);
    const sid = parsed.searchParams.get('series_id') || parsed.pathname.split('/').filter(Boolean).pop();
    if (parsed.pathname.startsWith('/detail')) {
      if (detailFails) throw new Error('detail down');
      return { data: detailHtml(sid, detailCover) };
    }
    return { data: detailHtml(sid, 'https://p6-novel.byteimg.com/novel-pic/player-cover~tplv-shrink:640:0.image') };
  });
  // 详情页直接挂了：播放页兜底给封面。
  const viaPlayer = await fetchPublicDetails('7503745441910017051');
  assert.equal(viaPlayer.success, true);
  assert.equal(viaPlayer.cover, 'https://p6-novel.byteimg.com/novel-pic/player-cover~tplv-shrink:640:0.image');
  assert.equal(calls, 2, 'detail failed once, player fallback once');
  // 详情页成功但没封面：不换播放页，直接返回详情数据（播放页是同一份 seriesDetail，不会有封面）。
  detailFails = false;
  const noCover = await fetchPublicDetails('7503745441910017052');
  assert.equal(noCover.success, true);
  assert.equal(noCover.cover, '');
  assert.equal(calls, 3, 'detail success is returned as-is');
  // 取评论（带 vid）时详情页失败不换播放页，只请求一次。
  failAll = true;
  const before = calls;
  assert.equal((await fetchPublicDetails(SID, VID)).success, false);
  assert.equal(calls - before, 1, 'comment fetch must not fall back to the player page');
});

test('同源同剧锁集跳转明确不可获取，不跟随或返回其他分集评论', async t => {
  t.mock.method(axios, 'get', async (url, options) => {
    assert.equal(options.maxRedirects, 0);
    throw { response: { status: 302, headers: { location: `/player/${SID}/1234567?pc_locked_episode=${VID}` } } };
  });
  const result = await fetchPublicDetails(SID, VID);
  assert.equal(result.success, false);
  assert.equal(result.code, 'EPISODE_COMMENTS_UNAVAILABLE');
  assert.equal(result.source_limited, true);
  assert.equal(result.items, undefined);
  assert.match(result.error, /未开放/);
});

test('跨站跨剧与普通跳转、HTTP错误和超时不误报来源未开放', async t => {
  const locations = [
    `https://example.com/player/${SID}/1234567?pc_locked_episode=${VID}`,
    `/player/1234567/1234567?pc_locked_episode=${VID}`,
    `/player/${SID}/1234567`,
    `/player/${SID}/1234567?pc_locked_episode=1234567`,
    `/detail?series_id=${SID}&pc_locked_episode=${VID}`,
    `https://user:pass@hongguoduanju.com/player/${SID}/1234567?pc_locked_episode=${VID}`,
    'http://[invalid',
  ];
  let failure;
  t.mock.method(axios, 'get', async () => { throw failure; });
  for (const location of locations) {
    failure = { response: { status: 302, headers: { location } } };
    const result = await fetchPublicDetails(SID, VID);
    assert.equal(result.success, false);
    assert.equal(result.code, undefined, location);
  }
  for (const status of [404, 503]) {
    failure = { response: { status, headers: { location: `/player/${SID}/1234567?pc_locked_episode=${VID}` } } };
    assert.equal((await fetchPublicDetails(SID, VID)).code, undefined);
  }
  failure = { code: 'ECONNABORTED' };
  assert.match((await fetchPublicDetails(SID, VID)).error, /超时/);
});
