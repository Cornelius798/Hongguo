'use strict';
/**
 * streaming-playback 流式供片（Phase 2 审计第 5 项）的测试。
 *
 * 覆盖：serveRange 无 Range 全量时按 512 KiB 切片流式供片（不再一次性
 * Buffer.alloc 整集）、第一个切片先到才继续拉后续片（读出第一块时
 * 第二片还没拉）、plan.memoryBytes / streamingMemoryBytes 记账
 * （记实际内存占用，不按整集大小记）。
 *
 * 夹具复用 streaming-playback.test.cjs 的构造器（同款 Spade-A 真值、
 * 同款 CTR 约定），另加一个 600 KiB 大样本夹具（> 512 KiB 切片，
 * 才能看到多片）。不联网、不落盘。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const {
  isStreamingEligible,
  createRequestMediaFetchImpl,
  tryCreateStreamingPlan,
  serveRange,
  streamingMemoryBytes,
  registerStreamingPlan,
  retainStreamingPlan,
  releaseStreamingPlan,
  getCachedStreamingPlan,
  streamingPlanRefs,
  STREAMING_ERRORS,
} = require('./streaming-playback');
const { createStreamingPlan, TRANSPORT_SLICE_BYTES } = require('./stream-decrypt-proxy');
const { decryptMp4Buffer } = require('./hongguo');

// zhangbaio/hongguo frida/unwrap_spade.py _TRUTH #1（与代理模块测试同款真值）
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

// ---------------------------------------------------------------- MP4 盒构造（单视频轨精简夹具）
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

// 与 hongguo.js decryptSample 同一 CTR 约定（nonce 8 字节 + 计数器 8 字节 BE，从 0 起）
function encryptSample(key, nonce8, plain) {
  const iv = Buffer.concat([nonce8, Buffer.alloc(8)]);
  const cipher = crypto.createCipheriv('aes-128-ctr', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

const SAMPLE_SIZES = [100, 37, 256]; // 含非 16 倍数、<16
const SAMPLE_DURATIONS = [40, 40, 40];
const TIMESCALE = 1000;

function buildTrack(stcoValue) {
  const prng = makePrng(0x5EED);
  const plains = SAMPLE_SIZES.map((n) => prng(n));
  const ivs = SAMPLE_SIZES.map(() => prng(8));
  const ciphers = plains.map((p, i) => encryptSample(KEY, ivs[i], p));
  const duration = SAMPLE_DURATIONS.reduce((a, b) => a + b, 0);

  const tkhd = fullBox('tkhd', 0, 0x0007, concat(
    u32(0), u32(0), u32(1), u32(0), u32(duration),
    Buffer.alloc(8), u16(0), u16(0), u16(0), u16(0),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    u32(640 << 16), u32(360 << 16),
  ));
  const mdhd = fullBox('mdhd', 0, 0, concat(u32(0), u32(0), u32(TIMESCALE), u32(duration), u16(0x55c4), u16(0)));
  const hdlr = fullBox('hdlr', 0, 0, concat(
    u32(0), str('vide'), Buffer.alloc(12), Buffer.from('VideoHandler\0', 'latin1'),
  ));
  const vmhd = fullBox('vmhd', 0, 1, concat(u16(0), u16(0), u16(0), u16(0)));
  const dref = fullBox('dref', 0, 0, concat(u32(1), fullBox('url ', 0, 1, Buffer.alloc(0))));
  const dinf = box('dinf', dref);
  const avcC = box('avcC', Buffer.from('0164001fffe100100102030405060708090a0b0c0d0e0f10010004aabbccdd', 'hex'));
  const sinf = box('sinf', box('frma', str('avc1')));
  const entryBody = concat(
    Buffer.alloc(6), u16(1), u16(0), u16(0), Buffer.alloc(12), u16(640), u16(360),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1),
    Buffer.alloc(32), u16(0x0018), u16(0xffff),
    sinf, avcC,
  );
  const stsd = fullBox('stsd', 0, 0, concat(u32(1), box('encv', entryBody)));
  const stts = fullBox('stts', 0, 0, concat(
    u32(SAMPLE_DURATIONS.length),
    ...SAMPLE_DURATIONS.map((d) => concat(u32(1), u32(d))),
  ));
  const stsc = fullBox('stsc', 0, 0, concat(u32(1), concat(u32(1), u32(3), u32(1))));
  const stsz = fullBox('stsz', 0, 0, concat(
    u32(0), u32(SAMPLE_SIZES.length), ...SAMPLE_SIZES.map((s) => u32(s)),
  ));
  const stco = fullBox('stco', 0, 0, concat(u32(1), u32(stcoValue)));
  const stss = fullBox('stss', 0, 0, concat(u32(1), u32(1)));
  const senc = fullBox('senc', 0, 0, concat(u32(ivs.length), ...ivs.map((iv) => iv)));
  const stbl = box('stbl', concat(stsd, stts, stsc, stsz, stco, stss, senc));
  const minf = box('minf', concat(vmhd, dinf, stbl));
  const mdia = box('mdia', concat(mdhd, hdlr, minf));
  const trak = box('trak', concat(tkhd, mdia));
  return { trak, plains, ciphers };
}

function buildFixture() {
  const ftyp = box('ftyp', concat(str('isom'), u32(512), str('isom'), str('iso6'), str('mp41')));
  const mvhd = fullBox('mvhd', 0, 0, concat(
    u32(0), u32(0), u32(1000), u32(120), u32(0x00010000), u16(0x0100), u16(0),
    Buffer.alloc(8),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    Buffer.alloc(24), u32(2),
  ));
  // 第一遍：stco 先填 0，只为算出 moov 长度
  const t0 = buildTrack(0);
  const moov0 = box('moov', concat(mvhd, t0.trak));
  const mdatDataStart = ftyp.length + moov0.length + 8;
  // 第二遍：真 stco（同一 PRNG 种子，样本数据与第一遍完全相同）
  const t = buildTrack(mdatDataStart);
  const moov = box('moov', concat(mvhd, t.trak));
  const mdat = box('mdat', concat(...t.ciphers));
  const file = concat(ftyp, moov, mdat);
  return { file, ftyp, moov, mdatDataStart, plains: concat(...t.plains) };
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
    const start = Number(m[1]);
    let end = m[2] === '' ? file.length - 1 : Number(m[2]);
    if (start > file.length - 1) {
      return {
        status: 416,
        headers: { get: (n) => (n || '').toLowerCase() === 'content-range' ? `bytes */${file.length}` : null },
        arrayBuffer: async () => Buffer.alloc(0),
      };
    }
    end = Math.min(end, file.length - 1);
    // 坏回显：结束位置少报 7（探针会因 head.length !== cr.end + 1 而报
    // RANGE_MISMATCH；注意起点必须保持正确，否则测的是另一个分支）。
    const cr = opts.badContentRange
      ? `bytes ${start}-${Math.max(0, end - 7)}/${file.length}`
      : `bytes ${start}-${end}/${file.length}`;
    return {
      status: 206,
      headers: { get: (n) => (n || '').toLowerCase() === 'content-range' ? cr : null },
      arrayBuffer: async () => file.subarray(start, end + 1),
    };
  }
  fakeFetch.calls = calls;
  return fakeFetch;
}

// 分片请求恒回错的 content-range（起点恒为 0，与实际请求不符）
function makeFlakyFetch(file) {
  return async function flaky(url, init = {}) {
    const range = (init.headers || {}).Range || '';
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] !== '' ? Number(m[2]) : file.length - 1;
    return {
      status: 206,
      headers: { get: (x) => (x || '').toLowerCase() === 'content-range' ? `bytes 0-${end}/${file.length}` : null },
      arrayBuffer: async () => file.subarray(start, end + 1),
    };
  };
}

function mockRequest({ method = 'GET', range = null, signal } = {}) {
  return {
    method,
    headers: { get: (name) => (String(name).toLowerCase() === 'range' ? range : null) },
    signal,
  };
}

async function buildPlan(fx, fetchImpl) {
  const { plan, error } = await tryCreateStreamingPlan({
    url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl,
  });
  assert.equal(error, null, `建计划不应失败：${error?.code} ${error?.message}`);
  assert.ok(plan, '应建成 plan');
  return plan;
}


// ---------------------------------------------------------------- 大样本夹具（> 512 KiB，验多片流式）
// 与 buildTrack/buildFixture 同构，只把样本换成单个 1.2 MiB 大样本
//（单轨、单样本、单 stco；moov 结构与小夹具一致）。1.2 MiB 切成
// 3 片（512 KiB + 512 KiB + 余），才能验“按需拉取”：读出第一块时
// 第三片必须还没拉。
const BIG_SAMPLE_SIZE = 1200 * 1024;
function buildBigTrack(stcoValue) {
  const prng = makePrng(0xB16);
  const plain = prng(BIG_SAMPLE_SIZE);
  const iv = prng(8);
  const cipher = encryptSample(KEY, iv, plain);
  const duration = 40;
  const tkhd = fullBox('tkhd', 0, 0x0007, concat(
    u32(0), u32(0), u32(1), u32(0), u32(duration),
    Buffer.alloc(8), u16(0), u16(0), u16(0), u16(0),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    u32(640 << 16), u32(360 << 16),
  ));
  const mdhd = fullBox('mdhd', 0, 0, concat(u32(0), u32(0), u32(TIMESCALE), u32(duration), u16(0x55c4), u16(0)));
  const hdlr = fullBox('hdlr', 0, 0, concat(
    u32(0), str('vide'), Buffer.alloc(12), Buffer.from('VideoHandler\0', 'latin1'),
  ));
  const vmhd = fullBox('vmhd', 0, 1, concat(u16(0), u16(0), u16(0), u16(0)));
  const dref = fullBox('dref', 0, 0, concat(u32(1), fullBox('url ', 0, 1, Buffer.alloc(0))));
  const dinf = box('dinf', dref);
  const avcC = box('avcC', Buffer.from('0164001fffe100100102030405060708090a0b0c0d0e0f10010004aabbccdd', 'hex'));
  const sinf = box('sinf', box('frma', str('avc1')));
  const entryBody = concat(
    Buffer.alloc(6), u16(1), u16(0), u16(0), Buffer.alloc(12), u16(640), u16(360),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1),
    Buffer.alloc(32), u16(0x0018), u16(0xffff),
    sinf, avcC,
  );
  const stsd = fullBox('stsd', 0, 0, concat(u32(1), box('encv', entryBody)));
  const stts = fullBox('stts', 0, 0, concat(u32(1), concat(u32(1), u32(40))));
  const stsc = fullBox('stsc', 0, 0, concat(u32(1), concat(u32(1), u32(1), u32(1))));
  const stsz = fullBox('stsz', 0, 0, concat(u32(0), u32(1), u32(BIG_SAMPLE_SIZE)));
  const stco = fullBox('stco', 0, 0, concat(u32(1), u32(stcoValue)));
  const stss = fullBox('stss', 0, 0, concat(u32(1), u32(1)));
  const senc = fullBox('senc', 0, 0, concat(u32(1), iv));
  const stbl = box('stbl', concat(stsd, stts, stsc, stsz, stco, stss, senc));
  const minf = box('minf', concat(vmhd, dinf, stbl));
  const mdia = box('mdia', concat(mdhd, hdlr, minf));
  const trak = box('trak', concat(tkhd, mdia));
  return { trak, plain, cipher };
}

function buildBigFixture() {
  const ftyp = box('ftyp', concat(str('isom'), u32(512), str('isom'), str('iso6'), str('mp41')));
  const mvhd = fullBox('mvhd', 0, 0, concat(
    u32(0), u32(0), u32(1000), u32(120), u32(0x00010000), u16(0x0100), u16(0),
    Buffer.alloc(8),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    Buffer.alloc(24), u32(2),
  ));
  const t0 = buildBigTrack(0);
  const moov0 = box('moov', concat(mvhd, t0.trak));
  const mdatDataStart = ftyp.length + moov0.length + 8;
  const t = buildBigTrack(mdatDataStart);
  const moov = box('moov', concat(mvhd, t.trak));
  const mdat = box('mdat', t.cipher);
  const file = concat(ftyp, moov, mdat);
  return { file, ftyp, moov, mdatDataStart, plain: t.plain };
}

function rangeLength(call) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(call.range || '');
  if (!m) return null;
  return m[2] === '' ? null : Number(m[2]) - Number(m[1]) + 1;
}

// ---------------------------------------------------------------- 流式供片
test('serveRange 全量：1.2 MiB 文件按 ≤512 KiB 切片拉取，输出与真值一致', async () => {
  assert.equal(TRANSPORT_SLICE_BYTES, 512 * 1024, '切片上限应为 512 KiB');
  const fx = buildBigFixture();
  assert.ok(fx.file.length > 2 * TRANSPORT_SLICE_BYTES, '夹具文件必须大于两片');
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  fetchImpl.calls.length = 0; // 建计划的探针/moov 拉取不计入供片统计
  const res = await serveRange(plan, mockRequest());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(plan.size));
  const body = Buffer.from(await res.arrayBuffer());
  const truth = decryptMp4Buffer(Buffer.from(fx.file), KEY);
  assert.ok(body.equals(truth), '流式全量输出必须与 decryptMp4Buffer 逐字节一致');
  const lengths = fetchImpl.calls.map(rangeLength);
  assert.equal(lengths.length, 3, `1.2 MiB 全量应拉 3 片，实际 ${lengths.length} 次`);
  for (const len of lengths) {
    assert.ok(len !== null && len <= TRANSPORT_SLICE_BYTES, `单次拉取 ${len} 字节，超过 512 KiB 上限`);
  }
});

test('serveRange 流式：读出第一块时最后一片还没拉（按需拉取，非一次拉完）', async () => {
  const fx = buildBigFixture();
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  fetchImpl.calls.length = 0;
  const res = await serveRange(plan, mockRequest());
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false, '第一块应可读');
  assert.ok(first.value && first.value.byteLength > 0, '第一块非空');
  // 流的 highWaterMark 为 1：读走第一块后 pull 会预拉下一片（第 2 次拉取），
  // 但绝不会一次拉完全部 3 片——第三片必须等读到它时才拉。
  assert.ok(fetchImpl.calls.length <= 2, `读出第一块时最多拉过 2 次，实际 ${fetchImpl.calls.length} 次`);
  // 读完剩余部分：后续片按需拉完，总输出仍与真值一致。
  const chunks = [Buffer.from(first.value)];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(Buffer.from(next.value));
  }
  const body = Buffer.concat(chunks);
  const truth = decryptMp4Buffer(Buffer.from(fx.file), KEY);
  assert.ok(body.equals(truth), '分块读完后输出仍与真值一致');
  assert.equal(fetchImpl.calls.length, 3, '读完全部应正好拉过 3 片');
});

// ---------------------------------------------------------------- 流式记账
test('streamingMemoryBytes：记 plan 实际内存占用，不记整集大小', async () => {
  const fx = buildBigFixture();
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  assert.ok(Number.isFinite(plan.memoryBytes) && plan.memoryBytes > 0, 'plan 应带 memoryBytes');
  assert.ok(plan.memoryBytes < plan.size, `memoryBytes(${plan.memoryBytes}) 应小于整集大小(${plan.size})`);
  assert.equal(streamingMemoryBytes(plan), plan.memoryBytes);
  // 旧 plan（无 memoryBytes 字段）退回 size（偏保守的高估，不少记）。
  assert.equal(streamingMemoryBytes({ size: 123456 }), 123456);
  assert.equal(streamingMemoryBytes(null), 0);
  assert.equal(streamingMemoryBytes({}), 0);
});
