// danmaku-send.test.cjs — 发弹幕测试（离线；transport 与登录状态均注入）。
// 最要紧的断言：未登录时返回明确的 NOT_LOGGED_IN，绝不静默失败、
// 绝不假装发出去了；已登录但无发送通道时同样明确报错，不编造端点。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const sender = require('./danmaku-send');

const SERIES = '7503745441910017049';
const VID = '7503780574541122622';
const loggedIn = async () => ({ loggedIn: true });
const loggedOut = async () => ({ loggedIn: false });

test('未登录时返回明确的 NOT_LOGGED_IN，不发请求、不静默失败', async () => {
  let calls = 0;
  const result = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙',
    getLoginStatus: loggedOut,
    transport: async () => { calls++; return { data: { code: 0 } }; },
    sendUrl: 'https://example.invalid/send',
  });
  assert.equal(result.success, false);
  assert.equal(result.code, sender.NOT_LOGGED_IN);
  assert.match(result.error, /需先登录/);
  assert.equal(calls, 0);
});

test('默认登录状态就是未登录（账号 phase 未接线前）', async () => {
  const result = await sender.sendDanmaku({ seriesId: SERIES, vid: VID, text: '好家伙' });
  assert.equal(result.success, false);
  assert.equal(result.code, sender.NOT_LOGGED_IN);
});

test('登录状态读取失败也按未登录处理', async () => {
  const result = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙',
    getLoginStatus: async () => { throw new Error('boom'); },
  });
  assert.equal(result.success, false);
  assert.equal(result.code, sender.NOT_LOGGED_IN);
});

test('已登录但无发送通道时返回 SEND_NOT_WIRED，不编造端点', async () => {
  const noTransport = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙', getLoginStatus: loggedIn,
  });
  assert.equal(noTransport.success, false);
  assert.equal(noTransport.code, sender.SEND_NOT_WIRED);
  assert.match(noTransport.error, /尚未接线/);

  const noUrl = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙', getLoginStatus: loggedIn,
    transport: async () => ({ data: { code: 0 } }),
  });
  assert.equal(noUrl.success, false);
  assert.equal(noUrl.code, sender.SEND_NOT_WIRED);
});

test('已登录且注入 transport 时真正发送，响应 code 0 为成功', async () => {
  let captured;
  const result = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙', time: 12.5, color: '#FF0000',
    getLoginStatus: loggedIn,
    sendUrl: 'https://example.invalid/send',
    transport: async (request) => {
      captured = request;
      return { data: JSON.stringify({ code: 0, data: { comment_id: 'c-99' } }) };
    },
  });
  assert.equal(result.success, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.id, 'c-99');
  assert.equal(captured.url, 'https://example.invalid/send');
  assert.equal(captured.body.group_id, VID);
  assert.equal(captured.body.offset_time, 12500);
  assert.equal(captured.body.content.text, '好家伙');
  assert.equal(captured.body.content.color, '#FF0000');
});

test('发送被上游拒绝时返回 SEND_FAILED，不谎称成功', async () => {
  const result = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙', getLoginStatus: loggedIn,
    sendUrl: 'https://example.invalid/send',
    transport: async () => ({ data: { code: 110001 } }),
  });
  assert.equal(result.success, false);
  assert.equal(result.code, sender.SEND_FAILED);
});

test('参数校验：非法编号、空文本、超长文本、越界时间、非法位置', async () => {
  const base = { seriesId: SERIES, vid: VID, text: '好家伙', getLoginStatus: loggedIn };
  for (const options of [
    { ...base, seriesId: 'hema:1' },
    { ...base, text: '' },
    { ...base, text: '   ' },
    { ...base, text: 'x'.repeat(201) },
    { ...base, time: -1 },
    { ...base, time: 99999999 },
    { ...base, mode: 'fly' },
    null, [], 'x',
  ]) {
    const result = await sender.sendDanmaku(options);
    assert.equal(result.success, false, JSON.stringify(options));
    assert.equal(result.code, sender.SEND_INVALID, JSON.stringify(options));
  }
});

test('颜色归一：非法值变白，不影响发送', async () => {
  let captured;
  const result = await sender.sendDanmaku({
    seriesId: SERIES, vid: VID, text: '好家伙', color: '乱七八糟',
    getLoginStatus: loggedIn,
    sendUrl: 'https://example.invalid/send',
    transport: async (request) => { captured = request; return { data: { code: 0 } }; },
  });
  assert.equal(result.success, true);
  assert.equal(captured.body.content.color, '#FFFFFF');
});

test('buildSendBody 与取弹幕同一 commentapi 族参数', () => {
  const body = sender.buildSendBody({ vid: VID, text: '好家伙', timeSec: 1.2, color: '#FFFFFF' });
  assert.equal(body.comment_source, 601);
  assert.equal(body.group_id, VID);
  assert.equal(body.group_type, 30);
  assert.equal(body.comment_type, 20);
  assert.equal(body.offset_time, 1200);
});
