'use strict';
/**
 * stream-decrypt-proxy 的测试。
 *
 * 注意：这里的“夹具”是内存里合成的 MP4 容器/密码学夹具（验证分片划分、
 * 逐样本解密、moov 重写、Seek 偏移），不是播放验收用的测试视频——播放
 * 验收仍按项目规则用真实下载的红果视频、静音测试。本文件不联网、不落盘、
 * 不发声，全部用注入的 fake fetch。
 *
 * 真值来源：
 *   - Spade-A：Phase 0 `scripts/check-spade-vectors.cjs` 的 zhangbaio 真值
 *     #1（spade_a -> key 287216bfa89e662a0f748120c305e199）。
 *   - 整文件解密：`./hongguo` 的 `decryptMp4Buffer`（已在线上跑通的路径）。
 *     faststart 夹具的流式全量输出必须与它逐字节一致。
 *   - moov-at-end 夹具：`decryptMp4Buffer` 是 moov 原位替换布局，与本
 *     模块的 [ftyp][moov][mdat] 输出布局不同，故不做逐字节对照，改为
 *     自解析验证（盒顺序、CENC 剪枝、stsd 还原、stco 指向、样本明文）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  createStreamingPlan,
  readRange,
  seekToTime,
  parseRangeHeader,
  parseContentRange,
  StreamingProxyError,
  STREAMING_ERRORS,
} = require('./stream-decrypt-proxy');
const { deriveKey, decryptMp4Buffer } = require('./hongguo');

// zhangbaio/hongguo frida/unwrap_spade.py _TRUTH #1（见 check-spade-vectors.cjs）
const TRUTH_SPADE_A = 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==';
const TRUTH_KEY_HEX = '287216bfa89e662a0f748120c305e199';
const KEY = Buffer.from(TRUTH_KEY_HEX, 'hex');

// ---------------------------------------------------------------- 确定性 PRNG
function makePrng(seed) {
  let a = seed >>> 0;
  return function (n) {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      a ^= a << 13;
      a ^= a >>> 17;
      a ^= a << 5;
      a >>>= 0;
      out[i] = a & 0xff;
    }
    return out;
  };
}

// ---------------------------------------------------------------- MP4 盒构造
function box(type, payload) {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(8 + payload.length, 0);
  b.write(type, 4, 4, 'latin1');
  payload.copy(b, 8);
  return b;
}
function fullBox(type, version, flags, payload) {
  const body = Buffer.alloc(4 + payload.length);
  body.writeUInt8(version, 0);
  body.writeUIntBE(flags, 1, 3);
  payload.copy(body, 4);
  return box(type, body);
}
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; }
function u16(v) { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff); return b; }
function str(s) { return Buffer.from(s, 'latin1'); }
function concat(...parts) { return Buffer.concat(parts); }

// 加密：与 hongguo.js decryptSample 同一 CTR 约定（nonce 8 字节 + 计数器 8 字节 BE，从 0 起）
function encryptSample(key, nonce8, plain) {
  const iv = Buffer.concat([nonce8, Buffer.alloc(8)]);
  const cipher = crypto.createCipheriv('aes-128-ctr', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

const VIDEO_SAMPLE_SIZES = [100, 37, 256, 1000, 17, 16]; // 含非 16 倍数、<16、=16
const AUDIO_SAMPLE_SIZES = [64, 33, 128, 50];
const VIDEO_TIMESCALE = 1000;
const AUDIO_TIMESCALE = 48000;
const VIDEO_DURATIONS = [40, 40, 40, 40, 40, 40]; // 25 fps
const AUDIO_DURATIONS = [1024, 1024, 1024, 1024];

function buildTrackBoxes(kind, prng, stcoValues, encrypted) {
  const isVideo = kind === 'video';
  const sizes = isVideo ? VIDEO_SAMPLE_SIZES : AUDIO_SAMPLE_SIZES;
  const durations = isVideo ? VIDEO_DURATIONS : AUDIO_DURATIONS;
  const timescale = isVideo ? VIDEO_TIMESCALE : AUDIO_TIMESCALE;
  const trackId = isVideo ? 1 : 2;
  const duration = durations.reduce((a, b) => a + b, 0);
  const plains = sizes.map((n) => prng(n));
  const ivs = sizes.map(() => prng(8));
  const ciphers = plains.map((p, i) => encryptSample(KEY, ivs[i], p));

  const tkhd = fullBox('tkhd', 0, 0x0007, concat(
    u32(0), u32(0), u32(trackId), u32(0), u32(duration),
    Buffer.alloc(8), u16(0), u16(0), isVideo ? u16(0) : u16(0x0100), u16(0),
    // unity matrix
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    u32(isVideo ? 640 << 16 : 0), u32(isVideo ? 360 << 16 : 0),
  ));
  const mdhd = fullBox('mdhd', 0, 0, concat(u32(0), u32(0), u32(timescale), u32(duration), u16(0x55c4), u16(0)));
  const hdlr = fullBox('hdlr', 0, 0, concat(
    u32(0), str(isVideo ? 'vide' : 'soun'), Buffer.alloc(12),
    Buffer.from(isVideo ? 'VideoHandler\0' : 'SoundHandler\0', 'latin1'),
  ));
  const mediaHeader = isVideo
    ? fullBox('vmhd', 0, 1, concat(u16(0), u16(0), u16(0), u16(0)))
    : fullBox('smhd', 0, 0, concat(u16(0), u16(0)));
  const dref = fullBox('dref', 0, 0, concat(u32(1), fullBox('url ', 0, 1, Buffer.alloc(0))));
  const dinf = box('dinf', dref);

  // stsd：加密时 encv/enca + sinf/frma；明文时直接 avc1/mp4a、无 senc
  let stsd;
  if (isVideo) {
    const avcC = box('avcC', Buffer.from('0164001fffe100100102030405060708090a0b0c0d0e0f10010004aabbccdd', 'hex'));
    const sinf = box('sinf', box('frma', str('avc1')));
    const entryBody = concat(
      Buffer.alloc(6), u16(1), // reserved + data_reference_index
      u16(0), u16(0), Buffer.alloc(12), u16(640), u16(360),
      u32(0x00480000), u32(0x00480000), u32(0), u16(1),
      Buffer.alloc(32), u16(0x0018), u16(0xffff),
      ...(encrypted ? [sinf, avcC] : [avcC]),
    );
    const entry = box(encrypted ? 'encv' : 'avc1', entryBody);
    stsd = fullBox('stsd', 0, 0, concat(u32(1), entry));
  } else {
    const esds = box('esds', concat(u32(0), Buffer.from('038080800d00000200048080800e40150000000000000000000000', 'hex')));
    const sinf = box('sinf', box('frma', str('mp4a')));
    const entryBody = concat(
      Buffer.alloc(6), u16(1), Buffer.alloc(8), u16(2), u16(16),
      u16(0), u16(0), u32(48000 << 16),
      ...(encrypted ? [sinf, esds] : [esds]),
    );
    const entry = box(encrypted ? 'enca' : 'mp4a', entryBody);
    stsd = fullBox('stsd', 0, 0, concat(u32(1), entry));
  }
  const stts = fullBox('stts', 0, 0, concat(
    u32(durations.length),
    ...durations.map((d) => concat(u32(1), u32(d))),
  ));
  const stsc = fullBox('stsc', 0, 0, isVideo
    ? concat(u32(2), concat(u32(1), u32(4), u32(1)), concat(u32(2), u32(2), u32(1)))
    : concat(u32(1), concat(u32(1), u32(4), u32(1))));
  const stsz = fullBox('stsz', 0, 0, concat(
    u32(0), u32(sizes.length), ...sizes.map((s) => u32(s)),
  ));
  const stco = fullBox('stco', 0, 0, concat(
    u32(stcoValues.length), ...stcoValues.map((v) => u32(v)),
  ));
  const stss = isVideo
    ? fullBox('stss', 0, 0, concat(u32(2), u32(1), u32(4)))
    : null;
  const senc = encrypted
    ? fullBox('senc', 0, 0, concat(u32(ivs.length), ...ivs.map((iv) => iv)))
    : null;
  const stbl = box('stbl', concat(
    stsd, stts, stsc, stsz, stco, ...(stss ? [stss] : []), ...(senc ? [senc] : []),
  ));
  const minf = box('minf', concat(mediaHeader, dinf, stbl));
  const mdia = box('mdia', concat(mdhd, hdlr, minf));
  const trak = box('trak', concat(tkhd, mdia));
  return { trak, plains, ivs, ciphers, sizes, durations, timescale };
}

// layout: 'faststart'（[ftyp][moov][mdat]）或 'moov-at-end'（[ftyp][mdat][moov]）
function buildFixture({ layout = 'faststart', encrypted = true } = {}) {
  const ftyp = box('ftyp', concat(str('isom'), u32(512), str('isom'), str('iso6'), str('mp41')));
  // 第一遍：stco 先填 0，只为算出 moov 长度（stco 值不影响盒大小）
  const zeroStco = (n) => new Array(n).fill(0);
  const prng0 = makePrng(0xC0FFEE);
  const v0 = buildTrackBoxes('video', prng0, zeroStco(2), encrypted);
  const a0 = buildTrackBoxes('audio', prng0, zeroStco(1), encrypted);
  const mvhd = fullBox('mvhd', 0, 0, concat(
    u32(0), u32(0), u32(1000), u32(240), u32(0x00010000), u16(0x0100), u16(0),
    Buffer.alloc(8),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    Buffer.alloc(24), u32(3),
  ));
  const moov0 = box('moov', concat(mvhd, v0.trak, a0.trak));
  const mdatHeaderSize = 8;
  const mdatDataStart = layout === 'faststart'
    ? ftyp.length + moov0.length + mdatHeaderSize
    : ftyp.length + mdatHeaderSize;
  const videoChunkSizes = [
    VIDEO_SAMPLE_SIZES.slice(0, 4).reduce((a, b) => a + b, 0),
    VIDEO_SAMPLE_SIZES.slice(4).reduce((a, b) => a + b, 0),
  ];
  const videoStco = [
    mdatDataStart,
    mdatDataStart + videoChunkSizes[0],
  ];
  const audioStco = [mdatDataStart + videoChunkSizes[0] + videoChunkSizes[1]];
  // 第二遍：真 stco（同一 PRNG 种子，样本数据与第一遍完全相同）
  const prng2 = makePrng(0xC0FFEE);
  const v = buildTrackBoxes('video', prng2, videoStco, encrypted);
  const a = buildTrackBoxes('audio', prng2, audioStco, encrypted);
  const moov = box('moov', concat(mvhd, v.trak, a.trak));
  const mdatData = concat(...v.ciphers, ...a.ciphers);
  const mdat = box('mdat', encrypted ? mdatData : concat(...v.plains, ...a.plains));
  const file = layout === 'faststart'
    ? concat(ftyp, moov, mdat)
    : concat(ftyp, mdat, moov);
  return {
    file,
    ftyp,
    moov,
    mdatDataStart,
    videoStco,
    audioStco,
    video: v,
    audio: a,
    plainsInFileOrder: concat(...v.plains, ...a.plains),
    encrypted,
    layout,
  };
}

// ---------------------------------------------------------------- fake fetch
function makeFakeFetch(file, opts = {}) {
  const calls = [];
  async function fakeFetch(url, init = {}) {
    const headers = init.headers || {};
    calls.push({ url, range: headers.Range || headers.range || null });
    const range = headers.Range || headers.range;
    if (opts.always200 || !range) {
      return {
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
      };
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!m) {
      return { status: 400, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
    }
    // 签名过期：分片回 401/403（Phase 4 遗留 ①：应报 URL_EXPIRED，不是 RANGE_MISMATCH）。
    if (opts.expired) {
      return { status: opts.expired, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
    }
    const start = Number(m[1]);
    let end = m[2] === '' ? file.length - 1 : Number(m[2]);
    if (opts.badContentRangeStart) {
      return {
        status: 206,
        headers: { get: (n) => (n || '').toLowerCase() === 'content-range' ? `bytes 5-${end}/${file.length}` : null },
        arrayBuffer: async () => file.subarray(start, end + 1),
      };
    }
    if (opts.badContentRangeEnd) {
      return {
        status: 206,
        headers: { get: (n) => (n || '').toLowerCase() === 'content-range' ? `bytes ${start}-${Math.max(0, end - 7)}/${file.length}` : null },
        arrayBuffer: async () => file.subarray(start, end + 1),
      };
    }
    end = Math.min(end, file.length - 1);
    if (start > end) {
      return {
        status: 416,
        headers: { get: (n) => (n || '').toLowerCase() === 'content-range' ? `bytes */${file.length}` : null },
        arrayBuffer: async () => Buffer.alloc(0),
      };
    }
    const cr = `bytes ${start}-${end}/${file.length}`;
    return {
      status: 206,
      headers: { get: (n) => (n || '').toLowerCase() === 'content-range' ? cr : null },
      arrayBuffer: async () => file.subarray(start, end + 1),
    };
  }
  fakeFetch.calls = calls;
  return fakeFetch;
}

// 分片请求回错的 content-range（起点恒为 0，与实际请求不符）。
// 注意：建计划用的是另一个 fetch 实例，本 fetch 只服务 readRange，
// 所以每次调用都应使坏（不需要“第一次放行”的门）。
function makeFlakyFetch(file) {
  async function flaky(url, init = {}) {
    const range = (init.headers || {}).Range || '';
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] !== '' ? Number(m[2]) : file.length - 1;
    return {
      status: 206,
      headers: { get: (x) => (x || '').toLowerCase() === 'content-range' ? `bytes 0-${end}/${file.length}` : null },
      arrayBuffer: async () => file.subarray(start, end + 1),
    };
  }
  return flaky;
}

// ---------------------------------------------------------------- 测试用小解析器
function parseTop(buf) {
  const out = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); hdr = 16; }
    else if (size === 0) size = buf.length - off;
    if (size < hdr || off + size > buf.length) break;
    out.push({ type, off, size, hdr });
    off += size;
  }
  return out;
}
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta', 'meta']);
function* walkAll(buf, start, end) {
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); hdr = 16; }
    else if (size === 0) size = end - off;
    if (size < hdr || off + size > end) break;
    yield { type, off, size, hdr };
    if (CONTAINERS.has(type)) yield* walkAll(buf, off + hdr, off + size);
    off += size;
  }
}
function findAll(buf, start, end, type) {
  return [...walkAll(buf, start, end)].filter((b) => b.type === type);
}

// ---------------------------------------------------------------- 测试
test('Spade-A 真值：deriveKey 还原出 Phase 0 真值 key', () => {
  const got = deriveKey(TRUTH_SPADE_A);
  assert.ok(got, 'deriveKey 不应返回 null');
  assert.equal(got.toString('hex'), TRUTH_KEY_HEX);
});

test('faststart 加密夹具：计划构建正确，key 由 spade_a 派生', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl });
  assert.equal(plan.encrypted, true);
  assert.equal(plan.key.toString('hex'), TRUTH_KEY_HEX);
  assert.equal(plan.total, fx.file.length);
  assert.equal(plan.tracks.length, 2);
  const video = plan.tracks.find((t) => t.handler === 'vide');
  const audio = plan.tracks.find((t) => t.handler === 'soun');
  assert.equal(video.codec, 'avc1');
  assert.equal(video.sampleCount, 6);
  assert.equal(video.width, 640);
  assert.equal(video.height, 360);
  assert.equal(audio.codec, 'mp4a');
  assert.equal(audio.sampleCount, 4);
  assert.equal(plan.durationSeconds, 0.24);
  assert.equal(plan.size, fx.ftyp.length + plan.moov.length + (fx.file.length - fx.mdatDataStart + 8));
  // 段表：内存 ftyp + 内存 moov + 远端 mdat
  assert.equal(plan.segments.length, 3);
  assert.equal(plan.segments[0].kind, 'memory');
  assert.equal(plan.segments[1].kind, 'memory');
  assert.equal(plan.segments[2].kind, 'remote');
  assert.equal(plan.samples.length, 10);
  // 样本输出偏移单调递增
  for (let i = 1; i < plan.samples.length; i++) {
    assert.ok(plan.samples[i].outputOffset > plan.samples[i - 1].outputOffset, '样本输出偏移应单调递增');
  }
  // 探测只发了一个 Range 请求（64 KiB 探针覆盖整个小夹具）
  assert.equal(fetchImpl.calls.length, 1, '小夹具应一次探测完成建计划');
});

test('faststart 加密夹具：流式全量输出与 decryptMp4Buffer 逐字节一致', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl });
  const streamed = await readRange(plan, 0, plan.size, { fetchImpl });
  const truth = decryptMp4Buffer(Buffer.from(fx.file), KEY);
  assert.equal(streamed.length, truth.length, '输出总长度应与整文件解密一致');
  assert.ok(streamed.equals(truth), '流式全量输出必须与 decryptMp4Buffer 逐字节一致');
  // 样本明文：输出 mdat 段里就是原始明文样本
  const mdatPayload = streamed.subarray(fx.ftyp.length + plan.moov.length + 8);
  assert.ok(mdatPayload.equals(fx.plainsInFileOrder), '输出 mdat 载荷应为原始明文样本');
});

test('faststart 加密夹具：分段 Range 与真值切片逐字节一致', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl });
  const truth = decryptMp4Buffer(Buffer.from(fx.file), KEY);
  const windows = [];
  // (a) 仅 moov 段
  windows.push([fx.ftyp.length, fx.ftyp.length + plan.moov.length]);
  // (b) 样本中间起（视频样本 #1 内偏移 7，跨多个样本）
  const s1 = plan.samples.find((s) => s.track === 0 && s.index === 1);
  windows.push([s1.outputOffset + 7, s1.outputOffset + 7 + 300]);
  // (c) 跨视频/音频边界（视频最后样本尾 → 音频首样本）
  const vLast = plan.samples.filter((s) => s.track === 0).pop();
  const aFirst = plan.samples.find((s) => s.track === 1 && s.index === 0);
  windows.push([vLast.outputOffset + vLast.size - 5, aFirst.outputOffset + 20]);
  // (d) 从 moov 跨进 mdat
  windows.push([fx.ftyp.length + plan.moov.length - 10, fx.ftyp.length + plan.moov.length + 50]);
  // (e) 最后一字节
  windows.push([plan.size - 1, plan.size]);
  // (f) 整个 mdat 段
  windows.push([fx.ftyp.length + plan.moov.length, plan.size]);
  for (const [start, end] of windows) {
    const got = await readRange(plan, start, end, { fetchImpl });
    assert.ok(got.equals(truth.subarray(start, end)), `区间 [${start}, ${end}) 与真值切片不一致`);
  }
});

test('Seek：按时间找回最近同步样本的输出偏移', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl });
  const videoSamples = plan.samples.filter((s) => s.track === 0);
  // 样本时间：0, .04, .08, .12, .16, .20；同步样本为第 1、4 个（索引 0、3）
  assert.deepEqual(seekToTime(plan, 0), {
    byteOffset: videoSamples[0].outputOffset, timeSeconds: 0, sampleIndex: 0, trackIndex: 0,
  });
  // 0.08 落在样本 #2（非同步）→ 回退到样本 #0
  assert.equal(seekToTime(plan, 0.08).sampleIndex, 0);
  assert.equal(seekToTime(plan, 0.08).timeSeconds, 0);
  // 0.13 落在样本 #3（同步）→ 样本 #3
  const r3 = seekToTime(plan, 0.13);
  assert.equal(r3.sampleIndex, 3);
  assert.equal(r3.timeSeconds, 0.12);
  assert.equal(r3.byteOffset, videoSamples[3].outputOffset);
  // 超出时长 → 最后一个同步样本
  assert.equal(seekToTime(plan, 999).sampleIndex, 3);
  // 非法输入 → null
  assert.equal(seekToTime(plan, -1), null);
  assert.equal(seekToTime(plan, Number.NaN), null);
});

test('Range 校验失败：200 / content-range 回显错误 → 对应错误码', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  // CDN 回 200：不支持 Range
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file, { always200: true }) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.RANGE_UNSUPPORTED,
  );
  // content-range 起点错误
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file, { badContentRangeStart: true }) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.RANGE_MISMATCH,
  );
  // content-range 结束错误（与实际体长度不一致）
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file, { badContentRangeEnd: true }) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.RANGE_MISMATCH,
  );
  // 探测后分片回显错误：readRange 应报 RANGE_MISMATCH
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file) });
  await assert.rejects(
    () => readRange(plan, plan.segments[2].start, plan.segments[2].start + 10, { fetchImpl: makeFlakyFetch(fx.file) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.RANGE_MISMATCH,
  );
});

test('签名 URL 过期：分片 401/403 → URL_EXPIRED（Phase 4 遗留 ①）', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  // 探测阶段就过期：建计划即报 URL_EXPIRED（主进程据此重新取址，不直接 502）
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file, { expired: 401 }) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.URL_EXPIRED,
  );
  // 播到一半过期：readRange 报 URL_EXPIRED
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file) });
  await assert.rejects(
    () => readRange(plan, plan.segments[2].start, plan.segments[2].start + 10, { fetchImpl: makeFakeFetch(fx.file, { expired: 403 }) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.URL_EXPIRED,
  );
});

test('明文 MP4：直通，输出与输入逐字节一致', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: false });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', fetchImpl });
  assert.equal(plan.encrypted, false);
  assert.equal(plan.key, null);
  assert.equal(plan.tracks.find((t) => t.handler === 'vide').codec, 'avc1');
  const out = await readRange(plan, 0, plan.size, { fetchImpl });
  assert.ok(out.equals(fx.file), '明文文件流式输出应与输入逐字节一致');
});

test('moov-at-end：盒链扫描找到尾部 moov，输出为标准 faststart 布局', async () => {
  const fx = buildFixture({ layout: 'moov-at-end', encrypted: true });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl });
  assert.equal(plan.encrypted, true);
  assert.equal(plan.tracks.find((t) => t.handler === 'vide').sampleCount, 6);
  assert.equal(plan.tracks.find((t) => t.handler === 'soun').sampleCount, 4);
  const out = await readRange(plan, 0, plan.size, { fetchImpl });
  // 顶层盒顺序：ftyp, moov, mdat
  const top = parseTop(out);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
  // moov 内无 CENC 盒
  const moovBox = top.find((b) => b.type === 'moov');
  const moovTypes = [...walkAll(out, moovBox.off + moovBox.hdr, moovBox.off + moovBox.size)].map((b) => b.type);
  for (const t of ['senc', 'saio', 'saiz', 'sgpd', 'sbgp']) {
    assert.ok(!moovTypes.includes(t), `重建后 moov 不应含 ${t}`);
  }
  // stsd 已还原为 avc1 / mp4a
  const stsdBoxes = findAll(out, moovBox.off + moovBox.hdr, moovBox.off + moovBox.size, 'stsd');
  assert.equal(stsdBoxes.length, 2);
  for (const s of stsdBoxes) {
    const entryType = out.toString('latin1', s.off + s.hdr + 8 + 4, s.off + s.hdr + 8 + 8);
    assert.ok(['avc1', 'mp4a'].includes(entryType), `stsd 条目应为 avc1/mp4a，实际 ${entryType}`);
  }
  // 输出 mdat 载荷为原始明文样本
  const mdatBox = top.find((b) => b.type === 'mdat');
  const mdatPayload = out.subarray(mdatBox.off + mdatBox.hdr, mdatBox.off + mdatBox.size);
  assert.ok(mdatPayload.equals(fx.plainsInFileOrder), 'moov-at-end 输出 mdat 载荷应为原始明文样本');
  // stco 指向新布局下的 chunk 位置
  const stcoBoxes = findAll(out, moovBox.off + moovBox.hdr, moovBox.off + moovBox.size, 'stco');
  assert.equal(stcoBoxes.length, 2);
  const outMdatDataStart = mdatBox.off + mdatBox.hdr;
  const expectedStco = [
    outMdatDataStart,
    outMdatDataStart + VIDEO_SAMPLE_SIZES.slice(0, 4).reduce((a, b) => a + b, 0),
    outMdatDataStart + VIDEO_SAMPLE_SIZES.reduce((a, b) => a + b, 0),
  ];
  const gotStco = [];
  for (const s of stcoBoxes) {
    const count = out.readUInt32BE(s.off + s.hdr + 4);
    for (let i = 0; i < count; i++) gotStco.push(out.readUInt32BE(s.off + s.hdr + 8 + i * 4));
  }
  assert.deepEqual(gotStco.sort((a, b) => a - b), expectedStco, 'stco 应指向新布局下的 chunk 位置');
});

test('校验拒绝：moof / senc 样本数不符 / key 缺失或错误', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  // moof：把 mdat 的 FourCC 改成 moof
  const moofFile = Buffer.from(fx.file);
  const mdatOff = fx.ftyp.length + fx.moov.length;
  moofFile.write('moof', mdatOff + 4, 4, 'latin1');
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(moofFile) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.FRAGMENTED_MP4,
  );
  // senc 样本数不符：把视频 senc 的 count 从 6 改成 5
  const badSenc = Buffer.from(fx.file);
  const sencBox = findAll(badSenc, 0, badSenc.length, 'senc')[0];
  badSenc.writeUInt32BE(5, sencBox.off + sencBox.hdr + 4);
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(badSenc) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.SENC_LAYOUT_UNSUPPORTED,
  );
  // 加密轨道无 key
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', fetchImpl: makeFakeFetch(fx.file) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.INVALID_KEY,
  );
  // key 长度错误
  await assert.rejects(
    () => createStreamingPlan({ url: 'https://cdn.example/v.mp4', key: '00', fetchImpl: makeFakeFetch(fx.file) }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.INVALID_KEY,
  );
});

test('Range 头解析：标准 / 后缀 / 开放式 / 非法', () => {
  assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-500', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRangeHeader('bytes=500-', 1000), { start: 500, end: 999 });
  assert.equal(parseRangeHeader('bytes=900-1000', 1000), null); // end 越界
  assert.equal(parseRangeHeader('bytes=abc-def', 1000), null);
  assert.equal(parseRangeHeader('bytes=-', 1000), null);
  assert.equal(parseRangeHeader('', 1000), null);
  assert.deepEqual(parseContentRange('bytes 0-99/1000'), { start: 0, end: 99, total: 1000 });
  assert.deepEqual(parseContentRange('bytes 0-99/*'), { start: 0, end: 99, total: null });
  assert.equal(parseContentRange('bytes */1000'), null);
  assert.equal(parseContentRange(null), null);
});

test('越界读：起点超出输出大小 → RANGE_UNSATISFIABLE；末尾越界被钳制', async () => {
  const fx = buildFixture({ layout: 'faststart', encrypted: true });
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl });
  await assert.rejects(
    () => readRange(plan, plan.size, plan.size + 10, { fetchImpl }),
    (e) => e instanceof StreamingProxyError && e.code === STREAMING_ERRORS.RANGE_UNSATISFIABLE,
  );
  // 末尾越界读应被钳制到 plan.size，不报错
  const tail = await readRange(plan, plan.size - 5, plan.size + 100, { fetchImpl });
  assert.equal(tail.length, 5);
});
