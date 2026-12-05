// No network or user data; source-level check for the square window:
// Windows frameless window is transparent with its corners drawn by CSS,
// and the radius is zeroed when maximized, fullscreen, or on the dedicated
// player page (watch-mode: square player; main UI is square too by user
// decision 2026-12-05 — radius tokens are 0, overriding the old 16px rule).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const mainJs = read('main.js');
const preloadJs = read('preload.js');
const appJsx = read('src/App.jsx');
const indexCss = read('src/index.css');
const playerCss = read('src/components/Player.css');

// Windows 无边框窗口走透明窗口，圆角由 CSS 画；macOS 不动（hiddenInset 原生圆角）。
assert.match(mainJs, /\{ frame: false, transparent: true \}/, 'Windows window must be transparent for rounded corners');
assert.match(mainJs, /backgroundColor: process\.platform === 'darwin' \? '#f5f6fa' : '#00000000'/, 'non-mac window background must be fully transparent');
assert.match(mainJs, /enter-full-screen.*window-fullscreen-changed.*true/s, 'entering fullscreen must notify the renderer');
assert.match(mainJs, /leave-full-screen.*window-fullscreen-changed.*false/s, 'leaving fullscreen must notify the renderer');

// 渲染进程：全屏状态查询 + 变化订阅，最大化/全屏/真正放视频时把圆角归零。
// 播放页（page === 'player' && watchMode）是直角；主界面按用户决定也是直角
// （圆角 token 全为 0），window-square 机制保留作兜底。
// 切页或退出 watch-mode 时 effect 重跑去掉 window-square。
assert.match(preloadJs, /isWindowFullscreen: \(\) => ipcRenderer\.invoke\('window-is-fullscreen'\)/, 'preload must expose isWindowFullscreen');
assert.match(preloadJs, /onWindowFullscreenChanged/, 'preload must expose onWindowFullscreenChanged');
assert.match(appJsx, /document\.documentElement\?\.classList\?\.toggle\('window-square', isMaximized \|\| isFullscreen \|\| \(page === 'player' && watchMode\)\)/, 'maximized, fullscreen or the player page in watch mode must zero the window radius');

// 圆角 token：主界面一律直角（用户 2026-12-05 决定，覆盖旧 16px 圆角约定）。
assert.match(indexCss, /--radius-sm: 0; --radius: 0; --radius-lg: 0; --window-radius: 0;/, 'radius tokens must be zero (square main UI)');
// 优先级注意：--window-radius: 16px 定义在 :root[data-theme="dark"]（0,2,0）里，
// 单写 html.window-square（0,1,1）永远赢不了，深色主题下变量改不掉、播放页一直是圆角。
// 必须用带 data-theme 的选择器（0,2,1）才能覆盖深色与浅色主题；html.window-square
// 留作无 data-theme 时的兜底。
assert.match(indexCss, /html\.window-square,\s*html\[data-theme="dark"\]\.window-square,\s*html\[data-theme="light"\]\.window-square \{ --window-radius: 0; \}/, 'window-square must zero the radius in both themes (themed selectors must outrank :root[data-theme])');
assert.match(indexCss, /\.app-layout \{[^}]*border-radius: var\(--window-radius\);/, '.app-layout must draw the square window frame');
assert.match(indexCss, /body \{[^}]*background: transparent;/, 'body background must stay transparent so the canvas does not paint square corners');
assert.match(indexCss, /\.browse-drawer-mask, \.proxy-modal-mask, \.player-confirm-mask \{[^}]*border-radius: var\(--window-radius\);/, 'full-viewport masks must follow the window radius');
// 圆角边缘柔化：透明窗口的圆角 alpha 按像素硬切易出锯齿，外框一圈极细半透明描边做渐变过渡。
assert.match(indexCss, /\.app-layout \{[^}]*box-shadow: 0 0 0 1px rgba\(255, 255, 255, 0\.06\);/, 'app-layout must soften the rounded edge with a hairline ring');
// 铺满模式的舞台是 fixed 定位、会越过 .app-layout 的裁剪：主界面直角，舞台四角也是直角。
assert.match(playerCss, /\.player-stage\.player-window-fill \{[^}]*border-radius: 0;/, 'window-fill stage must be square');
// 独立播放页舞台、视频、过渡帧都跟 --window-radius 变量走：变量本身已是 0，
// 播放页与主界面四角都是直角；最大化/全屏时 window-square 同样归零（兜底）。
assert.match(playerCss, /\.player-container\.watch-mode \.player-stage:not\(:fullscreen\) \{[^}]*border-radius: var\(--window-radius\);/, 'watch-mode stage must follow the window radius');
// 视频与过渡帧是硬件加速/替换元素层，祖先的 overflow 裁剪裁不住：圆角必须直接写在元素自己身上，
// 跟 --window-radius 变量走（播放页直角、主界面圆角都由变量决定）。
assert.match(playerCss, /\.player-container\.watch-mode \.player-stage:not\(:fullscreen\) \.player-video \{[^}]*border-radius: var\(--window-radius\);/, 'watch-mode video must carry the window radius itself');
assert.match(playerCss, /\.player-container\.watch-mode \.player-stage:not\(:fullscreen\) \.player-transition-frame \{[^}]*border-radius: var\(--window-radius\);/, 'watch-mode transition frame must carry the window radius itself');
// 黑边（letterbox）显示的是 video 元素自己的 #000 背景：亮场面时窗口四角落在黑边区，纯黑硬切
// 浅色壁纸就是一圈黑线；watch-mode 下 video 背景透明，黑边透出 .app-layout 深色底，圆角边缘
// 只由外框柔化描边收边，与主界面四角一致。过渡帧同理。
assert.match(playerCss, /\.player-container\.watch-mode \.player-stage:not\(:fullscreen\) \.player-video \{[^}]*background: transparent;/, 'watch-mode video background must be transparent so its black letterbox does not draw a hard edge at the rounded corner');
assert.match(playerCss, /\.player-container\.watch-mode \.player-stage:not\(:fullscreen\) \.player-transition-frame \{[^}]*background: transparent;/, 'watch-mode transition frame background must be transparent for the same reason');
// 舞台自己的纯黑背景会与窗口圆角重合、形成硬切黑线：watch-mode 下舞台背景透明，
// 圆角边缘只由 .app-layout 的深色底收边；视频自己已有圆角，视频黑底不会露方角。
assert.match(playerCss, /\.player-container\.watch-mode \.player-stage:not\(:fullscreen\) \{[^}]*background: transparent;/, 'watch-mode stage must be transparent so its black background does not draw a hard edge at the rounded corner');
// 舞台外框描边会被 .app-layout 的 overflow 裁剪吃掉（舞台框与窗口框重合）：改在舞台内侧用
// inset 描边，盖在视频/过渡帧/占位层之上柔化视频黑底的硬切边缘；只在窗口化圆角时生效。
// 独立播放页已改直角（html.window-square），该描边在播放页不画。
assert.match(playerCss, /html:not\(\.window-square\) \.player-container\.watch-mode \.player-stage:not\(:fullscreen\):not\(\.player-window-fill\)::after \{[^}]*box-shadow: inset 0 0 0 1px rgba\(255, 255, 255, 0\.06\);/, 'watch-mode stage must soften the video black edge with an inset hairline ring');

console.log('window square corners: transparent window, zero radius tokens and square-state handling passed');
