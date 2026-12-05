// danmaku-send.js — 发弹幕（引擎侧）。
//
// 用户已定（见 docs/product-decisions.md）：发弹幕需登录；登录是扫码登录、
// 可选；发弹幕需登录但功能还没接进弹幕模块。本 phase 不做登录系统。
//
// 因此本模块的契约是：
//   1. 参数校验（文本/时间/颜色/位置）全部在本地做，非法直接返回错误；
//   2. 先查登录状态（由调用方注入 getLoginStatus；默认未登录——
//      account.status 目前是占位，账号 phase 接线后由 service 注入真实
//      状态提供方）；未登录时返回明确的 NOT_LOGGED_IN 错误，
//      绝不静默失败、绝不假装发出去了；
//   3. 已登录但没有注入 transport（真实发送通道）时，返回明确的
//      SEND_NOT_WIRED——发送端点与登录态传入方式（cookie/签名头）
//      须由账号 phase 实测确认，不在本 phase 凭空编一个端点；
//   4. 已登录且注入了 transport 时才真正发：transport 由账号 phase
//      提供（收到 { url, body, headers }，返回原始响应对象），
//      本模块只负责请求体形状与响应包络校验（code 0 为成功）。
//
// 返回形状与 danmaku.fetch 对齐：{ success, code, error, notice }，
// 任何失败都不抛异常（调用方按 code 分支：NOT_LOGGED_IN → 提示去登录）。
'use strict';

const { normalizeColor, MAX_TEXT_LEN, MAX_TIME_SECONDS } = require('./danmaku');

const NOT_LOGGED_IN = 'NOT_LOGGED_IN';
const SEND_NOT_WIRED = 'SEND_NOT_WIRED';
const SEND_INVALID = 'SEND_INVALID';
const SEND_FAILED = 'SEND_FAILED';

// 默认登录状态提供方：账号 phase 未接线前一律视为未登录。
// service.js 在账号 phase 接线后用 __setLoginStatusProvider 覆盖。
async function defaultLoginStatus() {
  return { loggedIn: false, reason: 'account phase 未接线' };
}

// 发弹幕请求体形状（与取弹幕同一 commentapi 族；端点待账号 phase 确认）：
// group_id = vid、group_type 30、comment_type 20 与取弹幕一致；
// offset_time 是弹幕在视频里的时间点（毫秒）；content.text 是文本。
function buildSendBody({ vid, text, timeSec, color }) {
  return {
    comment_source: 601,
    server_channel: 1000,
    group_id: vid,
    group_type: 30,
    comment_type: 20,
    offset_time: Math.round(timeSec * 1000),
    content: { text, color },
  };
}

/**
 * 发一条弹幕。
 * @param {object} options
 * @param {string} options.seriesId 剧集 ID（与 fetchDanmaku 同一口径）
 * @param {string} options.vid 本集视频 ID
 * @param {string} options.text 弹幕文本（1–200 字，超长/空白拒绝）
 * @param {number} [options.time] 视频内时间点（秒，默认 0）
 * @param {string} [options.color] 颜色（归一成 #RRGGBB，非法变白）
 * @param {string} [options.mode] scroll / top / bottom（默认 scroll；仅校验记录）
 * @param {Function} [options.getLoginStatus] () => Promise<{loggedIn:boolean}>，
 *   默认未登录；账号 phase 注入真实状态
 * @param {Function} [options.transport] 账号 phase 提供的发送通道：
 *   ({url, body, headers}) => Promise<{data}|{status, data}>；不提供即 SEND_NOT_WIRED
 * @param {string} [options.sendUrl] 发送端点（账号 phase 实测后传入；不传即 SEND_NOT_WIRED）
 * @returns {Promise<{success:boolean, code:string, error:string, notice:string, id?:string}>}
 */
async function sendDanmaku(options = {}) {
  const fail = (code, error) => ({ success: false, code, error, notice: error });
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return fail(SEND_INVALID, '发弹幕请求无效');
  }
  const seriesId = typeof options.seriesId === 'string' ? options.seriesId.trim() : '';
  const vid = typeof options.vid === 'string' ? options.vid.trim() : '';
  const text = typeof options.text === 'string' ? options.text.trim() : '';
  const timeSec = options.time === undefined ? 0 : Number(options.time);
  const mode = options.mode === undefined ? 'scroll' : String(options.mode);
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(vid)) {
    return fail(SEND_INVALID, '仅红果来源的剧集支持发弹幕');
  }
  if (!text || text.length > MAX_TEXT_LEN) {
    return fail(SEND_INVALID, `弹幕文本须为 1–${MAX_TEXT_LEN} 字`);
  }
  if (!Number.isFinite(timeSec) || timeSec < 0 || timeSec > MAX_TIME_SECONDS) {
    return fail(SEND_INVALID, '弹幕时间点无效');
  }
  if (!['scroll', 'top', 'bottom'].includes(mode)) {
    return fail(SEND_INVALID, '弹幕位置无效（scroll / top / bottom）');
  }
  const color = normalizeColor(options.color);

  const getLoginStatus = typeof options.getLoginStatus === 'function'
    ? options.getLoginStatus
    : defaultLoginStatus;
  let login;
  try {
    login = await getLoginStatus();
  } catch (_) {
    login = { loggedIn: false, reason: '登录状态读取失败' };
  }
  if (!login || login.loggedIn !== true) {
    return fail(NOT_LOGGED_IN, '发弹幕需先登录（扫码登录），登录后才能发送');
  }

  const transport = options.transport;
  const sendUrl = typeof options.sendUrl === 'string' ? options.sendUrl.trim() : '';
  if (typeof transport !== 'function' || !sendUrl) {
    return fail(SEND_NOT_WIRED, '发弹幕接口尚未接线（待账号 phase 确认发送端点与登录态传入方式）');
  }

  const body = buildSendBody({ vid, text, timeSec, color });
  let response;
  try {
    response = await transport({
      url: sendUrl,
      body,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      seriesId,
      vid,
    });
  } catch (error) {
    return fail(SEND_FAILED, '发弹幕请求失败，请稍后重试');
  }
  let payload = response?.data;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (_) { return fail(SEND_FAILED, '发弹幕接口返回了非 JSON 内容'); }
  }
  if (!payload || typeof payload !== 'object' || (payload.code !== 0 && payload.code !== '0')) {
    return fail(SEND_FAILED, '发弹幕被上游拒绝，请稍后重试');
  }
  const idRaw = payload?.data?.comment_id;
  return {
    success: true,
    code: 'OK',
    error: '',
    notice: '',
    id: typeof idRaw === 'string' ? idRaw : (Number.isFinite(idRaw) ? String(idRaw) : ''),
  };
}

module.exports = {
  sendDanmaku,
  buildSendBody,
  defaultLoginStatus,
  NOT_LOGGED_IN,
  SEND_NOT_WIRED,
  SEND_INVALID,
  SEND_FAILED,
};
