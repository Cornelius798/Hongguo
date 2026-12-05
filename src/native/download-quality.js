const DOWNLOAD_QUALITIES = ['auto', '1080p', '720p'];

function normalizeDownloadQuality(value = 'auto') {
  if (!DOWNLOAD_QUALITIES.includes(value)) throw new Error('下载清晰度无效，请选择自动、1080p 或 720p');
  return value;
}

function meetsDownloadQuality({ width, height } = {}, quality = 'auto') {
  quality = normalizeDownloadQuality(quality);
  if (quality === 'auto') return true;
  const dimensions = [Number(width), Number(height)];
  return dimensions.every(value => Number.isFinite(value) && value > 0)
    && Math.min(...dimensions) >= Number.parseInt(quality, 10);
}

// Phase 3（2-4）：逐集校验通过后把任务标为已校验。调用点是 Phase 4 在
// main.js runTask 里的 verifyReceived 通过之后（文件已落盘、实测清晰度符合
// 所选质量）。只做 completed → verified 的 CAS 转移：任务不是 completed
// 时抛 INVALID_TRANSITION，绝不把没下完的集标成已校验。checksum 是落盘文件
// 的 sha256（可选，不传只记 actualQuality）。
function markDownloadVerified(taskStore, taskId, { checksum = null, actualQuality = null } = {}) {
  if (!taskStore || typeof taskStore.verifyTask !== 'function') {
    throw new Error('markDownloadVerified 需要下载任务表（createDownloadTaskStore 的返回值）');
  }
  return taskStore.verifyTask(taskId, { checksum, actualQuality });
}

module.exports = { normalizeDownloadQuality, meetsDownloadQuality, markDownloadVerified };
