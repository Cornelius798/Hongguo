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
  assert.equal(r.result.version, '1.0.0');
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

test('占位动作返回 not implemented，不提前实现业务', async (t) => {
  freshService(t);
  for (const action of ['cover.prefetch', 'stream.resolve', 'search.query', 'catalog.home',
    'library.history', 'account.status', 'danmaku.fetch', 'download.create',
    'playback.prepare', 'shell.bossKey', 'observability.selfCheck']) {
    const r = await service.call(action, {});
    assert.equal(r.ok, false, action);
    assert.equal(r.error, `not implemented: ${action}`);
  }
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
