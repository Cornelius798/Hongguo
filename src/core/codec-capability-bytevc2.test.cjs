// ByteVC2 修法②（审计 3.0.2 第 1 项，Phase 2）：没 librempeg 时把 bytevc2
// 候选过滤掉。探测状态默认 null（未探测 → 视为可播，保持旧行为）；
// service.init 探测后显式置 true/false；false 时 isCodecPlayable('bytevc2')
// 返回 false，转码请求（forTranscode）除外。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codec = require('./codec-capability');
const { filterCodecCandidates } = require('./hongguo');

test('bytevc2：未探测时视为可播（保持旧行为）', () => {
  codec.reset();
  assert.equal(codec.isLibrempegAvailable(), null);
  assert.equal(codec.isCodecPlayable('bytevc2'), true);
  assert.equal(codec.isCodecPlayable('BYTEVC2'), true);
  codec.reset();
});

test('bytevc2：探测到 librempeg 不存在时不可播，存在时可播', () => {
  codec.reset();
  codec.setLibrempegAvailable(false);
  assert.equal(codec.isLibrempegAvailable(), false);
  assert.equal(codec.isCodecPlayable('bytevc2'), false);
  codec.setLibrempegAvailable(true);
  assert.equal(codec.isCodecPlayable('bytevc2'), true);
  // 非布尔值回到未探测态。
  codec.setLibrempegAvailable('yes');
  assert.equal(codec.isLibrempegAvailable(), null);
  assert.equal(codec.isCodecPlayable('bytevc2'), true);
  codec.reset();
});

test('bytevc2：转码请求不过滤（转码路径自己报 LOCAL_MEDIA_TOOL_ERROR）', () => {
  codec.reset();
  codec.setLibrempegAvailable(false);
  assert.equal(codec.isCodecPlayable('bytevc2', { forTranscode: true }), true);
  assert.equal(codec.isCodecPlayable('bytevc2', { forTranscode: false }), false);
  codec.reset();
});

test('bytevc2：无 librempeg 时 filterCodecCandidates 把 bytevc2 结果滤掉、提 H.264 上来', () => {
  codec.reset();
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  codec.setLibrempegAvailable(false);
  try {
    const onlyBvc2 = {
      url: 'https://example.com/bvc2.mp4', codec: 'bytevc2', source: 'app',
      variants: [{ url: 'https://example.com/bvc2.mp4', codec: 'bytevc2' }],
    };
    assert.equal(filterCodecCandidates(onlyBvc2), false);
    assert.deepEqual(onlyBvc2.variants, []);
    const mixed = {
      url: 'https://example.com/bvc2.mp4', codec: 'bytevc2', source: 'app',
      variants: [
        { url: 'https://example.com/bvc2.mp4', codec: 'bytevc2' },
        { url: 'https://example.com/h264.mp4', codec: 'h264' },
      ],
    };
    assert.equal(filterCodecCandidates(mixed), true);
    assert.equal(mixed.url, 'https://example.com/h264.mp4');
    assert.equal(mixed.codec, 'h264');
  } finally {
    codec.reset();
  }
});

test('bytevc2：有 librempeg 时 bytevc2 结果照常通过', () => {
  codec.reset();
  codec.setCodecCapability({ h264: true, hevc: false, softwareDecode: false });
  codec.setLibrempegAvailable(true);
  try {
    const result = {
      url: 'https://example.com/bvc2.mp4', codec: 'bytevc2', source: 'app',
      variants: [{ url: 'https://example.com/bvc2.mp4', codec: 'bytevc2' }],
    };
    assert.equal(filterCodecCandidates(result), true);
    assert.equal(result.url, 'https://example.com/bvc2.mp4');
  } finally {
    codec.reset();
  }
});

test('detectLibrempegAvailable：按平台名在 resources/bin 下找可执行文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-librempeg-'));
  try {
    const name = process.platform === 'win32' ? 'librempeg.exe' : 'librempeg';
    assert.equal(codec.detectLibrempegAvailable({ rootDir: dir }), false);
    fs.mkdirSync(path.join(dir, 'resources', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'bin', name), 'fake');
    assert.equal(codec.detectLibrempegAvailable({ rootDir: dir }), true);
    assert.equal(codec.detectLibrempegAvailable({ resourcesPath: path.join(dir, 'resources') }), true);
    assert.equal(codec.detectLibrempegAvailable({}), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
