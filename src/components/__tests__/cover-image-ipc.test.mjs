import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestCoverViaIpc, evictCoverViaIpc, hasCoverIpc, coverRequestKey,
  clearCoverIpcCache } from '../coverImageIpc.mjs';

const SID = '7637569673411709976';

function mockGetCover(result) {
  let calls = 0;
  const seen = [];
  const fn = async (seriesId, options) => {
    calls++;
    seen.push([seriesId, options]);
    return typeof result === 'function' ? result(seriesId, options) : result;
  };
  return { fn, get calls() { return calls; }, seen };
}

test('getCover is called with title, episodeCount, size and excludeUrls', async () => {
  clearCoverIpcCache();
  const { fn, seen } = mockGetCover({ cover: 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg', localFile: '', source: 'mirror-detail', fromCache: false });
  const url = await requestCoverViaIpc(SID, {
    title: '重生后我把渣男踹了第十七季', episodeCount: 78, size: 'large', getCover: fn,
  });
  assert.equal(url, 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.deepEqual(seen, [[SID, { title: '重生后我把渣男踹了第十七季', episodeCount: 78, size: 'large', excludeUrls: [], storedCover: '' }]]);
  clearCoverIpcCache();
});

test('storedCover is forwarded so the main process can revive a dead stored cover', async () => {
  clearCoverIpcCache();
  const { fn, seen } = mockGetCover({ cover: 'https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.jpeg', localFile: '', source: 'stored-cover', fromCache: false });
  const dead = 'https://p6-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.image';
  const url = await requestCoverViaIpc(SID, {
    title: '某剧第十五季', episodeCount: 107, storedCover: dead, getCover: fn,
  });
  assert.equal(url, 'https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.jpeg');
  assert.equal(seen[0][1].storedCover, dead);
  clearCoverIpcCache();
});

test('concurrent requests for the same series are deduplicated to one IPC call', async () => {
  clearCoverIpcCache();
  const mock = mockGetCover({ cover: 'https://example.com/c.jpeg', localFile: '', source: 'cache', fromCache: true });
  const { fn } = mock;
  const [a, b, c] = await Promise.all([
    requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn }),
    requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn }),
    requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn }),
  ]);
  assert.equal(a, 'https://example.com/c.jpeg');
  assert.equal(b, 'https://example.com/c.jpeg');
  assert.equal(c, 'https://example.com/c.jpeg');
  assert.equal(mock.calls, 1, 'scrolling must not repeat-request the same series');
  clearCoverIpcCache();
});

test('a changed exclude set is a new request, not merged into the in-flight one', async () => {
  clearCoverIpcCache();
  const mock = mockGetCover((_, options) => (options.excludeUrls.includes('https://example.com/dead.jpeg')
    ? { cover: 'https://example.com/live.jpeg', localFile: '', source: 'mirror-detail', fromCache: false }
    : { cover: 'https://example.com/dead.jpeg', localFile: '', source: 'mirror-detail', fromCache: false }));
  const { fn } = mock;
  const first = await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn });
  assert.equal(first, 'https://example.com/dead.jpeg');
  const second = await requestCoverViaIpc(SID, {
    title: '某剧', episodeCount: 78, excludeUrls: ['https://example.com/dead.jpeg'], getCover: fn,
  });
  assert.equal(second, 'https://example.com/live.jpeg');
  assert.equal(mock.calls, 2);
  clearCoverIpcCache();
});

test('empty cover resolves to empty string (UI shows the placeholder)', async () => {
  clearCoverIpcCache();
  const { fn } = mockGetCover({ cover: '', localFile: '', source: '', fromCache: false });
  assert.equal(await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn }), '');
  clearCoverIpcCache();
});

test('IPC failure never throws, resolves to empty string', async () => {
  clearCoverIpcCache();
  const failing = async () => { throw new Error('ipc gone'); };
  assert.equal(await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: failing }), '');
  assert.equal(await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78 }), '', 'no IPC available resolves empty');
  clearCoverIpcCache();
});

test('local file:// covers from the disk byte cache are accepted as-is', async () => {
  clearCoverIpcCache();
  const { fn } = mockGetCover({ cover: 'file:///tmp/covers/abc123', localFile: '/tmp/covers/abc123', source: 'cache', fromCache: true });
  assert.equal(await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn }), 'file:///tmp/covers/abc123');
  clearCoverIpcCache();
});

test('byteimg .image covers are rewritten to .jpeg, HEIC covers are rejected', async () => {
  clearCoverIpcCache();
  const { fn } = mockGetCover({ cover: 'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.image', localFile: '', source: 'mirror-detail', fromCache: false });
  assert.equal(await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: fn }),
    'https://p3-novel.byteimg.com/img/novel-pic/abc~tplv-shrink:640:0.jpeg');
  const heic = mockGetCover({ cover: 'https://example.com/c.heic', localFile: '', source: 'app-search', fromCache: false });
  assert.equal(await requestCoverViaIpc(SID, { title: '某剧', episodeCount: 78, getCover: heic.fn }), '');
  clearCoverIpcCache();
});

test('evictCover is called once with seriesId, url and matching options', async () => {
  let calls = 0;
  const seen = [];
  const evict = async (seriesId, url, options) => { calls++; seen.push([seriesId, url, options]); return true; };
  assert.equal(await evictCoverViaIpc(SID, 'https://example.com/dead.jpeg', { title: '某剧', episodeCount: 78, evictCover: evict }), true);
  assert.equal(calls, 1);
  assert.deepEqual(seen, [[SID, 'https://example.com/dead.jpeg', { title: '某剧', episodeCount: 78 }]]);
});

test('evictCover never throws and is a no-op without a URL or IPC', async () => {
  assert.equal(await evictCoverViaIpc(SID, '', { evictCover: async () => { throw new Error('no'); } }), false);
  assert.equal(await evictCoverViaIpc(SID, 'https://example.com/dead.jpeg', {}), false, 'no IPC available');
  assert.equal(await evictCoverViaIpc(SID, 'https://example.com/dead.jpeg', { evictCover: async () => { throw new Error('ipc gone'); } }), false);
});

test('hasCoverIpc reflects whether a getCover function is available', () => {
  assert.equal(hasCoverIpc(async () => ({})), true);
  assert.equal(hasCoverIpc(), false, 'no electronAPI in node test env');
});

test('request keys differ by series, title, count, size and excludes', () => {
  const base = { title: '某剧', episodeCount: 78, size: 'card', excludeUrls: [] };
  const key = coverRequestKey(SID, base);
  assert.notEqual(key, coverRequestKey('7698294694886788121', base));
  assert.notEqual(key, coverRequestKey(SID, { ...base, title: '另一部' }));
  assert.notEqual(key, coverRequestKey(SID, { ...base, episodeCount: 77 }));
  assert.notEqual(key, coverRequestKey(SID, { ...base, size: 'large' }));
  assert.notEqual(key, coverRequestKey(SID, { ...base, excludeUrls: ['https://example.com/dead.jpeg'] }));
  assert.notEqual(key, coverRequestKey(SID, { ...base, storedCover: 'https://p6-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.image' }));
  assert.equal(key, coverRequestKey(SID, base), 'same inputs share one key');
});
