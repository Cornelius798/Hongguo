// 签名双轨状态机（Phase 2）：本地优先、3 次失败切远程、远程时本地
// 连续 2 次探测成功切回；远程未配置时留在本地、如实上报。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { createSignTrack, requestRemoteSignature } = require('./sign-track');

test('默认本地模式；本地成功清零连败', () => {
  const track = createSignTrack();
  assert.equal(track.mode(), 'local');
  assert.equal(track.isRemoteAvailable(), false);
  track.recordLocalFailure();
  track.recordLocalFailure();
  assert.equal(track.status().consecutiveLocalFailures, 2);
  track.recordLocalSuccess();
  assert.equal(track.status().consecutiveLocalFailures, 0);
  assert.equal(track.mode(), 'local');
});

test('本地连续 3 次失败切远程（已配置远程地址时）', () => {
  const track = createSignTrack({ remoteSignerUrl: 'https://signer.example.com/sign' });
  assert.equal(track.recordLocalFailure(), false);
  assert.equal(track.recordLocalFailure(), false);
  assert.equal(track.recordLocalFailure(), true);
  assert.equal(track.mode(), 'remote');
  assert.equal(track.status().switches, 1);
});

test('远程未配置时连败也不切远程，留在本地', () => {
  const track = createSignTrack();
  for (let i = 0; i < 10; i++) track.recordLocalFailure();
  assert.equal(track.mode(), 'local');
  assert.equal(track.status().remoteConfigured, false);
  assert.equal(track.status().totalLocalFailures, 10);
});

test('远程时本地连续 2 次探测成功切回本地；一次探测失败清零连胜', () => {
  const track = createSignTrack({ remoteSignerUrl: 'https://signer.example.com/sign' });
  track.recordLocalFailure();
  track.recordLocalFailure();
  track.recordLocalFailure();
  assert.equal(track.mode(), 'remote');
  assert.equal(track.recordLocalSuccess(), false); // 第 1 次探测成功
  assert.equal(track.mode(), 'remote');
  track.recordLocalFailure(); // 探测失败，清零
  assert.equal(track.status().consecutiveLocalProbeSuccesses, 0);
  assert.equal(track.recordLocalSuccess(), false);
  assert.equal(track.recordLocalSuccess(), true); // 第 2 次连续成功，切回
  assert.equal(track.mode(), 'local');
  assert.equal(track.status().switches, 2);
});

test('远程失败不自动切回；阈值可配', () => {
  const track = createSignTrack({
    localFailThreshold: 2, localSuccessToReturn: 1,
    remoteSignerUrl: 'https://signer.example.com/sign',
  });
  track.recordLocalFailure();
  track.recordLocalFailure();
  assert.equal(track.mode(), 'remote');
  track.recordRemoteFailure();
  track.recordRemoteFailure();
  assert.equal(track.mode(), 'remote');
  assert.equal(track.recordLocalSuccess(), true); // 阈值 1，一次即切回
  assert.equal(track.mode(), 'local');
});

test('setRemoteSignerUrl 只接受无凭据 HTTPS 地址', () => {
  const track = createSignTrack();
  assert.throws(() => track.setRemoteSignerUrl('http://x.example.com'), /HTTPS/);
  assert.throws(() => track.setRemoteSignerUrl('https://user:pass@example.com'), /凭据/);
  assert.equal(track.setRemoteSignerUrl('https://signer.example.com/sign'), 'https://signer.example.com/sign');
  assert.equal(track.isRemoteAvailable(), true);
  assert.equal(track.setRemoteSignerUrl(''), '');
  assert.equal(track.isRemoteAvailable(), false);
});

test('requestRemoteSignature：未配置时返回 ok:false，不发请求', async () => {
  let called = false;
  const result = await requestRemoteSignature({ base: 'https://example.com/x', values: {} }, {
    url: '',
    fetchImpl: async () => { called = true; throw new Error('must not call'); },
  });
  assert.equal(result.ok, false);
  assert.equal(called, false);
});

test('requestRemoteSignature：按契约 POST 并校验返回地址与字段', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        url: 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_model/v1/?signed=1',
        headers: { 'x-gorgon': 'abc', 'x-khronos': '123', 'x-medusa': 'zzz' },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const result = await requestRemoteSignature(
      { base: 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_model/v1/', values: { aid: '8662' }, body: Buffer.from('payload') },
      { url: `http://127.0.0.1:${port}/sign` },
    );
    assert.equal(result.ok, true);
    assert.equal(result.url, 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_model/v1/?signed=1');
    assert.deepEqual(result.headers, { 'x-gorgon': 'abc', 'x-khronos': '123', 'x-medusa': 'zzz' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].body.base, 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_model/v1/');
    assert.equal(seen[0].body.bodyBase64, Buffer.from('payload').toString('base64'));
  } finally {
    server.close();
  }
});

test('requestRemoteSignature：非 200 / 非法地址 / 空签名字段都返回 ok:false', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/bad-host')) {
      return { status: 200, json: async () => ({ url: 'https://evil.example.com/x', headers: { a: 'b' } }) };
    }
    if (url.includes('/empty-headers')) {
      return { status: 200, json: async () => ({ url: 'https://api5-normal-sinfonlineb.fqnovel.com/x', headers: {} }) };
    }
    return { status: 500, json: async () => ({}) };
  };
  for (const path of ['/500', '/bad-host', '/empty-headers']) {
    const result = await requestRemoteSignature({ base: 'https://x/', values: {} }, {
      url: `http://127.0.0.1:1${path}`, fetchImpl,
    });
    assert.equal(result.ok, false, path);
  }
});
