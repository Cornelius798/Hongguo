// SPDX-License-Identifier: GPL-3.0-only
/**
 * 封面分级占位（Phase 3，纯函数，无网络、无磁盘）。
 *
 * 分级（调研报告 §6.3 第 5 条；产品决定：绝不能再空白）：
 *   1. 骨架屏（skeleton）：加载中，UI 层按卡片尺寸直接渲染，不需要引擎数据；
 *   2. 主色块 + 剧名排版卡（typography）：加载失败或严格匹配失败时用——
 *      有色、有字，绝不是空白卡片；错图比空白更糟，所以匹配失败时宁可
 *      显示这张排版卡也不显示错图。
 *
 * 本模块只算第 2 级的数据：同一标题永远算出同一张卡（确定性哈希取色），
 * 渲染层照着画就行。getCover 的每个返回都带一份 placeholder（有图时
 * 也带，供图片淡入前垫底），调用方永远有东西可画。
 */
'use strict';

// 10 组深色底渐变（产品级、克制；点缀色统一用琥珀 #f2a93b，与 UI 基线一致）。
// 刻意不用高饱和彩虹：剧库里几十张排版卡并排时不刺眼。
const PALETTE = Object.freeze([
  { from: '#2b3442', to: '#171d27' },
  { from: '#3a2f2b', to: '#1d1815' },
  { from: '#27333d', to: '#141c22' },
  { from: '#33302a', to: '#1b1915' },
  { from: '#2e2a3d', to: '#171522' },
  { from: '#2b3a2e', to: '#16211a' },
  { from: '#3d2b33', to: '#211419' },
  { from: '#2c3540', to: '#181f27' },
  { from: '#38322b', to: '#1e1b17' },
  { from: '#2a2f3a', to: '#161a21' },
]);

const ACCENT = '#f2a93b'; // 琥珀，与 UI 基线同色
const TEXT_COLOR = '#f5f1e8'; // 暖白，衬深色底

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function initialsOf(text) {
  const clean = String(text || '').replace(/[\s\p{P}]+/gu, '');
  return clean.slice(0, 2) || '剧';
}

/**
 * 算一张排版卡。
 * @param {object} [input]
 * @param {string} [input.title] 完整剧名（含季号也行，显示用短标题）
 * @param {string} [input.seriesId] 无剧名时用 series_id 顶替显示文字
 * @returns {{tier:'typography', title:string, shortTitle:string, initials:string,
 *   background:{from:string,to:string,angle:number}, textColor:string, accent:string}}
 */
function placeholderFor({ title = '', seriesId = '' } = {}) {
  const text = String(title || seriesId || '未知剧集').trim() || '未知剧集';
  const shortTitle = text.length > 14 ? `${text.slice(0, 14)}…` : text;
  const background = PALETTE[fnv1a(text) % PALETTE.length];
  return {
    tier: 'typography',
    title: text,
    shortTitle,
    initials: initialsOf(text),
    background: { ...background, angle: 135 },
    textColor: TEXT_COLOR,
    accent: ACCENT,
  };
}

module.exports = { placeholderFor, PALETTE, ACCENT, TEXT_COLOR };
