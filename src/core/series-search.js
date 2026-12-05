'use strict';
// series-search.js — 按季关联找下一季（Phase 2 引擎侧，播放 phase 用）。
//
// 借鉴（1 级）：直接复用 duanju-zero 3.0.2 的成熟实现
//（src/native/series-search.js + src/native/watch-history.js 的
// seasonTitle / sourceOf / findSequels 三个纯函数，同一项目血缘，
// 逻辑未改），只做一处适配：3.0.2 里这三个 helper 住在 watch-history.js，
// 新项目暂无 watch-history/history 服务（library.* 还是占位），
// 故以内联方式收进本模块，保持零依赖、可单测。
//
// 规则（用户 2026-12-05 22:15 定）：红果多季是不同 series_id，
// “下一季”不是集数 +1，是按季关联找下一个 series_id、取它第 1 集续播；
// 找不到下一季时停在当前季末，别乱跳到不相关的剧——本模块找不到时
// 返回 { success:true, results:[] }（由调用方按“停在季末”处理），
// 绝不返回近似标题的其它剧。
//
// search 函数由调用方注入（service 的 catalog.nextSeason 接 searchApp）：
//   search(keyword, { fuzzy: boolean, deadline: number })
//     → { success: boolean, results: [{ series_id, series_title }], error?: string }
// localCandidates 由调用方传入（播放器手头的已知剧集；新项目暂无本机
// 历史库时传 [] 即可，本机候选为空不影响联网查找）。
const normalizeTitle = title => String(title || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const score = (title, keyword) => !keyword ? 2 : title === keyword ? 0 : title.includes(keyword) ? 1 : 2;
function rankedUnique(results, keyword) {
  const seen = new Set(), normalized = normalizeTitle(keyword);
  return results.filter(item => {
    if (!item?.series_id || !item.series_title) return false;
    const id = String(item.series_id);
    if (seen.has(id)) return false;
    seen.add(id); return true;
  }).sort((a, b) => score(normalizeTitle(a.series_title), normalized) - score(normalizeTitle(b.series_title), normalized));
}

// ---- 下面的 seasonTitle / sourceOf / findSequels 照抄 3.0.2 watch-history.js ----
function seasonTitle(title) {
  const text = String(title || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const match = text.match(/^(.*?)(?:(?:第)?([一二三四五六七八九十百零两\d]+)[季部]|[（(](?:第)?([一二三四五六七八九十百零两\d]+)(?:[季部])?[）)]|season(\d+))$/i);
  if (!match) return { base: text, season: 1, explicit: false };
  const value = match[2] || match[3] || match[4];
  let season = Number(value);
  if (!Number.isFinite(season)) {
    const digits = {零:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
    let n = 0, digit = 0;
    for (const char of value) {
      if (char === '十' || char === '百') { n += (digit || 1) * (char === '十' ? 10 : 100); digit = 0; }
      else digit = digits[char] || 0;
    }
    season = /[十百]/.test(value) ? n + digit : Number([...value].map(char => digits[char]).join(''));
  }
  // Bare bracket numbers can be years or other title metadata; accept only modest season numbers.
  if (match[3] && season > 99) return { base: text, season: 1, explicit: false };
  if (!Number.isSafeInteger(season) || season < 1) return { base: text, season: 1, explicit: false, invalid: true };
  return { base: match[1], season, explicit: true };
}

function sourceOf(id) {
  if (/^\d{6,30}$/.test(id)) return 'hongguo';
  if (/^xifan:[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/.test(id)) return 'xifan';
  if (/^hema:\d+$/.test(id)) return 'hema';
  return null;
}

// shortcut: independent sequels have no authoritative relation; only exact base titles with higher explicit seasons qualify.
function findSequels(series, candidates, afterSeason = 0) {
  const current = seasonTitle(series.series_title);
  const source = sourceOf(String(series.series_id));
  if (!current.base || current.invalid || !source) return [];
  const seen = new Set([String(series.series_id)]);
  return candidates.filter(candidate => {
    const id = String(candidate.series_id || '');
    const next = seasonTitle(candidate.series_title);
    if (seen.has(id) || sourceOf(id) !== source || !next.explicit || next.invalid || next.base !== current.base || next.season <= Math.max(current.season, afterSeason)) return false;
    seen.add(id);
    return true;
  }).sort((a, b) => seasonTitle(a.series_title).season - seasonTitle(b.series_title).season)
    .slice(0, 10).map(candidate => ({ series_id: String(candidate.series_id), series_title: String(candidate.series_title) }));
}
// ---- 照抄结束 ----

function nextSeasonQueries(base, season) {
  if (!base || !Number.isInteger(season) || season < 2 || season > 99) return [];
  const digits = '零一二三四五六七八九';
  const chinese = season < 10 ? digits[season] : `${season < 20 ? '' : digits[Math.floor(season / 10)]}十${season % 10 ? digits[season % 10] : ''}`;
  return [`${base}第${chinese}季`, `${base}第${season}季`];
}

// One primary search plus at most two supplements; never recursively expand upstream results.
async function searchSeries(keyword, search, knownSeries = [], { afterSeason = 1, deadline = 0 } = {}) {
  const kw = String(keyword || '').trim();
  if (!kw || kw.length > 200) return { success: false, results: [], error: '请输入 1 至 200 字的搜索词' };
  const primary = await search(kw, { fuzzy: true, deadline });
  if (!primary?.success) return primary || { success: false, results: [], error: '搜索暂不可用' };
  const results = [...(primary.results || [])], parsed = seasonTitle(kw);
  let queries = [];
  if (parsed.base && !parsed.invalid && parsed.season <= 99) {
    if (parsed.explicit) {
      if (!results.some(item => normalizeTitle(item.series_title) === normalizeTitle(kw))) queries = [parsed.base];
    } else {
      const seasons = [...results, ...knownSeries].map(item => seasonTitle(item.series_title)).filter(item => item.base === parsed.base && !item.invalid);
      if (seasons.length) {
        const knownSeasons = new Set(seasons.map(item => item.season));
        let nextSeason = afterSeason + 1;
        while (nextSeason <= 99 && knownSeasons.has(nextSeason)) nextSeason++;
        queries = nextSeasonQueries(parsed.base, nextSeason);
      }
    }
  }
  const errors = [];
  // 补充搜索只为找下一季，不能拖住主结果：两个补搜并行跑，且剩余时间不足 8 秒时直接跳过
  // （主搜索本身已慢，再补搜只会让用户等满 20 秒）。
  const supplementBudgetMs = deadline ? deadline - Date.now() : Infinity;
  if (queries.length && supplementBudgetMs >= 8000) {
    const supplementDeadline = deadline ? Math.min(deadline, Date.now() + 4000) : 0;
    const settled = await Promise.allSettled(queries.map(async (query) => {
      const response = await search(query, { fuzzy: false, deadline: supplementDeadline });
      if (!response?.success) throw new Error(response?.error || '来源未返回结果');
      return response.results || [];
    }));
    for (const [index, entry] of settled.entries()) {
      if (entry.status === 'fulfilled') results.push(...entry.value);
      else errors.push(entry.reason?.message || `补充搜索「${queries[index]}」未完成`);
    }
  } else if (queries.length) {
    errors.push('搜索时间预算已用完');
  }
  const supplementError = errors.length ? `补充搜索未完成：${[...new Set(errors)].join('；')}` : '';
  const partialErrors = [primary.error, supplementError].filter(Boolean);
  return { ...primary, results: rankedUnique(results, kw), ...(partialErrors.length ? { partial: true, error: partialErrors.join('；') } : {}) };
}

async function findSeriesSequels(series, localCandidates, search, { localOnly = false, deadline = 0 } = {}) {
  const parsed = seasonTitle(series?.series_title), source = sourceOf(String(series?.series_id || ''));
  if (!source) return { success: false, results: [], error: '此来源暂不支持查找下一季，请按完整剧名搜索。' };
  if (!parsed.base || parsed.invalid || parsed.season > 99) return { success: false, results: [], error: '剧名或季数无法识别，请按完整剧名搜索。' };
  const local = findSequels(series, localCandidates);
  if (localOnly) return { success: true, results: local, candidates: local };
  try {
    const response = await searchSeries(parsed.base, search, [series, ...local], { afterSeason: parsed.season, deadline });
    if (!response?.success) throw new Error(response?.error || '来源搜索失败');
    // Keep the unfiltered candidates so lower seasons in the same family can reuse one search.
    const candidates = [...local, ...(response.results || [])];
    return { success: true, results: findSequels(series, candidates), candidates, ...(response.partial ? { partial: true, error: response.error } : {}) };
  } catch (error) {
    return { success: local.length > 0, results: local, candidates: local, partial: true, error: `联网查找未完成：${error.message}${local.length ? '；已保留本机候选。' : '；可稍后重试。'}` };
  }
}

// 播放 phase 的季末入口：只取“下一季”（季号最小的那个），返回第 1 集续播
// 所需的 series_id；找不到时 found:false，调用方停在当前季末，别乱跳。
async function findNextSeason(series, localCandidates, search, options = {}) {
  const found = await findSeriesSequels(series, localCandidates, search, options);
  if (!found?.success) return { found: false, results: [], error: found?.error || '查找下一季失败' };
  const next = (found.results || [])[0] || null;
  if (!next) return { found: false, results: [], error: '' };
  return {
    found: true,
    nextSeriesId: String(next.series_id),
    nextTitle: String(next.series_title),
    season: seasonTitle(next.series_title).season,
    episodeIndex: 1,
    results: found.results,
    ...(found.partial ? { partial: true, error: found.error } : {}),
  };
}

module.exports = { searchSeries, findSeriesSequels, findNextSeason, seasonTitle, sourceOf, findSequels, nextSeasonQueries };
