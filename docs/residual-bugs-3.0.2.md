# duanju-zero 3.0.2 残留 bug 审计清单

来源：2026-12-05 21:43 三路并行只读审计（未改文件），结论是真 bug。
背景：duanju-zero 3.0.2 的引擎已原样搬进新项目 `src/core/`，所以下面这些 bug
也一起搬过来了。本文件只记录、不修；每项标注归属 phase，修的时候按归属 phase
认领，不要提前跨 phase 动手。

状态标记：✅ 已修（写清在哪修的）　⏳ 待修（留给归属 phase）

## Phase 1 已修（2026-12-05，主进程薄壳范围）

| # | 问题 | 修法与落点 |
|---|------|-----------|
| ✅ P1-1 | 主进程没有任何未捕获异常处理，偶发抛错直接静默退出、不留报错 | `main.js` 顶层加 `process.on('uncaughtException' / 'unhandledRejection')`：写崩溃日志文件（user-data/logs/crash-YYYY-MM-DD.log，app 未就绪时退到系统临时目录）+ `dialog.showErrorBox` 后再退出；处理函数防重入。`createWindow()` 里 `loadFile`/`loadURL` 加 `.catch`：记日志 + 弹框 + 退出，不留空白窗口 |
| ✅ P1-2 | preload 没暴露 platform，`window.electronAPI.platform` 永远 undefined | `preload.js` 的 `hongguoCore` 补 `platform: process.platform`；占位 App 启动时自动调一次 `core.ping` 验证通路并显示 platform |

以下两项在审计原文里与上面两项并列，但在新薄壳里没有对应逻辑，故无处理点，
不是漏修：

- `syncMainWindowScale()` 调 `getCurrentSettings()` 放进 try：新薄壳 `main.js` 里
  没有 `syncMainWindowScale` / `getCurrentSettings` 对应逻辑（duanju-zero 旧壳才有）。
- `get-app-info` 不用动态 `import()` 加载 asar 内 `.mjs`：新薄壳没有 get-app-info
  路、没有 `.mjs` 文件、没有动态 `import()`；后续如需应用信息，走 `core.*`
  动作经 IPC 取，不在 preload 里动态 import。

## bytevc2 最先修（Phase 2 取流/播放）

✅ 已修（Phase 2，修法②）：`codec-capability.js` 加 `librempegAvailable`
标志位（默认 `null` = 未知，按旧行为放行 bytevc2；`false` = 已确认不存在
→ `isCodecPlayable('bytevc2')` 返回 false，`filterCodecCandidates` 过滤掉
bytevc2 候选、有其它编码变体时优先用）；`service.init` 启动时探一次
（`detectLibrempegAvailable` 查 `bin/librempeg[.exe]` / `resources/bin/librempeg[.exe]`）。
测试：`codec-capability-bytevc2.test.cjs`（6 项全过）。

修法①未做，记为“待 Windows 构建步骤”：沙盒无 `x86_64-w64-mingw32-gcc`
交叉编译器，且构建需联网拉 librempeg 源码/x264/编解码头文件，沙盒里编不出
Windows 版 `librempeg.exe`，不造假文件占位。若以后走了①，打包脚本必须校验
`resources/bin/librempeg.exe` 存在、缺失即构建失败。

⏳ 原问题：发版里没有解码 bytevc2 用的 `librempeg.exe`（只有 ffmpeg/ffprobe，LICENSE
打进去了、二进制没打进去），取到 bytevc2 流（1080p/4K 行常见）时抛
`LOCAL_MEDIA_TOOL_ERROR` 且列为 terminal 错误、不重试不换候选，一次即死。
这不是 3.0.x 回归（2.0.7 里也有），是旧坑。

修法二选一：

1. 真把 `librempeg.exe` 编出来打进包：跑 `build-librempeg-source.sh`，打包脚本
   校验 `resources/bin/librempeg.exe` 存在、缺失即构建失败；
2. 没 librempeg 时把 bytevc2 候选降级/过滤掉（`filterCodecCandidates` 里
   `isCodecPlayable('bytevc2')` 改为依赖 librempeg 是否存在）。

相关位置（duanju-zero 3.0.2 坐标）：`main.js:2365-2368`、`:2326-2360`、`:1155`、
`:4067`、`:3671-3675`；`hongguo.js:975-989`；`codec-capability.js:60-65`；
`scripts/setup-ffmpeg.js:26-30`。

注意：沙盒里无法验证当前热门剧 bytevc2 命中率，需真机确认，不用现在追问用户。

绑定决策（见 `docs/product-decisions.md`）：用户已定“播放默认最高画质”
（最高档常是 bytevc2 编码），且他那台电脑没有 HEVC 扩展（免费 OEM 版装不上、
收费版没买），H.265 内容基本都走转码回落。bytevc2 修法不到位，
“默认最高画质”反而会让播放更容易失败——所以本项必须在播放 phase 之前到位。

## 设置保存被代理锁死（设置 phase）

⏳ `saveSettings` 先对整份设置做 `validateProxyDraft` + 15 秒代理重应用，任一步
失败就抛错不落盘——改一个无关设置也会被存量非法代理配置卡住。

修法：只在代理相关键真的变了才跑校验/应用；或把代理校验失败降级为只警告、
不阻塞其他键落盘。

## 播放器耗尽标记按集不按档（UI/播放器 phase）

✅ 已修完（online 变体 Phase 5，local-first 变体 Phase 6）：online 用例的修法见
下文；local-first 变体是同类真 bug——本地文件解码失败置位耗尽标记后，经
`reconnectOnce` 第二分支（本地→在线回落）切到在线 1080p，但该分支不清标记，
后续在线解码错误直接撞标记停在 1080p，到不了 720p/auto。Phase 6 修法：只在
“本地→在线”源切换时清零（本分支每集最多一次；标记会在后续在线转码失败时由
`tryAutoCompat` 的 force 路径重新置位，不复活无限转码循环）；pristine 8.5
亲手复核同败（39/41），修完新项目 `check-player-online-quality` 41/41。

原问题：`Player.jsx` 的 `tryAutoCompat` 一进函数先查
`autoCompatExhaustedRef.current === episodeKey`，命中直接 `setDecodeFailed(true)`
返回，不再尝试 `reconnectOnce()` 降档；耗尽标记只在切集/重试/手动切画质/
手动“转码后播放”四处清零，降档走的 `reconnectOnce() → startOnlinePlay(qualityIndex+1)`
全程不清零。

后果：1080p 转码两次后标记耗尽 → 降到 720p 成功 → 下一次解码错误即撞上耗尽标记
永久卡死，永远到不了 auto 档（测试已复现：自动画质下连续 18 次解码错误，
期望 `1080p→720p→auto`，实际卡在 `['1080p','720p']`）。

修法：改产品代码不改测试。

1. 在 `reconnectOnce` 的画质递进分支里，确认要降档时先把
   `autoCompatExhaustedRef.current` 置空再 `startOnlinePlay(..., next)`；或
2. 把耗尽标记的 key 改成按档记（含当前 `playbackQuality`）。

关键约束：只允许档位变化时清零，绝不能在每次 `startOnlinePlay` / `resetPlayback`
里无条件清——否则复活无限转码循环。修完必须全量重跑 `check-player-*.cjs`。

关键约束（2026-12-05 22:16，用户补定）：修本项时只能修标记逻辑，绝不能把
自动连播 + 季末预取的逻辑改坏——无缝切换下一集（`playback.prefetch` 提前备好
下一集的流式计划，切集直接续上）与自动搜索下一季（`catalog.nextSeason` 按季
关联找下一个 `series_id`）是播放体验的核心；耗尽标记的清零点只能落在档位
变化处，不能落在切集/预取/季末续播的链路上。

用户机器事实（见 `docs/product-decisions.md`）：他没有 HEVC 扩展，转码回落
（auto-compat / “转码后播放”）是他的主路径，不是边缘情况。修本项时别把转码
路径修坏了；转码回落有性能或体验问题（比如转码等太久）要在回报里写清楚。

## 流式缓存记账 + 无 Range 整分配（Phase 2/播放 phase）

✅ 已修（Phase 2）：

- `serveRange`（`streaming-playback.js`）无 Range 时改按 512 KiB 切片流式供片
  （ReadableStream + pull 背压，第一片先拉、拉不到直接抛错，handler 回 502），
  不再一次性 `Buffer.alloc` 整集内存；测试：`streaming-playback-streaming.test.cjs`
 （1.2 MiB 文件按 ≤512 KiB 切片拉取、读出第一块时最后一片还没拉、输出与真值一致）。
- 记账：`createStreamingPlan` 返回 `memoryBytes`（moov + ftyp + 样本表估算，
  不是整集大小），`streamingMemoryBytes(plan)` 供缓存记账用；没有该字段的旧 plan
  退回 `plan.size`（偏保守的高估，不少记）。
- 薄壳 `main.js` 里没有 onlineCache、没有 `entry.size = plan.size` 的对应点
  （3.0.2 坐标 `main.js:3765` 在新项目无 counterpart）；播放 phase 建在线缓存
  时必须按 `plan.memoryBytes` 记账，绝不能按 `plan.size` 记——规则已写进
  `streaming-playback.js` 模块头注释。

⏳ 原问题两处：

- `main.js:3765`：`entry.size = plan.size`——流式条目只占内存一个 moov + 64KB
  探针，却按完整文件大小计入 300MB 在线缓存预算。
- `streaming-playback.js:145-180`：`serveRange` 无 Range 时
  `readRange(plan, 0, total)`；`stream-decrypt-proxy.js:837`：
  `Buffer.alloc(clampedEnd - start)`——无 Range 的 GET 一次性分配整集内存，上限 1GB。

修法：流式条目记账改记实际内存占用（或 size 与 memoryBytes 分开）；
`serveRange` 无 Range 时改为流式响应/分片拼，不要整分配。

## 小项（各归属 phase）

| # | 问题 | 归属 |
|---|------|------|
| ⏳ | `main.js:4225`：`prepare-online-play` 返回的 `streaming` 字段是反的（`streaming: !!entry.playInfo` 应为 `!!entry.streamingPlan`） | 播放 phase |
| ⏳ | profile 引擎已完整但运行时没接线——要么等发布位置定后再接线，要么先把设置页“协议 profile 检查”文案改成“动态取源包状态” | 说明：新项目 Phase 1 已把 profile 接线做完（`service.init` 加载随包基线 + Ed25519 验签，`core.profile` 可查状态）；只剩设置页文案那半句，留给 UI phase |
| ⏳ | `getDefaultSettings` 补 `show_danmaku_controls: true` | 设置/UI phase |
| ⏳ | `streaming_enabled` 默认 true 但设置页无开关（确认常开是产品决定就删键） | 设置 phase |
| ⏳ | `app_updates_enabled` 死键处理 | 设置 phase |
| ✅ | `cover-resolver.js:826-849`：`evictCover` 对 `file://` 地址无效（先反查回源 https 再逐出） | 封面 phase（Phase 3 已修）：`reverseLookupFileUrl` 先查内存索引、再按磁盘 URL 缓存各候选地址的 SHA1 扫 `covers/` 反查；反查不到时直接删文件本身；URL 缓存逐出时用候选链判等（尺寸改写变体也认）。测试：`cover-resolver.test.cjs` 两项（file:// 逐出后重解析、反查不到删文件不抛错） |
| ✅ | `covers.json` 磁盘 URL 缓存无上限（写盘时顺带清过期条目） | 封面 phase（Phase 3 已修）：`saveDiskUrlCache` 写盘时 `pruneDiskUrlCache` 清过期条目；另加 `MAX_URL_CACHE_ENTRIES = 2000`，超限丢最旧。测试：`cover-resolver.test.cjs`（过期清掉 + 2005 条写盘后剩 2000 条、最旧的被丢） |
| ✅ 引擎侧 / ⏳ 渲染层 | `coverImageModel.mjs` 两个 Map 无上限（加条数上限） | 封面/UI phase：引擎侧已确认有上限——`memoryUrlCache` 与 `memoryByteIndex` 均 360 条（写时删最旧），Phase 3 复核；`pendingCovers` / `pendingDownloads` 是进行中去重表（非缓存），由调用方并发与预解析 3 路并发自然封顶，不另加会破坏去重的上限。渲染层模型（`coverImageModel.mjs`）在新项目不存在（duanju-zero 旧壳坐标），重建渲染层时再加条数上限，留给 UI phase |
| ⏳ | `App.jsx:88`：`getAppInfo()` 补 `.catch` | UI phase（duanju-zero 旧壳坐标；新项目占位 App 的 `core.ping` 调用已有 `.catch`） |

## 测试 artifact，不用修产品

- `check-redirect-security` 与 `check-web-media-guard` 在沙盒里失败是代理/DNS
  artifact（`NODE_USE_ENV_PROXY=0` 即全过），产品代码不用动；想让沙盒里变绿只改测试侧。
- `check-player-online-quality` 那 2 项失败是真 bug（就是上面“播放器耗尽标记按集
  不按档”那项），修产品代码、不改测试。Phase 6 结论：online 变体 Phase 5 已修、
  local-first 变体 Phase 6 已修，`check-player-online-quality` 现为 41/41；
  `check-player-prefetch-ahead` 的 IPC 子用例是测试问题（夹具切片旧单体
  main.js 的 `probeVideoInfo` / `requestMedia` / `onlineSessions`，新薄壳里不
  存在），已按新架构（adapter + service）改写并补了产品缺口（失败结构化
  code/sources 透传，见下文 Phase 6 补记），现为 24/24。

## Phase 6 补记（新项目架构缺口，非 3.0.2 原生）

- ✅ 预取 IPC 丢结构化来源码：`service.call` 原来只回脱敏 message，
  `code`/`sources` 全丢，Player 的画质梯/显式拒绝决策在生产链路拿不到输入
  （EMPTY_RESPONSE 不停降档、HTTP_403 不停重试）。Phase 6 已修：
  `call()` 按白名单透传 code（安全 token）与 sources（只留 `{source, code}`，
  message 丢弃）；适配器 `prepareOnlinePlay` 三处失败返回同样透传。
  测试：`service.test.cjs` 透传用例 + `check-player-prefetch-ahead` 新 IPC
  用例（适配器级真实链路，注入取流失败）。
- ✅ `npm test` 5 个失败全是测试问题（断言旧单体 IPC 通道与旧前端多源模型，
  见 `docs/solution-priority.md` Phase 6 一节），已按新架构改写测试；
  产品代码（danmaku/dramabox/reelshort 适配器）本身全部通过。
  `npm test` 现为 49 文件 / 622 用例全绿；`check-player-*.cjs` 19/19 全绿。

## CI 原则（用户 2026-12-05 21:51 定，针对之前发版总是 Actions 报错）

背景：duanju-zero 每次推库都触发两路 failing Test run（`test.yml`），发两封
失败邮件，原因是 `check-player-online-quality` 一直失败——审计已确认这是真 bug
（播放器耗尽标记那项），不是测试本身的问题。

- Phase 6 结论：`npm test` 622/622、`check-player-*.cjs` 19/19 全绿，符合“精简、
  能变绿”的条件，放了一个最小的 `.github/workflows/test.yml`（只跑 `npm test`，
  不含发版/打包/上传；旧库那堆 workflow 一律没照搬）。沙盒里无法跑 GitHub
  Actions，第一次推送后的实际变绿情况由构建协调员在推库后确认；若 CI 侧
  出现环境差异导致失败，宁可先撤 workflow 也不让失败邮件常驻。
- Phase 1 不加任何 workflow，也别照搬旧库那堆 workflow（`docker.yml`、
  `release-*.yml`、`upload-*.yml`、`frozen-*.yml` 那些都不适用新项目）。
- 新项目的 CI 要精简、要能变绿：第 3 项（耗尽标记）修完后，
  `check-player-online-quality` 应该能过；接线时确认 `npm test` 全量在新项目里
  是绿的，再决定要不要放一个最小的 `test.yml` 进去。
- 如果 CI 一时半会儿变不绿，宁可先不放 workflow，也别让每次发版都收失败邮件。

## 审计确认没问题的点（不用重复查）

- 3.0.1 UI 残留 0；
- preload 126 个 invoke 与 handler 总数 126 完全对应；
- 启动初始化各处都有兜底；
- UI↔引擎接线完整；
- 封面链路（去重、15 秒失败缓存、7 天成功缓存、300MB 字节缓存、严格三元匹配）齐全；
- 流式解密 `tryCreateStreamingPlan` 包住全部建计划异常；
- asar 785 个文件齐全。
