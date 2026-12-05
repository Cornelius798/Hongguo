// 封面 IPC 适配层（v3.0 Phase 3）：渲染层调主进程 cover-resolver 的唯一入口。
//
//  - 主进程 cover-resolver 做严格匹配（剧名 + 季号 + 集数三者全相等才用）
//    与镜像详情页兜底，渲染层只传参数、不自己拼匹配逻辑；78 集这类 App
//    搜索给不出正确封面的情况，cover-resolver 的镜像详情页一路会兜底，
//    这里不写任何特例。
//  - 同一 seriesId 的并发请求在渲染层去重一次（海报行滚动时同一剧的多张
//    卡片只发一次 IPC；主进程另有 pendingCovers 去重，这里是第二层）。
//    去重键含 title / episodeCount / size / 排除集：逐出死地址后的
//    重抓（排除集变了）不会被旧的在途请求合并掉。
//  - electronAPI.getCover 不可用时（非 Electron 预览环境）返回 ''，
//    调用方再走旧的 coverImageModel.mjs 兜底；该文件保留，不删。
//  - 所有入口永不抛错：IPC 失败只返回 '' / false，由调用方显示占位图。
import { toDisplayCover, isUsableCover, evictMirrorCover } from './coverImageModel.mjs';

// 进行中的 IPC 请求：去重键 -> Promise<封面地址>（settled 后即删）。
const pendingCoverRequests = new Map();

function getIpc() {
  if (typeof window !== 'undefined' && window.electronAPI) return window.electronAPI;
  if (typeof globalThis !== 'undefined' && globalThis.electronAPI) return globalThis.electronAPI;
  return null;
}

function normalizeCount(episodeCount) {
  return Number(episodeCount) > 0 ? Math.trunc(Number(episodeCount)) : 0;
}

function normalizeSize(size) {
  return size === 'large' ? 'large' : 'card';
}

function normalizeExcludes(excludeUrls) {
  const list = Array.isArray(excludeUrls) ? excludeUrls : [excludeUrls];
  return [...new Set(list.filter((item) => typeof item === 'string' && item))].sort();
}

// 去重键：与主进程 cacheKeyFor 的区分度一致（数字 series_id 为主；
// title/episodeCount/size/排除集/存量封面不同即视为不同请求）。
export function coverRequestKey(seriesId, { title, episodeCount, size, excludeUrls = [], storedCover = '' } = {}) {
  return [
    String(seriesId || ''),
    String(title || '').trim(),
    normalizeCount(episodeCount),
    normalizeSize(size),
    normalizeExcludes(excludeUrls).join(','),
    String(storedCover || '').trim(),
  ].join('\u0000');
}

// 主进程返回的 cover 可直接给 <img src>：本地 file:// 优先，否则远端 https。
// file:// 同样接受；https 仍走 isUsableCover（HEIC 拒绝）。.image 后缀同旧路
// 一样改写成 .jpeg（主进程已改写过，这里再跑一次是幂等的兜底）。
function isDisplayableCover(url) {
  if (typeof url !== 'string' || !url) return false;
  if (url.startsWith('file://')) return true;
  return isUsableCover(url);
}

export function hasCoverIpc(getCover) {
  const fn = typeof getCover === 'function' ? getCover : getIpc()?.getCover;
  return typeof fn === 'function';
}

// 调主进程 cover-resolver 拿一张封面；拿不到返回 ''（调用方显示占位图）。
// options.getCover 仅测试注入；生产走 window.electronAPI.getCover。
// storedCover 是调用方记的存量封面地址（可为空/已死）：主进程只用它派生
// 无签名 byteimg 模板复活本季封面，绝不拿它当封面直接返回。
export async function requestCoverViaIpc(seriesId, { title, episodeCount, size, excludeUrls = [], storedCover = '', getCover } = {}) {
  const sid = String(seriesId || '');
  if (!sid) return '';
  const fn = typeof getCover === 'function' ? getCover : getIpc()?.getCover;
  if (typeof fn !== 'function') return '';
  const key = coverRequestKey(sid, { title, episodeCount, size, excludeUrls, storedCover });
  const inFlight = pendingCoverRequests.get(key);
  if (inFlight) return inFlight;
  const request = (async () => {
    try {
      const result = await fn(sid, {
        title: String(title || '').trim(),
        episodeCount: normalizeCount(episodeCount),
        size: normalizeSize(size),
        excludeUrls: normalizeExcludes(excludeUrls),
        storedCover: String(storedCover || '').trim(),
      });
      const cover = toDisplayCover(typeof result?.cover === 'string' ? result.cover : '');
      return isDisplayableCover(cover) ? cover : '';
    } catch (_) {
      return '';
    }
  })();
  pendingCoverRequests.set(key, request);
  try {
    return await request;
  } finally {
    if (pendingCoverRequests.get(key) === request) pendingCoverRequests.delete(key);
  }
}

export function clearCoverIpcCache() {
  pendingCoverRequests.clear();
}

// 图片 onError 回调：把一条死地址逐出主进程缓存（URL + 字节缓存）与渲染层
// 旧镜像缓存，下次重解析不再拿它。同一 URL 只逐出一次由调用方的失败集保证，
// 这里只做一次调用、永不抛错。options 里的 title/episodeCount 必须传，
// 主进程 evictCover 靠它们算缓存键（数字 series_id 本身已够，标题键的
// 条目则必须靠它们定位）。
// options.evictCover 仅测试注入；生产走 window.electronAPI.evictCover。
export async function evictCoverViaIpc(seriesId, url, { title, episodeCount, evictCover } = {}) {
  const sid = String(seriesId || '');
  if (!sid || typeof url !== 'string' || !url) return false;
  evictMirrorCover(sid, url);
  const fn = typeof evictCover === 'function' ? evictCover : getIpc()?.evictCover;
  if (typeof fn !== 'function') return false;
  try {
    await fn(sid, url, {
      title: String(title || '').trim(),
      episodeCount: normalizeCount(episodeCount),
    });
    return true;
  } catch (_) {
    return false;
  }
}
