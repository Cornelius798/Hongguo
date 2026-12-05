// SPDX-License-Identifier: GPL-3.0-only
'use strict';

// 解析接口直链（短剧之家式取源）：一次请求直接拿到视频直链 + 解密 key，
// 交给播放器就播，不走多源串联。逻辑移植自真果鉴
// kuoluoss/zhenguojian 的 provider_hongguo_playback.go（Go -> JS）。
// 响应可能是 v2. 信封加密格式；spade_a 按同样的算法派生 16 字节 AES key，
// 以 32 位 hex 字符串放进 playInfo.contentKey，复用本项目已有的
// FFmpeg -decryption_key 解密通道（main.js decryptContentKeyFile）。

const axios = require('axios');
const crypto = require('crypto');

const DJAPI_URL = 'https://djapi.999888456.xyz/api/hongguo/play';
const DJAPI_REFERER = 'https://novel.snssdk.com/';
const DJAPI_TIMEOUT_MS = 8000;

function decodeDjapiBase64(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('解析接口密钥数据为空');
  const padded = text + '='.repeat((4 - (text.length % 4)) % 4);
  const buf = Buffer.from(padded, 'base64');
  if (!buf.length) throw new Error('解析接口密钥编码无效');
  return buf;
}

function pkcs7Unpad(plain) {
  if (!plain.length) throw new Error('解析接口响应解密失败');
  const pad = plain[plain.length - 1];
  if (pad < 1 || pad > 16 || pad > plain.length) throw new Error('解析接口响应解密失败');
  for (let i = 0; i < pad; i++) {
    if (plain[plain.length - 1 - i] !== pad) throw new Error('解析接口响应解密失败');
  }
  return plain.subarray(0, plain.length - pad);
}

function popcount(value) {
  let count = 0;
  for (let v = value >>> 0; v; v >>>= 1) count += v & 1;
  return count;
}

// v2. 信封：v2.<hex 材料前 4 字节为版本头 + 密钥材料>.<base64 AES-CBC 密文>。
function decodeDjapiResponse(body) {
  const text = String(body || '').trim();
  if (!text.startsWith('v2.')) return Buffer.from(text, 'utf8');
  const firstDot = text.indexOf('.');
  const secondDot = text.indexOf('.', firstDot + 1);
  if (firstDot < 0 || secondDot < 0) throw new Error('解析接口响应密钥无效');
  const hexPart = text.slice(firstDot + 1, secondDot);
  const cipherPart = text.slice(secondDot + 1);
  if (hexPart.length <= 4 || hexPart.length > 1028) throw new Error('解析接口响应密钥无效');
  const encoded = Buffer.from(hexPart.slice(4), 'hex');
  if (encoded.length < 32) throw new Error('解析接口响应密钥无效');
  const mask = [104, 64, 70, 166, 190, 168, 143, 130, 225, 254, 251, 217, 196, 34, 45, 60, 29, 20, 103, 105];
  const material = Buffer.alloc(encoded.length);
  for (let index = 0; index < encoded.length; index++) {
    const current = encoded[index];
    const previous = index > 0 ? encoded[index - 1] : 109;
    const slot = index % mask.length;
    const salt = mask[slot] ^ ((90 + 13 * slot) & 0xff) ^ 85;
    const shifted = (current + 215 - 11 * index) & 0xff;
    const rotated = ((shifted << 3) | (shifted >> 5)) & 0xff;
    material[index] = previous ^ salt ^ rotated;
  }
  const ciphertext = decodeDjapiBase64(cipherPart);
  if (!ciphertext.length || ciphertext.length % 16 !== 0) throw new Error('解析接口加密响应无效');
  const decipher = crypto.createDecipheriv('aes-128-cbc', material.subarray(0, 16), material.subarray(16, 32));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return pkcs7Unpad(plain);
}

// spade_a -> 16 字节 AES-128 key（与真果鉴 hongguoContentKey 同算法）。
function hongguoContentKey(value) {
  const text = String(value || '');
  if (text.length > 1024) throw new Error('红果媒体密钥数据过长');
  const raw = decodeDjapiBase64(text);
  if (raw.length < 3) throw new Error('红果媒体密钥编码无效');
  const tagLength = (raw[0] ^ raw[1] ^ raw[2]) - 48;
  const contentLength = raw.length - tagLength - 1;
  if (tagLength < 1 || contentLength < 33 || contentLength >= raw.length) throw new Error('红果媒体密钥结构无效');
  const seed = raw[raw.length - tagLength - 2] ^ raw[raw.length - tagLength - 1];
  let tag = '';
  for (let index = 0; index < tagLength; index++) {
    tag += String.fromCharCode(raw[raw.length - tagLength + index] ^ seed);
  }
  if (tag === 'app_v2' || tag === 'web_v2') throw new Error('红果媒体密钥版本暂不支持');
  const decoded = Buffer.alloc(contentLength);
  let previousEven = 250;
  let previousOdd = 85;
  for (let index = 0; index < contentLength; index++) {
    const current = raw[1 + index];
    let previous = previousEven;
    if (index % 2 === 0) previousEven = current;
    else { previous = previousOdd; previousOdd = current; }
    decoded[index] = (((previous ^ current) - 21 - popcount(index)) & 0xff);
  }
  const padding = parseInt(String.fromCharCode(decoded[0]), 36);
  if (!Number.isFinite(padding) || contentLength - padding - 1 !== 32) throw new Error('红果媒体密钥内容无效');
  const key = Buffer.from(decoded.subarray(1, 33).toString('ascii'), 'hex');
  if (key.length !== 16) throw new Error('红果媒体密钥不是有效的 AES-128 密钥');
  return key;
}

async function fetchDjapiPlayUrl(seriesId, vid, { signal, userAgent, axios: http } = {}) {
  const client = http || axios;
  if (!/^\d+$/.test(String(seriesId)) || !/^\d+$/.test(String(vid))) {
    throw Object.assign(new Error('解析接口需要有效的剧集编号'), { code: 'INVALID_RESPONSE' });
  }
  const reference = {
    content_type: 1004,
    from_video_id: '',
    series_id: String(seriesId),
    vid: String(vid),
    video_platform: 3,
  };
  const id = Buffer.from(JSON.stringify(reference), 'utf8').toString('base64');
  let res;
  try {
    res = await client.get(`${DJAPI_URL}?id=${encodeURIComponent(id)}`, {
      timeout: DJAPI_TIMEOUT_MS,
      signal,
      responseType: 'text',
      headers: { Accept: 'application/json, text/plain, */*' },
      validateStatus: (status) => status >= 200 && status < 300,
    });
  } catch (error) {
    if (error?.code === 'ERR_CANCELED') throw error;
    const status = Number(error?.response?.status || 0);
    throw Object.assign(new Error(status ? `解析接口请求失败（HTTP ${status}）` : '解析接口请求失败'), {
      code: status >= 300 && status <= 599 ? `HTTP_${status}` : 'NETWORK_ERROR',
    });
  }
  const decoded = decodeDjapiResponse(res.data);
  let response;
  try {
    response = JSON.parse(decoded.toString('utf8'));
  } catch (_) {
    throw Object.assign(new Error('解析接口返回了无效数据'), { code: 'INVALID_RESPONSE' });
  }
  for (const flag of [response.parse, response.jx]) {
    const text = String(flag ?? '').trim();
    if (!['', 'null', 'false', '0', '"0"', '""'].includes(text)) {
      throw Object.assign(new Error('解析接口没有返回直接媒体地址'), { code: 'EMPTY_RESPONSE' });
    }
  }
  let selected = null;
  let bestQuality = -1;
  let keyErr = null;
  for (const option of Array.isArray(response.key_urls) ? response.key_urls : []) {
    const mediaURL = String(option?.src || '').trim();
    if (!mediaURL || mediaURL.length > 8192) continue;
    let candidate;
    try {
      candidate = new URL(mediaURL);
    } catch (_) {
      continue;
    }
    if (!['https:', 'http:'].includes(candidate.protocol) || candidate.username || candidate.password) continue;
    if (!/^[a-f\d]{32}$/i.test(String(option?.kid || '').trim())) {
      keyErr = new Error('红果媒体密钥标识无效');
      continue;
    }
    let key;
    try {
      key = hongguoContentKey(String(option?.spade_a || ''));
    } catch (error) {
      keyErr = error;
      continue;
    }
    const quality = parseInt(String(option?.name || '').match(/\d+/)?.[0] || '0', 10) || 0;
    const media = {
      url: candidate.href,
      contentKey: key.toString('hex'),
      codec: '',
      source: 'djapi',
      vid: String(vid),
      userAgent: userAgent || '',
      referer: DJAPI_REFERER,
    };
    if (!selected || quality > bestQuality) {
      selected = media;
      bestQuality = quality;
    }
  }
  if (selected) return selected;
  if (keyErr) throw keyErr;
  throw Object.assign(new Error('解析接口未返回该集可用的媒体和密钥'), { code: 'EMPTY_RESPONSE' });
}

module.exports = { fetchDjapiPlayUrl, decodeDjapiResponse, hongguoContentKey, DJAPI_URL };
