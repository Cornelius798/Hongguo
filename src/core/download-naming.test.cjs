// download-naming.test.cjs — 命名模板 + 选集语法 + NAS 落盘（纯函数，离线）。
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const naming = require('./download-naming');

test('复合区间语法：1-50、1-10, 25, 30-45，去重升序', () => {
  assert.deepEqual(naming.parseEpisodeSelection('1-10, 25, 30-45', 100),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 25, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45]);
  assert.deepEqual(naming.parseEpisodeSelection('3, 1, 2', 10), [1, 2, 3]);
  assert.deepEqual(naming.parseEpisodeSelection('1-50', 100).length, 50);
  assert.deepEqual(naming.parseEpisodeSelection('', 100), []);
  assert.deepEqual(naming.parseEpisodeSelection(null, 100), []);
});

test('复合区间语法：前10 / 后30 预设', () => {
  assert.deepEqual(naming.parseEpisodeSelection('前10', 100), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(naming.parseEpisodeSelection('后30', 100).slice(0, 3), [71, 72, 73]);
  assert.equal(naming.parseEpisodeSelection('后30', 100).length, 30);
  assert.deepEqual(naming.parseEpisodeSelection('后30', 10), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('选集语法：越界与颠倒区间直接报错，不静默截断', () => {
  assert.throws(() => naming.parseEpisodeSelection('1-101', 100), /超出范围/);
  assert.throws(() => naming.parseEpisodeSelection('0', 100), /≥ 1/);
  assert.throws(() => naming.parseEpisodeSelection('10-1', 100), /颠倒/);
  assert.throws(() => naming.parseEpisodeSelection('abc', 100), /无法解析/);
  assert.throws(() => naming.parseEpisodeSelection('后30', 0), /需要知道全剧集数/);
});

test('文件名清洗：Windows 非法字符与结尾点/空格', () => {
  assert.equal(naming.sanitizeFileNameComponent('剧名：第一季/第二集?'), '剧名：第一季_第二集_');
  assert.equal(naming.sanitizeFileNameComponent('标题...   '), '标题');
  assert.equal(naming.sanitizeFileNameComponent(''), '未命名');
  assert.equal(naming.sanitizeFileNameComponent('..'), '未命名');
  assert.equal(naming.sanitizeFileNameComponent('A___B'), 'A_B');
});

test('集号按全剧集数补零：78 集是 2 位，1000 集是 4 位', () => {
  assert.equal(naming.formatEpisodeIndex(3, 78), '03');
  assert.equal(naming.formatEpisodeIndex(78, 78), '78');
  assert.equal(naming.formatEpisodeIndex(3, 1000), '0003');
  assert.equal(naming.formatEpisodeIndex(3, 0), '3');
});

test('默认命名模板：{series_title}/{vid_index} - {ep_title}.mp4', () => {
  const result = naming.buildDownloadPath({
    downloadDir: '/tmp/dl', seriesTitle: '重生之我在短剧当保安', vidIndex: 3,
    episodeTitle: '第三集', episodeCount: 78,
  });
  assert.equal(result, path.join('/tmp/dl', '重生之我在短剧当保安', '03 - 第三集.mp4'));
});

test('自定义模板：三个 token 都能替换，未知 token 原样保留', () => {
  const result = naming.renderNamingTemplate('{series_title}/EP{vid_index}_{ep_title}', {
    seriesTitle: '剧名', vidIndex: 5, episodeTitle: '第五集', episodeCount: 100,
  });
  assert.equal(result, '剧名/EP005_第五集.mp4');
  const unknown = naming.renderNamingTemplate('{series_title}/{unknown_token}', {
    seriesTitle: '剧名', vidIndex: 1, episodeTitle: '第一集',
  });
  assert.match(unknown, /unknown_token/);
});

test('NAS 落盘：视频/封面/NFO 同层、剧简介放剧文件夹根', () => {
  const layout = naming.buildNasLayout({
    downloadDir: '/tmp/dl', seriesTitle: '剧名', vidIndex: 3,
    episodeTitle: '第三集', episodeCount: 78,
  });
  assert.equal(layout.video, path.join('/tmp/dl', '剧名', '03 - 第三集.mp4'));
  assert.equal(layout.cover, path.join('/tmp/dl', '剧名', '03 - 第三集.jpg'));
  assert.equal(layout.nfo, path.join('/tmp/dl', '剧名', '03 - 第三集.nfo'));
  assert.equal(layout.seriesNfo, path.join('/tmp/dl', '剧名', '剧名.nfo'));
  assert.equal(layout.seriesDir, path.join('/tmp/dl', '剧名'));
});

test('NFO 文本：含标题/集号/剧名/来源，不含密钥', () => {
  const nfo = naming.renderEpisodeNfo({
    seriesTitle: '剧名', vidIndex: 3, episodeTitle: '第三集 <>&',
    downloadedAt: new Date('2026-12-05T00:00:00.000Z'),
  });
  assert.match(nfo, /<title>第三集 &lt;&gt;&amp;<\/title>/);
  assert.match(nfo, /<episode>3<\/episode>/);
  assert.match(nfo, /<showtitle>剧名<\/showtitle>/);
  assert.doesNotMatch(nfo, /spade|contentKey|signature/i);
});

test('默认下载目录是 <userData>/downloads（便携）', () => {
  assert.equal(naming.defaultDownloadDir('/data/app'), path.join('/data/app', 'downloads'));
  assert.throws(() => naming.defaultDownloadDir(''), /需要 userDataDir/);
});
