// duanju-zero v3.0 Phase 3（2-4 下载任务本地化）：本地下载任务表。
//
// 任务表落盘 user-data 目录下的 download-tasks.json（原子写，见 atomic-json.js；
// 不引 SQLite、不引 Redis）。每集一个任务，主进程持有唯一实例；渲染进程经由
// Phase 4 的 IPC 读写，绝不直接碰这个文件。
//
// 状态机（CAS，只允许下表转移，非法转移抛 INVALID_TRANSITION）：
//
//   queued      ──► downloading ──► completed ──► verified
//      ▲              │  ▲              │
//      │              │  │              │（心跳超时回收 / 崩溃恢复，内部）
//      │              ▼  │              ▼
//      │           paused            failed ──► queued（单独重试，计数上限）
//      └──────────────┘
//   downloading ──► queued 只允许内部恢复路径（reclaimStale / load 时崩溃恢复），
//   不对外暴露为合法转移；cancelTask 是把运行中任务从表中移除，不是状态转移。
//
// 并发：同一时刻处于 downloading 的任务数不超过 maxConcurrent（默认 3，
// 与 main.js 的 MAX_CONCURRENT_DOWNLOADS 一致）。tryStart 拿不到槽位时返回
// null，不抛错、不排队——排队由 main.js 的 downloadQueue 负责。
//
// 断点续传：reportProgress 记录 downloadedBytes/totalBytes；任务回到 queued /
// paused 后字节数保留，Phase 4 下次启动时用 getResumeOffset() 续传。
//
// 校验：下载完成只是 completed；逐集校验（文件存在 + 质量/哈希核对）通过后才
// verifyTask → verified。打包前逐集校验、缺失回退失败是 merge/export 路径的
// 事（main.js 现有 merge-series），store 只记录校验结果，不重写 merge/export。
// 整包导出流式 ZIP 需要 archiver，但它不在当前依赖里（package.json 只有
// axios / electron-updater / openhongguo），按任务要求不新引依赖，见回报。
//
// 与 Phase 2 DownloadManager.jsx 的对齐：UI 期望的状态是 pending /
// downloading / completed / failed / stopped，外加 completed + verified:true
// 表示“已校验”。toDownloadManagerView(task) 做这层映射（queued→pending、
// paused→stopped、verified→completed + verified:true），Phase 4 直接用它
// 推给渲染进程；store 自身的状态名不改。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeJsonAtomic } = require('./atomic-json');

const STORE_FILE = 'download-tasks.json';
const STORE_VERSION = 1;

// 对外合法的状态转移。内部恢复（reclaimStale / load）不走这张表，见 _forceState。
const ALLOWED_TRANSITIONS = {
  queued: new Set(['downloading', 'paused']),
  downloading: new Set(['paused', 'completed', 'failed']),
  paused: new Set(['downloading']),
  completed: new Set(['verified']),
  failed: new Set(['queued']),
  verified: new Set([]),
};

const TERMINAL_STATES = new Set(['completed', 'failed', 'verified']);
// 仍在跑、复用时要去重的状态。
const ACTIVE_STATES = new Set(['queued', 'downloading', 'paused']);

// DownloadManager.jsx（Phase 2）期望的状态名。
const VIEW_STATUS = {
  queued: 'pending',
  downloading: 'downloading',
  paused: 'stopped',
  completed: 'completed',
  failed: 'failed',
  verified: 'completed',
};

const isValidState = state => Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, state);
const isFiniteNonNegative = value => Number.isFinite(value) && value >= 0;

function taskKey(seriesId, vidIndex) {
  return `${String(seriesId)}:${Number(vidIndex)}`;
}

function invalidTransition(task, to) {
  return Object.assign(
    new Error(`下载任务状态转移非法：${task.state} → ${to}（任务 ${task.id}）`),
    { code: 'INVALID_TRANSITION', taskId: task.id, from: task.state, to },
  );
}

function createDownloadTaskStore({
  userDataDir,
  fileName = STORE_FILE,
  maxConcurrent = 3,
  maxRetries = 3,
  // downloading 任务多久没心跳算超时，默认 120 秒。下载流本身有心跳
  // （reportProgress / heartbeat），长时间无心跳说明主进程已死或卡住。
  staleTimeoutMs = 120_000,
  // 进度更新是高频写：内存实时更新，落盘最多每秒一次；状态转移立即落盘。
  persistProgressMs = 1000,
  now = () => Date.now(),
} = {}) {
  if (typeof userDataDir !== 'string' || !userDataDir) {
    throw new Error('createDownloadTaskStore 需要 userDataDir（Electron app.getPath(\'userData\')）');
  }
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('maxConcurrent 必须是 ≥ 1 的整数');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('maxRetries 必须是非负整数');
  }

  const filePath = path.join(userDataDir, fileName);
  const listeners = new Set();
  let tasks = [];
  let loaded = false;
  let loadError = null;
  let lastPersistAt = 0;
  let dirty = false;

  function emit(type, task) {
    const snapshot = task ? { ...task } : null;
    for (const listener of listeners) {
      try { listener({ type, task: snapshot }); } catch (_) { /* 订阅者异常不影响 store */ }
    }
  }

  function persist({ force = false } = {}) {
    if (!force && !dirty) return;
    writeJsonAtomic(filePath, { version: STORE_VERSION, tasks });
    lastPersistAt = now();
    dirty = false;
  }

  // 进度类更新：先记脏，节流落盘；状态转移用 persist({ force: true }) 立即落盘。
  function persistSoon() {
    dirty = true;
    if (now() - lastPersistAt >= persistProgressMs) persist();
  }

  function findTask(id) {
    const task = tasks.find(candidate => candidate.id === id);
    if (!task) throw Object.assign(new Error(`下载任务不存在：${id}`), { code: 'TASK_NOT_FOUND', taskId: id });
    return task;
  }

  function activeDownloadCount() {
    return tasks.filter(task => task.state === 'downloading').length;
  }

  // 内部恢复专用：绕过对外转移表，只用于心跳超时回收与崩溃恢复。
  function forceState(task, state, { reason } = {}) {
    task.state = state;
    task.updatedAt = now();
    if (reason) task.error = reason;
    persist({ force: true });
    emit('state-changed', task);
    return task;
  }

  function applyTransition(task, to, { error, checksum, savePath, actualQuality } = {}) {
    const allowed = ALLOWED_TRANSITIONS[task.state];
    if (!allowed || !allowed.has(to)) throw invalidTransition(task, to);
    task.state = to;
    task.updatedAt = now();
    if (error !== undefined) task.error = error || null;
    if (checksum !== undefined) task.checksum = checksum || null;
    if (savePath !== undefined) task.savePath = savePath || null;
    if (actualQuality !== undefined) task.actualQuality = actualQuality || null;
    if (to === 'downloading') {
      task.startedAt = task.startedAt || now();
      task.lastHeartbeatAt = now();
      task.error = null;
    }
    if (to === 'completed' || to === 'failed' || to === 'verified') task.endedAt = now();
    if (to === 'queued' && task.state !== 'downloading') task.lastHeartbeatAt = null;
    persist({ force: true });
    emit('state-changed', task);
    return task;
  }

  const store = {
    filePath,
    get loaded() { return loaded; },
    get loadError() { return loadError; },

    // 读盘；崩溃恢复：上次残留的 downloading 一律回 queued（字节数保留，可续传）。
    // 文件损坏时把坏文件挪到一边（.corrupt-<时间戳>），从空表起步，不让一次坏盘
    // 拖垮整个下载模块。
    load() {
      let raw = null;
      try {
        raw = fs.readFileSync(filePath, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      let data = { version: STORE_VERSION, tasks: [] };
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || !Array.isArray(parsed.tasks)) throw new Error('任务表格式无效');
          data = parsed;
        } catch (error) {
          loadError = error;
          const corruptPath = `${filePath}.corrupt-${Date.now()}`;
          try { fs.renameSync(filePath, corruptPath); } catch (_) { /* 挪不动也继续用空表 */ }
          data = { version: STORE_VERSION, tasks: [] };
        }
      }
      tasks = data.tasks
        .filter(task => task && typeof task.id === 'string' && isValidState(task.state))
        .map(task => ({ ...task, progress: Math.min(100, Math.max(0, Number(task.progress) || 0)) }));
      loaded = true;
      let recovered = 0;
      for (const task of tasks) {
        if (task.state === 'downloading') {
          task.state = 'queued';
          task.updatedAt = now();
          task.lastHeartbeatAt = null;
          recovered++;
        }
      }
      if (recovered > 0 || loadError) persist({ force: true });
      return tasks.map(task => ({ ...task }));
    },

    listTasks(filter) {
      const all = tasks.map(task => ({ ...task }));
      if (typeof filter === 'function') return all.filter(filter);
      if (filter && typeof filter === 'object') {
        return all.filter(task => Object.entries(filter).every(([key, value]) => task[key] === value));
      }
      return all;
    },

    getTask(id) {
      const task = tasks.find(candidate => candidate.id === id);
      return task ? { ...task } : null;
    },

    // 同剧同集正在跑的任务（queued / downloading / paused）直接复用，不重复建。
    findActiveTask(seriesId, vidIndex) {
      const key = taskKey(seriesId, vidIndex);
      const task = tasks.find(candidate => candidate.key === key && ACTIVE_STATES.has(candidate.state));
      return task ? { ...task } : null;
    },

    createTask({ seriesId, vidIndex, title = '', seriesTitle = '', savePath = null, quality = 'auto' } = {}) {
      if (seriesId === undefined || seriesId === null || String(seriesId) === '') {
        throw new Error('createTask 需要 seriesId');
      }
      if (!Number.isSafeInteger(Number(vidIndex))) throw new Error('createTask 需要整数 vidIndex');
      const key = taskKey(seriesId, vidIndex);
      const active = tasks.find(task => task.key === key && ACTIVE_STATES.has(task.state));
      if (active) {
        throw Object.assign(new Error(`同剧同集已有运行中任务：${key}（${active.id}，${active.state}）`),
          { code: 'DUPLICATE_ACTIVE_TASK', taskId: active.id, key });
      }
      const timestamp = now();
      const task = {
        id: randomUUID(),
        key,
        seriesId: String(seriesId),
        vidIndex: Number(vidIndex),
        title: String(title || ''),
        seriesTitle: String(seriesTitle || ''),
        savePath: savePath ? String(savePath) : null,
        quality: String(quality || 'auto'),
        state: 'queued',
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        retries: 0,
        maxRetries,
        checksum: null,
        actualQuality: null,
        error: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastHeartbeatAt: null,
        startedAt: null,
        endedAt: null,
      };
      tasks.push(task);
      persist({ force: true });
      emit('task-created', task);
      return { ...task };
    },

    // 有运行中的就复用，没有才新建。逐集下载的唯一入口。
    getOrCreateTask(input) {
      const active = this.findActiveTask(input.seriesId, input.vidIndex);
      if (active) return active;
      return this.createTask(input);
    },

    activeDownloadCount,
    canStart() { return activeDownloadCount() < maxConcurrent; },

    // queued → downloading；槽位满了返回 null（不抛错、不排队）。
    tryStart(id) {
      const task = findTask(id);
      if (task.state !== 'queued' && task.state !== 'paused') throw invalidTransition(task, 'downloading');
      if (activeDownloadCount() >= maxConcurrent) return null;
      return { ...applyTransition(task, 'downloading') };
    },

    // 带期望状态的 CAS 转移：当前状态与 expected 不符时返回 false，不抛错。
    compareAndTransition(id, expectedState, to, options) {
      const task = findTask(id);
      if (task.state !== expectedState) return false;
      applyTransition(task, to, options);
      return true;
    },

    // 通用 CAS 转移：只允许 ALLOWED_TRANSITIONS 里的转移，否则抛 INVALID_TRANSITION。
    transitionTo(id, to, options) {
      const task = findTask(id);
      if (!isValidState(to)) throw new Error(`未知下载任务状态：${to}`);
      return { ...applyTransition(task, to, options) };
    },

    pauseTask(id) {
      return this.transitionTo(id, 'paused');
    },

    // paused → downloading；槽位满了返回 null，任务保持 paused。
    resumeTask(id) {
      return this.tryStart(id);
    },

    // failed → queued；重试计数 +1，超上限抛 MAX_RETRIES_EXCEEDED。
    retryTask(id) {
      const task = findTask(id);
      if (task.state !== 'failed') throw invalidTransition(task, 'queued');
      if (task.retries >= task.maxRetries) {
        throw Object.assign(new Error(`任务已达重试上限（${task.maxRetries} 次）：${id}`),
          { code: 'MAX_RETRIES_EXCEEDED', taskId: id, retries: task.retries });
      }
      task.retries += 1;
      task.error = null;
      task.endedAt = null;
      const result = applyTransition(task, 'queued');
      emit('task-retried', task);
      return { ...result };
    },

    completeTask(id, { checksum = null, savePath, actualQuality } = {}) {
      const task = findTask(id);
      const result = applyTransition(task, 'completed', { checksum, savePath, actualQuality });
      task.progress = 100;
      if (Number.isFinite(task.totalBytes) && task.totalBytes > 0) {
        task.downloadedBytes = task.totalBytes;
      }
      persist({ force: true });
      return { ...task };
    },

    failTask(id, error) {
      const message = error instanceof Error ? error.message : String(error || '下载失败');
      return this.transitionTo(id, 'failed', { error: message });
    },

    // completed → verified：打包前逐集校验通过后调用。checksum 须是 sha256（64 位 hex）。
    verifyTask(id, { checksum = null, actualQuality } = {}) {
      if (checksum !== null && !/^[0-9a-f]{64}$/i.test(String(checksum))) {
        throw new Error('verifyTask 的 checksum 必须是 sha256（64 位十六进制）');
      }
      return this.transitionTo(id, 'verified', { checksum, actualQuality });
    },

    // 只有 downloading 能上报进度；进度 0–100 钳制，字节数只增不减（回退的写忽略）。
    reportProgress(id, downloadedBytes, totalBytes) {
      const task = findTask(id);
      if (task.state !== 'downloading') {
        throw Object.assign(new Error(`只有下载中的任务能更新进度（当前 ${task.state}）：${id}`),
          { code: 'INVALID_STATE', taskId: id, state: task.state });
      }
      if (!isFiniteNonNegative(downloadedBytes)) throw new Error('downloadedBytes 必须是非负数');
      if (totalBytes !== undefined && totalBytes !== null && !isFiniteNonNegative(totalBytes)) {
        throw new Error('totalBytes 必须是非负数');
      }
      task.downloadedBytes = Math.max(task.downloadedBytes, Math.floor(downloadedBytes));
      if (totalBytes !== undefined && totalBytes !== null) task.totalBytes = Math.floor(totalBytes);
      task.progress = task.totalBytes > 0
        ? Math.min(99, Math.floor(task.downloadedBytes / task.totalBytes * 100))
        : 0;
      task.lastHeartbeatAt = now();
      task.updatedAt = now();
      persistSoon();
      emit('progress', task);
      return { ...task };
    },

    heartbeat(id) {
      const task = findTask(id);
      if (task.state !== 'downloading') return null;
      task.lastHeartbeatAt = now();
      persistSoon();
      return { ...task };
    },

    // 断点续传起点：queued / paused 且有已下载字节时返回字节数，否则 0。
    getResumeOffset(id) {
      const task = findTask(id);
      if (!['queued', 'paused'].includes(task.state)) return 0;
      return Math.max(0, Number(task.downloadedBytes) || 0);
    },

    // 心跳超时回收：downloading 超过 staleTimeoutMs 没心跳 → 回 queued，
    // 字节数保留，下次由 pump 重新拿槽位续传。返回被回收的任务。
    reclaimStale(referenceNow = now()) {
      const reclaimed = [];
      for (const task of tasks) {
        if (task.state !== 'downloading') continue;
        const lastBeat = Number(task.lastHeartbeatAt) || task.updatedAt;
        if (referenceNow - lastBeat > staleTimeoutMs) {
          forceState(task, 'queued', { reason: '下载心跳超时，已回收等待重试' });
          reclaimed.push({ ...task });
        }
      }
      return reclaimed;
    },

    // 取消：运行中任务直接从表中移除（不是状态转移）；终态任务用 removeTask。
    cancelTask(id) {
      const index = tasks.findIndex(task => task.id === id);
      if (index === -1) return null;
      const task = tasks[index];
      if (!ACTIVE_STATES.has(task.state)) {
        throw Object.assign(new Error(`只有运行中的任务能取消（当前 ${task.state}）：${id}`),
          { code: 'INVALID_STATE', taskId: id, state: task.state });
      }
      tasks.splice(index, 1);
      persist({ force: true });
      emit('task-cancelled', task);
      return { ...task };
    },

    removeTask(id) {
      const index = tasks.findIndex(task => task.id === id);
      if (index === -1) return null;
      const [task] = tasks.splice(index, 1);
      persist({ force: true });
      emit('task-removed', task);
      return { ...task };
    },

    // 清理终态旧任务：completed / failed / verified 且 endedAt 早于 maxAgeMs 之前。
    pruneTerminalTasks({ maxAgeMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
      const cutoff = now() - maxAgeMs;
      const kept = [];
      let pruned = 0;
      for (const task of tasks) {
        if (TERMINAL_STATES.has(task.state) && Number(task.endedAt) < cutoff) pruned++;
        else kept.push(task);
      }
      if (pruned > 0) {
        tasks = kept;
        persist({ force: true });
        emit('tasks-pruned', null);
      }
      return pruned;
    },

    // Phase 2 DownloadManager.jsx 期望的形状：status 用 pending/downloading/
    // completed/failed/stopped；已校验是 completed + verified:true。
    toDownloadManagerView(task) {
      // 传任务对象时以 id 重新读库内最新记录为准，不用调用方手里可能过期的快照；
      // 传字符串 id 时直接查库；库里没有才用传入的对象本身。
      let source = null;
      if (task && typeof task === 'object' && task.id) {
        source = tasks.find(candidate => candidate.id === task.id) || task;
      } else {
        source = findTask(task);
      }
      return {
        id: source.id,
        status: VIEW_STATUS[source.state] || source.state,
        verified: source.state === 'verified',
        progress: source.progress,
        title: source.title || source.seriesTitle || '',
        savePath: source.savePath,
        error: source.error,
        startTime: source.createdAt,
        endTime: source.endedAt,
        hongguoInfo: {
          series_id: source.seriesId,
          vid_index: source.vidIndex,
          series_title: source.seriesTitle,
        },
      };
    },

    // 订阅变化：listener({ type, task })；type 见各处 emit：
    // task-created / state-changed / progress / task-retried /
    // task-cancelled / task-removed / tasks-pruned。返回取消订阅函数。
    onChange(listener) {
      if (typeof listener !== 'function') throw new Error('onChange 需要函数');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // 立即落盘（进程退出前、测试里用）。
    flush() { persist({ force: true }); },
  };

  return store;
}

module.exports = {
  createDownloadTaskStore,
  STORE_FILE,
  STORE_VERSION,
  ALLOWED_TRANSITIONS,
  TASK_STATES: Object.keys(ALLOWED_TRANSITIONS),
};
