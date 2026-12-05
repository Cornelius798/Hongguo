'use strict';
/**
 * streaming-playback（Phase 3 流式接入层）的测试。
 *
 * 覆盖：准入判定（含 bytevc2 / HLS / contentKey-only 绕过）、建计划
 * 成功与各失败码、Range 服务（分段 / 边界 / HEAD / 416）、供片中途
 * 出错、requestMedia 适配器、plan 缓存共享与释放、取消透传。
 *
 * 夹具是内存合成的单轨加密 MP4（复用 stream-decrypt-proxy.test.cjs
 * 的夹具思路：同款 Spade-A 真值、同款 CTR 约定、真值对照用
 * hongguo.js decryptMp4Buffer），不是播放验收用的测试视频——播放
 * 验收仍按项目规则用真实下载的红果视频、静音测试。本文件不联网、
 * 不落盘、不发声，全部用注入的 fake fetch / fake requestMedia。
 *
 * 不测 main.js 的接线（prepare-online-play / 协议 handler 需要
 * Electron，沙盒里测不了）：建计划失败→回退整集、handler 里的
 * 502、prefetch 逐出等接线点见真机验证清单，见模块头注释。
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
  registerStreamingPlan,
  retainStreamingPlan,
  releaseStreamingPlan,
  getCachedStreamingPlan,
  streamingPlanRefs,
  STREAMING_ERRORS,
} = require('./streaming-playback');
const { createStreamingPlan } = require('./stream-decrypt-proxy');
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

// ---------------------------------------------------------------- 准入判定
test('准入判定：spadeA + 非 bytevc2 + 非 HLS + 开关开 → 可流式', () => {
  const base = { url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, codec: 'h264' };
  assert.equal(isStreamingEligible(base, { streaming_enabled: true }), true);
  assert.equal(isStreamingEligible(base, {}), true); // 开关缺省 = 开
  assert.equal(isStreamingEligible(base, undefined), true);
  // bytevc2 永远绕过（走转码路径）
  assert.equal(isStreamingEligible({ ...base, codec: 'bytevc2' }, {}), false);
  // HLS 不进流式
  assert.equal(isStreamingEligible({ ...base, format: 'hls' }, {}), false);
  // 无 spadeA 不试（含 contentKey-only：仍走已验证的 FFmpeg 整集路径）
  assert.equal(isStreamingEligible({ url: base.url, contentKey: '00112233445566778899aabbccddeeff' }, {}), false);
  assert.equal(isStreamingEligible({ url: base.url }, {}), false);
  // 开关关掉不试
  assert.equal(isStreamingEligible(base, { streaming_enabled: false }), false);
  // 坏输入
  assert.equal(isStreamingEligible(null, {}), false);
  assert.equal(isStreamingEligible({ spadeA: TRUTH_SPADE_A }, {}), false);
});

// ---------------------------------------------------------------- 建计划
test('建计划成功：key 由 spadeA 派生，plan 挂上 fetchImpl', async () => {
  const fx = buildFixture();
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  assert.equal(plan.encrypted, true);
  assert.equal(plan.key.toString('hex'), TRUTH_KEY_HEX);
  assert.equal(plan.total, fx.file.length);
  assert.equal(plan.tracks.length, 1);
  assert.equal(plan.tracks[0].codec, 'avc1');
  assert.equal(plan.tracks[0].sampleCount, 3);
  assert.equal(plan.durationSeconds, 0.12);
  assert.equal(plan.fetchImpl, fetchImpl, 'serveRange 后续拉片必须用同一 fetchImpl');
  assert.equal(fetchImpl.calls.length, 1, '小夹具应一次探测完成建计划');
});

test('建计划失败：各失败码都返回 { plan: null, error }，不抛错', async () => {
  const fx = buildFixture();
  const url = 'https://cdn.example/v.mp4';
  // CDN 回 200：不支持 Range
  {
    const { plan, error } = await tryCreateStreamingPlan({ url, spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file, { always200: true }) });
    assert.equal(plan, null);
    assert.equal(error.code, STREAMING_ERRORS.RANGE_UNSUPPORTED);
  }
  // content-range 回显错误
  {
    const { plan, error } = await tryCreateStreamingPlan({ url, spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file, { badContentRange: true }) });
    assert.equal(plan, null);
    assert.equal(error.code, STREAMING_ERRORS.RANGE_MISMATCH);
  }
  // moof：fragmented MP4
  {
    const moofFile = Buffer.from(fx.file);
    moofFile.write('moof', fx.ftyp.length + fx.moov.length + 4, 4, 'latin1');
    const { plan, error } = await tryCreateStreamingPlan({ url, spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(moofFile) });
    assert.equal(plan, null);
    assert.equal(error.code, STREAMING_ERRORS.FRAGMENTED_MP4);
  }
  // 加密轨道无 key
  {
    const { plan, error } = await tryCreateStreamingPlan({ url, fetchImpl: makeFakeFetch(fx.file) });
    assert.equal(plan, null);
    assert.equal(error.code, STREAMING_ERRORS.INVALID_KEY);
  }
});

test('建计划取消：信号已 abort 时透传取消，不回退', async () => {
  const fx = buildFixture();
  const controller = new AbortController();
  controller.abort();
  const abortingFetch = async () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  };
  await assert.rejects(
    () => tryCreateStreamingPlan({
      url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A,
      fetchImpl: abortingFetch, signal: controller.signal,
    }),
    (e) => e.code === 'ERR_CANCELED',
  );
});

// ---------------------------------------------------------------- Range 服务
test('serveRange：全量 200 与整文件解密逐字节一致', async () => {
  const fx = buildFixture();
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  const res = await serveRange(plan, mockRequest());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), String(plan.size));
  assert.equal(res.headers.get('content-range'), null);
  const body = Buffer.from(await res.arrayBuffer());
  const truth = decryptMp4Buffer(Buffer.from(fx.file), KEY);
  assert.ok(body.equals(truth), '流式全量输出必须与 decryptMp4Buffer 逐字节一致');
});

test('serveRange：分段 206、跨段、边界、后缀 Range 均与真值切片一致', async () => {
  const fx = buildFixture();
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  const truth = decryptMp4Buffer(Buffer.from(fx.file), KEY);
  const windows = [];
  // (a) 仅 moov 段
  windows.push([fx.ftyp.length, fx.ftyp.length + plan.moov.length]);
  // (b) 样本中间起（样本 #1 内偏移 7，跨多个样本）
  const s1 = plan.samples.find((s) => s.index === 1);
  windows.push([s1.outputOffset + 7, s1.outputOffset + 7 + 200]);
  // (c) 从 moov 跨进 mdat
  windows.push([fx.ftyp.length + plan.moov.length - 10, fx.ftyp.length + plan.moov.length + 50]);
  // (d) 最后一字节
  windows.push([plan.size - 1, plan.size]);
  for (const [start, end] of windows) {
    const res = await serveRange(plan, mockRequest({ range: `bytes=${start}-${end - 1}` }));
    assert.equal(res.status, 206, `区间 [${start}, ${end}) 应回 206`);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end - 1}/${plan.size}`);
    assert.equal(res.headers.get('content-length'), String(end - start));
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(truth.subarray(start, end)), `区间 [${start}, ${end}) 与真值切片不一致`);
  }
  // (e) 后缀 Range：最后 10 字节
  {
    const res = await serveRange(plan, mockRequest({ range: 'bytes=-10' }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes ${plan.size - 10}-${plan.size - 1}/${plan.size}`);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(truth.subarray(plan.size - 10)), '后缀 Range 与真值尾部不一致');
  }
  // (f) 开放式 Range：从某点到尾
  {
    const start = fx.ftyp.length + plan.moov.length;
    const res = await serveRange(plan, mockRequest({ range: `bytes=${start}-` }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${plan.size - 1}/${plan.size}`);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(truth.subarray(start)), '开放式 Range 与真值尾部不一致');
  }
});

test('serveRange：HEAD 只回头不回体；非法/越界 Range 回 416', async () => {
  const fx = buildFixture();
  const fetchImpl = makeFakeFetch(fx.file);
  const plan = await buildPlan(fx, fetchImpl);
  // HEAD + Range
  {
    const res = await serveRange(plan, mockRequest({ method: 'HEAD', range: 'bytes=0-99' }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes 0-99/${plan.size}`);
    assert.equal(res.headers.get('content-length'), '100');
    assert.equal((await res.arrayBuffer()).byteLength, 0, 'HEAD 不应有 body');
  }
  // HEAD 无 Range
  {
    const res = await serveRange(plan, mockRequest({ method: 'HEAD' }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), String(plan.size));
  }
  // 非法 Range 头
  for (const bad of ['bytes=abc-def', 'bytes=-', 'bytes=100-50', `bytes=${plan.size}-${plan.size + 9}`, 'bytes=0']) {
    const res = await serveRange(plan, mockRequest({ range: bad }));
    assert.equal(res.status, 416, `Range ${bad} 应回 416`);
    assert.equal(res.headers.get('content-range'), `bytes */${plan.size}`);
    assert.equal((await res.arrayBuffer()).byteLength, 0, '416 不应有 body');
  }
});

test('serveRange：供片中途出错 → 抛错（handler 侧回 502），不返回半截 body', async () => {
  const fx = buildFixture();
  // 好 fetch 时同一区间应正常供片（对照：坏 fetch 才抛错）
  const goodPlan = await buildPlan(fx, makeFakeFetch(fx.file));
  const ok = await serveRange(goodPlan, mockRequest({ range: `bytes=${goodPlan.segments[2].start}-${goodPlan.segments[2].start + 9}` }));
  assert.equal(ok.status, 206);
  // 分片回显出错的 fetch：readRange 应报 RANGE_MISMATCH，serveRange 抛错
  const plan2 = await buildPlan(fx, makeFakeFetch(fx.file));
  plan2.fetchImpl = makeFlakyFetch(fx.file);
  await assert.rejects(
    () => serveRange(plan2, mockRequest({ range: `bytes=${plan2.segments[2].start}-${plan2.segments[2].start + 9}` })),
    (e) => e.code === STREAMING_ERRORS.RANGE_MISMATCH,
  );
});

test('serveRange：plan 没有 fetchImpl 时明确抛错，不静默走全局 fetch', async () => {
  const fx = buildFixture();
  const plan = await createStreamingPlan({ url: 'https://cdn.example/v.mp4', spadeA: TRUTH_SPADE_A, fetchImpl: makeFakeFetch(fx.file) });
  assert.equal(plan.fetchImpl, undefined, '直接建的 plan 不应自带 fetchImpl');
  await assert.rejects(
    () => serveRange(plan, mockRequest({ range: 'bytes=0-99' })),
    /缺少 fetchImpl/,
  );
});

// ---------------------------------------------------------------- requestMedia 适配器
test('createRequestMediaFetchImpl：转发 Range、返回 fetch 兼容 Response', async () => {
  const seen = [];
  const bodyText = Buffer.from('0123456789abcdef');
  async function fakeRequestMedia(playInfo, options) {
    seen.push({ url: playInfo.url, headers: options.headers, signal: options.signal });
    // axios 风格：status + 小写头对象 + stream 体
    return {
      status: 206,
      headers: { 'content-length': '16', 'content-range': 'bytes 0-15/100', 'accept-ranges': 'bytes' },
      data: Readable.from([bodyText]),
    };
  }
  const playInfo = { url: 'https://cdn.example/v.mp4', userAgent: 'UA' };
  const fetchImpl = createRequestMediaFetchImpl(fakeRequestMedia, playInfo);
  const signal = new AbortController().signal;
  const res = await fetchImpl('https://cdn.example/v.mp4', { headers: { Range: 'bytes=0-15' }, signal });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('Content-Range'), 'bytes 0-15/100');
  assert.equal(res.headers.get('content-length'), '16');
  assert.equal(res.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(res.headers.get('x-missing'), null);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(bodyText));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.Range, 'bytes=0-15', 'Range 头必须原样转发给 requestMedia');
  assert.equal(seen[0].signal, signal, 'signal 必须转发（取消才生效）');
});

test('createRequestMediaFetchImpl：416 透传；AxiosHeaders 风格的 .get() 也认', async () => {
  async function fake416() {
    return {
      status: 416,
      headers: {
        get(name) {
          return String(name).toLowerCase() === 'content-range' ? 'bytes */100' : null;
        },
      },
      data: Readable.from([]),
    };
  }
  const fetchImpl = createRequestMediaFetchImpl(fake416, { url: 'https://cdn.example/v.mp4' });
  const res = await fetchImpl('https://cdn.example/v.mp4', { headers: { Range: 'bytes=200-299' } });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get('content-range'), 'bytes */100');
  assert.throws(() => createRequestMediaFetchImpl(null, { url: 'https://cdn.example/v.mp4' }), /requestMedia/);
  assert.throws(() => createRequestMediaFetchImpl(fake416, {}), /playInfo\.url/);
});

// ---------------------------------------------------------------- plan 缓存（引用计数）
test('plan 缓存：同一 key 多 session 共享，释放归零才清', () => {
  const key = 'vid-stream-test-1';
  const plan = { size: 1234 };
  assert.equal(getCachedStreamingPlan(key), null);
  assert.equal(streamingPlanRefs(key), 0);
  // 缓存项持有
  registerStreamingPlan(key, plan);
  assert.equal(getCachedStreamingPlan(key), plan);
  assert.equal(streamingPlanRefs(key), 1);
  // 两个 session 各持有一份
  retainStreamingPlan(key, plan);
  retainStreamingPlan(key, plan);
  assert.equal(streamingPlanRefs(key), 3);
  assert.equal(getCachedStreamingPlan(key), plan, '多 session 共享同一个 plan 对象');
  // 逐个释放
  assert.equal(releaseStreamingPlan(key), 2);
  assert.equal(releaseStreamingPlan(key), 1);
  assert.equal(getCachedStreamingPlan(key), plan, '未归零前 plan 仍在表里');
  assert.equal(releaseStreamingPlan(key), 0);
  assert.equal(getCachedStreamingPlan(key), null, '归零后从表里清掉');
  // 未知 key 释放是 no-op
  assert.equal(releaseStreamingPlan(key), 0);
  assert.equal(releaseStreamingPlan('never-seen'), 0);
});

test('plan 缓存：同一 key 同一 plan 重复 acquire 只加计数；换 plan 重置', () => {
  const key = 'vid-stream-test-2';
  const planA = { size: 1 };
  const planB = { size: 2 };
  registerStreamingPlan(key, planA);
  registerStreamingPlan(key, planA);
  assert.equal(streamingPlanRefs(key), 2);
  assert.equal(getCachedStreamingPlan(key), planA);
  registerStreamingPlan(key, planB);
  assert.equal(getCachedStreamingPlan(key), planB);
  assert.equal(streamingPlanRefs(key), 1, '换 plan 后计数从 1 起（旧 plan 由各 entry 直接引用续命）');
  releaseStreamingPlan(key);
  assert.equal(getCachedStreamingPlan(key), null);
});
