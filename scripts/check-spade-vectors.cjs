'use strict';
/**
 * Spade-A 交叉验证脚本（duanju-zero v3.0 Phase 0，1-6）。
 *
 * 验证咱们的 spade_a 解包实现与四家开源实现一致，只对照常量与真值，
 * 不复制任何一家的函数。本脚本只含：常量表、测试向量、自己的验证逻辑。
 *
 * 真值来源：
 *   - 5 组 spade_a -> content key：zhangbaio/hongguo 的 frida/unwrap_spade.py
 *     _TRUTH，libttmplayer.so FUN_001c4550 hook 运行时抓取（5/5 自测通过，
 *     本机 python3 frida/unwrap_spade.py 已复核 5/5）。下面是其 37 字节
 *     原始 spade 的 base64 形式 + 期望 16 字节 key（hex）。
 *   - spade URL KDF 向量：seed 固定，H2 由 Python hashlib.sha512 独立算出
 *     （与 Node crypto 交叉验证）；密文由 openssl AES-128-CBC 独立生成。
 *   - ver2 合成向量：本脚本现场构造的 40 字节 app_v2 标记 blob（非真实
 *     spade_a），只用于验证 fail-closed 行为。
 *
 * 对照源（均已逐行读过，只记录常量，不抄代码）：
 *   - drpys woshishiq1/drpys spider/js/红果果[短].js deriveContentKey /
 *     decryptSpadeUrl（JS 原版）
 *   - N3urda/hongguoTV kotlin-tv/.../MediaCrypto.kt deriveKey/decryptUrl
 *     与 ios-native MediaCrypto.swift（Kotlin/Swift 移植）
 *   - zhangbaio/hongguo frida/unwrap_spade.py unwrap_v1（.so 逆向真值）
 *   - beilunyang/openhongguo internal/drm/spade.go Derive（Go，v1+v2）
 *   - ZainCheung/smovie internal/hongguo/play.go deriveContentKey /
 *     decryptSpadeURL（Go 移植，补充对照）
 *   - zfdang/hongguo-open-player src/server/native/hongguo.js deriveKey 与
 *     app-source.js deriveContentKey/decryptSpadeUrl（JS，补充对照）
 *
 * 用法：node scripts/check-spade-vectors.cjs（工作目录根目录执行）
 * 退出码：全部 PASS 为 0，否则为 1。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { deriveKey } = require(path.join(ROOT, 'src', 'native', 'hongguo.js'));
const { hongguoContentKey } = require(path.join(ROOT, 'src', 'native', 'djapi-source.js'));

// ---------------------------------------------------------------- 真值向量
// zhangbaio/hongguo frida/unwrap_spade.py _TRUTH（37 字节原始 spade 的 base64）。
const TRUTH_VECTORS = [
  { spadeB64: 'k7wd8lO6G/dhixnESLgG9k2BCvxFtxX+Xrkl8my/EvVBugmCgg==', keyHex: '287216bfa89e662a0f748120c305e199' },
  { spadeB64: 'obwv8WS5HfBNvwDxfboA9Hy7NcJ7kirsZ6Yo61KXL9x+oDanpw==', keyHex: 'd742b28967e4e6c92b699f4375add27f' },
  { spadeB64: 'nLwS+1iHIc1ptzn5d7cL50KcCOB0mQ7IR4Q9zHOGOM92sz68vA==', keyHex: '113fb30d9767d80e3edbb905b052204f' },
  { spadeB64: 'o7wt92C6K8J7izTASokH9Ve+GfJJvjXHSLoD9k+8H/Fhuimiog==', keyHex: 'b5674a8384f25d757585dadf343274d5' },
  { spadeB64: 'nLwS9Fq6EfdvuBT0RL0V9FmyJctejBXdRZoP0XCsCtNYqhCLiw==', keyHex: '121846f9d5829130ebc0397023feaf8c' },
];

// 四家 + 咱们三处实现共用的 64 字节 KDF 常量（spade URL 解密 / ttEncrypt 共用）。
const KDF_CONSTANT_HEX = '4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58';

// spade URL 向量：seed 固定；H2 由 Python hashlib 独立算出；密文 openssl 生成。
const URL_SEED_HEX = '00112233445566778899aabbccddeeff';
const URL_H2_HEX = '35e12e445724c22143cd0c28972faf718b1c5f0dcfeed665791f77f7bac68a0b0c38cb3daa9cf4e2786bb5f1ca37cb214105db2ee088bc8888f462bf695fb0ed';
const URL_ENVELOPE_B64 = 'qAABAND+G5nGfBmT74ZnTUvzIe1BNEgfXIZyVAzbf8wAHamZ';
const URL_EXPECTED = 'https://video.example.com/v.mp4';

// ---------------------------------------------------------------- 各家常量表
// seedEven/seedOdd：偶/奇下标的滚动种子初值；term：每字节加的 (-21 - popcount(i))。
// extract：'slice' = 直接取 unscramble 后 [1:33] 作 32 hex；'hval' = 按首字节
// hex 值切出 key（openhongguo/zhangbaio/咱们 hongguo.js/djapi 的做法）。
// 注意：0xeb - popcount 与 (-21 - popcount) & 0xff 是同一个值（0xeb = 235 = -21 mod 256）。
const HOUSES = [
  { name: 'drpys（JS 原版）', file: 'spider/js/红果果[短].js deriveContentKey', even: 246, odd: 85, extract: 'slice' },
  { name: 'hongguoTV Kotlin', file: 'MediaCrypto.kt deriveKey', even: 246, odd: 85, extract: 'slice' },
  { name: 'hongguoTV Swift', file: 'MediaCrypto.swift deriveKey', even: 246, odd: 85, extract: 'slice' },
  { name: 'smovie（Go）', file: 'internal/hongguo/play.go deriveContentKey', even: 246, odd: 85, extract: 'slice' },
  { name: 'hongguo-open-player app-source.js', file: 'app-source.js deriveContentKey', even: 246, odd: 85, extract: 'slice' },
  { name: '咱们 app-source.js', file: 'src/native/app-source.js deriveContentKey', even: 246, odd: 85, extract: 'slice' },
  { name: 'openhongguo（Go spade.go v1）', file: 'internal/drm/spade.go Derive/scramble', even: 250, odd: 85, extract: 'hval' },
  { name: 'zhangbaio（.so 逆向真值）', file: 'frida/unwrap_spade.py unwrap_v1', even: 250, odd: 85, extract: 'hval' },
  { name: 'hongguo-open-player hongguo.js', file: 'hongguo.js deriveKey', even: 250, odd: 85, extract: 'hval' },
  { name: '咱们 hongguo.js', file: 'src/native/hongguo.js deriveKey', even: 250, odd: 85, extract: 'hval' },
  { name: '咱们 djapi-source.js', file: 'djapi-source.js hongguoContentKey', even: 250, odd: 85, extract: 'hval' },
];

// ---------------------------------------------------------------- 自己的参考实现
function popcount(n) {
  let c = 0;
  while (n) { c += n & 1; n >>>= 1; }
  return c;
}

function hexDigitValue(b) {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x61 && b <= 0x66) return b - 0x57;
  if (b >= 0x41 && b <= 0x46) return b - 0x37;
  return -1;
}

// 参数化参考解包：只用上面常量表里的种子做滚动 XOR + (-21 - popcount) 变换。
// 返回解包后的工作缓冲与长度，供各家的取 key 规则复用。
function refUnscramble(spadeB64, seedEven, seedOdd) {
  const raw = Buffer.from(spadeB64, 'base64');
  const marker = raw[0] ^ raw[1] ^ raw[2];
  const len = raw.length - marker + 0x2f;
  const work = Buffer.from(raw.subarray(1, 1 + len));
  let prevEven = seedEven;
  let prevOdd = seedOdd;
  for (let i = 0; i < work.length; i++) {
    const old = work[i];
    let prev = prevEven;
    if (i % 2 === 0) prevEven = old;
    else { prev = prevOdd; prevOdd = old; }
    work[i] = ((prev ^ old) - 21 - popcount(i)) & 0xff;
  }
  return { work, len };
}

function extractKey(ref, rule) {
  const { work, len } = ref;
  if (rule === 'slice') {
    const hex = work.subarray(1, 33).toString('ascii');
    if (!/^[0-9a-f]{32}$/i.test(hex)) return null;
    return Buffer.from(hex, 'hex');
  }
  const hval = hexDigitValue(work[0]);
  if (hval < 0) return null;
  const hex = work.subarray(1, 1 + (len - hval - 1)).toString('ascii');
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/i.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

// 自己的 spade URL 解密构造（与生产函数同算法、独立写出，仅用于向量验证）。
function refDecryptSpadeUrl(envelopeB64, seed) {
  const raw = Buffer.from(envelopeB64, 'base64');
  if (raw.length < 5 || raw[0] !== 0xa8 || raw[2] !== 0x01 || raw[3] !== 0x00) return null;
  const cipherLength = Math.floor((raw.length - 4) / 16) * 16;
  if (!cipherLength) return null;
  const h1 = crypto.createHash('sha512').update(seed).digest();
  const h2 = crypto.createHash('sha512').update(Buffer.concat([h1, Buffer.from(KDF_CONSTANT_HEX, 'hex')])).digest();
  const decipher = crypto.createDecipheriv('aes-128-cbc', h2.subarray(0, 16), h2.subarray(16, 32));
  decipher.setAutoPadding(false);
  let plain = Buffer.concat([decipher.update(raw.subarray(4, 4 + cipherLength)), decipher.final()]);
  if (plain.length) {
    const padding = plain[plain.length - 1];
    if (padding >= 1 && padding <= 16 && padding <= plain.length) plain = plain.subarray(0, plain.length - padding);
  }
  while (plain.length && plain[plain.length - 1] === 0) plain = plain.subarray(0, plain.length - 1);
  return plain.toString('utf8');
}

// 现场构造的 app_v2 标记合成 blob（40 字节，非真实 spade_a）：
// marker = 0x36 -> tagLength 6，contentLength 33，尾部 tag 解码后为 "app_v2"。
function buildSyntheticV2() {
  const raw = Buffer.alloc(40, 0x41);
  raw[0] = 0x00; raw[1] = 0x00; raw[2] = 0x36;
  raw[32] = 0x11; raw[33] = 0x22; // seed = 0x11 ^ 0x22 = 0x33
  'app_v2'.split('').forEach((c, i) => { raw[34 + i] = c.charCodeAt(0) ^ 0x33; });
  return raw.toString('base64');
}

// ---------------------------------------------------------------- 检查执行
let failures = 0;
function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

function bufHex(b) { return b ? b.toString('hex') : String(b); }

// A. 生产函数 hongguo.js deriveKey 对 5 组运行时真值
for (const [i, v] of TRUTH_VECTORS.entries()) {
  const got = deriveKey(v.spadeB64);
  check(`A${i + 1} hongguo.js deriveKey == 真值 #${i + 1}`, !!got && bufHex(got) === v.keyHex, `got ${bufHex(got)}`);
}

// B. 生产函数 djapi hongguoContentKey 对 5 组运行时真值
for (const [i, v] of TRUTH_VECTORS.entries()) {
  let got = null;
  try { got = hongguoContentKey(v.spadeB64); } catch (e) { got = null; }
  check(`B${i + 1} djapi hongguoContentKey == 真值 #${i + 1}`, !!got && bufHex(got) === v.keyHex, `got ${bufHex(got)}`);
}

// C. 各家常量表 + 各自取 key 规则，对 5 组真值逐一重算
for (const house of HOUSES) {
  let okAll = true;
  let firstBad = '';
  for (const v of TRUTH_VECTORS) {
    const ref = refUnscramble(v.spadeB64, house.even, house.odd);
    const key = extractKey(ref, house.extract);
    if (!key || bufHex(key) !== v.keyHex) { okAll = false; firstBad = bufHex(key); break; }
  }
  check(`C ${house.name} 常量重算 5/5`, okAll, okAll ? `even=${house.even} odd=${house.odd} ${house.extract}` : `got ${firstBad}`);
}

// D. 246 与 250 的出入只影响第 0 字节（key 不变），实测确认
{
  const v = TRUTH_VECTORS[0];
  const r250 = refUnscramble(v.spadeB64, 250, 85);
  const r246 = refUnscramble(v.spadeB64, 246, 85);
  const keySame = extractKey(r250, 'hval') && extractKey(r246, 'slice') &&
    bufHex(extractKey(r250, 'hval')) === bufHex(extractKey(r246, 'slice'));
  check('D 246/250 只差 byte0、key 相同', keySame && r250.work[0] !== r246.work[0],
    `byte0: 0xfa->0x${r250.work[0].toString(16)} ('${String.fromCharCode(r250.work[0])}'), 246->0x${r246.work[0].toString(16)} ('${String.fromCharCode(r246.work[0])}')`);
}

// E. spade URL KDF：SHA-512(SHA-512(seed) + 64 字节常量) 与 Python 独立值比对
{
  const seed = Buffer.from(URL_SEED_HEX, 'hex');
  const h1 = crypto.createHash('sha512').update(seed).digest();
  const h2 = crypto.createHash('sha512').update(Buffer.concat([h1, Buffer.from(KDF_CONSTANT_HEX, 'hex')])).digest();
  check('E spade URL KDF H2 == Python hashlib', h2.toString('hex') === URL_H2_HEX,
    `key=${h2.subarray(0, 16).toString('hex')} iv=${h2.subarray(16, 32).toString('hex')}`);
}

// F. spade URL AES-128-CBC 解密向量（openssl 独立生成密文）
{
  const got = refDecryptSpadeUrl(URL_ENVELOPE_B64, Buffer.from(URL_SEED_HEX, 'hex'));
  check('F spade URL 解密向量 == 明文 URL', got === URL_EXPECTED, `got ${got}`);
}

// G. 生产文件里的常量字面量（只读检查，不改代码）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const hj = read('src/native/hongguo.js');
  const as = read('src/native/app-source.js');
  const dj = read('src/native/djapi-source.js');
  const pd = read('src/native/playback-device.js');
  check('G1 hongguo.js 含 w12 = 0xfa', hj.includes('w12 = 0xfa') && hj.includes('w11 = 0x55') && hj.includes('w10 = 0xeb'));
  check('G2 app-source.js 含 a=85/b=246 与 64 字节常量', as.includes('let a = 85; let b = 246') && as.includes(KDF_CONSTANT_HEX));
  check('G3 djapi-source.js 含 previousEven = 250', dj.includes('previousEven = 250') && dj.includes('previousOdd = 85'));
  check('G4 playback-device.js 含同一 64 字节常量（ttEncrypt）', pd.includes(KDF_CONSTANT_HEX));
  check('G5 djapi 含 ver2 拒绝分支', dj.includes("tag === 'app_v2' || tag === 'web_v2'"));
}

// H. ver2 fail-closed：合成 app_v2 标记 blob 不得解出 key
{
  const v2 = buildSyntheticV2();
  check('H1 hongguo.js deriveKey(v2 合成) 返回 null', deriveKey(v2) === null);
  let threw = '';
  try { hongguoContentKey(v2); } catch (e) { threw = e.message; }
  check('H2 djapi(v2 合成) 抛“版本暂不支持”', threw === '红果媒体密钥版本暂不支持', `got ${threw || '未抛错'}`);
}

// I. 边界输入
check('I1 deriveKey(null) 返回 null', deriveKey(null) === null);
check('I2 deriveKey(过短) 返回 null', deriveKey('aGk=') === null);

// J. 0xeb 与 -21 等价（popcount 0..8 全覆盖）
{
  let ok = true;
  for (let p = 0; p <= 8; p++) if (((0xeb - p) & 0xff) !== (((-21 - p)) & 0xff)) ok = false;
  check('J 0xeb-popcount == (-21-popcount) mod 256', ok);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\nFAILURES: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
