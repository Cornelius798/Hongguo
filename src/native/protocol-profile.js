// SPDX-License-Identifier: GPL-3.0-only
// Protocol profile hot-fix (v3.0 Phase 3, item 2-3).
// Idea ported from smovie `profile_default.json` + `cmd/sign-profile`;
// implementation is original, Node crypto only, no new dependencies.
//
// What this module is: a signed, hot-updatable JSON policy for the Hongguo
// playback wire protocol (route order, API addresses, UAs, Medusa v5
// constants, device-registration constants, codec negotiation). The active
// profile starts as the built-in baseline (`profile_default.json`, shipped
// in the package) and can later be replaced by a newer profile — but ONLY
// after Ed25519 verification against the pinned public key below.
//
// Red lines (do not weaken):
//  - No remote URL lives in this module. There is no fetch, no http client
//    and no default pull address here on purpose: the publish location
//    (private repo vs dl.durex.ccwu.cc) is still undecided, and a profile
//    pulled from someone else's repo would be the remote-source control
//    point the user removed on 2026-12-04, re-invited. The future fetch
//    code (startup pull + Settings manual check) must live OUTSIDE this
//    module and must call `activateProfile()` — it must never activate
//    anything that did not pass `verifyProfile()`.
//  - No unsigned content is ever activated. A failed verification keeps
//    the last good profile in memory and on disk; activation never throws
//    for bad input and never blocks startup.
//  - Even a correctly signed profile cannot redirect traffic to arbitrary
//    hosts: every URL/domain in the profile must fall inside the hardcoded
//    allowlists in `validateProfile()` (fqnovel/snssdk/hongguoduanju for
//    API traffic, the three *vod hosts for media, plus the single
//    user-approved djapi host). Rotating subdomains/paths is fine; a new
//    host family needs a code change, not just a new signature.
//
// Keys:
//  - The public key below (`EMBEDDED_PUBLIC_KEY_BASE64`) ships with the
//    package. Its SHA-256 fingerprint is `PUBLIC_KEY_FINGERPRINT`.
//  - The private key is held ONLY by the user, at
//    `~/workspace/scratch/duanju-zero-profile-key.pem` (0600, outside the
//    repo). It must NEVER be committed, pasted into chat/logs, or embedded
//    in any shipped file. Sign a new profile with
//    `node scripts/sign-profile.cjs --key <private-key.pem> <profile.json>`.
//  - Key rotation (if ever needed) means shipping a new build with a new
//    embedded public key; there is no in-profile key override, by design.
//
// Deliberately NOT profile-controlled (compiled-in, see the cited files):
//  - Medusa v5 signing internals (`MAGIC`, `SIGN_KEY`, sbox) in
//    `playback-v5.js`: putting signing keys in a hot-fixable profile would
//    turn the profile into a signing-key distribution channel. Only the
//    rotatable parameters (license, sdk version/code, env version, field21,
//    state JSON) are in the profile.
//  - The older v3-era signing constants in `app-source.js` line ~244
//    (license 1588093228, sdk v04.06.04): a different signing path, not
//    part of the v5 profile. If that path is ever profiled, it gets its
//    own section — do not reuse `medusa_v5` for it.
//
// Wiring points (NOT done here — waiting on the publish-location decision):
//  - Startup pull: `main.js` should call `initProtocolProfile()` once,
//    then (when a pull location exists) fetch profile + `.sig` bytes and
//    call `activateProfile(profileBytes, sigBytes)`. Until then, `init`
//    alone gives you baseline-then-verified-cache.
//  - Settings page: `getStatus()` for display; `restoreBaseline()` for
//    the "restore baseline" button; `activateProfile()` for a manual
//    "check for update" once a location exists.
//  - Consumers (later): `getActiveProfile().profile.playback.route_order`
//    feeds `source-order.js`; `medusa_v5` / `register` / `device_query`
//    feed `app-source.js` / `playback-v5.js` / `playback-device.js`.
//    No consumer is wired in this change.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SOURCE_IDS } = require('./source-order');

const SCHEMA_VERSION = 1;
const MAX_PROFILE_BYTES = 256 * 1024; // 256 KiB, same bound as smovie
const PROFILE_FILENAME = 'protocol-profile.json';
const SIGNATURE_FILENAME = 'protocol-profile.json.sig';
const BASELINE_FILENAME = 'profile_default.json';

// Pinned Ed25519 public key (base64 of the 32-byte raw key), shipped with
// the package. Fingerprint: SHA-256 of the raw key bytes, hex.
const EMBEDDED_PUBLIC_KEY_BASE64 = 'puYVZJFyIEuJN/DtX8er/ZQnvl24CcwORQvH2cTpr9g=';
const PUBLIC_KEY_FINGERPRINT = '95b393fc0623feee0672e8dfaa7e6190c8eb89a652cae48a567fa1a95d33d0ad';

// Host families a profile may point API / media / catalog traffic at.
// A signed profile may rotate subdomains and paths inside these families,
// but never introduce a new family (see header comment).
const TRUSTED_API_SUFFIXES = Object.freeze(['fqnovel.com', 'snssdk.com']);
const TRUSTED_CATALOG_SUFFIXES = Object.freeze(['hongguoduanju.com']);
const TRUSTED_MEDIA_SUFFIXES = Object.freeze(['qznovelvod.com', 'fqnovelvod.com', 'douyinvod.com']);
const TRUSTED_EXTRA_API_HOSTS = Object.freeze([
  // djapi: the user-approved third-party parse endpoint (kept by his
  // 2026-12-05 decision). Exact host only — no subdomains, no siblings.
  'djapi.999888456.xyz',
]);

// In-memory active profile. Starts as the built-in baseline; `init()` may
// replace it with a verified cache, `activateProfile()` with a verified
// remote profile. Never null after a successful `init()`/`loadBaseline()`.
let active = null;
let lastError = '';
let configuredCacheDir = '';
let configuredPublicKey = EMBEDDED_PUBLIC_KEY_BASE64;
let initialized = false;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toBytes(input) {
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === 'string') return Buffer.from(input, 'utf8');
  return Buffer.from(JSON.stringify(input), 'utf8');
}

function decodePublicKey(encoded) {
  const text = String(encoded == null ? '' : encoded).trim();
  let raw;
  try {
    raw = Buffer.from(text, 'base64');
  } catch {
    throw new Error('协议公钥不是合法 base64');
  }
  if (raw.length !== 32 || raw.toString('base64') !== text.replace(/\s+/g, '')) {
    throw new Error('协议公钥必须是 32 字节 Ed25519 公钥');
  }
  return crypto.createPublicKey({
    key: Buffer.concat([
      // DER prefix for an Ed25519 SubjectPublicKeyInfo; the last 32 bytes
      // are the raw key. Built from the raw bytes so no PEM file is needed.
      Buffer.from('302a300506032b6570032100', 'hex'),
      raw,
    ]),
    format: 'der',
    type: 'spki',
  });
}

function publicKeyFingerprint(encoded = configuredPublicKey) {
  const raw = Buffer.from(String(encoded).trim(), 'base64');
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function decodeSignature(signature) {
  if (Buffer.isBuffer(signature)) return signature;
  const text = String(signature == null ? '' : signature).trim();
  if (!text) return null;
  let raw;
  try {
    raw = Buffer.from(text, 'base64');
  } catch {
    return null;
  }
  return raw.length === 64 ? raw : null;
}

// Pure signature check: does `signature` (base64 string or 64-byte Buffer)
// authenticate `profile` (object, JSON string or Buffer) under `publicKey`?
// Returns { ok: true } or { ok: false, error } — never throws for bad input.
//
// Byte-exactness matters: the signature covers the exact bytes that were
// signed. Pass the raw fetched/cached file bytes (Buffer or string) whenever
// you have them. An object is verified over its `JSON.stringify()` form,
// which only matches a signature made over exactly that serialization —
// do NOT parse a fetched profile and then pass the object expecting the
// file signature to still verify; it will not.
function verifyProfile(profile, signature, publicKey = configuredPublicKey) {
  try {
    const bytes = toBytes(profile);
    if (bytes.length === 0 || bytes.length > MAX_PROFILE_BYTES) {
      return { ok: false, error: 'profile 为空或超过 256 KiB 上限' };
    }
    const sig = decodeSignature(signature);
    if (!sig) return { ok: false, error: '签名缺失或不是 64 字节 Ed25519 签名' };
    const key = decodePublicKey(publicKey);
    if (!crypto.verify(null, bytes, key, sig)) {
      return { ok: false, error: '签名不匹配：profile 内容与签名不一致' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `验签失败：${error.message}` };
  }
}

function hostMatchesAny(host, suffixes) {
  const h = String(host || '').toLowerCase().trim();
  if (!h || /[/:@?#\s]/.test(h)) return false;
  return suffixes.some(suffix => h === suffix || h.endsWith(`.${suffix}`));
}

function checkTrustedUrl(raw, suffixes, extraHosts = []) {
  const value = String(raw || '').trim();
  let url;
  try {
    url = new URL(value);
  } catch {
    return '不是合法 URL';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    return '必须是无凭据、无 fragment 的 HTTPS 地址';
  }
  if (url.port && url.port !== '443') return '端口必须是默认 443';
  if (extraHosts.includes(url.hostname.toLowerCase())) return null;
  if (!hostMatchesAny(url.hostname, suffixes)) return `域名 ${url.hostname} 不在允许的白名单内`;
  return null;
}

// Structural + allowlist validation of a parsed profile object. Throws on
// the first problem (callers surface the message); unknown extra fields
// are tolerated so a newer profile can carry fields an older client
// ignores — but every field the client ACTUALLY USES is validated here.
function validateProfile(profile, appVersion = '') {
  if (!isPlainObject(profile)) throw new Error('profile 必须是 JSON 对象');
  if (profile.schema_version !== SCHEMA_VERSION) {
    throw new Error(`不支持的 profile 结构版本 ${profile.schema_version}（当前 ${SCHEMA_VERSION}）`);
  }
  if (typeof profile.profile_version !== 'string' || !profile.profile_version.trim()) {
    throw new Error('缺少 profile_version');
  }
  if (appVersion) {
    if (profile.min_app_version && compareVersions(appVersion, profile.min_app_version) < 0) {
      throw new Error(`profile 要求客户端版本 >= ${profile.min_app_version}（当前 ${appVersion}）`);
    }
    if (profile.max_app_version && compareVersions(appVersion, profile.max_app_version) > 0) {
      throw new Error(`profile 仅适用于客户端版本 <= ${profile.max_app_version}（当前 ${appVersion}）`);
    }
  }
  const playback = profile.playback;
  if (!isPlainObject(playback)) throw new Error('缺少 playback 一节');
  if (!Array.isArray(playback.route_order) || playback.route_order.length === 0) {
    throw new Error('playback.route_order 不能为空');
  }
  for (const route of playback.route_order) {
    if (!SOURCE_IDS.includes(route)) throw new Error(`未知的取源路由 ${JSON.stringify(route)}`);
  }
  if (new Set(playback.route_order).size !== playback.route_order.length) {
    throw new Error('playback.route_order 含重复路由');
  }
  const urlFields = [
    ['playback.app_api_base', playback.app_api_base, TRUSTED_API_SUFFIXES],
    ['playback.multi_video_api', playback.multi_video_api, TRUSTED_API_SUFFIXES],
    ['playback.video_detail_api', playback.video_detail_api, TRUSTED_API_SUFFIXES],
    ['playback.player_api', playback.player_api, TRUSTED_API_SUFFIXES],
    ['playback.tab_video_api', playback.tab_video_api, TRUSTED_API_SUFFIXES],
    ['playback.search_api', playback.search_api, TRUSTED_API_SUFFIXES],
    ['playback.preload_video_api', playback.preload_video_api, TRUSTED_API_SUFFIXES],
    ['playback.register_url', playback.register_url, TRUSTED_API_SUFFIXES],
  ];
  for (const [name, value, suffixes] of urlFields) {
    if (value === undefined) continue; // optional: absent means "keep built-in"
    const problem = checkTrustedUrl(value, suffixes);
    if (problem) throw new Error(`${name} 不受信任：${problem}`);
  }
  if (playback.single_video_apis !== undefined) {
    if (!Array.isArray(playback.single_video_apis) || playback.single_video_apis.length === 0) {
      throw new Error('playback.single_video_apis 必须是非空数组');
    }
    for (const api of playback.single_video_apis) {
      const problem = checkTrustedUrl(api, TRUSTED_API_SUFFIXES);
      if (problem) throw new Error(`playback.single_video_apis 不受信任：${problem}`);
    }
  }
  for (const field of ['video_ua', 'playback_ua', 'search_ua', 'register_ua', 'mobile_ua']) {
    if (playback[field] !== undefined && typeof playback[field] !== 'string') {
      throw new Error(`playback.${field} 必须是字符串`);
    }
  }
  const medusa = playback.medusa_v5;
  if (medusa !== undefined) {
    if (!isPlainObject(medusa)) throw new Error('playback.medusa_v5 必须是对象');
    if (medusa.license !== undefined && typeof medusa.license !== 'string') {
      throw new Error('medusa_v5.license 必须是字符串');
    }
    if (medusa.sdk_version !== undefined && typeof medusa.sdk_version !== 'string') {
      throw new Error('medusa_v5.sdk_version 必须是字符串');
    }
    if (medusa.sdk_code !== undefined && (!Number.isInteger(medusa.sdk_code) || medusa.sdk_code < 0)) {
      throw new Error('medusa_v5.sdk_code 必须是非负整数');
    }
    if (medusa.env_version !== undefined && typeof medusa.env_version !== 'string') {
      throw new Error('medusa_v5.env_version 必须是字符串');
    }
    if (medusa.field21_status !== undefined &&
        (!Number.isInteger(medusa.field21_status) || medusa.field21_status < 0 || medusa.field21_status > 0xffff)) {
      throw new Error('medusa_v5.field21_status 必须是 0–65535 的整数');
    }
    if (medusa.state_json !== undefined) {
      if (typeof medusa.state_json !== 'string') throw new Error('medusa_v5.state_json 必须是字符串');
      try { JSON.parse(medusa.state_json); } catch { throw new Error('medusa_v5.state_json 不是合法 JSON'); }
    }
  }
  const register = playback.register;
  if (register !== undefined) {
    if (!isPlainObject(register)) throw new Error('playback.register 必须是对象');
    if (register.version_code !== undefined && !Number.isInteger(register.version_code)) {
      throw new Error('register.version_code 必须是整数');
    }
    for (const field of ['app_version', 'sdk_version', 'sig_hash', 'device_model', 'device_brand']) {
      if (register[field] !== undefined && typeof register[field] !== 'string') {
        throw new Error(`register.${field} 必须是字符串`);
      }
    }
  }
  const codec = playback.codec_negotiation;
  if (codec !== undefined) {
    if (!isPlainObject(codec)) throw new Error('playback.codec_negotiation 必须是对象');
    if (codec.enabled !== undefined && typeof codec.enabled !== 'boolean') {
      throw new Error('codec_negotiation.enabled 必须是布尔值');
    }
    for (const field of ['target_codec_type', 'fallback_codec_type', 'fallback_force_codec']) {
      if (codec[field] !== undefined && typeof codec[field] !== 'string') {
        throw new Error(`codec_negotiation.${field} 必须是字符串`);
      }
    }
  }
  for (const domain of playback.allowed_media_domains || []) {
    if (!hostMatchesAny(domain, TRUSTED_MEDIA_SUFFIXES)) {
      throw new Error(`playback.allowed_media_domains 包含未授权域名 ${JSON.stringify(domain)}`);
    }
  }
  for (const domain of playback.allowed_video_info_domains || []) {
    if (!hostMatchesAny(domain, TRUSTED_API_SUFFIXES)) {
      throw new Error(`playback.allowed_video_info_domains 包含未授权域名 ${JSON.stringify(domain)}`);
    }
  }
  if (profile.openhongguo !== undefined) {
    const openhongguo = profile.openhongguo;
    if (!isPlainObject(openhongguo)) throw new Error('openhongguo 必须是对象');
    for (const field of ['device_resets', 'retry_attempts', 'timeout_ms', 'play_url_expiry_margin_ms']) {
      if (openhongguo[field] !== undefined &&
          (!Number.isInteger(openhongguo[field]) || openhongguo[field] < 0)) {
        throw new Error(`openhongguo.${field} 必须是非负整数`);
      }
    }
  }
  if (profile.djapi !== undefined) {
    if (!isPlainObject(profile.djapi)) throw new Error('djapi 必须是对象');
    if (profile.djapi.play_api !== undefined) {
      const problem = checkTrustedUrl(profile.djapi.play_api, [], TRUSTED_EXTRA_API_HOSTS);
      if (problem) throw new Error(`djapi.play_api 不受信任：${problem}`);
    }
    if (profile.djapi.referer !== undefined) {
      const problem = checkTrustedUrl(profile.djapi.referer, TRUSTED_API_SUFFIXES);
      if (problem) throw new Error(`djapi.referer 不受信任：${problem}`);
    }
  }
  if (profile.catalog !== undefined) {
    if (!isPlainObject(profile.catalog)) throw new Error('catalog 必须是对象');
    if (profile.catalog.site_origin !== undefined) {
      const problem = checkTrustedUrl(profile.catalog.site_origin, TRUSTED_CATALOG_SUFFIXES);
      if (problem) throw new Error(`catalog.site_origin 不受信任：${problem}`);
    }
  }
  if (profile.danmaku !== undefined) {
    if (!isPlainObject(profile.danmaku)) throw new Error('danmaku 必须是对象');
    if (profile.danmaku.comment_api !== undefined) {
      // {vid} is a path placeholder substituted at call time, not a
      // literal URL — validate the template with a dummy id.
      const templated = String(profile.danmaku.comment_api).replace('{vid}', '0');
      const problem = checkTrustedUrl(templated, TRUSTED_API_SUFFIXES);
      if (problem) throw new Error(`danmaku.comment_api 不受信任：${problem}`);
    }
    if (profile.danmaku.comment_ua !== undefined && typeof profile.danmaku.comment_ua !== 'string') {
      throw new Error('danmaku.comment_ua 必须是字符串');
    }
  }
  return profile;
}

function parseSemver(value) {
  const clean = String(value || '').trim().replace(/^[vV]/, '').split(/[-+]/)[0];
  return clean.split('.').map(part => {
    const n = Number.parseInt(part, 10);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  });
}

function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

// Profile versions look like "2026.12.05-1": numeric dotted prefix, then
// an optional "-N" build counter. Newer = larger numeric prefix, then
// larger counter (lexical tail only as a last resort).
function isNewerProfileVersion(candidate, current) {
  const c = String(candidate || '').trim();
  const cur = String(current || '').trim();
  if (!c || c === cur) return false;
  if (!cur) return true;
  const split = value => {
    const [head, ...tail] = value.split('-');
    return { nums: head.split('.').map(n => Number.parseInt(n, 10) || 0), rest: tail.join('-') };
  };
  const a = split(c);
  const b = split(cur);
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
    if ((a.nums[i] || 0) !== (b.nums[i] || 0)) return (a.nums[i] || 0) > (b.nums[i] || 0);
  }
  return a.rest > b.rest;
}

function baselineCandidates(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(path.resolve(explicitPath));
  candidates.push(path.resolve(__dirname, '..', '..', BASELINE_FILENAME));
  try {
    const { app } = require('electron');
    const appPath = String(app.getAppPath && app.getAppPath() || '').trim();
    if (appPath) candidates.push(path.join(appPath, BASELINE_FILENAME));
  } catch {
    // Plain Node (tests): no Electron app object; the relative path above
    // already covers the repo checkout.
  }
  candidates.push(path.resolve(process.cwd(), BASELINE_FILENAME));
  return [...new Set(candidates)];
}

// Load the built-in baseline shipped with the package. The baseline is
// part of the installed package, so its integrity is primarily the
// installer's job — but a bundled `.sig` next to it (shipped since
// 2.0.10) is verified when present: a present-but-invalid signature is a
// hard failure (tampered package); a missing `.sig` still loads, flagged
// in the returned status as `baselineSignature: 'missing'` so Settings
// can surface it. Returns { profile, bytes, signatureVerified, baselineSignature }.
function loadBaseline({ baselinePath } = {}) {
  const tried = [];
  let lastError = null;
  for (const candidate of baselineCandidates(baselinePath)) {
    tried.push(candidate);
    let bytes;
    try {
      bytes = fs.readFileSync(candidate);
    } catch (error) {
      lastError = error;
      continue;
    }
    if (bytes.length === 0 || bytes.length > MAX_PROFILE_BYTES) {
      throw new Error(`内置基线 ${candidate} 为空或超过 256 KiB 上限`);
    }
    let profile;
    try {
      profile = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      throw new Error(`内置基线 ${candidate} 不是合法 JSON：${error.message}`);
    }
    validateProfile(profile);
    let signatureVerified = false;
    let baselineSignature = 'missing';
    let sigText = null;
    try {
      sigText = fs.readFileSync(`${candidate}.sig`, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (sigText === null) {
      baselineSignature = 'missing';
    } else {
      // The shipped baseline is signed with the release key at build time,
      // so it ALWAYS verifies against the embedded key — a `publicKey`
      // override (key rotation / tests) applies to remote and cached
      // profiles only, and must never invalidate the package's own baseline.
      const check = verifyProfile(bytes, sigText, EMBEDDED_PUBLIC_KEY_BASE64);
      if (!check.ok) throw new Error(`内置基线签名无效：${check.error}`);
      signatureVerified = true;
      baselineSignature = 'verified';
    }
    return { profile, bytes, signatureVerified, baselineSignature, path: candidate };
  }
  throw new Error(
    `找不到内置基线 ${BASELINE_FILENAME}（试过：${tried.join('；')}）：${lastError ? lastError.message : '未知错误'}`,
  );
}

function resolveUserDataDir(explicitDir) {
  if (typeof explicitDir === 'string' && explicitDir.trim()) return path.resolve(explicitDir.trim());
  if (configuredCacheDir) return configuredCacheDir;
  try {
    const { app } = require('electron');
    const dir = String(app.getPath && app.getPath('userData') || '').trim();
    if (dir) return dir;
  } catch {
    // Plain Node: fall through to the OS default below.
  }
  const home = os.homedir() || '';
  const base = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  // user-data dir name follows the package name (hongguo-downloader);
  // the cache lives directly under it, same as the other native stores.
  return path.join(base, 'hongguo-downloader');
}

function writeCacheFiles(cacheDir, profileBytes, signatureBytes) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const profilePath = path.join(cacheDir, PROFILE_FILENAME);
  const sigPath = path.join(cacheDir, SIGNATURE_FILENAME);
  const profileTmp = `${profilePath}.tmp`;
  const sigTmp = `${sigPath}.tmp`;
  try {
    fs.writeFileSync(profileTmp, profileBytes, { mode: 0o600 });
    fs.writeFileSync(sigTmp, signatureBytes, { mode: 0o600 });
    fs.renameSync(profileTmp, profilePath);
    fs.renameSync(sigTmp, sigPath);
  } catch (error) {
    try { fs.unlinkSync(profileTmp); } catch { /* already gone */ }
    try { fs.unlinkSync(sigTmp); } catch { /* already gone */ }
    throw error;
  }
}

function readCacheFiles(cacheDir) {
  const profilePath = path.join(cacheDir, PROFILE_FILENAME);
  const sigPath = path.join(cacheDir, SIGNATURE_FILENAME);
  return {
    profileBytes: fs.readFileSync(profilePath),
    signature: fs.readFileSync(sigPath, 'utf8'),
    profilePath,
    sigPath,
  };
}

// Read + verify the last-good cache without activating it. Returns
// { ok: true, profile, bytes, signature } or { ok: false, error }.
function loadCachedProfile({ cacheDir, publicKey } = {}) {
  const dir = resolveUserDataDir(cacheDir);
  try {
    const { profileBytes, signature } = readCacheFiles(dir);
    if (profileBytes.length === 0 || profileBytes.length > MAX_PROFILE_BYTES) {
      return { ok: false, error: '缓存 profile 为空或超过 256 KiB 上限', cacheDir: dir };
    }
    const check = verifyProfile(profileBytes, signature, publicKey || configuredPublicKey);
    if (!check.ok) return { ok: false, error: `缓存签名无效：${check.error}`, cacheDir: dir };
    let profile;
    try {
      profile = JSON.parse(profileBytes.toString('utf8'));
    } catch (error) {
      return { ok: false, error: `缓存 profile 不是合法 JSON：${error.message}`, cacheDir: dir };
    }
    try {
      validateProfile(profile);
    } catch (error) {
      return { ok: false, error: `缓存 profile 未通过校验：${error.message}`, cacheDir: dir };
    }
    return { ok: true, profile, bytes: profileBytes, signature, cacheDir: dir };
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, error: '无缓存', cacheDir: dir };
    return { ok: false, error: error.message, cacheDir: dir };
  }
}

// Verify + validate a candidate profile, then activate it in memory and
// persist it as the last-good cache. On ANY failure the previously active
// profile stays untouched (in memory and on disk) and the result reports
// what was kept — this function never throws for bad profile input and
// never activates unverified content.
// `profile` may be an object, a JSON string or a Buffer; `signature` a
// base64 string or Buffer. `persist: false` skips the cache write (used
// by tests and by a future "preview" step); a cache-write failure still
// activates in memory and is reported as `cacheError`.
function activateProfile(profile, signature, {
  publicKey,
  cacheDir,
  appVersion = '',
  persist = true,
} = {}) {
  const key = publicKey || configuredPublicKey;
  const check = verifyProfile(profile, signature, key);
  if (!check.ok) {
    lastError = check.error;
    return { ok: false, error: check.error, keptVersion: active?.profile.profile_version, keptSource: active?.source };
  }
  let parsed;
  try {
    parsed = Buffer.isBuffer(profile) || typeof profile === 'string'
      ? JSON.parse(toBytes(profile).toString('utf8'))
      : clone(profile);
  } catch (error) {
    lastError = `profile 不是合法 JSON：${error.message}`;
    return { ok: false, error: lastError, keptVersion: active?.profile.profile_version, keptSource: active?.source };
  }
  try {
    validateProfile(parsed, appVersion);
  } catch (error) {
    lastError = error.message;
    return { ok: false, error: lastError, keptVersion: active?.profile.profile_version, keptSource: active?.source };
  }
  const bytes = toBytes(profile);
  const sigText = Buffer.isBuffer(signature) ? signature.toString('base64') : String(signature).trim();
  const next = {
    profile: parsed,
    source: 'remote',
    updatedAt: new Date().toISOString(),
    signatureVerified: true,
  };
  let cacheError = null;
  if (persist) {
    try {
      writeCacheFiles(resolveUserDataDir(cacheDir), bytes, Buffer.from(`${sigText}\n`, 'utf8'));
    } catch (error) {
      cacheError = `缓存写入失败：${error.message}`;
    }
  }
  active = next;
  lastError = '';
  return {
    ok: true,
    version: parsed.profile_version,
    source: 'remote',
    cacheError,
  };
}

// Restore the built-in baseline: delete the cache (so a bad cached profile
// can never come back) and reactivate the baseline in memory. Always
// succeeds unless the baseline file itself is unreadable, in which case
// it throws — there is nothing safe left to fall back to.
function restoreBaseline({ cacheDir, baselinePath } = {}) {
  const dir = resolveUserDataDir(cacheDir);
  for (const name of [PROFILE_FILENAME, SIGNATURE_FILENAME]) {
    try { fs.unlinkSync(path.join(dir, name)); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const { profile, signatureVerified, baselineSignature } = loadBaseline({ baselinePath });
  active = {
    profile,
    source: 'baseline',
    updatedAt: new Date().toISOString(),
    signatureVerified,
    baselineSignature,
  };
  lastError = '';
  return getStatus();
}

// One-time setup for the main process (wiring point — call from main.js
// once a pull location exists; until then the baseline alone is the
// active profile). Loads the baseline, then upgrades to the verified
// cache ONLY when the cached version is at least as new as the baseline
// (a stale cache must never downgrade a newer shipped baseline after an
// app upgrade). Never throws: on any failure the baseline stays active
// and the reason is recorded in `getStatus().lastError`.
function init({ userDataDir, publicKey, baselinePath, appVersion = '' } = {}) {
  if (publicKey) {
    decodePublicKey(publicKey); // throws early on a bad override
    configuredPublicKey = String(publicKey).trim();
  }
  if (userDataDir) configuredCacheDir = path.resolve(userDataDir);
  const { profile, signatureVerified, baselineSignature } = loadBaseline({ baselinePath });
  active = {
    profile,
    source: 'baseline',
    updatedAt: new Date().toISOString(),
    signatureVerified,
    baselineSignature,
  };
  lastError = '';
  initialized = true;
  const cached = loadCachedProfile({ cacheDir: configuredCacheDir || undefined });
  if (!cached.ok) {
    if (cached.error !== '无缓存') lastError = cached.error;
    return getStatus();
  }
  if (isNewerProfileVersion(cached.profile.profile_version, profile.profile_version) ||
      cached.profile.profile_version === profile.profile_version) {
    try {
      validateProfile(cached.profile, appVersion);
    } catch (error) {
      lastError = `缓存 profile 未通过校验：${error.message}`;
      return getStatus();
    }
    active = {
      profile: cached.profile,
      source: 'cached',
      updatedAt: new Date().toISOString(),
      signatureVerified: true,
    };
  }
  return getStatus();
}

function ensureActive() {
  if (!active) {
    const { profile, signatureVerified, baselineSignature } = loadBaseline();
    active = {
      profile,
      source: 'baseline',
      updatedAt: new Date().toISOString(),
      signatureVerified,
      baselineSignature,
    };
  }
  return active;
}

// Deep-cloned snapshot of the active profile + metadata. Consumers must
// use this (never the live object) so a caller cannot mutate the active
// policy by accident.
function getActiveProfile() {
  const current = ensureActive();
  return {
    profile: clone(current.profile),
    source: current.source,
    updatedAt: current.updatedAt,
    version: current.profile.profile_version,
    routes: [...(current.profile.playback?.route_order || [])],
    signatureVerified: current.signatureVerified === true,
    baselineSignature: current.baselineSignature,
  };
}

// Small status object for the Settings page (version / source / error).
function getStatus() {
  const current = ensureActive();
  return {
    version: current.profile.profile_version,
    source: current.source,
    updatedAt: current.updatedAt,
    routes: [...(current.profile.playback?.route_order || [])],
    lastError,
    initialized,
    publicKeyFingerprint: publicKeyFingerprint(),
    baselineSignature: current.baselineSignature,
    signatureVerified: current.signatureVerified === true,
  };
}

// Test-only reset: drop in-memory state (and optional key/dir overrides)
// so tests can start from a clean baseline. Not for production use.
function __resetForTests() {
  active = null;
  lastError = '';
  configuredCacheDir = '';
  configuredPublicKey = EMBEDDED_PUBLIC_KEY_BASE64;
  initialized = false;
}

module.exports = {
  SCHEMA_VERSION,
  MAX_PROFILE_BYTES,
  PROFILE_FILENAME,
  SIGNATURE_FILENAME,
  EMBEDDED_PUBLIC_KEY_BASE64,
  PUBLIC_KEY_FINGERPRINT,
  verifyProfile,
  validateProfile,
  loadBaseline,
  loadCachedProfile,
  activateProfile,
  restoreBaseline,
  init,
  getActiveProfile,
  getStatus,
  isNewerProfileVersion,
  compareVersions,
  publicKeyFingerprint,
  resolveUserDataDir,
  __resetForTests,
};
