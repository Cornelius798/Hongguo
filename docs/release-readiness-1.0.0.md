# Hongguo 1.0.0 就绪清单（Phase 6，2026-12-06）

> 沙盒结论，非真机结论：沙盒跑不了 Windows 界面，UI 效果、真实播放、
> 真网取流一律需真机验证。本文件只记沙盒内可验的部分。

## 验证结果（沙盒内实测）

- `npm test`：49 个文件全绿，622/622 用例，0 失败（Phase 5 是 614/619）。
- `check-player-*.cjs`：19/19 全绿（Phase 5 是 17/19）。
- `npm run build:portable`：exit 0（vite build 1.02s + electron-builder 26.18.0，
  Electron 45.5.0，win-x64 portable；构建中有 vite chunk > 500 kB 警告一条，
  非阻塞，未处理）。
- 构建产物：`dist/Hongguo-1.0.0-win-x64-portable.exe`，140,571,323 字节，
  sha256 `dfa7d4045c3cb29821472ef32b6f6841833ff8c9525134a1108afe8dcff6baf6`。
- asar 抽查（`dist/win-unpacked/resources/app.asar`，442 个文件）：
  package.json version 1.0.0 / name `hongguo-downloader`；测试文件 0 个；
  fixtures 0 个；`main.js` / `preload.js` / `profile_default.json`(+.sig) /
  `dist-react/index.html` 齐全；`src/core` 53 / `src/adapter` 8 / `src/native` 3
  个文件，无仓库外多余文件；`main.js`/`preload.js` 里 `duanju-zero` 字样 0 处
  （旧 UI 残留 0）；7 个 `.map` 文件全在 node_modules 依赖里（axios 等），
  非本项目代码。
- `resources/bin/`：`ffmpeg.exe`（87,638,016 字节，PE32+ x64 Windows）、
  `ffprobe.exe`（87,499,264 字节）齐全；图标已设（`build.win.icon` 指向
  `build/icon.ico`，文件存在；exe 内图标字节沙盒无法直接验，记为已配置）。

## 已做完的（Phase 0–6）

- Phase 0：脚手架 + 引擎底子 + 构建基线（v1.0.0，便携版 only）。
- Phase 1：核心服务成型 + profile 接线 + IPC 单通道 `core:call` + 主进程异常处理。
- Phase 2：取流/签名双轨 + 播放引擎（主通道、画质、流式优先、预取 + 找下一季）。
- Phase 3：封面（预解析、多源降级、分级占位、失败率埋点）。
- Phase 4：弹幕 + 下载（取源、渲染规则、任务系统、断点续传、命名/NAS 落盘）。
- Phase 5：UI（yuchen 渲染层 + 适配器、琥珀/直角视觉层、播放器、转码回落、
  登录态查通、设置代理锁死修复、耗尽标记 online 变体修复）。
- Phase 6（本 phase）：
  - 测试收敛：`npm test` 5 个失败全是测试问题（断言旧单体架构），已按新架构
    改写；产品代码本身全部通过。`check-player-online-quality` local-first
    是真 bug（本地→在线回落分支漏清耗尽标记），已修，pristine 8.5 亲手复核
    同败（39/41）→ 新项目 41/41。`check-player-prefetch-ahead` IPC 子用例
    是测试问题（旧单体夹具），已按新架构改写，并补了产品缺口（失败结构化
    code/sources 透传）。
  - CI：测试全绿，放最小 `test.yml`（只跑 `npm test`）。
  - 占位收尾：`shell.*` 三动作接成真实动作（主进程注入窗口操作，未注入报
    `SHELL_NOT_WIRED`）；`observability.selfCheck` 接成本机状态聚合（实测值，
    不发网络请求）；`search.suggest` 接不上，返回明确的 `NOT_WIRED`。
  - 文档：parity 清单最终统计 ✅34 / 🟡22 / ⏳6（62 项，逐行实测计数；旧统计行
    19/18/25 是 Phase 0 的数，本次一并纠正）；solution-priority 补 Phase 6 一节；
    README 更新到 1.0.0 现状；残留 bug 清单补 Phase 6 结论。
  - 安全复核：无远端控制点；`contentKey`/`spadeA` 不进返回体、不进日志；
    敏感参数键脱敏；错误信息不带内部绝对路径；`min_app_version` 基线 `2.0.10` 未动。

## 已知待办（不在 1.0.0 里，按用户已定留待后续）

- QR 登录本体（`account.login` 返回 `ACCOUNT_LOGIN_NOT_WIRED`）。
- 真机真网验证（UI 效果、真实播放、真网取流、封面冷启动验收）。
- `multi_video_model/v1/` 与 `video_model/v1/` 冲突未决（需真机判定）。
- unidbg jar 接入（本地签名第二轨；沙盒无 JDK/jar）。
- 远程签名（远程轨是自定契约，未接任何第三方服务）、远程 profile happy path。
- 多线程 Range 拉取、合并导出、NAS 下载（落盘规范已做，下载到 NAS 待补）。
- 投屏、系统画中画（`PIP_NOT_WIRED`，内置悬浮窗兜底）、存储备份恢复。
- 联网三态探针（`observability.selfCheck` 目前只做本机聚合；首页/搜索/
  播放/联想的联网检测待补）。
- 海外源（dramabox/reelshort）桌面路由：适配器模块在、引擎注册表 opt-in 在，
  UI 是红果单源，不在 1.0.0 范围。
- `download.create` 不校验锁定集（旧单体 `enqueueEpisodes` 的拒绝语义未带过来；
  目前由 UI 层不提供锁定集来兜底，待后续补）。
- `scripts/check-download-*.cjs` 是旧单体遗留夹具（部分仍过、部分已死），不在
  任何 runner 里；`check-download-manager.cjs` 前半段是
  `check-player-review-2-5.cjs` 的活夹具，别删。以后单独 triage。

## CI 决定

- 放了 `.github/workflows/test.yml`（最小：只跑 `npm test`，push/PR 到 main 时触发）。
- 原因：`npm test` 622/622、`check-player-*.cjs` 19/19 全绿，符合用户已定原则
  （CI 精简、要能变绿）；旧库那堆 workflow（docker/release/upload/frozen）一律没要。
- 沙盒无法跑 GitHub Actions，第一次推送后的实际变绿情况由构建协调员在推库后确认；
  若 CI 侧出现环境差异导致失败，宁可先撤 workflow 也不让失败邮件常驻。

## 发版前仍需他点头的事（不擅自做）

- 推库（Phase 6 本地 commit 已做，未推）、打 tag v1.0.0、发 release（只发便携版 exe）。
- 真机验收（UI、播放、取流）与 sha256 核对。
