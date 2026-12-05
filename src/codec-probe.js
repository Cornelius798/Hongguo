// Renderer-side codec probe (v3.0 Phase 1, item 1-4). Plain browser JS, no
// Node dependencies: creates a detached <video> element and asks
// canPlayType() whether this machine can decode H.264 and HEVC natively.
// The result (plus whether software decode is enabled) is reported to the
// main process, which uses it to pick playable streams. Unknown (probe
// unavailable) reports null so the main process keeps current behavior.
export function probeCodecCapability(softwareDecode = false) {
  let h264 = null;
  let hevc = null;
  try {
    const video = document.createElement('video');
    if (typeof video.canPlayType === 'function') {
      const h264Result = video.canPlayType('video/mp4; codecs="avc1.42E01E"');
      h264 = h264Result === 'probably' || h264Result === 'maybe';
      const hevcResult = video.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"')
        || video.canPlayType('video/mp4; codecs="hev1.1.6.L120.90"');
      hevc = hevcResult === 'probably' || hevcResult === 'maybe';
    }
  } catch (_) {
    // Probe unavailable (non-browser context): leave as unknown.
  }
  return { h264, hevc, softwareDecode: softwareDecode === true };
}

export function readSoftwareDecodeEnabled() {
  try {
    return window.localStorage.getItem('hongguo:software-decode') === 'true';
  } catch (_) {
    return false;
  }
}

export function reportCodecCapability(softwareDecode) {
  try {
    const report = probeCodecCapability(
      typeof softwareDecode === 'boolean' ? softwareDecode : readSoftwareDecodeEnabled(),
    );
    // 返回上报的 promise：调用方在“先上报、再重取”的场景里可以 await 它，
    // 确保主进程已收到新能力、再去取流（否则同一集会被旧能力再过滤一次）。
    // 桩环境里 electronAPI 可能缺失，此时直接返回已决 promise。
    const pending = window.electronAPI?.setCodecCapability?.(report);
    if (pending?.catch) pending.catch(() => {});
    return pending ?? Promise.resolve(report);
  } catch (_) {
    return Promise.resolve(null);
  }
}
