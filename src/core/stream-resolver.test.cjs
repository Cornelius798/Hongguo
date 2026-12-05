'use strict';
/**
 * stream-resolver（Phase 2 取流编排）的测试。
 *
 * 覆盖：主通道成功即返回、不走回退链；主通道失败走回退链；回退链也失败
 * 时抛错并带 attempts；签名双轨记账（本地连败 3 次切远程、远程成功后
 * 本地探测连续 2 次成功切回、远程未配置时留在本地）；回退结果无画质
 * 列表时从 variants 现场推有序列表；vid 非法直接抛错。
 *
 * 全部用注入的 fake 取流函数，不联网。远程签名用 fake requestRemoteSignature。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSignTrack } = require('./sign-track');
const resolver = require('./stream-resolver');

function modelResult(overrides = {}) {
  return {
    url: 'https://qznovelvod.com/primary.mp4',
    contentKey: '287216bfa89e662a0f748120c305e199',
    codec: 'h264',
    source: 'app',
    vid: '123456',
    variants: [
      { url: 'https://qznovelvod.com/primary.mp4', contentKey: '287216bfa89e662a0f748120c305e199', codec: 'h264', quality: '1080p', width: 1080, height: 1920 },
      { url: 'https://qznovelvod.com/primary-720.mp4', contentKey: '287216bfa89e662a0f748120c305e199', codec: 'h264', quality: '720p', width: 720, height: 1280 },
    ],
    qualities: [
      { label: '1080p', pixels: 1080, codec: 'h264' },
      { label: '720p', pixels: 720, codec: 'h264' },
    ],
    defaultQuality: '1080p',
    fallbackChain: ['1080p', '720p', 'auto'],
    channel: 'video_model',
    endpoint: 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/',
    signed: true,
    ...overrides,
  };
}

function fallbackResult(overrides = {}) {
  return {
    url: 'https://qznovelvod.com/fallback.mp4',
    spadeA: 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==',
    codec: 'hevc',
    source: 'sdk',
    vid: '123456',
    variants: [
      { url: 'https://qznovelvod.com/fallback.mp4', codec: 'hevc', quality: '1080p', width: 1080, height: 1920 },
    ],
    ...overrides,
  };
}

function setup({ primary, fallback, remoteSignerUrl = '', signTrack } = {}) {
  resolver.__resetForTests();
  const calls = { primary: [], fallback: [] };
  const fakePrimary = async (vid, options) => {
    calls.primary.push({ vid, options, remote: typeof options?.buildRequest === 'function' });
    if (typeof primary === 'function') return primary(vid, options);
    if (primary instanceof Error) throw primary;
    return primary ?? modelResult();
  };
  const fakeFallback = async (vid, sid, options) => {
    calls.fallback.push({ vid, sid, options });
    if (typeof fallback === 'function') return fallback(vid, sid, options);
    if (fallback instanceof Error) throw fallback;
    return fallback ?? fallbackResult();
  };
  resolver.configure({
    fetchVideoModelPlayUrl: fakePrimary,
    fetchPlayUrlSingle: fakeFallback,
    ...(signTrack ? { signTrack } : {}),
    ...(remoteSignerUrl ? { remoteSignerUrl } : {}),
  });
  return { calls };
}

test('主通道成功：返回归一化结果，不走回退链', async () => {
  const { calls } = setup({});
  const result = await resolver.resolveStream({ vid: '123456', seriesId: '111' });
  assert.equal(result.channel, 'video_model');
  assert.equal(result.url, 'https://qznovelvod.com/primary.mp4');
  assert.equal(result.codec, 'h264');
  assert.equal(result.defaultQuality, '1080p');
  assert.deepEqual(result.fallbackChain, ['1080p', '720p', 'auto']);
  assert.equal(calls.fallback.length, 0, '主通道成功时不应调回退链');
  assert.equal(resolver.getSignTrackStatus().mode, 'local');
  assert.equal(resolver.getSignTrackStatus().consecutiveLocalFailures, 0);
});

test('主通道失败：走回退链；回退成功返回其结果并记 attempts', async () => {
  const primaryError = Object.assign(new Error('App 接口暂未提供本集播放信息'), { code: 'BUSINESS_REJECTED', businessCode: 110001 });
  const { calls } = setup({ primary: primaryError });
  const result = await resolver.resolveStream({ vid: '123456', seriesId: '111' });
  assert.equal(result.channel, 'provider-chain');
  assert.equal(result.url, 'https://qznovelvod.com/fallback.mp4');
  assert.equal(result.spadeA, 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==');
  assert.equal(result.codec, 'hevc');
  assert.equal(calls.primary.length, 1);
  assert.equal(calls.fallback.length, 1);
  assert.ok(result.attempts.some((a) => a.channel === 'video_model'), '应记主通道失败');
  assert.ok(result.attempts.some((a) => a.channel === 'provider-chain'), '应记回退链成功');
  // 本地轨记一次连败。
  assert.equal(resolver.getSignTrackStatus().consecutiveLocalFailures, 1);
});

test('主通道 + 回退链都失败：抛错，带 attempts，不静默回空', async () => {
  const { calls } = setup({
    primary: Object.assign(new Error('主通道无模型'), { code: 'MISSING_MODEL' }),
    fallback: { url: null, error: '回退链也无片源', code: 'SOURCE_UNAVAILABLE' },
  });
  await assert.rejects(
    () => resolver.resolveStream({ vid: '123456', seriesId: '111' }),
    (e) => e.code === 'SOURCE_UNAVAILABLE' && Array.isArray(e.attempts) && e.attempts.length > 0,
  );
  assert.equal(calls.primary.length, 1);
  assert.equal(calls.fallback.length, 1);
});

test('回退结果无画质列表：从 variants 现场推有序列表（像素降序 + 编码）', async () => {
  const primaryError = Object.assign(new Error('无模型'), { code: 'MISSING_MODEL' });
  setup({
    primary: primaryError,
    fallback: fallbackResult({
      variants: [
        { url: 'https://x/720-bvc2.mp4', codec: 'bytevc2', quality: '720p', width: 720, height: 1280 },
        { url: 'https://x/1080-h264.mp4', codec: 'h264', quality: '1080p', width: 1080, height: 1920 },
        { url: 'https://x/1080-hevc.mp4', codec: 'hevc', quality: '1080p', width: 1080, height: 1920 },
        { url: 'https://x/720-h264.mp4', codec: 'h264', quality: '720p', width: 720, height: 1280 },
      ],
      qualities: undefined,
    }),
  });
  const result = await resolver.resolveStream({ vid: '123456', seriesId: '111' });
  assert.deepEqual(result.qualities.map((q) => `${q.label}/${q.codec}`),
    ['1080p/h264', '1080p/hevc', '720p/h264', '720p/bytevc2']);
  assert.equal(result.defaultQuality, '1080p');
  assert.deepEqual(result.fallbackChain, ['1080p', '720p', 'auto']);
});

test('签名双轨：本地连败 3 次切远程；远程未配置时留在本地', async () => {
  const fail = () => { throw Object.assign(new Error('空响应'), { code: 'EMPTY_RESPONSE' }); };
  // 未配置远程签名：连败 3 次也不切（留在本地，如实上报）。
  setup({ primary: fail, fallback: { url: null, error: '无', code: 'SOURCE_UNAVAILABLE' } });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => resolver.resolveStream({ vid: '123456' }));
  }
  let status = resolver.getSignTrackStatus();
  assert.equal(status.mode, 'local');
  assert.equal(status.remoteConfigured, false);
  assert.equal(status.consecutiveLocalFailures, 3);
  // 配置远程签名后：同一次失败即切远程（阈值已满）。
  const track = createSignTrack({ remoteSignerUrl: 'https://sign.example.com/sign' });
  setup({ primary: fail, fallback: { url: null, error: '无', code: 'SOURCE_UNAVAILABLE' }, signTrack: track });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => resolver.resolveStream({ vid: '123456' }));
  }
  status = resolver.getSignTrackStatus();
  assert.equal(status.mode, 'remote', '本地连败 3 次应切远程');
  assert.equal(status.switches, 1);
});

test('签名双轨：远程成功后本地探测连续 2 次成功切回本地', async () => {
  const track = createSignTrack({ remoteSignerUrl: 'https://sign.example.com/sign' });
  let primaryCalls = 0;
  const { calls } = setup({
    signTrack: track,
    primary: (vid, options) => {
      primaryCalls += 1;
      // 本地轨（无 buildRequest）前 3 次失败；远程轨与本地探测都成功。
      if (typeof options?.buildRequest !== 'function' && primaryCalls <= 3) {
        throw Object.assign(new Error('空响应'), { code: 'EMPTY_RESPONSE' });
      }
      return modelResult();
    },
    fallback: { url: null, error: '无', code: 'SOURCE_UNAVAILABLE' },
  });
  // 前 3 次：本地失败 → 第 3 次后切远程。
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => resolver.resolveStream({ vid: '123456' }));
  }
  assert.equal(resolver.getSignTrackStatus().mode, 'remote');
  // 第 4 次：远程成功 + 本地探测成功（第 1 次探测成功）。
  let result = await resolver.resolveStream({ vid: '123456' });
  assert.equal(result.url, 'https://qznovelvod.com/primary.mp4');
  assert.equal(resolver.getSignTrackStatus().mode, 'remote', '只 1 次探测成功不应切回');
  assert.equal(resolver.getSignTrackStatus().consecutiveLocalProbeSuccesses, 1);
  // 第 5 次：远程成功 + 本地探测成功（第 2 次）→ 切回本地。
  result = await resolver.resolveStream({ vid: '123456' });
  assert.equal(result.url, 'https://qznovelvod.com/primary.mp4');
  assert.equal(resolver.getSignTrackStatus().mode, 'local', '连续 2 次探测成功应切回本地');
  assert.equal(resolver.getSignTrackStatus().switches, 2);
  assert.ok(calls.primary.length >= 5, '远程模式每次都应尝试主通道');
});

test('远程模式：主通道用远程签名 buildRequest（不走本地签名）', async () => {
  const track = createSignTrack({ remoteSignerUrl: 'https://sign.example.com/sign' });
  let remoteUsed = 0;
  let localUsed = 0;
  const { calls } = setup({
    signTrack: track,
    primary: (vid, options) => {
      if (typeof options?.buildRequest === 'function') {
        remoteUsed += 1;
        // 远程 buildRequest 应调 playbackModelRequest 的 sign 缝：这里只验
        // 它被传进来了；真实签名由 requestRemoteSignature fake 覆盖不到，
        // 故直接返回模型结果（buildRequest 本身不执行）。
        return modelResult();
      }
      localUsed += 1;
      if (localUsed <= 3) throw Object.assign(new Error('空响应'), { code: 'EMPTY_RESPONSE' });
      return modelResult();
    },
    fallback: { url: null, error: '无', code: 'SOURCE_UNAVAILABLE' },
  });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => resolver.resolveStream({ vid: '123456' }));
  }
  assert.equal(resolver.getSignTrackStatus().mode, 'remote');
  const result = await resolver.resolveStream({ vid: '123456' });
  assert.equal(result.url, 'https://qznovelvod.com/primary.mp4');
  assert.ok(remoteUsed >= 1, '远程模式的主通道尝试应带远程 buildRequest');
  assert.ok(calls.primary.some((c) => c.remote), '应有带 buildRequest 的主通道调用');
});

test('远程模式：远程签名缝真的被调到（values/body 进签名服务，返回的 URL 被采用）', async () => {
  const track = createSignTrack({ remoteSignerUrl: 'https://sign.example.com/sign' });
  const signerCalls = [];
  resolver.__resetForTests();
  const calls = { primary: [] };
  resolver.configure({
    signTrack: track,
    fetchVideoModelPlayUrl: async (vid, options) => {
      calls.primary.push(options);
      if (typeof options?.buildRequest === 'function') {
        // 远程轨：真的走一遍 buildRequest（playbackModelRequest 的 sign 缝）。
        const signed = await options.buildRequest(
          { device_id: '1234567890123456789', iid: '1234567890123456789', cdid: '00000000-0000-4000-8000-000000000000' },
          vid, 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/', '1004', 'model_0');
        assert.equal(signed.url, 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/?device_id=1234567890123456789');
        assert.equal(signed.headers['x-medusa'], 'fake-medusa');
        assert.equal(signed.method, 'POST');
        return modelResult();
      }
      throw Object.assign(new Error('空响应'), { code: 'EMPTY_RESPONSE' });
    },
    fetchPlayUrlSingle: async () => ({ url: null, error: '无', code: 'SOURCE_UNAVAILABLE' }),
    requestRemoteSignature: async ({ base, values, body }) => {
      signerCalls.push({ base, deviceId: values?.device_id, bodyIsBuffer: Buffer.isBuffer(body) });
      return { ok: true, url: 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/?device_id=1234567890123456789', headers: { 'x-medusa': 'fake-medusa' } };
    },
  });
  // 先本地连败 3 次切远程。
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => resolver.resolveStream({ vid: '123456' }));
  }
  assert.equal(resolver.getSignTrackStatus().mode, 'remote');
  const result = await resolver.resolveStream({ vid: '123456' });
  assert.equal(result.url, 'https://qznovelvod.com/primary.mp4');
  assert.equal(signerCalls.length, 1, '远程签名服务应被调一次');
  assert.equal(signerCalls[0].deviceId, '1234567890123456789');
  assert.equal(signerCalls[0].bodyIsBuffer, true, '签名 body 应为 gzip Buffer 原样透传');
});

test('vid 非法直接抛错，不发任何请求', async () => {
  const { calls } = setup({});
  await assert.rejects(() => resolver.resolveStream({ vid: 'abc' }), /分集编号无效/);
  await assert.rejects(() => resolver.resolveStream({}), /分集编号无效/);
  assert.equal(calls.primary.length, 0);
  assert.equal(calls.fallback.length, 0);
});

test('getRoutesStatus：含主通道、回退链、签名轨与 multi_video_model 冲突标注', () => {
  resolver.__resetForTests();
  const routes = resolver.getRoutesStatus();
  assert.equal(routes.primary.channel, 'video_model');
  assert.deepEqual(routes.fallback.order, ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.equal(routes.signTrack.mode, 'local');
  assert.match(routes.multiVideoModelConflict, /unresolved/);
  assert.match(routes.multiVideoModelConflict, /真机真网实测/);
});
