// 封面图模型（纯函数，可单测）：
//  - byteimg `.image` 后缀的封面实际是 HEIC 字节，Chromium 解不了，改写成 `.jpeg`
//    才能显示（Emby v1.1.11 验证过的同一招）；
//  - App 封面是 HEIC 或空时，用镜像详情页的未签名 byteimg 封面兜底。
export function toDisplayCover(url) {
  if (typeof url !== 'string') return '';
  if (url.includes('byteimg.com') && url.endsWith('.image')) return `${url.slice(0, -'.image'.length)}.jpeg`;
  return url;
}

export function isUsableCover(url) {
  return typeof url === 'string' && /^https:\/\//i.test(url) && !/\.heic($|[?#])/i.test(url);
}

const MIRROR_CACHE_TTL_MS = 10 * 60 * 1000;
const MIRROR_FAILURE_TTL_MS = 15 * 1000;
const MIRROR_RETRY_DELAYS_MS = Object.freeze([1000, 2000]);
// 详情页在用户网络上可能一次就拖 15 秒以上：并行取封面时只等它这么久，
// 超时就先返回另一路的结果；底层请求继续跑，成功结果进缓存供下次重试用。
const MIRROR_DETAIL_TIMEOUT_MS = 15 * 1000;
const mirrorCache = new Map();
const mirrorPending = new Map();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPublicDetailsFetcher(explicit) {
  if (typeof explicit === 'function') return explicit;
  if (typeof window !== 'undefined' && typeof window.electronAPI?.getPublicDetails === 'function') {
    return (seriesId) => window.electronAPI.getPublicDetails(seriesId);
  }
  return null;
}

// 同一张图在 byteimg 的两个常用边缘之间换着取：p3 挂了就试 p6，反之亦然。
// 只换 host，路径（图片哈希）不动，所以拿到的是同一张封面。
export function alternateCoverHost(url) {
  if (typeof url !== 'string') return '';
  const match = url.match(/^(https:\/\/)(p3|p6)(-novel\.byteimg\.com\/)/i);
  if (!match) return '';
  return `${match[1]}${match[2] === 'p3' ? 'p6' : 'p3'}${match[3]}${url.slice(match[0].length)}`;
}

// 一条封面地址被图片真正加载失败后，把它从缓存里逐出：否则之后每次重试
// 都会命中同一条死地址，卡片永远空白。逐出时只清掉匹配的那一条。
export function evictMirrorCover(seriesId, url) {
  const sid = String(seriesId || '');
  const hit = mirrorCache.get(sid);
  if (hit && (!url || hit.url === url)) mirrorCache.delete(sid);
}

// ---- 按剧名 + 集数兜底：登记的 series_id 失效时用 ----
// 登记 ID 可能过期（旧来源/平台改号），按 ID 取不到封面时，按剧名去镜像搜索，
// 用搜索结果里的封面。匹配必须同时满足两点，绝不拿错季的封面：
//   1. 标题里的季号相同（第X季，中文数字与阿拉伯数字都认；
//      注意同集数的不同季并存，如 102 集既有第十七季也有第 34 季）；
//   2. 集数相同（episode_cnt；调用方没给集数时只认季号 + 剧名，且歧义时宁可不要）。
// 搜索关键词用完整登记标题（含季号）：实测搜全名时目标季排在最前，
// 只搜剧名时前几页可能根本没有目标季。
const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function chineseNumeralToNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (!/^[一二三四五六七八九十零]+$/.test(text)) return null;
  const tenIndex = text.indexOf('十');
  if (tenIndex === -1) return text.length === 1 ? CN_DIGIT[text] : null;
  const before = text.slice(0, tenIndex);
  const after = text.slice(tenIndex + 1);
  const tens = before === '' ? 1 : CN_DIGIT[before];
  const ones = after === '' ? 0 : CN_DIGIT[after];
  if (tens == null || ones == null || before.length > 1 || after.length > 1) return null;
  return tens * 10 + ones;
}

export function parseSeasonNumber(title) {
  const text = String(title || '');
  // 季号写法归一化（只认写法、不放宽匹配）：第X季 / 第X部 / 第X章 / Season X
  // 都算同一季的季号；中文数字必须带“第”（否则“四季平安”这类词会被误认成第 4 季）；
  // 阿拉伯数字可不带“第”（如“44季”）。
  const match = text.match(/第\s*([一二三四五六七八九十零百\d]+)\s*[季部章]/)
    || text.match(/(\d+)\s*[季部章]/)
    || text.match(/\bSeason\s*(\d{1,2})\b/i);
  if (!match) return null;
  const num = chineseNumeralToNumber(match[1]);
  return Number.isInteger(num) && num >= 1 && num <= 99 ? num : null;
}

export function seasonlessTitle(title) {
  return String(title || '')
    .replace(/第\s*[一二三四五六七八九十零百\d]+\s*[季部章]/g, '')
    .replace(/\d+\s*[季部章]/g, '')
    .replace(/\bSeason\s*\d{1,2}\b/gi, '')
    .trim();
}

// 空封面占位：按剧名取一个固定色相 + 剧名首字，别留白（只美化空状态，不动匹配）。
// 色相由剧名哈希决定，同一部剧永远同一色；首字跳过空白与《〈「『【（等开括号。
export function titlePlaceholderHue(title) {
  const text = String(title || '').trim();
  if (!text) return null;
  let hash = 5381;
  for (const ch of text) hash = ((hash << 5) + hash + ch.codePointAt(0)) >>> 0;
  return hash % 360;
}

export function titlePlaceholderInitial(title) {
  const text = String(title || '').trim().replace(/^[《〈「『【（(\s]+/, '');
  return text ? [...text][0] : '';
}

function normalizeTitleBase(title) {
  return String(title || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

// 从搜索结果里挑出唯一符合“同剧名 + 同季 + 同集数”的封面；
// 0 个或多个不同封面都算含糊，返回空（宁可空白，不拿错季的封面）。
export function matchSearchCover(results, { title, episodeCount } = {}) {
  const list = Array.isArray(results) ? results : [];
  const wantBase = normalizeTitleBase(seasonlessTitle(title));
  if (!wantBase) return '';
  const wantSeason = parseSeasonNumber(title);
  const wantCount = Number(episodeCount) > 0 ? Math.trunc(Number(episodeCount)) : 0;
  const covers = new Set();
  for (const item of list) {
    const itemTitle = typeof item?.series_title === 'string' ? item.series_title : '';
    if (!itemTitle) continue;
    if (normalizeTitleBase(seasonlessTitle(itemTitle)) !== wantBase) continue;
    const itemSeason = parseSeasonNumber(itemTitle);
    if (wantSeason === null ? itemSeason !== null : itemSeason !== wantSeason) continue;
    const count = Number(item?.episode_count) || 0;
    if (wantCount > 0 && count !== wantCount) continue;
    const cover = toDisplayCover(typeof item?.cover === 'string' ? item.cover : '');
    if (isUsableCover(cover)) covers.add(cover);
  }
  return covers.size === 1 ? [...covers][0] : '';
}

const TITLE_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const TITLE_SEARCH_FAILURE_TTL_MS = 15 * 1000;
const titleSearchCache = new Map();
const titleSearchPending = new Map();

function getSearchSeriesFetcher(explicit) {
  if (typeof explicit === 'function') return explicit;
  if (typeof window !== 'undefined' && typeof window.electronAPI?.searchSeries === 'function') {
    return (keyword, options) => window.electronAPI.searchSeries(keyword, options);
  }
  return null;
}

// 按剧名 + 集数取封面（登记 ID 失效时的兜底）：
// 先走 App 搜索——App 是另一套后端（搜索页已证实可用），在用户网络上比
// 镜像搜索可靠得多（镜像搜索常超时）；镜像只作为 App 无匹配时的兜底。
// 两路结果都带季号标题、集数与封面，且走同一份严格匹配（剧名 + 季号 +
// 集数全对上才用），先试 App 不放宽。两路都只用现有搜索的超时/截止机制，
// 不自己加长等待；App 也失败/超时就返回空，由调用方 20 秒后重试。
export async function resolveCoverByTitleSearch(title, episodeCount, { searchSeries, excludeUrls = [] } = {}) {
  const name = String(title || '').trim();
  const count = Number(episodeCount) > 0 ? Math.trunc(Number(episodeCount)) : 0;
  if (!name) return '';
  const key = `${name}\u0000${count}`;
  const now = Date.now();
  const hit = titleSearchCache.get(key);
  if (hit && hit.expires > now) return hit.url;
  if (titleSearchPending.has(key)) return titleSearchPending.get(key);
  const request = (async () => {
    const fetchSearch = getSearchSeriesFetcher(searchSeries);
    let url = '';
    if (fetchSearch) {
      const excluded = new Set((Array.isArray(excludeUrls) ? excludeUrls : [excludeUrls])
        .filter(item => typeof item === 'string' && item));
      const trySearch = async (options) => {
        try {
          const response = await fetchSearch(name, options);
          if (response?.success === false) return '';
          const matched = matchSearchCover(response?.results || [], { title: name, episodeCount: count });
          if (!matched) return '';
          if (excluded.has(matched)) {
            const alt = alternateCoverHost(matched);
            return alt && !excluded.has(alt) ? alt : '';
          }
          return matched;
        } catch (_) {
          return '';
        }
      };
      // 1) App 搜索优先（在用户网络上可靠）；2) 无匹配时再走镜像搜索兜底。
      url = await trySearch({ appSearch: true, fuzzy: false });
      if (!url) url = await trySearch({ appSearch: false, fuzzy: false });
    }
    titleSearchCache.set(key, { url, expires: Date.now() + (url ? TITLE_SEARCH_CACHE_TTL_MS : TITLE_SEARCH_FAILURE_TTL_MS) });
    return url;
  })();
  titleSearchPending.set(key, request);
  try { return await request; }
  finally { if (titleSearchPending.get(key) === request) titleSearchPending.delete(key); }
}

export function clearTitleSearchCoverCache() {
  titleSearchCache.clear();
  titleSearchPending.clear();
}

// 抓镜像详情页取封面：同一 series_id 去重 + 缓存，失败也短暂缓存避免反复撞。
// 镜像在用户网络上可能一次超时/限流：失败重试最多 3 次（1s、2s 退避）再放弃，
// 避免一次抖动就让卡片永久空白；失败缓存缩到 15s，卡片稍后重进视野可再试。
// excludeUrls：已知加载失败的地址（图片 onError 记下来的），绝不再原样返回；
// 详情页又返回同一条时换 CDN 子域名再试，两个边缘都死过才认输返回空。
// force：跳过缓存强制重抓（图片加载失败后用，不拿缓存里的死地址）。
export async function resolveMirrorCover(seriesId, { getPublicDetails, force = false, excludeUrls = [] } = {}) {
  const sid = String(seriesId || '');
  if (!/^\d{6,30}$/.test(sid)) return '';
  const excluded = new Set((Array.isArray(excludeUrls) ? excludeUrls : [excludeUrls]).filter(url => typeof url === 'string' && url));
  const now = Date.now();
  const hit = mirrorCache.get(sid);
  if (!force && hit && hit.expires > now && !excluded.has(hit.url)) return hit.url;
  if (mirrorPending.has(sid)) return mirrorPending.get(sid);
  const request = (async () => {
    const fetchDetails = getPublicDetailsFetcher(getPublicDetails);
    if (!fetchDetails) return '';
    let lastUrl = '';
    for (let attempt = 0; attempt <= MIRROR_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const data = await fetchDetails(sid);
        // 详情页返回 success:false（超时/限流/解析失败）是可重试的网络类失败；
        // 只有 success:true 但无可用封面时才是不重试的“确实没有封面”。
        if (data?.success === false) throw new Error(data?.error || '镜像详情页未返回封面');
        const cover = toDisplayCover(data?.cover || '');
        const url = isUsableCover(cover) ? cover : '';
        if (url) {
          if (!excluded.has(url)) {
            mirrorCache.set(sid, { url, expires: Date.now() + MIRROR_CACHE_TTL_MS });
            return url;
          }
          // 详情页又给了同一条死地址：换个 CDN 边缘再试一次。
          const alt = alternateCoverHost(url);
          if (alt && !excluded.has(alt)) {
            mirrorCache.set(sid, { url: alt, expires: Date.now() + MIRROR_CACHE_TTL_MS });
            return alt;
          }
          lastUrl = '';
          break;
        }
        lastUrl = '';
        break;
      } catch (_) {
        lastUrl = '';
        if (attempt < MIRROR_RETRY_DELAYS_MS.length) {
          await delay(MIRROR_RETRY_DELAYS_MS[attempt]);
        }
      }
    }
    mirrorCache.set(sid, { url: lastUrl, expires: Date.now() + MIRROR_FAILURE_TTL_MS });
    return lastUrl;
  })();
  mirrorPending.set(sid, request);
  try { return await request; }
  finally { if (mirrorPending.get(sid) === request) mirrorPending.delete(sid); }
}

export function clearMirrorCoverCache() {
  mirrorCache.clear();
  mirrorPending.clear();
  clearTitleSearchCoverCache();
}

// 并行取封面：返回第一个非空结果；全部为空（或都失败）才返回 ''。
// 某一路失败不影响其它路；仍在跑的路不被取消（它们的成功结果会进缓存，
// 供卡片 20 秒后的重试直接命中）。
export async function firstNonEmptyCover(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (list.length === 0) return '';
  let settled = 0;
  return new Promise((resolve) => {
    let done = false;
    const settleEmpty = () => {
      settled += 1;
      if (!done && settled >= list.length) { done = true; resolve(''); }
    };
    for (const job of list) {
      Promise.resolve(job).then((url) => {
        if (done) return;
        if (url) { done = true; resolve(url); return; }
        settleEmpty();
      }, settleEmpty);
    }
  });
}

// 封面主入口：标题搜索（App 优先）与按登记 series_id 的详情页并行，
// 先拿到非空封面就返回。以前是详情页先跑完（慢时可拖 3 分钟）才轮到标题
// 搜索，用户等不到就放弃了；现在 App 标题搜索约几秒就能先给封面。
// 详情页一路封顶 mirrorTimeoutMs：超时只放弃这一轮等待，不取消请求。
export async function resolveCover(seriesId, {
  title, episodeCount, searchSeries, getPublicDetails, force = false, excludeUrls = [],
  mirrorTimeoutMs = MIRROR_DETAIL_TIMEOUT_MS,
} = {}) {
  const sid = String(seriesId || '');
  const jobs = [];
  if (title && episodeCount) {
    jobs.push(resolveCoverByTitleSearch(title, episodeCount, { searchSeries, excludeUrls }));
  }
  if (/^\d{6,30}$/.test(sid)) {
    const detail = resolveMirrorCover(sid, { getPublicDetails, force, excludeUrls });
    jobs.push(Promise.race([detail, delay(mirrorTimeoutMs).then(() => '')]));
  }
  return firstNonEmptyCover(jobs);
}
