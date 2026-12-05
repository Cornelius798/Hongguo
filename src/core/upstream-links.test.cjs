// upstream-links.test.cjs — 1.0.3 回归：产品里不留上游的群/官网/更新渠道入口。
//
// 顶栏 QQ 群（yuchen0x1/hongguo-pc 的群链接）已整个拿掉；“在 GitHub 查看全部
// 版本”改指自己的仓库；设置页里的上游参考链接已删（署名留在 ATTRIBUTIONS.md）。
// 源码注释里的来源标注不在此列——那是出处说明，不是用户可点的入口。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function jsxFiles(dir) {
  const out = [];
  for (const name of fs.readdirSync(path.join(root, dir))) {
    const full = path.join(root, dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...jsxFiles(path.join(dir, name)));
    else if (/\.jsx?$/.test(name)) out.push(path.join(dir, name));
  }
  return out;
}

test('no QQ group entry anywhere in the user-facing shell', () => {
  for (const file of [...jsxFiles('src/components'), 'main.js', 'preload.js']) {
    const src = read(file);
    assert.equal(src.includes('qm.qq.com'), false, `${file} must not link to a QQ group`);
    assert.equal(src.includes('QQ群'), false, `${file} must not mention a QQ group`);
  }
  const titleBar = read('src/components/TitleBar.jsx');
  assert.equal(titleBar.includes('openCommunity'), false, 'QQ group handler must be gone');
  assert.equal(titleBar.includes('titlebar-community'), false, 'QQ group button must be gone');
  assert.equal(read('src/components/TitleBar.css').includes('titlebar-community'), false, 'QQ group styles must be gone');
});

test('release page link points at our own repository', () => {
  const src = read('src/components/ReleaseNotesList.jsx');
  assert.ok(src.includes('https://github.com/Cornelius798/Hongguo/releases'), 'releases link must be ours');
  assert.equal(src.includes('yuchen0x1'), false, 'releases link must not point upstream');
});

test('settings has no outbound link to another author’s repo', () => {
  const src = read('src/components/Settings.jsx');
  assert.equal(src.includes('github.com/dawei233'), false, 'settings must not link out to dawei233/hongguo-drama');
  assert.equal(src.includes('github.com/yuchen0x1'), false, 'settings must not link out to yuchen0x1');
});

test('watch-mode player fills the window (no collapsed top strip)', () => {
  const css = read('src/components/Player.css');
  const rules = css.match(/\.player-container\.watch-mode \{[^}]*\}/g) || [];
  assert.ok(rules.length > 0, 'watch-mode container rules must exist');
  assert.ok(rules.some((rule) => rule.includes('height: 100%')), 'watch-mode container must take the full content height');
});
