// browse-categories-contract.test.cjs — 分类契约回归测试（1.0.1 真机启动即崩）。
//
// 根因：适配器 browseCategories() 只返回 {id, label}，渲染层 Browse.jsx
// 分类 tab 只认 c.slug（key/active/switchCategory/startsWith 全靠它），
// 首屏分类一到就 `c.slug.startsWith` 抛 TypeError，整页崩进 ErrorBoundary。
// 契约：browseCategories() 返回的每一项必须有非空字符串 slug；
// 渲染层那行 filter 表达式在返回结果上不抛错。
// 另测 logRendererError 落盘（ErrorBoundary 的 componentDidCatch 走它）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAdapter } = require('../adapter/yuchen-api');

function mockAdapter({ userDataDir } = {}) {
  const dir = userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-test-'));
  const mockApp = {
    getVersion: () => '1.0.2',
    getPath: (name) => (name === 'userData' ? dir : os.tmpdir()),
    platform: 'win32',
    arch: 'x64',
  };
  const mockStore = { getSettings: () => ({}), saveSettings: () => {} };
  const mockService = { call: async () => ({ ok: false, error: 'mock' }), setShellActions: () => {} };
  const adapter = createAdapter({ app: mockApp, store: mockStore, service: mockService, getWindow: () => null });
  return { adapter, dir };
}

test('browseCategories：每一项都有非空字符串 slug（渲染层契约）', async () => {
  const { adapter } = mockAdapter();
  const list = await adapter.handlers.browseCategories();
  assert.ok(Array.isArray(list) && list.length > 0, '应返回非空分类列表');
  for (const item of list) {
    assert.equal(typeof item.slug, 'string', `分类 ${JSON.stringify(item)} 缺 slug`);
    assert.ok(item.slug.length > 0, 'slug 不能为空');
    assert.equal(typeof item.label, 'string');
    assert.ok(item.label.length > 0);
  }
  // slug 与 id 一致（分类 id 即 slug，渲染层用 slug 做 key 与切换）。
  assert.ok(list.every((item) => item.slug === item.id));
});

test('Browse 分类 tab 的 filter 表达式在返回结果上不抛错', async () => {
  const { adapter } = mockAdapter();
  const categories = await adapter.handlers.browseCategories();
  // 与 Browse.jsx 首屏渲染同一行表达式。
  for (const ranking of [false, true]) {
    const group = (categories.length ? categories : [{ slug: 'real-drama', label: '真人剧' }])
      .filter((c) => (c.slug || '').startsWith('hot-') === ranking);
    assert.ok(Array.isArray(group));
  }
  const hot = categories.filter((c) => (c.slug || '').startsWith('hot-'));
  const plain = categories.filter((c) => !(c.slug || '').startsWith('hot-'));
  assert.ok(hot.length > 0, '应有热播榜分类');
  assert.ok(plain.length > 0, '应有普通分类');
});

test('logRendererError：落盘到 userData/logs/crash-<日>.log', async () => {
  const { adapter, dir } = mockAdapter();
  const res = await adapter.handlers.logRendererError({
    message: 'TypeError: Cannot read properties of undefined',
    stack: 'at Browse (Browse.jsx:573:1)',
    componentStack: '\n    at Browse',
  });
  assert.equal(res.success, true);
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(dir, 'logs', `crash-${day}.log`);
  assert.ok(fs.existsSync(file), '日志文件应存在');
  const content = fs.readFileSync(file, 'utf8');
  assert.ok(content.includes('renderer-ui-error'));
  assert.ok(content.includes('Cannot read properties of undefined'));
  assert.ok(content.includes('Browse.jsx:573'));
});
