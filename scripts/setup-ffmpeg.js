// setup-ffmpeg.js —— 打包前置：下载并放置内置 ffmpeg（Phase 5，
// 按 hg-drama 同名脚本改编：同一 GyanD 7.1 essentials 地址与 SHA-256，
// 同一落点 build/ffmpeg/，打包时由 electron-builder extraResources 打进便携包。
//
// 为什么需要：本机无法解码 HEVC 时的兼容转码（src/adapter/transcode.js）
// 依赖 ffmpeg；它体积较大（约 80MB 解压后），不纳入版本管理。
// clone 仓库后执行一次本脚本，即可把 ffmpeg.exe / ffprobe.exe 放到
// build/ffmpeg/，之后 `npm run build:portable` 会打进安装包。
// 沙盒里下载不到 GitHub release 时脚本会如实报错；转码代码仍在，
// 运行时缺 ffmpeg 会返回明确的 LOCAL_MEDIA_TOOL_ERROR，不假装能转。
//
// 用法：node scripts/setup-ffmpeg.js
// 自定义地址：FFMPEG_ZIP_URL + FFMPEG_ZIP_SHA256（64 位十六进制）。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEST = path.join(ROOT, 'build', 'ffmpeg');
const ZIP = path.join(ROOT, 'build', 'ffmpeg-essentials.zip');
const TMP = path.join(ROOT, 'build', '_ffmpeg_tmp');

const OFFICIAL_URL = 'https://github.com/GyanD/codexffmpeg/releases/download/7.1/ffmpeg-7.1-essentials_build.zip';
// SHA-256 of the official 7.1 essentials zip. A mirror or FFMPEG_ZIP_URL override must match a pinned hash.
const OFFICIAL_SHA256 = 'fa7d4d7e795db0e2503f49f105f46ed5852386f0cfdd819899be3b65ebde24fc';
const URL = process.env.FFMPEG_ZIP_URL || OFFICIAL_URL;

function expectedSha256(url) {
  if (url === OFFICIAL_URL) return OFFICIAL_SHA256;
  const pinned = String(process.env.FFMPEG_ZIP_SHA256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(pinned)) {
    throw new Error('自定义 FFMPEG_ZIP_URL 必须同时设置 FFMPEG_ZIP_SHA256（64 位十六进制）');
  }
  return pinned;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function exists(p) {
  try { return fs.existsSync(p) && fs.statSync(p).size > 1024 * 1024; } catch (_) { return false; }
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('重定向过多'));
    https
      .get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return download(res.headers.location, dest, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode));
        }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let got = 0;
        let lastPct = -1;
        const ws = fs.createWriteStream(dest);
        res.on('data', (c) => {
          got += c.length;
          if (total) {
            const pct = Math.floor((got / total) * 100);
            if (pct >= lastPct + 10) { lastPct = pct; console.log(`  下载中 ${pct}%`); }
          }
        });
        res.pipe(ws);
        ws.on('finish', () => resolve());
        ws.on('error', reject);
      })
      .on('error', reject);
  });
}

function unzip(zip, dest) {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${TMP}' -Force`],
    { stdio: 'ignore' });
  } catch (_) {
    // 非 Windows：优先 unzip，缺失时用 python zipfile。
    try {
      execFileSync('unzip', ['-q', '-o', zip, '-d', TMP], { stdio: 'ignore' });
    } catch (_) {
      execFileSync('python3', ['-c',
        `import zipfile; zipfile.ZipFile(${JSON.stringify(zip)}).extractall(${JSON.stringify(TMP)})`],
      { stdio: 'ignore' });
    }
  }
  const inner = fs.readdirSync(TMP).find((name) => fs.statSync(path.join(TMP, name)).isDirectory());
  if (!inner) throw new Error('解压后未找到内层目录');
  const bin = path.join(TMP, inner, 'bin');
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    const src = path.join(bin, name);
    if (!fs.existsSync(src)) throw new Error(`解压后未找到 ${name}`);
    fs.copyFileSync(src, path.join(dest, name));
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}

(async () => {
  if (exists(path.join(DEST, 'ffmpeg.exe')) && exists(path.join(DEST, 'ffprobe.exe'))) {
    console.log('build/ffmpeg/ 已有 ffmpeg.exe 与 ffprobe.exe，跳过下载。');
    return;
  }
  fs.mkdirSync(DEST, { recursive: true });
  console.log(`下载 ${URL}`);
  await download(URL, ZIP);
  const actual = sha256File(ZIP);
  const expected = expectedSha256(URL);
  if (actual !== expected) {
    fs.rmSync(ZIP, { force: true });
    throw new Error(`SHA-256 不匹配：期望 ${expected}，实际 ${actual}`);
  }
  console.log('SHA-256 校验通过，解压中…');
  unzip(ZIP, DEST);
  fs.rmSync(ZIP, { force: true });
  console.log('完成：build/ffmpeg/ffmpeg.exe 与 ffprobe.exe 已就绪。');
})().catch((error) => {
  console.error(`setup-ffmpeg 失败：${error.message}`);
  process.exit(1);
});
