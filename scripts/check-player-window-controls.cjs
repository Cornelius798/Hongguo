const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 播放页右上角窗口按钮（置顶 / 最小化 / 最大化 / X）必须整颗可点：
// 拖拽条绝不能盖住它们，按钮所在的片本身也绝不能是拖拽区。
// （v2.0.3 的教训：.player-window-controls 误写成 drag，拖拽条又横跨整顶，
// 导致按钮只有下沿能点到。）
const css = fs.readFileSync(path.join(__dirname, '../src/components/WindowControls.css'), 'utf8');
const rule = selector => {
  const match = css.match(new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`, 's'));
  assert(match, `missing ${selector} rule`);
  return match[1];
};
const prop = (block, name) => {
  const match = block.match(new RegExp(`-webkit-app-region\\s*:\\s*([^;]+);`));
  return match ? match[1].trim() : null;
};
const zIndex = block => {
  const match = block.match(/z-index\s*:\s*(\d+)/);
  return match ? Number(match[1]) : null;
};

const pill = rule('.player-window-controls');
const strip = rule('.player-drag-strip');

// 1. 窗口控制片（含四颗按钮）一律 no-drag，绝不能是 drag。
assert.equal(prop(pill, '-webkit-app-region'), 'no-drag', 'player window-controls pill must be no-drag, not drag');
assert(!/-\webkit-app-region\s*:\s*drag/.test(pill), 'player window-controls pill must not contain a drag region');

// 2. 拖拽条右端必须在窗口控制片之前收住，不能伸到按钮下方。
// 片：右 10px + 4 颗 38px 按钮（置顶+最小化+最大化+关闭）= 宽 152px，占右端 162px；拖拽条右端至少留 10px 空隙。
const right = strip.match(/right\s*:\s*(\d+)px/);
assert(right, 'player drag strip must end before the window controls (right offset required)');
assert(Number(right[1]) >= 172, `player drag strip must stop at least 172px from the right (got ${right[1]}px), otherwise it covers the window buttons`);

// 3. 片在拖拽条之上（z-index），按钮点按优先于拖拽。
assert(zIndex(pill) > zIndex(strip), 'player window controls must sit above the drag strip');

// 4. 四颗按钮的尺寸（片宽的依据）仍在：4 × 38px。
const btn = rule('.player-window-controls .window-controls-btn');
assert(/width\s*:\s*38px/.test(btn), 'player window-controls buttons must stay 38px wide (the strip clearance math depends on it)');

// 5. 置顶按钮：钉子在片内、最小化左侧，与其余三颗同享 no-drag；
// 只在调用方传入 onToggleAlwaysOnTop 时出现（主界面已有自己的置顶按钮）。
const jsx = fs.readFileSync(path.join(__dirname, '../src/components/WindowControls.jsx'), 'utf8');
assert.match(jsx, /import \{[^}]*\bPin\b[^}]*\} from '\.\/icons'/, 'window controls must import the Pin icon');
assert.match(jsx, /\{onToggleAlwaysOnTop && <button[^>]*className="window-controls-btn window-controls-pin"/, 'pin button renders only when the caller supplies the always-on-top toggle');
assert.match(jsx, /className="window-controls-btn window-controls-pin"[^>]*aria-pressed=\{alwaysOnTop\}/, 'pin button shows the pinned state via aria-pressed');
assert.match(jsx, /className="window-controls-btn window-controls-pin"[^>]*disabled=\{pinBusy\}/, 'pin button is disabled while a toggle is in flight');
assert.match(jsx, /onClick=\{\(\) => onToggleAlwaysOnTop\(\)\}/, 'pin button calls the shared always-on-top toggle');
// 钉住时高亮（黑底上的白色底），与主界面 pin-toggle 的高亮呼应。
assert.match(css, /\.player-window-controls \.window-controls-pin\[aria-pressed="true"\] \{[^}]*background:/, 'pinned pin button must be highlighted');

console.log('PASS player window controls: pill is no-drag, drag strip stops before the buttons, pill above strip, pin button wired');
