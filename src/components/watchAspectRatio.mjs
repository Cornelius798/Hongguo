// 独立播放页窗口比例锁：从 <video> 元素读真实画面比例，回推主进程。
// 比例未知（未加载 metadata、videoWidth/videoHeight 为 0）时返回 null，
// 调用方不发 IPC，主进程不加锁。
export const MIN_WATCH_RATIO = 0.1;
export const MAX_WATCH_RATIO = 10;

export function readVideoAspectRatio(video) {
  const width = Number(video?.videoWidth);
  const height = Number(video?.videoHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const ratio = width / height;
  if (!Number.isFinite(ratio) || ratio < MIN_WATCH_RATIO || ratio > MAX_WATCH_RATIO) return null;
  return ratio;
}

export function sendWatchAspectRatio(video, api) {
  const target = api || (typeof window !== 'undefined' ? window.electronAPI : undefined);
  if (readVideoAspectRatio(video) === null) return false;
  if (typeof target?.setWatchAspectRatio !== 'function') return false;
  target.setWatchAspectRatio(video.videoWidth, video.videoHeight);
  return true;
}
