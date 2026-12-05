// download-runner.js — 下载执行器（Phase 4）。
//
// 把已有的三件套接成一条可跑的下载链路（方案级别见 docs/solution-priority.md Phase 4）：
//   - 任务系统（zhenyong97/327 思路，借鉴）：download-task-store.js 的状态机
//     （queued / downloading / paused / completed / failed / verified，
//     取消 = 从表里移除）+ 本执行器的泵（maxConcurrent 槽位，默认 3）；
//   - 断点续传（duanju-zero 自有，融合）：download-resume.js 的 .part 续传文件
//     （readResumeState / parseResumeContentRange / preserveResumeFile /
//     discardResumeFile / recoverOrphanResume）+ download-temporary.js 的
//     owner-marker 临时目录（崩溃后孤儿恢复）；
//   - 命名模板 + NAS 落盘（借鉴）：download-naming.js；
//   - ByteVC2（Phase 2 修法②，融合）：下载侧遇到 bytevc2 候选时按同一规则
//     处理——无 librempeg 时沿 fallbackChain 逐档重取可播编码，
//     无可降级档时任务失败并明说原因，绝不在下载里绕过过滤。
//
// 两条取数路径（与播放共用同一套取流与解密，不另起炉灶）：
//   - 加密片源（spadeA，有流式计划）：tryCreateStreamingPlan + serveRange
//     按 Range 边解密边写出（serveRange 支持 Range 请求，续传从 offset 起拉）；
//   - 明文片源：fetch + Range 头直拉。
// 输出文件先写临时目录里的 decoded.mp4（owner-marker 保护），
// 完成后再 rename 到命名模板路径（同卷 rename 是原子的）；
// 暂停/失败/崩溃时把已写前缀硬链接成 .part 续传文件，下次从磁盘实际
// 大小续传（store 的 downloadedBytes 只作交叉校验）。
//
// 与 download-temporary.js 的分工：临时目录只用它的安全临时文件能力
// （owner-marker 身份校验 + 安全清理 + 孤儿检查），不接它的 taskStore
// 绑定——状态机由本执行器独占（tryStart / pause / fail / complete 全在
// 这里），否则两边各 tryStart 一次会撞 INVALID_TRANSITION。
// 临时目录记录（record）由 onChange 写进任务 meta sidecar，
// 供崩溃后 recoverOrphanFromTemp 用。
//
// 多线程 Range（调研 §8.5 的一部分）：本 phase 未做——单线程顺序拉取，
// 512 KiB 切片来自 serveRange / fetch 流本身；parity 5.5 仍为 🟡 部分。
// 原因：并行分片需要每片独立的续传状态，与现有单 .part 续传文件不兼容，
// 改动面超出 Phase 4 范围；顺序拉取 + 断点续传已满足“下完”这一目标。
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { writeJsonAtomic } = require('./atomic-json');
const codecCapability = require('./codec-capability');
const { createDownloadTaskStore } = require('./download-task-store');
const {
  resumePathFor,
  readResumeState,
  parseResumeContentRange,
  preserveResumeFile,
  recoverOrphanResume,
  discardResumeFile,
} = require('./download-resume');
const {
  createDownloadTemporary,
  inspectDownloadTemporary,
} = require('./download-temporary');
const {
  buildDownloadPath,
  buildNasLayout,
  renderEpisodeNfo,
  defaultDownloadDir,
} = require('./download-naming');
const { normalizeDownloadQuality, markDownloadVerified } = require('./download-quality');
const streamingPlayback = require('./streaming-playback');

const META_FILE = 'download-tasks-meta.json';
const META_VERSION = 1;
const SPEED_WINDOW_MS = 3000;
const SPEED_MIN_ELAPSED_MS = 500;

function isAbortError(error) {
  return error?.code === 'ERR_CANCELED' || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

// 消费响应体（web ReadableStream / Node 流 / Buffer / arrayBuffer），
// 每块写进已打开的 fd（append 模式），回调 onChunk(bytes)。
async function consumeBodyToFd(body, fd, onChunk, signal) {
  const write = (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffer.length === 0) return;
    fs.writeSync(fd, buffer);
    onChunk(buffer.length);
  };
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      if (signal?.aborted) throw Object.assign(new Error('下载已取消'), { code: 'ERR_CANCELED' });
      write(chunk);
    }
    return;
  }
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      for (;;) {
        if (signal?.aborted) throw Object.assign(new Error('下载已取消'), { code: 'ERR_CANCELED' });
        const { done, value } = await reader.read();
        if (done) break;
        if (value) write(value);
      }
    } finally {
      try { await reader.cancel(); } catch (_) { /* 已结束 */ }
    }
    return;
  }
  if (body && typeof body.arrayBuffer === 'function') {
    const buffer = Buffer.from(await body.arrayBuffer());
    write(buffer);
    return;
  }
  if (Buffer.isBuffer(body)) { write(body); return; }
  throw new Error('下载响应体无法读取');
}

function createDownloadRunner({
  store,
  userDataDir,
  downloadDir,
  resolveStream,
  fetchImpl,
  streamingFetchImpl,
  streaming,
  now = () => Date.now(),
} = {}) {
  if (!store || typeof store.createTask !== 'function') {
    throw new Error('createDownloadRunner 需要下载任务表（createDownloadTaskStore 的返回值）');
  }
  if (typeof userDataDir !== 'string' || !userDataDir) {
    throw new Error('createDownloadRunner 需要 userDataDir');
  }
  const downloadRoot = typeof downloadDir === 'string' && downloadDir
    ? downloadDir
    : defaultDownloadDir(userDataDir);
  const resolve = typeof resolveStream === 'function'
    ? resolveStream
    : require('./stream-resolver').resolveStream;
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch.bind(globalThis);
  // 流式解密适配器（默认 streaming-playback；测试可注入假实现，
  // 不必为加密路径造真实 MP4 计划）。
  const streamingApi = streaming || streamingPlayback;

  const metaPath = path.join(userDataDir, META_FILE);
  let meta = null; // taskId -> { vid, episodeTitle, downloadDir, template, episodeCount, contentType, coverUrl, finalPath, tempRecord }
  const running = new Map(); // taskId -> { controller, reason, promise }
  const liveStats = new Map(); // taskId -> { speedBytesPerSec, etaSeconds, updatedAt }

  function loadMeta() {
    if (meta) return meta;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      meta = parsed && typeof parsed === 'object' && parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {};
    } catch (_) {
      meta = {};
    }
    return meta;
  }

  function saveMeta() {
    loadMeta();
    writeJsonAtomic(metaPath, { version: META_VERSION, meta });
  }

  function getMeta(taskId) {
    loadMeta();
    return meta[taskId] || null;
  }

  function setMeta(taskId, value) {
    loadMeta();
    if (value === null) delete meta[taskId];
    else meta[taskId] = value;
    saveMeta();
  }

  function taskOwner(task, taskMeta) {
    return {
      taskId: task.id,
      seriesId: String(task.seriesId),
      vid: String(taskMeta?.vid || ''),
      vidIndex: Number(task.vidIndex),
      savePath: String(task.savePath || taskMeta?.finalPath || ''),
    };
  }

  function taskView(taskId) {
    const task = store.getTask(taskId);
    if (!task) return null;
    const view = store.toDownloadManagerView(task);
    const stats = liveStats.get(taskId);
    const taskMeta = getMeta(taskId);
    return {
      ...view,
      seriesId: task.seriesId,
      vidIndex: task.vidIndex,
      seriesTitle: task.seriesTitle,
      downloadedBytes: task.downloadedBytes,
      totalBytes: task.totalBytes,
      retries: task.retries,
      quality: task.quality,
      savePath: task.savePath,
      finalPath: taskMeta?.finalPath || task.savePath,
      speedBytesPerSec: stats?.speedBytesPerSec ?? 0,
      etaSeconds: stats?.etaSeconds ?? null,
    };
  }

  // ByteVC2 门（Phase 2 修法②的下载侧复用）：bytevc2 候选且无 librempeg 时，
  // 沿 fallbackChain 逐档重取可播编码；无可降级档时抛错（任务失败并明说原因）。
  async function resolveWithCodecGate(taskMeta, signal) {
    const quality = taskMeta.quality || 'auto';
    const base = {
      vid: taskMeta.vid,
      seriesId: taskMeta.seriesId,
      quality,
      contentType: taskMeta.contentType || '1004',
      allowLowerQuality: true,
      signal,
    };
    let resolved = await resolve(base);
    const isBytevc2 = String(resolved?.codec || '').toLowerCase() === 'bytevc2';
    if (isBytevc2 && !codecCapability.isCodecPlayable('bytevc2')) {
      let downgraded = null;
      const chain = Array.isArray(resolved.fallbackChain) ? resolved.fallbackChain : [];
      for (const candidate of chain) {
        if (!candidate || candidate === quality) continue;
        try {
          const alt = await resolve({ ...base, quality: candidate });
          if (alt?.url && String(alt.codec || '').toLowerCase() !== 'bytevc2') { downgraded = alt; break; }
          if (alt?.url && codecCapability.isCodecPlayable('bytevc2')) { downgraded = alt; break; }
        } catch (_) { /* 单档失败继续试下一档 */ }
      }
      if (!downgraded) {
        throw new Error('本集最高档为 ByteVC2 编码，当前环境无 librempeg 解码器，且无可降级画质（Phase 2 修法②）');
      }
      resolved = downgraded;
    }
    if (!resolved?.url) throw new Error('本集暂无可用片源');
    return resolved;
  }

  function launchRun(task, alreadyStarted = false) {
    if (running.has(task.id)) return false;
    const entry = { controller: new AbortController(), reason: '', promise: null };
    entry.promise = runTask(task.id, entry, alreadyStarted).catch((error) => {
      // runTask 内部已把失败记进 store；这里只防未处理 rejection，
      // 并把槽位让给下一个排队任务。
      try {
        const current = store.getTask(task.id);
        if (current && current.state === 'downloading') store.failTask(task.id, error);
      } catch (_) { /* 任务已被取消/移除 */ }
    }).finally(() => {
      running.delete(task.id);
      liveStats.delete(task.id);
      pump();
    });
    running.set(task.id, entry);
    return true;
  }

  function pump() {
    const queued = store.listTasks({ state: 'queued' })
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const task of queued) {
      if (!store.canStart()) break;
      if (running.has(task.id)) continue;
      launchRun(task);
    }
  }

  // alreadyStarted=true：调用方已用 resumeTask 占好槽位并转成
  // downloading（paused → downloading），这里不再 tryStart，
  // 否则撞 INVALID_TRANSITION。
  async function runTask(taskId, entry, alreadyStarted = false) {
    const task = store.getTask(taskId);
    if (!task) return;
    const taskMeta = getMeta(taskId);
    // 先占槽位（queued/paused → downloading）：占不到说明槽满了，
    // 本次不下载，留在 queued 里等 pump 下次再试。占位之后任务
    // 已是 downloading，后面任何失败都能直接 failTask。
    if (!alreadyStarted) {
      const started = store.tryStart(taskId);
      if (!started) return;
    }
    if (!taskMeta?.vid) {
      store.failTask(taskId, new Error('下载任务缺少分集编号（vid），无法取流'));
      return;
    }
    if (!/^\d{1,30}$/.test(String(taskMeta.vid))) {
      store.failTask(taskId, new Error('分集编号无效'));
      return;
    }
    const signal = entry.controller.signal;
    const resumePath = resumePathFor(userDataDir, task.seriesId, task.vidIndex, task.quality);
    const finalPath = taskMeta.finalPath || task.savePath;
    if (!finalPath) {
      store.failTask(taskId, new Error('下载任务缺少落盘路径'));
      return;
    }

    // 崩溃后孤儿恢复：.part 不见了、但上次临时目录的记录还在时，
    // 先验明临时目录身份，再把已验证的已收字节恢复成 .part。
    // （正常崩溃：store.load() 已把 downloading 打回 queued，
    // .part 还在，直接走下面的 readResumeState。）
    let resume = readResumeState({
      resumePath,
      downloadedBytes: task.downloadedBytes,
      totalBytes: task.totalBytes,
    });
    if (!resume && taskMeta.tempRecord && task.downloadedBytes > 0) {
      const recovered = recoverOrphanFromTemp(taskId);
      if (recovered) resume = recovered;
    }
    let offset = resume ? resume.offset : 0;
    let total = resume ? resume.total : (Number(task.totalBytes) || 0);

    // 取流（含 ByteVC2 门）。取流失败 → 任务失败，不重试、不静默。
    let resolved;
    try {
      resolved = await resolveWithCodecGate(taskMeta, signal);
    } catch (error) {
      if (isAbortError(error) || signal.aborted) return handleAbort(taskId, entry, null, resumePath);
      store.failTask(taskId, error);
      return;
    }
    if (signal.aborted) return handleAbort(taskId, entry, null, resumePath);
    // contentKey-only（无 spadeA）的片源与 HLS：流式解密路径走不通，
    // 明文直拉会落下一个播不了的加密文件/m3u8 播放列表——
    // 直接失败并明说原因，不产出坏文件（3.0.2 原政策：这类源走
    // FFmpeg 整集路径，下载侧的整集解密接线留待后续 phase）。
    if (!streamingApi.isStreamingEligible({ url: resolved.url, spadeA: resolved.spadeA, codec: resolved.codec })) {
      if (resolved.contentKey && !resolved.spadeA) {
        store.failTask(taskId, new Error('该片源为加密整集（无流式密钥），下载需整集解密路径，暂不支持'));
        return;
      }
      if (typeof resolved.url === 'string' && /\.m3u8(\?|$)/i.test(resolved.url)) {
        store.failTask(taskId, new Error('HLS 播放列表下载暂不支持'));
        return;
      }
    }

    // 临时目录建在最终文件同层（download-temporary 的身份校验要求
    // 临时目录父目录 == savePath 父目录；同卷 rename 也是原子的）。
    // 不传 taskStore：状态机由本执行器独占（见模块头）。
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    const owner = taskOwner(task, taskMeta);
    let session;
    try {
      session = await createDownloadTemporary(path.dirname(finalPath), {
        owner,
        onChange: (record) => {
          // 临时目录记录随建随存：进程被杀后下次启动凭它做孤儿恢复。
          const current = getMeta(taskId);
          if (current) setMeta(taskId, { ...current, tempRecord: record });
        },
      });
    } catch (error) {
      if (isAbortError(error) || signal.aborted) return handleAbort(taskId, entry, null, resumePath);
      store.failTask(taskId, error);
      return;
    }
    // 注意顺序：先 handleAbort（暂停先转 paused / 取消先从表里移除，
    // 再清理临时目录），绝不能先 cleanup——cleanup 会把仍在
    // downloading 的任务记为失败，盖掉暂停/取消的真实状态。
    if (signal.aborted) {
      return handleAbort(taskId, entry, session, resumePath);
    }

    // 续传：把 .part 拷回输出文件（同 inode 写内容，身份不变），
    // 从 offset 起追加。无 .part 时从 0 开始。
    // 注意：reserveOutput 会在输出文件里先写 1 字节占位（取稳定 inode 用），
    // 从 0 开始时必须先截掉，否则成品文件会多 1 个坏字节。
    let outputFd = null;
    try {
      await session.reserveOutput();
      if (offset > 0) {
        try { fs.copyFileSync(resumePath, session.output); } catch (_) { offset = 0; }
      } else {
        fs.truncateSync(session.output, 0);
      }
      outputFd = fs.openSync(session.output, 'a');
      if (offset > 0) {
        // 校验拷回来的前缀确实是 offset 字节（copyFileSync 后应相等）。
        const size = fs.fstatSync(outputFd).size;
        if (size !== offset) {
          fs.closeSync(outputFd);
          outputFd = null;
          fs.truncateSync(session.output, 0);
          offset = 0;
          outputFd = fs.openSync(session.output, 'a');
        }
      }
      // 同步 store 里的 total（取流前未知时 total 为 0，续传校验用）。
      if (total > 0) {
        try { store.reportProgress(taskId, offset, total); } catch (_) { /* 暂停/取消后上报会抛，忽略 */ }
      }

      const samples = [{ at: now(), bytes: offset }];
      const report = (bytes) => {
        const at = now();
        samples.push({ at, bytes });
        while (samples.length > 1 && at - samples[0].at > SPEED_WINDOW_MS) samples.shift();
        const first = samples[0];
        const elapsedSec = (at - first.at) / 1000;
        const speed = elapsedSec >= SPEED_MIN_ELAPSED_MS / 1000 && at > first.at
          ? Math.round((bytes - first.bytes) / elapsedSec)
          : 0;
        const eta = speed > 0 && total > bytes ? Math.ceil((total - bytes) / speed) : null;
        liveStats.set(taskId, { speedBytesPerSec: speed, etaSeconds: eta, updatedAt: at });
        try { store.reportProgress(taskId, bytes, total); } catch (_) { /* 已暂停/取消 */ }
      };

      let downloaded = offset;
      const onChunk = (length) => { downloaded += length; report(downloaded); };

      const eligible = streamingApi.isStreamingEligible({
        url: resolved.url, spadeA: resolved.spadeA, codec: resolved.codec,
      });
      if (eligible) {
        const { plan, error } = await streamingApi.tryCreateStreamingPlan({
          url: resolved.url,
          spadeA: resolved.spadeA || undefined,
          key: resolved.contentKey || undefined,
          fetchImpl: streamingFetchImpl || undefined,
          signal,
        });
        if (!plan) throw new Error(`建流式解密计划失败：${error?.message || '未知原因'}`);
        if (!Number.isFinite(plan.size) || plan.size <= 0) throw new Error('流式计划无有效总大小');
        total = plan.size;
        if (offset >= total) { offset = 0; fs.truncateSync(session.output, 0); downloaded = 0; }
        try { store.reportProgress(taskId, downloaded, total); } catch (_) { /* ignore */ }
        const rangeHeader = offset > 0 ? `bytes=${offset}-` : null;
        const response = await streamingApi.serveRange(plan, {
          method: 'GET',
          headers: { get: (name) => (String(name).toLowerCase() === 'range' ? rangeHeader : null) },
          signal,
        });
        if (response.status !== 200 && response.status !== 206) {
          throw new Error(`流式取片失败：HTTP ${response.status}`);
        }
        await consumeBodyToFd(response.body, outputFd, onChunk, signal);
      } else {
        const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
        const response = await fetchFn(resolved.url, { headers, signal });
        if (response.status === 416) throw new Error('续传区间越界（HTTP 416），请删除任务重下');
        if (offset > 0 && response.status === 200) {
          // 服务器不支持 Range：丢弃续传，从头下。
          offset = 0;
          downloaded = 0;
          fs.ftruncateSync(outputFd, 0);
          try { store.reportProgress(taskId, 0, 0); } catch (_) { /* ignore */ }
        } else if (offset > 0 && response.status === 206) {
          const contentRange = typeof response.headers?.get === 'function'
            ? response.headers.get('content-range')
            : response.headers?.['content-range'];
          const checked = parseResumeContentRange(contentRange, offset, total);
          if (checked === null) {
            offset = 0;
            downloaded = 0;
            fs.ftruncateSync(outputFd, 0);
            try { store.reportProgress(taskId, 0, 0); } catch (_) { /* ignore */ }
          } else {
            total = checked;
          }
        } else if (response.status !== 200 && response.status !== 206) {
          throw new Error(`下载请求失败：HTTP ${response.status}`);
        }
        if (total <= 0) {
          const length = typeof response.headers?.get === 'function'
            ? response.headers.get('content-length')
            : response.headers?.['content-length'];
          const parsed = Number(length);
          if (Number.isSafeInteger(parsed) && parsed > 0) total = parsed;
        }
        if (total > 0) {
          try { store.reportProgress(taskId, downloaded, total); } catch (_) { /* ignore */ }
        }
        await consumeBodyToFd(response.body ?? response, outputFd, onChunk, signal);
      }

      // 完成：total 已知时校验大小；对不上按失败处理（不把半截文件当完成）。
      if (total > 0 && downloaded !== total) {
        throw new Error(`下载不完整：已收 ${downloaded} / 总 ${total} 字节`);
      }
      fs.closeSync(outputFd);
      outputFd = null;
      await session.close();
      fs.renameSync(session.output, finalPath);
      await session.cleanup().catch(() => {});
      const finished = store.completeTask(taskId, {
        savePath: finalPath,
        actualQuality: resolved.defaultQuality || resolved.quality || task.quality,
      });
      // 校验（文件存在 + 大小与 total 一致）→ verified；同时记 sha256。
      const checksum = sha256File(finalPath);
      const sizeOk = total <= 0 || fs.statSync(finalPath).size === total;
      if (sizeOk) {
        try { markDownloadVerified(store, taskId, { checksum, actualQuality: finished.actualQuality }); } catch (_) { /* 校验失败不掩盖完成 */ }
      }
      // NAS 落盘：简介 NFO 同层写一份；封面有 URL 时顺带拉一张（失败不影响完成）。
      try {
        const layout = buildNasLayout({
          downloadDir,
          seriesTitle: task.seriesTitle,
          vidIndex: task.vidIndex,
          episodeTitle: taskMeta.episodeTitle || task.title,
          episodeCount: taskMeta.episodeCount || 0,
          template: taskMeta.template,
        });
        fs.writeFileSync(layout.nfo, renderEpisodeNfo({
          seriesTitle: task.seriesTitle,
          vidIndex: task.vidIndex,
          episodeTitle: taskMeta.episodeTitle || task.title,
          source: resolved.source || resolved.channel || 'hongguo',
        }), 'utf8');
        if (taskMeta.coverUrl) {
          await writeCoverFile(taskMeta.coverUrl, layout.cover, signal).catch(() => {});
        }
      } catch (_) { /* NFO/封面是附赠，失败不影响完成 */ }
      const current = getMeta(taskId);
      if (current) setMeta(taskId, { ...current, tempRecord: null });
      discardResumeFile(resumePath);
      liveStats.delete(taskId);
    } catch (error) {
      if (outputFd !== null) { try { fs.closeSync(outputFd); } catch (_) { /* ignore */ } }
      if (isAbortError(error) || signal.aborted) {
        return handleAbort(taskId, entry, session, resumePath);
      }
      // 失败：先用真实错误记 failed（cleanup 会把 downloading 记成
      // 通用“下载中断”，不能让它盖掉真实原因），再把已写前缀留成
      // .part 供下次续传，最后清临时目录。
      try { store.failTask(taskId, error); } catch (_) { /* 任务已被取消/移除 */ }
      try { preserveResumeFile(session.output, resumePath); } catch (_) { /* 留不住也继续 */ }
      try { await session.cleanup().catch(() => {}); } catch (_) { /* ignore */ }
    }
  }

  async function writeCoverFile(url, coverPath, signal) {
    const response = await fetchFn(url, { signal });
    if (response.status !== 200) return;
    const fd = fs.openSync(coverPath, 'w');
    try {
      await consumeBodyToFd(response.body ?? response, fd, () => {}, signal);
    } finally {
      fs.closeSync(fd);
    }
  }

  function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      let read;
      while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, read));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex');
  }

  // 暂停/取消的中断处理：按 reason 分支；.part 已由调用方或此处保留。
  // 顺序是关键：必须先把任务转出 downloading（暂停 → paused，
  // 取消 → 从表里移除），再清理临时目录——cleanup 内部会把仍在
  // downloading 的任务记为失败，顺序反了会盖掉真实状态。
  async function handleAbort(taskId, entry, session, resumePath) {
    const reason = entry?.reason || '';
    if (reason === 'cancel') {
      try { store.cancelTask(taskId); } catch (_) { /* 已移除 */ }
      if (session) await session.cleanup().catch(() => {});
      discardResumeFor(taskId);
      setMeta(taskId, null);
      liveStats.delete(taskId);
      return;
    }
    // pause（或未知原因的中断，按暂停处理）：先留 .part、再转 paused、
    // 最后清临时目录。排队中被中断时同样转 paused。
    if (session && resumePath) {
      try { preserveResumeFile(session.output, resumePath); } catch (_) { /* ignore */ }
    }
    try {
      const current = store.getTask(taskId);
      if (current && (current.state === 'downloading' || current.state === 'queued')) {
        store.pauseTask(taskId);
      }
    } catch (_) { /* ignore */ }
    if (session) await session.cleanup().catch(() => {});
    liveStats.delete(taskId);
  }

  function discardResumeFor(taskId) {
    try {
      const task = store.getTask(taskId);
      if (task) discardResumeFile(resumePathFor(userDataDir, task.seriesId, task.vidIndex, task.quality));
    } catch (_) { /* ignore */ }
  }

  // 孤儿恢复（duanju-zero 已有逻辑的接线）：调用方给上次临时目录的记录
  // （meta.tempRecord）与 owner，验明身份后把已验证的已收字节恢复成 .part。
  // 返回 { offset, total } 或 null。身份校验在 inspectDownloadTemporary 内做，
  // 通不过返回 null，不碰任何文件。
  function recoverOrphanFromTemp(taskId) {
    const task = store.getTask(taskId);
    const taskMeta = getMeta(taskId);
    if (!task || !taskMeta?.tempRecord) return null;
    const owner = taskOwner(task, taskMeta);
    const state = inspectDownloadTemporary(taskMeta.tempRecord, owner);
    if (!state.directoryVerified || !Array.isArray(state.files) || state.files.length === 0) return null;
    // 只认 decoded.mp4：input.enc.tmp 在本执行器里不用，且 reserve 时
    // 写入的 1 字节占位会被误认成“已收 1 字节”前缀，绝不能恢复成 .part。
    const candidates = state.files
      .filter(file => path.basename(file.file) === 'decoded.mp4')
      .map(file => ({ path: file.file, size: file.size }))
      .sort((a, b) => b.size - a.size);
    const resumePath = resumePathFor(userDataDir, task.seriesId, task.vidIndex, task.quality);
    return recoverOrphanResume({ candidates, resumePath, totalBytes: task.totalBytes });
  }

  const runner = {
    get downloadDir() { return downloadRoot; },

    // 建一个任务（不自动开始；开始由 pump 统一调度）。
    // input: { seriesId, seriesTitle, vid, vidIndex, episodeTitle?, quality?,
    //   contentType?, downloadDir?, template?, episodeCount?, coverUrl? }
    create(input = {}) {
      const seriesId = String(input.seriesId || '');
      const vid = String(input.vid || '');
      const vidIndex = Number(input.vidIndex);
      if (!seriesId) throw new Error('download.create 需要 seriesId');
      if (!/^\d{1,30}$/.test(vid)) throw new Error('download.create 需要分集编号 vid（数字字符串）');
      if (!Number.isSafeInteger(vidIndex) || vidIndex < 1) throw new Error('download.create 需要整数 vidIndex（≥ 1）');
      const quality = normalizeDownloadQuality(input.quality || 'auto');
      const dir = typeof input.downloadDir === 'string' && input.downloadDir ? input.downloadDir : downloadRoot;
      const episodeTitle = typeof input.episodeTitle === 'string' && input.episodeTitle ? input.episodeTitle : (typeof input.title === 'string' ? input.title : '');
      const episodeCount = Number(input.episodeCount) > 0 ? Math.trunc(Number(input.episodeCount)) : 0;
      const finalPath = buildDownloadPath({
        downloadDir: dir,
        seriesTitle: input.seriesTitle || '',
        vidIndex,
        episodeTitle,
        episodeCount,
        template: input.template,
        extension: 'mp4',
      });
      const existing = store.findActiveTask(seriesId, vidIndex);
      if (existing) return { task: taskView(existing.id), created: false, reason: '同剧同集已有运行中任务' };
      const task = store.createTask({
        seriesId,
        vidIndex,
        title: episodeTitle,
        seriesTitle: input.seriesTitle || '',
        savePath: finalPath,
        quality,
      });
      setMeta(task.id, {
        vid,
        seriesId,
        episodeTitle,
        downloadDir: dir,
        template: typeof input.template === 'string' ? input.template : undefined,
        episodeCount,
        contentType: ['1001', '1004'].includes(String(input.contentType)) ? String(input.contentType) : '1004',
        coverUrl: typeof input.coverUrl === 'string' ? input.coverUrl : undefined,
        finalPath,
        tempRecord: null,
      });
      pump();
      return { task: taskView(task.id), created: true };
    },

    list(filter) {
      return store.listTasks(filter).map(task => taskView(task.id));
    },

    get(taskId) {
      return taskView(String(taskId || ''));
    },

    // 暂停：运行中 → 中断下载循环并转 paused；排队中 → 直接转 paused。
    async pause(taskId) {
      const id = String(taskId || '');
      const task = store.getTask(id);
      if (!task) throw Object.assign(new Error(`下载任务不存在：${id}`), { code: 'TASK_NOT_FOUND', taskId: id });
      const entry = running.get(id);
      if (entry) {
        entry.reason = 'pause';
        entry.controller.abort();
        await entry.promise.catch(() => {});
      } else if (task.state === 'queued' || task.state === 'downloading') {
        store.pauseTask(id);
      } else {
        throw Object.assign(new Error(`只有运行中的任务能暂停（当前 ${task.state}）：${id}`),
          { code: 'INVALID_STATE', taskId: id, state: task.state });
      }
      return taskView(id);
    },

    // 恢复：paused → resumeTask 占槽位后直接启动（槽满时保持 paused，
    //   返回 started:false，调用方稍后可再试——paused 是用户显式状态，
    //   泵不会擅自启动它）；failed → retryTask（重试计数 +1，超上限抛错）
    //   回到 queued，再由泵调度。
    async resume(taskId) {
      const id = String(taskId || '');
      const task = store.getTask(id);
      if (!task) throw Object.assign(new Error(`下载任务不存在：${id}`), { code: 'TASK_NOT_FOUND', taskId: id });
      if (task.state === 'failed') {
        store.retryTask(id);
        pump();
        return { ...taskView(id), started: true };
      }
      if (task.state === 'paused') {
        const started = store.resumeTask(id);
        if (!started) return { ...taskView(id), started: false, reason: 'slot-full' };
        launchRun(store.getTask(id), true);
        return { ...taskView(id), started: true };
      }
      if (task.state === 'queued') {
        pump();
        return { ...taskView(id), started: true };
      }
      throw Object.assign(new Error(`只有暂停/排队/失败的任务能恢复（当前 ${task.state}）：${id}`),
        { code: 'INVALID_STATE', taskId: id, state: task.state });
    },

    // 取消：运行中 → 中断并从表里移除、删 .part、清 meta；排队/暂停中 → 直接移除。
    async cancel(taskId) {
      const id = String(taskId || '');
      const task = store.getTask(id);
      if (!task) throw Object.assign(new Error(`下载任务不存在：${id}`), { code: 'TASK_NOT_FOUND', taskId: id });
      const entry = running.get(id);
      if (entry) {
        entry.reason = 'cancel';
        entry.controller.abort();
        await entry.promise.catch(() => {});
      }
      const current = store.getTask(id);
      if (current) {
        try { store.cancelTask(id); } catch (_) { store.removeTask(id); }
      }
      discardResumeFor(id);
      setMeta(id, null);
      liveStats.delete(id);
      return { removed: true, id };
    },

    // 供测试与 service.init 后恢复用：store.load() 的崩溃恢复 +
    // 孤儿 .part 校验（.part 不见了但任务还记着字节数时，下次启动会从 0 重下，
    // 这里不静默改字节数——runTask 起始的 readResumeState 以磁盘为准）。
    recoverOnStartup() {
      const tasks = store.load();
      const recovered = tasks.filter(task => task.state === 'queued' && task.downloadedBytes > 0);
      return { loaded: tasks.length, withResumeBytes: recovered.length };
    },

    recoverOrphanFromTemp,
    pump,
    __getMetaForTests: getMeta,
  };

  return runner;
}

module.exports = {
  createDownloadRunner,
  createDownloadTaskStore,
  META_FILE,
};
