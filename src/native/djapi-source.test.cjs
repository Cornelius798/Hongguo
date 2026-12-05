// djapi 解析接口（短剧之家式直链）的加解密移植验证：
// 向量由 Go 原版算法正向生成（见 /tmp/gen-vectors.cjs），
// 与真果鉴 provider_hongguo_playback.go 的输出逐字节一致。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { decodeDjapiResponse, hongguoContentKey } = require('./djapi-source');

const SPADE_A = 'm7wT+lu9EvRZvRL2X7oR9EG5DvZfpibfXaYm3VuhJd+lo7JldGJl';
const ENVELOPE = 'v2.00006a5785e8861c78196d8c350d79b89e8af8d7655dcac5b1c0e82e0f20a6635443091f496d1ae902dff301803d9b32f0e5.nOnhVuwT5BCkkh/Jg2uIlVmQh2ykXr4i8AvveIy5nTMk79twlnmkYPjWmfuaH/GpFKROs9G+f38qnDbI4/g/6gXVE0x9z+bBMysTz/OwNGhU7pd+nu2bhJg5q0VDioQ4Tg3CPQ82jaZssixNupdgTNHrYyFKIfzAQYPKlCrmim/3bhZe3gbD9bO6VRaUIUFO2cIzMiK9hxQWOFamSzxC+hRazESeVkEIKisQMER1U8e0VT3dk8KvZEjhCn35XqfA';
const PLAINTEXT = '{"parse":"","jx":"","key_urls":[{"name":"1080p","src":"https://example.com/v.mp4","kid":"00112233445566778899aabbccddeeff","spade_a":"m7wT+lu9EvRZvRL2X7oR9EG5DvZfpibfXaYm3VuhJd+lo7JldGJl"}]}';

test('djapi spade_a derives the same AES-128 key as the Go original', () => {
  assert.equal(hongguoContentKey(SPADE_A).toString('hex'), '00112233445566778899aabbccddeeff');
  assert.throws(() => hongguoContentKey('!!!not-base64!!!'), /编码无效|结构无效/);
  assert.throws(() => hongguoContentKey('aGVsbG8='), /结构无效|内容无效/);
});

test('djapi v2 envelope decrypts to the original JSON', () => {
  assert.equal(decodeDjapiResponse(ENVELOPE).toString('utf8'), PLAINTEXT);
  assert.equal(decodeDjapiResponse('{"a":1}').toString('utf8'), '{"a":1}');
  assert.throws(() => decodeDjapiResponse('v2.00'), /响应密钥无效/);
});
