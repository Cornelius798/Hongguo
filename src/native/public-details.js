const axios = require('axios');
const { readRouterData, publicMetadata } = require('./catalog');
const SITE = 'https://hongguoduanju.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const cache = new Map();
const pending = new Map();
const count = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;

// Export review limit adapted from jayeeliu's PR #61 (GPL-3.0).
function reviews(value, max = 50) {
  return { total: count(value?.total_count), items: (Array.isArray(value?.reviews) ? value.reviews : [])
    .filter(item => typeof item?.content === 'string' && item.content.trim()).slice(0, max).map(item => {
      const created = count(item.create_time);
      return { author: typeof item.user_name === 'string' ? item.user_name.slice(0, 200) : '',
        avatar: typeof item.user_avatar === 'string' && /^https?:\/\//i.test(item.user_avatar) ? item.user_avatar.slice(0, 4096) : '',
        content: item.content.slice(0, 20000), created_at: created ? created * (created < 1e12 ? 1000 : 1) : null,
        likes: count(item.digg_count), rating: count(item.rating) };
    }) };
}

function parsePublicDetails(html, seriesId, vid = '', options = {}) {
  const router = readRouterData(html);
  const data = Object.values(router.loaderData || {}).find(value => value?.seriesDetail && value.isSuccess !== false);
  if (!data) throw new Error('来源页面未返回公开剧集信息');
  if (String(data.seriesDetail.series_id) !== seriesId) throw new Error('来源页面剧集不匹配');
  if (vid && String(data.vid) !== vid) throw new Error('来源页面分集不匹配');
  const social = data.seriesSocialInfo || {};
  return { success: true, series_id: seriesId, episode_id: vid || null,
    ...publicMetadata(data.seriesDetail),
    description: typeof data.seriesDetail.series_intro === 'string' ? data.seriesDetail.series_intro : '',
    cover: typeof data.seriesDetail.series_cover === 'string' ? data.seriesDetail.series_cover : '',
    rating: count(social.rating), rating_count: count(social.rating_count),
    like_count: count(social.series_like_count), favorite_count: count(social.series_favorite_count),
    reviews: reviews(social.reviews, options.reviewsLimit ?? 50), episode_reviews: vid ? reviews(data.episodeSocialInfo?.reviews, options.reviewsLimit ?? 50) : null,
    episode_like_count: vid ? count(data.episodeSocialInfo?.episode_like_count) : null,
    sourceUrl: vid ? `${SITE}/player/${seriesId}/${vid}` : `${SITE}/detail?series_id=${seriesId}` };
}

async function fetchPublicDetails(seriesId, vid = '', options = {}) {
  seriesId = String(seriesId || '');
  vid = String(vid || '');
  const reviewsLimit = Number.isInteger(options.reviewsLimit) && options.reviewsLimit > 0 ? options.reviewsLimit : 50;
  if (!/^\d{6,30}$/.test(seriesId) || (vid && !/^\d{6,30}$/.test(vid))) return { success: false, error: '仅支持有效的红果剧集和分集编号' };
  const url = vid ? `${SITE}/player/${seriesId}/${vid}` : `${SITE}/detail?series_id=${seriesId}`;
  const cacheKey = `${url}#r${reviewsLimit}`;
  if (cache.get(cacheKey)?.expires > Date.now()) return cache.get(cacheKey).data;
  if (pending.has(cacheKey)) return pending.get(cacheKey);
  const request = (async () => {
    try {
      // 单页抓取（含一次重试）：详情页与播放页走的 CDN 边缘不一定相同，一条挂了另一条可能还活着。
      const attempt = async (pageUrl) => {
        // 镜像在部分网络上一次请求可能超时/限流：重试一次再放弃（封面加载依赖它）。
        let lastError = null;
        for (let i = 0; i <= 1; i++) {
          try {
            // Axios defaults preserve the app's configured proxy; no cookies or account headers are added.
            const response = await axios.get(pageUrl, { timeout: 15000, signal: AbortSignal.timeout(15000),
              maxRedirects: 0, responseType: 'text', maxContentLength: 8 * 1024 * 1024,
              headers: { 'User-Agent': UA, Referer: `${SITE}/` } });
            return { data: parsePublicDetails(response.data, seriesId, vid, { reviewsLimit }) };
          } catch (error) {
            lastError = error;
            const retryable = ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(error.code)
              || Number(error.response?.status) >= 500;
            if (!retryable || i === 1) break;
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
        return { error: lastError };
      };
      const cacheResult = (data) => {
        cache.set(cacheKey, { expires: Date.now() + 30000, data });
        if (cache.size > 64) cache.delete(cache.keys().next().value);
        return data;
      };
      const first = await attempt(url);
      // 详情页成功直接返回；只有详情页整条挂了（取封面时）才换播放页再试一次——
      // 详情页成功但没给封面时不用换：播放页是同一份 seriesDetail，也不会有封面。
      if (first.data) return cacheResult(first.data);
      if (!vid) {
        const second = await attempt(`${SITE}/player/${seriesId}`);
        if (second.data) return cacheResult(second.data);
      }
      const error = first.error;
      if (vid && error.response?.status === 302) {
        try {
          const redirect = new URL(error.response.headers?.location, SITE);
          if (redirect.origin === SITE && !redirect.username && !redirect.password &&
              new RegExp(`^/player/${seriesId}/\\d{6,30}$`).test(redirect.pathname) &&
              redirect.searchParams.get('pc_locked_episode') === vid) {
            return { success: false, sourceUrl: url, source_limited: true,
              code: 'EPISODE_COMMENTS_UNAVAILABLE', error: '官网未开放本集评论，请到红果短剧 App 查看。' };
          }
        } catch (_) {}
      }
      return { success: false, sourceUrl: url, error: ['ECONNABORTED', 'ERR_CANCELED'].includes(error.code)
        ? '公开评论加载超时，请重试' : error.response ? `公开评论加载失败（HTTP ${error.response.status}）` : error.message };
    } finally { pending.delete(cacheKey); }
  })();
  pending.set(cacheKey, request);
  return request;
}

module.exports = { fetchPublicDetails, parsePublicDetails };
