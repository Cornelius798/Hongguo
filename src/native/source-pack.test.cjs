const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  canonicalize, createSourcePackService,
  decodeEnvelope, parsePack, validatePack,
} = require('./source-pack');
const policy = require('./source-policy');

function makeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { id: 'test-key', publicKey, privateKey, keyring: { 'test-key': publicKey } };
}

function packEnvelope(key, revision, routes = [{ id: 'video_tab', order: 1 }]) {
  const payload = {
    format: 2,
    id: 'hongguo-playback',
    keyId: key.id,
    revision,
    issuedAt: '2026-11-25T00:00:00.000Z',
    policy: { routes },
  };
  const raw = Buffer.from(canonicalize(payload));
  return {
    format: 2,
    keyId: key.id,
    payload: raw.toString('base64'),
    signature: crypto.sign(null, raw, key.privateKey).toString('base64'),
  };
}

test('local signed packs load from bundled/saved state and roll back from seeded state', async () => {
  const key = makeKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-source-pack-'));
  const filePath = path.join(dir, 'state.json');
  fs.writeFileSync(filePath, JSON.stringify({
    enabled: true,
    activeEnvelope: packEnvelope(key, 2),
    activeSource: 'saved',
    previousEnvelope: packEnvelope(key, 1),
    previousSource: 'saved',
  }));
  const service = createSourcePackService({
    filePath, keyring: key.keyring, bundledEnvelope: packEnvelope(key, 1),
  });
  assert.equal(service.status().revision, 2);
  assert.equal(service.status().source, 'saved');
  assert.equal(policy.getPolicy().revision, 2);
  assert.equal((await service.rollback()).rolledBack, true);
  assert.equal(service.status().revision, 1);
  assert.equal(policy.getPolicy().revision, 1);
  fs.rmSync(dir, { recursive: true, force: true });
  policy.setPolicy(null);
});

test('newer bundled pack wins over an older signed saved pack after upgrade', () => {
  const key = makeKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-source-pack-upgrade-'));
  const filePath = path.join(dir, 'state.json');
  fs.writeFileSync(filePath, JSON.stringify({
    enabled: true,
    activeEnvelope: packEnvelope(key, 2),
    activeSource: 'saved',
  }));
  const service = createSourcePackService({
    filePath, keyring: key.keyring, bundledEnvelope: packEnvelope(key, 5),
  });
  assert.equal(service.status().revision, 5);
  assert.equal(service.status().source, 'embedded');
  assert.equal(policy.getPolicy().revision, 5);
  fs.rmSync(dir, { recursive: true, force: true });
  policy.setPolicy(null);
});

test('check never fetches remotely and never changes the active policy', async () => {
  const key = makeKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-source-pack-nofetch-'));
  const filePath = path.join(dir, 'state.json');
  const service = createSourcePackService({
    filePath, keyring: key.keyring, bundledEnvelope: packEnvelope(key, 3),
    // 即使调用方误传 request，服务也不应使用它（工厂已不再接收该参数）。
    request: async () => { throw new Error('must not fetch'); },
  });
  assert.equal(policy.getPolicy().revision, 3);
  const checked = await service.check({ force: true });
  assert.equal(checked.revision, 3);
  assert.equal(checked.updated, undefined);
  assert.equal(checked.upToDate, undefined);
  assert.equal(policy.getPolicy().revision, 3);
  fs.rmSync(dir, { recursive: true, force: true });
  policy.setPolicy(null);
});

test('checked-in author pack no longer validates: no built-in author keys remain', () => {
  const envelope = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../source-packs/hongguo-playback.pack.json'), 'utf8'));
  // 默认空 keyring 拒绝作者签名的包；调用方必须显式传入自己的 keyring 才能用本地包。
  assert.throws(() => decodeEnvelope(envelope), /未知签名密钥/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-source-pack-author-'));
  const service = createSourcePackService({
    filePath: path.join(dir, 'state.json'), bundledEnvelope: envelope,
  });
  assert.equal(service.status().revision, 0);
  assert.equal(service.status().source, 'embedded');
  assert.equal(policy.getPolicy().revision, 0);
  fs.rmSync(dir, { recursive: true, force: true });
  policy.setPolicy(null);
});

test('decodeEnvelope rejects prototype property names as keyId', () => {
  const key = makeKey();
  const env = packEnvelope(key, 1);
  assert.throws(() => decodeEnvelope({ ...env, keyId: 'toString' }, key.keyring), /未知签名密钥/);
});

test('a single persistence failure does not poison future source pack operations', async () => {
  const key = makeKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-source-pack-recover-'));
  const blocker = path.join(dir, 'state.json');
  fs.mkdirSync(blocker); // directory at filePath forces rename/write failure
  const service = createSourcePackService({
    filePath: blocker, keyring: key.keyring,
  });
  await assert.rejects(service.setEnabled(false));
  fs.rmdirSync(blocker);
  const recovered = await service.setEnabled(false);
  assert.equal(recovered.enabled, false);
  fs.rmSync(dir, { recursive: true, force: true });
  policy.setPolicy(null);
});
