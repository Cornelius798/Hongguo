// service.test.cjs — 核心服务 Phase 1 测试（plain Node，不启动 Electron）。
// 覆盖：已知动作返回正确、未知动作返回 { ok:false } 不抛、动作超时与异常兜底、
// 参数/错误脱敏、IPC 白名单（isKnownAction）、profile 验签失败拒绝加载、
// 远端覆盖默认关闭与非法地址拒绝、shutdown 后停服。
// 基线：Phase 0 为 459 通过 / 6 失败（465 个用例）；本文件新增用例必须全过，新增失败 0。
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const service = require('./service');
const coverResolver = require('./cover-resolver');
const profileModule = require('./protocol-profile');

const ROOT = path.resolve(__dirname, '..', '..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeJpegBytes() {
  const buffer = Buffer.alloc(2048, 0);
  buffer[0] = 0xff; buffer[1] = 0xd8; buffer[2] = 0xff;
  return buffer;
}

function makeTestKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return { privateKey, publicKeyBase64: pubRaw.toString('base64') };
}

function signBytes(bytes, privateKey) {
  return crypto.sign(null, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8'), privateKey).toString('base64');
}

// 每个测试前复位服务状态（init 只生效一次，跨测试需复位）。
function freshService(t) {
  const dir = tempDir(t);
  service.__resetForTests();
  const status = service.init({ userDataDir: dir });
  return { dir, status };
}

test('core.ping 返回 ok 且带服务版本', async (t) => {
  freshService(t);
  const r = await service.call('core.ping');
  assert.equal(r.ok, true);
  assert.equal(r.result.status, 'ok');
  assert.equal(r.result.service, 'hongguo-core');
  assert.equal(r.result.version, '1.0.3');
});

test('core.profile 读到随包基线：版本/路由/签名已验证', async (t) => {
  freshService(t);
  const r = await service.call('core.profile');
  assert.equal(r.ok, true);
  assert.equal(r.result.available, true);
  assert.equal(r.result.version, '2026.12.05-1');
  assert.equal(r.result.source, 'baseline');
  assert.equal(r.result.signatureVerified, true);
  assert.equal(r.result.baselineSignature, 'verified');
  assert.deepEqual(r.result.routes, ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.equal(r.result.remote.configured, false);
});

test('未知动作返回 { ok:false } 且不抛', async (t) => {
  freshService(t);
  for (const action of ['nope.nope', '', 'core', 'core.ping ', '__proto__', null, undefined, 42]) {
    const r = await service.call(action);
    assert.equal(r.ok, false, String(action));
    assert.match(r.error, /unknown action/);
  }
});

test('占位动作返回明确的未接线错误，不提前实现业务', async (t) => {
  freshService(t);
  // Phase 6 已接线：shell.*（主进程注入窗口操作后生效）与
  // observability.selfCheck（本机状态聚合）。仍留占位的只有 search.suggest。
  const r = await service.call('search.suggest', {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NOT_WIRED');
  assert.match(r.error, /搜索联想尚未接线/);
  assert.equal(service.actions.get('search.suggest')?.implemented, false);
  for (const action of ['shell.bossKey', 'shell.toggleTray', 'shell.toggleMiniWindow']) {
    const unwired = await service.call(action, {});
    assert.equal(unwired.ok, false, action);
    assert.equal(unwired.code, 'SHELL_NOT_WIRED', action);
    assert.match(unwired.error, /尚未接线/);
    assert.equal(service.actions.get(action)?.implemented, true, `${action} 已是真实动作（等注入）`);
  }
  assert.equal(service.actions.get('observability.selfCheck')?.implemented, true);
  for (const action of ['search.query', 'catalog.home', 'catalog.detail', 'catalog.ranking',
    'library.history', 'library.favorites', 'library.resume',
    'account.status', 'account.login', 'account.logout', 'account.sync']) {
    assert.equal(service.actions.get(action)?.implemented, true, `${action} 应已接线`);
  }
});

test('失败结构化信息：code/sources 按白名单透传，诊断文本丢弃', async (t) => {
  freshService(t);
  injectResolver(t, {
    resolve: Object.assign(new Error('主通道失败'), { code: 'EMPTY_RESPONSE' }),
    fallback: { url: null, error: '取源失败', code: 'SOURCE_UNAVAILABLE',
      sources: [{ source: 'app', code: 'QUALITY_UNAVAILABLE', message: 'private diagnostics' }] },
  });
  const r = await service.call('stream.resolve', { vid: '123456' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SOURCE_UNAVAILABLE');
  assert.deepEqual(r.sources, [{ source: 'app', code: 'QUALITY_UNAVAILABLE' }]);
  assert.doesNotMatch(JSON.stringify(r), /private diagnostics/);
  // 非 token 形式的 code 与非法 sources 条目不透传。
  injectResolver(t, {
    resolve: Object.assign(new Error('主通道失败'), { code: 'EMPTY_RESPONSE' }),
    fallback: { url: null, error: 'bad', code: 'not a token!',
      sources: [{ source: 'app', code: 'ok?' }, { source: 'App', code: 'HTTP_403' }, 'junk',
        { source: 'web', code: 'HTTP_403', message: 'secret' }] },
  });
  const bad = await service.call('stream.resolve', { vid: '123456' });
  assert.equal(bad.ok, false);
  assert.equal('code' in bad, false);
  assert.deepEqual(bad.sources, [{ source: 'web', code: 'HTTP_403' }]);
  assert.doesNotMatch(JSON.stringify(bad), /secret/);
});

test('shell.*：主进程注入窗口操作后走真实动作，未注入报 SHELL_NOT_WIRED', async (t) => {
  freshService(t);
  service.setShellActions({
    bossKey: () => ({ success: true, hidden: true }),
    toggleTray: () => ({ success: true, visible: false }),
    toggleMiniWindow: async () => ({ success: true, enabled: true }),
  });
  t.after(() => service.setShellActions(null));
  assert.deepEqual((await service.call('shell.bossKey', {})).result, { success: true, hidden: true });
  assert.deepEqual((await service.call('shell.toggleTray', {})).result, { success: true, visible: false });
  assert.deepEqual((await service.call('shell.toggleMiniWindow', {})).result, { success: true, enabled: true });
});

test('observability.selfCheck 返回本机实测状态聚合，不发网络请求', async (t) => {
  freshService(t);
  const r = await service.call('observability.selfCheck', {});
  assert.equal(r.ok, true);
  assert.ok(['ok', 'warn', 'unknown'].includes(r.result.overall), r.result.overall);
  const names = r.result.checks.map((item) => item.name);
  for (const name of ['profile', 'routes', 'cover', 'download', 'streaming', 'service']) {
    assert.ok(names.includes(name), name);
  }
  for (const item of r.result.checks) {
    assert.ok(['ok', 'warn', 'error', 'unknown'].includes(item.status), item.name);
    assert.equal(typeof item.detail, 'string');
  }
  const profile = r.result.checks.find((item) => item.name === 'profile');
  assert.equal(profile.status, 'ok');
  assert.match(profile.detail, /基线 v/);
  const download = r.result.checks.find((item) => item.name === 'download');
  assert.equal(download.status, 'unknown', '执行器未启动时如实报 unknown，不预建');
});

test('动作抛错只返回 { ok:false }，服务不垮', async (t) => {
  freshService(t);
  service.register('test.throws', () => { throw new Error('boom-test'); });
  const r = await service.call('test.throws');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'boom-test');
  const ping = await service.call('core.ping');
  assert.equal(ping.ok, true);
});

test('动作超时返回 timeout 错误，不挂住调用方', async (t) => {
  freshService(t);
  service.register('test.slow', async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { late: true };
  }, { timeoutMs: 50 });
  const started = Date.now();
  const r = await service.call('test.slow');
  assert.equal(r.ok, false);
  assert.match(r.error, /action timeout: test\.slow/);
  assert.ok(Date.now() - started < 400, '超时应在 400ms 内返回');
});

test('cover.resolve 只有原 URL 时返回纯函数降级候选（不发网络）', async (t) => {
  freshService(t);
  const r = await service.call('cover.resolve', {
    url: 'https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/placeholder~tplv-noop.jpeg',
  });
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.result.candidates) && r.result.candidates.length >= 1);
  assert.ok(r.result.candidates.every((c) => c.startsWith('https://')));
});

test('cover.resolve 接完整 getCover：storedCover 路径无网络复活', async (t) => {
  const { dir } = freshService(t);
  coverResolver.configure({
    userDataDir: dir,
    fetchImage: async () => fakeJpegBytes(),
  });
  const r = await service.call('cover.resolve', {
    seriesId: 'test-series',
    storedCover: 'https://p3-novel.byteimg.com/novel-pic/abc123~tplv-noop.jpeg',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.source, 'stored-cover');
  // 复活成功后封面已落盘为本地字节缓存，返回 file:// 地址。
  assert.equal(typeof r.result.cover, 'string');
  assert.ok(r.result.cover.length > 0);
  assert.ok(r.result.localFile.length > 0);
});

test('cover.stats 返回缓存统计', async (t) => {
  freshService(t);
  const r = await service.call('cover.stats');
  assert.equal(r.ok, true);
  assert.equal(typeof r.result.urlEntries, 'number');
  assert.equal(typeof r.result.byteFiles, 'number');
  assert.equal(typeof r.result.byteCapBytes, 'number');
});

test('observability.health 返回各路由熔断状态与有效顺序', async (t) => {
  freshService(t);
  const r = await service.call('observability.health');
  assert.equal(r.ok, true);
  assert.deepEqual(r.result.routes.map((item) => item.route), ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.deepEqual(r.result.effectiveOrder, ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  for (const item of r.result.routes) {
    assert.equal(item.inBackoff, false);
    assert.equal(item.remainingBackoffMs, 0);
  }
});

test('observability.log 返回当日诊断日志汇总（无日志时为空汇总）', async (t) => {
  freshService(t);
  const r = await service.call('observability.log');
  assert.equal(r.ok, true);
  assert.equal(r.result.exists, false);
  assert.equal(r.result.total, 0);
});

test('IPC 白名单：只放行已注册动作', (t) => {
  freshService(t);
  assert.equal(service.isKnownAction('core.ping'), true);
  assert.equal(service.isKnownAction('cover.resolve'), true);
  assert.equal(service.isKnownAction('stream.resolve'), true); // 占位动作也是已知动作
  assert.equal(service.isKnownAction('shell.exec'), false);
  assert.equal(service.isKnownAction('get-episode-danmaku'), false);
  assert.equal(service.isKnownAction(''), false);
  assert.equal(service.isKnownAction(null), false);
  assert.equal(service.isKnownAction(42), false);
  const listed = service.listActions().map((item) => item.action);
  assert.ok(listed.includes('core.ping') && listed.includes('observability.health'));
  assert.ok(listed.filter((a) => a.startsWith('cover.')).length >= 3);
  assert.ok(listed.filter((a) => a.startsWith('stream.')).length >= 2);
});

test('参数脱敏：敏感键替换、循环引用不抛、非对象参数拒绝', async (t) => {
  freshService(t);
  service.register('test.echo', (params) => params);
  const r = await service.call('test.echo', {
    title: 'ok', token: 'secret-token', nested: { password: 'p', keep: 1 },
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.token, '[redacted]');
  assert.equal(r.result.nested.password, '[redacted]');
  assert.equal(r.result.nested.keep, 1);
  assert.equal(r.result.title, 'ok');
  const circular = { a: 1 };
  circular.self = circular;
  const bad = await service.call('test.echo', circular);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /JSON-serializable/);
  const notObject = await service.call('test.echo', 'a-string');
  assert.equal(notObject.ok, false);
  assert.match(notObject.error, /must be a JSON object/);
});

test('错误脱敏：异常信息里的内部路径不外泄', async (t) => {
  freshService(t);
  service.register('test.leaks-path', () => {
    throw new Error(`read failed at ${path.join(os.homedir(), 'secret', 'file.txt')}`);
  });
  const r = await service.call('test.leaks-path');
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes(os.homedir()), r.error);
  assert.ok(!r.error.includes('/home/'), r.error);
  assert.ok(r.error.includes('[path]'), r.error);
});

test('验签失败拒绝加载：篡改后的 profile 不激活、旧 profile 保留', async (t) => {
  const { dir } = freshService(t);
  const key = makeTestKey();
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'profile_default.json'), 'utf8'));
  const tampered = { ...baseline, profile_version: '2099.01.01-1' };
  const tamperedBytes = Buffer.from(JSON.stringify(tampered), 'utf8');
  // 用测试密钥签篡改内容：签名本身有效，但不是发布密钥签的。
  const goodSigForTampered = signBytes(tamperedBytes, key.privateKey);
  const activated = profileModule.activateProfile(tamperedBytes, goodSigForTampered, {
    cacheDir: dir, persist: false,
  });
  assert.equal(activated.ok, false);
  assert.match(activated.error, /签名不匹配/);
  assert.equal(activated.keptVersion, '2026.12.05-1');
  // 验签函数本身：正确签名过、内容被改一个字节即失败。
  const goodSig = signBytes(tamperedBytes, key.privateKey);
  const check = profileModule.verifyProfile(tamperedBytes, goodSig, key.publicKeyBase64);
  assert.equal(check.ok, true);
  const mutated = Buffer.from(tamperedBytes);
  mutated[mutated.length - 2] = mutated[mutated.length - 2] === 0x30 ? 0x31 : 0x30;
  const checkMutated = profileModule.verifyProfile(mutated, goodSig, key.publicKeyBase64);
  assert.equal(checkMutated.ok, false);
  // 服务侧 core.profile 仍报告基线可用。
  const r = await service.call('core.profile');
  assert.equal(r.ok, true);
  assert.equal(r.result.available, true);
  assert.equal(r.result.version, '2026.12.05-1');
});

test('远端覆盖默认关闭：未配置时 refresh 明确拒绝、不发请求', async (t) => {
  freshService(t);
  const r = await service.call('core.profile.refresh');
  assert.equal(r.ok, false);
  assert.match(r.error, /not configured/);
  const status = await service.call('core.profile');
  assert.equal(status.result.remote.configured, false);
  assert.equal(status.result.remote.lastCheck.ok, false);
});

test('远端覆盖拒绝非 HTTPS 地址', async (t) => {
  service.__resetForTests();
  const dir = tempDir(t);
  service.init({ userDataDir: dir, profileRemoteUrl: 'http://example.invalid/profile.json' });
  const r = await service.call('core.profile.refresh');
  assert.equal(r.ok, false);
  assert.match(r.error, /HTTPS/);
});

test('远端覆盖不可达时返回明确错误、服务与旧 profile 不受影响', async (t) => {
  service.__resetForTests();
  const dir = tempDir(t);
  service.init({ userDataDir: dir, profileRemoteUrl: 'https://127.0.0.1:1/profile.json' });
  const r = await service.call('core.profile.refresh');
  assert.equal(r.ok, false);
  assert.ok(typeof r.error === 'string' && r.error.length > 0);
  const status = await service.call('core.profile');
  assert.equal(status.result.available, true);
  assert.equal(status.result.version, '2026.12.05-1');
});

test('init 永不抛：profile 配置非法时服务照常起、错误记在 core.profile 的 lastError 里', async (t) => {
  service.__resetForTests();
  const dir = tempDir(t);
  let status;
  assert.doesNotThrow(() => {
    // 非法公钥：protocol-profile.init 在 decodePublicKey 处抛错，服务层兜底接住。
    status = service.init({ userDataDir: dir, publicKey: 'not-a-key' });
  });
  assert.equal(typeof status, 'object');
  const r = await service.call('core.profile');
  assert.equal(r.ok, true);
  assert.match(r.result.lastError, /协议 profile 加载失败/);
  const ping = await service.call('core.ping');
  assert.equal(ping.ok, true);
});

test('shutdown 后停服：后续调用返回 service stopped', async (t) => {
  freshService(t);
  service.shutdown();
  const r = await service.call('core.ping');
  assert.equal(r.ok, false);
  assert.match(r.error, /service stopped/);
  service.__resetForTests();
});

// ---------------------------------------------------------------- Phase 2 接线：stream / playback / catalog.nextSeason
const streamResolver = require('./stream-resolver');
const streamingPlayback = require('./streaming-playback');

function fakeResolved(overrides = {}) {
  return {
    url: 'https://qznovelvod.com/ep.mp4',
    contentKey: '287216bfa89e662a0f748120c305e199',
    spadeA: 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==',
    codec: 'h264', source: 'app', vid: '123456',
    variants: [{ url: 'https://qznovelvod.com/ep.mp4', codec: 'h264', quality: '1080p', width: 1080, height: 1920 }],
    qualities: [
      { label: '1080p', pixels: 1080, codec: 'h264' },
      { label: '720p', pixels: 720, codec: 'h264' },
    ],
    defaultQuality: '1080p',
    fallbackChain: ['1080p', '720p', 'auto'],
    channel: 'video_model', endpoint: '', signed: true, attempts: [],
    ...overrides,
  };
}

// 取流注入：freshService 之后调（freshService 会复位 resolver）。
// resolve 为函数时按调用计次；为 Error 时每次取流都抛；缺省返回 fakeResolved。
function injectResolver(t, { resolve, fallback } = {}) {
  let calls = 0;
  streamResolver.__resetForTests();
  streamResolver.configure({
    fetchVideoModelPlayUrl: async (vid, options) => {
      calls += 1;
      if (typeof resolve === 'function') return resolve(vid, options, calls);
      if (resolve instanceof Error) throw resolve;
      return resolve ?? fakeResolved();
    },
    fetchPlayUrlSingle: async () => fallback ?? { url: null, error: '无', code: 'SOURCE_UNAVAILABLE' },
  });
  t.after(() => streamResolver.__resetForTests());
  return { calls: () => calls };
}

test('stream.resolve：返回归一化结果，密钥不出返回体', async (t) => {
  freshService(t);
  injectResolver(t, {});
  const r = await service.call('stream.resolve', { vid: '123456', seriesId: '111' });
  assert.equal(r.ok, true);
  assert.equal(r.result.channel, 'video_model');
  assert.equal(r.result.url, 'https://qznovelvod.com/ep.mp4');
  assert.equal(r.result.defaultQuality, '1080p');
  assert.equal(r.result.hasDecryptKey, true);
  assert.equal('contentKey' in r.result, false, 'contentKey 不得出 service');
  assert.equal('spadeA' in r.result, false, 'spadeA 不得出 service');
});

test('stream.resolve 失败只返回 {ok:false}，服务不垮', async (t) => {
  freshService(t);
  injectResolver(t, { resolve: Object.assign(new Error('无片源'), { code: 'SOURCE_UNAVAILABLE' }) });
  const r = await service.call('stream.resolve', { vid: '123456' });
  assert.equal(r.ok, false);
  const ping = await service.call('core.ping');
  assert.equal(ping.ok, true);
});

test('stream.routes：主通道 + 回退链 + 签名轨 + 冲突未决标注', async (t) => {
  freshService(t);
  const r = await service.call('stream.routes', {});
  assert.equal(r.ok, true);
  assert.equal(r.result.primary.channel, 'video_model');
  assert.deepEqual(r.result.fallback.order, ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.equal(r.result.signTrack.mode, 'local');
  assert.match(r.result.multiVideoModelConflict, /unresolved/);
});

test('playback.quality：有序画质列表 + 默认最高档 + 降档链', async (t) => {
  freshService(t);
  injectResolver(t, {});
  const r = await service.call('playback.quality', { vid: '123456' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.result.qualities.map((q) => q.label), ['1080p', '720p']);
  assert.equal(r.result.defaultQuality, '1080p');
  assert.deepEqual(r.result.fallbackChain, ['1080p', '720p', 'auto']);
  assert.equal(r.result.current, '1080p');
  const manual = await service.call('playback.quality', { vid: '123456', quality: '720p' });
  assert.equal(manual.result.current, '720p', '手动切画质优先于默认');
});

test('playback.prepare：bytevc2 不进流式，回 whole-episode 且不抛错', async (t) => {
  freshService(t);
  injectResolver(t, { resolve: fakeResolved({ codec: 'bytevc2', spadeA: null, contentKey: null }) });
  const r = await service.call('playback.prepare', { vid: '123456' });
  assert.equal(r.ok, true);
  assert.equal(r.result.streaming.ready, false);
  assert.equal(r.result.streaming.fallback, 'whole-episode');
  assert.equal(r.result.url, 'https://qznovelvod.com/ep.mp4');
  assert.equal('contentKey' in r.result, false);
});

test('playback.prepare：流式就绪后注册 plan，第二次 prepare 命中缓存不再取流', async (t) => {
  freshService(t);
  const counter = injectResolver(t, {});
  // 建计划本身由 streaming-playback.test.cjs 覆盖；这里只验 service 的编排：
  // resolve → 准入 → 建计划 → 注册 → 二次命中。用 stub plan，避免真网。
  const fakePlan = { size: 1000, memoryBytes: 200, fetchImpl: async () => { throw new Error('no fetch'); } };
  const origBuild = streamingPlayback.tryCreateStreamingPlan;
  streamingPlayback.tryCreateStreamingPlan = async () => ({ plan: fakePlan, error: null });
  t.after(() => { streamingPlayback.tryCreateStreamingPlan = origBuild; });
  const first = await service.call('playback.prepare', { vid: '123456' });
  assert.equal(first.ok, true);
  assert.equal(first.result.streaming.ready, true);
  assert.equal(first.result.streaming.cached, false);
  assert.equal(first.result.streaming.planKey, 'play:123456:auto');
  assert.equal(first.result.streaming.memoryBytes, 200, '记账用 memoryBytes，不用整集大小');
  assert.equal(counter.calls(), 1);
  const second = await service.call('playback.prepare', { vid: '123456' });
  assert.equal(second.ok, true);
  assert.equal(second.result.streaming.ready, true);
  assert.equal(second.result.streaming.cached, true, '第二次应命中缓存，直接续上');
  assert.equal(counter.calls(), 1, '缓存命中时不应重新取流');
  streamingPlayback.releaseStreamingPlan('play:123456:auto');
});

test('playback.prepare：建计划失败时回 whole-episode，错误写明原因', async (t) => {
  freshService(t);
  injectResolver(t, {});
  const origBuild = streamingPlayback.tryCreateStreamingPlan;
  streamingPlayback.tryCreateStreamingPlan = async () => ({ plan: null, error: { code: 'FETCH_FAILED', message: 'CDN 拉不到 moov' } });
  t.after(() => { streamingPlayback.tryCreateStreamingPlan = origBuild; });
  const r = await service.call('playback.prepare', { vid: '123456' });
  assert.equal(r.ok, true);
  assert.equal(r.result.streaming.ready, false);
  assert.equal(r.result.streaming.fallback, 'whole-episode');
  assert.match(r.result.streaming.error, /FETCH_FAILED/);
});

test('playback.prefetch：只返回就绪状态，不返回 URL；失败只返回 {ok:false}', async (t) => {
  freshService(t);
  injectResolver(t, { resolve: fakeResolved({ codec: 'bytevc2', spadeA: null, contentKey: null }) });
  const r = await service.call('playback.prefetch', { vid: '123456', seriesId: '111' });
  assert.equal(r.ok, true, '预取本身成功调用（内容不可流式也只记 ready:false）');
  assert.equal(r.result.ready, false);
  assert.equal(r.result.vid, '123456');
  assert.equal('url' in r.result, false, '预取不返回 URL，切集时再调 prepare');
  injectResolver(t, { resolve: Object.assign(new Error('无片源'), { code: 'SOURCE_UNAVAILABLE' }) });
  const failed = await service.call('playback.prefetch', { vid: '123456', seriesId: '111' });
  assert.equal(failed.ok, false, '预取失败只返回 {ok:false}，不影响当前播放');
  const ping = await service.call('core.ping');
  assert.equal(ping.ok, true);
});

test('catalog.nextSeason：找到下一季给第 1 集；找不到返回 found:false', async (t) => {
  freshService(t);
  service.__setSeasonSearchForTests(async (keyword) => {
    if (keyword === '某某剧') {
      return { success: true, results: [
        { series_id: '100001', series_title: '某某剧第2季' },
        { series_id: '100002', series_title: '某某剧第3季' },
      ] };
    }
    return { success: true, results: [] };
  });
  t.after(() => service.__setSeasonSearchForTests(null));
  const found = await service.call('catalog.nextSeason', { seriesId: '100001', seriesTitle: '某某剧第2季' });
  assert.equal(found.ok, true);
  assert.equal(found.result.found, true);
  assert.equal(found.result.nextSeriesId, '100002');
  assert.equal(found.result.episodeIndex, 1);
  const missing = await service.call('catalog.nextSeason', { seriesId: '100001', seriesTitle: '某某剧第9季' });
  assert.equal(missing.ok, true);
  assert.equal(missing.result.found, false, '找不到下一季时停在季末，别乱跳');
  const bad = await service.call('catalog.nextSeason', { seriesId: 'abc', seriesTitle: '某某剧第2季' });
  assert.equal(bad.ok, false);
});

// ---------------------------------------------------------------- Phase 3 接线：cover.prefetch / cover.stats / placeholder
const coverPrefetch = require('./cover-prefetch');

test('cover.prefetch：详情页打开即入队，后台解析，立即返回不阻塞', async (t) => {
  freshService(t);
  const seen = [];
  coverPrefetch.configure({
    resolveCover: async (job) => {
      seen.push(job.seriesId);
      return { cover: `https://example.com/${job.seriesId}.jpeg`, source: 'test', fromCache: false };
    },
  });
  t.after(() => coverPrefetch.__resetForTests());
  const r = await service.call('cover.prefetch', { seriesId: '100001', title: '某某剧第2季', episodeCount: 50 });
  assert.equal(r.ok, true);
  assert.equal(r.result.enqueued, 1);
  assert.equal(r.result.nextSeason.found, false);
  assert.equal(await coverPrefetch.waitForIdle(5000), true);
  assert.deepEqual(seen, ['100001']);
  assert.equal(coverPrefetch.getState().resolved, 1);
});

test('cover.prefetch：seasons 跟在主剧后面；prefetchNextSeason 复用找季逻辑', async (t) => {
  freshService(t);
  coverPrefetch.configure({ resolveCover: async () => ({ cover: 'https://example.com/x.jpeg' }) });
  t.after(() => coverPrefetch.__resetForTests());
  service.__setSeasonSearchForTests(async (keyword) => {
    if (keyword === '某某剧') {
      return { success: true, results: [
        { series_id: '100001', series_title: '某某剧第2季' },
        { series_id: '100002', series_title: '某某剧第3季' },
      ] };
    }
    return { success: true, results: [] };
  });
  t.after(() => service.__setSeasonSearchForTests(null));
  const r = await service.call('cover.prefetch', {
    seriesId: '100001', title: '某某剧第2季', episodeCount: 50,
    seasons: [{ seriesId: '100003', title: '某某剧第4季', episodeCount: 48 }],
    prefetchNextSeason: true,
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.nextSeason.found, true);
  assert.equal(r.result.nextSeason.nextSeriesId, '100002');
  assert.equal(await coverPrefetch.waitForIdle(5000), true);
  assert.equal(coverPrefetch.getState().done, 3, '主剧 + seasons 里 1 季 + 下一季 = 3 个 job');
});

test('cover.prefetch：seriesId 与 title 都没有时返回 {ok:false}', async (t) => {
  freshService(t);
  const r = await service.call('cover.prefetch', {});
  assert.equal(r.ok, false);
  assert.match(r.error, /至少给一个/);
});

test('cover.stats 含失败率埋点与预解析队列状态', async (t) => {
  freshService(t);
  const r = await service.call('cover.stats');
  assert.equal(r.ok, true);
  assert.equal(typeof r.result.failureRate, 'number');
  assert.equal(typeof r.result.requests, 'number');
  assert.equal(typeof r.result.resolved, 'number');
  assert.equal(typeof r.result.empty, 'number');
  assert.ok(r.result.prefetch && Array.isArray(r.result.prefetch.queued));
  assert.equal(typeof r.result.prefetch.done, 'number');
});

test('cover.resolve 返回结果总带排版卡 placeholder', async (t) => {
  const { dir } = freshService(t);
  coverResolver.configure({
    userDataDir: dir,
    fetchImage: async () => fakeJpegBytes(),
  });
  const r = await service.call('cover.resolve', {
    seriesId: 'test-series',
    storedCover: 'https://p3-novel.byteimg.com/novel-pic/abc123~tplv-noop.jpeg',
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.placeholder.tier, 'typography');
  assert.equal(r.result.placeholder.title, 'test-series');
});

// ---- Phase 4：弹幕 + 下载 ----

const DANMAKU_SERIES = '7503745441910017049';
const DANMAKU_VID = '7503780574541122622';

// 100 字节假片源：Range 感知，离线。
function fakeDownloadFetch(data) {
  return async (url, { headers = {} } = {}) => {
    const range = headers.Range || headers.range;
    let start = 0;
    let status = 200;
    if (typeof range === 'string') {
      const match = /^bytes=(\d+)-/.exec(range);
      if (match) { start = Number(match[1]); status = 206; }
    }
    const slice = data.subarray(start);
    return {
      status,
      headers: {
        get(name) {
          const lower = String(name).toLowerCase();
          if (lower === 'content-range') return status === 206 ? `bytes ${start}-${data.length - 1}/${data.length}` : null;
          if (lower === 'content-length') return String(data.length);
          return null;
        },
      },
      body: new ReadableStream({
        start(controller) { controller.enqueue(slice); controller.close(); },
      }),
    };
  };
}

function fakeDownloadResolve() {
  return async () => ({
    url: 'https://cdn.example.test/v.mp4',
    codec: 'h264',
    qualities: ['1080p', '720p'],
    defaultQuality: '1080p',
    fallbackChain: ['1080p', '720p', 'auto'],
    contentKey: null,
    spadeA: null,
    source: 'test',
    channel: 'test',
  });
}

test('danmaku.fetch 接真实取源：非法编号直接拒绝，不发网络', async (t) => {
  freshService(t);
  const r = await service.call('danmaku.fetch', { seriesId: 'hema:123', vid: '1' });
  assert.equal(r.ok, true);
  assert.equal(r.result.success, false);
  assert.match(r.result.error, /仅红果来源/);
});

test('danmaku.layout：纯函数轨道分配，播放器接线点', async (t) => {
  freshService(t);
  const r = await service.call('danmaku.layout', {
    items: [
      { time: 1, text: '好家伙', color: '#FFFFFF', mode: 'scroll', likes: 0, id: '' },
      { time: 1, text: '第二条', color: '#FFFFFF', mode: 'scroll', likes: 0, id: '' },
    ],
    now: 0,
    width: 1280,
    trackCount: 2,
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.placed.length, 2);
  assert.deepEqual(r.result.placed.map((entry) => entry.track), [0, 1]);
  assert.equal(r.result.stats.speedPxPerSec, 130);
});

test('danmaku.send 未登录时返回明确的 NOT_LOGGED_IN（不静默失败）', async (t) => {
  freshService(t);
  const r = await service.call('danmaku.send', {
    seriesId: DANMAKU_SERIES, vid: DANMAKU_VID, text: '好家伙',
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.success, false);
  assert.equal(r.result.code, 'NOT_LOGGED_IN');
  assert.match(r.result.error, /需先登录/);
});

test('danmaku.send 已登录但发送通道未接线时返回 SEND_NOT_WIRED', async (t) => {
  freshService(t);
  service.__setLoginStatusProviderForTests(async () => ({ loggedIn: true }));
  const r = await service.call('danmaku.send', {
    seriesId: DANMAKU_SERIES, vid: DANMAKU_VID, text: '好家伙',
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.success, false);
  assert.equal(r.result.code, 'SEND_NOT_WIRED');
});

test('download.create 单集 + list + 完成落盘（假取流/假传输，离线）', async (t) => {
  const { dir } = freshService(t);
  const data = Buffer.alloc(100);
  for (let i = 0; i < 100; i++) data[i] = i % 251;
  service.__setDownloadDepsForTests({
    resolveStream: fakeDownloadResolve(),
    fetchImpl: fakeDownloadFetch(data),
  });
  const created = await service.call('download.create', {
    seriesId: DANMAKU_SERIES, seriesTitle: '剧名', vid: DANMAKU_VID, vidIndex: 1,
    episodeTitle: '第一集', episodeCount: 10,
  });
  assert.equal(created.ok, true);
  assert.equal(created.result.created.length, 1);
  assert.equal(created.result.errors.length, 0);
  const taskId = created.result.created[0].id;
  let view = null;
  for (let attempt = 0; attempt < 100; attempt++) {
    const listed = await service.call('download.list', {});
    view = listed.result.find((entry) => entry.id === taskId);
    if (view && (view.status === 'completed' || view.status === 'failed')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(view.status, 'completed', view.error || '');
  assert.equal(view.verified, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'downloads', '剧名', '01 - 第一集.mp4')), data);
});

test('download.create 批量选集：selection 过滤 + 缺 vid 的集进 errors', async (t) => {
  const { dir } = freshService(t);
  service.__setDownloadDepsForTests({
    resolveStream: fakeDownloadResolve(),
    fetchImpl: fakeDownloadFetch(Buffer.alloc(10)),
  });
  const r = await service.call('download.create', {
    seriesId: DANMAKU_SERIES, seriesTitle: '剧名', episodeCount: 10,
    episodes: [
      { vidIndex: 1, vid: DANMAKU_VID, episodeTitle: '第一集' },
      { vidIndex: 2, vid: '7503780574541122623', episodeTitle: '第二集' },
      { vidIndex: 3, vid: '7503780574541122624', episodeTitle: '第三集' },
    ],
    selection: '1-2',
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.created.length, 2);
  assert.equal(r.result.errors.length, 0);
  const listed = await service.call('download.list', {});
  assert.equal(listed.result.length, 2);
  // 取消，避免后台下载跑完污染 tmpdir（不影响断言）
  for (const entry of listed.result) await service.call('download.cancel', { taskId: entry.id });
  assert.equal((await service.call('download.list', {})).result.length, 0);
});

test('download.create 参数错误进 errors，不抛到服务外', async (t) => {
  freshService(t);
  const r = await service.call('download.create', {
    seriesId: DANMAKU_SERIES, seriesTitle: '剧名', vid: 'abc', vidIndex: 1,
  });
  assert.equal(r.ok, true);
  assert.equal(r.result.created.length, 0);
  assert.equal(r.result.errors.length, 1);
  assert.match(r.result.errors[0].error, /vid/);
});

test('download.pause/resume/cancel 走服务动作（假传输慢速流）', async (t) => {
  freshService(t);
  const data = Buffer.alloc(120);
  const slowFetch = async (url, { headers = {} } = {}) => {
    const range = headers.Range || headers.range;
    let start = 0;
    let status = 200;
    if (typeof range === 'string') {
      const match = /^bytes=(\d+)-/.exec(range);
      if (match) { start = Number(match[1]); status = 206; }
    }
    const slice = data.subarray(start);
    return {
      status,
      headers: {
        get(name) {
          const lower = String(name).toLowerCase();
          if (lower === 'content-range') return status === 206 ? `bytes ${start}-${data.length - 1}/${data.length}` : null;
          if (lower === 'content-length') return String(data.length);
          return null;
        },
      },
      body: new ReadableStream({
        async start(controller) {
          for (let offset = 0; offset < slice.length; offset += 10) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            controller.enqueue(slice.subarray(offset, Math.min(slice.length, offset + 10)));
          }
          controller.close();
        },
      }),
    };
  };
  service.__setDownloadDepsForTests({ resolveStream: fakeDownloadResolve(), fetchImpl: slowFetch });
  const created = await service.call('download.create', {
    seriesId: DANMAKU_SERIES, seriesTitle: '剧名', vid: DANMAKU_VID, vidIndex: 5, episodeTitle: '第五集',
  });
  const taskId = created.result.created[0].id;
  let view = null;
  for (let attempt = 0; attempt < 100; attempt++) {
    const listed = await service.call('download.list', {});
    view = listed.result.find((entry) => entry.id === taskId);
    if (view && view.downloadedBytes > 0 && view.downloadedBytes < 120) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(view && view.downloadedBytes > 0, '应已下出部分字节');
  const paused = await service.call('download.pause', { taskId });
  assert.equal(paused.ok, true);
  assert.equal(paused.result.status, 'stopped');
  const resumed = await service.call('download.resume', { taskId });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.result.started, true);
  const cancelled = await service.call('download.cancel', { taskId });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.result.removed, true);
  assert.equal((await service.call('download.list', {})).result.length, 0);
});
