const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 剧集档案合并时，空封面绝不能冲掉已有好封面：后台分集刷新（启动 10 秒后、每 15 分钟，
// 以及手动检测）常带回无封面的新数据，展开合并会把镜像补回的封面清掉并写盘——
// 剧库导航回来就全白，而观看记录因本地 rows 状态还留着旧图，看起来“观看记录有、剧库没有”。
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
assert.match(main,
  /seriesRegistry\[idx\] = \{ \.\.\.previous, \.\.\.entry, cover: entry\.cover \|\| previous\.cover \|\| '', dismissed: false \}/,
  'upsertSeriesRegistry must keep the existing cover when the incoming cover is empty');
assert.doesNotMatch(main,
  /seriesRegistry\[idx\] = \{ \.\.\.seriesRegistry\[idx\], \.\.\.entry, dismissed: false \}/,
  'upsertSeriesRegistry must not blindly spread the new entry over the old cover');

console.log('PASS series registry merge keeps a good cover when a refresh returns no cover');
