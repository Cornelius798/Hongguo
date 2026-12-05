// download-naming.js — 下载命名模板 + 选集语法 + NAS 落盘规范（纯函数）。
//
// 来源（方案级别见 docs/solution-priority.md Phase 4）：
//   - 复合区间选集语法 `1-50`、`1-10, 25, 30-45` 与命名模板
//     `{series_title}/{vid_index}/{ep_title}`：zhenyong97 / 327044572
//     hongguo-downloader（GPL-3.0，借鉴思路；两版祖先关系未证实，
//     引用时不做断言，见调研报告 §B8）；
//   - NAS 落盘规范（视频/封面/简介/NFO 同层保存）：yuchen0x1/HongGuo-PC
//     （GPL-3.0，借鉴思路）；
//   - 默认下载目录规则见本文件末尾的 defaultDownloadDir 与
//     docs/danmaku-download-phase4.md：便携优先，默认落在
//     <userData>/downloads（跟随程序走，不往 C 盘散乱写文件），
//     设置 phase 可覆盖。
//
// 命名模板：默认 `{series_title}/{vid_index} - {ep_title}.mp4`，
// 即 <下载目录>/<剧名>/<集号> - <集标题>.mp4；模板里的每个 `{token}`
// 都会被清洗成合法文件名段。调用方也可用 renderNamingTemplate 自带模板。
'use strict';

const path = require('node:path');

// Windows + POSIX 文件名非法字符与控制字符；结尾的点/空格在 Windows 下
// 会被静默截断，同样处理掉。保留中文与常见标点。
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

function sanitizeFileNameComponent(value, { fallback = '未命名' } = {}) {
  let text = String(value ?? '').replace(ILLEGAL_FILENAME_CHARS, '_').trim();
  text = text.replace(/[. ]+$/g, '');
  // 连续下划线合并，避免 "A___B" 这种难看的产物。
  text = text.replace(/_{2,}/g, '_');
  if (!text) return fallback;
  if (text === '.' || text === '..') return fallback;
  return text;
}

// 复合区间选集语法（zhenyong97/327 的选集自由度）：
//   "1-50"、"1-10, 25, 30-45"、"3, 1, 2"（去重后升序）、
//   "前10" / "后30" 预设（zhenyong97 的前 10/前 30/后 30 预设）。
// episodeCount 已知时：越界（> episodeCount 或 < 1）直接报错，
// 不静默截断——调用方应把“选了不存在的集”报给用户，而不是悄悄少下几集。
// episodeCount 未知（0）时只做格式校验，不做越界检查。
// 返回 1-based 的升序去重集号数组；空输入返回 []。
function parseEpisodeSelection(input, episodeCount = 0) {
  if (input === undefined || input === null) return [];
  const total = Number(episodeCount) || 0;
  const text = String(input).trim();
  if (!text) return [];
  const out = new Set();
  const add = (index) => {
    if (!Number.isSafeInteger(index) || index < 1) throw new Error(`选集语法无效：集号须 ≥ 1（${text}）`);
    if (total > 0 && index > total) throw new Error(`选集超出范围：全剧共 ${total} 集，选到了第 ${index} 集`);
    out.add(index);
  };
  for (const rawPart of text.split(/[，,、;；\s]+/).filter(Boolean)) {
    const part = rawPart.trim();
    let match = /^(\d+)-(\d+)$/.exec(part);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start > end) throw new Error(`选集语法无效：区间起止颠倒（${part}）`);
      for (let index = start; index <= end; index++) add(index);
      continue;
    }
    match = /^前(\d+)$/.exec(part);
    if (match) {
      const count = Number(match[1]);
      for (let index = 1; index <= count; index++) add(index);
      continue;
    }
    match = /^后(\d+)$/.exec(part);
    if (match) {
      const count = Number(match[1]);
      if (total <= 0) throw new Error('“后 N 集”需要知道全剧集数');
      for (let index = Math.max(1, total - count + 1); index <= total; index++) add(index);
      continue;
    }
    match = /^(\d+)$/.exec(part);
    if (match) { add(Number(match[1])); continue; }
    throw new Error(`选集语法无效：无法解析“${part}”（支持 1-50、1-10, 25, 30-45、前10、后30）`);
  }
  return [...out].sort((a, b) => a - b);
}

// 集号位宽：按全剧集数定（<100 → 2 位，<1000 → 3 位…），
// 文件名按位宽补零，资源管理器里按集号排才不会乱序。
function episodeIndexWidth(episodeCount) {
  const total = Number(episodeCount) || 0;
  if (total < 10) return 1;
  return String(total).length;
}

function formatEpisodeIndex(vidIndex, episodeCount = 0) {
  const width = episodeIndexWidth(episodeCount);
  return String(Number(vidIndex)).padStart(width, '0');
}

// 命名模板渲染：{series_title} / {vid_index} / {ep_title} 三个 token，
// 其余字符原样保留；每个路径段单独清洗（斜杠是分隔符，不清洗）。
// 默认模板：{series_title}/{vid_index} - {ep_title}.mp4
// （vid_index 按 episodeCount 位宽补零）。
const DEFAULT_NAMING_TEMPLATE = '{series_title}/{vid_index} - {ep_title}.mp4';

function renderNamingTemplate(template, { seriesTitle, vidIndex, episodeTitle, episodeCount = 0, extension = 'mp4' } = {}) {
  const tpl = typeof template === 'string' && template.trim() ? template : DEFAULT_NAMING_TEMPLATE;
  const vars = {
    series_title: sanitizeFileNameComponent(seriesTitle),
    vid_index: formatEpisodeIndex(vidIndex, episodeCount),
    ep_title: sanitizeFileNameComponent(episodeTitle, { fallback: `第${Number(vidIndex) || 0}集` }),
  };
  let rendered = tpl;
  for (const [token, value] of Object.entries(vars)) {
    rendered = rendered.split(`{${token}}`).join(value);
  }
  // 未知 token 原样保留（调用方拼错模板时别静默吃掉）；再按段清洗一遍
  // （模板里手写字符也可能含非法字符）。
  const segments = rendered.split('/').map(segment => sanitizeFileNameComponent(segment));
  if (segments.some(segment => !segment)) throw new Error('命名模板渲染后出现空路径段');
  let joined = segments.join('/');
  if (extension && !/\.[A-Za-z0-9]{2,5}$/.test(joined)) joined += `.${String(extension).replace(/^\./, '')}`;
  return joined;
}

// 单集最终落盘路径：downloadDir + 模板渲染结果。
function buildDownloadPath({ downloadDir, seriesTitle, vidIndex, episodeTitle, episodeCount = 0, template, extension = 'mp4' } = {}) {
  if (typeof downloadDir !== 'string' || !downloadDir) throw new Error('buildDownloadPath 需要 downloadDir');
  return path.join(downloadDir, renderNamingTemplate(template, { seriesTitle, vidIndex, episodeTitle, episodeCount, extension }));
}

// NAS 落盘规范（yuchen0x1 思路：视频/封面/简介/NFO 同层保存）：
//   <downloadDir>/<剧名>/
//     <集号> - <集标题>.mp4        视频本体
//     <集号> - <集标题>.jpg        本集封面（与视频同名、换扩展名）
//     <集号> - <集标题>.nfo        本集简介（标题/集号/来源/下载时间）
//     <剧名>.nfo                   整剧简介（只写一份，放剧文件夹根）
// 返回 { video, cover, nfo, seriesNfo, seriesDir }；只算路径，不写盘。
function buildNasLayout({ downloadDir, seriesTitle, vidIndex, episodeTitle, episodeCount = 0, template } = {}) {
  const video = buildDownloadPath({ downloadDir, seriesTitle, vidIndex, episodeTitle, episodeCount, template, extension: 'mp4' });
  const base = video.slice(0, -'.mp4'.length);
  const seriesDir = path.dirname(video);
  const seriesName = sanitizeFileNameComponent(seriesTitle);
  return {
    video,
    cover: `${base}.jpg`,
    nfo: `${base}.nfo`,
    seriesNfo: path.join(seriesDir, `${seriesName}.nfo`),
    seriesDir,
  };
}

// NFO 文本（Kodi/Jellyfin/Emby 通吃的最小字段集）：只含标题/集号/
// 剧名/来源与下载时间，不含任何密钥与签名信息。
function renderEpisodeNfo({ seriesTitle, vidIndex, episodeTitle, source = 'hongguo', downloadedAt = new Date() } = {}) {
  const at = downloadedAt instanceof Date ? downloadedAt.toISOString() : String(downloadedAt || '');
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<episodedetails>',
    `  <title>${escapeXml(episodeTitle || '')}</title>`,
    `  <season>1</season>`,
    `  <episode>${Number(vidIndex) || 0}</episode>`,
    `  <showtitle>${escapeXml(seriesTitle || '')}</showtitle>`,
    `  <source>${escapeXml(source)}</source>`,
    `  <dateadded>${escapeXml(at)}</dateadded>`,
    '</episodedetails>',
    '',
  ].join('\n');
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 默认下载目录：<userData>/downloads（便携：跟随程序走，不往 C 盘散乱写；
// 设置 phase 可覆盖为任意目录，见 docs/danmaku-download-phase4.md）。
function defaultDownloadDir(userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir) throw new Error('defaultDownloadDir 需要 userDataDir');
  return path.join(userDataDir, 'downloads');
}

module.exports = {
  sanitizeFileNameComponent,
  parseEpisodeSelection,
  episodeIndexWidth,
  formatEpisodeIndex,
  renderNamingTemplate,
  buildDownloadPath,
  buildNasLayout,
  renderEpisodeNfo,
  defaultDownloadDir,
  DEFAULT_NAMING_TEMPLATE,
};
