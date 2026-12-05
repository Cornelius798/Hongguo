// 6.1: Search detail fixtures expose browser events used by the native suggestion dismissal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { formatMessage } from '../../i18n/translator.mjs';
const i18n = { t: formatMessage, useLanguage: () => 'zh-CN:zh-CN', getLanguage: () => 'zh-CN' };
import { transformSync } from 'esbuild';
import { rankSearchResults } from '../searchRanking.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

// Fresh per-mount detailSelection stub (mirrors src/detailSelection.js behavior).
function createDetailSelectionStub() {
  let pending = null;
  const listeners = new Set();
  return {
    setDetailSeries(id) { pending = id == null ? null : String(id); listeners.forEach(cb => { try { cb(pending); } catch {} }); },
    getDetailSeries: () => pending,
    takeDetailSeries() { const id = pending; pending = null; return id; },
    subscribeDetailSeries(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  };
}

function mount(file, props, api) {
  let cursor = 0, tree;
  const detailSelection = createDetailSelectionStub();
  const slots = [], effects = [];
  const callbackSlots = [], memoSlots = [];
  const sources = { sources: [{ id: 'hongguo', label: '红果' }], revision: 0 };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const at = cursor++;
      if (!(at in slots)) slots[at] = typeof initial === 'function' ? initial() : initial;
      return [slots[at], value => { slots[at] = typeof value === 'function' ? value(slots[at]) : value; }];
    },
    useRef(initial) { const at = cursor++; return slots[at] ||= { current: initial }; },
    useCallback(fn, deps) {
      const at = cursor++, previous = callbackSlots[at];
      if (!previous || (deps || []).some((value, index) => value !== previous.deps[index])) callbackSlots[at] = { fn, deps: deps || [] };
      return callbackSlots[at].fn;
    },
    useMemo(fn, deps) {
      const at = cursor++, previous = memoSlots[at];
      if (!previous || (deps || []).some((value, index) => value !== previous.deps[index])) memoSlots[at] = { value: fn(), deps: deps || [] };
      return memoSlots[at].value;
    },
    useEffect(effect, deps) {
      const at = cursor++, previous = slots[at];
      if (!previous || deps.some((value, index) => value !== previous.deps[index])) {
        previous?.cleanup?.();
        slots[at] = { deps };
        effects.push(() => { slots[at].cleanup = effect(); });
      }
    },
  };
  react.useLayoutEffect = react.useEffect;
  const modules = {
    '../i18n': i18n,
    react, './HongguoDownload.css': {}, './SearchPanel': 'SearchPanel',
    './Browse.css': {}, './useDialogKeyboard': () => {},
    './CoverImage': 'CoverImage',
    './icons': Object.fromEntries(['Film', 'Download', 'CheckSquare', 'Square', 'RefreshCw', 'Folder', 'Link2', 'Search', 'Play', 'ExternalLink', 'Check', 'X'].map(name => [name, name])),
    './useMediaSources': () => sources,
    './mediaSourcesModel.mjs': { mediaSourceLabel: () => '红果' },
    './searchRanking.mjs': { rankSearchResults },
    './episodeRange': {},
    '../detailSelection': detailSelection,
    '../localLibrary': { readLocalLibrary: () => ({ items: [], error: '' }), saveLocalSeries: () => ({ items: [], error: '' }), subscribeLocalLibrary: () => () => {} },
    '../searchHistory': { readSearchHistory: () => [], saveSearchTerm: () => [], rememberCatalogTitles() {}, getSearchSuggestions: () => [] },
  };
  const module = { exports: {} };
  const code = transformSync(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), { loader: 'jsx', format: 'cjs' }).code;
  vm.runInNewContext(code, {
    module, exports: module.exports, require: id => {
      assert.ok(id in modules, `Unexpected import: ${id}`);
      return modules[id];
    },
    window: Object.assign(new EventTarget(), { electronAPI: api }), document: { querySelector: () => null }, setTimeout, clearTimeout,
    // Browse 的横幅轮换用 setInterval：沙箱里只记回调、不产生真定时器（轮换行为由
    // scripts/check-browse-hero-rotation.cjs 覆盖），避免真定时器挂住测试进程。
    setInterval: () => 0, clearInterval: () => {},
  });
  const render = () => {
    cursor = 0;
    tree = module.exports.default(props);
    while (effects.length) effects.shift()();
  };
  const find = predicate => {
    let match;
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      if (!match && predicate(node)) match = node;
      node.children?.forEach(visit);
    };
    visit(tree);
    return match;
  };
  render();
  render();
  return { render, find, detailSelection };
}

test('search details preserve real metadata, fold long intros, and ignore stale or failed public details', async () => {
  const intro = '女主回到家乡，带领村民重新开始。'.repeat(12);
  const result = { series_id: '12345678', series_title: '回家', cover: 'https://example.invalid/search-cover.jpg', description: intro };
  let resolved = { series_id: result.series_id, series_title: result.series_title, cover: 'https://example.invalid/detail-cover.jpg', total: 1, episodes: [{ vid: '87654321', vid_index: 1 }] };
  let selected;
  const requests = [];
  const api = {
    searchSeries: async () => ({ success: true, results: [result] }),
    searchResolve: async () => ({ success: true, data: resolved }),
    getSettings: async () => ({}),
    getPublicDetails: id => new Promise((resolve, reject) => requests.push({ id, resolve, reject })),
  };
  const search = mount('SearchPanel.jsx', { onSelectSeries: data => { selected = data; } }, api);
  search.find(node => node.type === 'input').props.onChange({ target: { value: '回家' } });
  search.render();
  await search.find(node => node.type === 'button' && node.props.className === 'btn btn-primary').props.onClick();
  search.render();
  const pick = () => search.find(node => node.props.className?.trim() === 'search-card').props.onClick();
  await pick();
  assert.equal(selected.description, intro);
  assert.equal(selected.cover, resolved.cover, 'use the resolved detail image ahead of the search thumbnail');
  resolved = { ...resolved, cover: '', description: '详情接口提供的真实简介' };
  search.render();
  await pick();
  assert.equal(selected.description, resolved.description, 'resolved metadata takes priority');
  assert.equal(selected.cover, result.cover, 'retain the search image if detail has none');
  resolved = { ...resolved, description: ' ' };
  search.render();
  await pick();

  const detail = mount('HongguoDownload.jsx', {}, api);
  const open = data => {
    detail.find(node => node.type === 'SearchPanel').props.onSelectSeries(data);
    detail.render();
    detail.render();
  };
  const paragraph = () => detail.find(node => node.props.id === 'series-description-text');
  const toggle = () => detail.find(node => node.type === 'button' && node.props['aria-controls'] === 'series-description-text');
  open(selected);
  await tick(); detail.render();
  assert.equal(requests.length, 0, 'provided intros need no extra request');
  assert.equal(paragraph().children[0], `${intro.slice(0, 120)}…`);
  assert.equal(toggle().props['aria-expanded'], false);
  toggle().props.onClick(); detail.render();
  assert.equal(paragraph().children[0], intro);
  assert.equal(toggle().props['aria-expanded'], true);
  assert.ok(toggle().children.includes('收起简介'));
  toggle().props.onClick(); detail.render();
  assert.equal(toggle().props['aria-expanded'], false);
  toggle().props.onClick(); detail.render();
  open({ ...selected, series_id: '12345679' });
  assert.equal(toggle().props['aria-expanded'], false, 'another series starts collapsed');

  open({ ...selected, series_id: '12345680', description: '' });
  await tick();
  assert.equal(requests[0].id, '12345680');
  open({ ...selected, series_id: '12345681', description: '' });
  await tick();
  requests[0].resolve({ success: true, series_id: '12345680', description: '旧剧简介不可串入新剧' });
  await tick(); detail.render();
  assert.equal(paragraph(), undefined);
  requests[1].resolve({ success: true, series_id: '12345681', description: '从现有公开接口补齐的真实简介' });
  await tick(); detail.render();
  assert.equal(paragraph().children[0], '从现有公开接口补齐的真实简介');
  assert.equal(toggle(), undefined, 'short intros stay fully visible');

  open({ ...selected, series_id: '12345682', description: '' });
  await tick(); requests[2].reject(new Error('offline'));
  await tick(); detail.render();
  assert.ok(detail.find(node => node.type === 'p' && node.children.includes('简介暂未获取，请稍后重新打开剧集。')));
  open({ ...selected, series_id: 'custom:fixture:1', description: '' });
  await tick(); detail.render();
  assert.equal(requests.length, 3, 'other sources never use the Hongguo public API');
  assert.ok(detail.find(node => node.type === 'p' && node.children.includes('当前来源暂无剧情简介')));
});

test('leaving the resolve page clears a pending resolve so the button re-enables', async () => {
  const pending = [];
  let resolveCalls = 0;
  const api = {
    hongguoResolve: () => new Promise(resolve => { resolveCalls++; pending.push(resolve); }),
    getSettings: async () => ({}),
    getPublicDetails: async () => ({ success: false }),
  };
  const props = { active: true };
  const page = mount('HongguoDownload.jsx', props, api);
  const tab = () => page.find(node => node.type === 'button'
    && node.children?.some(child => child?.type === 'span' && child.children?.includes('粘贴链接 / ID')));
  tab().props.onClick();
  page.render();
  page.find(node => node.type === 'input').props.onChange({ target: { value: '12345678' } });
  page.render();
  const resolveButton = () => page.find(node => node.type === 'button' && String(node.props?.className || '').includes('btn-primary'));
  const submitted = resolveButton().props.onClick();
  page.render();
  assert.equal(resolveButton().props.disabled, true, 'pending resolve disables the submit button');
  props.active = false;
  page.render();
  page.render();
  assert.equal(resolveButton().props.disabled, false, 'leaving the page clears the busy state');
  props.active = true;
  page.render();
  page.render();
  const second = resolveButton().props.onClick();
  page.render();
  assert.equal(resolveCalls, 2, 'the same value can be resubmitted after returning');
  assert.equal(resolveButton().props.disabled, true, 'the second resolve re-enables the busy state');
  pending[0]({ success: true, data: null });
  pending[1]({ success: true, data: null });
  await submitted;
  await second;
});

test('clicking a poster hands the series to the Detail view (no drawer)', async () => {
  let navigated = null;
  const series = id => ({ series_id: id, series_title: id === 's1' ? '剧1' : '剧2', cover: '', episode_label: '1集' });
  const api = {
    browseCategories: async () => [{ slug: 'real-drama', label: '真人剧' }],
    browseList: async () => ({ success: true, results: [series('s1'), series('s2')], meta: { page: 1, total: 2, totalPages: 1, genres: [] }, sourceUrl: '' }),
    searchResolve: async id => ({ success: true, data: { series_id: id, series_title: id === 's1' ? '剧1' : '剧2', total: 1, episodes: [{ vid: `v${id}`, vid_index: 1, locked: false }] } }),
    getSeriesEpisodes: async () => ({ success: true, data: { series_id: 'x', total: 1, completedCount: 0, episodes: [] } }),
    getSeriesList: async () => [],
    playSeries: async () => ({ success: true }),
  };
  const page = mount('Browse.jsx', { onNavigate: value => { navigated = value; }, active: true }, api);
  await tick(); await tick();
  page.render();
  const card = title => page.find(node => node.type === 'button' && node.props?.title === title);
  assert.ok(card('剧1'), 'first card rendered');
  await card('剧1').props.onClick();
  page.render();
  assert.equal(navigated, 'download', 'poster click navigates to the Detail page');
  assert.equal(page.detailSelection.getDetailSeries(), 's1', 'poster click hands the first series to Detail');
  await card('剧2').props.onClick();
  page.render();
  assert.equal(navigated, 'download');
  assert.equal(page.detailSelection.getDetailSeries(), 's2', 'a newer poster click replaces the handoff (no stale drawer)');
  assert.equal(page.find(node => node.type === 'button' && node.children?.some(c => typeof c === 'string' && c.startsWith('下载选中'))), undefined, 'Browse no longer carries a download drawer');
});
