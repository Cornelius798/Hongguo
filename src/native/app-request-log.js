// SPDX-License-Identifier: GPL-3.0-only
/**
 * [AppRequest] 诊断日志（duanju-zero v3.0 Phase 1，1-1）。
 *
 * 设计借鉴 hongguo-open-player #113 的日志思路（字段清单、五档 outcome、
 * 设备会话摘要、日志行格式），代码为全新实现，不含上游代码。
 *
 * 落盘：user-data 目录下 logs/app-request-YYYY-MM-DD.log，按日轮转、保留 7 天
 * （今天 + 往前 6 天；更早的同名日志文件在写盘时顺带清理）。
 * 行格式：`<ISO 时间戳> [AppRequest] {JSON}`，一行一次 App API 请求。
 *
 * 隐私边界（硬性，测试断言覆盖）：
 * - 不记录 Cookie 值（只记 sent_cookie_names / sent_cookie_count）；
 * - 不记录签名值（x-medusa / x-argus / x-gorgon / x-ladon / x-ss-stub 等一律不记）；
 * - 不记录响应正文（只记 response_bytes 字节数与 business_code）；
 * - URL 只记 host + path，不记 query（query 里含设备 id 与签名参数）；
 * - 响应头只记 logid / retry-after / content-type，且做截断。
 *
 * 稳定性：写盘任何异常都只返回 false，绝不抛到调用方；日志开关关闭时不写盘。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LOG_FILE_PREFIX = 'app-request-';
const LOG_FILE_SUFFIX = '.log';
const LOG_DIR_NAME = 'logs';
const RETENTION_DAYS = 7;
const MAX_LOGID_LENGTH = 128;
const MAX_RETRY_AFTER_LENGTH = 64;
const MAX_CONTENT_TYPE_LENGTH = 128;
const SETTINGS_FILE = 'data.json';
const SETTINGS_KEY = 'app_request_log_enabled';

// 网络错误码原样直通；其余归一为 ERR_NETWORK；取消单独区分。
const NETWORK_ERROR_CODES = new Set([
    'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET',
    'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_CANCELED',
]);
const KNOWN_OUTCOMES = new Set(['SECURITY_BLOCKED', 'EMPTY_RESPONSE', 'INVALID_RESPONSE', 'BUSINESS_REJECTED']);

// 显式配置（测试与后续主进程接线用）；未配置时读 user-data 下的设置文件。
let configuredUserDataDir = '';
let configuredEnabled = null;
// 设置文件读取缓存：只在文件 mtime/size 变化时重读，避免每次请求都读盘。
let settingsCache = null;
let lastPruneAt = 0;

function configure({ userDataDir, enabled } = {}) {
    if (typeof userDataDir === 'string' && userDataDir.trim()) configuredUserDataDir = path.resolve(userDataDir.trim());
    if (typeof enabled === 'boolean') configuredEnabled = enabled;
    settingsCache = null;
}

function resetConfiguration() {
    configuredUserDataDir = '';
    configuredEnabled = null;
    settingsCache = null;
    lastPruneAt = 0;
}

function resolveUserDataDir() {
    if (configuredUserDataDir) return configuredUserDataDir;
    const envDir = String(process.env.APP_REQUEST_LOG_DIR || '').trim();
    if (envDir) return path.resolve(envDir);
    try {
        // 主进程内 Electron 提供 app.getPath('userData')；普通 Node 下 require('electron')
        // 只返回二进制路径字符串（无 .app），走到下面的空串分支。
        const electron = require('electron');
        const app = electron && electron.app;
        if (app && typeof app.getPath === 'function') {
            const dir = String(app.getPath('userData') || '').trim();
            if (dir) return dir;
        }
    } catch (_) { /* 非 Electron 环境：无 user-data 目录，日志静默关闭 */ }
    return '';
}

function readEnabledFromSettings() {
    const dir = resolveUserDataDir();
    if (!dir) return true; // 无目录可读时默认开（反正也写不了盘）
    const file = path.join(dir, SETTINGS_FILE);
    try {
        const stat = fs.statSync(file);
        if (settingsCache && settingsCache.mtimeMs === stat.mtimeMs && settingsCache.size === stat.size) {
            return settingsCache.value;
        }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const value = parsed?.[SETTINGS_KEY] !== false;
        settingsCache = { mtimeMs: stat.mtimeMs, size: stat.size, value };
        return value;
    } catch (_) {
        // 设置文件缺失/损坏：默认开，不丢诊断信息。
        return true;
    }
}

function isEnabled() {
    if (configuredEnabled !== null) return configuredEnabled;
    try {
        return readEnabledFromSettings();
    } catch (_) {
        return true;
    }
}

function truncateText(value, maxLength) {
    if (value === undefined || value === null) return null;
    const text = String(value);
    return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function headerValue(headers, name) {
    if (!headers || typeof headers !== 'object') return null;
    const key = Object.keys(headers).find(item => String(item).toLowerCase() === name);
    if (key === undefined) return null;
    const value = headers[key];
    return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
}

function cookieNamesFromHeaders(headers) {
    if (!headers || typeof headers !== 'object') return [];
    const key = Object.keys(headers).find(item => String(item).toLowerCase() === 'cookie');
    if (key === undefined) return [];
    const raw = headers[key];
    const values = Array.isArray(raw) ? raw : [raw];
    const names = [];
    for (const value of values) {
        for (const part of String(value ?? '').split(';')) {
            const name = part.split('=')[0].trim();
            if (name && !names.includes(name)) names.push(name);
        }
    }
    return names;
}

function pickBusinessCode(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const raw = parsed.Code ?? parsed.code ?? parsed.status_code;
    if (raw === undefined || raw === null || raw === '') return null;
    const code = Number(raw);
    return Number.isFinite(code) ? code : null;
}

/**
 * 五档 outcome 分类（与错误码同源）：
 * ok / EMPTY_RESPONSE / BUSINESS_REJECTED / HTTP_xxx / 网络错误码原样。
 * 另有两个 requestJson 层内的扩展值：SECURITY_BLOCKED（跳转被拒）、
 * INVALID_RESPONSE（200 但不是合法 JSON 对象），同样原样记录。
 */
function classifyOutcome(input = {}) {
    const { error } = input;
    if (error && typeof error === 'object') {
        const code = typeof error.code === 'string' ? error.code : '';
        if (code) {
            if (NETWORK_ERROR_CODES.has(code) || KNOWN_OUTCOMES.has(code)) return code;
            return 'ERR_NETWORK';
        }
        if (Number.isInteger(error.status)) return `HTTP_${error.status}`;
        return 'ERR_NETWORK';
    }
    const { status, bodyEmpty, businessCode } = input;
    if (status !== undefined && status !== null && status !== 200) return `HTTP_${status}`;
    if (bodyEmpty) return 'EMPTY_RESPONSE';
    if (Number.isFinite(businessCode) && businessCode !== 0) return 'BUSINESS_REJECTED';
    return 'ok';
}

function hostAndPath(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return { host: parsed.hostname, path: parsed.pathname };
    } catch (_) {
        return { host: null, path: null };
    }
}

function createRequestContext({ requestId, url, method, headers, diagnostics } = {}) {
    const { host, path: urlPath } = hostAndPath(url);
    const cookieNames = cookieNamesFromHeaders(headers);
    const context = {
        requestId: requestId || crypto.randomUUID(),
        startedAt: Date.now(),
        host,
        path: urlPath,
        method: typeof method === 'string' && method ? method.toUpperCase() : 'GET',
        sent_cookie_names: cookieNames,
        sent_cookie_count: cookieNames.length,
    };
    if (diagnostics && typeof diagnostics === 'object') {
        // 只取流请求带：调用方传入的 playback_id/vid，不含任何凭证。
        if (diagnostics.playback_id !== undefined) context.playback_id = String(diagnostics.playback_id);
        if (diagnostics.vid !== undefined) context.vid = String(diagnostics.vid);
    }
    return context;
}

function formatLocalDate(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function getLogDir() {
    const dir = resolveUserDataDir();
    return dir ? path.join(dir, LOG_DIR_NAME) : '';
}

function getLogFilePath(date = new Date()) {
    const dir = getLogDir();
    return dir ? path.join(dir, `${LOG_FILE_PREFIX}${formatLocalDate(date)}${LOG_FILE_SUFFIX}`) : '';
}

function pruneOldLogs(now = new Date()) {
    const dir = getLogDir();
    if (!dir) return 0;
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    cutoff.setDate(cutoff.getDate() - (RETENTION_DAYS - 1));
    const cutoffText = formatLocalDate(cutoff);
    let removed = 0;
    try {
        for (const name of fs.readdirSync(dir)) {
            if (!name.startsWith(LOG_FILE_PREFIX) || !name.endsWith(LOG_FILE_SUFFIX)) continue;
            const dateText = name.slice(LOG_FILE_PREFIX.length, -LOG_FILE_SUFFIX.length);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText) || dateText >= cutoffText) continue;
            try {
                fs.unlinkSync(path.join(dir, name));
                removed++;
            } catch (_) { /* 删不掉就留着，下次再试 */ }
        }
    } catch (_) { /* 日志目录不存在或不可读：无事可做 */ }
    return removed;
}

function buildEntry(context, result = {}) {
    if (!context || typeof context !== 'object') return null;
    const outcome = result.outcome || classifyOutcome(result);
    const failed = outcome !== 'ok';
    const headers = result.headers || null;
    const entry = {
        request_id: context.requestId,
        host: context.host,
        path: context.path,
        method: context.method,
        elapsed_ms: Number.isFinite(result.elapsed_ms)
            ? result.elapsed_ms
            : Date.now() - (context.startedAt || Date.now()),
        status: Number.isInteger(result.status) ? result.status : null,
        business_code: Number.isFinite(result.businessCode) ? result.businessCode : null,
        response_bytes: Number.isInteger(result.responseBytes) ? result.responseBytes : null,
        logid: truncateText(headerValue(headers, 'x-tt-logid'), MAX_LOGID_LENGTH),
        retry_after: truncateText(headerValue(headers, 'retry-after'), MAX_RETRY_AFTER_LENGTH),
        content_type: truncateText(headerValue(headers, 'content-type'), MAX_CONTENT_TYPE_LENGTH),
        outcome,
        sent_cookie_names: context.sent_cookie_names || [],
        sent_cookie_count: context.sent_cookie_count || 0,
    };
    if (context.playback_id !== undefined) entry.playback_id = context.playback_id;
    if (context.vid !== undefined) entry.vid = context.vid;
    const summary = result.deviceSummary || null;
    const begin = result.deviceBegin || null;
    if (summary && summary.device_key) {
        entry.device_key = summary.device_key;
        // 失败时附设备会话摘要：最近成功/失败时间、连续失败次数、请求计数。
        if (failed) {
            entry.device_session = {
                device_key: summary.device_key,
                request_count: summary.request_count ?? null,
                idle_before_request_ms: summary.idle_before_request_ms ?? null,
                last_success_at: summary.last_success_at ?? null,
                last_failure_at: summary.last_failure_at ?? null,
                consecutive_failures: summary.consecutive_failures ?? null,
                last_error: summary.last_error ?? null,
                device_age_ms: summary.device_age_ms ?? null,
            };
        }
    } else if (begin && begin.device_key) {
        entry.device_key = begin.device_key;
    }
    return entry;
}

/**
 * 写一条日志行。返回 true 表示已落盘，false 表示未写（开关关闭、无目录、
 * 写盘失败）。任何异常都不抛出。
 */
function writeEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    try {
        if (!isEnabled()) return false;
        const file = getLogFilePath();
        if (!file) return false;
        const line = `${new Date().toISOString()} [AppRequest] ${JSON.stringify(entry)}\n`;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, line, 'utf8');
        const now = Date.now();
        if (now - lastPruneAt > 60 * 60 * 1000) {
            lastPruneAt = now;
            pruneOldLogs();
        }
        return true;
    } catch (_) {
        return false;
    }
}

/** 组装并写一条日志行（requestJson 的唯一日志出口）。绝不抛出。 */
function logRequest(context, result = {}) {
    try {
        const entry = buildEntry(context, result);
        return writeEntry(entry);
    } catch (_) {
        return false;
    }
}

/**
 * 汇总今日 App 请求日志：只计数、不读正文以外的东西。
 * 日志行本身已脱敏（无 Cookie 值、签名与响应正文），汇总只返回分类计数：
 * ok / 空响应 / 业务拒绝 / HTTP 状态 / 其他网络错误 + 最近一次失败。
 * 文件不存在或不可读时返回 exists: false，绝不抛出。
 */
function getTodayLogSummary() {
    const empty = { exists: false, file: '', total: 0, ok: 0, failed: 0, empty: 0, business: 0, http: 0, network: 0, lastFailure: null };
    const file = getLogFilePath();
    if (!file) return empty;
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (_) {
        return { ...empty, file };
    }
    const byOutcome = {};
    let total = 0;
    let ok = 0;
    let lastFailure = null;
    for (const line of text.split('\n')) {
        const marker = ' [AppRequest] ';
        const index = line.indexOf(marker);
        if (index <= 0) continue;
        let entry;
        try {
            entry = JSON.parse(line.slice(index + marker.length));
        } catch (_) {
            continue;
        }
        const outcome = typeof entry?.outcome === 'string' && entry.outcome ? entry.outcome : 'unknown';
        total++;
        byOutcome[outcome] = (byOutcome[outcome] || 0) + 1;
        if (outcome === 'ok') ok++;
        else lastFailure = { outcome, at: line.slice(0, index) };
    }
    return {
        exists: true,
        file,
        total,
        ok,
        failed: total - ok,
        empty: byOutcome.EMPTY_RESPONSE || 0,
        business: byOutcome.BUSINESS_REJECTED || 0,
        http: Object.entries(byOutcome).reduce((sum, [key, count]) => (key.startsWith('HTTP_') ? sum + count : sum), 0),
        network: Object.entries(byOutcome).reduce((sum, [key, count]) => (key !== 'ok' && key !== 'EMPTY_RESPONSE' && key !== 'BUSINESS_REJECTED' && !key.startsWith('HTTP_') ? sum + count : sum), 0),
        lastFailure,
    };
}

module.exports = {
    LOG_FILE_PREFIX,
    RETENTION_DAYS,
    SETTINGS_KEY,
    configure,
    resetConfiguration,
    isEnabled,
    resolveUserDataDir,
    getLogDir,
    getLogFilePath,
    pruneOldLogs,
    classifyOutcome,
    pickBusinessCode,
    truncateText,
    headerValue,
    cookieNamesFromHeaders,
    createRequestContext,
    buildEntry,
    writeEntry,
    logRequest,
    getTodayLogSummary,
};
