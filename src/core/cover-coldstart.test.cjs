// SPDX-License-Identifier: GPL-3.0-only
// 100 张卡片冷启动验收（Phase 3，沙盒可验部分）。
// 验收口径（docs/product-decisions.md 封面硬要求）：100 张卡片冷启动零空白、
// 错图率 0。沙盒里没有真实 UI 冷启动可跑——这里用 resolver + 缓存 + 占位
// 全链路模拟：100 个 series_id 各走一次 getCover（mock 取源），统计：
//   - 空白数：cover 为空且无 placeholder 的卡片（应为 0）；
//   - 错图数：解析到的封面不是本剧自己的图（应为 0，靠严格匹配保证）。
// 10 张预期拿不到（i%10===9，全路失败）：应返回空 cover + 排版卡 placeholder。
// 真机仍需验：真实网络下各源的实际耗时/成功率、Electron 里 file:// 显示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const resolver = require('./cover-resolver');

function minimalJpeg(size = 2048) {
  const buf = Buffer.alloc(size, 0);
  buf[0] = 0xff; buf[1] = 0xd8; buf[2] = 0xff; buf[3] = 0xe0;
  buf[size - 2] = 0xff; buf[size - 1] = 0xd9;
  return buf;
}

const picUrl = (sid) => `https://p3-novel.byteimg.com/novel-pic/pic-${sid}~tplv-shrink:640:0.jpeg`;

let tmpDir;
test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-cover-coldstart-'));
  resolver.resetConfiguration();
  resolver.configure({ userDataDir: tmpDir, fetchImage: async () => minimalJpeg() });
});
test.afterEach(() => {
  resolver.resetConfiguration();
  if (tmpDir) { fs.rmSync(tmpDir, { recursive: true, force: true }); tmpDir = null; }
});

test('100 张卡片冷启动：零空白、错图率 0', async () => {
  const series = [];
  for (let i = 0; i < 100; i++) {
    series.push({
      seriesId: `3000000000000000${String(i).padStart(2, '0')}`,
      title: `冷启动剧${String(i).padStart(3, '0')}`,
      episodeCount: 40 + (i % 20),
      group: i % 10,
    });
  }
  const itemFor = (s) => ({
    series_id: s.seriesId, series_title: s.title, cover: picUrl(s.seriesId), episode_count: s.episodeCount,
  });
  // 按组定 mock 取源行为：0–5 App 搜索命中；6 只有错季（严格匹配拒绝，走镜像详情）；
  // 7 镜像搜索命中；8 总榜命中；9 全路失败。
  const fetchersFor = (s) => ({
    searchApp: async () => {
      if (s.group <= 5) return { results: [itemFor(s)] };
      if (s.group === 6) {
        return { results: [{
          series_id: '3999999999999999999', series_title: `${s.title}第九十九季`,
          cover: picUrl('3999999999999999999'), episode_count: s.episodeCount + 1,
        }] };
      }
      return { results: [] };
    },
    getPublicDetails: async () => {
      if (s.group === 6) return { success: true, cover: picUrl(s.seriesId) };
      return { success: false, error: 'x' };
    },
    searchHongguo: async () => {
      if (s.group === 7) return { results: [itemFor(s)], hasMore: false };
      return { results: [], hasMore: false };
    },
    browseRanking: async () => {
      if (s.group === 8) return { success: true, results: [itemFor(s)] };
      return { success: true, results: [] };
    },
  });
  // 顺序跑：covers.json 写盘是同名 tmp + 改名，并发写会互相覆盖。
  const results = [];
  for (const s of series) {
    const r = await resolver.getCover(s.seriesId, {
      title: s.title, episodeCount: s.episodeCount, ...fetchersFor(s),
    });
    results.push({ ...s, result: r });
  }
  const bySource = {};
  for (const { result } of results) bySource[result.source || '(empty)'] = (bySource[result.source || '(empty)'] || 0) + 1;
  // 空白 = 既无 cover 又无 placeholder；错图 = 缓存里的封面不是本剧自己的 pic id。
  let blanks = 0;
  let mismatches = 0;
  const diskEntries = JSON.parse(fs.readFileSync(path.join(tmpDir, 'covers.json'), 'utf8')).entries;
  for (const { seriesId, group, result } of results) {
    if (!result.cover && !(result.placeholder && result.placeholder.tier === 'typography')) blanks += 1;
    assert.ok(result.placeholder && result.placeholder.tier === 'typography', `${seriesId} 必须总有排版卡兜底`);
    const cached = diskEntries[`sid:${seriesId}`];
    assert.ok(cached, `${seriesId} 应有磁盘缓存条目`);
    if (group === 9) {
      assert.equal(result.cover, '', '第 9 组全路失败，应返回空 cover');
      assert.equal(cached.cover, '', '第 9 组磁盘缓存记失败');
    } else {
      assert.ok(result.cover, `${seriesId} 应解析到封面`);
      if (!cached.cover.includes(`pic-${seriesId}`)) mismatches += 1;
    }
  }
  console.log(`冷启动 100 卡：${JSON.stringify(bySource)}，空白 ${blanks}，错图 ${mismatches}`);
  assert.deepEqual(bySource, { 'app-search': 60, 'mirror-detail': 10, 'mirror-search': 10, ranking: 10, '(empty)': 10 });
  assert.equal(blanks, 0, '100 张卡片冷启动零空白');
  assert.equal(mismatches, 0, '错图率 0（严格匹配绝不放宽）');
});
