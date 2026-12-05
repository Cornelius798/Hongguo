// Tests for the 1-4 codec filter (v3.0 Phase 1): filterCodecCandidates under
// both capability profiles — HEVC supported vs unsupported — exercising the
// top-result decision and the candidates/variants promotion path.
// Note: hongguo.js loads plain Node modules only, so it can be required
// directly in node --test without Electron.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const codec = require('./codec-capability');
const { filterCodecCandidates } = require('./hongguo');

function hevcResult() {
  return {
    url: 'https://example.com/hevc.mp4', codec: 'hevc', source: 'app',
    candidates: [
      { url: 'https://example.com/hevc.mp4', codec: 'hevc' },
      { url: 'https://example.com/hevc-720.mp4', codec: 'hvc1' },
    ],
    variants: [
      { url: 'https://example.com/hevc.mp4', codec: 'hevc' },
    ],
  };
}

function mixedResult() {
  return {
    url: 'https://example.com/hevc.mp4', codec: 'hvc1', source: 'openhongguo',
    candidates: [
      { url: 'https://example.com/hevc.mp4', codec: 'hevc' },
      { url: 'https://example.com/h264.mp4', codec: 'h264' },
      { url: 'https://example.com/h264-720.mp4', codec: 'avc1' },
    ],
  };
}

test('HEVC unsupported: all-HEVC result is rejected, candidates emptied', () => {
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  try {
    const result = hevcResult();
    assert.equal(filterCodecCandidates(result), false);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.variants, []);
  } finally {
    codec.reset();
  }
});

test('HEVC unsupported: H.264 alternative in candidates is promoted', () => {
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  try {
    const result = mixedResult();
    assert.equal(filterCodecCandidates(result), true);
    assert.equal(result.url, 'https://example.com/h264.mp4');
    assert.equal(result.codec, 'h264');
    assert.ok(result.candidates.every(item => item.codec !== 'hevc' && item.codec !== 'hvc1'));
  } finally {
    codec.reset();
  }
});

test('HEVC unsupported: H.264 top result passes through untouched', () => {
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  try {
    const result = { url: 'https://example.com/h264.mp4', codec: 'h264', source: 'app',
      candidates: [{ url: 'https://example.com/h264.mp4', codec: 'h264' }] };
    assert.equal(filterCodecCandidates(result), true);
    assert.equal(result.url, 'https://example.com/h264.mp4');
    assert.equal(result.candidates.length, 1);
  } finally {
    codec.reset();
  }
});

test('HEVC supported: HEVC result passes through untouched', () => {
  codec.setCodecCapability({ h264: true, hevc: true, softwareDecode: false });
  try {
    const result = hevcResult();
    assert.equal(filterCodecCandidates(result), true);
    assert.equal(result.url, 'https://example.com/hevc.mp4');
    assert.equal(result.candidates.length, 2);
  } finally {
    codec.reset();
  }
});

test('HEVC unsupported but software decode on: HEVC result passes through', () => {
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: true });
  try {
    const result = hevcResult();
    assert.equal(filterCodecCandidates(result), true);
    assert.equal(result.url, 'https://example.com/hevc.mp4');
  } finally {
    codec.reset();
  }
});

test('unknown capability (no probe yet): HEVC result passes through', () => {
  codec.reset();
  const result = hevcResult();
  assert.equal(filterCodecCandidates(result), true);
  assert.equal(result.url, 'https://example.com/hevc.mp4');
});

test('missing codec and bytevc2 pass through (never filtered)', () => {
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  try {
    const noCodec = { url: 'https://example.com/x.mp4', source: 'web' };
    assert.equal(filterCodecCandidates(noCodec), true);
    const bvc2 = { url: 'https://example.com/bvc2.mp4', codec: 'bytevc2', source: 'app' };
    assert.equal(filterCodecCandidates(bvc2), true);
  } finally {
    codec.reset();
  }
});
