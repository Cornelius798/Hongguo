// [AppRequest] 诊断日志（v3.0 Phase 1，1-1）验收测试。
// 覆盖：字段齐全、outcome 五档分类、隐私边界、写盘与轮转、开关关闭后不写盘、
// requestJson 包裹后返回值与错误语义无回归、设备会话摘要。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const nativeDir = path.join(__dirname, '../src/native');
const appRequestLog = require(path.join(nativeDir, 'app-request-log'));
const playbackDevicePath = path.join(nativeDir, 'playback-device');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEST_URL = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/v1/';
const DEVICE_URL = `${TEST_URL}?device_id=7000000000000000001&iid=7000000000000000002&cdid=00000000-0000-4000-8000-000000000003`;

function tempDir(prefix = 'app-request-log-') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 测试收尾失败不影响断言 */ }
}

function localDateText(offsetDays = 0) {
    const date = new Date();
    date.setDate(date.getDate() + offsetDays);
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function readLogEntries(dir) {
    const file = path.join(dir, 'logs', `app-request-${localDateText()}.log`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
        const marker = ' [AppRequest] ';
        const index = line.indexOf(marker);
        assert.ok(index > 0, `日志行格式错误：${line.slice(0, 80)}`);
        const timestamp = line.slice(0, index);
        assert.ok(!Number.isNaN(Date.parse(timestamp)), `日志行时间戳无法解析：${timestamp}`);
        return JSON.parse(line.slice(index + marker.length));
    });
}

function readLogRaw(dir) {
    const file = path.join(dir, 'logs', `app-request-${localDateText()}.log`);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function freshPlaybackDevice() {
    delete require.cache[playbackDevicePath];
    delete require.cache[path.join(nativeDir, 'request-signal.js')];
    return require(playbackDevicePath);
}

// 与 check-app-source.cjs 同款 vm 夹具，只 stub axios 与少量模块；
// './app-request-log' 与 './playback-device' 返回真实模块，验证包裹行为。
function appSourceFixture({ userDataDir, axiosImpl }) {
    const calls = [];
    const axios = async config => {
        calls.push(config);
        return axiosImpl(config);
    };
    const context = {
        Buffer, URL, URLSearchParams, AbortSignal, AbortController, process,
        module: { exports: {} },
        require: name => {
            if (name === 'axios') return axios;
            if (name === './app-request-log') return appRequestLog;
            if (name === './playback-device') return require(playbackDevicePath);
            if (name === './sdk-playback') return { resolveSdkPlayback: async () => null };
            if (name.startsWith('./')) return require(path.join(nativeDir, name));
            if (name.startsWith('node:')) return require(name);
            throw new Error(`Unexpected dependency: ${name}`);
        },
    };
    vm.runInNewContext(fs.readFileSync(path.join(nativeDir, 'app-source.js'), 'utf8'), context);
    appRequestLog.configure({ userDataDir, enabled: true });
    return { requestJson: context.module.exports.requestJson, calls };
}

const checks = [
    ['日志行字段齐全：request_id/host/path/method/耗时/状态/业务码/字节数/logid/outcome', async () => {
        const dir = tempDir();
        try {
            appRequestLog.configure({ userDataDir: dir, enabled: true });
            const context = appRequestLog.createRequestContext({
                requestId: '11111111-2222-3333-4444-555555555555',
                url: 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/v1/?device_id=1&x-medusa=secret',
                method: 'POST', headers: { 'User-Agent': 'test' }, diagnostics: { playback_id: '11', vid: '11' },
            });
            assert.equal(appRequestLog.logRequest(context, {
                status: 200, businessCode: 0, responseBytes: 1234, elapsed_ms: 42, outcome: 'ok',
                headers: { 'x-tt-logid': 'abc123', 'retry-after': '5', 'content-type': 'application/json' },
            }), true);
            const entries = readLogEntries(dir);
            assert.equal(entries.length, 1);
            const entry = entries[0];
            assert.equal(entry.request_id, '11111111-2222-3333-4444-555555555555');
            assert.equal(entry.host, 'api5-normal-sinfonlineb.fqnovel.com');
            assert.equal(entry.path, '/novel/player/multi_video_model/v1/');
            assert.equal(entry.method, 'POST');
            assert.equal(entry.elapsed_ms, 42);
            assert.equal(entry.status, 200);
            assert.equal(entry.business_code, 0);
            assert.equal(entry.response_bytes, 1234);
            assert.equal(entry.logid, 'abc123');
            assert.equal(entry.retry_after, '5');
            assert.equal(entry.content_type, 'application/json');
            assert.equal(entry.outcome, 'ok');
            assert.equal(entry.playback_id, '11');
            assert.equal(entry.vid, '11');
            assert.deepEqual(entry.sent_cookie_names, []);
            assert.equal(entry.sent_cookie_count, 0);
            // query 不进日志：设备 id 与签名参数不得出现在行里。
            assert.ok(!readLogRaw(dir).includes('x-medusa'), 'query 不得进日志');
            assert.ok(!readLogRaw(dir).includes('device_id'), 'query 不得进日志');
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['outcome 五档分类：ok / EMPTY_RESPONSE / BUSINESS_REJECTED / HTTP_xxx / 网络错误码', async () => {
        const classify = appRequestLog.classifyOutcome;
        assert.equal(classify({ status: 200, businessCode: 0 }), 'ok');
        assert.equal(classify({ status: 200, businessCode: null }), 'ok');
        assert.equal(classify({ status: 200, bodyEmpty: true }), 'EMPTY_RESPONSE');
        assert.equal(classify({ status: 200, businessCode: 110001 }), 'BUSINESS_REJECTED');
        assert.equal(classify({ status: 403 }), 'HTTP_403');
        assert.equal(classify({ status: 429 }), 'HTTP_429');
        for (const code of ['ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET',
            'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_CANCELED']) {
            assert.equal(classify({ error: { code } }), code, code);
        }
        assert.equal(classify({ error: { code: 'ESOMETHINGELSE' } }), 'ERR_NETWORK');
        assert.equal(classify({ error: { status: 500 } }), 'HTTP_500');
        assert.equal(classify({ error: {} }), 'ERR_NETWORK');
    }],
    ['隐私边界：不记 Cookie 值、签名、响应正文；敏感头截断；只记 Cookie 名', async () => {
        const dir = tempDir();
        try {
            appRequestLog.configure({ userDataDir: dir, enabled: true });
            const context = appRequestLog.createRequestContext({
                url: TEST_URL, method: 'POST',
                headers: {
                    Cookie: 'sessionid=SECRET-COOKIE-VALUE; foo=bar',
                    'x-medusa': 'SIGNATURE-SECRET',
                    'x-ss-stub': 'STUB-SECRET',
                    Authorization: 'Bearer TOKEN-SECRET',
                },
            });
            assert.ok(appRequestLog.logRequest(context, {
                status: 200, businessCode: 0, responseBytes: 99, outcome: 'ok',
                headers: { 'x-tt-logid': `L${'x'.repeat(200)}`, 'content-type': 'application/json' },
            }));
            const raw = readLogRaw(dir);
            for (const secret of ['SECRET-COOKIE-VALUE', 'SIGNATURE-SECRET', 'STUB-SECRET', 'TOKEN-SECRET']) {
                assert.ok(!raw.includes(secret), `日志不得出现敏感值：${secret}`);
            }
            assert.ok(!raw.includes('响应正文'), '日志不得出现响应正文');
            const [entry] = readLogEntries(dir);
            assert.deepEqual(entry.sent_cookie_names, ['sessionid', 'foo']);
            assert.equal(entry.sent_cookie_count, 2);
            assert.equal(entry.logid.length, 128, 'logid 截断 128 字符');
            assert.equal(entry.retry_after, null);
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['写盘与轮转：按日落盘、超 7 天的清理、7 天内的保留', async () => {
        const dir = tempDir();
        try {
            appRequestLog.configure({ userDataDir: dir, enabled: true });
            const logsDir = path.join(dir, 'logs');
            fs.mkdirSync(logsDir, { recursive: true });
            for (const offset of [-10, -8, -7, -6, -1]) {
                fs.writeFileSync(path.join(logsDir, `app-request-${localDateText(offset)}.log`), 'old\n');
            }
            fs.writeFileSync(path.join(logsDir, 'unrelated.log'), 'keep\n');
            const context = appRequestLog.createRequestContext({ url: TEST_URL });
            assert.equal(appRequestLog.logRequest(context, { status: 200, outcome: 'ok' }), true);
            assert.ok(fs.existsSync(path.join(logsDir, `app-request-${localDateText()}.log`)), '今日日志文件应存在');
            // logRequest 首次写盘会触发一次清理（每小时最多一次）。
            for (const offset of [-10, -8, -7]) {
                assert.ok(!fs.existsSync(path.join(logsDir, `app-request-${localDateText(offset)}.log`)), `${offset} 天前应被清理`);
            }
            for (const offset of [-6, -1]) {
                assert.ok(fs.existsSync(path.join(logsDir, `app-request-${localDateText(offset)}.log`)), `${offset} 天前应保留`);
            }
            assert.ok(fs.existsSync(path.join(logsDir, 'unrelated.log')), '非日志文件不得动');
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['开关关闭后不写盘：显式关闭与设置文件关闭都生效；写盘失败静默', async () => {
        const dir = tempDir();
        try {
            appRequestLog.configure({ userDataDir: dir, enabled: false });
            const context = appRequestLog.createRequestContext({ url: TEST_URL });
            assert.equal(appRequestLog.logRequest(context, { status: 200, outcome: 'ok' }), false);
            assert.ok(!fs.existsSync(path.join(dir, 'logs')), '开关关闭时不得建日志目录');
            // 设置文件里的开关同样生效（默认开；显式 false 关）。
            appRequestLog.resetConfiguration();
            appRequestLog.configure({ userDataDir: dir });
            fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ app_request_log_enabled: false }));
            assert.equal(appRequestLog.isEnabled(), false);
            assert.equal(appRequestLog.logRequest(context, { status: 200, outcome: 'ok' }), false);
            assert.ok(!fs.existsSync(path.join(dir, 'logs')), '设置关闭时不得写盘');
            fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ app_request_log_enabled: true }));
            fs.utimesSync(path.join(dir, 'data.json'), new Date(Date.now() + 2000), new Date(Date.now() + 2000));
            assert.equal(appRequestLog.isEnabled(), true);
            assert.equal(appRequestLog.logRequest(context, { status: 200, outcome: 'ok' }), true);
            // user-data 目录不可写时不抛错、不影响调用方。
            appRequestLog.configure({ userDataDir: path.join(dir, 'not-a-directory'), enabled: true });
            fs.writeFileSync(path.join(dir, 'not-a-directory'), 'x');
            assert.equal(appRequestLog.logRequest(context, { status: 200, outcome: 'ok' }), false);
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['设备会话摘要：计数递增、成功清零连败、失败 +1、取消不计、代际不匹配不记账', async () => {
        const device = freshPlaybackDevice();
        assert.equal(device.beginDeviceRequest('https://example.com/no-ids'), null);
        assert.equal(device.beginDeviceRequest(DEVICE_URL).request_count, 1);
        const second = device.beginDeviceRequest(DEVICE_URL);
        assert.equal(second.request_count, 2);
        assert.ok(second.idle_before_request_ms !== null && second.idle_before_request_ms >= 0);
        assert.ok(second.device_age_ms >= 0);
        let summary = device.recordDeviceResponse('ok');
        assert.equal(summary.consecutive_failures, 0);
        assert.ok(summary.last_success_at);
        assert.equal(summary.last_error, null);
        summary = device.recordDeviceResponse('HTTP_403');
        assert.equal(summary.consecutive_failures, 1);
        assert.equal(summary.last_error, 'HTTP_403');
        assert.ok(summary.last_failure_at);
        summary = device.recordDeviceResponse('ERR_CANCELED', { cancelled: true });
        assert.equal(summary.consecutive_failures, 1, '取消不计入连败');
        summary = device.recordDeviceResponse('ok');
        assert.equal(summary.consecutive_failures, 0, '成功清零连败');
        assert.equal(summary.last_error, null);
        // 换设备：旧会话清零，计数从 1 起。
        const other = device.beginDeviceRequest(`${TEST_URL}?device_id=7000000000000000009&iid=7000000000000000008&cdid=00000000-0000-4000-8000-000000000007`);
        assert.equal(other.request_count, 1);
        assert.notEqual(other.device_key, summary.device_key);
    }],
    ['requestJson 包裹无回归：成功返回值不变、业务码照常返回、日志 outcome 正确', async () => {
        const dir = tempDir();
        try {
            const { requestJson } = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => ({ status: 200, headers: { 'x-tt-logid': 'ok-logid' }, data: JSON.stringify({ Code: 0, data: { a: 1 } }) }),
            });
            const result = await requestJson(TEST_URL, { method: 'GET' }, Date.now() + 5000, undefined);
            // vm 里的 JSON.parse 产物原型属于 vm realm，deepStrictEqual 会误判，改按字段断言。
            assert.equal(result.Code, 0);
            assert.equal(result.data.a, 1);
            let entries = readLogEntries(dir);
            assert.equal(entries.length, 1);
            assert.equal(entries[0].outcome, 'ok');
            assert.equal(entries[0].business_code, 0);
            assert.equal(entries[0].status, 200);
            assert.equal(entries[0].logid, 'ok-logid');
            assert.match(entries[0].request_id, UUID_RE);
            assert.ok(entries[0].elapsed_ms >= 0);
            // 业务码非 0 时 requestJson 仍原样返回（由调用方判 BUSINESS_REJECTED）。
            const second = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => ({ status: 200, headers: {}, data: JSON.stringify({ code: 110001 }) }),
            });
            const rejected = await second.requestJson(TEST_URL, {}, Date.now() + 5000, undefined);
            assert.equal(rejected.code, 110001);
            entries = readLogEntries(dir);
            assert.equal(entries.length, 2);
            assert.equal(entries[1].outcome, 'BUSINESS_REJECTED');
            assert.equal(entries[1].business_code, 110001);
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['requestJson 包裹无回归：EMPTY_RESPONSE / HTTP_xxx / 网络错误码语义不变，错误挂 requestId/logid', async () => {
        const dir = tempDir();
        try {
            const empty = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => ({ status: 200, headers: { 'x-tt-logid': 'empty-logid-xyz' }, data: '' }),
            });
            await assert.rejects(empty.requestJson(TEST_URL, {}, Date.now() + 5000, undefined), error => {
                assert.equal(error.code, 'EMPTY_RESPONSE');
                assert.match(error.requestId, UUID_RE);
                assert.equal(error.logid, 'empty-logid-xyz');
                // logid 只作程序反查（非枚举属性），不得进入序列化后的错误对象。
                assert.ok(!JSON.stringify(error).includes('empty-logid-xyz'));
                return true;
            });
            let entries = readLogEntries(dir);
            assert.equal(entries.length, 1);
            assert.equal(entries[0].outcome, 'EMPTY_RESPONSE');
            assert.equal(entries[0].response_bytes, 0);
            assert.equal(entries[0].logid, 'empty-logid-xyz');

            const http = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => ({ status: 403, headers: {}, data: 'forbidden' }),
            });
            await assert.rejects(http.requestJson(TEST_URL, {}, Date.now() + 5000, undefined), error => {
                assert.equal(error.status, 403);
                assert.match(error.requestId, UUID_RE);
                return true;
            });
            entries = readLogEntries(dir);
            assert.equal(entries[1].outcome, 'HTTP_403');
            assert.equal(entries[1].status, 403);
            assert.equal(entries[1].response_bytes, Buffer.byteLength('forbidden'));

            const network = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => { const error = new Error('reset'); error.code = 'ECONNRESET'; throw error; },
            });
            await assert.rejects(network.requestJson(TEST_URL, {}, Date.now() + 5000, undefined), error => {
                assert.equal(error.code, 'ECONNRESET');
                assert.match(error.requestId, UUID_RE);
                return true;
            });
            entries = readLogEntries(dir);
            assert.equal(entries[2].outcome, 'ECONNRESET');

            const unknown = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => { const error = new Error('weird'); error.code = 'ESOMETHING'; throw error; },
            });
            await assert.rejects(unknown.requestJson(TEST_URL, {}, Date.now() + 5000, undefined), error => {
                assert.equal(error.code, 'ERR_NETWORK');
                return true;
            });
            entries = readLogEntries(dir);
            assert.equal(entries[3].outcome, 'ERR_NETWORK');
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['requestJson 取消单独区分 ERR_CANCELED，设备连败不计；diagnostics 透传且不进 axios 配置', async () => {
        const dir = tempDir();
        try {
            // 与 vm 夹具共用同一个 playback-device 实例（require 缓存），才能读到同一份会话统计。
            const device = require(playbackDevicePath);
            const fixture = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => ({ status: 200, headers: {}, data: JSON.stringify({ Code: 0 }) }),
            });
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(
                fixture.requestJson(DEVICE_URL, {}, Date.now() + 5000, controller.signal),
                error => error.code === 'ERR_CANCELED',
            );
            let entries = readLogEntries(dir);
            assert.equal(entries.length, 1);
            assert.equal(entries[0].outcome, 'ERR_CANCELED');
            // 取消不计入设备连败：先有一次失败再取消，连败应保持 1。
            const failing = appSourceFixture({ userDataDir: dir,
                axiosImpl: async () => ({ status: 500, headers: {}, data: 'err' }),
            });
            await assert.rejects(failing.requestJson(DEVICE_URL, {}, Date.now() + 5000, undefined));
            await assert.rejects(
                fixture.requestJson(DEVICE_URL, {}, Date.now() + 5000, controller.signal),
                error => error.code === 'ERR_CANCELED',
            );
            entries = readLogEntries(dir);
            assert.equal(entries[1].outcome, 'HTTP_500');
            assert.equal(entries[1].device_session.consecutive_failures, 1);
            assert.equal(entries[1].device_session.last_error, 'HTTP_500');
            assert.equal(entries[2].outcome, 'ERR_CANCELED');
            assert.equal(entries[2].device_key, entries[1].device_key);
            assert.equal(device.getDeviceSessionSummary().consecutive_failures, 1);

            // diagnostics：取流请求带 vid/playback_id；Cookie 只记名；字段不进 axios 配置。
            const diag = appSourceFixture({ userDataDir: dir,
                axiosImpl: async config => {
                    assert.equal(config.appRequestDiagnostics, undefined, '诊断字段不得进 axios 配置');
                    return { status: 200, headers: {}, data: JSON.stringify({ Code: 0 }) };
                },
            });
            await diag.requestJson(DEVICE_URL, {
                headers: { Cookie: 'sessionid=DO-NOT-LOG-ME; other=x' },
                appRequestDiagnostics: { playback_id: '11', vid: '11' },
            }, Date.now() + 5000, undefined);
            entries = readLogEntries(dir);
            const last = entries.at(-1);
            assert.equal(last.playback_id, '11');
            assert.equal(last.vid, '11');
            assert.deepEqual(last.sent_cookie_names, ['sessionid', 'other']);
            assert.ok(!readLogRaw(dir).includes('DO-NOT-LOG-ME'), 'Cookie 值不得进日志');
            assert.equal(diag.calls.at(-1).headers.Cookie, 'sessionid=DO-NOT-LOG-ME; other=x', '请求本身仍带 Cookie');
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['Settings 开关默认值：app_request_log_enabled 默认开（!== false 即启用）', async () => {
        const source = fs.readFileSync(path.join(__dirname, '../src/components/Settings.jsx'), 'utf8');
        assert.ok(source.includes('app_request_log_enabled'), 'Settings.jsx 应含诊断日志开关');
        assert.ok(source.includes("checked={settings.app_request_log_enabled !== false}"), '开关默认开');
        assert.ok(source.includes("'app_request_log_enabled'"), '开关应进保存白名单');
        assert.ok(source.includes('app-request-'), '设置页应显示日志文件路径');
        assert.ok(source.includes('openAppRequestLog'), '设置页应有查看入口');
    }],
    ['今日日志汇总 getTodayLogSummary：只计数、不读正文', async () => {
        const dir = tempDir();
        try {
            appRequestLog.configure({ userDataDir: dir, enabled: true });
            const file = path.join(dir, 'logs', `app-request-${localDateText()}.log`);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const lines = [
                { outcome: 'ok' },
                { outcome: 'ok' },
                { outcome: 'EMPTY_RESPONSE' },
                { outcome: 'BUSINESS_REJECTED' },
                { outcome: 'HTTP_403' },
                { outcome: 'ECONNRESET' },
                'not-json',
            ].map(entry => typeof entry === 'string'
                ? entry
                : `${new Date().toISOString()} [AppRequest] ${JSON.stringify(entry)}`).join('\n');
            fs.writeFileSync(file, `${lines}\n`, 'utf8');
            const summary = appRequestLog.getTodayLogSummary();
            assert.equal(summary.exists, true);
            assert.equal(summary.total, 6, '坏行不计入总数');
            assert.equal(summary.ok, 2);
            assert.equal(summary.failed, 4);
            assert.equal(summary.empty, 1);
            assert.equal(summary.business, 1);
            assert.equal(summary.http, 1);
            assert.equal(summary.network, 1);
            assert.equal(summary.lastFailure.outcome, 'ECONNRESET');
            fs.rmSync(file);
            assert.equal(appRequestLog.getTodayLogSummary().exists, false, '无今日日志时 exists 为 false');
        } finally {
            appRequestLog.resetConfiguration();
            cleanupDir(dir);
        }
    }],
    ['播放诊断分组：分项记账 + 脱敏报告导出接线', async () => {
        const source = fs.readFileSync(path.join(__dirname, '../src/components/Settings.jsx'), 'utf8');
        assert.ok(source.includes("id: 'diagnostics'"), '播放诊断应为独立分组');
        assert.ok(source.includes('分项记账'), '诊断分组应有分项记账行');
        assert.ok(source.includes('getAppRequestLogSummary'), '诊断分组应读今日日志汇总');
        assert.ok(source.includes('exportAppRequestLog'), '诊断分组应有脱敏报告导出');
        assert.ok(source.includes('导出脱敏报告'), '导出按钮应可见');
        const order = ['appearance', 'playback', 'storage', 'sources', 'history', 'diagnostics', 'about']
            .map(id => source.indexOf(`id: '${id}'`));
        assert.ok(order.every(index => index >= 0), '七组锚点应齐全');
        assert.deepEqual([...order].sort((a, b) => a - b), order, '分组顺序应为 外观/播放/存储/取源与协议/观看记录/播放诊断/关于');
        const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
        assert.ok(main.includes("ipcMain.handle('get-app-request-log-summary'"), '主进程应提供日志汇总 IPC');
        assert.ok(main.includes("ipcMain.handle('export-app-request-log'"), '主进程应提供日志导出 IPC');
        const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
        assert.ok(preload.includes('getAppRequestLogSummary'), 'preload 应暴露日志汇总');
        assert.ok(preload.includes('exportAppRequestLog'), 'preload 应暴露日志导出');
    }],
];

(async () => {
    let failed = 0;
    for (const [name, run] of checks) {
        try { await run(); console.log(`PASS ${name}`); }
        catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`); }
    }
    console.log(`${checks.length - failed}/${checks.length} passed; Node ${process.versions.node}`);
    process.exitCode = failed ? 1 : 0;
})();
