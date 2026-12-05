const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sid = 'reelshort:abc123:love-again';
const vid = `${sid}:1:chapter1`;
const book = { _id: 'abc123', book_title: 'Love Again', book_pic: 'https://cdn.example.com/cover.jpg', chapter_count: 2 };
const episodes = [{ serial_number: 1, chapter_id: 'chapter1' }, { serial_number: 2, chapter_id: 'chapter2', is_locked: true }];
const html = pageProps => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script></html>`;

function fixture(overrides = {}) {
  const calls = [], module = { exports: {} };
  const pages = {
    '/': { fallback: { '/api/ms/hall/webInfo': { bookShelfList: [{ bookshelf_name: 'New Releases', books: [book, book] }] } } },
    '/search': { books: [book] },
    '/movie/love-again-abc123': { data: { ...book, online_base: episodes } },
    '/episodes/episode-1-love-again-abc123-chapter1': { data: { serial_number: 1, chapter_id: 'chapter1', video_url: 'https://cdn.example.com/episode.m3u8?token=temporary' } },
    ...overrides,
  };
  const axios = { get: async (url, options) => {
    const parsed = new URL(url); calls.push({ url: parsed, options });
    assert.equal(parsed.origin, 'https://www.reelshort.com');
    assert.equal(options.maxRedirects, 0);
    assert.equal(typeof options.lookup, 'function');
    assert.ok(options.timeout > 0 && options.timeout <= 10000);
    const page = pages[parsed.pathname];
    if (page instanceof Error) throw page;
    assert.ok(page, `unexpected route ${parsed.pathname}`);
    return { data: typeof page === 'string' ? page : html(page) };
  } };
  const file = path.join(__dirname, 'reelshort.js');
  assert.ok(fs.existsSync(file), 'ReelShort direct adapter must exist');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, require: name => name === 'axios' ? axios : require(name), URL, Buffer, AbortController, setTimeout, clearTimeout,
  }, { filename: file });
  return { api: module.exports, calls };
}

test('ReelShort is opt-in and source preferences survive storage', () => {
  const sources = require('./media-sources');
  assert.equal(sources.getMediaSources({}).some(item => item.id === 'reelshort'), false);
  const settings = sources.setBuiltinSourceEnabled({ root: '/downloads' }, 'reelshort', true);
  assert.equal(settings.root, '/downloads');
  assert.equal(sources.getMediaSources(JSON.parse(JSON.stringify(settings))).some(item => item.id === 'reelshort'), true);
});

test('official catalog/search retain order, deduplicate and never invent pagination', async () => {
  const { api, calls } = fixture();
  const page = await api.browseList();
  assert.equal(page.success, true);
  assert.deepEqual(Array.from(page.results, item => item.series_id), [sid]);
  assert.equal(page.hasMore, false);
  assert.equal(page.nextPage, null);
  const result = await api.search('love & again');
  assert.equal(result.results[0].series_id, sid);
  assert.equal(calls.at(-1).options.params.keywords, 'love & again');
  assert.equal((await api.search('love', 2)).hasMore, false);
  const before = calls.length;
  assert.equal((await api.browseList({ page: 2 })).results.length, 0);
  assert.equal(calls.length, before);
  assert.equal(api.resolveSeriesId('https://www.reelshort.com/movie/love-again-abc123'), sid);
  assert.throws(() => api.resolveSeriesId('https://www.reelshort.com.evil.test/movie/love-again-abc123'));
});

test('homepage books without IDs resolve through exact official search within the same budget', async () => {
  const noId = { ...book }; delete noId._id;
  const { api, calls } = fixture({ '/': { fallback: { '/api/ms/hall/webInfo': { bookShelfList: [{ bookshelf_name: 'New', books: [noId, noId] }] } } } });
  const page = await api.browseList();
  assert.equal(page.success, true);
  assert.equal(page.results[0].series_id, sid);
  assert.equal(calls.length, 2, 'duplicate titles do not repeat the ID lookup');
  const wrong = fixture({
    '/': { fallback: { '/api/ms/hall/webInfo': { bookShelfList: [{ bookshelf_name: 'New', books: [noId] }] } } },
    '/search': { books: [{ ...book, book_title: 'Different Drama' }] },
  });
  assert.equal((await wrong.api.browseList()).success, false, 'never guess a same-query result belongs to this book');
});

test('episode list, public playback and locked/mismatched episodes use the same identity', async () => {
  const { api, calls } = fixture();
  const list = await api.fetchEpisodeList(sid);
  assert.equal(list.episodes[0].vid, vid);
  assert.equal(list.episodes[1].locked, true);
  const playback = await api.fetchPlayUrlSingle(vid, sid);
  assert.equal(playback.format, 'hls');
  assert.equal(playback.source, 'reelshort');
  assert.equal(playback.referer, 'https://www.reelshort.com/');
  const before = calls.length;
  assert.equal((await api.fetchPlayUrlSingle(vid, 'reelshort:other:wrong')).url, null);
  assert.equal(calls.length, before, 'mismatched IDs must fail before network');
  const locked = await api.fetchPlayUrlSingle(`${sid}:2:chapter2`, sid);
  assert.equal(locked.url, null);
  assert.equal(locked.locked, true);
});

test('missing, locked, private or mismatched playback data never becomes a playable URL', async () => {
  for (const data of [
    { serial_number: 1, chapter_id: 'chapter1', video_url: 'http://127.0.0.1/video.mp4' },
    { serial_number: 1, chapter_id: 'chapter1', video_url: 'https://u:p@cdn.example.com/video.mp4' },
    { serial_number: 2, chapter_id: 'chapter1', video_url: 'https://cdn.example.com/video.mp4' },
    { serial_number: 1, chapter_id: 'other', video_url: 'https://cdn.example.com/video.mp4' },
    { serial_number: 1, chapter_id: 'chapter1', video_url: '' },
    { serial_number: 1, chapter_id: 'chapter1', is_locked: true, video_url: 'https://cdn.example.com/video.mp4' },
  ]) {
    const { api } = fixture({ '/episodes/episode-1-love-again-abc123-chapter1': { data } });
    assert.equal((await api.fetchPlayUrlSingle(vid, sid)).url, null);
  }
  const { api } = fixture({ '/search': '<html>site changed</html>' });
  assert.equal((await api.search('love')).success, false);
});

test('region rejection is explicit, bounded and does not leak remote diagnostics', async () => {
  const failure = Object.assign(new Error('https://host.invalid/?secret=do-not-log'), { response: { status: 403 } });
  const { api, calls } = fixture({ '/search': failure });
  const result = await api.search('love');
  assert.equal(result.success, false);
  assert.match(result.error, /地区|网络/);
  assert.doesNotMatch(result.error, /secret|host.invalid/);
  assert.equal(calls.length, 1);
  const expired = await api.search('love', 1, { deadline: Date.now() - 1 });
  assert.equal(expired.success, false);
  assert.equal(calls.length, 1);
});

test('frontend registry is Hongguo-only; random pool serves Hongguo titles', async () => {
  // Phase 6 改写：前端来源模型已定为红果单源（mediaSourcesModel.mjs 文件头），
  // 随机池只认红果 id；海外源不在 UI 清单里，只给海外源时明确报错、不编数据。
  const model = await import('../components/mediaSourcesModel.mjs');
  const random = await import('../components/randomDramaModel.mjs');
  assert.deepEqual(model.createMediaSourcesStore(async () => ({})).getSnapshot().sources.map(item => item.id), ['hongguo']);
  const available = [{ id: 'reelshort', label: 'ReelShort（海外）' }];
  assert.equal(model.normalizeMediaSources(available).length, 0);
  assert.equal(model.mediaSourceLabel(sid), '未知来源');
  await assert.rejects(random.loadRandomPool(async () => ({ success: true, results: [{ series_id: sid, series_title: 'Love Again' }] }), { sources: available }), /请选择有效来源/);
  const pool = await random.loadRandomPool(async () => ({ success: true, results: [{ series_id: '123456', series_title: 'Love Again' }] }), { sources: [{ id: 'hongguo', label: '红果短剧' }] });
  assert.equal(pool.items[0].series_id, '123456');
});

test('desktop routes go through the service action registry; overseas routing is not wired', async () => {
  // Phase 6 改写：新架构的桌面路由是 service 动作（search.query /
  // catalog.* / download.*），不再是旧单体 main.js 里的 searchAtSource /
  // enqueueEpisodes / browse-list 处理器；海外源的桌面路由不在 1.0.0
  // 范围（UI 是红果单源），取流/分集仍以适配器模块形态存在（本文件前几项）。
  // 锁定集的拒绝语义在适配器层：fetchPlayUrlSingle 对锁定集回 locked:true。
  const service = require('./service');
  for (const action of ['search.query', 'catalog.home', 'catalog.detail', 'download.create']) {
    assert.equal(service.isKnownAction(action), true, action);
  }
  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  assert.match(main, /ipcMain\.handle\('core:call'/);
  assert.doesNotMatch(main, /searchAtSource/);
  assert.doesNotMatch(main, /enqueueEpisodes/);
  assert.doesNotMatch(main, /browse-list/);
  const { api } = fixture();
  assert.equal((await api.fetchPlayUrlSingle(vid, sid)).source, 'reelshort');
  assert.equal((await api.fetchPlayUrlSingle(`${sid}:2:chapter2`, sid)).locked, true);
});

test('desktop media transfer uses the public-network guard; online sessions serve from the plan cache', async () => {
  // Phase 6 改写：旧单体的 main.js requestMedia 已随单体主进程拆除；
  // 公网守卫仍在源模块共用（web-media-guard.js，供 hongguo/dramabox/
  // reelshort 等源模块调），在线供片走 adapter/stream-protocol 的会话表
  // （hongguo-stream://），会话只建在流式计划就绪之后（失败的准备不建
  // 会话，见 check-player-prefetch-ahead 的新 IPC 用例）。
  const guard = require('./web-media-guard');
  for (const url of ['http://127.0.0.1/episode.mp4', 'https://127.0.0.1/episode.mp4', 'https://u:p@cdn.example.com/episode.mp4']) {
    assert.equal(guard.isPublicMediaUrl(url), false, url);
  }
  assert.equal(guard.isPublicMediaUrl('https://cdn.example.com/episode.mp4'), true);
  assert.equal(guard.isPublicMediaUrl('http://cdn.example.com/episode.mp4'), true);
  const streamProtocol = require('../adapter/stream-protocol');
  const session = streamProtocol.createSession({ planKey: 'play:11:1080p',
    meta: { seriesId: '1', vid: '11', vidIndex: 1, quality: '1080p' }, requestId: 'test-request' });
  assert.equal(streamProtocol.getSession(session.streamId)?.planKey, 'play:11:1080p');
  assert.equal(streamProtocol.releaseSession(session.streamId), true);
  assert.equal(streamProtocol.getSession(session.streamId), null);
  assert.equal(streamProtocol.releaseSession(session.streamId), false);
});
