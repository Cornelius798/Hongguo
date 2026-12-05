// Windows 优先的弹幕字体栈（与 Phase 2 的应用字体方向一致：Segoe UI 拉丁 + 雅黑中文）。
export const DANMAKU_FONT_FAMILY = '"Segoe UI", "Microsoft YaHei", "Microsoft YaHei UI", "PingFang SC", sans-serif';

// hongguo-rust 的三档不透明度预设（95 清晰 / 75 适中 / 50 柔和）。
export const DANMAKU_OPACITY_PRESETS = Object.freeze([95, 75, 50]);

export const DEFAULT_DANMAKU_SETTINGS = Object.freeze({ opacity: 80, fontSize: 22, speed: 1, area: 'half', density: 'normal', sensitiveFilter: true, blockedWords: '', likesPriority: true, blockedUsers: '' });

export function normalizeDanmakuSettings(value) {
  const number = (key, min, max) => typeof value?.[key] === 'number' && Number.isFinite(value[key])
    ? Math.max(min, Math.min(max, value[key])) : DEFAULT_DANMAKU_SETTINGS[key];
  return {
    opacity: number('opacity', 20, 100), fontSize: number('fontSize', 16, 32), speed: number('speed', 0.5, 2),
    area: ['quarter', 'half', 'full'].includes(value?.area) ? value.area : 'half',
    density: ['sparse', 'normal', 'dense'].includes(value?.density) ? value.density : 'normal',
    sensitiveFilter: value?.sensitiveFilter !== false,
    blockedWords: typeof value?.blockedWords === 'string' ? value.blockedWords.slice(0, 10000) : '',
    likesPriority: value?.likesPriority !== false,
    blockedUsers: typeof value?.blockedUsers === 'string' ? value.blockedUsers.slice(0, 10000) : '',
  };
}

export function formatDanmakuTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** 把一条弹幕原文追加进屏蔽词（面板“屏蔽这条”用）：已存在的不重复加。 */
export function appendBlockedWord(blockedWords, text) {
  const clean = String(text ?? '').trim();
  if (!clean) return typeof blockedWords === 'string' ? blockedWords : '';
  const existing = (typeof blockedWords === 'string' ? blockedWords : '').split(/[\n,，;；]+/).map(item => item.trim()).filter(Boolean);
  if (existing.some(item => comparable(item) === comparable(clean))) return existing.join('\n');
  return [...existing, clean].join('\n');
}

/**
 * 真实文本宽度：共享离屏 canvas 的 measureText（与 danmaku.dom.js 的
 * offsetWidth、hongguoTV 的 measureText、smovie 的 offsetWidth 同一做法）。
 *
 * 旧实现按字符数 × 字号估算：拉丁字母约 0.5em、中文约 1em、表情更宽，
 * 估小了会让同道弹幕追尾重叠，估大了会浪费轨道丢弹幕。Node 测试环境
 * 没有 document 时回落到旧的字符数估算，保证离线测试行为不变。
 */
let measureContext = null;
let measureFontSize = 0;
const measureCache = new Map();
export function measureDanmakuWidth(text, fontSize) {
  const chars = Array.from(String(text ?? ''));
  const fallback = (chars.length + 1) * fontSize;
  const cacheKey = `${fontSize}|${text}`;
  const cached = measureCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let width = fallback;
  try {
    if (typeof document !== 'undefined' && document.createElement) {
      if (!measureContext || measureFontSize !== fontSize) {
        const canvas = document.createElement('canvas');
        measureContext = canvas.getContext('2d');
        measureFontSize = fontSize;
      }
      if (measureContext) {
        measureContext.font = `600 ${fontSize}px ${DANMAKU_FONT_FAMILY}`;
        const measured = measureContext.measureText(String(text ?? '')).width;
        if (Number.isFinite(measured) && measured > 0) width = Math.ceil(measured) + 2;
      }
    }
  } catch {
    width = fallback;
  }
  if (measureCache.size > 2000) measureCache.clear();
  measureCache.set(cacheKey, width);
  return width;
}

const BUILTIN_BLOCKED_WORDS = ['习近平', '習近平', '共产党', '共產黨', '中国共产党', '中共', '国民党', '國民黨', '民进党', '民進黨',
  '毛泽东', '毛澤東', '邓小平', '鄧小平', '江泽民', '江澤民', '胡锦涛', '胡錦濤', '李克强', '李克強', '蔡英文', '赖清德', '賴清德',
  '台独', '台獨', '港独', '港獨', '藏独', '藏獨', '疆独', '疆獨', '六四', '天安门事件', '天安門事件', '法轮功', '法輪功', '反共', '反华', '反華',
  '文革', '文化大革命', '政治局', '颠覆政权', '顛覆政權', '操你妈', '操你媽', '傻逼', '傻屄'];
const comparable = text => text.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
const cleanText = text => text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();

// The official client sends its picture reactions as bracket tokens. Chromium
// renders these Unicode mappings through the platform colour-emoji font, so
// the overlay keeps the official meaning without shipping third-party art.
const DANMAKU_EMOJI = Object.freeze({
  大笑: '😄', 捂脸: '🤦', 爱慕: '😍', 赞: '👍', 点赞: '👍', 笑哭: '😂', 笑: '😄',
  狗头: '🐶', doge: '🐶', 666: '🙌', 灵光一闪: '💡', 灵机一动: '💡', 滑稽: '🤪',
  看: '👀', 盯: '👀', what: '😲', 星星眼: '🤩', 打脸: '🤕', 思考: '🤔',
  疑问: '❓', 什么: '❓', 憨笑: '😁', 呲牙: '😁', 奸笑: '😏', 坏笑: '😏',
  酷拽: '😎', 酷: '😎', 得意: '😌', 偷笑: '🤭', 捂嘴笑: '🤭', 小鼓掌: '👏',
  鼓掌: '👏', 比心: '🫰', 爱心: '❤️', 心: '❤️', 送心: '💗', 生气: '😠',
  怒: '😠', 发怒: '😡', 咒骂: '🤬', 流泪: '😢', 哭: '😭', 泣不成声: '😭',
  泪奔: '😭', 大哭: '😭', 快哭了: '🥹', 晕: '😵', 困: '😪', 睡: '😴',
  衰: '😩', 绝望: '😩', 擦汗: '😓', 汗: '😓', 抠鼻: '😤', 抓狂: '😫',
  震惊: '😱', 惊讶: '😮', ok: '👌', 耶: '✌️', 胜利: '✌️', 微笑: '🙂',
  害羞: '😊', 抱抱: '🤗', 拥抱: '🤗', 抱拳: '🙏', 拜托: '🙏', 握手: '🤝',
  白眼: '🙄', 翻白眼: '🙄', 鲜花: '🌹', 玫瑰: '🌹', 花: '🌸', 送花: '🌹',
  加油: '💪', 强: '💪', 厉害: '👍', 无语: '😑', 叹气: '😮‍💨', 吃瓜: '🍉',
  柠檬: '🍋', 尴尬: '😅', 暗中观察: '🕵️', 心碎: '💔', 伤心: '💔', 礼物: '🎁', 饱了: '😋',
  可爱: '🥰', 可怜: '🥺', 委屈: '🥺', 没看够: '🥺', 爽: '😆', 开心: '😄',
  亲亲: '😘', 飞吻: '😘', 色: '😍', 舔屏: '🤤', 吐血: '🤮', 再见: '👋',
  拜拜: '👋', 鄙视: '😒', 难过: '😞', 撇嘴: '😕', 调皮: '😜', 做鬼脸: '😜',
  吐舌: '😛', 皱眉: '😣', 恐惧: '😨', 惊呆: '😮', 探究: '🧐', 机智: '🤓',
  顶帖: '🔝', 破涕为笑: '😂',
});

export function danmakuDisplayText(value) {
  return String(value ?? '').replace(/\[([^\[\]\r\n]{1,16})\]/g, (token, code) => DANMAKU_EMOJI[code.toLowerCase()] ?? token);
}

/**
 * 命中屏蔽词（或被屏蔽的用户）即隐藏。
 *
 * 用户屏蔽只在弹幕自带用户标识时生效：`item.userId` / `item.nickname`。
 * 注意：官方弹幕接口的已核实返回体（duanju-zero、smovie、hongguo-open-player、
 * hongguoTV、MyDouyin 五家实现都只解析 time/text/color/likes/id）不带用户
 * 身份字段，所以当前上游数据里这两项恒为空，屏蔽用户是“接好线、等字段”：
 * 一旦某天在真实响应里确认了用户字段名，`danmaku.js` 的 parsePage 补一行
 * 提取即可生效，这里不用再改。不要为了凑功能编一个不存在的字段名。
 */
export function commentIsBlocked(content, settings, item) {
  const words = (settings.blockedWords || '').split(/[\n,，;；]+/).map(comparable).filter(Boolean);
  if (settings.sensitiveFilter) words.push(...BUILTIN_BLOCKED_WORDS);
  const text = comparable(content);
  if (words.some(word => text.includes(word))) return true;
  const users = (settings.blockedUsers || '').split(/[\n,，;；]+/).map(comparable).filter(Boolean);
  if (users.length && item && typeof item === 'object') {
    for (const key of ['userId', 'nickname', 'user_id', 'nick_name']) {
      const value = item[key];
      if (typeof value === 'string' && value && users.some(user => comparable(value) === user || comparable(value).includes(user))) return true;
    }
  }
  return false;
}

export function createCommentFeed(seriesId, episodeId) {
  return { seriesId: String(seriesId), episodeId: String(episodeId), comments: [], seen: new Set(), cursors: new Set(), cursor: null,
    hasMore: true, emptyPages: 0, pages: 0, loading: false, loaded: false, error: '', notice: '', lastRequest: 0,
    animation: { items: [], cursor: 0, nextId: 0, cooldown: 0 } };
}

// Keep source entries intact; only the display queue combines identical text.
// The group keeps the highest likes in the group (so a hot "×N" item still
// ranks as hot for likes-priority replay) and the first entry's id.
export function groupDanmaku(items) {
  const groups = [], latest = new Map();
  for (const item of items) {
    const content = item.content ?? item.text;
    const previous = latest.get(content);
    if (previous && (!Number.isFinite(item.time) || item.time - previous.time <= 5)) {
      previous.count++;
      if (Number.isFinite(item.likes) && item.likes > (previous.likes || 0)) previous.likes = item.likes;
    } else {
      const group = { ...item, count: 1 };
      groups.push(group);
      latest.set(content, group);
    }
  }
  return groups;
}

export function danmakuText(content, count = 1) {
  const display = danmakuDisplayText(content);
  const chars = Array.from(display);
  const text = chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : display;
  return count > 1 ? `${text} × ${count}` : text;
}

export function appendCommentPage(feed, data, settings) {
  if (!data?.success || String(data.series_id) !== feed.seriesId || String(data.episode_id) !== feed.episodeId || !Array.isArray(data.items)) throw new Error('Invalid episode comment page');
  let accepted = 0;
  for (const item of data.items) {
    if (typeof item?.content !== 'string') continue;
    const content = cleanText(item.content);
    if (!content) continue;
    const id = item.id == null || item.id === '' ? `text:${content}` : `id:${item.id}`;
    if (feed.seen.has(id)) continue;
    feed.seen.add(id);
    feed.comments.push({ id, content });
    if (!commentIsBlocked(content, settings)) accepted++;
  }
  feed.groupedComments = groupDanmaku(feed.comments);
  feed.loaded = true;
  feed.sourceLimited = data.source_limited === true;
  if (feed.sourceLimited) feed.notice = typeof data.notice === 'string' && data.notice ? data.notice : '公开网页仅提供部分评论，暂无可用后续页';
  feed.pages++;
  feed.emptyPages = accepted ? 0 : feed.emptyPages + 1;
  const next = typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null;
  feed.hasMore = data.has_more === true && next !== null && next !== feed.cursor && !feed.cursors.has(next);
  if (data.has_more === true && !feed.hasMore) feed.notice = '评论游标未前进，已停止加载';
  if (feed.hasMore) { feed.cursor = next; feed.cursors.add(next); }
  if (feed.hasMore && feed.emptyPages >= 5) feed.error = '连续多页没有可显示的新评论，可继续加载';
  // shortcut: bound per-episode memory and requests; add queue compaction if a real viewing session reaches this limit.
  if (feed.pages >= 500) { feed.hasMore = false; feed.notice = '已达到本次评论加载上限'; }
}

export function danmakuLayout({ height, settings, reducedMotion, bottomInset = 76 }) {
  const top = 12;
  const lineHeight = settings.fontSize + 12;
  const bottom = Math.min(height - bottomInset, height * ({ quarter: 0.25, half: 0.5, full: 1 }[settings.area] ?? 0.5));
  return { top, lineHeight, lanes: reducedMotion ? 1 : Math.max(1, Math.floor((bottom - top) / lineHeight)) };
}

export function resizeDanmaku(state, before, after) {
  if (after.width < 40 || after.height < 60) return false;
  const { top, lineHeight, lanes } = danmakuLayout(after);
  const placed = [];
  for (const item of state.items) {
    const x = after.reducedMotion ? 12 : after.width - (before.width - item.x) / (before.width + item.width) * (after.width + item.width);
    const lane = Array.from({ length: lanes }, (_, offset) => (item.lane + offset) % lanes).find(index =>
      !placed.some(other => other.lane === index && x < other.x + other.width + 24 && x + item.width + 24 > other.x));
    if (lane === undefined) continue; // 缩小后放不下的条目才移除，保留时间光标与可见弹幕。
    Object.assign(item, { x, lane, y: top + lane * lineHeight });
    placed.push(item);
  }
  state.items = placed;
  return true;
}

// Only fully departed comments enter the replay queue; active comments are never cloned.
export function retireDanmaku(state, reducedMotion) {
  state.replayQueue ??= [];
  state.items = state.items.filter(item => {
    if (reducedMotion ? item.age < 6 : item.x + item.width > 0) return true;
    if (!reducedMotion && !state.replayQueue.some(old => old.content === item.content)) state.replayQueue.push(item);
    return false;
  });
}

/**
 * 轮播补空档：只取已完全离屏的弹幕。
 *
 * 高赞优先（hongguo-open-player 的做法，默认开启）：空档里先补点赞最高的，
 * 而不是按离场顺序补 —— 安静的片段先看到的是最热的弹幕。关闭后回到
 * 先离场先补的旧行为。主时间轴的到点投放不受此影响（时间顺序优先）。
 */
export function takeDanmakuReplay(state, options, pending = 0, currentTime = Infinity) {
  const { settings, reducedMotion } = options;
  if (reducedMotion) return undefined;
  const { lanes } = danmakuLayout(options);
  const target = { sparse: 1, normal: 3, dense: Math.max(6, lanes * 2) }[settings.density];
  if (state.items.length + pending >= target) return undefined;
  const eligible = index => {
    const item = state.replayQueue[index];
    return (!item.entry || item.entry.time <= currentTime) && !commentIsBlocked(item.content, settings, item.entry) &&
      !state.items.some(active => active.content === item.content);
  };
  if (settings.likesPriority !== false) {
    let best = -1, bestLikes = -1;
    for (let index = 0; index < state.replayQueue.length; index++) {
      if (!eligible(index)) continue;
      const likes = Number.isFinite(state.replayQueue[index]?.entry?.likes) ? state.replayQueue[index].entry.likes : 0;
      if (likes > bestLikes) { bestLikes = likes; best = index; }
    }
    return best < 0 ? undefined : state.replayQueue.splice(best, 1)[0];
  }
  const index = state.replayQueue.findIndex((_, i) => eligible(i));
  return index < 0 ? undefined : state.replayQueue.splice(index, 1)[0];
}

// One comment per lane prevents long comments catching shorter ones; all lanes share one clock.
export function advanceDanmaku(state, comments, elapsed, { width, height, settings, reducedMotion, bottomInset = 76 }) {
  if (!(elapsed > 0) || !comments.length || width < 40 || height < 60) return false;
  const delta = Math.min(elapsed, 0.25);
  const { lineHeight, top, lanes } = danmakuLayout({ height, settings, reducedMotion, bottomInset });
  const before = state.items.length;
  for (const item of state.items) { item.age += delta; if (!reducedMotion) item.x -= 85 * settings.speed * delta; }
  retireDanmaku(state, reducedMotion);
  let changed = before !== state.items.length;
  state.cooldown = Math.max(0, state.cooldown - delta);
  const lane = Array.from({ length: lanes }, (_, index) => index).find(index =>
    !state.items.some(item => item.lane === index || Math.abs(item.y - (top + index * lineHeight)) < lineHeight));
  if (state.cooldown === 0 && lane !== undefined) {
    let content = '';
    let count = 1;
    while (state.cursor < comments.length) {
      const comment = comments[state.cursor++];
      const full = typeof comment === 'string' ? comment : comment.content;
      if (!commentIsBlocked(full, settings)) { content = full; count = comment.count || 1; break; }
    }
    if (!content) {
      content = takeDanmakuReplay(state, { width, height, settings, reducedMotion, bottomInset })?.content;
      count = comments.find(comment => comment.content === content)?.count || 1;
    }
    if (!content) return changed;
    const text = danmakuText(content, count);
    const textWidth = measureDanmakuWidth(text, settings.fontSize);
    const x = reducedMotion ? 12 : state.nextId === 0 ? Math.max(12, width - textWidth - 12) : width;
    state.items.push({ id: state.nextId++, text, content, lane, x, y: top + lane * lineHeight, width: textWidth, age: 0 });
    state.cooldown = reducedMotion ? 6 : { sparse: 0.9, normal: 0.5, dense: 0.25 }[settings.density];
    changed = true;
  }
  return changed;
}
