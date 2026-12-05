const assert = require('node:assert/strict');
const { test } = require('node:test');
const { decryptInWorker, normalizeDecryptionKey } = require('./decrypt-worker.cjs');

test('normalizeDecryptionKey accepts a 16-byte Buffer or Uint8Array as-is', () => {
  const bytes = Buffer.from([...Array(16).keys()]);
  assert.deepEqual([...normalizeDecryptionKey(bytes)], [...bytes]);
  assert.ok(Buffer.isBuffer(normalizeDecryptionKey(bytes)));
  const view = new Uint8Array([...Array(16).keys()]);
  assert.deepEqual([...normalizeDecryptionKey(view)], [...view]);
  // A view into a larger buffer keeps only its own 16 bytes.
  const backing = Buffer.from([...Array(32).keys()]);
  const slice = new Uint8Array(backing.buffer, backing.byteOffset + 8, 16);
  assert.deepEqual([...normalizeDecryptionKey(slice)], [...Array(16).keys()].map(n => n + 8));
});

test('normalizeDecryptionKey hex-decodes a 32-char key string', () => {
  const key = normalizeDecryptionKey('00112233445566778899aabbccddeeff');
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.length, 16);
  assert.equal(key.toString('hex'), '00112233445566778899aabbccddeeff');
});

test('normalizeDecryptionKey rejects anything that is not exactly 16 bytes', () => {
  // A 16-char string must NOT silently become a wrong 16-byte key via UTF-8.
  assert.throws(() => normalizeDecryptionKey('0123456789abcdef'), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey('00112233445566778899aabbccddeef'), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey('00112233445566778899aabbccddeeff00'), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey('zz112233445566778899aabbccddeeff'), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey(Buffer.alloc(15)), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey(Buffer.alloc(32)), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey(null), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey(undefined), /解密密钥必须是 16 字节/);
  assert.throws(() => normalizeDecryptionKey(1234), /解密密钥必须是 16 字节/);
});

test('decryptInWorker fails explicitly on a non-16-byte key instead of decrypting with it', async () => {
  await assert.rejects(
    decryptInWorker({ buffer: Buffer.alloc(0), key: '0123456789abcdef' }),
    /解密密钥必须是 16 字节/,
  );
  await assert.rejects(
    decryptInWorker({ buffer: Buffer.alloc(0), key: Buffer.alloc(15) }),
    /解密密钥必须是 16 字节/,
  );
});
