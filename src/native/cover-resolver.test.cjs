// SPDX-License-Identifier: GPL-3.0-only
// 封面解析器测试（duanju-zero v3.0 封面加固线）。
// 真值：S17 与 78 集的封面是 2026-12-05 沙盒 curl 实测的真实地址
// （镜像详情页 200、parsePublicDetails 抽出）；其余季的封面地址为合成
// （测的是匹配逻辑，不是封面字节）。所有网络调用均为注入的 mock，
// 不依赖沙盒 DNS/代理；现场验证项见文件末尾注释。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const resolver = require('./cover-resolver');

const BASE_TITLE = '谁说没灵根不能修仙的？之无灵证道';
const S17_COVER = 'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.image';
const S78_COVER = 'https://p6-novel.byteimg.com/novel-pic/6ee76cbe0409499f49ad29c79a092dc4~tplv-shrink:640:0.image';
const S15 = { series_id: '7670172622344178713', title: `${BASE_TITLE}第十五季`, count: 107 };
const S16 = { series_id: '7670540606669589566', title: `${BASE_TITLE}第十六季`, count: 105 };
const S17 = { series_id: '7673512389072931865', title: `${BASE_TITLE}第十七季`, count: 102 };
const S18 = { series_id: '7674274641149430808', title: `${BASE_TITLE}第十八季`, count: 90 };
const S19 = { series_id: '7675590448932473881', title: `${BASE_TITLE}第十九季`, count: 99 };
const S78 = { series_id: '7637569673411709976', title: BASE_TITLE, count: 78 };
const S49 = { series_id: '7000000000000000001', title: `${BASE_TITLE}第四十九季`, count: 111 };

const coverFor = (sid) => (sid === S17.series_id ? S17_COVER : sid === S78.series_id ? S78_COVER
  : `https://p3-novel.byteimg.com/novel-pic/cover-${sid}~tplv-shrink:640:0.image`);

function minimalJpeg(size = 2048) {
  const buf = Buffer.alloc(size, 0);
  buf[0] = 0xff; buf[1] = 0xd8; buf[2] = 0xff; buf[3] = 0xe0;
  buf[6] = 0x4a; buf[7] = 0x46; buf[8] = 0x49; buf[9] = 0x46; // JFIF
  buf[size - 2] = 0xff; buf[size - 1] = 0xd9;
  return buf;
}

function heicBytes() {
  const buf = Buffer.alloc(2048, 0);
  buf.write('ftypheic', 4, 'ascii');
  return buf;
}

let tmpDir;
function freshDir() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dz-cover-'));
  resolver.resetConfiguration();
  resolver.configure({ userDataDir: tmpDir, fetchImage: async () => minimalJpeg() });
  return tmpDir;
}

test.beforeEach(() => { freshDir(); });
test.afterEach(() => {
  resolver.resetConfiguration();
  if (tmpDir) { fs.rmSync(tmpDir, { recursive: true, force: true }); tmpDir = null; }
});

// ---- 纯函数：季号解析 ----

test('parseSeasonNumber 认中文与阿拉伯数字季号', () => {
  assert.equal(resolver.parseSeasonNumber(`${BASE_TITLE}第十七季`), 17);
  assert.equal(resolver.parseSeasonNumber(`${BASE_TITLE}第二十一季`), 21);
  assert.equal(resolver.parseSeasonNumber('某剧第十季'), 10);
  assert.equal(resolver.parseSeasonNumber('某剧第一季'), 1);
  assert.equal(resolver.parseSeasonNumber('某剧第49季'), 49);
  assert.equal(resolver.parseSeasonNumber('某剧44季'), 44);
  assert.equal(resolver.parseSeasonNumber(BASE_TITLE), null);
  assert.equal(resolver.parseSeasonNumber('四季平安'), null); // “四季”不是第 4 季
  // bug 4：季号写法归一化（只认写法、不放宽匹配）——第X部 / 第X章 / Season X
  assert.equal(resolver.parseSeasonNumber(`${BASE_TITLE}第二十三部`), 23);
  assert.equal(resolver.parseSeasonNumber(`${BASE_TITLE}第3章`), 3);
  assert.equal(resolver.parseSeasonNumber(`${BASE_TITLE} Season 5`), 5);
  assert.equal(resolver.parseSeasonNumber(`${BASE_TITLE} season 12`), 12);
  assert.equal(resolver.parseSeasonNumber('某剧第2部'), 2);
  assert.equal(resolver.parseSeasonNumber('四部曲'), null); // “四部”无“第”不是季号
  assert.equal(resolver.parseSeasonNumber('Season Finale'), null); // Season 后无数字不是季号
});

test('seasonlessTitle 去掉季号后同剧各季归一', () => {
  assert.equal(resolver.seasonlessTitle(S17.title), BASE_TITLE);
  assert.equal(resolver.seasonlessTitle(S78.title), BASE_TITLE);
  // bug 4：部 / 章 / Season 写法也去掉
  assert.equal(resolver.seasonlessTitle(`${BASE_TITLE}第二十三部`), BASE_TITLE);
  assert.equal(resolver.seasonlessTitle(`${BASE_TITLE}第3章`), BASE_TITLE);
  assert.equal(resolver.seasonlessTitle(`${BASE_TITLE} Season 5`), BASE_TITLE);
});

// ---- 纯函数：严格匹配（绝不放宽） ----

function appResultsFor(keyword) {
  // App 搜索按标题只返回第 49 季（111 集）——78 集硬边的真实形态。
  if (keyword === BASE_TITLE) {
    return [{ series_id: S49.series_id, series_title: S49.title, cover: coverFor(S49.series_id), episode_count: S49.count }];
  }
  if (keyword === S17.title) {
    return [
      { series_id: S17.series_id, series_title: S17.title, cover: S17_COVER, episode_count: S17.count },
      { series_id: S16.series_id, series_title: S16.title, cover: coverFor(S16.series_id), episode_count: S16.count },
      { series_id: S15.series_id, series_title: S15.title, cover: coverFor(S15.series_id), episode_count: S15.count },
    ];
  }
  return [];
}

test('matchSearchCover：剧名+季号+集数全相等才用', () => {
  const results = appResultsFor(S17.title);
  assert.equal(resolver.matchSearchCover(results, { title: S17.title, episodeCount: 102 }),
    resolver.toDisplayCover(S17_COVER));
  // 错季号：要 17 季，给 16 季的结果 → 拒绝
  assert.equal(resolver.matchSearchCover(results, { title: S16.title, episodeCount: 105 }),
    resolver.toDisplayCover(coverFor(S16.series_id)));
  assert.equal(resolver.matchSearchCover(results, { title: S17.title, episodeCount: 105 }), '');
  assert.equal(resolver.matchSearchCover(results, { title: `${BASE_TITLE}第十八季`, episodeCount: 102 }), '');
  assert.equal(resolver.matchSearchCover(results, { title: '另一部剧第十七季', episodeCount: 102 }), '');
});

test('matchSearchCover：同季同集数但两个不同封面算含糊，返回空', () => {
  const dup = [
    { series_id: '1', series_title: S17.title, cover: 'https://p3-novel.byteimg.com/novel-pic/aaa~tplv-shrink:640:0.jpeg', episode_count: 102 },
    { series_id: '2', series_title: S17.title, cover: 'https://p3-novel.byteimg.com/novel-pic/bbb~tplv-shrink:640:0.jpeg', episode_count: 102 },
  ];
  assert.equal(resolver.matchSearchCover(dup, { title: S17.title, episodeCount: 102 }), '');
  const same = dup.map((item) => ({ ...item, cover: dup[0].cover }));
  assert.equal(resolver.matchSearchCover(same, { title: S17.title, episodeCount: 102 }), dup[0].cover);
});

test('matchSearchCover 与渲染层 coverImageModel.mjs 结果一致（防两份实现漂移）', async () => {
  const model = await import('../components/coverImageModel.mjs');
  const vectors = [
    { results: appResultsFor(S17.title), args: { title: S17.title, episodeCount: 102 } },
    { results: appResultsFor(S17.title), args: { title: S17.title, episodeCount: 105 } },
    { results: appResultsFor(BASE_TITLE), args: { title: BASE_TITLE, episodeCount: 78 } },
    { results: appResultsFor(BASE_TITLE), args: { title: BASE_TITLE, episodeCount: 111 } },
    // bug 4：部 / 章 / Season 写法，两份实现必须认成同一季号
    { results: appResultsFor(S17.title), args: { title: `${BASE_TITLE}第十七部`, episodeCount: 102 } },
    { results: appResultsFor(S17.title), args: { title: `${BASE_TITLE} Season 17`, episodeCount: 102 } },
    { results: appResultsFor(S17.title), args: { title: `${BASE_TITLE}第17章`, episodeCount: 102 } },
  ];
  for (const { results, args } of vectors) {
    assert.equal(resolver.matchSearchCover(results, args), model.matchSearchCover(results, args));
    assert.equal(resolver.parseSeasonNumber(args.title), model.parseSeasonNumber(args.title));
  }
});

// ---- 纯函数：URL 候选链 ----

test('coverCandidates：原图 → 无签名模板 → 换边 → 原样', () => {
  const list = resolver.coverCandidates(S17_COVER, 'card');
  assert.ok(list.length >= 2);
  assert.ok(list[0].includes('~tplv-shrink:640:0.jpeg')); // .image 已改写为 .jpeg
  assert.ok(list.some((u) => u.includes('p6-novel.byteimg.com'))); // 换边候选在列
  assert.equal(resolver.unsignedByteimgTemplate(S17_COVER),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:640:0.jpeg');
  assert.equal(resolver.sizedCoverUrl(S17_COVER, 'large'),
    'https://p3-novel.byteimg.com/novel-pic/6e699f70a2f7a79abc2c43cc028a4510~tplv-shrink:1080:0.jpeg');
  assert.equal(resolver.isUsableCover('https://example.com/a.heic'), false);
  assert.equal(resolver.isUsableCover('https://example.com/a.jpeg'), true);
});

// ---- 图片字节判定 ----

test('detectImageKind 认 JPEG/PNG/WebP，HEIC 判为不可用', () => {
  assert.equal(resolver.detectImageKind(minimalJpeg()), 'jpg');
  assert.equal(resolver.detectImageKind(heicBytes()), 'heic');
  assert.equal(resolver.isValidCoverBytes(minimalJpeg()), true);
  assert.equal(resolver.isValidCoverBytes(heicBytes()), false);
  assert.equal(resolver.isValidCoverBytes(Buffer.alloc(100, 0)), false); // 太小
});

// ---- getCover：S17 走 App 搜索 ----

test('getCover：第十七季走 App 搜索拿到真封面', async () => {
  let appCalls = 0;
  const r = await resolver.getCover(S17.series_id, {
    title: S17.title,
    episodeCount: S17.count,
    searchApp: async (kw) => { appCalls += 1; return { results: appResultsFor(kw) }; },
    getPublicDetails: async () => { throw new Error('不应走到详情页'); },
    searchHongguo: async () => { throw new Error('不应走到镜像搜索'); },
  });
  assert.equal(r.source, 'app-search');
  assert.equal(r.fromCache, false);
  assert.ok(r.cover.includes('6e699f70a2f7a79abc2c43cc028a4510'));
  assert.equal(appCalls, 1);
});

// ---- getCover：78 集硬边 ----

test('getCover：78 集 App 搜索只回第 49 季时靠镜像详情页兜底（不贴错封面）', async () => {
  const r = await resolver.getCover(S78.series_id, {
    title: S78.title,
    episodeCount: S78.count,
    searchApp: async (kw) => ({ results: appResultsFor(kw) }),
    getPublicDetails: async (sid) => {
      assert.equal(sid, S78.series_id);
      return { success: true, cover: S78_COVER };
    },
    searchHongguo: async () => { throw new Error('不应走到镜像搜索'); },
  });
  assert.equal(r.source, 'mirror-detail');
  assert.ok(r.cover.includes('6ee76cbe0409499f49ad29c79a092dc4'));
  assert.ok(!r.cover.includes('7000000000000000001')); // 绝不是第 49 季的封面
});

test('getCover：78 集详情页也挂了时返回空，不贴错封面', async () => {
  const r = await resolver.getCover(S78.series_id, {
    title: S78.title,
    episodeCount: S78.count,
    searchApp: async (kw) => ({ results: appResultsFor(kw) }),
    getPublicDetails: async () => ({ success: false, error: '超时' }),
    searchHongguo: async () => ({ results: [] }),
  });
  assert.equal(r.cover, '');
  assert.equal(r.source, '');
});

// ---- getCover：磁盘缓存 ----

test('getCover：解析到的封面进磁盘缓存，第二次不调取源', async () => {
  let calls = 0;
  const fetchers = {
    searchApp: async (kw) => { calls += 1; return { results: appResultsFor(kw) }; },
    getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => ({ results: [] }),
  };
  const first = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(first.fromCache, false);
  assert.ok(fs.existsSync(path.join(tmpDir, 'covers.json')));
  const second = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(second.fromCache, true);
  // 第二次可能仍是远端地址，也可能已升级为本地 file://（后台下载恰好先完成）；
  // 两种都是对的：关键是没再调取源，且本地地址指向真实落盘文件。
  assert.ok(second.cover === first.cover || second.cover.startsWith('file://'));
  if (second.cover.startsWith('file://')) assert.ok(fs.existsSync(new URL(second.cover)));
  assert.equal(calls, 1);
});

test('getCover：全部取不到时失败缓存 20 秒，期内不重复解析', async () => {
  let calls = 0;
  const fetchers = {
    searchApp: async () => { calls += 1; return { results: [] }; },
    getPublicDetails: async () => { calls += 1; return { success: false, error: 'x' }; },
    searchHongguo: async () => { calls += 1; return { results: [] }; },
  };
  const first = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(first.cover, '');
  const second = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(second.cover, '');
  assert.equal(second.fromCache, true);
  // App 搜索完整剧名＋剧名主体各 1 次、镜像详情 1 次、镜像搜索完整剧名＋剧名主体各 1 次
  assert.equal(calls, 5);
});

test('evictCover：逐出死地址后下次重新解析', async () => {
  let calls = 0;
  const fetchers = {
    searchApp: async (kw) => { calls += 1; return { results: appResultsFor(kw) }; },
    getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => ({ results: [] }),
  };
  const first = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(calls, 1);
  resolver.evictCover(S17.series_id, first.cover, { title: S17.title, episodeCount: S17.count });
  const second = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(second.fromCache, false);
  assert.equal(calls, 2);
});

// ---- 字节缓存 ----

test('downloadCoverBytes：有效 JPEG 落盘，第二次命中不再下载', async () => {
  let downloads = 0;
  resolver.configure({ fetchImage: async () => { downloads += 1; return minimalJpeg(); } });
  const first = await resolver.downloadCoverBytes(S17_COVER, 'card');
  assert.ok(first.localFile);
  assert.ok(fs.existsSync(first.localFile));
  assert.equal(downloads, 1);
  const second = await resolver.downloadCoverBytes(S17_COVER, 'card');
  assert.equal(second.localFile, first.localFile);
  assert.equal(downloads, 1);
});

test('downloadCoverBytes：HEIC 字节拒绝落盘', async () => {
  resolver.configure({ fetchImage: async () => heicBytes() });
  const r = await resolver.downloadCoverBytes(S17_COVER, 'card');
  assert.equal(r.localFile, '');
});

test('getCover：字节已缓存时返回本地 file:// 地址', async () => {
  const fetchers = {
    searchApp: async (kw) => ({ results: appResultsFor(kw) }),
    getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => ({ results: [] }),
  };
  const first = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.ok(first.cover.startsWith('https://'));
  // 字节先落盘（模拟后台下载完成），再取一次应给本地地址。
  const dl = await resolver.downloadCoverBytes(first.cover, 'card');
  assert.ok(dl.localFile);
  const second = await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  assert.equal(second.fromCache, true);
  assert.ok(second.cover.startsWith('file://'));
  assert.equal(second.localFile, dl.localFile);
  // v1.0.1 写回用：字节已缓存时 cover 是 file://，remoteCover 仍是远端 https，
  // registry 只存 remoteCover（file:// 换数据目录就失效）。
  assert.ok(second.remoteCover.startsWith('https://'));
  assert.equal(second.remoteCover, first.cover);
});

test('getCoverCacheStats 与 clearCoverCache', async () => {
  const fetchers = {
    searchApp: async (kw) => ({ results: appResultsFor(kw) }),
    getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => ({ results: [] }),
  };
  await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  await resolver.downloadCoverBytes(S17_COVER, 'card');
  const stats = resolver.getCoverCacheStats();
  assert.equal(stats.urlEntries, 1);
  assert.equal(stats.byteFiles, 1);
  assert.ok(stats.byteBytes > 0);
  resolver.clearCoverCache();
  const after = resolver.getCoverCacheStats();
  assert.equal(after.urlEntries, 0);
  assert.equal(after.byteFiles, 0);
});

// ---- 诊断日志 ----

test('诊断日志：[CoverRequest] 行含必填字段，不记完整 URL', async () => {
  const fetchers = {
    searchApp: async (kw) => ({ results: appResultsFor(kw) }),
    getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => ({ results: [] }),
  };
  await resolver.getCover(S17.series_id, { title: S17.title, episodeCount: S17.count, ...fetchers });
  const logDir = path.join(tmpDir, 'logs');
  const files = fs.readdirSync(logDir).filter((n) => n.startsWith('cover-request-'));
  assert.equal(files.length, 1);
  const line = fs.readFileSync(path.join(logDir, files[0]), 'utf8').trim();
  assert.ok(line.includes('[CoverRequest]'));
  const entry = JSON.parse(line.slice(line.indexOf('{')));
  assert.ok(entry.request_id);
  assert.equal(entry.series_id, S17.series_id);
  assert.equal(entry.route, 'app-search');
  assert.equal(entry.outcome, 'RESOLVED');
  assert.ok(Number.isFinite(entry.elapsed_ms));
  assert.ok(Array.isArray(entry.attempts));
  assert.ok(!line.includes('6e699f70a2f7a79abc2c43cc028a4510')); // 不记封面 URL
});

// ---- 剧库封面空白回归（2026-12-05 验机：10 张卡片只 2 张有图） ----
// 真值：2026-12-05 沙盒 curl 实测镜像搜索/详情页——
//   第 15 季（107 集，7670172622344178713）在镜像搜索第 4 页，封面 id d5f29097…；
//   第 25 季（103 集，7678591589773478936）在第 5 页，封面 id 26a8f6c5…；
//   第 26 季（88 集，7678692101244062745）在第 3 页，封面 id 40b638ec…；
//   第 22 季（100 集，7676309431444851737）在第 3 页，封面 id a5578cf0…；
//   第 23 季（119 集，7676408387281636414）在第 2 页，封面 id 70755e5c…；
//   第 24 季（118 集，7677592804603726873）在第 4 页，封面 id 95cf5ec6…；
//   第 13 季（118 集，7670014919999245336）也在第 4 页，封面 id 73a2bc03…
//   （与第 24 季同集数不同季，是严格匹配的判别项）。
// 根因：① 镜像搜索只查第 1 页，这些季根本不在结果里；② 存量死封面的
// novel-pic id 从没传进 getCover，无签名模板复活无从谈起；③ 前两路烧完
// 20 秒死线后镜像搜索一进来就超时。下面三组测试逐条锁死这三点。
const S25 = { series_id: '7678591589773478936', title: `${BASE_TITLE}第25季`, count: 103,
  pic: '26a8f6c529a69a7271186681499b6b26' };
const S26 = { series_id: '7678692101244062745', title: `${BASE_TITLE}第26季`, count: 88,
  pic: '40b638ec7cadd0fd7297a7cc613d8004' };
const S22 = { series_id: '7676309431444851737', title: `${BASE_TITLE}第22季`, count: 100,
  pic: 'a5578cf012c48e90e8097dbd65a12f1b' };
const S23 = { series_id: '7676408387281636414', title: `${BASE_TITLE}第23季`, count: 119,
  pic: '70755e5ccf56fdac46a32d2780faaf2c' };
const S24 = { series_id: '7677592804603726873', title: `${BASE_TITLE}第24季`, count: 118,
  pic: '95cf5ec67bccd5f971159f58dc977635' };
const S13 = { series_id: '7670014919999245336', title: `${BASE_TITLE}第十三季`, count: 118,
  pic: '73a2bc0385215967190dddda87913c78' };
const S15_PIC = 'd5f2909734fd70493f2a9910a792a8dc';
const storedCoverFor = (pic, host = 'p6') =>
  `https://${host}-novel.byteimg.com/novel-pic/${pic}~tplv-shrink:640:0.image`;
const allFailFetchers = {
  searchApp: async () => ({ results: [] }),
  getPublicDetails: async () => ({ success: false, error: 'x' }),
  searchHongguo: async () => ({ results: [] }),
};
function urlCacheEntry() {
  return JSON.parse(fs.readFileSync(path.join(tmpDir, 'covers.json'), 'utf8')).entries;
}

test('reviveStoredCover：存量死地址派生无签名模板，字节验真后复活同一张图', async () => {
  const r = await resolver.reviveStoredCover(storedCoverFor(S15_PIC), 'card', new Set());
  assert.ok(r);
  assert.equal(r.source, 'stored-cover');
  assert.ok(r.cover.includes(S15_PIC), '必须是同一张图的 id，不是别的季');
  assert.ok(r.cover.endsWith('~tplv-shrink:640:0.jpeg'));
  assert.equal(await resolver.reviveStoredCover('https://example.com/nope.jpeg', 'card', new Set()), null);
  assert.equal(await resolver.reviveStoredCover('', 'card', new Set()), null);
  // 排除集里的模板不复活（渲染层 onError 记下的死地址不再原样返回）。
  const excluded = new Set([`https://p3-novel.byteimg.com/novel-pic/${S15_PIC}~tplv-shrink:640:0.jpeg`]);
  const alt = await resolver.reviveStoredCover(storedCoverFor(S15_PIC), 'card', excluded);
  assert.ok(alt && alt.cover.includes('p6-novel.byteimg.com'), 'p3 被排除时换边再试');
});

test('getCover：三路取源全挂时靠存量封面复活第 15 季（用户网络形态）', async () => {
  const r = await resolver.getCover(S15.series_id, {
    title: S15.title, episodeCount: S15.count, storedCover: storedCoverFor(S15_PIC), ...allFailFetchers,
  });
  assert.equal(r.source, 'stored-cover');
  assert.ok(r.localFile && fs.existsSync(r.localFile), '字节验真落盘后给本地地址');
  assert.ok(urlCacheEntry()[`sid:${S15.series_id}`].cover.includes(S15_PIC));
  // 绝不是别的季的图：缓存里的地址只能是第 15 季自己的 pic id。
  assert.ok(!urlCacheEntry()[`sid:${S15.series_id}`].cover.includes('6e699f70a2f7a79abc2c43cc028a4510'));
});

test('getCover：存量复活不抢新鲜结果（App 搜索命中时仍走 app-search）', async () => {
  const r = await resolver.getCover(S17.series_id, {
    title: S17.title, episodeCount: S17.count, storedCover: storedCoverFor(S15_PIC),
    searchApp: async (kw) => ({ results: appResultsFor(kw) }),
    getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => ({ results: [] }),
  });
  assert.equal(r.source, 'app-search');
  assert.ok(r.cover.includes('6e699f70a2f7a79abc2c43cc028a4510'));
});

test('getCover：镜像搜索翻页找到第 4 页的第 15 季，同集数错季仍拒绝', async () => {
  let pages = 0;
  const pagingSearch = async (kw, { page }) => {
    pages += 1;
    if (page < 4) return { results: [{ series_id: S78.series_id, series_title: S78.title, cover: S78_COVER, episode_count: 78 }], hasMore: true };
    return { results: [
      { series_id: S15.series_id, series_title: S15.title, cover: `https://p6-novel.byteimg.com/novel-pic/${S15_PIC}~tplv-shrink:640:0.image`, episode_count: 107 },
    ], hasMore: false };
  };
  const r = await resolver.getCover(S15.series_id, {
    title: S15.title, episodeCount: S15.count, ...allFailFetchers, searchHongguo: pagingSearch,
  });
  assert.equal(r.source, 'mirror-search');
  assert.ok(r.cover.includes(S15_PIC));
  assert.equal(pages, 4, '第 1 页没有就该继续翻，而不是直接认输');
  // 判别项：第 24 季 118 集，混在同一页里的第 13 季也是 118 集——只能拿第 24 季的图。
  const mixed = async () => ({ results: [
    { series_id: S13.series_id, series_title: S13.title, cover: `https://p6-novel.byteimg.com/novel-pic/${S13.pic}~tplv-shrink:640:0.image`, episode_count: 118 },
    { series_id: S24.series_id, series_title: S24.title, cover: `https://p6-novel.byteimg.com/novel-pic/${S24.pic}~tplv-shrink:640:0.image`, episode_count: 118 },
  ], hasMore: false });
  const r24 = await resolver.getCover(S24.series_id, {
    title: S24.title, episodeCount: S24.count, ...allFailFetchers, searchHongguo: mixed,
  });
  assert.equal(r24.source, 'mirror-search');
  assert.ok(r24.cover.includes(S24.pic));
  assert.ok(!r24.cover.includes(S13.pic), '同集数错季的封面绝不能贴上来');
});

test('getCover：镜像搜索无更多页时完整剧名只查一页，兜底剧名主体再查一页', async () => {
  let pages = 0;
  const onePage = async () => { pages += 1; return { results: [], hasMore: false }; };
  const r = await resolver.getCover(S26.series_id, {
    title: S26.title, episodeCount: S26.count, ...allFailFetchers, searchHongguo: onePage,
  });
  assert.equal(r.cover, '');
  assert.equal(pages, 2);
  // 同批实测季的存量复活路径逐季过一遍：只依赖 byteimg，不经过搜索。
  for (const s of [S22, S23, S25, S26]) {
    const revived = await resolver.reviveStoredCover(storedCoverFor(s.pic), 'card', new Set());
    assert.ok(revived && revived.cover.includes(s.pic), `${s.title} 复活后应是自己的图`);
  }
});

test('getCover：App 搜索完整剧名搜不到时去掉季号用剧名主体再搜（bug 1 回退）', async () => {
  let appCalls = 0;
  const keywords = [];
  const searchApp = async (kw) => {
    appCalls += 1;
    keywords.push(kw);
    // 完整剧名（含“第23季”）一条都搜不到；剧名主体能搜到第 23 季。
    if (kw === S23.title) return { results: [], hasMore: false };
    if (kw === BASE_TITLE) {
      return { results: [
        { series_id: S23.series_id, series_title: S23.title, cover: `https://p3-novel.byteimg.com/novel-pic/${S23.pic}~tplv-shrink:640:0.image`, episode_count: S23.count },
      ], hasMore: false };
    }
    return { results: [], hasMore: false };
  };
  const r = await resolver.getCover(S23.series_id, {
    title: S23.title, episodeCount: S23.count,
    searchApp, getPublicDetails: async () => ({ success: false, error: 'x' }),
    searchHongguo: async () => { throw new Error('不应走到镜像搜索'); },
  });
  assert.equal(r.source, 'app-search');
  assert.ok(r.cover.includes(S23.pic));
  assert.equal(appCalls, 2, '完整剧名 1 次 + 剧名主体 1 次');
  assert.deepEqual(keywords, [S23.title, BASE_TITLE]);
});

test('getCover：镜像搜索完整剧名翻完无果后用剧名主体再翻（bug 1 回退）', async () => {
  let mirrorCalls = 0;
  const searchHongguo = async (kw, { page }) => {
    mirrorCalls += 1;
    if (kw === S24.title) return { results: [], hasMore: false };
    if (kw === BASE_TITLE) {
      return { results: [
        { series_id: S24.series_id, series_title: S24.title, cover: `https://p3-novel.byteimg.com/novel-pic/${S24.pic}~tplv-shrink:640:0.image`, episode_count: S24.count },
      ], hasMore: false };
    }
    return { results: [], hasMore: false };
  };
  const r = await resolver.getCover(S24.series_id, {
    title: S24.title, episodeCount: S24.count, ...allFailFetchers, searchHongguo,
  });
  assert.equal(r.source, 'mirror-search');
  assert.ok(r.cover.includes(S24.pic));
  assert.equal(mirrorCalls, 2, '完整剧名 1 页 + 剧名主体 1 页');
});

// ---- 现场验证说明（沙盒外需真机确认，见回报） ----
// 沙盒内已实测（curl）：78 集与 S17 镜像详情页均 200、2–3 秒；
// parsePublicDetails 对两页实测 HTML 均抽出正确封面；
// .image 与 .jpeg 改写返回同一份 JPEG（103939 字节，JFIF 魔数）。
// 沙盒内无法验证：他家网络上镜像详情页的实际耗时（用户网络慢于沙盒出口）、
// App 搜索在他家网络上的实际表现、Electron 里 file:// 封面是否正常显示
// （需 Phase 2 集成后在他电脑上看）。
