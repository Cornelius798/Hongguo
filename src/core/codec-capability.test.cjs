const assert = require('node:assert/strict');
const { test } = require('node:test');
const codec = require('./codec-capability');

test('codec capability defaults to playable before any probe', () => {
  codec.reset();
  assert.deepEqual(codec.getCodecCapability(), { h264: null, hevc: null, softwareDecode: false });
  assert.equal(codec.isHevcPlayable(), true);
  assert.equal(codec.isCodecPlayable('hevc'), true);
  assert.equal(codec.isCodecPlayable('h264'), true);
  assert.equal(codec.isCodecPlayable(''), true);
  codec.reset();
});

test('HEVC reported unsupported filters HEVC candidates but keeps H.264', () => {
  codec.reset();
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  assert.equal(codec.isHevcPlayable(), false);
  assert.equal(codec.isCodecPlayable('h264'), true);
  assert.equal(codec.isCodecPlayable('avc1'), true);
  assert.equal(codec.isCodecPlayable(''), true);
  for (const hevc of ['hevc', 'h265', 'h265_hvc1', 'hvc1', 'hev1', 'bytevc1', 'HEVC', 'HVC1']) {
    assert.equal(codec.isCodecPlayable(hevc), false, hevc);
  }
  // bytevc2 is NOT HEVC-family for this filter: it has its own transcode path.
  assert.equal(codec.isCodecPlayable('bytevc2'), true);
  codec.reset();
});

test('software decode makes HEVC playable even without native support', () => {
  codec.reset();
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: true });
  assert.equal(codec.isHevcPlayable(), true);
  assert.equal(codec.isCodecPlayable('hevc'), true);
  assert.equal(codec.isCodecPlayable('hvc1'), true);
  codec.reset();
});

test('compat transcode requests always pass the codec filter', () => {
  codec.reset();
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  assert.equal(codec.isCodecPlayable('hevc', { forTranscode: true }), true);
  assert.equal(codec.isCodecPlayable('hvc1', { forTranscode: true }), true);
  // ...but only when the caller actually asks for transcode.
  assert.equal(codec.isCodecPlayable('hevc', { forTranscode: false }), false);
  codec.reset();
});

test('capability reports ignore non-boolean fields and keep prior values', () => {
  codec.reset();
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  codec.setCodecCapability({ hevc: 'yes', softwareDecode: 1, extra: true });
  assert.deepEqual(codec.getCodecCapability(), { h264: true, hevc: false, softwareDecode: false });
  codec.setCodecCapability({ softwareDecode: true });
  assert.deepEqual(codec.getCodecCapability(), { h264: true, hevc: false, softwareDecode: true });
  codec.reset();
});
