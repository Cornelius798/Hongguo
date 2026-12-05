// danmaku-layout.js — 弹幕渲染规则（引擎侧，纯函数，不碰 DOM）。
//
// 来源（方案级别见 docs/solution-priority.md Phase 4）：
//   - 固定像素速度 + 尾随入场不叠字 + 轨道轮转铺满 + 高密度自动降字号：
//     miaoxiaohu/hongguoTV（GPL-3.0，借鉴思路）与 dddmiku/hongguo-desktop
//     （无许可证，只借鉴思路，见 docs/product-decisions.md 壳一节）的共同做法；
//     Danmaku 2.0.10（MIT）的渲染模型是同款固定速度滚动——本模块只实现
//     “算轨道/算入场时间/算字号”这层纯规则，真正的 DOM 渲染在播放器 UI
//     phase 落（见 docs/danmaku-download-phase4.md 接线点）。
//   - 密度控制（只筛当时可显示的）：dddmiku 的思路——密度过滤只对当前
//     可见窗口内的弹幕做，不提前丢掉未来的弹幕；未来的弹幕到时间再筛。
//   - 高赞优先：同秒内超量时留点赞多的（danmaku.js 已从 stat.digg_count
//     取 likes；open-player 与 MyDouyin 同一字段）。
//
// 本模块不发网络、不读配置、不碰登录：输入是 danmaku.fetch 吐出的
// items（{time, text, color, mode, likes, id}，按时间升序）与播放器
// 给出的容器尺寸/当前时间，输出每条弹幕的轨道、入场时刻与字号。
// 播放器按输出渲染即可；宽度估算用字符宽度近似（见 estimateTextWidth），
// 渲染层拿到真实宽度后可再微调（不影响轨道分配结果的正确性——分配时
// 用的是保守偏大的估计，只会多留间距，不会叠字）。
'use strict';

const { normalizeColor } = require('./danmaku');

// 固定滚动速度：像素/秒。Danmaku 2.0.10 同款“固定速度”模型；
// 取值按常见 720p 容器（宽 1280）下一条 20 字弹幕约 10 秒过屏估算，
// 不是抄某家的常量——播放器可按容器宽度在 options.speedPxPerSec 里覆盖。
const DEFAULT_SPEED_PX_PER_SEC = 130;
// 滚动弹幕在屏时间下限：太短的容器里速度不变、只缩持续时间，
// 低于下限时仍按速度算（不加速），避免小窗里弹幕飞过。
const MIN_SCROLL_DURATION_MS = 4000;
// 顶部/底部固定弹幕的默认停留时间。
const DEFAULT_FIXED_DURATION_MS = 4000;
// 同轨两条滚动弹幕之间的最小间距（像素），尾随入场不叠字的保证。
const DEFAULT_MIN_GAP_PX = 24;
// 默认字号（px）与高密度降档：密度超过阈值时逐档降字号，最低不低于下限。
const DEFAULT_FONT_SIZE_PX = 20;
const MIN_FONT_SIZE_PX = 12;
// 密度过滤窗口：只筛当前时间往后这么多秒内的弹幕（当时可显示的）。
const DEFAULT_DENSITY_WINDOW_SEC = 10;
// 每秒保留上限（超出时同秒内按 likes 降序留，其余记 dropped）。
const DEFAULT_MAX_PER_SEC = 8;
// 高密度降字号阈值（条/秒）：超过第一档降一档，超过第二档再降一档。
const DENSITY_FONT_STEPS = Object.freeze([
  { perSec: 15, scale: 0.8 },
  { perSec: 25, scale: 0.65 },
]);

// 估算文本像素宽：中文/全角按 1em、拉丁/数字按 0.55em、空格按 0.3em。
// 是近似值（渲染层实测宽度为准）；分配轨道时宁大勿小，只多留间距。
function estimateTextWidth(text, fontSizePx) {
  const size = Number(fontSizePx) > 0 ? Number(fontSizePx) : DEFAULT_FONT_SIZE_PX;
  let width = 0;
  for (const char of String(text || '')) {
    const code = char.codePointAt(0);
    if (char === ' ') width += 0.3;
    else if (code < 0x2e80) width += 0.55;
    else width += 1;
  }
  return Math.ceil(width * size);
}

function isValidItem(item) {
  return item && typeof item === 'object'
    && Number.isFinite(item.time) && item.time >= 0
    && typeof item.text === 'string' && item.text.length > 0;
}

// 按密度算字号缩放：密度越高字越小，最低 MIN_FONT_SIZE_PX。
function fontSizeForDensity(perSec, basePx = DEFAULT_FONT_SIZE_PX) {
  let scale = 1;
  for (const step of DENSITY_FONT_STEPS) {
    if (perSec > step.perSec) scale = step.scale;
  }
  return Math.max(MIN_FONT_SIZE_PX, Math.round(basePx * scale));
}

// 密度过滤（只筛当时可显示的）：
//   - items 按时间升序；now 之前已播过的不再处理（播放器只传未播的，
//     这里再挡一道，防止时钟回拨导致重复入场）；
//   - 只对 [now, now + windowSec] 内的弹幕做每秒上限过滤，超量时
//     同秒内按 likes 降序保留，其余进 dropped；
//   - 窗口之外的弹幕原样进 future，留待下一轮再筛（不提前丢）。
// 返回 { visible, future, dropped, windowTotal }；前三者互斥、并集为
// 全部有效 items；windowTotal 是窗口内过滤前的原始条数——字号降档
// 按它算（过滤后的条数已被每秒上限压平，看不出高密度）。
function filterDensity(items, nowSec, {
  windowSec = DEFAULT_DENSITY_WINDOW_SEC,
  maxPerSec = DEFAULT_MAX_PER_SEC,
} = {}) {
  const now = Number(nowSec) || 0;
  const windowEnd = now + (Number(windowSec) > 0 ? Number(windowSec) : DEFAULT_DENSITY_WINDOW_SEC);
  const perSec = Number(maxPerSec) > 0 ? Math.trunc(maxPerSec) : DEFAULT_MAX_PER_SEC;
  const visible = [];
  const future = [];
  const dropped = [];
  let windowTotal = 0;
  const buckets = new Map(); // second -> items
  for (const item of Array.isArray(items) ? items : []) {
    if (!isValidItem(item)) continue;
    if (item.time < now) continue; // 已播过
    if (item.time > windowEnd) { future.push(item); continue; }
    windowTotal++;
    const bucket = Math.floor(item.time);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(item);
  }
  for (const bucket of [...buckets.keys()].sort((a, b) => a - b)) {
    const rows = buckets.get(bucket);
    // 同秒内按 likes 降序留前 maxPerSec 条；likes 相同时按时间先后（稳定）。
    const kept = rows
      .map((item, index) => ({ item, index }))
      .sort((a, b) => (b.item.likes || 0) - (a.item.likes || 0) || a.index - b.index)
      .slice(0, perSec);
    const keptSet = new Set(kept.map(entry => entry.item));
    for (const item of rows) {
      if (keptSet.has(item)) visible.push(item);
      else dropped.push({ ...item, dropReason: 'density' });
    }
  }
  visible.sort((a, b) => a.time - b.time);
  return { visible, future, dropped, windowTotal };
}

// 轨道分配（固定像素速度 + 尾随入场不叠字 + 轨道轮转铺满）：
//   - items 按时间升序；scroll 弹幕按“哪条轨最早能接”分配——
//     轨 T 能接时间 t 入场的弹幕，当且仅当轨上上一条的入场时间
//     tPrev 满足 speed * (t - tPrev) >= prevWidth + minGap，
//     即上一条的尾巴已经离开右边缘（留出间距）；
//   - 没有任何轨能接时，该条进 dropped（dropReason 'no-track'），
//     不挤占、不叠字；
//   - top/bottom 固定弹幕占固定槽：同类同槽内前一条未到 leaveAt
//     时换下一槽，槽满则 dropped；
//   - durationMs = 弹幕从右边缘进入到完全离开左边缘的时间
//     （(width + textWidth) / speed），不低于 MIN_SCROLL_DURATION_MS。
// 返回 { placed, dropped, stats }；placed 每条带 track/enterAt/
// leaveAt/durationMs/fontSize/widthPx；track 从 0 起。
function assignTracks(items, {
  width = 1280,
  trackCount = 8,
  speedPxPerSec = DEFAULT_SPEED_PX_PER_SEC,
  fontSize = DEFAULT_FONT_SIZE_PX,
  minGapPx = DEFAULT_MIN_GAP_PX,
  fixedDurationMs = DEFAULT_FIXED_DURATION_MS,
  fixedTrackCount = 2,
} = {}) {
  const containerWidth = Number(width) > 0 ? Number(width) : 1280;
  const tracks = Math.max(1, Math.trunc(trackCount) || 8);
  const speed = Number(speedPxPerSec) > 0 ? Number(speedPxPerSec) : DEFAULT_SPEED_PX_PER_SEC;
  const baseFont = Number(fontSize) > 0 ? Number(fontSize) : DEFAULT_FONT_SIZE_PX;
  const gap = Number(minGapPx) >= 0 ? Number(minGapPx) : DEFAULT_MIN_GAP_PX;
  const fixedMs = Number(fixedDurationMs) > 0 ? Number(fixedDurationMs) : DEFAULT_FIXED_DURATION_MS;
  const fixedTracks = Math.max(1, Math.trunc(fixedTrackCount) || 2);

  const placed = [];
  const dropped = [];
  // scroll 轨状态：每轨最后一条的 { enterAtSec, widthPx }。
  const scrollLast = Array.from({ length: tracks }, () => null);
  // 固定弹幕槽状态：top/bottom 各 fixedTracks 个槽，记每槽 leaveAt。
  const fixedLast = { top: Array(fixedTracks).fill(-Infinity), bottom: Array(fixedTracks).fill(-Infinity) };

  const rows = (Array.isArray(items) ? items : []).filter(isValidItem).slice()
    .sort((a, b) => a.time - b.time);

  for (const item of rows) {
    const mode = item.mode === 'top' || item.mode === 'bottom' ? item.mode : 'scroll';
    const color = normalizeColor(item.color);
    if (mode === 'scroll') {
      const widthPx = Number(item.widthPx) > 0 ? Math.ceil(item.widthPx) : estimateTextWidth(item.text, baseFont);
      const durationMs = Math.max(
        MIN_SCROLL_DURATION_MS,
        Math.ceil((containerWidth + widthPx) / speed * 1000),
      );
      // 找能接的最早轨：按“上一条入场时间最早”轮转，保证轨道铺满；
      // 能接的条件是上一条尾巴已出右边缘（留 minGap）。
      let best = -1;
      let bestPrevEnter = Infinity;
      for (let track = 0; track < tracks; track++) {
        const prev = scrollLast[track];
        if (!prev) { best = track; break; } // 空轨优先
        const needSec = (prev.widthPx + gap) / speed;
        if (item.time - prev.enterAtSec >= needSec && prev.enterAtSec < bestPrevEnter) {
          best = track;
          bestPrevEnter = prev.enterAtSec;
        }
      }
      if (best === -1) {
        dropped.push({ ...item, dropReason: 'no-track' });
        continue;
      }
      scrollLast[best] = { enterAtSec: item.time, widthPx };
      placed.push({
        ...item, mode, color,
        track: best,
        enterAt: item.time,
        leaveAt: item.time + durationMs / 1000,
        durationMs,
        fontSize: baseFont,
        widthPx,
      });
    } else {
      const slots = fixedLast[mode];
      let slot = -1;
      for (let index = 0; index < slots.length; index++) {
        if (slots[index] <= item.time) { slot = index; break; }
      }
      if (slot === -1) {
        dropped.push({ ...item, dropReason: 'no-track' });
        continue;
      }
      slots[slot] = item.time + fixedMs / 1000;
      placed.push({
        ...item, mode, color,
        track: slot,
        enterAt: item.time,
        leaveAt: item.time + fixedMs / 1000,
        durationMs: fixedMs,
        fontSize: baseFont,
        widthPx: estimateTextWidth(item.text, baseFont),
      });
    }
  }

  return {
    placed,
    dropped,
    stats: {
      placed: placed.length,
      dropped: dropped.length,
      tracks,
      speedPxPerSec: speed,
      fontSize: baseFont,
    },
  };
}

// 一站式布局：先密度过滤（只筛当时可显示的），再按密度降字号、
// 再轨道分配。返回 { placed, dropped, future, stats }。
// future 是窗口之外的弹幕（未筛、未丢），播放器到时间再传回来重算。
function layoutDanmaku(items, nowSec, options = {}) {
  const rows = (Array.isArray(items) ? items : []).filter(isValidItem);
  const { visible, future, dropped: densityDropped, windowTotal } = filterDensity(rows, nowSec, options);
  // 密度按窗口内过滤前的原始条数算（只算当时可显示的，不算未来的）：
  // 过滤后的条数已被每秒上限压平，看不出高密度。
  const windowSec = Number(options.windowSec) > 0 ? Number(options.windowSec) : DEFAULT_DENSITY_WINDOW_SEC;
  const densityPerSec = windowTotal / windowSec;
  const fontSize = fontSizeForDensity(densityPerSec, options.fontSize);
  const assigned = assignTracks(visible, { ...options, fontSize });
  return {
    placed: assigned.placed,
    dropped: [...densityDropped, ...assigned.dropped],
    future,
    stats: {
      ...assigned.stats,
      densityPerSec: Math.round(densityPerSec * 100) / 100,
      visible: visible.length,
      future: future.length,
    },
  };
}

module.exports = {
  layoutDanmaku,
  filterDensity,
  assignTracks,
  estimateTextWidth,
  fontSizeForDensity,
  DEFAULT_SPEED_PX_PER_SEC,
  MIN_SCROLL_DURATION_MS,
  DEFAULT_FIXED_DURATION_MS,
  DEFAULT_MIN_GAP_PX,
  DEFAULT_FONT_SIZE_PX,
  MIN_FONT_SIZE_PX,
  DEFAULT_DENSITY_WINDOW_SEC,
  DEFAULT_MAX_PER_SEC,
  DENSITY_FONT_STEPS,
};
