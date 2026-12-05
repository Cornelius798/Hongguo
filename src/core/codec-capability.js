// SPDX-License-Identifier: GPL-3.0-only
// Codec capability reported by the renderer (v3.0 Phase 1, item 1-4).
// The renderer probes <video>.canPlayType() for H.264 / HEVC at startup and
// reports the result (plus whether software decode is enabled) to the main
// process via IPC. The main process uses it to pick playable streams:
// when HEVC cannot be played natively or via software decode, HEVC
// candidates are skipped so the player never gets a stream it can only
// show as a black screen. Unknown capability (no probe yet) means
// "assume playable" so existing behavior is preserved until the first
// probe arrives.
'use strict';

// HEVC-family codec identifiers as they appear in video_meta.codec_type
// and openhongguo stream.codec (lowercased). bytevc2 is deliberately NOT
// in this list: it goes through its own librempeg transcode path
// (src/native/bytevc2.js) regardless of the HEVC extension.
const HEVC_CODECS = Object.freeze(['hevc', 'h265', 'h265_hvc1', 'hvc1', 'hev1', 'bytevc1']);

// null = not probed yet (assume playable); boolean once reported.
let capability = { h264: null, hevc: null, softwareDecode: false };

// ByteVC2 转码能力（审计 3.0.2 第 1 项，修法②，Phase 2 落地）：
// bytevc2 只能由 librempeg 解码；发版里没有 librempeg.exe 时，bytevc2
// 候选必须被过滤/降级，否则“默认最高画质”会优先挑中播不了的最高档。
// null = 未探测（保持旧行为：视为可播，避免在探测前就拦截播放）；
// true = 已确认 librempeg 存在；false = 已确认不存在 → bytevc2 不可播。
// 探测在 service.init 里做（见 codec-capability.detectLibrempegAvailable），
// 不在模块加载时做：路径依赖打包形态（resources/bin），测试里可注入。
let librempegAvailable = null;

function setLibrempegAvailable(value) {
  librempegAvailable = value === true ? true : value === false ? false : null;
  return librempegAvailable;
}

function isLibrempegAvailable() {
  return librempegAvailable;
}

// 在候选位置找 librempeg 可执行文件。win32 用 librempeg.exe，其余平台用
// librempeg；打包后在 resources/bin 下，开发时在工程根 resources/bin 下。
// 只做存在性检查，不执行、不校验版本（版本校验是打包脚本的事）。
function detectLibrempegAvailable({ resourcesPath = '', rootDir = '' } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const name = process.platform === 'win32' ? 'librempeg.exe' : 'librempeg';
  const bases = [resourcesPath, rootDir].filter(Boolean);
  for (const base of bases) {
    try {
      if (fs.existsSync(path.join(base, 'bin', name))) return true;
      if (fs.existsSync(path.join(base, 'resources', 'bin', name))) return true;
    } catch (_) { /* 权限等问题按不存在处理 */ }
  }
  return false;
}

function normalizeReport(report) {
  const next = { ...capability };
  if (report && typeof report === 'object') {
    if (typeof report.h264 === 'boolean') next.h264 = report.h264;
    if (typeof report.hevc === 'boolean') next.hevc = report.hevc;
    if (typeof report.softwareDecode === 'boolean') next.softwareDecode = report.softwareDecode;
  }
  return next;
}

function setCodecCapability(report) {
  capability = normalizeReport(report);
  return getCodecCapability();
}

function getCodecCapability() {
  return { ...capability };
}

// HEVC is playable when the OS/browser can decode it natively, or when
// software decode (libmedia) is enabled. Unknown (null) counts as playable
// so playback is never blocked before the first probe.
function isHevcPlayable(report = capability) {
  if (report?.softwareDecode === true) return true;
  if (report?.hevc === false) return false;
  return true;
}

function isHevcCodec(codec) {
  return HEVC_CODECS.includes(String(codec || '').toLowerCase());
}

// A candidate stream is playable when its codec is not HEVC-family, or
// HEVC is playable on this machine, or the request is for compat
// transcoding (the player explicitly wants the HEVC stream to transcode it).
// bytevc2 is playable only when librempeg exists (修法②)：未探测时视为可播
// （保持旧行为），探测到不存在时过滤掉——转码请求（forTranscode）除外，
// 转码路径自己会报 LOCAL_MEDIA_TOOL_ERROR，不由这里拦截。
function isCodecPlayable(codec, { forTranscode = false, capability: report = capability } = {}) {
  if (forTranscode) return true;
  const normalized = String(codec || '').toLowerCase();
  if (normalized === 'bytevc2') return librempegAvailable !== false;
  if (!isHevcCodec(codec)) return true;
  return isHevcPlayable(report);
}

function reset() {
  capability = { h264: null, hevc: null, softwareDecode: false };
  librempegAvailable = null;
}

module.exports = {
  HEVC_CODECS,
  setCodecCapability,
  getCodecCapability,
  isHevcPlayable,
  isHevcCodec,
  isCodecPlayable,
  setLibrempegAvailable,
  isLibrempegAvailable,
  detectLibrempegAvailable,
  reset,
};
