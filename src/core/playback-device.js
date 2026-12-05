// SPDX-License-Identifier: GPL-3.0-only
// ttEncrypt and registration fields adapted from tsukiyo-zero/hongguoTV,
// commit 388931852ddc614db8b00775a3dc54c5ede6307f,
// kotlin-tv/core/src/main/kotlin/com/hongguotv/core/DeviceRegister.kt
// (itself adapted from charlie901208/HGTV feat/phone-login, GPL-3.0-only).
// Changes: fixed anonymous phone profile; process-only identity; no cookies or tokens.
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { abortError, throwIfAborted, boundedSignal, networkFailure, withAbort, createAbortController } = require('./request-signal');

const REGISTER_URL = 'https://log5-applog-lf.fqnovel.com/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1';
const KDF_SALT = Buffer.from('4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58', 'hex');
let registration;
let registrationState = null;
let retryAfter = 0;
let registrationRetryAfter = 0;
let lastRegistrationFailure;
let lastNetworkFailure;

function responseId(response, name) {
    const preferred = response?.[`${name}_str`];
    const value = preferred === undefined || preferred === null || preferred === '' ? response?.[name] : preferred;
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
    return typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value) ? value : '';
}

async function registerPlaybackDevice(requestJson, { signal } = {}) {
    throwIfAborted(signal);
    if (Date.now() < registrationRetryAfter) throw Object.assign(new Error('匿名播放设备注册失败，请检查网络，10 秒后重试'), {
        code: 'DEVICE_REGISTRATION_FAILED', registrationFailure: lastRegistrationFailure,
        ...(lastNetworkFailure ? { networkFailure: lastNetworkFailure } : {}),
    });
    const request = boundedSignal(signal, 8000);
    try {
            throwIfAborted(request.signal);
            const now = Date.now();
            const cdid = crypto.randomUUID();
            const header = {
                display_name: '红果免费短剧', update_version_code: 73932, manifest_version_code: 73932,
                app_version_minor: '7.3.9.32', aid: 8662, channel: 'update_64', package: 'com.phoenix.read',
                app_version: '7.3.9.32', version_code: 73932, sdk_version: '3.7.0-rc.34-fanqie-xiaoshuo',
                sdk_target_version: 29, git_hash: '3a88f4e', os: 'Android', os_version: '16', os_api: 36,
                device_model: '25053RT47C', device_brand: 'Redmi', device_manufacturer: 'Redmi',
                cpu_abi: 'arm64-v8a', release_build: 'b5e187f', density_dpi: 520, display_density: 'mdpi',
                resolution: '1280x2772', language: 'zh', timezone: 8, access: 'wifi', not_request_sender: 0,
                carrier: 'CHINA MOBILE', mcc_mnc: '46000', rom: 'eng.root.20231116.160340',
                rom_version: 'W528JS release-keys', cdid,
                sig_hash: '56a962410c494bbaf0b58dba20cae56f', openudid: crypto.randomBytes(8).toString('hex'),
                clientudid: crypto.randomUUID(), ipv6_list: [], region: 'CN', tz_name: 'Asia/Shanghai',
                tz_offset: 28800, sim_region: 'cn', sim_serial_number: [], oaid_may_support: false,
                req_id: crypto.randomUUID(), device_platform: 'android',
                custom: { account_region_src: 'fallback', account_region: 'cn', host_bit: 64, dragon_device_type: 'phone' }, pre_installed_channel: '',
                apk_first_install_time: now, is_system_app: 0, sdk_flavor: 'china', guest_mode: 0,
            };
            const compressed = gzipSync(Buffer.from(JSON.stringify({ magic_tag: 'ss_app_log', header, _gen_time: now })));
            const random = crypto.randomBytes(32);
            const derived = crypto.createHash('sha512').update(Buffer.concat([
                crypto.createHash('sha512').update(random).digest(), KDF_SALT,
            ])).digest();
            const cipher = crypto.createCipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32));
            const plaintext = Buffer.concat([crypto.createHash('sha512').update(compressed).digest(), compressed]);
            const data = Buffer.concat([Buffer.from('746305100000', 'hex'), random, cipher.update(plaintext), cipher.final()]);
            const response = await requestJson(REGISTER_URL, {
                method: 'POST',
                headers: {
                    'User-Agent': 'com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)',
                    Accept: 'application/json', 'Content-Type': 'application/octet-stream;tt-data=a',
                    'log-encode-type': 'gzip', 'x-ss-dp': '8662', 'x-ss-req-ticket': String(now),
                    'x-vc-bdturing-sdk-version': '4.0.3.cn', lc: '101', 'sdk-version': '2',
                    'passport-sdk-version': '5051452', 'x-neptune': '-8|50:51:59:30:40:47:49:39',
                    'x-ss-stub': crypto.createHash('md5').update(data).digest('hex').toUpperCase(),
                },
                data,
            }, Date.now() + 8000, request.signal);
            throwIfAborted(request.signal);
            const device_id = responseId(response, 'device_id');
            const iid = responseId(response, 'install_id');
            if (Number(response?.code ?? response?.Code ?? 0) !== 0) throw Object.assign(new Error('Registration rejected'), { code: 'BUSINESS_REJECTED' });
            if (!device_id || !iid) throw Object.assign(new Error('Invalid registration'), { code: 'INVALID_RESPONSE' });
        registrationRetryAfter = 0;
        return Object.freeze({ device_id, iid, cdid });
    } catch (error) {
        if (request.signal.aborted) error = abortError(request.signal);
        if (error?.code === 'ERR_CANCELED') throw abortError();
        const status = Number(error?.status);
        const detail = networkFailure(error?.code);
        const registrationFailure = Number.isInteger(status) && status >= 300 && status <= 599 ? `HTTP_${status}`
            : ['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code) ? 'TIMEOUT'
            : detail || error?.code === 'ERR_NETWORK' ? 'NETWORK_ERROR'
            : ['EMPTY_RESPONSE', 'INVALID_RESPONSE', 'BUSINESS_REJECTED', 'SECURITY_BLOCKED'].includes(error?.code) ? error.code : 'UNKNOWN';
        registrationRetryAfter = Date.now() + 10000;
        lastRegistrationFailure = registrationFailure;
        lastNetworkFailure = registrationFailure === 'NETWORK_ERROR' ? detail : undefined;
        throw Object.assign(new Error('匿名播放设备注册失败，请检查网络，10 秒后重试'), {
            code: 'DEVICE_REGISTRATION_FAILED', registrationFailure,
            ...(lastNetworkFailure ? { networkFailure: lastNetworkFailure } : {}),
        });
    } finally {
        request.dispose();
    }
}

function getPlaybackDevice(requestJson, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (retryAfter && Date.now() >= retryAfter) {
        registration = undefined;
        registrationState = null;
        retryAfter = 0;
    }
    // Share one in-flight registration across callers; only abort the underlying request when every waiter cancels.
    if (!registration) {
        const controller = createAbortController();
        const state = { controller, waiters: 0, settled: false };
        registrationState = state;
        registration = Promise.resolve()
            .then(() => registerPlaybackDevice(requestJson, { signal: controller.signal }))
            .then(value => {
                state.settled = true;
                return value;
            }, error => {
                state.settled = true;
                if (registrationState === state) registrationState = null;
                if (error.code === 'ERR_CANCELED') registration = undefined;
                else retryAfter = Date.now() + 10000;
                throw error;
            });
    }
    const state = registrationState;
    if (!signal) {
        if (state && !state.settled) state.waiters++;
        return registration;
    }
    if (!state || state.settled) return withAbort(registration, signal);
    state.waiters++;
    let released = false;
    const releaseWaiter = aborted => {
        if (released) return;
        released = true;
        state.waiters = Math.max(0, state.waiters - 1);
        if (aborted && !state.settled && state.waiters === 0) state.controller.abort();
    };
    const onAbort = () => releaseWaiter(true);
    signal.addEventListener('abort', onAbort, { once: true });
    return withAbort(registration, signal).finally(() => {
        signal.removeEventListener('abort', onAbort);
        releaseWaiter(false);
    });
}

function resetPlaybackDevice() {
    registrationState?.controller?.abort();
    registration = undefined;
    registrationState = null;
    retryAfter = 0;
    registrationRetryAfter = 0;
    lastRegistrationFailure = undefined;
    lastNetworkFailure = undefined;
}

// ---- 每次签名换新随机设备身份（Phase 2，主通道 video_model 用）----
// 写死的设备指纹会被服务端静默拉黑（HTTP 200 + 0 字节空包，不报任何错误码，
// 外面看与“接口整体挂了”完全一样；调研报告 §0 第 3 条，miaoxiaohu 0.9.3 起
// 每次签名生成新的随机设备身份）。本函数只生成随机身份，不发网络、不注册：
// 生成的 device_id/iid 是未注册的随机值，服务端若只认注册身份会拒绝，
// 届时取流链按原有回退继续走注册身份的环（app/detail、legacy 等），
// 不会因为一次随机身份失败就整条链死掉。格式与服务端校验一致：
// device_id/iid 为 1–30 位十进制数字串（含一位非零数字），cdid 为 UUID。
function freshRandomIdentity() {
    const numericId = () => {
        // 19 位数字：首位 1–9 保证不以 0 开头且含非零数字，其余位随机。
        let text = String(1 + Math.floor(Math.random() * 9));
        for (let i = 1; i < 19; i++) text += String(Math.floor(Math.random() * 10));
        return text;
    };
    return Object.freeze({
        device_id: numericId(),
        iid: numericId(),
        cdid: crypto.randomUUID(),
    });
}

// ---- 设备会话统计（[AppRequest] 诊断日志 1-1 用）----
// 只读记账：不改注册/获取/重置行为。URL 里的 device_id/iid/cdid 与当前记账
// 设备不一致时不记账（防止旧设备响应覆盖新设备身份）；设备换代时旧会话清零。
// 日志里只记 device_key（设备 id 的 SHA-256 摘要前 16 位），不记原始设备 id。
let sessionDeviceKey = '';
let sessionFirstSeenAt = 0;
let sessionLastUsedAt = 0;
let sessionIdleBeforeRequestMs = null;
let sessionRequestCount = 0;
let sessionLastSuccessAt = 0;
let sessionLastFailureAt = 0;
let sessionConsecutiveFailures = 0;
let sessionLastError = '';

function deviceIdsFromUrl(value) {
    try {
        const query = new URL(value).searchParams;
        const device_id = query.get('device_id') || '';
        const iid = query.get('iid') || '';
        const cdid = query.get('cdid') || '';
        if (!device_id || !iid || !cdid) return null;
        return { device_id, iid, cdid };
    } catch (_) {
        return null;
    }
}

function deviceKeyForIds(ids) {
    return crypto.createHash('sha256')
        .update(`${ids.device_id}|${ids.iid}|${ids.cdid}`).digest('hex').slice(0, 16);
}

// 请求开始时调用：核对设备代际，更新请求计数与空闲时长，返回本次快照。
// 不带设备参数的请求（如设备注册本身）返回 null，不记账。
function beginDeviceRequest(url) {
    const ids = deviceIdsFromUrl(url);
    if (!ids) return null;
    const key = deviceKeyForIds(ids);
    const now = Date.now();
    if (key !== sessionDeviceKey) {
        sessionDeviceKey = key;
        sessionFirstSeenAt = now;
        sessionRequestCount = 0;
        sessionLastSuccessAt = 0;
        sessionLastFailureAt = 0;
        sessionConsecutiveFailures = 0;
        sessionLastError = '';
        sessionLastUsedAt = 0;
    }
    sessionIdleBeforeRequestMs = sessionLastUsedAt ? now - sessionLastUsedAt : null;
    sessionRequestCount += 1;
    sessionLastUsedAt = now;
    return {
        device_key: key,
        request_count: sessionRequestCount,
        idle_before_request_ms: sessionIdleBeforeRequestMs,
        device_age_ms: now - sessionFirstSeenAt,
    };
}

// 响应到达时调用：成功清零连败，失败 +1；取消不计入成败。
function recordDeviceResponse(outcome, { cancelled = false } = {}) {
    if (!sessionDeviceKey) return null;
    const now = Date.now();
    if (!cancelled) {
        if (outcome === 'ok') {
            sessionLastSuccessAt = now;
            sessionConsecutiveFailures = 0;
            sessionLastError = '';
        } else {
            sessionLastFailureAt = now;
            sessionConsecutiveFailures += 1;
            sessionLastError = String(outcome || 'ERR_NETWORK');
        }
    }
    return getDeviceSessionSummary();
}

function getDeviceSessionSummary() {
    if (!sessionDeviceKey) return null;
    return {
        device_key: sessionDeviceKey,
        request_count: sessionRequestCount,
        idle_before_request_ms: sessionIdleBeforeRequestMs,
        last_success_at: sessionLastSuccessAt ? new Date(sessionLastSuccessAt).toISOString() : null,
        last_failure_at: sessionLastFailureAt ? new Date(sessionLastFailureAt).toISOString() : null,
        consecutive_failures: sessionConsecutiveFailures,
        last_error: sessionLastError || null,
        device_age_ms: sessionFirstSeenAt ? Date.now() - sessionFirstSeenAt : null,
    };
}

module.exports = { getPlaybackDevice, registerPlaybackDevice, resetPlaybackDevice, freshRandomIdentity, beginDeviceRequest, recordDeviceResponse, getDeviceSessionSummary };
