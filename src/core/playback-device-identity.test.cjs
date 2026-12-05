// 每次签名换新随机设备身份（Phase 2，playback-device.freshRandomIdentity）。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { freshRandomIdentity } = require('./playback-device');

const NUMERIC = /^\d{1,30}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

test('freshRandomIdentity：格式与服务端校验一致（数字串含非零位 + UUID cdid）', () => {
  for (let i = 0; i < 50; i++) {
    const identity = freshRandomIdentity();
    assert.match(identity.device_id, NUMERIC);
    assert.match(identity.iid, NUMERIC);
    assert.ok(/[1-9]/.test(identity.device_id), 'device_id 须含非零数字');
    assert.ok(/[1-9]/.test(identity.iid), 'iid 须含非零数字');
    assert.match(identity.cdid, UUID);
    assert.equal(Object.isFrozen(identity), true);
  }
});

test('freshRandomIdentity：每次生成都不相同（不写死、不复用）', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const identity = freshRandomIdentity();
    const key = `${identity.device_id}|${identity.iid}|${identity.cdid}`;
    assert.ok(!seen.has(key), `第 ${i} 次生成了重复身份`);
    seen.add(key);
  }
});
