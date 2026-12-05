// Isolated renderer checks: no network, installed app, user data or actual timers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const idle = { supported: true, reason: '', status: 'idle', version: null, percent: 0, error: '' };
const release = { version: '9.0', url: 'https://github.com/Cornelius798/duanju-zero/releases/tag/v9.0' };
function mount(api = {}, component = 'Settings', props = {}) {
  const slots = [], effects = [], cleanups = [], effectFns = [], events = new Map(), timers = new Map();
  let cursor = 0, tree, timerId = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useRef: initial => { const i = cursor++; return slots[i] ||= { current: initial }; },
    useEffect: (fn, deps) => { const i = cursor++; if (!slots[i] || deps.some((d, j) => !Object.is(d, slots[i][j]))) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); effectFns[i] = fn; cleanups[i] = fn(); }); } },
  };
  const defaults = { checkAppUpdate: async () => ({ enabled: true, release }), getAppUpdateState: async () => idle, getSettings: async () => ({ app_updates_enabled: true }) };
  const window = { electronAPI: new Proxy({ ...defaults, ...api }, { get: (o, k) => o[k] || (k.startsWith('on') ? cb => { events.set(k, cb); return () => events.delete(k); } : async () => ({ success: true })) }),
    addEventListener: (name, cb) => events.set(name, cb), removeEventListener: name => events.delete(name), dispatchEvent: event => events.get(event.type)?.(event) };
  const module = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(`${__dirname}/../src/components/${component}.jsx`, 'utf8'), { loader: 'jsx', format: 'cjs' }).code, {
    module, exports: module.exports, require: name => name === '../i18n' ? { t: require('../src/i18n/translator.mjs').formatMessage, useLanguage() {} } : name === 'react' ? react : name === './useDialogKeyboard' ? () => {}
      : name === './danmakuSource.mjs' ? { useDanmakuSource: () => 'official', writeDanmakuSource() {} } : {}, window, console,
    CustomEvent: class { constructor(type) { this.type = type; } },
    setInterval: fn => { timers.set(++timerId, fn); return timerId; }, clearInterval: id => timers.delete(id), setTimeout: () => 1, clearTimeout() {},
  });
  const render = () => { cursor = 0; tree = module.exports.default(props); effects.splice(0).forEach(fn => fn()); };
  const nodes = () => { const out = []; const walk = n => { if (!n || typeof n !== 'object') return; out.push(n); n.children?.forEach(walk); }; walk(tree); return out; };
  const textOf = n => typeof n === 'string' || typeof n === 'number' ? String(n) : n?.children?.map(textOf).join('') || '';
  const find = fn => nodes().find(fn);
  render();
  return { render, find, nodes, text: () => textOf(tree), button: label => find(n => n.type === 'button' && (textOf(n).includes(label) || n.props['aria-label'] === label)),
    flush: async () => { for (let i = 0; i < 25; i++) { await Promise.resolve(); render(); } }, emit: (name, data) => events.get(name)?.(data),
    restartEffects: () => { cleanups.forEach(fn => fn?.()); effectFns.forEach((fn, i) => { cleanups[i] = fn(); }); }, timer: () => timers.forEach(fn => fn()), unmount: () => cleanups.forEach(fn => fn?.()), events };
}
(async () => {
  let passed = 0, failed = 0;
  const test = async (name, fn) => { try { await fn(); passed++; } catch (e) { failed++; console.error(`FAIL ${name}: ${e.message}`); } };
  await test('settings no longer offers the removed update check', async () => {
    const ui = mount({}, 'Settings'); await ui.flush();
    assert.equal(ui.button('检查更新'), undefined, 'removed update check must not show a check button in Settings');
    assert.equal(ui.find(n => n.props['aria-label'] === '自动检测更新'), undefined, 'removed update check must not show its toggle in Settings');
    ui.unmount();
  });
  console.log(`App update UI: ${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0;
})();
