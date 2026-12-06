// SPDX-License-Identifier: GPL-3.0-only
/**
 * 下载断点续传（duanju-zero v3.0 Phase 4，2-4 收尾）。
 *
 * 设计：
 * - 续传文件是加密输入流（input.enc.tmp）的前缀，存在 user-data 下的
 *   download-resume/ 目录，按（剧集、集数、清晰度）哈希定名，与最终文件
 *   无关、与下载目录无关，用户下载目录里不留 .part 杂物。
 * - 偏移量以续传文件的实际大小为准（磁盘上的字节才是真的），store 里
 *   的 downloadedBytes 只作交叉校验；total 以 store 记录的 totalBytes
 *   为准，下次请求用 content-range 的 total 校验，不一致就丢弃重下。
 * - 失败时保留现场：优先硬链接（同一卷内瞬间完成，进程被杀也不丢），
 *   跨卷失败时退回复制；成功后删除续传文件。
 * - 安全边界：total 已知时必须能校验（偏移量 < total、文件大小与 store
 *   记录对得上），否则丢弃重下；total 未知（重试新建的 store 任务还没
 *   total）时仍允许续传——因为重试靠的就是这份前缀接着下——但 total 由下
 *   次请求的 content-range 再确认（起点须等于偏移量、total 须大于偏移量
 *   且与已知 total 一致），最终还有 ffprobe 解码校验兜底，绝不把来路不
 *   明的字节拼进文件。
 * - 本模块是纯函数 + fs，不碰 Electron、不碰 store，方便单测。
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const RESUME_DIR_NAME = 'download-resume';

function resumeDir(userDataDir) {
  return path.join(String(userDataDir || ''), RESUME_DIR_NAME);
}

// 稳定键：同一集同一清晰度的续传文件只有一个；换清晰度就换文件，不混用。
function resumeKey(seriesId, vidIndex, quality) {
  return crypto.createHash('sha256')
    .update(`${String(seriesId)}:${Number(vidIndex)}:${String(quality || 'auto')}`)
    .digest('hex')
    .slice(0, 16);
}

function resumePathFor(userDataDir, seriesId, vidIndex, quality) {
  return path.join(resumeDir(userDataDir), `${resumeKey(seriesId, vidIndex, quality)}.part`);
}

// 读续传现场：返回 { offset, total }（可续传）或 null（不可续传，调用方重下）。
// total 为 0 表示未知（重试时新建的 store 任务还没 total）：这时也允许续传，
// total 由下次请求的 content-range 再确认（见 parseResumeContentRange）。
// 校验：文件须存在且 > 0 字节；total 已知时 offset < total。
// 偏移量以文件实际大小为准（磁盘上的字节才是真的）：失败时 writer 里未落盘
// 的字节会丢，received（进 writer 的计数）通常比文件大，所以不能要求
// recorded === size；只拒绝 size > recorded 这种不可能的情况（文件里的字
// 节比收到过的还多，说明文件来路不对）。total 对不上时，下次请求的
// content-range 校验 + 最终 ffprobe 还会再挡一道。
function readResumeState({ resumePath, downloadedBytes, totalBytes } = {}) {
  if (!resumePath || typeof resumePath !== 'string') return null;
  let size;
  try {
    size = fs.statSync(resumePath).size;
  } catch (_) {
    return null;
  }
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  const total = Number(totalBytes) || 0;
  if (total > 0 && size >= total) return null;
  const recorded = Number(downloadedBytes) || 0;
  if (recorded > 0 && size > recorded) return null;
  return { offset: size, total };
}

// 校验 Range 响应的 content-range：起点须等于 offset；end 须在 [start, total)
// 内（终点不能越过文件末尾）；total 须大于 offset（否则没有可续传的余量）；
// total 已知（expectedTotal > 0）时还须与期望 total 一致。返回解析出的 total，
// 校验失败返回 null（调用方丢弃续传、重下）。
function parseResumeContentRange(contentRange, offset, expectedTotal) {
  if (typeof contentRange !== 'string') return null;
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (start !== offset || end < start || end >= total || total <= offset) return null;
  if (expectedTotal > 0 && total !== expectedTotal) return null;
  return total;
}

// 失败时保留现场：优先硬链接（快、进程被杀也不丢），跨卷时退回复制。
// 任何失败都只返回 false，绝不抛到下载流程里。
function preserveResumeFile(tmpPath, resumePath) {
  if (!tmpPath || !resumePath) return false;
  try {
    const size = fs.statSync(tmpPath).size;
    if (!Number.isSafeInteger(size) || size <= 0) return false;
  } catch (_) {
    return false;
  }
  try {
    fs.mkdirSync(path.dirname(resumePath), { recursive: true });
  } catch (_) {
    return false;
  }
  try {
    try { fs.unlinkSync(resumePath); } catch (_) { /* 旧的先清掉 */ }
    fs.linkSync(tmpPath, resumePath);
    return true;
  } catch (_) {
    // 跨卷硬链接失败：退回复制（慢，但仍比重新下载便宜）。
    try {
      fs.copyFileSync(tmpPath, resumePath);
      return true;
    } catch (_) {
      return false;
    }
  }
}

// 崩溃后断点恢复（duanju-zero v3.0 Phase 5）：进程被杀时下载流程的 catch
// 不跑，.part 续传文件没留下；但孤儿临时目录还在任务记录里。
// candidates 是调用方已用 inspectDownloadTemporary 验明身份的文件
// （目录身份 + owner marker + 文件 inode/birthtime 收据 + 归属本任务），
// 按从新到旧排列；取第一个 size > 0 的，硬链接/复制成 .part，再走正常
// 续传链路。身份已验证时，文件大小本身就是可信的已收字节数：store 的
// downloadedBytes 是节流上报的最后值，可能滞后于落盘字节，不能用它否定
// 已验证的文件——故此处以 size 作为 downloadedBytes 传给 readResumeState。
// 其余校验与 readResumeState 完全一致（size < total 等），不满足照样
// 返回 null；content-range 校验与最终 ffprobe 兜底在调用方不变。
// 注意：调用方必须跳过本次新建的临时目录（只有 1 字节占位，不是真实前缀）。
function recoverOrphanResume({ candidates, resumePath, totalBytes } = {}) {
  for (const candidate of candidates || []) {
    const size = Number(candidate?.size) || 0;
    if (!candidate?.path || typeof candidate.path !== 'string' || size <= 0) continue;
    if (!preserveResumeFile(candidate.path, resumePath)) continue;
    return readResumeState({ resumePath, downloadedBytes: size, totalBytes });
  }
  return null;
}

function discardResumeFile(resumePath) {
  if (!resumePath) return false;
  try {
    fs.unlinkSync(resumePath);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  RESUME_DIR_NAME,
  resumeDir,
  resumeKey,
  resumePathFor,
  readResumeState,
  parseResumeContentRange,
  preserveResumeFile,
  recoverOrphanResume,
  discardResumeFile,
};
