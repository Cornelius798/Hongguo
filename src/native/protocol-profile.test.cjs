// SPDX-License-Identifier: GPL-3.0-only
// Protocol profile hot-fix (v3.0 Phase 3, item 2-3): signature verification,
// activation gating, cache fallback and baseline loading.
// Runs under plain Node (no Electron): the module resolves userData via an
// explicit temp dir passed to every call, so no Electron app object is
// needed. The signing key used here is a throwaway test key generated in
// the test itself — never the real release key.
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const profileModule = require('./protocol-profile');

const ROOT = path.resolve(__dirname, '..', '..');
const BASELINE_PATH = path.join(ROOT, 'profile_default.json');

function makeTestKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return {
    privateKey,
    publicKeyBase64: pubRaw.toString('base64'),
    fingerprint: crypto.createHash('sha256').update(pubRaw).digest('hex'),
  };
}

function signBytes(bytes, privateKey) {
  return crypto.sign(null, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8'), privateKey).toString('base64');
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duanju-zero-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baselineBytes() {
  return fs.readFileSync(BASELINE_PATH);
}

function baselineObject() {
  return JSON.parse(baselineBytes().toString('utf8'));
}

test('baseline loads and matches the values actually used by the codebase', (t) => {
  profileModule.__resetForTests();
  const { profile, signatureVerified, baselineSignature } = profileModule.loadBaseline();
  assert.equal(signatureVerified, true, '随包基线应有有效签名');
  assert.equal(baselineSignature, 'verified');
  assert.equal(profile.schema_version, 1);
  assert.equal(profile.profile_version, '2026.12.05-1');
  // Route order is the five-ring chain from source-order.js / hongguo.js.
  assert.deepEqual(profile.playback.route_order, ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  // UAs / APIs copied from app-source.js, playback-device.js, danmaku.js.
  assert.equal(profile.playback.video_ua.startsWith('com.phoenix.read/71332 '), true);
  assert.equal(profile.playback.playback_ua.startsWith('com.phoenix.read/74332 '), true);
  assert.equal(profile.playback.search_ua.startsWith('com.phoenix.read/72232 '), true);
  assert.equal(profile.playback.register_ua.startsWith('com.phoenix.read/72232 '), true);
  assert.equal(profile.playback.mobile_ua, 'okhttp/4.12.0');
  assert.equal(profile.playback.app_api_base, 'https://api5-normal-sinfonlineb.fqnovel.com');
  assert.equal(profile.playback.register_url.startsWith('https://log5-applog-lf.fqnovel.com/service/2/device_register/'), true);
  // Medusa v5 constants from playback-v5.js (field21 is 312: both call
  // sites in app-source.js pass 312 explicitly, overriding the 377 default).
  assert.equal(profile.playback.medusa_v5.license, '646637794');
  assert.equal(profile.playback.medusa_v5.sdk_version, 'v04.10.03-ml-android');
  assert.equal(profile.playback.medusa_v5.sdk_code, 67764992);
  assert.equal(profile.playback.medusa_v5.env_version, 'v04.10.03.04-bugfix');
  assert.equal(profile.playback.medusa_v5.field21_status, 312);
  assert.equal(JSON.parse(profile.playback.medusa_v5.state_json).do, 1);
  // Device registration constants from playback-device.js.
  assert.equal(profile.playback.register.version_code, 73932);
  assert.equal(profile.playback.register.app_version, '7.3.9.32');
  assert.equal(profile.playback.register.sig_hash, '56a962410c494bbaf0b58dba20cae56f');
  assert.equal(profile.playback.register.device_model, '25053RT47C');
  // Codec negotiation from app-source.js fallback attempts
  // ({ codec: '1' } then { codec: '0', forceCodec: 'h264' }).
  assert.equal(profile.playback.codec_negotiation.enabled, true);
  assert.equal(profile.playback.codec_negotiation.target_codec_type, '1');
  assert.equal(profile.playback.codec_negotiation.fallback_codec_type, '0');
  assert.equal(profile.playback.codec_negotiation.fallback_force_codec, 'h264');
  // openhongguo tunables from openhongguo-source.js; djapi from djapi-source.js.
  assert.equal(profile.openhongguo.device_resets, 2);
  assert.equal(profile.openhongguo.retry_attempts, 1);
  assert.equal(profile.openhongguo.timeout_ms, 15000);
  assert.equal(profile.djapi.play_api, 'https://djapi.999888456.xyz/api/hongguo/play');
  assert.equal(profile.catalog.site_origin, 'https://hongguoduanju.com');
  assert.equal(profile.danmaku.comment_api.includes('{vid}'), true);
  t.after(() => profileModule.__resetForTests());
});

test('embedded public key matches the shipped baseline signature', () => {
  profileModule.__resetForTests();
  const bytes = baselineBytes();
  const sig = fs.readFileSync(`${BASELINE_PATH}.sig`, 'utf8');
  const check = profileModule.verifyProfile(bytes, sig);
  assert.equal(check.ok, true, check.error || '基线签名应验签通过');
  assert.equal(
    profileModule.publicKeyFingerprint(),
    '95b393fc0623feee0672e8dfaa7e6190c8eb89a652cae48a567fa1a95d33d0ad',
  );
  profileModule.__resetForTests();
});

test('verifyProfile accepts a signature made over the exact signed bytes', () => {
  const key = makeTestKey();
  const bytes = baselineBytes();
  const sig = signBytes(bytes, key.privateKey);
  assert.equal(profileModule.verifyProfile(bytes, sig, key.publicKeyBase64).ok, true);
  // The same bytes as a string verify too; the parsed object does not
  // (its re-serialization differs from the signed file bytes).
  assert.equal(profileModule.verifyProfile(bytes.toString('utf8'), sig, key.publicKeyBase64).ok, true);
  assert.equal(profileModule.verifyProfile(baselineObject(), sig, key.publicKeyBase64).ok, false);
});

test('tampered profile, wrong signature and missing signature are all rejected', () => {
  const key = makeTestKey();
  const otherKey = makeTestKey();
  const bytes = baselineBytes();
  const sig = signBytes(bytes, key.privateKey);

  const tampered = Buffer.from(bytes.toString('utf8').replace('71332', '71333'));
  assert.notEqual(tampered.toString('utf8'), bytes.toString('utf8'));
  assert.equal(profileModule.verifyProfile(tampered, sig, key.publicKeyBase64).ok, false);

  assert.equal(profileModule.verifyProfile(bytes, signBytes(bytes, otherKey.privateKey), key.publicKeyBase64).ok, false);
  assert.equal(profileModule.verifyProfile(bytes, '', key.publicKeyBase64).ok, false);
  assert.equal(profileModule.verifyProfile(bytes, null, key.publicKeyBase64).ok, false);
  assert.equal(profileModule.verifyProfile(bytes, 'not-base64!!!', key.publicKeyBase64).ok, false);
  assert.equal(profileModule.verifyProfile(bytes, Buffer.alloc(32), key.publicKeyBase64).ok, false);
});

test('activateProfile activates a signed profile and writes the cache; a bad one keeps the old active profile', (t) => {
  profileModule.__resetForTests();
  const dir = tempDir(t);
  const key = makeTestKey();
  profileModule.init({ userDataDir: dir });
  assert.equal(profileModule.getStatus().source, 'baseline');
  assert.equal(profileModule.getStatus().version, '2026.12.05-1');

  // A newer, properly signed profile activates and persists.
  const next = baselineObject();
  next.profile_version = '2026.12.05-2';
  next.playback.route_order = ['openhongguo', 'app', 'sdk', 'djapi', 'web'];
  const nextBytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
  const nextSig = signBytes(nextBytes, key.privateKey);
  const activated = profileModule.activateProfile(nextBytes, nextSig, { publicKey: key.publicKeyBase64, cacheDir: dir });
  assert.equal(activated.ok, true, activated.error || '应激活');
  assert.equal(activated.version, '2026.12.05-2');
  assert.equal(profileModule.getStatus().source, 'remote');
  assert.deepEqual(profileModule.getActiveProfile().routes, ['openhongguo', 'app', 'sdk', 'djapi', 'web']);
  assert.equal(fs.existsSync(path.join(dir, 'protocol-profile.json')), true);
  assert.equal(fs.existsSync(path.join(dir, 'protocol-profile.json.sig')), true);

  // Tampered bytes: rejected, active profile untouched, cache untouched.
  const bad = Buffer.from(nextBytes.toString('utf8').replace('2026.12.05-2', '2026.12.05-3'));
  const rejected = profileModule.activateProfile(bad, nextSig, { publicKey: key.publicKeyBase64, cacheDir: dir });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.keptVersion, '2026.12.05-2');
  assert.equal(profileModule.getStatus().version, '2026.12.05-2');
  assert.equal(profileModule.getStatus().source, 'remote');
  const cachedAfterReject = JSON.parse(fs.readFileSync(path.join(dir, 'protocol-profile.json'), 'utf8'));
  assert.equal(cachedAfterReject.profile_version, '2026.12.05-2');

  // Missing signature: rejected the same way.
  const noSig = profileModule.activateProfile(nextBytes, '', { publicKey: key.publicKeyBase64, cacheDir: dir });
  assert.equal(noSig.ok, false);
  assert.equal(profileModule.getStatus().version, '2026.12.05-2');
  t.after(() => profileModule.__resetForTests());
});

test('a profile pointing at an untrusted host is rejected even with a valid signature', (t) => {
  profileModule.__resetForTests();
  const dir = tempDir(t);
  const key = makeTestKey();
  profileModule.init({ userDataDir: dir });
  const evil = baselineObject();
  evil.profile_version = '2026.12.05-9';
  evil.playback.app_api_base = 'https://evil.example.com/api';
  const evilBytes = Buffer.from(`${JSON.stringify(evil, null, 2)}\n`, 'utf8');
  const result = profileModule.activateProfile(evilBytes, signBytes(evilBytes, key.privateKey), {
    publicKey: key.publicKeyBase64,
    cacheDir: dir,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /不在允许的白名单内/);
  assert.equal(profileModule.getStatus().version, '2026.12.05-1');
  assert.equal(profileModule.getStatus().source, 'baseline');

  const badRoute = baselineObject();
  badRoute.profile_version = '2026.12.05-9';
  badRoute.playback.route_order = ['openhongguo', 'midnight', 'web'];
  const badRouteBytes = Buffer.from(`${JSON.stringify(badRoute, null, 2)}\n`, 'utf8');
  const badRouteResult = profileModule.activateProfile(badRouteBytes, signBytes(badRouteBytes, key.privateKey), {
    publicKey: key.publicKeyBase64,
    cacheDir: dir,
  });
  assert.equal(badRouteResult.ok, false);
  assert.match(badRouteResult.error, /未知的取源路由/);
  t.after(() => profileModule.__resetForTests());
});

test('cache fallback: a damaged new profile keeps the last good cache, and init restores it', (t) => {
  profileModule.__resetForTests();
  const dir = tempDir(t);
  const key = makeTestKey();
  profileModule.init({ userDataDir: dir });

  const good = baselineObject();
  good.profile_version = '2026.12.05-2';
  const goodBytes = Buffer.from(`${JSON.stringify(good, null, 2)}\n`, 'utf8');
  const activated = profileModule.activateProfile(goodBytes, signBytes(goodBytes, key.privateKey), {
    publicKey: key.publicKeyBase64,
    cacheDir: dir,
  });
  assert.equal(activated.ok, true);

  // Simulate a corrupt / half-written cache: garbage bytes + stale sig.
  fs.writeFileSync(path.join(dir, 'protocol-profile.json'), 'this is not json{');
  const loaded = profileModule.loadCachedProfile({ cacheDir: dir, publicKey: key.publicKeyBase64 });
  assert.equal(loaded.ok, false);

  // A fresh init with the embedded key cannot use the test-key cache
  // (wrong key) — it falls back to the baseline, never to garbage.
  profileModule.__resetForTests();
  const status = profileModule.init({ userDataDir: dir });
  assert.equal(status.source, 'baseline');
  assert.equal(status.version, '2026.12.05-1');
  assert.match(status.lastError, /缓存签名无效/);

  // With the right key, a good cache is picked up again after repair.
  fs.writeFileSync(path.join(dir, 'protocol-profile.json'), goodBytes);
  fs.writeFileSync(path.join(dir, 'protocol-profile.json.sig'), `${signBytes(goodBytes, key.privateKey)}\n`);
  profileModule.__resetForTests();
  const status2 = profileModule.init({ userDataDir: dir, publicKey: key.publicKeyBase64 });
  assert.equal(status2.source, 'cached');
  assert.equal(status2.version, '2026.12.05-2');

  // A stale cache must not downgrade a newer shipped baseline.
  const older = baselineObject();
  older.profile_version = '2026.12.04-1';
  const olderBytes = Buffer.from(`${JSON.stringify(older, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'protocol-profile.json'), olderBytes);
  fs.writeFileSync(path.join(dir, 'protocol-profile.json.sig'), `${signBytes(olderBytes, key.privateKey)}\n`);
  profileModule.__resetForTests();
  const status3 = profileModule.init({ userDataDir: dir, publicKey: key.publicKeyBase64 });
  assert.equal(status3.source, 'baseline');
  assert.equal(status3.version, '2026.12.05-1');
  t.after(() => profileModule.__resetForTests());
});

test('restoreBaseline deletes the cache and reactivates the shipped baseline', (t) => {
  profileModule.__resetForTests();
  const dir = tempDir(t);
  const key = makeTestKey();
  profileModule.init({ userDataDir: dir });
  const next = baselineObject();
  next.profile_version = '2026.12.05-2';
  const nextBytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
  profileModule.activateProfile(nextBytes, signBytes(nextBytes, key.privateKey), {
    publicKey: key.publicKeyBase64,
    cacheDir: dir,
  });
  assert.equal(profileModule.getStatus().version, '2026.12.05-2');
  assert.equal(fs.existsSync(path.join(dir, 'protocol-profile.json')), true);

  const status = profileModule.restoreBaseline({ cacheDir: dir });
  assert.equal(status.version, '2026.12.05-1');
  assert.equal(status.source, 'baseline');
  assert.equal(fs.existsSync(path.join(dir, 'protocol-profile.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'protocol-profile.json.sig')), false);
  t.after(() => profileModule.__resetForTests());
});

test('getActiveProfile returns a defensive copy', () => {
  profileModule.__resetForTests();
  profileModule.init();
  const snapshot = profileModule.getActiveProfile();
  snapshot.profile.playback.route_order.push('evil');
  snapshot.profile.playback.app_api_base = 'https://evil.example.com/';
  assert.deepEqual(profileModule.getActiveProfile().routes, ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  profileModule.__resetForTests();
});
