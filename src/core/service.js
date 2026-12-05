// service.js — 核心服务骨架（Phase 0）。
// Action + JSON 驱动：渲染层经主进程 IPC 调 call(action, params)。
// 只做骨架通路，不实现业务。后续 phase 在此注册动作。
//
// 注册表设计（与 docs/parity-checklist.md §9 对齐，按命名空间扩展）：
//   core.*           服务本身            — core.ping（Phase 0 ✅）
//   cover.*           §3 封面            — cover.resolve（Phase 0 ✅ 纯函数部分）；cover.prefetch / cover.stats 待补
//   stream.*          §1 取流            — 待补
//   search.* / catalog.*  §2 内容        — 待补
//   library.*         §2 历史/收藏/续播  — 待补
//   account.*         §2 登录/同步       — 待补
//   danmaku.*         §4 弹幕            — 待补
//   download.*        §5 下载            — 待补
//   playback.*        §6 播放            — 待补
//   shell.*           §7 壳层            — 待补
//   observability.*   §8 可观测          — 待补
// 约定：动作名一律 `<命名空间>.<动词>`；未知动作返回 { ok:false }，不抛；
// 每个动作只收一个 JSON params 对象、只返回 JSON。Phase 0 只注册下面两个动作。
'use strict';

const { coverCandidates } = require('./cover-resolver');

const actions = new Map();

function register(action, handler) {
  if (typeof action !== 'string' || !action || typeof handler !== 'function') {
    throw new Error('service.register: action 与 handler 必填');
  }
  actions.set(action, handler);
}

async function call(action, params) {
  const handler = actions.get(action);
  if (!handler) return { ok: false, error: `unknown action: ${String(action)}` };
  try {
    const result = await handler(params || {});
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

function shutdown() {
  // Phase 0：核心服务无常驻后台资源（解密代理等按需启动、随用随停）。
}

register('core.ping', () => ({ status: 'ok', service: 'hongguo-core', version: '1.0.0' }));

// 调通 cover-resolver 的纯函数部分：给定封面原 URL，返回降级候选 URL 列表。
register('cover.resolve', ({ url, size } = {}) => ({
  url: typeof url === 'string' ? url : '',
  candidates: coverCandidates(typeof url === 'string' ? url : '', size || 'card'),
}));

module.exports = { call, register, shutdown, actions };
