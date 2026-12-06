const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 播放窗口要能缩成小浮窗：主窗口最小 300×200（原来 900×620，拖边框缩到一半就卡住）。
// 默认开窗仍是 1100×750，只降下限，不改默认大小。
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
assert.match(main, /minWidth: 300,/, 'main window must allow shrinking to 300px wide');
assert.match(main, /minHeight: 200,/, 'main window must allow shrinking to 200px tall');
assert.match(main, /width: 1100,\n\s*height: 750,/, 'default window size stays 1100x750');
assert.doesNotMatch(main, /minWidth: 900,/, 'old 900px minimum width must be gone');
assert.doesNotMatch(main, /minHeight: 620,/, 'old 620px minimum height must be gone');
// 横竖屏切换后下限也不能弹回 900×620：横屏下限 300×200，竖屏 300×400。
assert.match(main, /setMinimumSize\(Math\.min\(mode === 'portrait' \? 300 : 300, bounds\.width\), Math\.min\(mode === 'portrait' \? 400 : 200, bounds\.height\)\)/,
  'layout switch must keep the minimum at 300x200 landscape / 300x400 portrait');
assert.doesNotMatch(main, /420 : 900, bounds\.width/, 'layout switch must not restore the old 900px landscape floor');

// 窄窗下底栏不重叠不断裂：1080px 以下藏倍速按钮与音量滑杆（倍速仍在“更多”菜单），
// 播放按钮单独一行居中，左右两段在下一行；640px 以下再收紧内边距与间距。
// （阈值 1080px：左右各 flex:1 平分空间，右侧内容约 427px，单行约 1006px 起向左溢出盖住播放键。）
const controlsCss = fs.readFileSync(path.join(__dirname, '../src/components/PlayerControls.css'), 'utf8');
const narrow1080 = controlsCss.match(/@media \(max-width: 1080px\) \{([^\n]*)\}/);
assert(narrow1080, 'player controls must have a 1080px narrow-window rule');
assert.match(narrow1080[1], /\.player-controls-rate \{ display: none; \}/, 'narrow window hides the rate button (still in the more menu)');
assert.match(narrow1080[1], /\.player-controls-volume input \{ display: none; \}/, 'narrow window hides the volume slider (mute button stays)');
assert.match(narrow1080[1], /\.player-controls-transport \{ order: -1; flex-basis: 100%; justify-content: center; \}/, 'narrow window puts the transport on its own centered line');
const narrow640 = controlsCss.match(/@media \(max-width: 640px\) \{([^\n]*)\}/);
assert(narrow640, 'player controls must keep a 640px rule for tighter padding and gaps');
assert.match(narrow640[1], /\.player-controls-bar \{ padding-inline: 10px; \}/, '640px rule tightens the bar padding');
// 小幻式底栏三段与顶栏剧名仍在。
assert.match(controlsCss, /\.player-controls-left \{ flex: 1; justify-content: flex-start; \}/, 'bottom bar left group takes the left share');
assert.match(controlsCss, /\.player-controls-right \{ flex: 1; justify-content: flex-end; \}/, 'bottom bar right group takes the right share');
assert.match(controlsCss, /\.player-top-title \{[^}]*pointer-events: none;/, 'top-left title must not block window dragging');

console.log('PASS main window minimum 300x200 (portrait 300x400); narrow player bar hides rate/volume slider and centers transport');
