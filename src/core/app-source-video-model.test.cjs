// 主通道 video_model/v1/ + 顶层 video_id（Phase 2）：直出/嵌套响应形状、
// 每次尝试换新随机设备身份、签名失败后试无签名、失败记 attempts。
// 注意：响应包络与端点死活的真网判定只能在真机做；这里只测代码按约定走。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const vid = '7700946421087751193';
const media = 'https://qznovelvod.com/synthetic.mp4';
const model = () => ({
  video_id: 'synthetic-video', video_duration: 60,
  video_list: {
    sd: { codec_type: 'h264', vwidth: 360, vheight: 640, quality_desc: '360p',
      main_url: media, encrypt_info: { encrypt: false } },
    hd: { codec_type: 'h264', vwidth: 1080, vheight: 1920, quality_desc: '1080p',
      main_url: media, spade_a: 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==', encrypt_info: { encrypt: true } },
    hevc1080: { codec_type: 'hevc', vwidth: 1080, vheight: 1920, quality_desc: '1080p',
      main_url: media, encrypt_info: { encrypt: false } },
    bvc2: { codec_type: 'bytevc2', vwidth: 1080, vheight: 1920, quality_desc: '1080p',
      main_url: media, encrypt_info: { encrypt: false } },
  },
});
const answer = (data) => ({ status: 200, headers: {}, data: JSON.stringify(data) });

function fixture(respond, { buildRequest } = {}) {
  const calls = [], identities = [];
  let identityCounter = 0;
  const module = { exports: {} };
  const context = { module, Buffer, URL, AbortSignal, setTimeout, clearTimeout,
    require(name) {
      if (name === './playback-device') {
        return {
          freshRandomIdentity() {
            identityCounter += 1;
            const id = String(1000000000000000 + identityCounter); // 1e15 内，整数精度安全
            identities.push(id);
            return { device_id: id, iid: id, cdid: `00000000-0000-4000-8000-${String(identityCounter).padStart(12, '0')}` };
          },
          registerPlaybackDevice: async () => ({ device_id: '1', iid: '1', cdid: 'x' }),
          getPlaybackDevice: async () => ({ device_id: '1', iid: '1', cdid: 'x' }),
          resetPlaybackDevice() {},
        };
      }
      if (name === './sdk-playback') return { resolveSdkPlayback: async () => null };
      if (name === 'axios') return async (config) => {
        calls.push(config);
        return typeof respond === 'function' ? respond(config) : respond;
      };
      return require(name.startsWith('.') ? path.join(__dirname, name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./app-source'), 'utf8'), context);
  const api = module.exports;
  return {
    calls, identities,
    fetch: (options = {}) => api.fetchVideoModelPlayUrl(vid, {
      quality: 'auto', ...(buildRequest ? { buildRequest } : {}), ...options,
    }),
    extract: (response, contentType) => api.extractVideoModel(response, vid, contentType),
    directory: (seriesId, options) => api.fetchAppDirectoryEpisodeList(seriesId, options),
    buildQualityList: api.buildQualityList,
  };
}

test('extractVideoModel：直出 / 嵌套 / 按 vid 挂 / 本身即模型四种形状都认', () => {
  const f = fixture(answer({ code: 0, data: {} }));
  const m = model();
  // vm 里的对象与宿主对象原型不同，比较用 JSON（下同）。
  const same = (value) => JSON.stringify(value) === JSON.stringify(m);
  assert.ok(same(f.extract({ code: 0, data: { video_model: JSON.stringify(m) } })));
  assert.ok(same(f.extract({ code: 0, data: { video_model: m } })));
  assert.ok(same(f.extract({ code: 0, data: { '1004': { [vid]: { video_model: JSON.stringify(m) } } } })));
  assert.ok(same(f.extract({ code: 0, data: { video_model_data: { [vid]: { video_model: m } } } })));
  assert.ok(same(f.extract({ code: 0, data: { [vid]: { video_model: JSON.stringify(m) } } })));
  assert.ok(same(f.extract({ code: 0, data: m })));
  assert.equal(f.extract({ code: 0, data: {} }), null);
  assert.equal(f.extract({ code: 0, data: { video_model: { video_id: 'x' } } }), null); // 无 video_list 不算模型
  assert.equal(f.extract(null), null);
});

test('主通道：直出模型一次成功，返回最高档默认 + 有序画质列表 + 编码信息', async () => {
  const f = fixture(answer({ code: 0, data: { video_model: model() } }));
  const result = await f.fetch();
  assert.equal(result.channel, 'video_model');
  assert.equal(result.signed, true);
  assert.equal(result.url, media);
  assert.equal(result.defaultQuality, '1080p');
  assert.equal(JSON.stringify(result.fallbackChain), JSON.stringify(['1080p', '360p', 'auto']));
  // 主通道结果必须带 spadeA（流式准入只认 spadeA；contentKey-only 不进流式，
  // 见 streaming-playback 的准入判定与测试）：spade_a 与派生的 contentKey 都要透出。
  assert.equal(result.spadeA, 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==');
  assert.equal(result.contentKey, '287216bfa89e662a0f748120c305e199');
  assert.equal(result.qualities.length, 4);
  assert.equal(result.qualities[0].pixels, 1080);
  assert.equal(result.qualities[0].codec, 'h264');
  assert.ok(result.qualities.some((q) => q.codec === 'bytevc2' && q.pixels === 1080));
  assert.ok(result.qualities.some((q) => q.codec === 'hevc' && q.pixels === 1080));
  assert.equal(f.calls.length, 1);
  assert.ok(new URL(f.calls[0].url).pathname.endsWith('/novel/player/video_model/v1/'));
});

test('主通道：嵌套模型形状也一次成功', async () => {
  const m = model();
  const f = fixture(answer({ code: 0, data: { video_model_data: { [vid]: { video_model: JSON.stringify(m) } } } }));
  const result = await f.fetch();
  assert.equal(result.channel, 'video_model');
  assert.equal(result.url, media);
});

test('主通道：每次尝试换新随机设备身份（query 里的 device_id 各不相同）', async () => {
  let calls = 0;
  const f = fixture(() => {
    calls += 1;
    // 前两次签名尝试被拒（110001），第三次（无签名环）成功。
    if (calls <= 2) return answer({ code: 110001, data: {} });
    return answer({ code: 0, data: { video_model: model() } });
  });
  const result = await f.fetch();
  assert.equal(result.channel, 'video_model');
  assert.ok(f.identities.length >= 3, `期望至少三次尝试，实际 ${f.identities.length}`);
  assert.equal(new Set(f.identities).size, f.identities.length, '每次尝试的设备身份必须不同');
});

test('主通道：签名全失败后试无签名环；无签名也失败则抛错并记 attempts', async () => {
  const f = fixture(answer({ code: 110001, data: {} }));
  await assert.rejects(f.fetch(), (error) => {
    assert.equal(error.code, 'BUSINESS_REJECTED');
    assert.equal(error.businessCode, 110001);
    assert.ok(Array.isArray(error.attempts) && error.attempts.length >= 2);
    assert.ok(error.attempts.every((a) => a.endpoint.includes('/novel/player/video_model/v1/')));
    return true;
  });
  // 签名两域名 + 无签名两域名 = 4 次尝试（110001 可重试）。
  assert.equal(f.calls.length, 4);
  // V5 签名带 x-medusa；无签名环不带任何签名字段。
  assert.equal(f.calls.filter((c) => c.headers['x-medusa']).length, 2);
  assert.equal(f.calls.filter((c) => !c.headers['x-medusa']).length, 2);
});

test('主通道：业务拒绝非 110001 时立即停，不继续试其它域名', async () => {
  const f = fixture(answer({ code: 100001, data: {} }));
  await assert.rejects(f.fetch(), { code: 'BUSINESS_REJECTED', businessCode: 100001 });
  assert.equal(f.calls.length, 1);
});

test('主通道：空响应（HTTP 200 + 0 字节）走重试，耗尽后抛 EMPTY_RESPONSE', async () => {
  const f = fixture({ status: 200, headers: {}, data: '' });
  await assert.rejects(f.fetch(), { code: 'EMPTY_RESPONSE' });
  assert.equal(f.calls.length, 4);
});

test('buildQualityList：按像素降序、同像素按编码兼容度排，同档去重', () => {
  const f = fixture(answer({ code: 0, data: {} }));
  const list = f.buildQualityList([
    { pixels: 720, width: 720, height: 1280, codec: 'h264', codecRank: 0 },
    { pixels: 1080, width: 1080, height: 1920, codec: 'bytevc2', codecRank: 2 },
    { pixels: 1080, width: 1080, height: 1920, codec: 'h264', codecRank: 0 },
    { pixels: 1080, width: 1080, height: 1920, codec: 'h264', codecRank: 0 },
    { pixels: 360, width: 360, height: 640, codec: 'hevc', codecRank: 1 },
    { pixels: 0, width: 0, height: 0, codec: 'h264', codecRank: 0 },
  ]);
  assert.equal(JSON.stringify(list.map((q) => `${q.label}:${q.codec}`)),
    JSON.stringify(['1080p:h264', '1080p:bytevc2', '720p:h264', '360p:hevc']));
});

test('目录接口：items / video_list 两种形状都解析出纯数字分集 ID', async () => {
  const f = fixture((config) => {
    const url = new URL(config.url);
    if (url.pathname === '/reading/bookapi/directory/all_items/v/') {
      return answer({ code: 0, data: { items: [{ vid: '11' }, { vid: '12', title: '第2集' }] } });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });
  const result = await f.directory('1');
  assert.equal(result.source, 'directory');
  assert.equal(result.total, 2);
  assert.equal(JSON.stringify(result.episodes.map((e) => e.vid)), JSON.stringify(['11', '12']));
  assert.equal(result.episodes[1].title, '第2集');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, 'GET');
});

test('目录接口：非数字 vid / 空列表都抛错，不静默返回脏数据', async () => {
  const bad = fixture(answer({ code: 0, data: { items: [{ vid: 'abc' }] } }));
  await assert.rejects(bad.directory('1'), { code: 'INVALID_RESPONSE' });
  const empty = fixture(answer({ code: 0, data: { items: [] } }));
  await assert.rejects(empty.directory('1'), { code: 'INVALID_RESPONSE' });
  const noList = fixture(answer({ code: 0, data: {} }));
  await assert.rejects(noList.directory('1'), { code: 'INVALID_RESPONSE' });
  await assert.rejects(noList.directory('not-a-number'), { code: 'INVALID_OPTIONS' });
});
