'use strict';
/**
 * 流式解密代理（duanju-zero v3.0 Phase 3，2-1）——模块本身，不含接入。
 *
 * 目标：把播放从“整集先下后解”变成“边下边解边播”。本模块只做计划与解密
 * 引擎，不启动 HTTP 服务、不改任何播放逻辑——接入（把播放地址切到代理、
 * main.js 里的服务生命周期）是 Phase 3 接入步骤的事，不在本文件里。
 *
 * 设计来源（只借鉴思路，不抄代码）：
 *   - hongguo-open-player `streamService.js` / `rangeMedia.js`（AGPL-3.0，
 *     本文件一行代码未抄；设计要点见
 *     `~/workspace/scratch/dz-phase0-openplayer-docs-notes.md` §2.2）。
 *   - 流程形状（CENC + Spade 流水线）与 hongguo-player 架构解析 §5 一致。
 *
 * 复用与自研的边界（写清楚，免得后人误会）：
 *   - `deriveKey(spadeA)` 直接复用 `./hongguo` 的导出（咱们自己的 GPL 实现）。
 *   - 逐样本解密用 Node 内置 `crypto.createDecipheriv('aes-128-ctr')`。
 *     `./hongguo` 的 `decryptSample` 未导出，且它只能从样本头起解（计数器
 *     恒从 0 开始）；流式 Seek 需要“从样本内任意偏移起解”（计数器初值 =
 *     floor(偏移/16)，再丢弃 偏移%16 个 keystream 字节），这是现有原语
 *     表达不了的新功能。两者语义等价——测试里用 `decryptMp4Buffer`
 *     （整文件路径）作真值，流式全量输出与它逐字节对照。
 *   - moov 重建是按 MP4 盒规范 + 设计文档 2-1 要求新写的“流式变体”
 *     （非就地改写，输出新布局 + chunk 偏移重定位）；`./hongguo` 的
 *     `rebuildMoov` 未导出且是整文件就地版，不适用。算法形状（剪枝
 *     senc/saio/saiz/sgpd/sbgp、sinf/frma 还原 avc1/hvc1、重算盒大小）
 *     与现有实现一致，测试里与 `decryptMp4Buffer` 的输出逐字节对照。
 *   - MP4 盒解析是本模块自带的小解析器（`parseBoxes` 同样未导出）。
 *
 * 输入约定：
 *   - `url` 必须是已解析出的最终 CDN 地址（现有 `fetchPlayUrlSingle`
 *     流程已负责把 video_model 里的 spade 加密 URL 解出来）。本模块不做
 *     URL 解密、不经过 `normalizeVideoUrl`（它会剥 Range 参数，与流式
 *     方向相反；代理内部请求必须用原始 URL）。
 *   - `spadeA`（或已派生的 16 字节 `key`）只在文件含加密轨道时需要；
 *     明文文件不需要 key。
 *
 * 输出布局（播放器看到的“已解密文件”）：
 *   [ftyp（原文，原样保留）][重建后的 moov][mdat…（原文顺序）]
 *   moov 被移到第一个 mdat 之前（标准 faststart 布局）；chunk 偏移
 *   （stco/co64）按新布局重算。mdat 的字节本身仍是加密态——解密发生在
 *   `readRange` 按需拉取时，逐样本解密后返回，不落盘。
 *
 * 不做的事（留给接入层 / 调用方）：
 *   - 不启动本地 HTTP 服务（loopback 服务生命周期在 main.js 里）。
 *   - 不做计划缓存 / LRU、不限流 slot、不做 CDN 候选竞速——这些是
 *     StreamService 层的并发控制，不属于本模块。
 *   - 不做 ByteVC2 转码（走 3-1 的独立分支）。
 *
 * 已知局限（写明，不硬编）：
 *   - `meta` 盒：本模块与整文件路径（hongguo.js parseBoxes）都把 meta
 *     当普通容器解析，会丢掉它头后的 4 字节 version/flags。红果 moov
 *     里目前没见过 meta 盒；若将来出现，需在解析与序列化时特殊处理。
 *   - co64：本模块正确处理 co64（64 位 chunk 偏移）并重定位；但整文件
 *     路径只处理 stco——co64 文件在整文件路径下会被跳过该轨道（样本
 *     保持加密）。本模块比整文件路径多这一步能力，接入后以本模块为准。
 *   - 只支持 version 0 / 全样本 / 8 字节 IV 的 senc；不接受 fragmented
 *     MP4（moof）。这两类出现时明确报错，由调用方回退内存缓冲模式，
 *     不静默输出错误结果。
 *
 * 许可证：本文件为 duanju-zero 自有代码（GPL-3.0，随项目）。
 */
const crypto = require('node:crypto');
const { deriveKey } = require('./hongguo');

// ---------------------------------------------------------------- 错误
class StreamingProxyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StreamingProxyError';
    this.code = code;
  }
}
const STREAMING_ERRORS = {
  RANGE_UNSUPPORTED: 'RANGE_UNSUPPORTED', // CDN 不支持 Range（回 200），应回退内存缓冲模式
  RANGE_MISMATCH: 'RANGE_MISMATCH', // Range 响应校验失败（状态 / content-range / 长度不一致）
  URL_EXPIRED: 'URL_EXPIRED', // 签名 URL 已过期（分片回 401/403）：作废计划、重新取新签名再播，不直接 502
  RANGE_UNSATISFIABLE: 'RANGE_UNSATISFIABLE', // 请求的输出区间超出 plan.size
  NO_MOOV: 'NO_MOOV', // 找不到 moov（应回退内存缓冲模式）
  MOOV_TOO_LARGE: 'MOOV_TOO_LARGE', // moov 超过上限
  FRAGMENTED_MP4: 'FRAGMENTED_MP4', // 含 moof 的 fragmented MP4，本模块不支持
  SENC_LAYOUT_UNSUPPORTED: 'SENC_LAYOUT_UNSUPPORTED', // senc 不是 version 0 / 全样本 / 8 字节 IV
  INVALID_KEY: 'INVALID_KEY', // 加密轨道需要 16 字节 key，未提供或长度不对
  SAMPLE_BUDGET_EXCEEDED: 'SAMPLE_BUDGET_EXCEEDED', // 样本总数超预算
  INVALID_MP4: 'INVALID_MP4', // 容器结构非法（缺关键表等）
  FETCH_FAILED: 'FETCH_FAILED', // 拉取分片时网络失败
};
function fail(code, message) {
  throw new StreamingProxyError(code, message);
}

// ---------------------------------------------------------------- 常量
const PROBE_BYTES = 65536; // 首次探测拉取长度（与 open-player 的 64 KiB 探针一致）
const MAX_MOOV_BYTES = 4 * 1024 * 1024; // moov 上限
const MAX_TOP_BOXES = 128; // 顶层盒数量上限
const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 文件上限 1 GB
const MAX_SAMPLES = 100000; // 样本总数预算
const TRANSPORT_SLICE_BYTES = 512 * 1024; // 传输切片上限（一次 Range 拉取不超过 512 KiB）
const CENC_PRUNE_TYPES = new Set(['senc', 'saio', 'saiz', 'sgpd', 'sbgp']);
const CONTAINER_TYPES = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta', 'meta',
]);

// ---------------------------------------------------------------- MP4 盒解析（本模块自带，通用）
// headerOnly=true 时：只要盒头完整就收录该盒（即使 body 超出缓冲区），
// 用于顶层盒链扫描（mdat 的 body 必然超出探测头，但头必须拿到）。
function parseBoxes(buf, start, end, headerOnly) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = Number(buf.readBigUInt64BE(off + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (!Number.isSafeInteger(size) || size < headerSize) break;
    if (off + size > end && !headerOnly) break;
    let children = null;
    if (CONTAINER_TYPES.has(type) && off + size <= end) {
      children = parseBoxes(buf, off + headerSize, off + size, headerOnly);
    }
    boxes.push({ type, start: off, size, headerSize, children });
    off += size;
  }
  return boxes;
}
function findBox(boxes, type) {
  return (boxes || []).find((b) => b.type === type) || null;
}
function* walkBoxes(boxes) {
  for (const b of boxes || []) {
    yield b;
    if (b.children) yield* walkBoxes(b.children);
  }
}

// ---------------------------------------------------------------- Range 响应校验
function parseContentRange(value) {
  if (typeof value !== 'string') return null;
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value.trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}
function parseRangeHeader(value, total) {
  if (typeof value !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] !== '') {
    // 后缀形式 bytes=-N：最后 N 字节
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    start = Math.max(0, total - n);
    end = total - 1;
  } else if (m[1] !== '' && m[2] === '') {
    start = Number(m[1]);
    end = total - 1;
  } else if (m[1] !== '' && m[2] !== '') {
    start = Number(m[1]);
    end = Number(m[2]);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start < 0 || end < start || end >= total) return null;
  return { start, end };
}

async function fetchRangeBytes(fetchImpl, url, start, end, signal) {
  let res;
  try {
    res = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    fail(STREAMING_ERRORS.FETCH_FAILED, `拉取分片失败：${e && e.message ? e.message : String(e)}`);
  }
  if (res.status === 200) {
    fail(STREAMING_ERRORS.RANGE_UNSUPPORTED, 'CDN 对 Range 请求回 200（不支持 Range）');
  }
  // Phase 4（流式 URL 过期）：401/403 是签名过期，不是 Range 坏了——
  // 必须报 URL_EXPIRED（主进程据此作废计划、重新取新签名），不能混进
  // RANGE_MISMATCH，否则主进程会当成普通分片错误直接 502。
  if (res.status === 401 || res.status === 403) {
    fail(STREAMING_ERRORS.URL_EXPIRED, `签名 URL 已过期：分片回 ${res.status}，需重新取址`);
  }
  if (res.status !== 206) {
    fail(STREAMING_ERRORS.RANGE_MISMATCH, `Range 请求状态异常：${res.status}（期望 206）`);
  }
  const cr = parseContentRange(res.headers.get('content-range'));
  if (!cr || cr.start !== start || cr.end !== end) {
    fail(STREAMING_ERRORS.RANGE_MISMATCH, `content-range 回显不一致：${res.headers.get('content-range')}`);
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length !== end - start + 1) {
    fail(STREAMING_ERRORS.RANGE_MISMATCH, `分片长度不一致：期望 ${end - start + 1}，实际 ${body.length}`);
  }
  return { body, total: cr.total };
}

// ---------------------------------------------------------------- 样本表提取
function readStsz(buf, box) {
  const sampleSize = buf.readUInt32BE(box.start + box.headerSize + 4);
  const count = buf.readUInt32BE(box.start + box.headerSize + 8);
  if (sampleSize !== 0) return new Array(count).fill(sampleSize);
  const sizes = [];
  for (let i = 0; i < count; i++) {
    sizes.push(buf.readUInt32BE(box.start + box.headerSize + 12 + i * 4));
  }
  return sizes;
}
function readChunkOffsets(buf, box) {
  const count = buf.readUInt32BE(box.start + box.headerSize + 4);
  const offs = [];
  if (box.type === 'co64') {
    for (let i = 0; i < count; i++) {
      offs.push(Number(buf.readBigUInt64BE(box.start + box.headerSize + 8 + i * 8)));
    }
  } else {
    for (let i = 0; i < count; i++) {
      offs.push(buf.readUInt32BE(box.start + box.headerSize + 8 + i * 4));
    }
  }
  return offs;
}
function readStsc(buf, box) {
  const count = buf.readUInt32BE(box.start + box.headerSize + 4);
  const tab = [];
  for (let i = 0; i < count; i++) {
    tab.push([
      buf.readUInt32BE(box.start + box.headerSize + 8 + i * 12),
      buf.readUInt32BE(box.start + box.headerSize + 12 + i * 12),
      buf.readUInt32BE(box.start + box.headerSize + 16 + i * 12),
    ]);
  }
  return tab;
}
function readStts(buf, box) {
  const count = buf.readUInt32BE(box.start + box.headerSize + 4);
  const tab = [];
  for (let i = 0; i < count; i++) {
    tab.push([
      buf.readUInt32BE(box.start + box.headerSize + 8 + i * 8),
      buf.readUInt32BE(box.start + box.headerSize + 12 + i * 8),
    ]);
  }
  return tab;
}
function readStss(buf, box) {
  if (!box) return null;
  const count = buf.readUInt32BE(box.start + box.headerSize + 4);
  const set = new Set();
  for (let i = 0; i < count; i++) {
    set.add(buf.readUInt32BE(box.start + box.headerSize + 8 + i * 4));
  }
  return set;
}
function readSenc(buf, box, sampleCount) {
  const version = buf.readUInt8(box.start + box.headerSize);
  if (version !== 0) {
    fail(STREAMING_ERRORS.SENC_LAYOUT_UNSUPPORTED, `senc version=${version}（只支持 version 0）`);
  }
  const count = buf.readUInt32BE(box.start + box.headerSize + 4);
  if (count !== sampleCount) {
    fail(STREAMING_ERRORS.SENC_LAYOUT_UNSUPPORTED, `senc 样本数 ${count} 与 stsz 样本数 ${sampleCount} 不一致`);
  }
  if (box.size !== 16 + count * 8) {
    fail(STREAMING_ERRORS.SENC_LAYOUT_UNSUPPORTED, `senc 盒大小 ${box.size} 不是 16 + 样本数×8（只支持全样本、8 字节 IV）`);
  }
  const ivs = [];
  for (let i = 0; i < count; i++) {
    ivs.push(Buffer.from(buf.subarray(box.start + box.headerSize + 8 + i * 8, box.start + box.headerSize + 16 + i * 8)));
  }
  return ivs;
}

function boxHeaderSize(buf, off) {
  return buf.readUInt32BE(off) === 1 ? 16 : 8;
}
function extractTracks(moovBuf) {
  const moovChildren = parseBoxes(moovBuf, boxHeaderSize(moovBuf, 0), moovBuf.length);
  const traks = moovChildren.filter((b) => b.type === 'trak');
  if (traks.length === 0) fail(STREAMING_ERRORS.INVALID_MP4, 'moov 里没有 trak');
  const tracks = [];
  let totalSamples = 0;
  for (const trak of traks) {
    const mdia = findBox(trak.children, 'mdia');
    if (!mdia) fail(STREAMING_ERRORS.INVALID_MP4, 'trak 缺 mdia');
    const mdhd = findBox(mdia.children, 'mdhd');
    const hdlr = findBox(mdia.children, 'hdlr');
    const minf = findBox(mdia.children, 'minf');
    if (!mdhd || !hdlr || !minf) fail(STREAMING_ERRORS.INVALID_MP4, 'mdia 缺 mdhd/hdlr/minf');
    const mdhdVer = moovBuf.readUInt8(mdhd.start + mdhd.headerSize);
    const timescale = moovBuf.readUInt32BE(mdhd.start + mdhd.headerSize + (mdhdVer === 1 ? 20 : 12));
    const handler = moovBuf.toString('latin1', hdlr.start + hdlr.headerSize + 8, hdlr.start + hdlr.headerSize + 12);
    const stbl = findBox(minf.children, 'stbl');
    if (!stbl) fail(STREAMING_ERRORS.INVALID_MP4, 'minf 缺 stbl');
    const stsd = findBox(stbl.children, 'stsd');
    const sttsBox = findBox(stbl.children, 'stts');
    const stscBox = findBox(stbl.children, 'stsc');
    const stszBox = findBox(stbl.children, 'stsz');
    const stcoBox = findBox(stbl.children, 'co64') || findBox(stbl.children, 'stco');
    const sencBox = findBox(stbl.children, 'senc');
    if (!stsd || !sttsBox || !stscBox || !stszBox || !stcoBox) {
      fail(STREAMING_ERRORS.INVALID_MP4, 'stbl 缺 stsd/stts/stsc/stsz/stco（或 co64）');
    }
    // stsd 首条目：决定编码与是否加密
    const entryOff = stsd.start + stsd.headerSize + 8;
    const entrySize = moovBuf.readUInt32BE(entryOff);
    const entryType = moovBuf.toString('latin1', entryOff + 4, entryOff + 8);
    const encrypted = entryType === 'encv' || entryType === 'enca';
    let codec = entryType;
    if (encrypted) {
      const hdrSize = entryType === 'encv' ? 78 : 28;
      const kids = parseBoxes(moovBuf, entryOff + 8 + hdrSize, entryOff + entrySize);
      const sinf = findBox(kids, 'sinf');
      if (sinf) {
        const frma = findBox(parseBoxes(moovBuf, sinf.start + sinf.headerSize, sinf.start + sinf.size), 'frma');
        if (frma && frma.size === frma.headerSize + 4) {
          codec = moovBuf.toString('latin1', frma.start + frma.headerSize, frma.start + frma.headerSize + 4);
        }
      }
      if (codec === entryType) {
        // 无 frma 时按 avcC/hvcC 存在性推断（与整文件路径一致）
        const hasAvcC = !!findBox(kids, 'avcC');
        const hasHvcC = !!findBox(kids, 'hvcC');
        codec = hasAvcC && !hasHvcC ? 'avc1' : hasHvcC && !hasAvcC ? 'hvc1' : entryType;
      }
    }
    if (!!sencBox !== encrypted) {
      fail(STREAMING_ERRORS.INVALID_MP4, 'senc 与 stsd 加密标记不一致（有 senc 却无 encv/enca，或反之）');
    }
    const sizes = readStsz(moovBuf, stszBox);
    const chunkOffs = readChunkOffsets(moovBuf, stcoBox);
    const stscTab = readStsc(moovBuf, stscBox);
    const sttsTab = readStts(moovBuf, sttsBox);
    const syncSet = readStss(moovBuf, findBox(stbl.children, 'stss'));
    if (stscTab.length === 0 || stscTab[0][0] !== 1) {
      fail(STREAMING_ERRORS.INVALID_MP4, 'stsc 首项必须从第 1 chunk 开始');
    }
    for (let i = 1; i < stscTab.length; i++) {
      if (stscTab[i][0] <= stscTab[i - 1][0]) {
        fail(STREAMING_ERRORS.INVALID_MP4, 'stsc 首 chunk 必须单调递增');
      }
    }
    const ivs = sencBox ? readSenc(moovBuf, sencBox, sizes.length) : null;
    // 按 chunk/sample 算每个样本的文件偏移（与整文件路径同一算法）
    const chunkSpc = {};
    for (let i = 0; i < stscTab.length; i++) {
      const fc = stscTab[i][0];
      const spc = stscTab[i][1];
      const nxt = i + 1 < stscTab.length ? stscTab[i + 1][0] : chunkOffs.length + 1;
      for (let ci = fc - 1; ci < nxt - 1; ci++) chunkSpc[ci] = spc;
    }
    const samples = [];
    let si = 0;
    for (let ci = 0; ci < chunkOffs.length; ci++) {
      let off = chunkOffs[ci];
      const spc = chunkSpc[ci] || 1;
      for (let s = 0; s < spc; s++) {
        if (si >= sizes.length) break;
        samples.push({
          track: tracks.length,
          index: si,
          fileOffset: off,
          size: sizes[si],
          iv: ivs ? ivs[si] : null,
        });
        off += sizes[si];
        si++;
      }
    }
    if (samples.length !== sizes.length) {
      fail(STREAMING_ERRORS.INVALID_MP4, `样本偏移计算结果 ${samples.length} 与 stsz 样本数 ${sizes.length} 不一致`);
    }
    totalSamples += samples.length;
    if (totalSamples > MAX_SAMPLES) {
      fail(STREAMING_ERRORS.SAMPLE_BUDGET_EXCEEDED, `样本总数超 ${MAX_SAMPLES} 预算`);
    }
    // 逐样本时间（stts，单位 mdhd timescale）
    const times = [];
    {
      let cursor = 0;
      let acc = 0;
      for (const [count, delta] of sttsTab) {
        for (let i = 0; i < count && cursor < samples.length; i++, cursor++) {
          times.push(acc / timescale);
          acc += delta;
        }
      }
      while (times.length < samples.length) times.push(acc / timescale);
    }
    for (let i = 0; i < samples.length; i++) {
      samples[i].time = times[i];
      samples[i].isSync = syncSet ? syncSet.has(i + 1) : true;
    }
    // 视频宽高（tkhd）
    let width = 0;
    let height = 0;
    const tkhd = findBox(trak.children, 'tkhd');
    if (tkhd) {
      const ver = moovBuf.readUInt8(tkhd.start + tkhd.headerSize);
      // v0：头后 76 字节到宽高；v1：头后 88 字节（creation/modification/duration 各多 4 字节）
      const base = tkhd.start + tkhd.headerSize + (ver === 1 ? 88 : 76);
      if (base + 8 <= tkhd.start + tkhd.size) {
        width = moovBuf.readUInt32BE(base) / 65536;
        height = moovBuf.readUInt32BE(base + 4) / 65536;
      }
    }
    tracks.push({
      index: tracks.length,
      handler,
      codec,
      encrypted,
      timescale,
      width,
      height,
      samples,
    });
  }
  return tracks;
}

// ---------------------------------------------------------------- moov 重建（流式变体）
// 输入 moov 原始字节；输出 { moov, stcoPatches }，其中 stcoPatches 是
// stco/co64 条目数组在序列化输出中的位置（调用方按重定位结果打补丁；
// 打补丁只改值不改长度，所以一次成型即精确）。
// 做法：树形克隆 → 剪枝 CENC 盒 → stsd 恢复原始编码 → 按原始头形式
// （8 或 16 字节）重算各盒大小。输出与整文件路径的 rebuildMoov 在相同
// 布局下逐字节一致（测试对照）。
function rebuildMoovStreaming(moovBuf) {
  function cloneNode(box) {
    return {
      type: box.type,
      headerSize: box.headerSize,
      children: box.children ? box.children.map(cloneNode) : null,
      raw: box.children ? null : Buffer.from(moovBuf.subarray(box.start, box.start + box.size)),
    };
  }
  function prune(node) {
    if (!node.children) return node;
    node.children = node.children
      .filter((c) => !CENC_PRUNE_TYPES.has(c.type))
      .map(prune);
    return node;
  }
  // stsd 条目重建（与整文件路径同一规则：78/28 字节头 + 换 FourCC + 保留非 sinf 子盒）
  function rebuildStsd(stsdRaw) {
    const count = stsdRaw.readUInt32BE(12);
    let p = 16;
    const entries = [];
    for (let i = 0; i < count; i++) {
      const esize = stsdRaw.readUInt32BE(p);
      const etype = stsdRaw.toString('latin1', p + 4, p + 8);
      if (etype === 'encv' || etype === 'enca') {
        const hdrSize = etype === 'encv' ? 78 : 28;
        const kids = parseBoxes(stsdRaw, p + 8 + hdrSize, p + esize);
        let newType = 'mp4a';
        if (etype === 'encv') {
          const sinf = findBox(kids, 'sinf');
          const frma = sinf && findBox(parseBoxes(stsdRaw, sinf.start + sinf.headerSize, sinf.start + sinf.size), 'frma');
          const original = frma && frma.size === frma.headerSize + 4
            ? stsdRaw.toString('latin1', frma.start + frma.headerSize, frma.start + frma.headerSize + 4)
            : null;
          const avc = !!findBox(kids, 'avcC');
          const hevc = !!findBox(kids, 'hvcC');
          newType = original || (avc && !hevc ? 'avc1' : hevc && !avc ? 'hvc1' : null);
          if (!['avc1', 'avc3', 'hvc1', 'hev1'].includes(newType)
            || (newType.startsWith('avc') ? !avc || hevc : !hevc || avc)) {
            throw new StreamingProxyError('INVALID_MP4', '无法确定加密视频的原始编码（codec）');
          }
        }
        const entry = Buffer.alloc(8 + hdrSize);
        entry.writeUInt32BE(0, 0);
        entry.write(newType, 4, 4, 'latin1');
        stsdRaw.copy(entry, 8, p + 8, p + 8 + hdrSize);
        const entryExtra = Buffer.concat(
          kids.filter((c) => c.type !== 'sinf').map((c) => stsdRaw.subarray(c.start, c.start + c.size)),
        );
        const fullEntry = Buffer.concat([entry, entryExtra]);
        fullEntry.writeUInt32BE(fullEntry.length, 0);
        entries.push(fullEntry);
      } else {
        entries.push(Buffer.from(stsdRaw.subarray(p, p + esize)));
      }
      p += esize;
    }
    const stsdHdr = Buffer.alloc(16);
    stsdRaw.copy(stsdHdr, 0, 0, 16);
    stsdHdr.writeUInt32BE(entries.length, 12);
    const fullStsd = Buffer.concat([stsdHdr, ...entries]);
    fullStsd.writeUInt32BE(fullStsd.length, 0);
    return fullStsd;
  }
  const top = parseBoxes(moovBuf, 0, moovBuf.length);
  const moovBox = findBox(top, 'moov');
  if (!moovBox) fail(STREAMING_ERRORS.INVALID_MP4, 'moov 顶层盒缺失');
  const tree = prune(cloneNode(moovBox));
  const stcoPatches = []; // { outOff, count, is64 }：条目数组在序列化输出中的位置
  function serialize(node, outOff) {
    if (node.type === 'stsd') {
      const rebuilt = rebuildStsd(node.raw);
      return { bytes: rebuilt, nextOff: outOff + rebuilt.length };
    }
    if (node.type === 'stco' || node.type === 'co64') {
      const is64 = node.type === 'co64';
      const cnt = node.raw.readUInt32BE(8 + 4);
      stcoPatches.push({ outOff: outOff + node.headerSize + 8, count: cnt, is64 });
      return { bytes: node.raw, nextOff: outOff + node.raw.length };
    }
    if (!node.children) {
      return { bytes: node.raw, nextOff: outOff + node.raw.length };
    }
    const parts = [];
    let childOff = outOff + node.headerSize;
    let bodyLen = 0;
    for (const c of node.children) {
      const r = serialize(c, childOff);
      parts.push(r.bytes);
      bodyLen += r.bytes.length;
      childOff = r.nextOff;
    }
    const body = Buffer.concat(parts);
    const hdr = Buffer.alloc(node.headerSize);
    hdr.write(node.type, 4, 4, 'latin1');
    if (node.headerSize === 8) {
      hdr.writeUInt32BE(8 + body.length, 0);
    } else {
      hdr.writeUInt32BE(1, 0);
      hdr.writeBigUInt64BE(BigInt(16 + body.length), 8);
    }
    return { bytes: Buffer.concat([hdr, body]), nextOff: outOff + node.headerSize + body.length };
  }
  const { bytes: moovOut } = serialize(tree, 0);
  return { moov: moovOut, stcoPatches };
}

// ---------------------------------------------------------------- 顶层盒链扫描
// 按盒大小步进读取顶层盒头（只读头，不拉 body）：ftyp/moov/mdat 的头
// 一定落在前 64 KiB 探测头内；只有当盒链步进到探测头之外时才补拉窗口。
// 这样 moov 无论在文件头、文件尾都能找到，无需尾部启发式扫描。
async function scanTopLevelBoxes(fetchImpl, url, total, head, signal) {
  const boxes = [];
  let cursor = 0;
  let buf = head;
  let base = 0;
  while (cursor < total) {
    if (boxes.length >= MAX_TOP_BOXES) fail(STREAMING_ERRORS.INVALID_MP4, '顶层盒数量超上限');
    if (cursor + 8 > total) fail(STREAMING_ERRORS.INVALID_MP4, '文件尾不足 8 字节，顶层盒头不完整');
    if (cursor - base + 16 > buf.length) {
      // 盒头超出当前缓冲：补拉一个窗口（从 cursor 起）
      const end = Math.min(total - 1, cursor + PROBE_BYTES - 1);
      const r = await fetchRangeBytes(fetchImpl, url, cursor, end, signal);
      buf = r.body;
      base = cursor;
    }
    const local = cursor - base;
    let size = buf.readUInt32BE(local);
    const type = buf.toString('latin1', local + 4, local + 8);
    let headerSize = 8;
    if (size === 1) {
      if (local + 16 > buf.length) {
        const r = await fetchRangeBytes(fetchImpl, url, cursor, Math.min(total - 1, cursor + 15), signal);
        buf = r.body;
        base = cursor;
        if (buf.length < 16) fail(STREAMING_ERRORS.INVALID_MP4, '顶层盒 64 位大小头不完整');
        size = Number(buf.readBigUInt64BE(8));
      } else {
        size = Number(buf.readBigUInt64BE(local + 8));
      }
      headerSize = 16;
    } else if (size === 0) {
      size = total - cursor;
    }
    if (!Number.isSafeInteger(size) || size < headerSize || cursor + size > total) {
      fail(STREAMING_ERRORS.INVALID_MP4, `顶层盒 ${type} 大小非法（${size}）`);
    }
    if (type === 'moof') fail(STREAMING_ERRORS.FRAGMENTED_MP4, '含 moof 的 fragmented MP4 不支持');
    boxes.push({ type, start: cursor, size, headerSize });
    cursor += size;
  }
  return boxes;
}

// ---------------------------------------------------------------- 计划构建
function defaultFetchImpl(url, opts) {
  if (typeof globalThis.fetch !== 'function') {
    throw new StreamingProxyError('FETCH_FAILED', '未提供 fetchImpl 且环境无全局 fetch');
  }
  return globalThis.fetch(url, opts);
}

async function createStreamingPlan(options) {
  const { url, spadeA, key: keyInput, signal } = options || {};
  if (!url || typeof url !== 'string') fail(STREAMING_ERRORS.INVALID_MP4, 'createStreamingPlan 需要 url');
  const fetchImpl = options.fetchImpl || defaultFetchImpl;

  // 1) 探测：bytes=0-65535，验 206 + content-range 回显，拿到总大小
  let head;
  let total;
  try {
    const res = await fetchImpl(url, { headers: { Range: `bytes=0-${PROBE_BYTES - 1}` }, signal });
    if (res.status === 200) {
      fail(STREAMING_ERRORS.RANGE_UNSUPPORTED, 'CDN 对 Range 请求回 200（不支持 Range）');
    }
    // Phase 4（流式 URL 过期）：探测也可能撞上已过期的签名，同 fetchRangeBytes
    // 一样报 URL_EXPIRED（主进程重新取址），不能混进 RANGE_MISMATCH。
    if (res.status === 401 || res.status === 403) {
      fail(STREAMING_ERRORS.URL_EXPIRED, `签名 URL 已过期：探测请求回 ${res.status}，需重新取址`);
    }
    if (res.status !== 206) {
      fail(STREAMING_ERRORS.RANGE_MISMATCH, `探测请求状态异常：${res.status}（期望 206）`);
    }
    const cr = parseContentRange(res.headers.get('content-range'));
    if (!cr || cr.start !== 0 || cr.total == null) {
      fail(STREAMING_ERRORS.RANGE_MISMATCH, `探测 content-range 回显异常：${res.headers.get('content-range')}`);
    }
    head = Buffer.from(await res.arrayBuffer());
    if (head.length !== cr.end + 1) {
      fail(STREAMING_ERRORS.RANGE_MISMATCH, `探测长度不一致：content-range 结束 ${cr.end}，实际 ${head.length}`);
    }
    total = cr.total;
  } catch (e) {
    if (e instanceof StreamingProxyError) throw e;
    if (e && e.name === 'AbortError') throw e;
    fail(STREAMING_ERRORS.FETCH_FAILED, `探测请求失败：${e && e.message ? e.message : String(e)}`);
  }
  if (total > MAX_FILE_BYTES) fail(STREAMING_ERRORS.INVALID_MP4, `文件 ${total} 字节超 1 GB 上限`);

  // 2) 顶层盒链扫描（按盒大小步进；moov 在头/尾都能找到）
  const topBoxes = await scanTopLevelBoxes(fetchImpl, url, total, head, signal);
  const moovBox = findBox(topBoxes, 'moov');
  if (!moovBox) fail(STREAMING_ERRORS.NO_MOOV, '找不到 moov');
  if (moovBox.size > MAX_MOOV_BYTES) fail(STREAMING_ERRORS.MOOV_TOO_LARGE, `moov ${moovBox.size} 字节超上限`);
  let moovBuf;
  if (moovBox.start + moovBox.size <= head.length) {
    moovBuf = Buffer.from(head.subarray(moovBox.start, moovBox.start + moovBox.size));
  } else {
    const r = await fetchRangeBytes(fetchImpl, url, moovBox.start, moovBox.start + moovBox.size - 1, signal);
    moovBuf = r.body;
  }

  // 3) 样本表 + 编码信息
  const tracks = extractTracks(moovBuf);
  const encrypted = tracks.some((t) => t.encrypted);
  let key = null;
  if (encrypted) {
    if (keyInput != null) {
      if (typeof keyInput === 'string') {
        if (!/^[a-fA-F0-9]{32}$/.test(keyInput)) fail(STREAMING_ERRORS.INVALID_KEY, 'key 须为 16 字节 Buffer 或 32 位 hex 字符串');
        key = Buffer.from(keyInput, 'hex');
      } else if (Buffer.isBuffer(keyInput) || ArrayBuffer.isView(keyInput)) {
        if (keyInput.byteLength !== 16) fail(STREAMING_ERRORS.INVALID_KEY, 'key 须为 16 字节');
        key = Buffer.from(keyInput.buffer, keyInput.byteOffset, keyInput.byteLength);
      } else {
        fail(STREAMING_ERRORS.INVALID_KEY, 'key 须为 16 字节 Buffer 或 32 位 hex 字符串');
      }
    } else if (spadeA) {
      key = deriveKey(spadeA);
      if (!key || key.length !== 16) fail(STREAMING_ERRORS.INVALID_KEY, 'spade_a 派生 key 失败');
    } else {
      fail(STREAMING_ERRORS.INVALID_KEY, '加密轨道需要 spadeA 或 key');
    }
  }

  // 4) mdat 盒（原文顺序）+ 样本归属校验
  const mdatBoxes = topBoxes.filter((b) => b.type === 'mdat');
  if (mdatBoxes.length === 0) fail(STREAMING_ERRORS.INVALID_MP4, '找不到 mdat');
  for (const t of tracks) {
    for (const s of t.samples) {
      const inMdat = mdatBoxes.some((m) => s.fileOffset >= m.start + m.headerSize && s.fileOffset + s.size <= m.start + m.size);
      if (!inMdat) fail(STREAMING_ERRORS.INVALID_MP4, `样本 ${t.index}:${s.index} 不在任何 mdat 内`);
    }
  }

  // 5) 重建 moov（结构重建 + 长度定稿），再按新布局打 stco/co64 补丁
  const ftypBox = findBox(topBoxes, 'ftyp');
  let ftyp = ftypBox ? Buffer.from(head.subarray(ftypBox.start, Math.min(ftypBox.start + ftypBox.size, head.length))) : null;
  if (ftypBox && ftyp.length !== ftypBox.size) {
    // ftyp 跨出探测头（极罕见）：补拉
    const r = await fetchRangeBytes(fetchImpl, url, ftypBox.start, ftypBox.start + ftypBox.size - 1, signal);
    ftyp = r.body;
  }
  const { moov: rebuiltMoov, stcoPatches } = rebuildMoovStreaming(moovBuf);
  const ftypLen = ftyp ? ftyp.length : 0;
  const moovOutLen = rebuiltMoov.length;
  let outCursor = ftypLen + moovOutLen;
  const mdatOutStart = new Map(); // mdat 原始 start -> 输出起始
  for (const m of mdatBoxes) {
    mdatOutStart.set(m.start, outCursor);
    outCursor += m.size;
  }
  const outputSize = outCursor;
  // 样本输出偏移 = mdat 输出起始 + 头长 +（样本文件偏移 - mdat 数据起始）
  const samplesByOutput = [];
  for (const t of tracks) {
    for (const s of t.samples) {
      const m = mdatBoxes.find((x) => s.fileOffset >= x.start + x.headerSize && s.fileOffset + s.size <= x.start + x.size);
      const outOff = mdatOutStart.get(m.start) + m.headerSize + (s.fileOffset - (m.start + m.headerSize));
      s.outputOffset = outOff;
      samplesByOutput.push(s);
    }
  }
  samplesByOutput.sort((a, b) => a.outputOffset - b.outputOffset);
  // chunk 重定位：旧 chunk 偏移 -> 新偏移（mdat 内相对位移不变）
  function relocateChunk(oldOff) {
    const m = mdatBoxes.find((x) => oldOff >= x.start + x.headerSize && oldOff < x.start + x.size);
    if (!m) return oldOff; // 不在 mdat 内（不应发生）：原样保留
    return mdatOutStart.get(m.start) + m.headerSize + (oldOff - (m.start + m.headerSize));
  }
  // 打补丁：按原 moov 内 stco/co64 出现顺序读旧值，重定位后写回
  {
    const oldStcoValues = [];
    for (const b of walkBoxes(parseBoxes(moovBuf, 0, moovBuf.length))) {
      if (b.type !== 'stco' && b.type !== 'co64') continue;
      const is64 = b.type === 'co64';
      const count = moovBuf.readUInt32BE(b.start + b.headerSize + 4);
      for (let i = 0; i < count; i++) {
        oldStcoValues.push(is64
          ? Number(moovBuf.readBigUInt64BE(b.start + b.headerSize + 8 + i * 8))
          : moovBuf.readUInt32BE(b.start + b.headerSize + 8 + i * 4));
      }
    }
    let vi = 0;
    for (const p of stcoPatches) {
      for (let i = 0; i < p.count; i++) {
        const nv = relocateChunk(oldStcoValues[vi++]);
        if (p.is64) rebuiltMoov.writeBigUInt64BE(BigInt(nv), p.outOff + i * 8);
        else rebuiltMoov.writeUInt32BE(nv, p.outOff + i * 4);
      }
    }
    if (vi !== oldStcoValues.length) {
      fail(STREAMING_ERRORS.INVALID_MP4, 'stco/co64 补丁数量与原 moov 不一致（内部错误）');
    }
  }

  // 6) 输出段表（供 readRange 按段取数）
  const segments = [];
  if (ftyp) segments.push({ kind: 'memory', data: ftyp, start: 0, end: ftyp.length });
  segments.push({ kind: 'memory', data: rebuiltMoov, start: ftypLen, end: ftypLen + moovOutLen });
  for (const m of mdatBoxes) {
    segments.push({
      kind: 'remote',
      url,
      fileStart: m.start,
      fileEnd: m.start + m.size,
      start: mdatOutStart.get(m.start),
      end: mdatOutStart.get(m.start) + m.size,
    });
  }

  // 时长（mvhd，若无则用样本时间估算）
  let durationSeconds = 0;
  {
    const mvhd = findBox(parseBoxes(moovBuf, boxHeaderSize(moovBuf, 0), moovBuf.length), 'mvhd');
    if (mvhd) {
      const ver = moovBuf.readUInt8(mvhd.start + mvhd.headerSize);
      const ts = ver === 1
        ? moovBuf.readUInt32BE(mvhd.start + mvhd.headerSize + 20)
        : moovBuf.readUInt32BE(mvhd.start + mvhd.headerSize + 12);
      const dur = ver === 1
        ? Number(moovBuf.readBigUInt64BE(mvhd.start + mvhd.headerSize + 24))
        : moovBuf.readUInt32BE(mvhd.start + mvhd.headerSize + 16);
      if (ts > 0) durationSeconds = dur / ts;
    }
    if (!durationSeconds) {
      for (const t of tracks) {
        const last = t.samples[t.samples.length - 1];
        if (last) durationSeconds = Math.max(durationSeconds, last.time);
      }
    }
  }

  return {
    url,
    key,
    encrypted,
    total, // 远端文件总字节
    size: outputSize, // 输出（已解密视角）总字节
    // 流式条目实际内存占用（审计 3.0.2 第 5 项，Phase 2）：plan 只在内存里
    // 留 moov + ftyp + 样本表（约 96 字节/样本的估算），绝不是整集大小。
    // 在线缓存记账必须用 memoryBytes，不许用 size（size 是输出文件总字节，
    // 拿它记账会把一个 moov + 64KB 探针的流式条目按整集大小扣预算）。
    // 注意是估算值（样本表按条计），不是精确堆占用；精确值需要堆采样，
    // 对缓存预算来说估算已足够（误差方向是略高估，偏保守）。
    memoryBytes: ftypLen + moovOutLen + samplesByOutput.length * 96,
    durationSeconds,
    tracks: tracks.map((t) => ({
      index: t.index,
      handler: t.handler,
      codec: t.codec,
      encrypted: t.encrypted,
      width: t.width,
      height: t.height,
      sampleCount: t.samples.length,
    })),
    segments,
    samples: samplesByOutput,
    moov: rebuiltMoov,
    _tracksInternal: tracks,
  };
}

// ---------------------------------------------------------------- 按 Range 读已解密字节
// 对密文片解密：密文片是某样本内 [relStart, relStart+len) 的密文。
// CTR 的 keystream 只取决于 key + IV + 计数器，与密文内容无关：
// 计数器初值 = floor(relStart/16)，先生成 (relStart%16 + len) 字节
// keystream（对全零输入解密），再与密文片逐字节 XOR，跳过前 skip 字节。
// 这样不需要样本内 relStart 之前的密文——Seek 到样本中间也能直接解密。
function decryptSampleSliceWithOffset(key, nonce, body, bodyOff, relStart, len) {
  const blockStart = Math.floor(relStart / 16) * 16;
  const skip = relStart - blockStart;
  const iv = Buffer.alloc(16);
  nonce.copy(iv, 0, 0, 8);
  iv.writeBigUInt64BE(BigInt(blockStart / 16), 8);
  const decipher = crypto.createDecipheriv('aes-128-ctr', key, iv);
  decipher.setAutoPadding(false);
  const keystream = Buffer.concat([
    decipher.update(Buffer.alloc(skip + len)),
    decipher.final(),
  ]);
  const plain = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    plain[i] = body[bodyOff + i] ^ keystream[skip + i];
  }
  return plain;
}

async function readRange(plan, start, end, options) {
  const fetchImpl = (options && options.fetchImpl) || defaultFetchImpl;
  const signal = options && options.signal;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    fail(STREAMING_ERRORS.RANGE_UNSATISFIABLE, `非法输出区间 [${start}, ${end})`);
  }
  if (start >= plan.size) {
    fail(STREAMING_ERRORS.RANGE_UNSATISFIABLE, `区间起点 ${start} 超出输出大小 ${plan.size}`);
  }
  const clampedEnd = Math.min(end, plan.size);
  const out = Buffer.alloc(clampedEnd - start);
  let outPos = 0;
  let cursor = start;
  while (cursor < clampedEnd) {
    const segEnd = Math.min(clampedEnd, cursor + TRANSPORT_SLICE_BYTES);
    // 本次切片 [cursor, segEnd) 可能横跨多个段；按段切分处理
    let p = cursor;
    while (p < segEnd) {
      const seg = plan.segments.find((s) => p >= s.start && p < s.end);
      if (!seg) fail(STREAMING_ERRORS.INVALID_MP4, `输出偏移 ${p} 不在任何段内（内部错误）`);
      const takeEnd = Math.min(segEnd, seg.end);
      const len = takeEnd - p;
      if (seg.kind === 'memory') {
        seg.data.copy(out, outPos, p - seg.start, p - seg.start + len);
        outPos += len;
        p = takeEnd;
      } else {
        // 远端段：拉取该区间，再对其中与样本相交的部分就地解密
        const fileStart = seg.fileStart + (p - seg.start);
        const fileEnd = seg.fileStart + (takeEnd - seg.start) - 1;
        const { body } = await fetchRangeBytes(fetchImpl, plan.url, fileStart, fileEnd, signal);
        if (plan.encrypted && plan.key) {
          // plan.samples 按输出偏移（即文件偏移）排序；一旦样本起点超出
          // 本片即可提前结束
          for (const s of plan.samples) {
            if (s.fileOffset > fileEnd) break;
            const sFileEnd = s.fileOffset + s.size;
            const interStart = Math.max(fileStart, s.fileOffset);
            const interEnd = Math.min(fileEnd + 1, sFileEnd);
            if (interStart >= interEnd) continue;
            const plain = decryptSampleSliceWithOffset(
              plan.key, s.iv, body, interStart - fileStart,
              interStart - s.fileOffset, interEnd - interStart,
            );
            plain.copy(body, interStart - fileStart);
          }
        }
        body.copy(out, outPos);
        outPos += len;
        p = takeEnd;
      }
    }
    cursor = segEnd;
  }
  return out;
}

// ---------------------------------------------------------------- Seek
function seekToTime(plan, seconds) {
  if (typeof seconds !== 'number' || Number.isNaN(seconds) || seconds < 0) return null;
  const tracks = plan._tracksInternal || [];
  const video = tracks.find((t) => t.handler === 'vide') || tracks[0];
  if (!video || video.samples.length === 0) return null;
  // 找到 start time <= seconds 的最后一个样本，再回退到最近的同步样本
  let idx = 0;
  for (let i = 0; i < video.samples.length; i++) {
    if (video.samples[i].time <= seconds) idx = i;
    else break;
  }
  let syncIdx = idx;
  while (syncIdx > 0 && !video.samples[syncIdx].isSync) syncIdx--;
  const s = video.samples[syncIdx];
  return {
    byteOffset: s.outputOffset,
    timeSeconds: s.time,
    sampleIndex: syncIdx,
    trackIndex: video.index,
  };
}

module.exports = {
  createStreamingPlan,
  readRange,
  seekToTime,
  parseRangeHeader,
  parseContentRange,
  StreamingProxyError,
  STREAMING_ERRORS,
  TRANSPORT_SLICE_BYTES,
};
