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
// bytevc2 availability is a main-process fact (librempeg.exe present or
// not), tracked separately: when the tool is missing, bytevc2 candidates
// must be filtered out so the router falls through to H.264/H.265 tiers
// instead of dying with LOCAL_MEDIA_TOOL_ERROR.
const HEVC_CODECS = Object.freeze(['hevc', 'h265', 'h265_hvc1', 'hvc1', 'hev1', 'bytevc1']);

// null = not probed yet (assume playable); boolean once reported.
// bytevc2: null = librempeg presence unknown yet (assume playable, as
// before); false = librempeg.exe is absent, bytevc2 is unplayable.
let capability = { h264: null, hevc: null, softwareDecode: false, bytevc2: null };

function normalizeReport(report) {
  const next = { ...capability };
  if (report && typeof report === 'object') {
    if (typeof report.h264 === 'boolean') next.h264 = report.h264;
    if (typeof report.hevc === 'boolean') next.hevc = report.hevc;
    if (typeof report.softwareDecode === 'boolean') next.softwareDecode = report.softwareDecode;
    if (typeof report.bytevc2 === 'boolean') next.bytevc2 = report.bytevc2;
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
// bytevc2 needs its own librempeg tool: when the main process has probed
// it absent (bytevc2 === false), bytevc2 candidates are unplayable so the
// router falls through to H.264/H.265 tiers instead of dying on
// LOCAL_MEDIA_TOOL_ERROR. Unknown (null) keeps the old assume-playable
// behaviour until the first probe lands.
function isCodecPlayable(codec, { forTranscode = false, capability: report = capability } = {}) {
  if (forTranscode) return true;
  const lower = String(codec || '').toLowerCase();
  if (lower === 'bytevc2') return report?.bytevc2 !== false;
  if (!isHevcCodec(codec)) return true;
  return isHevcPlayable(report);
}

function reset() {
  capability = { h264: null, hevc: null, softwareDecode: false, bytevc2: null };
}

module.exports = {
  HEVC_CODECS,
  setCodecCapability,
  getCodecCapability,
  isHevcPlayable,
  isHevcCodec,
  isCodecPlayable,
  reset,
};
