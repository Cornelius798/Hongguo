import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toDisplayCover, isUsableCover, resolveMirrorCover, clearMirrorCoverCache,
  alternateCoverHost, evictMirrorCover, parseSeasonNumber, seasonlessTitle,
  matchSearchCover, resolveCoverByTitleSearch, resolveCover, firstNonEmptyCover,
  titlePlaceholderHue, titlePlaceholderInitial } from '../coverImageModel.mjs';

test('byteimg .image covers are rewritten to .jpeg, other URLs pass through', () => {
  assert.equal(
    toDisplayCover('https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image'),
    'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg',
  );
  assert.equal(toDisplayCover('https://p3-novel.byteimg.com/img/x.jpeg'), 'https://p3-novel.byteimg.com/img/x.jpeg');
  assert.equal(toDisplayCover(''), '');
  assert.equal(toDisplayCover(null), '');
});

test('HEIC covers are not usable, https jpeg covers are', () => {
  assert.equal(isUsableCover('https://example.com/a.heic'), false);
  assert.equal(isUsableCover('https://example.com/a.heic?x=1'), false);
  assert.equal(isUsableCover('https://example.com/a.jpeg'), true);
  assert.equal(isUsableCover(''), false);
  assert.equal(isUsableCover('http://example.com/a.jpeg'), false);
});

test('mirror cover resolves once per series and is cached', async () => {
  clearMirrorCoverCache();
  let calls = 0;
  const fetchDetails = async (sid) => {
    calls++;
    assert.equal(sid, '7698294694886788121');
    return { success: true, cover: 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image' };
  };
  const first = resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails });
  const second = resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails });
  assert.equal(await first, 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(await second, 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 1, 'in-flight requests are deduplicated');
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails }),
    'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 1, 'resolved covers are cached');
  clearMirrorCoverCache();
});

test('mirror cover failures resolve to empty and do not throw', async () => {
  clearMirrorCoverCache();
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: async () => ({ success: false }) }), '');
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: async () => { throw new Error('boom'); } }), '');
  assert.equal(await resolveMirrorCover('not-a-series', { getPublicDetails: async () => ({}) }), '');
  assert.equal(await resolveMirrorCover('7698294694886788121', {}), '', 'no fetcher available resolves empty');
  clearMirrorCoverCache();
});

test('mirror cover retries a transient failure and then succeeds', async () => {
  clearMirrorCoverCache();
  let calls = 0;
  const fetchDetails = async () => {
    calls++;
    if (calls < 3) return { success: false, error: 'mirror busy' };
    return { success: true, cover: 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image' };
  };
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails }),
    'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 3, 'two failures are retried before success');
  clearMirrorCoverCache();
});

test('mirror cover gives up after three failed attempts and caches the failure briefly', async () => {
  clearMirrorCoverCache();
  let calls = 0;
  const fetchDetails = async () => { calls++; throw new Error('timeout'); };
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails }), '');
  assert.equal(calls, 3, 'one initial attempt plus two retries');
  // A cached failure does not hit the fetcher again.
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails }), '');
  assert.equal(calls, 3, 'failure is cached briefly');
  clearMirrorCoverCache();
});

test('CDN edge swap only swaps p3/p6 byteimg hosts', () => {
  assert.equal(alternateCoverHost('https://p3-novel.byteimg.com/a/b.jpeg'), 'https://p6-novel.byteimg.com/a/b.jpeg');
  assert.equal(alternateCoverHost('https://p6-novel.byteimg.com/a/b.jpeg'), 'https://p3-novel.byteimg.com/a/b.jpeg');
  assert.equal(alternateCoverHost('https://example.com/a.jpeg'), '');
  assert.equal(alternateCoverHost(''), '');
});

test('a cached cover equal to an excluded URL is refetched and swapped to the other edge', async () => {
  clearMirrorCoverCache();
  let calls = 0;
  const sid = '7698294694886788121';
  const fetchDetails = async () => {
    calls++;
    return { success: true, cover: 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image' };
  };
  assert.equal(await resolveMirrorCover(sid, { getPublicDetails: fetchDetails }),
    'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 1);
  // 缓存里就是那条死地址：不强制也得重抓，详情页又给同一条就换 p6 边缘。
  assert.equal(await resolveMirrorCover(sid, { getPublicDetails: fetchDetails,
    excludeUrls: ['https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg'] }),
    'https://p6-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 2, 'excluded cache entry is refetched, not served');
  clearMirrorCoverCache();
});

test('an evicted dead cover is refetched instead of served from cache', async () => {
  clearMirrorCoverCache();
  const sid = '7698294694886788121';
  let cover = 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image';
  const fetchDetails = async () => ({ success: true, cover });
  assert.equal(await resolveMirrorCover(sid, { getPublicDetails: fetchDetails }),
    'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  evictMirrorCover(sid, 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  cover = 'https://p6-novel.byteimg.com/img/novel-pic/def~tplv-shrink:640:0.image';
  assert.equal(await resolveMirrorCover(sid, { getPublicDetails: fetchDetails }),
    'https://p6-novel.byteimg.com/img/novel-pic/def~tplv-shrink:640:0.jpeg');
  clearMirrorCoverCache();
});

test('both CDN edges excluded resolves empty instead of serving a known-dead address', async () => {
  clearMirrorCoverCache();
  const fetchDetails = async () => ({ success: true, cover: 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image' });
  const dead = ['https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg',
    'https://p6-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg'];
  assert.equal(await resolveMirrorCover('7698294694886788121', { getPublicDetails: fetchDetails, excludeUrls: dead }), '');
  clearMirrorCoverCache();
});

const WULING_S17 = { series_id: '7673512389072931865',
  series_title: '谁说没灵根不能修仙的？之无灵证道第十七季', episode_count: 102,
  cover: 'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.image' };
const WULING_S34 = { series_id: '7686444695785835582',
  series_title: '谁说没灵根不能修仙的？之无灵证道第34季', episode_count: 102,
  cover: 'https://p6-novel.byteimg.com/novel-pic/1deebf2acd6c2d3ab288df8ad8017c68~tplv-shrink:640:0.image' };
const WULING_S18 = { series_id: '7674274641149430808',
  series_title: '谁说没灵根不能修仙的？之无灵证道第十八季', episode_count: 90,
  cover: 'https://p3-novel.byteimg.com/novel-pic/9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d~tplv-shrink:640:0.image' };

test('season numbers parse from Chinese and Arabic numerals, plain words do not count', () => {
  assert.equal(parseSeasonNumber('谁说没灵根不能修仙的？之无灵证道第十七季'), 17);
  assert.equal(parseSeasonNumber('谁说没灵根不能修仙的？之无灵证道第二十一季'), 21);
  assert.equal(parseSeasonNumber('某剧第十季'), 10);
  assert.equal(parseSeasonNumber('某剧第一季'), 1);
  assert.equal(parseSeasonNumber('某剧第16季'), 16);
  assert.equal(parseSeasonNumber('谁说没灵根不能修仙的？之无灵证道44季'), 44);
  assert.equal(parseSeasonNumber('谁说没灵根不能修仙的？之无灵证道第49季'), 49);
  assert.equal(parseSeasonNumber('谁说没灵根不能修仙的？之无灵证道'), null);
  assert.equal(parseSeasonNumber('四季平安'), null);
  assert.equal(seasonlessTitle('谁说没灵根不能修仙的？之无灵证道第十七季'), '谁说没灵根不能修仙的？之无灵证道');
  assert.equal(seasonlessTitle('谁说没灵根不能修仙的？之无灵证道44季'), '谁说没灵根不能修仙的？之无灵证道');
});

test('title search matches the same season and episode count, never a same-count other season', () => {
  // 102 集既有第十七季也有第 34 季：只认季号 + 集数都对上的那一个。
  const results = [WULING_S34, WULING_S17, WULING_S18];
  assert.equal(
    matchSearchCover(results, { title: '谁说没灵根不能修仙的？之无灵证道第十七季', episodeCount: 102 }),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  assert.equal(
    matchSearchCover(results, { title: '谁说没灵根不能修仙的？之无灵证道第十八季', episodeCount: 90 }),
    'https://p3-novel.byteimg.com/novel-pic/9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d~tplv-shrink:640:0.jpeg');
  assert.equal(matchSearchCover(results, { title: '谁说没灵根不能修仙的？之无灵证道第十七季', episodeCount: 100 }), '',
    'episode count mismatch must not match');
  assert.equal(matchSearchCover([WULING_S34], { title: '谁说没灵根不能修仙的？之无灵证道第十七季', episodeCount: 102 }), '',
    'same episode count but a different season must not match');
  assert.equal(matchSearchCover(results, { title: '另一部剧第十七季', episodeCount: 102 }), '',
    'a different drama must not match');
});

test('title search returns empty when the match is ambiguous or missing', () => {
  const twoDifferent = [
    { ...WULING_S17, cover: 'https://p3-novel.byteimg.com/novel-pic/aaaa~tplv-shrink:640:0.image' },
    { ...WULING_S17, series_id: '7673512389072931866', cover: 'https://p3-novel.byteimg.com/novel-pic/bbbb~tplv-shrink:640:0.image' },
  ];
  assert.equal(matchSearchCover(twoDifferent, { title: WULING_S17.series_title, episodeCount: 102 }), '',
    'two different covers for the same season is ambiguous');
  const duplicated = [WULING_S17, { ...WULING_S17, series_id: '7673512389072931866' }];
  assert.equal(matchSearchCover(duplicated, { title: WULING_S17.series_title, episodeCount: 102 }),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg',
    'the same cover listed twice is not ambiguous');
  assert.equal(matchSearchCover([], { title: WULING_S17.series_title, episodeCount: 102 }), '');
  assert.equal(matchSearchCover([WULING_S17], { title: '', episodeCount: 102 }), '');
  // 登记标题没季号时，只认同样没季号的正片，不认某一季。
  const base = { series_id: '7637569673411709976', series_title: '谁说没灵根不能修仙的？之无灵证道',
    episode_count: 78, cover: 'https://p3-novel.byteimg.com/novel-pic/6ee76cbe0409499f49ad29c79a092dc4~tplv-shrink:640:0.image' };
  assert.equal(matchSearchCover([base, WULING_S17], { title: base.series_title, episodeCount: 78 }),
    'https://p3-novel.byteimg.com/novel-pic/6ee76cbe0409499f49ad29c79a092dc4~tplv-shrink:640:0.jpeg');
});

test('title search resolves a cover by full title and caches it', async () => {
  clearMirrorCoverCache();
  let calls = 0;
  const searchSeries = async (keyword, options) => {
    calls++;
    assert.equal(keyword, '谁说没灵根不能修仙的？之无灵证道第十七季', 'search uses the full registered title');
    assert.equal(options?.appSearch, true, 'title fallback tries App search first');
    assert.equal(options?.fuzzy, false, 'title fallback does not run fuzzy supplements');
    return { success: true, results: [WULING_S34, WULING_S17] };
  };
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, { searchSeries }),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 1);
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, { searchSeries }),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  assert.equal(calls, 1, 'resolved title covers are cached');
  clearMirrorCoverCache();
});

test('title search returns empty without throwing on failure, missing fetcher or empty title', async () => {
  clearMirrorCoverCache();
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102,
    { searchSeries: async () => ({ success: false, error: '搜索超时' }) }), '');
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102,
    { searchSeries: async () => { throw new Error('boom'); } }), '');
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, {}), '', 'no fetcher available resolves empty');
  assert.equal(await resolveCoverByTitleSearch('', 102, { searchSeries: async () => { throw new Error('must not be called'); } }), '');
  clearMirrorCoverCache();
});

test('title search swaps a known-dead cover to the other CDN edge', async () => {
  clearMirrorCoverCache();
  const dead = 'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg';
  const searchSeries = async () => ({ success: true, results: [WULING_S17] });
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, { searchSeries, excludeUrls: [dead] }),
    'https://p6-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  clearMirrorCoverCache();
});

// App 搜索结果：cover 已是改写后的 jpeg（hongguo-app-search 的 appCover 所为），
// series_title / episode_count 与镜像结果同字段，可直接进同一份严格匹配。
const WULING_S17_APP = { series_id: '7673512389072931865',
  series_title: '谁说没灵根不能修仙的？之无灵证道第十七季', episode_count: 102,
  cover: 'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg' };

test('title search falls back to mirror search when App has no match', async () => {
  clearMirrorCoverCache();
  const seen = [];
  const searchSeries = async (keyword, options) => {
    seen.push(options?.appSearch);
    // App 只给了同集数的第 34 季：季号对不上，不算匹配，再走镜像兜底。
    if (options?.appSearch === true) return { success: true, results: [WULING_S34] };
    return { success: true, results: [WULING_S17] };
  };
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, { searchSeries }),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  assert.deepEqual(seen, [true, false], 'App first, mirror second');
  clearMirrorCoverCache();
});

test('title search returns empty when both mirror and App searches fail', async () => {
  clearMirrorCoverCache();
  let calls = 0;
  const searchSeries = async (keyword, options) => {
    calls++;
    if (options?.appSearch === false) return { success: false, error: '搜索超时' };
    throw new Error('App 搜索超时');
  };
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, { searchSeries }), '');
  assert.equal(calls, 2, 'both channels are tried before giving up');
  clearMirrorCoverCache();
});

test('App search results still need the same season and episode count', async () => {
  clearMirrorCoverCache();
  const searchSeries = async (keyword, options) => {
    if (options?.appSearch === true) {
      // App 只给了同集数的第 34 季：宁可空白，不拿错季的封面。
      return { success: true, results: [{ ...WULING_S17_APP, series_title: '谁说没灵根不能修仙的？之无灵证道第34季' }] };
    }
    return { success: true, results: [] };
  };
  assert.equal(await resolveCoverByTitleSearch(WULING_S17.series_title, 102, { searchSeries }), '');
  clearMirrorCoverCache();
});

test('firstNonEmptyCover returns the first non-empty result without waiting for the rest', async () => {
  const slow = new Promise((resolve) => setTimeout(() => resolve('https://example.com/slow.jpeg'), 200));
  const started = Date.now();
  assert.equal(await firstNonEmptyCover(['', slow, Promise.resolve('https://example.com/fast.jpeg')]), 'https://example.com/fast.jpeg');
  assert.ok(Date.now() - started < 150, 'must not wait for the slow leg once a cover is found');
  assert.equal(await firstNonEmptyCover(['', Promise.resolve(''), Promise.reject(new Error('boom'))]), '');
  assert.equal(await firstNonEmptyCover([]), '');
});

test('resolveCover runs title search and mirror detail in parallel and takes the first cover', async () => {
  clearMirrorCoverCache();
  const searchSeries = async () => ({ success: true, results: [WULING_S17_APP] });
  // 详情页故意拖 200ms：标题搜索先给封面，不能等它。
  const getPublicDetails = async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { success: true, cover: 'https://p6-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.image' };
  };
  const started = Date.now();
  assert.equal(
    await resolveCover(WULING_S17.series_id, { title: WULING_S17.series_title, episodeCount: 102, searchSeries, getPublicDetails }),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  assert.ok(Date.now() - started < 150, 'a slow mirror detail must not stall the title-search cover');
  clearMirrorCoverCache();
});

test('resolveCover falls back to the mirror detail cover when the title search has no match', async () => {
  clearMirrorCoverCache();
  const searchSeries = async () => ({ success: true, results: [WULING_S34] });
  const getPublicDetails = async () => ({ success: true, cover: 'https://p6-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.image' });
  assert.equal(
    await resolveCover(WULING_S17.series_id, { title: WULING_S17.series_title, episodeCount: 102, searchSeries, getPublicDetails }),
    'https://p6-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  clearMirrorCoverCache();
});

test('resolveCover caps a stalled mirror detail instead of waiting for it', async () => {
  clearMirrorCoverCache();
  const searchSeries = async () => ({ success: true, results: [] });
  // 详情页永远不返回：只等 mirrorTimeoutMs 就认输，不挂住卡片。
  const getPublicDetails = async () => new Promise(() => {});
  const started = Date.now();
  assert.equal(
    await resolveCover(WULING_S17.series_id, { title: WULING_S17.series_title, episodeCount: 102, searchSeries, getPublicDetails, mirrorTimeoutMs: 50 }),
    '');
  assert.ok(Date.now() - started < 500, 'a stalled mirror detail must time out instead of hanging');
  clearMirrorCoverCache();
});

test('空封面占位：同剧同色相、首字跳过开括号（v1.0.1）', () => {
  const title = '谁说没灵根不能修仙的？之无灵证道第二十三季';
  const hue = titlePlaceholderHue(title);
  assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360);
  assert.equal(titlePlaceholderHue(title), hue, '同一部剧永远同一色相');
  assert.notEqual(titlePlaceholderHue('另一部剧第一季'), hue, '不同剧大概率不同色（哈希区分）');
  assert.equal(titlePlaceholderInitial(title), '谁');
  assert.equal(titlePlaceholderInitial('《谁说没灵根》'), '谁', '跳过书名号');
  assert.equal(titlePlaceholderInitial('  第二季  '), '第');
  assert.equal(titlePlaceholderHue(''), null);
  assert.equal(titlePlaceholderHue(null), null);
  assert.equal(titlePlaceholderInitial(''), '');
  assert.equal(titlePlaceholderInitial('   '), '');
});
