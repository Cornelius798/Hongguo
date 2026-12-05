# Hongguo 资源/功能对齐清单（parity checklist）

用户 2026-12-05 21:20 定：**“VIP 那事不管了，反正别人的项目能有什么资源咱们也要有就行了。”**
即资源 / 功能不缺项：调研报告（`~/workspace/scratch/hongguo-new-research.md` §8 最优组合）
里各家项目有的资源与能力，新项目都要有。本文件只列清单，不实现。

状态标记：

- ✅ 已有——引擎底子（Phase 0 已复制进 `src/core/` 的 duanju-zero 自有模块）里已有，待后续 phase 接线
- 🟡 部分——底子有一半（解析/签名/缓存等函数在），链路、策略或 UI 触发点待补
- ⏳ 待补——Phase 0 未带入，需后续 phase 实现或深度逆向补齐

> 验收口径：清单逐项打勾才算对齐；封面 7 项是硬要求（之前吃过亏，不能再出现无封面）。

## 1. 取流（回退链，一个都不能少）

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 1.1 | `video_model/v1/` + 顶层 `video_id` 主通道 | 🟡 部分 | Phase 2 已接：`fetchVideoModelPlayUrl`（`app-source.js`）+ `stream-resolver.js` 编排主通道优先；响应包络未证实，按 4 种形状宽容解析，需真机真网验证；`multi_video_model/v1/` 死活三方冲突未决，只作回退候选 |
| 1.2 | guoapp 回退链：无签名端点 | ✅ 已有 | 回退链整条在 `stream-resolver.js`（`hongguo.fetchPlayUrlSingle`：openhongguo → sdk → app → djapi → web），主通道失败时走 |
| 1.3 | guoapp 回退链：X-Gorgon 签名 App API | 🟡 部分 | 签名函数在 `app-source.js` / `danmaku-sign.js`，未成回退环 |
| 1.4 | 网页 `_ROUTER_DATA` 解析整部 `vid_list` | 🟡 部分 | `_ROUTER_DATA` 解析在 `catalog.js` |
| 1.5 | 目录接口 `/reading/bookapi/directory/all_items/v/` 兜底 `vid_list` 混淆 | 🟡 部分 | Phase 2 已接：`fetchAppDirectoryEpisodeList`（`app-source.js`），`hongguo.js` 分集链 openhongguo → App 详情 → 目录接口 → 官网 → preload；请求形态未证实，需真机真网验证 |
| 1.6 | 登录 cookie 通道 | ⏳ 待补 | 依赖扫码登录（§2） |
| 1.7 | 匿名 360p 兜底 | ⏳ 待补 |  |
| 1.8 | djapi 中继（第四环兜底，用户已定留着） | ✅ 已有 | `djapi-source.js` |
| 1.9 | 网页明文直链 `novelquickapp.com/player/{sid}/{vid}` 并行兜底 | ⏳ 待补 |  |
| 1.10 | openhongguo（Apache-2.0）作签名服务一环 | ✅ 已有 | `openhongguo-source.js` |
| 1.11 | 签名双轨：本地 unidbg 优先 | 🟡 部分 | Phase 2：本地轨 = 现有纯 JS 签名器（Argus/Ladon + V5 Medusa/Helios），未接 unidbg jar（沙盒无 JDK/jar，记为后续步骤）；双轨状态机 `sign-track.js` 已接，本地优先 |
| 1.12 | 签名双轨：连续 3 次取址失败切远程 | ✅ 已有 | `sign-track.js`（阈值 3）；远程未配置时留在本地，如实上报；`stream-resolver.js` 记账 |
| 1.13 | 签名双轨：远程时并行探测本地、连续 2 次成功切回 | 🟡 部分 | `stream-resolver.js`：远程成功后做一次本地探测（全量取流、5 秒预算），连续 2 次成功切回；探测是成功后串行做、不是并行（避免双签竞争），行为等价 |
| 1.14 | 每次签名换新随机设备身份（防静默拉黑） | ✅ 已有 | Phase 2：`playback-device.js` 加 `freshRandomIdentity()`，主通道每次尝试换新身份；测试已验每次 device_id 各不相同 |
| 1.15 | 播放接口空响应递增冷却、倒计时、自动重试，冷却期零请求 | 🟡 部分 | 冷却逻辑在 `app-source.js` / `hongguo.js` / `openhongguo-source.js`；倒计时与 UI 提示待补 |

## 2. 内容（剧库）

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 2.1 | 搜索 | ✅ 已有 | `hongguo-app-search.js` / `hongguo-search.js` |
| 2.2 | 搜索联想最多 8 条 + Ctrl+K 聚焦 | 🟡 部分 | 本机联想在 `SearchPanel.jsx`（搜索历史 + 已浏览剧名，真实数据）；引擎 `search.suggest` 仍 `NOT_WIRED`（联想端点待实测后开通，Phase 6） |
| 2.3 | 榜单：总榜 | 🟡 部分 | `catalog.js` |
| 2.4 | 榜单：真人 / 漫剧 / AI 分类榜 | 🟡 部分 | `catalog.js` 有榜单底子；分类榜待接 |
| 2.5 | 分类频道 | 🟡 部分 | `catalog.js` |
| 2.6 | 详情 / 多季 / 跨季（同系列剧去季号归组，标题完全相同才归组） | 🟡 部分 | `hongguo-creator-album.js`；跨季归组规则待 UI 层落 |
| 2.7 | 历史（按真实时间分组、可搜索分页） | ✅ 已有 | Phase 5 已接：`library.history`（`service.js`，按 `updatedAt` 倒序，含断点/完成态）+ yuchen `watch-history.js` |
| 2.8 | 收藏 / 追更 | 🟡 部分 | 收藏 ✅：`library.favorites`（剧库即收藏，无独立收藏标记）；追更（更新提醒）待补 |
| 2.9 | 续播 | ✅ 已有 | Phase 5 已接：`library.resume`（指定剧/最近一次断点）+ 播放进度持久化在 `src/store.js` |
| 2.10 | 扫码登录（非手机号 + 短信） | ⏳ 待补 | `account-*` 未抄入 Phase 0 |
| 2.11 | 云端同步（官方云端书架与历史，与本机收藏 / 历史是两回事） | ⏳ 待补 | 依赖 2.10 |

## 3. 封面（硬要求：多源降级 + 严格匹配 + 双层缓存 + 分级占位 + 埋点）

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 3.1 | 多源降级（详情 → 搜索 → 榜单 → 镜像 → 公开页） | ✅ 已有 | `cover-resolver.js`：磁盘缓存 → App 搜索 ∥ 镜像详情页 → 存量复活 → 镜像搜索 → 总榜 → 公开页（播放页，须 `firstVid`）；每级严格匹配，每级回落均有测试覆盖。顺序说明：榜单放在镜像搜索之后（榜单页单页 10 秒超时，排前面会把深季主路推出 60 秒动作超时） |
| 3.2 | 严格匹配（标题 + 季 + 集）绝不放宽 | ✅ 已有 | `cover-resolver.js` |
| 3.3 | 磁盘 / 内存双层缓存（键用 `series_id`） | ✅ 已有 | `cover-resolver.js` |
| 3.4 | URL 归一化（Chromium 可显示地址） | ✅ 已有 | `cover-resolver.js` |
| 3.5 | 预解析（详情页打开即整部预解析） | ✅ 已有 | Phase 3 已接：`cover.prefetch` 真实动作（`service.js`）+ `src/core/cover-prefetch.js` 队列（新剧插最前面、第 1 集先解析、去重、3 路并发、上限 500）；`seasons` 参数接其它季，`prefetchNextSeason` 复用 `catalog.nextSeason` 同一套找季逻辑（`findNextSeasonFor`），不重复造轮子 |
| 3.6 | 分级占位永不空白 | 🟡 部分 | 排版卡数据在 `cover-placeholder.js`（确定性取色纯函数），`getCover` 每次返回都带 `placeholder`（有图时供淡入垫底、无图时即兜底）；骨架屏（加载态）属 UI 层，待 UI phase 落 |
| 3.7 | 失败率埋点 + 验收（100 张卡片冷启动零空白、错图率 0） | ✅ 已有 | `cover.stats` 含 `requests/cacheHits/resolved/empty/failureRate/routes` + `prefetch` 队列状态；冷启动验收测试 `src/core/cover-coldstart.test.cjs`（mock 取源 100 卡：空白 0、错图 0，各源 60/10/10/10/10）；真机验证仍待定 |

## 4. 弹幕

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 4.1 | 官方弹幕源 | ✅ 已有 | `danmaku.js` + `danmaku-sign.js`；Phase 4 已接：`danmaku.fetch` 真实动作（按集取弹幕，带时间轴） |
| 4.2 | Danmaku 2.0.10 渲染 | ✅ 已有 | Phase 5 已接：`Player.jsx` 渲染 `OfficialDanmaku` / `CommentDanmaku`（官方源/评论源双通道）；引擎侧规则见 `danmaku-layout.js` |
| 4.3 | 轨道 / 密度规则（固定像素速度、尾随入场不叠字、轨道轮转铺满、高密度自动降字号） | ✅ 已有 | 引擎侧规则（`danmaku-layout.js`，15 项测试覆盖）+ Phase 5 播放器 DOM 渲染层已落 |
| 4.4 | 发弹幕（需登录） | 🟡 部分 | `danmaku.send` 已接：`danmaku-send.js`——未登录返回明确 `NOT_LOGGED_IN`（不静默失败），已登录但通道未接线返回 `SEND_NOT_WIRED`；登录系统与发送端点待账号 phase；评论不做（已定，弹幕覆盖社交层） |

## 5. 下载

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 5.1 | 任务系统 | ✅ 已有 | `download-task-store.js`；Phase 4 已接：`download-runner.js`（泵 + maxConcurrent 3 槽位）+ `download.create/list/pause/resume/cancel` 真实动作，状态机与统计（速度/进度/剩余）已验 |
| 5.2 | 复合区间选集语法 | ✅ 已有 | Phase 4：`download-naming.js` 的 `parseEpisodeSelection`（`1-50`、`1-10, 25, 30-45`、`前10`、`后30`，越界直接报错）+ `download.create` 的 `selection` 参数 |
| 5.3 | 命名模板 `{series_title}/{vid_index}/{ep_title}` | ✅ 已有 | Phase 4：`download-naming.js`（默认 `{series_title}/{vid_index} - {ep_title}.mp4`，集号按全剧集数补零，非法字符清洗）+ `download.create` 落盘 |
| 5.4 | 断点续传（含崩溃后孤儿恢复） | ✅ 已有 | `download-resume.js` + `download-temporary.js`；Phase 4 已接：`.part` 续传（Range 从 offset 起）+ `store.load()` 崩溃恢复 + `recoverOrphanFromTemp`（临时目录身份校验后找回已收字节），测试覆盖（暂停/续传、孤儿恢复两项端到端） |
| 5.5 | 多线程 Range 拉取 | 🟡 部分 | Range 拉取在 `download-resume.js` / `stream-decrypt-proxy.js`；Phase 4 是单线程顺序拉取（512 KiB 切片来自流本身）；并行分片需每片独立续传状态，与现有单 `.part` 不兼容，未做 |
| 5.6 | 合并（下载后合流） | 🟡 部分 | `download-task-store.js` 有合并标记；合并执行器 `merge-plan` 未抄入，待补 |
| 5.7 | NAS 落盘规范（视频 / 封面 / 简介 / NFO 同层保存） | ✅ 已有 | Phase 4：`download-naming.js` 的 `buildNasLayout`（视频/同名封面/同名 NFO/剧 NFO 同层）+ runner 完成时写 NFO、顺带拉封面（有 `coverUrl` 时）；默认下载目录 `<userData>/downloads`（便携） |

## 6. 播放

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 6.1 | 流式解密代理（逐样本解密、Range、不落盘、支持 seek，失败静默回落整集） | ✅ 已有 | `stream-decrypt-proxy.js` + `decrypt-worker.cjs`；Phase 2：`serveRange` 改按 512 KiB 切片流式供片（无 Range 不再整集 `Buffer.alloc`），`plan.memoryBytes` + `streamingMemoryBytes` 记账（审计第 5 项已修） |
| 6.2 | ByteVC2 集数自动重取 H.264 / H.265 可硬解档 | ✅ 已有 | `bytevc2.js`；ByteVC2 sidecar 不做（已定）；Phase 2 修法②已落：无 librempeg 时 `isCodecPlayable('bytevc2')` 为 false，候选被过滤/降级；修法①（编 Windows 版 `librempeg.exe`）记为“待 Windows 构建步骤” |
| 6.3 | 切集保上一集最后一帧直到新片源首帧上屏、不闪黑屏 | ✅ 已有 | Phase 5 已接：`Player.jsx` 的 `holdingFrame` / `transitionFrame` canvas 保帧（check-player-episode-frame 全过） |
| 6.4 | 预缓存后续 2 集（下一集只准备首帧 / 少量数据） | 🟡 部分 | 引擎侧已接：`playback.prefetch`（`service.js`，取流 + 建流式计划 + 注册进 plan 缓存，切集时 `playback.prepare` 命中缓存直接续上）；播放器侧待接：当前集开播后对后面 2 集各调一次（3.0.2 `Player.jsx` 的 `prepareNextEpisode` 逻辑），季末改调 `catalog.nextSeason` 做季末预取 |
| 6.5 | 编解码自适应（按显卡解码能力选路，硬解不了自动 H.264 兼容） | 🟡 部分 | `codec-capability.js` + `hardware-encoder.js` 在；Phase 2：`isCodecPlayable`/`filterCodecCandidates` 已诚实反映 librempeg 有无（bytevc2）与 HEVC 能力标志；转码路径是用户主路径（无 HEVC 扩展），选路策略待播放 phase 接 |
| 6.6 | 倍速 | ✅ 已有 | Phase 5 已接：`Player.jsx` 的 `changePlaybackRate` + 倍速偏好持久化 |
| 6.7 | 画中画 / 小窗（480×320） | 🟡 部分 | 内置悬浮窗（`useFloatingPlayer`）+ 430×760 隐身小窗（`setStealthMode`）✅；系统画中画未接线（`PIP_NOT_WIRED`，明确报错 + 内置悬浮窗兜底） |
| 6.8 | 全屏 / 独立播放页（视频铺满窗口、无顶栏、X 回剧库并暂停） | ✅ 已有 | Phase 5 已接：`Player.jsx` 全屏（`requestFullscreen`）+ 独立播放页（`onCloseWindow` 回剧库通道，`boss-key-state` 暂停）；直角/琥珀视觉层已定稿 |

## 7. 壳层

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 7.1 | 老板键 | ✅ 已有 | Phase 5 已接：适配器 `boss-key.js`（全局快捷键 + 隐藏窗口 + 暂停播放）+ `shell.bossKey` 真实动作（Phase 6，主进程注入） |
| 7.2 | 小窗 | ✅ 已有 | Phase 5 已接：430×760 隐身小窗置顶（`setStealthMode`）+ `shell.toggleMiniWindow` 真实动作（Phase 6） |
| 7.3 | 托盘 | ✅ 已有 | Phase 5 已接：`main.js` 托盘（含“最近看过”）+ `close-to-tray.js` + `shell.toggleTray` 真实动作（Phase 6） |
| 7.4 | 单实例 | ✅ 已有 | `main.js` 的 `requestSingleInstanceLock`（第二实例只唤起已有窗口） |
| 7.5 | 窗口记忆 | ✅ 已有 | 适配器 `window-layout.js`（`restoreMainWindowBounds` / `rememberMainWindowBounds`） |
| 7.6 | 后端进程生命周期（退出 / 崩溃自动回收） | 🟡 部分 | 退出清理 ✅（`before-quit`：停轮询、注销老板键、销毁托盘、`service.shutdown()`）；崩溃自动回收待补 |

## 8. 可观测

| # | 能力 | 状态 | 证据 / 备注 |
|---|------|------|-------------|
| 8.1 | 接口自检（首页 / 搜索 / 播放 / 联想一键检测，灰 / 绿 / 红三态） | 🟡 部分 | Phase 6 已接一半：`observability.selfCheck`（本机聚合：profile/路由熔断/封面/下载/流式计划，实测值）；联网三态探针（首页/搜索/播放/联想）待补 |
| 8.2 | 诊断日志 | ✅ 已有 | `app-request-log.js` |
| 8.3 | 路由健康熔断 | ✅ 已有 | `route-health.js` |
| 8.4 | `/health` 与 `/api/alerts`、播放通道探针 | ⏳ 待补 | Emby 服侧已有同类思路；本项目内待补 |

## 9. 核心服务 Action 注册表（与清单对齐的命名空间）

`src/core/service.js` 的 `register(action, handler)` 按以下命名空间扩展，
Phase 0 只实现 `core.ping` 与 `cover.resolve` 两个动作验证通路，其余只留名、不实现：

| 命名空间 | 对应清单 | Phase 0 状态 |
|----------|----------|--------------|
| `core.*` | 服务本身 | `core.ping` ✅ |
| `cover.*` | §3 封面 | `cover.resolve` ✅（纯函数部分）；`cover.prefetch` ✅（Phase 3 真实动作）、`cover.stats` ✅（Phase 3，含失败率与预解析状态） |
| `stream.*` | §1 取流 | `stream.resolve` / `stream.routes` ✅（Phase 2） |
| `search.*` / `catalog.*` | §2 内容 | `catalog.nextSeason` ✅（Phase 2）；`search.query` / `catalog.home` / `catalog.ranking` / `catalog.detail` ✅（Phase 5）；`search.suggest` 仍占位 `NOT_WIRED`（Phase 6） |
| `library.*` | §2 历史 / 收藏 / 续播 | `library.history` / `library.favorites` / `library.resume` ✅（Phase 5） |
| `account.*` | §2 登录 / 同步 | `account.status` / `login` / `logout` / `sync` ✅（Phase 5，查通；`login` 本体 `ACCOUNT_LOGIN_NOT_WIRED`，待账号 phase） |
| `danmaku.*` | §4 弹幕 | `danmaku.fetch` / `danmaku.layout` / `danmaku.send` ✅（Phase 4） |
| `download.*` | §5 下载 | `download.create` / `download.list` / `download.pause` / `download.resume` / `download.cancel` ✅（Phase 4） |
| `playback.*` | §6 播放 | `playback.prepare` / `playback.prefetch` / `playback.quality` ✅（Phase 2） |
| `shell.*` | §7 壳层 | `shell.bossKey` / `shell.toggleTray` / `shell.toggleMiniWindow` ✅（Phase 6，主进程注入窗口操作） |
| `observability.*` | §8 可观测 | `observability.log` / `observability.health` ✅（Phase 1）；`observability.selfCheck` ✅（Phase 6，本机聚合；联网探针待补） |

## 统计

- 条目总数：62（取流 15、内容 11、封面 7、弹幕 4、下载 7、播放 8、壳层 6、可观测 4）
- ✅ 已有：34　🟡 部分：22　⏳ 待补：6（Phase 6 最终统计，逐行实测计数；旧统计行 19/18/25 是 Phase 0 的数，Phase 2–5 改行后未同步更新，本次一并纠正。Phase 5 落地的 UI/壳层/历史收藏续播/弹幕渲染由 Phase 6 复核补记，见各行证据）
