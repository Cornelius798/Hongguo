# duanju-zero 借鉴档案（ATTRIBUTIONS）

> 本文件记录 duanju-zero 借鉴过的所有上游项目：借了什么、怎么借的、许可证是什么、有什么约束。
> 与 `THIRD-PARTY-NOTICES.md` 分工不同：那份是**二进制组件与 npm 依赖的许可证清单**（法律层面）；
> 这份是**项目借鉴档案**（协作层面）——以后任何协作者（包括 QwenPaw）看仓库时，
> 不用问人，直接读这个文件就知道咱们借鉴了什么、从哪借的、能不能动。
>
> **状态**：Phase 5 定稿（2026-12-05，随 v3.0.0）。Phase 0–4 每落地一项、这里就记一项；
> “已落地”均以工作目录现状核实为准，未核实的不写已落地。
> **范围**：只记录红果（短剧）相关的借鉴。README 文末“致谢”节是本文件的简版（一句话简介），
> 完整记录以本文件为准。

## 怎么读这个文件

每个条目固定六个字段：

| 字段 | 含义 |
|---|---|
| 上游项目 | 名称 + 仓库链接 |
| 借了什么 | 具体机制 / 功能（不是笼统的“参考了它”） |
| 怎么借的 | 借用的方式，见下表 |
| 许可证 | 该上游的许可证（以其 LICENSE 文件为准；有出入时注明） |
| 约束与红线 | 不能做的事、必须遵守的条件 |
| 状态 | 该借鉴在 duanju-zero 的落地状态 |

**“怎么借的”分类**：

- **依赖**——直接装进来的包/库（npm、WASM 等），随包分发。
- **代码继承**——fork 时就包含的代码（duanju-zero 是 hongguo-drama 的 fork）。
- **按理解重写**——读懂算法/协议后自己重写关键函数，不整段复制原文。
- **只借思路、干净重写**——只借设计思想、交互流程或数值参数，实现完全自己写，不看原文照抄。
- **设计思想借鉴**——只借架构/产品层面的思想，文字、截图、代码一概不抄。
- **条件触发**——只在触发条件满足时才做，平时不落地。

**“状态”分类**：

- **已落地**——已在当前版本（3.0.0）中实现并随包发布。
- **部分已落地**——条目里的部分机制已落地，其余未核实或未做，见条目内说明。
- **代码已落地、未接线**——实现已写好并通过测试，但未接入启动/播放链路，未生效。
- **未做（决策门/评估结论）**——计划内但因决策门未开或评估结论为不做，平时不落地。
- **未核实落地**——调研已记录，但 Phase 5 定稿时未逐项核实代码落点，不写已落地。
- **仅作参考**——看过、学过思路，但没有具体借鉴点落进代码。

---

## A. 起点与血统

### A1. jackotom/hongguo-drama —— fork 起点

- **上游项目**：jackotom/hongguo-drama（v8.5，2026-11-28 起暂停维护）
- **借了什么**：整个代码库基线——Electron + React + Node 播放器骨架、五环取源链（openhongguo → sdk → app → djapi → web）、搜索/播放/下载/追剧/弹幕体系、ByteVC2 解码路径（`bytevc2.js` + librempeg）。
- **怎么借的**：代码继承（fork）。
- **许可证**：GPL-3.0。
- **约束与红线**：duanju-zero 整体 GPL-3.0；分发 exe 须向接收者提供对应源码（含修改后的源码）。上游 v8.5 之后唯一提交就是暂停公告，无功能增量；后续只在上游恢复维护、有新提交时再 cherry-pick。Phase 0 已删掉已死的远程源配置、公告与更新检查模块（`remote-source-config.js`、`app-announcements.js` 等），并把 `build/app-update.yml` 改指 `Cornelius798/duanju-zero`。
- **状态**：已落地（v2.0.7 基线；Phase 0 清理完成，工作目录 HEAD `e54b8dd`）。

### A2. woshishiq1/drpys —— 签名 lineage 源头（JS 原版）

- **上游项目**：woshishiq1/drpys（`spider/js/红果果[短].js`，874 行）
- **借了什么**：纯 JS 全套签名（x-gorgon / x-ladon / x-helios / x-medusa）、Spade-A 的 JS 原版（`deriveContentKey` / `decryptSpadeUrl`）、流式分段解密设计（`proxy_rule` 按 Range 拉远端 1MB 段、解密后回传分片，与 Electron 主进程本地代理形态最贴合）、官网 SSR 数据路径（浏览层不依赖 App 接口）。
- **怎么借的**：按理解重写关键函数，不整段复制。
- **许可证**：GPL-3.0（`package.json` 误写 MIT，以 LICENSE 文件为准）。
- **约束与红线**：不可整段复制；签名栈对照加固（2-7）仅在现有签名出问题时做，平时不做——现有 JS 签名已等价。2-7 未触发，Phase 5 只留对照验证报告（见 §J），不改代码。
- **状态**：已落地（等价实现在用）；2-7 未做。

### A3. zhangbaio/hongguo —— Spade-A 离线解包验证 + ver2 文档

- **上游项目**：zhangbaio/hongguo（`frida/unwrap_spade.py`，128 行；半停滞，2026-07-14 后无更新）
- **借了什么**：spade_a 纯离线解包算法（XOR + POPCOUNT + 位置相关）与 5 组运行时真值（5/5 通过）、ver2 分支文档（`app_v2` / `web_v2` 走 base64 + MD5(KEK) + AES-GCM-256）。
- **怎么借的**：只对照常量与真值，不抄代码。
- **许可证**：无 LICENSE 文件（默认保留所有权利）。
- **约束与红线**：代码一行也不能复制；Frida 签名预言机 / unidbg 签名不可取（要 Electron 里跑模拟器 + Frida 或 JVM sidecar，与便携自包含 exe 目标冲突）。
- **状态**：已落地（验证完成：`scripts/check-spade-vectors.cjs` 34/34 通过，2026-12-05 重跑确认 `ALL CHECKS PASSED`；见 §J）。

### A4. N3urda/hongguoTV —— Kotlin 签名 + 解密器（对照参考）

- **上游项目**：N3urda/hongguoTV（`kotlin-tv/`，GPL-3.0，2211★，最活跃）
- **借了什么**：`MediaCrypto.kt` 的 `deriveKey` / `decryptUrl` 算法对照、纯 Kotlin 签名栈（`Signer.kt` / `Argus.kt`）对照、边播边解密的完整实现思路（解析 moov/stbl/saiz/saio、按样本 AES-128-CTR 解密、处理 `sinf` / `frma` 还原编码）；封面队列纪律（`PhoneControlPage.kt`：一次一个、懒加载、过期失效、手动重试），已融进封面加固线（见 `src/native/cover-resolver.js` 文件头）。
- **怎么借的**：按理解重写 / 对照，不复制代码。
- **许可证**：GPL-3.0。
- **约束与红线**：代码不可直接复制进私有分发；Kotlin→JS 移植成本高（5–8 天），优先用 drpys 的 JS 原版对照；签名整体更换（3-2）仅在现有签名被官方彻底打掉时考虑，平时不做。
- **状态**：已落地（对照参考 + 封面队列纪律已落地）；整体更换（3-2）未做。

### A5. beilunyang/openhongguo —— 首个取源环（匿名 SDK）

- **上游项目**：beilunyang/openhongguo（npm 包 `openhongguo` v0.4.1）
- **借了什么**：匿名 SDK 全套——`ResolvePlayback`（优先 V5 手机端协议）、`ContentKey`（纯本地从 `spade_a` 算内容密钥）、匿名设备自动轮换（`DeviceResets` 默认 2 台）、`ExpiresAt`（流 URL 约 6 小时过期）、`BackupURL`（同一文件第二 CDN 地址）、错误体系（哨兵错误 + `RetryAfter`）。
- **怎么借的**：依赖（npm 包，Go 编译的 WASM）。
- **许可证**：Apache-2.0。**15 个调研项目里唯一无 GPL/无许可证风险的，也是唯一已实际集成进 duanju-zero 的。**
- **约束与红线**：未满 1.0，次版本可能含不兼容变更，需跟随上游更新（其每日接口契约检查是自带保障）；服务端接口无公开文档、随时可能改版。
- **状态**：已落地（第一播放源；Phase 1 增量已落地：`ExpiresAt` 重取——`src/native/openhongguo-source.js:172/193` 的 `playbackExpiresAtMs` 与 `isPlayUrlExpiring`；设备轮换 `deviceResets` 0→2——同文件 `:16/:46/:57`；`ContentKey` 接解密链路——`src/native/app-source.js:940/949` 派生后随 variants 下发，`src/native/bytevc2.js:64` 作 `-decryption_key`）。

---

## B. 播放核心

### B1. zfdang/hongguo-open-player —— 流式解密代理 + 诊断日志（只借思路）

- **上游项目**：zfdang/hongguo-open-player（Electron + Express + Vue，499★，v1.12.3）
- **借了什么**：
  1. 流式解密代理设计（`streamService.js` + `rangeMedia.js`）：按 Range 只拉对应分片、逐样本 AES-128-CTR 解密、实时重写 MP4 容器（去 `sinf`、把 `encv` 还原为 `avc1` / `hvc1`），即播即解、不落盘；CDN 不支持 Range 时回退内存缓冲；并行分块下载。
  2. `[AppRequest]` 诊断日志设计（#113）：每次 App 接口请求记 request_id、host/path、耗时、HTTP 状态、业务码、响应字节数、x-tt-logid、结果分类（ok / EMPTY_RESPONSE / BUSINESS_REJECTED / HTTP_xxx），失败附设备会话摘要。
  3. 匿名设备协议设计（`playback-device.js` + `device-session.js`，固定设备档案注册换 device_id/iid）。
  4. 纯 JS 签名栈对照（`argus.js`、`v5-sign.js`、`sm3.js`，与 duanju-zero 同源但独立实现）。
  5. 封面随剧集记录一起持久化（`storeService.js`），已融进封面加固线（见 `src/native/cover-resolver.js` 文件头：解析到的 URL 持久化到 `userData/covers.json`，成功 7 天）。
- **怎么借的**：只借思路、干净重写（不抄代码）。
- **许可证**：**AGPL-3.0（以 LICENSE 文件为准；README 徽章误写 GPL-3.0）。**
- **约束与红线**：**代码一行不抄**——把 AGPL 代码合并进 GPL-3.0 的 duanju-zero，整体须改 AGPL-3.0；替代做法是重写或 sidecar 隔离。验证：工作目录 grep 不到 open-player 的标志性实现标识（`createMp4StreamingPlan` / `StreamService` / `prepareRangeMedia` / `downloadFastestMedia` / `acquireStreamSlot` / `rotateToPooledDevice` 均为 0 命中；仅注释与文件头提及来源）；流式代理的 moov 重建是新写的流式变体 `rebuildMoovStreaming`（`src/native/stream-decrypt-proxy.js:436`），与整文件路径逐字节对照测试通过。另注意：它的 README 宣称的“剧星榜与演员主页”在当前代码里没有任何代码，README 已过期，别按它抄；它的顶栏 60px 常驻 + 72px 常驻控制条、9 个 emoji tab、分页而非无限滚动、空壳设置页是反面教材，别学。
- **状态**：已落地（Phase 1 诊断日志：`src/native/app-request-log.js` 336 行，`scripts/check-app-request-log.cjs` 10/10 通过；Phase 3 流式解密代理：`src/native/stream-decrypt-proxy.js` 915 行 + `src/native/streaming-playback.js` 接入，`main.js:54` 引入、`main.js:3704` 经 `isStreamingEligible` 判定后走流式，流式 URL 过期 401/403 映射 `URL_EXPIRED` 并重取新签名；docs 精读已完成，笔记在 `~/workspace/scratch/dz-phase0-openplayer-docs-notes.md`）。

### B2. ZainCheung/smovie —— 熔断、自适应、无缝连播、协议 profile（思路移植）

- **上游项目**：ZainCheung/smovie（Go + MyGo 原生 UI，GPL-3.0，7★，极新、单作者）
- **借了什么**：
  1. 路由健康熔断（`route_health.go`）：每路记成功/空响应，空响应指数退避熔断（30 秒起，最高 5 分钟），持续空的路由自动跳过。
  2. 编解码自适应（`compatibleVideoCodec`）：H.264 rank 0、HEVC/ByteVC2 rank 1、同分辨率下 H.264 优先；HEVC 黑屏根源定位（WebView 认 `hvc1` 不认 `hev1`，解密后须重打标签）。
  3. 双 video 无缝连播（`server.go` 的 `preroll` / `takeSpare`）：两个 `<video>`，下一集提前在备用 video 里 `load()`（含预热弹幕），切集时交换元素、旧 video 播到新 video 出第一帧才停，`requestVideoFrameCallback` 或 800ms 超时确认首帧，提前 0.34 秒启动下一集。
  4. 协议 profile 热修复格式与流程（`profile_default.json` + `cmd/sign-profile`）：JSON profile（含 `route_order`、各取源 API 地址、UA、Medusa v5 参数、设备注册参数、编解码协商开关）+ Ed25519 签名验签，启动时拉取、验签后激活、失败保留缓存。
  5. 纯 Go 签名思路对照（`sign.go` / `sign_v5.go` / `argus.go`，本身就是从 hongguo-drama 的 JS 版移植过去的）。
  6. 顶部浮动导航数值（64px 高、滚动 >24px 后 220ms 变实色、圆形图标按钮、Windows 标题按钮融进导航栏）——UI 层面，见 C2。
  7. 磁盘图片缓存（`imagecache.go`）：SHA1 文件名、300MB 上限、LRU 清理到 80%、原子写（.tmp + 改名），已融进封面加固线（见 `src/native/cover-resolver.js` 文件头）。
- **怎么借的**：思路移植（Go→JS 重写，非代码复制）。各新模块文件头均有 `SPDX-License-Identifier: GPL-3.0-only` 与 “Idea ported from smovie …; implementation is original” 声明。
- **许可证**：GPL-3.0。
- **约束与红线**：Go 代码不能直接进 JS 工程；profile **必须自托管（用户自己的私有仓库或 dl.durex.ccwu.cc），且强制验签**——拉取地址是别人的仓库或不做验签，等于把刚删掉的远程源配置又请回来，是“不能受别人控制”的红线；sidecar 方案（把 smovie 二进制随包发）不做，收益不及移植思路。
- **状态**：部分已落地——熔断与编解码自适应已落地（Phase 1：`src/native/route-health.js` 115 行、`src/native/codec-capability.js` 75 行；`route-health` / `codec-capability` / `stream-decrypt-proxy` / `streaming-playback` 四组测试合计 39/39 通过，`cover-resolver` 等四组 47/47 通过）；封面磁盘缓存已落地（`src/native/cover-resolver.js` 834 行，18/18 测试通过）；顶部导航数值已落地（见 C2）。**双 video 未做**（2-2，决策门：用户此前曾搁置，需重新点头；`src/components/Player.jsx` 内 `preroll` / `takeSpare` 0 命中）。**协议 profile 代码已落地、未接线**（Phase 3：`src/native/protocol-profile.js` 772 行 + `profile_default.json` 与 `.sig` 随包发，`protocol-profile.test.cjs` 通过；但 `main.js` 内无 `initProtocolProfile()` 调用、无默认远端地址、无启动接线——发布位置待决策门：私有仓库 vs `dl.durex.ccwu.cc`）。

---

## C. 界面与交互

### C1. kiroswu/hongguo-shortdramabox（Aurora 皮肤）—— UI 拓扑（只借思路）

- **上游项目**：kiroswu/hongguo-shortdramabox（TS + React 19，Aurora 皮肤，656★）
- **借了什么**：顶部横向导航 + 全幅内容（68px 顶栏、4 tab，无侧栏——与 v3.0 目标拓扑几乎完全一致）、全幅 Hero（固定 600px、窄屏 440px，9 秒轮换）、横向货架（箭头按 80% 视口宽平滑滚动）、继续观看货架、页面常驻挂载 + 各自记住滚动位置（`scrollMap`）、封面降级链（签名 `.heic` 在 Windows 解不了 → 换缩略图 → 再回退 → 纯色占位，绝不留白）。
- **怎么借的**：只借思路与布局，不抄代码。
- **许可证**：无 LICENSE 文件。
- **约束与红线**：代码不能复制；该仓库根目录不是 App 源码，而是官方 Aurora 皮肤示例（真正的 App 是 Tauri 宿主闭源二进制），只取前端思路。
- **状态**：已落地（Phase 2 顶部导航与发现页：`src/components/TopNav.jsx` + `TopNav.css`、`src/components/Browse.jsx`；封面降级链已落地：`src/native/cover-resolver.js:157/165/175-179` 的无签名 byteimg 模板 `~tplv-shrink:640:0.jpeg` 与 p3↔p6 换边、`heic → .jpeg`）。

### C2. ZainCheung/smovie —— 顶部导航与详情弹窗（UI 层面）

- **上游项目**：ZainCheung/smovie（见 B2）
- **借了什么**（UI 部分）：顶部浮动导航（64px、滚动 >24px 后 220ms 变实色、圆形图标按钮、Windows 标题按钮融进导航栏）；详情 940px 弹窗结构（400px 模糊封面顶 + 海报左/信息右 + 50 集分块）；Hero 轮换 9 秒（与 Aurora 共识值）；页面路由（home / category / search / watch / history / settings / mylist / rank）。
- **怎么借的**：只借思路与数值，不抄代码。
- **许可证**：GPL-3.0。
- **约束与红线**：抄结构不抄配色——smovie 是 Netflix 红（`#e50914`），duanju-zero 保留 amber（`#f2a93b`）+ 16px 圆角，否则撞脸。
- **状态**：已落地（Phase 2：`src/components/TopNav.css:1-11` 64px 高、滚动 >24px 后 220ms 过渡为实色；`src/components/SeriesDetailOverlay.jsx` 全屏浮层详情；字体改 Windows 优先——Segoe UI Variable + 雅黑）。

### C3. margbug01/MyDouyin —— 三 tab 抽屉、贴合视频

- **上游项目**：margbug01/MyDouyin（Go + MyGo 原生七合一，1440★）
- **借了什么**：播放页右侧抽屉（选集 / 弹幕，窄窗时自动变右侧浮层不挤压画面）、“贴合视频 / 去黑边”按钮、刷剧模式交互（抖音式上下切视频、方向键/WASD 播控、按住 `→` 2 倍速、播放时预热下一条）。
- **怎么借的**：只借交互设计。
- **许可证**：Apache-2.0（Go 语言栈不同，只能借鉴）。
- **约束与红线**：“引力场”首页与轮播 + 货架二选一（不并存）。
- **状态**：部分已落地（Phase 2/3：播放页右侧选集/弹幕双 tab 已落地——`src/components/Player.jsx` 的选集 rail + `src/components/DanmakuPanel.jsx` 弹幕 tab；竖屏刷剧切集与预加载见 C4；“贴合视频”按钮与按住 `→` 2 倍速未核实落地）。

### C4. yangbin1322/hongguo-player —— 9:16 竖屏沉浸式（只借交互）

- **上游项目**：yangbin1322/hongguo-player（Go + Vue3 + Wails，5874★，闭源）
- **借了什么**：竖屏沉浸式刷剧范式——信息流式刷剧（滚轮/方向键切集、边刷边预加载、看完自动连播下一集/下一季并记忆断点）、竖屏窗口自动收窄（包住画面、无黑边）、小窗/隐身模式（鼠标移开自动暂停隐藏）、鼠标静止隐藏控制条、解码兜底链思路（硬解→软解自动切换）。
- **怎么借的**：只借交互设计思想，自己实现。
- **许可证**：无许可证、闭源。
- **约束与红线**：**禁反编译其二进制**；无任何代码可借用；仓库不含源代码，只发安装包。
- **状态**：已落地（Phase 2/4：`src/components/FeedPlayer.jsx` + `FeedPlayer.css` 刷剧模式；进刷剧自动切竖屏、出刷剧恢复进入前尺寸——`main.js:6027` 的 `set-window-layout` IPC，portrait/landscape 双向切换并保存恢复前 bounds；小窗置顶——`src/App.jsx:72/178/324` 的 `alwaysOnTop` 状态，播放页与 FeedPlayer 共用）。

### C5. zhaokangbo/hongguo-rust —— 榜单、刷剧流、弹幕透明度

- **上游项目**：zhaokangbo/hongguo-rust（Rust + Tauri 2 + libmpv，GPL-3.0-only，约 1★）
- **借了什么**：十大榜单分组（热播/真人剧/漫剧/AI 剧 + 新剧/热搜/必看/收藏/臻果/预约）+ Top 100 分页 + TOP 1–3 金银铜牌、推荐刷剧流（启动即播、预加载下 2 部、540 部去重）、弹幕透明度三档（95% 清晰 / 75% 适中 / 50% 柔和）、进度条缩略图预览、顶部浮动导航数值（68px、滚动 >28px 变实色毛玻璃）。
- **怎么借的**：只借思路。
- **许可证**：GPL-3.0-only。
- **约束与红线**：项目极新（2026-12-04 才出现）、单作者、未经长期验证；只取 UI 思路，不取代码；抄结构不抄配色（它是 Netflix 红，无 amber、无大圆角）。
- **状态**：部分已落地（弹幕透明度三档已落地——`src/components/danmakuModel.mjs:4-5` 的 `DANMAKU_OPACITY_PRESETS = [95, 75, 50]`，文件头注明来源 hongguo-rust；榜单页 `src/components/RankingsView.jsx` 存在，榜单分组细节未逐项核实；进度条缩略图预览未核实落地）。

### C6. Minireel/HGhub —— 9:16 手势状态机（只借参数）

- **上游项目**：Minireel/HGhub（Rust + Tauri 2，13024★，生态规模第一）
- **借了什么**：竖屏刷剧手势完整状态机——一次手势只切相邻一项、提交阈值 ≥60px 或 ≥16% 高度（或 ≥32px 且速度 >0.55px/ms）、220ms 归位动画、无下一项时回弹系数 0.2、长按临时 2x（可锁定）、桌面端鼠标闲置 2.8 秒自动隐藏全部 UI、底部面板（detail / episodes / playback / more，面板打开时暂停手势）。
- **怎么借的**：只借交互参数，不抄代码。
- **许可证**：PolyForm Noncommercial 1.0.0（未声明/非商业）。
- **约束与红线**：代码不能复用；Rust 栈与 Electron/JS 栈不通。
- **状态**：已落地（Phase 4：参数逐项落在 `src/components/FeedPlayer.jsx:22-25` 文件头与 `:56-59` 常量——`SWIPE_COMMIT_PX = 60`、`SWIPE_COMMIT_FRACTION = 0.16`、`SWIPE_FAST_VELOCITY = 0.55`、220ms 归位、回弹 0.2、2.8 秒闲置隐藏 UI）。

### C7. yuchen0x1/hongguo-pc —— 命令面板、老板键、设置搜索

- **上游项目**：yuchen0x1/hongguo-pc（Electron 45 + React 19，GPL-3.0，13★，hongguo-drama 的社区二开）
- **借了什么**：Ctrl+K 命令面板（分组结果、全键盘操作）、老板键 + stealth 小窗（移开暂停隐藏、移回继续）、设置页关键词搜索（输入即按关键词过滤 14 个分类锚点）、竖屏模式参照（工具栏一键切竖屏）。
- **怎么借的**：只借交互设计。
- **许可证**：GPL-3.0。
- **约束与红线**：它的左栏导航（214px 浅色侧边栏）与 v3.0“去侧边栏”方向相反，不取布局，只取上述交互点。
- **状态**：部分已落地（命令面板 `src/components/CommandPalette.jsx` 存在，键盘操作 ArrowUp/Down/Enter/Escape；设置关键词搜索已落地——`src/components/Settings.jsx:342/373` 按标题 + 关键词过滤分类锚点；老板键模块 `src/native/boss-key.js` 存在；Ctrl+K 绑定键与竖屏一键切换未逐项核实）。

### C8. songdx1019-star/hongguo-desktop-player —— 透明小窗（只借交互）

- **上游项目**：songdx1019-star/hongguo-desktop-player（Windows 便携版，6★，二进制 only）
- **借了什么**：透明小窗（整窗透明度 30%–100%，Shift+滚轮每次调 5%，主窗/小窗分别记忆外观配置）、Ctrl+D 全局隐藏/恢复（恢复遵循隐藏前状态：暂停仍暂停、播放则续播）。
- **怎么借的**：只借交互设计。
- **许可证**：无许可证、二进制 only。
- **约束与红线**：**不要反编译其二进制**；代码不可借用。
- **状态**：未核实落地（Phase 5 定稿时未逐项核实代码落点；小窗置顶本身已落地，见 C4——那是另一条借鉴线，不算在本条名下）。

### C9. liangzai-kk/hongguo-short-drama-desktop —— 主题与选集细节（只借交互）

- **上游项目**：liangzai-kk/hongguo-short-drama-desktop（Qt，236★，闭源）
- **借了什么**：五套主题思路、选集网格切集后不跳回顶部（只换高亮）、剧场信息流形态（卡片直接给集数、简介与热度）、系列剧各季自动归组。
- **怎么借的**：只借交互设计。
- **许可证**：无声明、闭源。
- **约束与红线**：**不要反编译**；实时超分/补帧（720P/1080P 的源出 2K/4K）是远期能力（需显卡），本次不做。
- **状态**：未核实落地（Phase 5 定稿时未逐项核实代码落点；超分远期，不做）。

### C10. frostming/dsh-hongguo —— 滚轮音量、侧边栏形态

- **上游项目**：frostming/dsh-hongguo（DSH 插件，MIT，207★）
- **借了什么**：滚轮调音量 + 中央胶囊 OSD（显示“音量 x%”+ 进度条）、480px 侧边栏“边工作边看”形态、一集放完自动接下一集并自己开播。
- **怎么借的**：思路借鉴。
- **许可证**：MIT。
- **约束与红线**：它是 DSH（桌面智能体宿主）插件形态，非独立桌面应用；只取交互，不取架构。
- **状态**：部分已落地（滚轮调音量已落地——`src/components/Player.jsx:995` 的 `wheel` 监听；自动连播下一集已落地；480px 侧边栏形态未取，与 v3.0 去侧边栏方向相反）。

### C11. sunnysky123/hongguo-web —— 下载进度卡片、加载更多

- **上游项目**：sunnysky123/hongguo-web（Node 零依赖网页版，MIT，104★）
- **借了什么**：下载进度卡片 + 角标（按钮角标显示进行中的任务数）、“加载更多”卡片（显式点击而非滑动到底自动加载）、密钥获取非阻塞状态行（退避重试提示，不把用户卡在空卡片上）、续播提示（封面左下角标“看到第 N 集”）。
- **怎么借的**：思路借鉴。
- **许可证**：MIT。
- **约束与红线**：它是网页版；只取 UX 思路。
- **状态**：未核实落地（Phase 5 定稿时未逐项核实代码落点；下载任务列表 UI 本身已落地，见 D1——那是另一条借鉴线）。

### C12. tsukiyo-zero/hongguoTV —— TV 遥控语义、跨季连播提示

- **上游项目**：tsukiyo-zero/hongguoTV（Kotlin TV + Mac，GPL-3.0，345★）
- **借了什么**：播放器键位语义（↑↓切集、确定=暂停+菜单、Esc 逐层关）、选集 20 集一组 × 每行 10 列、跨季连播底部单行提示（不抢焦点、按 ↑ 可取消本次连播）、遥控器三栏搜索思路、播放失败快速恢复（保留原因、阶段和操作，直到真正输出首帧才清除）。
- **怎么借的**：只借交互语义，不取布局。
- **许可证**：GPL-3.0。
- **约束与红线**：TV 端布局不取；局域网伴机转码（果映伴机）不做。
- **状态**：部分已落地（Esc 逐层关已落地——`src/components/Player.jsx:1879` 与 `src/components/SeriesDetailOverlay.jsx:146`；M 静音、滚轮音量与中央 OSD 见 Phase 2 播放页；选集分组与跨季连播提示未逐项核实）。

### C13. OOIUa/hongguo-android —— 三套主题、横屏全屏

- **上游项目**：OOIUa/hongguo-android（Kotlin + Jetpack Compose + Media3，GPL-3.0，256★）
- **借了什么**：三套主题各配独立布局的思路、横屏全屏顶栏（剧名/集数/时间/电量）、长按临时加速（松手恢复）、清屏播放（双指外拉只显示视频画面）、竖屏保留状态栏/横屏全屏。
- **怎么借的**：只借交互设计。
- **许可证**：GPL-3.0。
- **约束与红线**：移动端布局不取；三套主题是远期（本次先做深色一套）。
- **状态**：未核实落地（Phase 5 定稿时未逐项核实代码落点；三套主题远期，不做）。

### C14. skydeadpeng/hongguo-android-cast —— 控制条紧凑化

- **上游项目**：skydeadpeng/hongguo-android-cast（Android/TV/WebView，GPL-3.0，277★）
- **借了什么**：控制条紧凑化数值（底部占屏约 35% 缩减至约 13%、主操作 1 排 + 次级 1 排细标签、点按立即隐藏不必等 4 秒）、长按临时 2× 倍速松手复原、DLNA 投屏形态参考。
- **怎么借的**：只借交互数值。
- **许可证**：GPL-3.0。
- **约束与红线**：投屏是远期（本次不做）；移动端布局不取。
- **状态**：未核实落地（Phase 5 定稿时未逐项核实代码落点；投屏不做）。

---

## D. 下载与任务系统

### D1. parallelpan/hongguo-downloader —— 下载任务系统设计（文档借鉴）

- **上游项目**：parallelpan/hongguo-downloader（纯文档/展示仓库，1200★）
- **借了什么**：表级任务队列（CAS 乐观锁 + 心跳超时回收，少一个中间件就少一类故障）、下载与整包打包解耦（按需生成 ZIP、打包前逐集校验、缺失即回退失败）、任务语义（每集独立状态、失败自动重排、已完成跳过、同剧同集自动复用运行中的任务、失败集可单独重试）。
- **怎么借的**：设计思想借鉴、本地化重写（本地 JSON 任务表，不引 SQLite、不引 Redis）。
- **许可证**：CC BY-NC 4.0（仅文档）。
- **约束与红线**：**文档文字、截图、架构图不可大段复制进对外文档或商用**（需署名、不得商用）；架构模式（表级队列、下载与打包解耦等）属于思想/方法，不受该许可垄断，可借鉴。另注意其 LICENSE 内署名来源写的是另一仓库地址（疑似转载/改名），署名时以实际来源为准并保留原作者信息。
- **状态**：已落地（Phase 3 任务表：`src/native/download-task-store.js` 510 行，本地 `download-tasks.json`，CAS 状态机、并发 3、心跳超时回收、崩溃恢复；Phase 4 断点续传接线：`src/native/download-resume.js` 131 行，`main.js:56` 引入，Range 续传 + content-range 校验 + 启动时无 retryAt 的中断任务转回 pending 自动续跑；`download-task-store` / `download-resume` / `codec-capability` / `cover-resolver` 四组测试 47/47 通过）。**流式 ZIP 导出不做**（Phase 4 决策：`archiver` 不在依赖里，全仓无任何引用；没有任何功能需要 ZIP 导出，整剧导出形态是已有的 merged.mp4；为不存在的功能加依赖不值）。

### D2. zhenyong97/hongguo-downloader —— 下载管理 UI

- **上游项目**：zhenyong97/hongguo-downloader（Electron 28 + React 18，GPL-3.0，204★）
- **借了什么**：下载管理任务系统完整清单（顶部实时统计“进行中 / 已完成 / 失败”、9 动作工具栏且数量写进按钮文案、扫描目录补登记、快速/兼容两种合并）、选集区间语法（`1-50`、`1-10, 25, 30-45`）、未下载集点一下在线播放（只放内存、不写磁盘，播完自动连播）。
- **怎么借的**：思路与 UI 借鉴。
- **许可证**：GPL-3.0。
- **约束与红线**：它是上游同源项目；壳是原版结构（左侧深色边栏 + 5 项 MENU），不取壳，只取页内组件。
- **状态**：部分已落地（Phase 2/3：下载管理任务列表 UI 已落地——`src/components/DownloadManager.jsx` 按任务状态分组显示；选集区间语法未核实落地）。

---

## E. 弹幕

### E1. dawei233/hongguo-drama —— 时间轴弹幕实现（已有署名，必须保留）

- **上游项目**：dawei233/hongguo-drama（固定提交 `c884fab6c6e36ad38173e251738b9b35f958383f`）
- **借了什么**：官方时间轴弹幕客户端实现（`comment/list/{vid}/v1/`、按 `offset_time` 投放、分页 90 条/页、上限 40 页/3000 条、5 分钟成功缓存）与弹幕签名（X-Gorgon / X-Argus / X-Ladon，含 Gorgon RC4“赋值而非交换”的刻意保留 bug、SM3 纯 JS 实现）。
- **怎么借的**：代码继承（fork 时已包含）+ 保留署名。
- **许可证**：GPL-3.0。
- **约束与红线**：**必须保留署名**——文件头注释（`danmaku.js`、`danmaku-sign.js` 的来源与提交 hash）、`THIRD-PARTY-NOTICES.md` 的弹幕一节；删署名即违反许可。弹幕断了只丢弹幕、不影响播放（`danmaku.js` 任何失败都返回 `success:false` + 人话说明、不抛异常）。
- **状态**：已落地（v2.0.7 基线；Phase 3 弹幕面板定稿：`src/components/DanmakuPanel.jsx` 为唯一弹幕面板，`Player.jsx` 内联占位版已删净，含弹幕列表、快捷设置、重试/加载更多、逐条屏蔽；轮播高赞优先；不透明度 95/75/50 三档见 C5；时间模型仍 85px/s 墙钟 delta。**发弹幕不做**——匿名发不了，需登录；`DanmakuPanel.jsx` 文件头已写明不含发送框。签名链路测试见 §J：djapi / danmaku-sign 等 6 组 86/86 通过）。

---

## F. 解码

### F1. wxyzh/ffmpeg-bvc2 —— ByteVC2 解码补丁（条件触发）

- **上游项目**：wxyzh/ffmpeg-bvc2（FFmpeg 补丁，10★）
- **借了什么**：107 行补丁产出的 bvc2 解码器思路（容器层把 MP4 四字码 `bvc2` 映射到新增的 `AV_CODEC_ID_BVC2`，复用 VVC 解码器；`bv2C` 盒内数据按 4 字节长度前缀切分 NAL）。
- **怎么借的**：sidecar（预编译 ffmpeg-bvc2 随包发，Node `child_process` 调用转码/探针），不改 JS 技术栈。
- **许可证**：仓库内无 LICENSE 文件；产物 GPLv3（patch 源自 GPLv3 的 librempeg，构建用 `--enable-gpl --enable-version3` 且含 libx264）。
- **约束与红线**：**条件触发才做**——仅在实测红果下发的流以 ByteVC2 为主时追加（现阶段仍以 H.265 为主）；sidecar 分发须随附/提供对应源码（patch + `UPSTREAM_COMMIT` 指明的上游提交 + 构建脚本）与许可证文本；不可静态链进闭源主体。
- **状态**：未做（评估完成，结论不做：Phase 4 实测 26 集、104 个变体，104/104 hevc、0 bytevc2，见设计文档附录；已有兜底足够——`src/native/bytevc2.js` 的 Librempeg 转码路径能处理万一出现的 bytevc2-only 单集）。

### F2. librempeg/librempeg —— ByteVC2 解码上游正本（参照源）

- **上游项目**：librempeg/librempeg（FFmpeg fork，148★）
- **借了什么**：bvc2 解码实现（已用于 duanju-zero 的 `bytevc2.js`，1080p 全片转码已验收约 18.2 秒；仅当片源只有 ByteVC2 时转 H.264，音频直拷）。
- **怎么借的**：参照源（ffmpeg-bvc2 补丁的上游）；不直接用整个 librempeg。
- **许可证**：GPLv3+（部分文件 MIT/X11/BSD；可选组件 AGPL）。
- **约束与红线**：不建议直接用整个 librempeg（171 MB 源码 + 13 万提交历史、跟进独立演进分支，维护成本更高）；AGPL 可选组件须避开启用；FFmpeg + x264 二进制的 GPLv3 合规义务见 `THIRD-PARTY-NOTICES.md`（随 Release 提供完整对应源码）。`build/ffmpeg/` 内已含 `LIBREMPEG-NOTICE.txt`、`LIBREMPEG-COPYING.AGPLv3`、`LIBREMPEG-COPYING.GPLv3`、`LIBREMPEG-LICENSE.md`。
- **状态**：已落地（`bytevc2.js`）；作为参照源持续跟踪。

---

## G. 运行时第三方服务（非开源代码借鉴）

### G1. djapi（djapi.999888456.xyz）—— 第四环解析兜底

- **上游项目**：djapi（第三方解析服务，`djapi.999888456.xyz`）
- **借了什么**：解析服务——App 签名接口之后加一路解析，返回 `key_urls[]`（直链 + kid + `spade_a`），用同一套 `spade_a → 16 字节 AES key` 算法算出内容密钥，复用已有的 FFmpeg 解密通道。
- **怎么借的**：运行时服务依赖（非开源代码借鉴）。
- **许可证**：不适用（第三方服务；运营者未知、无 SLA）。
- **约束与红线**：用户 2026-12-05 已定留着，不从默认取源顺序里拿掉；请求经其手可见；无 SLA、随时可能消失；指定清晰度且不允许降级时本环被跳过。取源顺序以 `main.js:315` 为准：`['openhongguo', 'sdk', 'app', 'djapi', 'web']`。
- **状态**：已落地（第四环；签名链路测试见 §J，djapi 5 条真值向量全过）。

---

## H. 仅作参考、未借鉴

| 项目 | 为什么只作参考 |
|---|---|
| gybeyond1/veyra（196★，GPL-3.0） | 短剧聚合播放器先例、私密模式。形态不合（Android 客户端 + 独立后端服务），与 duanju-zero 的桌面单机形态不通；只作产品形态参考，未借鉴代码或设计。 |
| 其他仅 README 粗读的项目（M4St3r0/hongguo-downloader、StriveToLearnCode/hongguo-short-drama-macos、seanshigit/hongguoTV-livingroom、henson957/Hongguo-player-TV、yxt02/hongguo-drama-linux、wangjs-jacky/hongguo-player） | 未深挖源码，未列入借鉴；以后如有借鉴再补记。 |

---

## I. 二进制依赖与许可证总表（指向文件）

本文件记录的是**项目借鉴**（从哪个上游项目学了什么）。二进制组件与 npm 依赖的许可证，
见 **`THIRD-PARTY-NOTICES.md`**（仓库根目录，与本文件并列），其中包括：

- Electron、React、axios、electron-updater（MIT）
- openhongguo（Apache-2.0，见 A5）
- @libmedia/avplayer（LGPL-3.0-or-later；软解播放器，WASM 资源构建时拉取、SHA256 校验）
- FFmpeg + x264 内置二进制（GPLv3-or-later；最重的合规项，随 Release 提供完整对应源码）
- librempeg（AGPLv3+ 命令行程序；见 F2）

**两个许可证不一致要记牢**：hongguo-open-player（README 徽章 GPL-3.0 vs LICENSE 文件 AGPL-3.0，**以 LICENSE 文件为准**）；drpys（`package.json` 写 MIT vs LICENSE 文件 GPL-3.0，**以 LICENSE 文件为准**）。

Phase 5 许可证验证（2026-12-05，只验证、不改 `THIRD-PARTY-NOTICES.md`）：`package.json` 16 个直接依赖（3 运行时 + 13 开发）已逐项核对，全部在 `THIRD-PARTY-NOTICES.md` 中有条目（版本一致，见验证报告）；无 AGPL 代码混入（open-player 标志性实现标识 0 命中）；无无许可证代码混入（Aurora / hongguo-player / HGhub 等只借思路）；GPL 署名基本齐全，缺失项见验证报告（SDK helper 的 phone_account 源码子集自身许可证未在 TPN 中明示；5 个开发依赖未标版本）。

---

## J. 签名对照验证（Phase 5，2-7 未触发、只留报告）

签名没出问题，2-7 不改代码。本节只记录对照验证的结果，供以后签名出问题时作起点。

- **Spade-A 交叉验证（1-6）仍成立**：2026-12-05 重跑 `node scripts/check-spade-vectors.cjs`，**34/34 通过**（`ALL CHECKS PASSED`，退出码 0）。其中 A1–A5 为 5 条真实向量：`hongguo.js` 的 `deriveKey`（滚动种子 `w11 = 0x55, w12 = 0xfa, w10 = 0xeb`，`src/native/hongguo.js:1280`）在 5 条真值上与 0xfa 派生一致；B1–B5 为 djapi 的 `hongguoContentKey` 同 5 条真值；C 组为 drpys / hongguoTV Kotlin / hongguoTV Swift / smovie Go / hongguo-open-player / openhongguo / zhangbaio / 咱们 hongguo.js / 咱们 djapi-source.js 九方常量重算 5/5；D 组确认 246/250 两支只差 byte0、key 相同；E/F 为 spade URL KDF 与解密向量；G1–G5 为各环含 0xfa 种子与 64 字节常量的静态断言；H1/H2 为 ver2 合成输入被拒绝（`deriveKey` 返回 null、djapi 抛“版本暂不支持”）。
- **四环签名链路在 Phase 1–4 改动后未被破坏**：2026-12-05 抽跑签名相关单测——`djapi-source` / `danmaku-sign` / `hongguo-search` / `hongguo-app-search` / `app-source-pacing` / `app-source-video-tab` 六组 **86/86 通过**；Phase 1–4 新模块单测——`stream-decrypt-proxy` / `protocol-profile` / `route-health` / `streaming-playback` 四组 **39/39 通过**，`cover-resolver` / `download-task-store` / `download-resume` / `codec-capability` 四组 **47/47 通过**；`scripts/check-app-request-log.cjs` **10/10 通过**。未跑全量 `npm test`（基线 3 个已知预存失败未在此复核）。
- **署名链**：签名与 Spade 算法的改编来源见 `src/native/licenses/NOTICE.txt`（drpys 固定提交、`LICENSE.drpys.txt`；N3urda/hongguoTV 各固定提交；tsukiyo-zero/hongguoTV；ch6vip/novel-sound）与 `THIRD-PARTY-NOTICES.md` 的“App 片源签名及 Spade 算法”一节。

---

*本文件由 duanju-zero v3.0 融合计划维护。Phase 5 定稿（2026-12-05，随 v3.0.0）；每 phase 落地一项、这里就记一项。*
