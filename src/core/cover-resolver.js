// SPDX-License-Identifier: GPL-3.0-only
/**
 * 主进程封面解析器（duanju-zero v3.0 封面加固线）。
 *
 * 融合来源（只借鉴思路，不抄代码）：
 *  - smovie `imagecache.go`（GPL-3.0）：磁盘图片缓存——SHA1 文件名、300MB 上限、
 *    LRU 清理到 80%、原子写（.tmp + 改名）、尺寸变体、原地址兜底、退避重试、
 *    可视优先、220ms 淡入（淡入是 UI 层的事，这里只供字节）；
 *  - shortdramabox Aurora `ui.tsx::Cover`（无 LICENSE，思路 only）：封面降级链——
 *    原图 → 无签名 byteimg 模板 → `.heic → .jpeg`，耗尽后纯色占位、绝不留白；
 *    关键事实：官方封面多为带签名、约一个月过期的 `.heic`；
 *  - hongguo-open-player `storeService.js`（AGPL-3.0，思路 only）：封面随剧集记录
 *    一起持久化（本地 JSON），重启不丢；
 *  - hongguoTV `PhoneControlPage.kt`：封面队列（一次一个、懒加载、过期失效、手动重试）；
 *  - duanju-zero 自身 `coverImageModel.mjs`：严格匹配（剧名 + 季号 + 集数全相等才用）、
 *    p3↔p6 换边、excludeUrls、HEIC→JPEG、15 秒镜像封顶、失败短暂缓存。
 *    匹配函数在这里有 CJS 版（主进程是 CommonJS，`coverImageModel.mjs` 是 ESM，
 *    不跨模块复用）；`cover-resolver.test.cjs` 用同一组真值断言两边结果一致，
 *    防止两份实现漂移。
 *
 * 链路（按顺序，任一环节命中即返回；Phase 3 补齐调研 §6.3 的五级）：
 *   1. 磁盘 URL 缓存（userData/covers.json，成功 7 天、失败 15 秒）；
 *   2. 并行：App 标题搜索（严格匹配） + 镜像详情页（按登记 series_id，15 秒封顶）；
 *   2b. 存量封面复活：注册表里记的旧地址即使签名过期，novel-pic id 仍指向
 *       同一张图——无签名 byteimg 模板是同一张图的另一条活路，只依赖
 *       byteimg，不经过任何搜索/详情页；三路取源在用户网络上都慢或不通时，
 *       这是唯一能把死封面救回来的路。只认「本季自己记下的旧地址」派生的
 *       模板，不可能贴错季；落盘前验字节魔数，无效字节不进缓存、不返回；
 *   3. 榜单/推荐流封面（Phase 3 新增）：总榜第 1 页，严格匹配；
 *   4. 兜底：镜像标题搜索（严格匹配，翻页找——多季剧的目标季常在第 2–5 页，
 *      只查第 1 页时第 15/25 季这类永远搜不到）；
 *   5. 官方公开页（Phase 3 新增）：播放页（带第 1 集 vid）与详情页走不同
 *      CDN 边缘；只有调用方给了 firstVid 才走（详情/预解析流程有分集数据）。
 *   每一级都过严格匹配（剧名+季号+集数全等才采用），不匹配就继续降级。
 *   任何一级都没拿到时返回空 cover + 一份排版卡 placeholder（见
 *   cover-placeholder.js），调用方永远有东西可画，绝不留空白卡片。
 *
 * 78 集硬边：基础剧集（7637569673411709976）App 搜索只返回第 49 季（111 集），
 * 严格匹配必然拒绝；唯一可靠来源是按 series_id 的镜像详情页（实测 200、封面在
 * 顶层 `r.cover`）。本模块不为它开特例：详情页一路 + 磁盘持久化就是解法——
 * 第一次可能慢（用户网络上镜像慢），之后 7 天内直接命中缓存，不再走镜像。
 * 错封面比没封面更糟：匹配不上宁可返回空（UI 显示占位图），绝不贴错季封面。
 *
 * 诊断日志与 Phase 1 的 [AppRequest] 格式对齐：同一 logs 目录、同一 JSON 行格式、
 * 同一 7 天保留、同一隐私边界（不记 Cookie/签名/响应正文；URL 只记 host + path）。
 * 标签为 [CoverRequest]，写 `logs/cover-request-YYYY-MM-DD.log`。
 * 写盘任何异常都只返回 false，绝不抛到调用方。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { placeholderFor } = require('./cover-placeholder');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// ---- 常量（数字来源见文件头；不要凭感觉改） ----
const URL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 解析到的封面 URL 缓存 7 天
const URL_FAILURE_TTL_MS = 15 * 1000; // 解析失败短暂缓存 15 秒（与渲染层一致）
const MIRROR_DETAIL_TIMEOUT_MS = 15 * 1000; // 镜像详情页单轮等待上限
const MIRROR_SEARCH_MAX_PAGES = 5; // 镜像搜索兜底最多翻几页（实测：目标季常在第 2–5 页）
const MIRROR_SEARCH_BUDGET_MS = 30 * 1000; // 镜像搜索兜底的独立预算（不与前两路共用 20 秒死线）
const IMAGE_DOWNLOAD_TIMEOUT_MS = 15 * 1000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MIN_IMAGE_BYTES = 1024; // 小于 1KB 的不可能是封面（多为 1x1 埋点图）
const BYTE_CACHE_MAX_BYTES = 300 * 1024 * 1024; // smovie imgDiskMax
const BYTE_CACHE_PRUNE_TO = 0.8; // 清理到上限的 80%
const MEMORY_URL_CACHE_MAX = 360; // smovie imgMemMax（解码图数，此处为 URL 条目数）
const IMAGE_DOWNLOAD_WORKERS = 6;
const IMAGE_RETRY_DELAYS_MS = Object.freeze([2000, 6000, 20000]); // smovie 前三档退避
const LOG_FILE_PREFIX = 'cover-request-';
const LOG_FILE_SUFFIX = '.log';
const LOG_DIR_NAME = 'logs';
const RETENTION_DAYS = 7;
const URL_CACHE_FILE = 'covers.json';
const BYTE_CACHE_DIR = 'covers';
const MAX_URL_CACHE_ENTRIES = 2000; // covers.json 条数上限（Phase 3：写盘时清过期 + 超限丢最旧）

// ---- 可配置（测试注入；生产走 Electron userData） ----
let configuredUserDataDir = '';
let configuredEnabled = null;
let configuredFetchImage = null;

// 内存 URL 缓存：key -> { cover, source, fetchedAt, expiresAt, failed }
const memoryUrlCache = new Map();
// 进行中的 getCover：key -> Promise（同 series 并发去重，hongguoTV 队列思想的轻量版）
const pendingCovers = new Map();
// 进行中的图片下载：url -> Promise
const pendingDownloads = new Map();
// 内存字节缓存索引：url -> localPath（只记最近用的，配合 LRU）
const memoryByteIndex = new Map();
let downloadSlots = IMAGE_DOWNLOAD_WORKERS;

// ---- 埋点计数（Phase 3，内存态，重启清零；cover.stats 可读） ----
// outcome：每次 getCover 的终态；routes：每级取源的尝试结果（与日志里的
// attempts 同源）。failureRate = 新鲜解析（非缓存）里拿不到封面的占比。
const outcomeCounts = { HIT_CACHE: 0, RESOLVED: 0, EMPTY: 0, EMPTY_CACHED: 0 };
const routeCounts = {}; // route -> { ok, noMatch, error }

function recordOutcome(outcome, attemptsList) {
  if (Object.prototype.hasOwnProperty.call(outcomeCounts, outcome)) outcomeCounts[outcome] += 1;
  for (const attempt of Array.isArray(attemptsList) ? attemptsList : []) {
    const slot = (routeCounts[attempt.route] = routeCounts[attempt.route] || { ok: 0, noMatch: 0, error: 0 });
    if (attempt.status === 'ok') slot.ok += 1;
    else if (attempt.status === 'error') slot.error += 1;
    else slot.noMatch += 1;
  }
}

function configure({ userDataDir, enabled, fetchImage } = {}) {
  if (typeof userDataDir === 'string' && userDataDir.trim()) configuredUserDataDir = path.resolve(userDataDir.trim());
  if (typeof enabled === 'boolean') configuredEnabled = enabled;
  if (typeof fetchImage === 'function') configuredFetchImage = fetchImage;
}

function resetConfiguration() {
  configuredUserDataDir = '';
  configuredEnabled = null;
  configuredFetchImage = null;
  memoryUrlCache.clear();
  pendingCovers.clear();
  pendingDownloads.clear();
  memoryByteIndex.clear();
  downloadSlots = IMAGE_DOWNLOAD_WORKERS;
  diskUrlCache = null;
  for (const key of Object.keys(outcomeCounts)) outcomeCounts[key] = 0;
  for (const key of Object.keys(routeCounts)) delete routeCounts[key];
}

function resolveUserDataDir() {
  if (configuredUserDataDir) return configuredUserDataDir;
  const envDir = String(process.env.COVER_CACHE_DIR || '').trim();
  if (envDir) return path.resolve(envDir);
  try {
    const electron = require('electron');
    const app = electron?.app;
    if (app && typeof app.getPath === 'function') {
      const dir = String(app.getPath('userData') || '').trim();
      if (dir) return dir;
    }
  } catch (_) { /* 非 Electron 环境（测试）走配置目录 */ }
  return '';
}

function isEnabled() {
  return configuredEnabled !== false;
}

// ---- 纯函数：匹配与 URL 改写（与 coverImageModel.mjs 同逻辑，见文件头） ----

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

function parseSeasonNumber(title) {
  const text = String(title || '');
  const match = text.match(/第\s*([一二三四五六七八九十零百\d]+)\s*季/)
    || text.match(/(\d+)\s*季/);
  if (!match) return null;
  const num = chineseNumeralToNumber(match[1]);
  return Number.isInteger(num) && num >= 1 && num <= 99 ? num : null;
}

function seasonlessTitle(title) {
  return String(title || '')
    .replace(/第\s*[一二三四五六七八九十零百\d]+\s*季/g, '')
    .replace(/\d+\s*季/g, '')
    .trim();
}

function normalizeTitleBase(title) {
  return String(title || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function toDisplayCover(url) {
  if (typeof url !== 'string') return '';
  if (url.includes('byteimg.com') && url.endsWith('.image')) return `${url.slice(0, -'.image'.length)}.jpeg`;
  return url;
}

function isUsableCover(url) {
  return typeof url === 'string' && /^https:\/\//i.test(url) && !/\.heic($|[?#])/i.test(url);
}

// 同一张图在 byteimg 的两个常用边缘之间换着取：p3 挂了就试 p6，反之亦然。
function alternateCoverHost(url) {
  if (typeof url !== 'string') return '';
  const match = url.match(/^(https:\/\/)(p3|p6)(-novel\.byteimg\.com\/)/i);
  if (!match) return '';
  return `${match[1]}${match[2] === 'p3' ? 'p6' : 'p3'}${match[3]}${url.slice(match[0].length)}`;
}

// 无签名 byteimg 模板（Aurora 的做法）：官方封面签名约一个月过期，签名死后
// 原地址 403；用 novel-pic id 拼无签名模板是同一张图的另一条活路。
function unsignedByteimgTemplate(url) {
  if (typeof url !== 'string') return '';
  const match = url.match(/^https?:\/\/[^/]*byteimg\.com\/novel-pic\/([^~?/#]+)/i);
  if (!match) return '';
  return `https://p3-novel.byteimg.com/novel-pic/${match[1]}~tplv-shrink:640:0.jpeg`;
}

// 按展示尺寸改写 byteimg 模板宽度（卡片 640、详情/大图 1080）；非 byteimg 原样返回。
function sizedCoverUrl(url, size = 'card') {
  if (typeof url !== 'string') return '';
  const width = size === 'large' ? 1080 : 640;
  const match = url.match(/^(https?:\/\/[^/]*byteimg\.com\/novel-pic\/[^~?#]+)~tplv-shrink:\d+:\d+\.(image|jpe?g|png|webp)([?#].*)?$/i);
  if (match) return `${match[1]}~tplv-shrink:${width}:0.jpeg`;
  return url;
}

// 一条封面地址的候选链（按顺序试）：改写后原图 → 无签名模板 → 换边 → 原样。
// 渲染层 CoverImage 的 onError 链与之一致，顺序不要擅自打乱。
function coverCandidates(url, size = 'card') {
  const base = toDisplayCover(url);
  if (!isUsableCover(base)) return [];
  const sized = sizedCoverUrl(base, size);
  const list = [sized];
  const unsigned = unsignedByteimgTemplate(base);
  if (unsigned && unsigned !== sized) list.push(unsigned);
  const alt = alternateCoverHost(sized);
  if (alt && !list.includes(alt)) list.push(alt);
  if (base !== sized && !list.includes(base)) list.push(base);
  return [...new Set(list)].filter(isUsableCover);
}

// 严格匹配：剧名 + 季号 + 集数三者全相等才算匹配；0 个或多个不同封面都算含糊，返回空。
// 绝不放宽——错封面比没封面更糟。
function matchSearchCover(results, { title, episodeCount } = {}) {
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

// ---- 图片字节判定（魔数，不信 Content-Type） ----

function detectImageKind(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'heic'; // HEIC/HEIF：Chromium 解不了
  return '';
}

function isValidCoverBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_IMAGE_BYTES) return false;
  return ['jpg', 'png', 'webp', 'gif'].includes(detectImageKind(buffer));
}

// ---- 磁盘 URL 缓存（covers.json，原子写） ----

let diskUrlCache = null; // { version, entries: { key: entry } }，懒加载

function urlCachePath() {
  const dir = resolveUserDataDir();
  return dir ? path.join(dir, URL_CACHE_FILE) : '';
}

function loadDiskUrlCache() {
  if (diskUrlCache) return diskUrlCache;
  diskUrlCache = { version: 1, entries: {} };
  const file = urlCachePath();
  if (!file) return diskUrlCache;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
      diskUrlCache = { version: 1, entries: raw.entries };
    }
  } catch (_) { /* 损坏/不存在：从空开始，下次写入时覆盖 */ }
  return diskUrlCache;
}

function saveDiskUrlCache() {
  const file = urlCachePath();
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    pruneDiskUrlCache();
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(loadDiskUrlCache()), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

// 写盘时顺带清过期条目（Phase 3，审计小项）；仍超上限时丢最旧的。
// 只清已过期（expiresAt <= now）的，不动有效条目；失败条目 15 秒过期，
// 正常解析失败不会让文件无限长大。
function pruneDiskUrlCache() {
  const cache = loadDiskUrlCache();
  const now = Date.now();
  for (const key of Object.keys(cache.entries)) {
    if (!cache.entries[key] || cache.entries[key].expiresAt <= now) delete cache.entries[key];
  }
  const keys = Object.keys(cache.entries);
  if (keys.length > MAX_URL_CACHE_ENTRIES) {
    keys.sort((a, b) => (cache.entries[a].fetchedAt || 0) - (cache.entries[b].fetchedAt || 0));
    for (const key of keys.slice(0, keys.length - MAX_URL_CACHE_ENTRIES)) delete cache.entries[key];
  }
}

function cacheKeyFor(seriesId, title, episodeCount) {
  const sid = String(seriesId || '');
  if (/^\d{6,30}$/.test(sid)) return `sid:${sid}`;
  const base = normalizeTitleBase(seasonlessTitle(title));
  const count = Number(episodeCount) > 0 ? Math.trunc(Number(episodeCount)) : 0;
  return `title:${base}\u0000${count}`;
}

function readUrlCache(key) {
  const now = Date.now();
  const mem = memoryUrlCache.get(key);
  if (mem && mem.expiresAt > now) return mem;
  if (mem) memoryUrlCache.delete(key);
  const disk = loadDiskUrlCache().entries[key];
  if (disk && disk.expiresAt > now) {
    memoryUrlCache.set(key, disk);
    return disk;
  }
  if (disk) { delete loadDiskUrlCache().entries[key]; saveDiskUrlCache(); }
  return null;
}

function writeUrlCache(key, entry) {
  memoryUrlCache.set(key, entry);
  if (memoryUrlCache.size > MEMORY_URL_CACHE_MAX) memoryUrlCache.delete(memoryUrlCache.keys().next().value);
  loadDiskUrlCache().entries[key] = entry;
  saveDiskUrlCache();
}

function deleteUrlCache(key) {
  memoryUrlCache.delete(key);
  delete loadDiskUrlCache().entries[key];
  saveDiskUrlCache();
}

// ---- 磁盘字节缓存（covers/，SHA1 文件名，smovie 式 LRU） ----

function byteCacheDir() {
  const dir = resolveUserDataDir();
  return dir ? path.join(dir, BYTE_CACHE_DIR) : '';
}

function byteCachePath(url, kind) {
  const dir = byteCacheDir();
  if (!dir) return '';
  const sum = crypto.createHash('sha1').update(url).digest('hex');
  return path.join(dir, `${sum}.${kind || 'jpg'}`);
}

function readByteCache(url) {
  const dir = byteCacheDir();
  if (!dir) return '';
  // 先查内存索引，再扫磁盘（同一 URL 不同后缀只会有一个文件）。
  const mem = memoryByteIndex.get(url);
  if (mem) {
    try {
      const data = fs.readFileSync(mem);
      if (isValidCoverBytes(data)) { fs.utimesSync(mem, new Date(), new Date()); return mem; }
      fs.unlinkSync(mem);
    } catch (_) { memoryByteIndex.delete(url); }
  }
  let found = '';
  try {
    const sum = crypto.createHash('sha1').update(url).digest('hex');
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(sum + '.')) { found = path.join(dir, name); break; }
    }
  } catch (_) { return ''; }
  if (!found) return '';
  try {
    const data = fs.readFileSync(found);
    if (!isValidCoverBytes(data)) { fs.unlinkSync(found); return ''; }
    fs.utimesSync(found, new Date(), new Date());
    memoryByteIndex.set(url, found);
    return found;
  } catch (_) { return ''; }
}

function dirSize(dir) {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try { total += fs.statSync(path.join(dir, name)).size; } catch (_) {}
    }
  } catch (_) {}
  return total;
}

function pruneByteCache() {
  const dir = byteCacheDir();
  if (!dir) return;
  try {
    const total = dirSize(dir);
    if (total <= BYTE_CACHE_MAX_BYTES) return;
    const files = [];
    for (const name of fs.readdirSync(dir)) {
      try {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isFile()) files.push({ path: p, size: st.size, mtime: st.mtimeMs });
      } catch (_) {}
    }
    files.sort((a, b) => a.mtime - b.mtime);
    let remaining = total;
    for (const f of files) {
      if (remaining <= BYTE_CACHE_MAX_BYTES * BYTE_CACHE_PRUNE_TO) break;
      try { fs.unlinkSync(f.path); remaining -= f.size; } catch (_) {}
    }
  } catch (_) {}
}

function writeByteCache(url, buffer) {
  const kind = detectImageKind(buffer);
  if (!['jpg', 'png', 'webp', 'gif'].includes(kind)) return '';
  const dir = byteCacheDir();
  if (!dir) return '';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = byteCachePath(url, kind);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, target);
    fs.utimesSync(target, new Date(), new Date());
    memoryByteIndex.set(url, target);
    if (memoryByteIndex.size > MEMORY_URL_CACHE_MAX) memoryByteIndex.delete(memoryByteIndex.keys().next().value);
    pruneByteCache();
    return target;
  } catch (_) {
    return '';
  }
}

function getCoverCacheStats() {
  const dir = byteCacheDir();
  let byteFiles = 0;
  let byteBytes = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) { byteFiles += 1; byteBytes += st.size; }
      } catch (_) {}
    }
  } catch (_) {}
  // 失败率 = 新鲜解析（非缓存命中）里拿不到封面的占比；缓存命中不计入
  // 分母（命中缓存说明之前已解析成功）。0 请求时为 0，不造假分母。
  const fresh = outcomeCounts.RESOLVED + outcomeCounts.EMPTY;
  const routes = {};
  for (const [route, counts] of Object.entries(routeCounts)) routes[route] = { ...counts };
  return {
    urlEntries: Object.keys(loadDiskUrlCache().entries).length,
    byteFiles,
    byteBytes,
    byteCapBytes: BYTE_CACHE_MAX_BYTES,
    requests: outcomeCounts.HIT_CACHE + outcomeCounts.RESOLVED + outcomeCounts.EMPTY + outcomeCounts.EMPTY_CACHED,
    cacheHits: outcomeCounts.HIT_CACHE + outcomeCounts.EMPTY_CACHED,
    resolved: outcomeCounts.RESOLVED,
    empty: outcomeCounts.EMPTY,
    failureRate: fresh ? outcomeCounts.EMPTY / fresh : 0,
    routes,
  };
}

function clearCoverCache() {
  memoryUrlCache.clear();
  memoryByteIndex.clear();
  diskUrlCache = { version: 1, entries: {} };
  saveDiskUrlCache();
  const dir = byteCacheDir();
  if (dir) {
    try {
      for (const name of fs.readdirSync(dir)) {
        try { fs.unlinkSync(path.join(dir, name)); } catch (_) {}
      }
    } catch (_) {}
  }
}

// ---- 诊断日志（格式对齐 Phase 1 [AppRequest]，标签 [CoverRequest]） ----

function coverLogPath() {
  const dir = resolveUserDataDir();
  if (!dir) return '';
  const day = new Date().toISOString().slice(0, 10);
  return path.join(dir, LOG_DIR_NAME, `${LOG_FILE_PREFIX}${day}${LOG_FILE_SUFFIX}`);
}

function pruneCoverLogs() {
  const dir = resolveUserDataDir();
  if (!dir) return;
  try {
    const logDir = path.join(dir, LOG_DIR_NAME);
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(logDir)) {
      if (!name.startsWith(LOG_FILE_PREFIX) || !name.endsWith(LOG_FILE_SUFFIX)) continue;
      try {
        const p = path.join(logDir, name);
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (_) {}
    }
  } catch (_) {}
}

let lastCoverLogPruneAt = 0;

function logCoverRequest(entry) {
  if (!isEnabled()) return false;
  try {
    const file = coverLogPath();
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = `${new Date().toISOString()} [CoverRequest] ${JSON.stringify(entry)}\n`;
    fs.appendFileSync(file, line, 'utf8');
    const now = Date.now();
    if (now - lastCoverLogPruneAt > 60 * 60 * 1000) { lastCoverLogPruneAt = now; pruneCoverLogs(); }
    return true;
  } catch (_) {
    return false;
  }
}

// URL 只记 host + path，不记 query（query 里可能有签名参数）。
function loggableUrl(url) {
  try {
    const parsed = new URL(url);
    return { host: parsed.hostname, path: parsed.pathname };
  } catch (_) {
    return { host: '', path: '' };
  }
}

// ---- 取源（默认走现有原生模块；测试可注入） ----

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultFetchImage(url) {
  if (configuredFetchImage) return configuredFetchImage(url);
  const axios = require('axios');
  const response = await axios.get(url, {
    timeout: IMAGE_DOWNLOAD_TIMEOUT_MS,
    signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
    responseType: 'arraybuffer',
    maxContentLength: MAX_IMAGE_BYTES,
    maxRedirects: 5,
    headers: { 'User-Agent': UA, Referer: 'https://hongguoduanju.com/' },
  });
  const buffer = Buffer.from(response.data);
  if (!isValidCoverBytes(buffer)) throw Object.assign(new Error('图片内容不是可用封面'), { code: 'INVALID_IMAGE' });
  return buffer;
}

async function downloadCoverBytes(url, size = 'card') {
  const candidates = coverCandidates(url, size);
  if (!candidates.length) return { localFile: '', bytes: 0, tried: 0 };
  for (const candidate of candidates) {
    if (pendingDownloads.has(candidate)) {
      try {
        const hit = await pendingDownloads.get(candidate);
        if (hit) return { localFile: hit, bytes: 0, tried: 1 };
      } catch (_) { /* 掉到下一候选 */ }
      continue;
    }
    const cached = readByteCache(candidate);
    if (cached) return { localFile: cached, bytes: 0, tried: 1 };
    const job = (async () => {
      while (downloadSlots <= 0) await delay(50);
      downloadSlots -= 1;
      try {
        let lastError = null;
        for (let attempt = 0; attempt <= IMAGE_RETRY_DELAYS_MS.length; attempt++) {
          try {
            const buffer = await defaultFetchImage(candidate);
            const local = writeByteCache(candidate, buffer);
            return local || '';
          } catch (error) {
            lastError = error;
            if (attempt < IMAGE_RETRY_DELAYS_MS.length) await delay(IMAGE_RETRY_DELAYS_MS[attempt]);
          }
        }
        throw lastError || new Error('图片下载失败');
      } finally {
        downloadSlots += 1;
      }
    })();
    pendingDownloads.set(candidate, job);
    try {
      const local = await job;
      if (local) return { localFile: local, bytes: 0, tried: 1 };
    } catch (_) { /* 试下一候选 */ } finally {
      if (pendingDownloads.get(candidate) === job) pendingDownloads.delete(candidate);
    }
  }
  return { localFile: '', bytes: 0, tried: candidates.length };
}

async function reviveStoredCover(storedCover, size, excluded) {
  const template = unsignedByteimgTemplate(storedCover);
  if (!template) return null;
  const sized = sizedCoverUrl(template, size);
  const candidates = [];
  for (const url of [sized, template]) if (url && !candidates.includes(url)) candidates.push(url);
  const alt = alternateCoverHost(sized);
  if (alt && !candidates.includes(alt)) candidates.push(alt);
  for (const candidate of candidates) {
    if (excluded.has(candidate)) continue;
    const cached = readByteCache(candidate);
    if (cached) return { cover: candidate, source: 'stored-cover' };
    try {
      // 单次拉取、不退避重试：复活只是兜底，慢/挂了就让后面的镜像搜索接手。
      const buffer = await defaultFetchImage(candidate);
      const local = writeByteCache(candidate, buffer);
      if (local) return { cover: candidate, source: 'stored-cover' };
    } catch (_) { /* 试下一候选 */ }
  }
  return null;
}

async function resolveViaAppSearch(title, episodeCount, { searchApp, deadline } = {}) {
  const fetch = typeof searchApp === 'function'
    ? searchApp
    : (kw, opts) => require('./hongguo-app-search').searchApp(kw, opts);
  const response = await fetch(String(title), { page: 1, deadline: deadline || Date.now() + 8000 });
  const cover = matchSearchCover(response?.results || [], { title, episodeCount });
  return cover ? { cover, source: 'app-search' } : null;
}

async function resolveViaMirrorDetail(seriesId, { getPublicDetails } = {}) {
  const fetch = typeof getPublicDetails === 'function'
    ? getPublicDetails
    : (sid) => require('./public-details').fetchPublicDetails(sid, '');
  const data = await fetch(String(seriesId));
  if (data?.success === false) throw new Error(data?.error || '镜像详情页未返回封面');
  const cover = toDisplayCover(data?.cover || '');
  if (!isUsableCover(cover)) return null;
  return { cover, source: 'mirror-detail' };
}

async function resolveViaMirrorSearch(title, episodeCount, { searchHongguo, deadline } = {}) {
  const fetch = typeof searchHongguo === 'function'
    ? searchHongguo
    : (kw, opts) => require('./hongguo-search').searchHongguo(kw, opts);
  // 镜像搜索一页只回 10 条：多季剧的目标季常在第 2–5 页（实测：第 15 季在
  // 第 4 页、第 25 季在第 5 页、第 26 季在第 3 页），只查第 1 页时这些季
  // 永远匹配不上。逐页翻、每页都做严格匹配，命中即停；无更多页即停。
  for (let page = 1; page <= MIRROR_SEARCH_MAX_PAGES; page++) {
    const response = await fetch(String(title), { page, deadline });
    const cover = matchSearchCover(response?.results || [], { title, episodeCount });
    if (cover) return { cover, source: 'mirror-search' };
    if (!response?.hasMore) break;
  }
  return null;
}

// 榜单/推荐流封面（Phase 3，调研 §6.3 第 3 级）：总榜第 1 页，严格匹配。
// 只查第 1 页：榜单页本身有 10 秒单页超时，再翻页会把 getCover 的总耗时
// 推过服务 60 秒动作超时；深季目标不在榜首时由后面的镜像搜索翻页兜底。
async function resolveViaRanking(title, episodeCount, { browseRanking } = {}) {
  const fetch = typeof browseRanking === 'function'
    ? browseRanking
    : (category, page) => require('./catalog').browseList({ category, page });
  const response = await fetch('hot-drama', 1);
  if (!response?.success) return null;
  const cover = matchSearchCover(response?.results || [], { title, episodeCount });
  return cover ? { cover, source: 'ranking' } : null;
}

// 官方公开页（Phase 3，调研 §6.3 第 5 级）：播放页（带第 1 集 vid）。
// 与详情页（mirror-detail 那路）是同一份 seriesDetail，但播放页 URL 与
// 详情页走不同 CDN 边缘，详情页整条挂时播放页可能还活着；只在调用方给了
// firstVid 时走（详情/预解析流程有分集数据，剧库冷启动没有）。
async function resolveViaPublicPage(seriesId, firstVid, { getPublicPlayerPage } = {}) {
  const fetch = typeof getPublicPlayerPage === 'function'
    ? getPublicPlayerPage
    : (sid, vid) => require('./public-details').fetchPublicDetails(sid, vid);
  const data = await fetch(String(seriesId), String(firstVid));
  if (data?.success === false) throw new Error(data?.error || '公开页未返回封面');
  const cover = toDisplayCover(data?.cover || '');
  if (!isUsableCover(cover)) return null;
  return { cover, source: 'public-page' };
}

// 并行取封面：返回第一个非空结果；全部为空才返回 null。
// 某一路失败不影响其它路；仍在跑的路不被取消（成功结果进缓存供下次用）。
async function firstNonEmpty(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (!list.length) return null;
  let settled = 0;
  return new Promise((resolve) => {
    let done = false;
    const settleEmpty = () => {
      settled += 1;
      if (!done && settled >= list.length) { done = true; resolve(null); }
    };
    for (const job of list) {
      Promise.resolve(job).then((value) => {
        if (done) return;
        if (value) { done = true; resolve(value); return; }
        settleEmpty();
      }, settleEmpty);
    }
  });
}

// ---- 主入口 ----

/**
 * 取一张剧集封面（主进程 API，Phase 2 的 UI 只调这个）。
 *
 * @param {string} seriesId 登记的 series_id（可为空字符串，此时只走标题搜索）
 * @param {object} options
 * @param {string} [options.title] 完整剧名（含季号，如“…第十七季”；78 集基础剧无季号）
 * @param {number} [options.episodeCount] 集数（严格匹配用）
 * @param {string} [options.size] 'card'（640）或 'large'（1080）
 * @param {string[]} [options.excludeUrls] 已知加载失败的地址（图片 onError 记下来的）
 * @param {string} [options.storedCover] 注册表里记的存量封面地址（可为空；死地址也传，
 *   复活步骤只从它派生无签名模板，不会拿它当封面直接返回）
 * @param {string} [options.firstVid] 第 1 集的 vid（详情/预解析流程有；公开页那级用）
 * @param {function} [options.searchApp] 注入的 App 搜索（测试用）
 * @param {function} [options.getPublicDetails] 注入的镜像详情页（测试用）
 * @param {function} [options.searchHongguo] 注入的镜像搜索（测试用）
 * @param {function} [options.browseRanking] 注入的榜单（测试用）
 * @param {function} [options.getPublicPlayerPage] 注入的公开页（测试用）
 * @returns {Promise<{cover: string, localFile: string, source: string, fromCache: boolean,
 *   placeholder: object}>}
 *   cover：可直接给 <img src> 的地址（本地 file:// 优先，否则远端 https；
 *   空字符串 = 没拿到，UI 显示 placeholder 排版卡，绝不空白）；localFile：磁盘字节缓存路径（无则 ''）；
 *   source：'cache' | 'app-search' | 'mirror-detail' | 'stored-cover' | 'ranking' |
 *   'mirror-search' | 'public-page' | ''；
 *   fromCache：是否命中磁盘 URL 缓存；placeholder：排版卡数据（总有，见 cover-placeholder.js）。
 */
async function getCover(seriesId, options = {}) {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const sid = String(seriesId || '');
  const title = String(options?.title || '').trim();
  const episodeCount = Number(options?.episodeCount) > 0 ? Math.trunc(Number(options.episodeCount)) : 0;
  const size = options?.size === 'large' ? 'large' : 'card';
  const storedCover = typeof options?.storedCover === 'string' ? options.storedCover.trim() : '';
  const firstVid = /^\d{6,30}$/.test(String(options?.firstVid || '')) ? String(options.firstVid) : '';
  const placeholder = placeholderFor({ title: title || sid, seriesId: sid });
  const excluded = new Set((Array.isArray(options?.excludeUrls) ? options.excludeUrls : [options?.excludeUrls])
    .filter((item) => typeof item === 'string' && item));
  const attempts = [];
  const log = (outcome, route, extra = {}) => {
    recordOutcome(outcome, attempts);
    logCoverRequest({
      request_id: requestId,
      series_id: sid || null,
      title: title ? title.slice(0, 80) : null,
      episode_count: episodeCount || null,
      route,
      outcome,
      elapsed_ms: Date.now() - startedAt,
      from_cache: !!extra.fromCache,
      response_bytes: extra.responseBytes || 0,
      attempts,
      ...extra.extra,
    });
  };
  const key = cacheKeyFor(sid, title, episodeCount);
  const finish = async (cover, source, fromCache) => {
    // 字节缓存：已落盘的直接给本地地址；没落盘的后台下载、不阻塞返回。
    let localFile = '';
    let responseBytes = 0;
    if (cover) {
      const sized = sizedCoverUrl(cover, size);
      const cached = readByteCache(sized) || readByteCache(cover);
      if (cached) {
        localFile = cached;
      } else {
        downloadCoverBytes(cover, size).then((r) => {
          if (r.localFile) memoryByteIndex.set(sized, r.localFile);
        }).catch(() => {});
      }
      if (localFile) responseBytes = 0;
    }
    const result = {
      cover: localFile ? pathToFileURL(localFile).href : (cover || ''),
      localFile,
      source: source || '',
      fromCache: !!fromCache,
      placeholder,
    };
    log(fromCache ? 'HIT_CACHE' : 'RESOLVED', source || 'none', { fromCache, responseBytes });
    return result;
  };

  if (pendingCovers.has(key)) return pendingCovers.get(key);
  const job = (async () => {
    // 1. 磁盘 URL 缓存（7 天内直接命中；失败记录 15 秒内不再重复解析）。
    const hit = readUrlCache(key);
    if (hit && hit.cover && !excluded.has(hit.cover)) return finish(hit.cover, 'cache', true);
    if (hit && !hit.cover) {
      log('EMPTY_CACHED', 'cache', { fromCache: true });
      return { cover: '', localFile: '', source: '', fromCache: true, placeholder };
    }

    // 2. 并行：App 标题搜索（快、可靠）+ 镜像详情页（按 series_id，15 秒封顶）。
    //    78 集就靠详情页这一路：App 搜索只会返回第 49 季，严格匹配必然拒绝。
    const jobs = [];
    const deadline = Date.now() + 20000;
    if (title) {
      jobs.push((async () => {
        const t0 = Date.now();
        try {
          const r = await resolveViaAppSearch(title, episodeCount, { searchApp: options?.searchApp, deadline });
          attempts.push({ route: 'app-search', status: r ? 'ok' : 'no-match', elapsed_ms: Date.now() - t0 });
          return r;
        } catch (error) {
          attempts.push({ route: 'app-search', status: 'error', elapsed_ms: Date.now() - t0, error: error?.code || 'ERROR' });
          return null;
        }
      })());
    }
    if (/^\d{6,30}$/.test(sid)) {
      const detail = (async () => {
        const t0 = Date.now();
        try {
          const r = await resolveViaMirrorDetail(sid, { getPublicDetails: options?.getPublicDetails });
          attempts.push({ route: 'mirror-detail', status: r ? 'ok' : 'no-cover', elapsed_ms: Date.now() - t0 });
          return r;
        } catch (error) {
          attempts.push({ route: 'mirror-detail', status: 'error', elapsed_ms: Date.now() - t0, error: error?.code || 'ERROR' });
          return null;
        }
      })();
      jobs.push(Promise.race([detail, delay(MIRROR_DETAIL_TIMEOUT_MS).then(() => null)]));
    }
    let resolved = await firstNonEmpty(jobs);

    // 2b. 存量封面复活（见链路说明）：前两路都空、且本季记有旧地址时才走；
    // 新鲜的 App/详情页结果优先，复活只是「三路取源都不通」时的救生筏。
    if (!resolved && storedCover) {
      const t0 = Date.now();
      try {
        const revived = await reviveStoredCover(storedCover, size, excluded);
        attempts.push({ route: 'stored-cover', status: revived ? 'ok' : 'no-match', elapsed_ms: Date.now() - t0 });
        if (revived) resolved = revived;
      } catch (error) {
        attempts.push({ route: 'stored-cover', status: 'error', elapsed_ms: Date.now() - t0, error: error?.code || 'ERROR' });
      }
    }

    // 3. 兜底：镜像标题搜索（严格匹配；翻页找，最慢，只在前几路都空时走）。
    //    用独立预算：前两路已把 20 秒死线烧完时，兜底不应一进来就超时。
    if (!resolved && title) {
      const t0 = Date.now();
      try {
        resolved = await resolveViaMirrorSearch(title, episodeCount, { searchHongguo: options?.searchHongguo, deadline: Date.now() + MIRROR_SEARCH_BUDGET_MS });
        attempts.push({ route: 'mirror-search', status: resolved ? 'ok' : 'no-match', elapsed_ms: Date.now() - t0 });
      } catch (error) {
        attempts.push({ route: 'mirror-search', status: 'error', elapsed_ms: Date.now() - t0, error: error?.code || 'ERROR' });
      }
    }

    // 4. 榜单/推荐流封面（Phase 3）：总榜第 1 页，严格匹配；不在榜首就继续降级。
    //    顺序说明：调研 §6.3 列的是“榜单→镜像”，但这里把榜单放在镜像搜索
    //    之后——镜像搜索是深季兜底的已验证主路（30 秒预算），榜单页单页
    //    就要 10 秒超时；榜单在前会把镜像搜索推出服务 60 秒动作超时，
    //    得不偿失。榜单与公开页是尾部 rung，前面的主路走完才轮到它们。
    if (!resolved && title) {
      const t0 = Date.now();
      try {
        resolved = await resolveViaRanking(title, episodeCount, { browseRanking: options?.browseRanking });
        attempts.push({ route: 'ranking', status: resolved ? 'ok' : 'no-match', elapsed_ms: Date.now() - t0 });
      } catch (error) {
        attempts.push({ route: 'ranking', status: 'error', elapsed_ms: Date.now() - t0, error: error?.code || 'ERROR' });
      }
    }

    // 5. 官方公开页（Phase 3）：播放页（带第 1 集 vid）；没给 firstVid 不走。
    if (!resolved && /^\d{6,30}$/.test(sid) && firstVid) {
      const t0 = Date.now();
      try {
        resolved = await resolveViaPublicPage(sid, firstVid, { getPublicPlayerPage: options?.getPublicPlayerPage });
        attempts.push({ route: 'public-page', status: resolved ? 'ok' : 'no-match', elapsed_ms: Date.now() - t0 });
      } catch (error) {
        attempts.push({ route: 'public-page', status: 'error', elapsed_ms: Date.now() - t0, error: error?.code || 'ERROR' });
      }
    }

    if (!resolved) {
      writeUrlCache(key, { cover: '', source: '', fetchedAt: Date.now(), expiresAt: Date.now() + URL_FAILURE_TTL_MS });
      log('EMPTY', 'none');
      return { cover: '', localFile: '', source: '', fromCache: false, placeholder };
    }
    // 排除已知死地址：详情页又给了同一条时换边再试，两边都死过才认输。
    let cover = resolved.cover;
    if (excluded.has(cover)) {
      const alt = alternateCoverHost(cover) || unsignedByteimgTemplate(cover);
      if (alt && !excluded.has(alt)) {
        cover = alt;
      } else {
        writeUrlCache(key, { cover: '', source: '', fetchedAt: Date.now(), expiresAt: Date.now() + URL_FAILURE_TTL_MS });
        log('EMPTY', resolved.source);
        return { cover: '', localFile: '', source: '', fromCache: false, placeholder };
      }
    }
    writeUrlCache(key, { cover, source: resolved.source, fetchedAt: Date.now(), expiresAt: Date.now() + URL_CACHE_TTL_MS });
    return finish(cover, resolved.source, false);
  })();
  pendingCovers.set(key, job);
  try { return await job; }
  finally { if (pendingCovers.get(key) === job) pendingCovers.delete(key); }
}

// file:// 地址反查回源 https 地址（Phase 3，审计小项）。
// 字节缓存文件名是 SHA1(源 URL)，不可逆；反查分两路：
//   1. 内存索引 memoryByteIndex（url -> localPath），最近用过的都在；
//   2. 磁盘 URL 缓存里的每个已记地址：算它各候选 URL 的 SHA1，看 covers/
//      里有没有同名文件。找不到时返回 ''（调用方再按文件本身处理）。
function reverseLookupFileUrl(fileUrl) {
  let localPath = '';
  try { localPath = fileURLToPath(fileUrl); } catch (_) { return ''; }
  if (!localPath) return '';
  const target = path.resolve(localPath);
  for (const [candidate, cached] of memoryByteIndex) {
    if (path.resolve(cached) === target) return candidate;
  }
  let names = [];
  try { names = fs.readdirSync(byteCacheDir()); } catch (_) { return ''; }
  if (!names.length) return '';
  const entries = loadDiskUrlCache().entries;
  for (const key of Object.keys(entries)) {
    const cover = entries[key]?.cover;
    if (!cover) continue;
    for (const candidate of coverCandidates(cover)) {
      const sum = crypto.createHash('sha1').update(candidate).digest('hex');
      const hit = names.find((name) => name.startsWith(`${sum}.`));
      if (hit && path.resolve(path.join(byteCacheDir(), hit)) === target) return candidate;
    }
  }
  return '';
}

// 渲染层图片 onError 回调用：把一条死地址逐出，下次重新解析（不拿缓存里的死地址）。
// Phase 3：file:// 地址先反查回源 https 再逐出；反查不到时直接删该文件本身
//（调用方既已判定它死了），并照常逐出本 series 的 URL 缓存条目。
function evictCover(seriesId, url, options = {}) {
  const sid = String(seriesId || '');
  const title = String(options?.title || '').trim();
  const episodeCount = Number(options?.episodeCount) > 0 ? Math.trunc(Number(options.episodeCount)) : 0;
  const key = cacheKeyFor(sid, title, episodeCount);
  let targetUrl = typeof url === 'string' ? url : '';
  let evictedFile = '';
  if (targetUrl.startsWith('file://')) {
    const source = reverseLookupFileUrl(targetUrl);
    if (source) {
      targetUrl = source;
    } else {
      // 反查不到：文件本身就是死的，直接删；URL 缓存按 key 逐出（见下）。
      try {
        evictedFile = fileURLToPath(targetUrl);
        fs.unlinkSync(evictedFile);
      } catch (_) { evictedFile = ''; }
      targetUrl = '';
    }
  }
  const hit = readUrlCache(key);
  // 反查回来的可能是尺寸改写后的变体（sizedCoverUrl），与原 cover 比对时
  // 用候选链判等，不只比字符串相等。
  const coversHit = (entryCover) => entryCover === targetUrl
    || (targetUrl && coverCandidates(entryCover).includes(targetUrl));
  if (hit && (!targetUrl || coversHit(hit.cover))) deleteUrlCache(key);
  if (!hit && targetUrl) {
    // key 没对上（调用方没传全 title/集数）时按地址扫一遍磁盘缓存。
    for (const k of Object.keys(loadDiskUrlCache().entries)) {
      if (coversHit(loadDiskUrlCache().entries[k]?.cover)) { deleteUrlCache(k); break; }
    }
  }
  if (targetUrl) {
    for (const candidate of coverCandidates(targetUrl)) {
      const local = readByteCache(candidate);
      if (local) {
        try { fs.unlinkSync(local); } catch (_) {}
        memoryByteIndex.delete(candidate);
      }
    }
  }
  logCoverRequest({
    request_id: crypto.randomUUID(),
    series_id: sid || null,
    title: title ? title.slice(0, 80) : null,
    episode_count: episodeCount || null,
    route: 'evict',
    outcome: 'EVICTED',
    elapsed_ms: 0,
    from_cache: false,
    response_bytes: 0,
    attempts: [],
    evicted_url: loggableUrl(targetUrl || ''),
    ...(evictedFile ? { evicted_file: true } : {}),
  });
}

module.exports = {
  getCover,
  evictCover,
  clearCoverCache,
  getCoverCacheStats,
  configure,
  resetConfiguration,
  resolveUserDataDir,
  coverCacheKey: cacheKeyFor,
  placeholderFor,
  reverseLookupFileUrl,
  // 纯函数（测试与交叉核对用）：
  parseSeasonNumber,
  seasonlessTitle,
  normalizeTitleBase,
  toDisplayCover,
  isUsableCover,
  alternateCoverHost,
  unsignedByteimgTemplate,
  sizedCoverUrl,
  coverCandidates,
  matchSearchCover,
  detectImageKind,
  isValidCoverBytes,
  // 内部件（测试用）：
  resolveViaAppSearch,
  resolveViaMirrorDetail,
  resolveViaMirrorSearch,
  resolveViaRanking,
  resolveViaPublicPage,
  reviveStoredCover,
  downloadCoverBytes,
  logCoverRequest,
  coverLogPath,
  URL_CACHE_TTL_MS,
  URL_FAILURE_TTL_MS,
  BYTE_CACHE_MAX_BYTES,
  MAX_URL_CACHE_ENTRIES,
};
