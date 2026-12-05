# 方案优先级：借鉴 → 融合 → 搜 → 逆向

用户 2026-12-05 21:23 定（原话顺序）：**别人成熟的方案就借鉴，硬核的就融合进来；
都不成熟的就去搜；搜不到再想办法深度逆向。**

即定方案的顺序是固定的四级，上一级能解决问题就不往下一级走：

## 四级

1. **借鉴（成熟方案）**——别人已经跑通、被验证过的成熟做法，直接拿来用。
   判断标准：有稳定版本、有人在用、行为可预期。只借思路与做法，不照搬整套。
2. **融合（硬核）**——已经验证过的硬核能力（自己的或可信来源的），融合进项目。
   判断标准：本地实测通过、有测试覆盖、知道边界在哪。融合时只取核心，不连带抄入附属。
3. **搜（缺的先搜）**——前两级都覆盖不了的，先去搜现成方案。
   判断标准：搜 GitHub / 全网，找最优最硬核的，只取被验证过的部分；不成熟的不抄进来。
4. **逆向（最后手段）**——搜不到，才想办法深度逆向。
   判断标准：前三级都走不通。逆向是兜底，不是起点。

## 两条红线

- **别一上来就逆向**：逆向成本最高、风险最大，永远排最后。
- **别把不成熟的东西直接抄进来**：半成品、拼凑感、未验证的方案不进项目；
  搜到了先核实（真机实测 / 跑通测试），核实不过就当没搜到，继续往下一级走。

## Phase 0 每个关键模块走了哪一级

Phase 0 只做脚手架 + 引擎底子 + 构建基线，不做任何逆向，也不抄不成熟的东西。

| 模块 | 级别 | 说明 |
|------|------|------|
| Electron + React + Vite 薄壳 | 1 借鉴 | duanju-zero 已验证的产品形态，Electron 最稳；Go + Wails 留作下一代 |
| electron-builder（Windows portable） | 1 借鉴 | 成熟打包工具链，duanju-zero 同款配置思路 |
| huyang-md 壳层思路（老板键 / 小窗 / 托盘 / 单实例 / 窗口记忆） | 1 借鉴 | 只列入 `docs/parity-checklist.md` §7，不实现；后续 phase 按壳层清单借鉴思路自己实现 |
| 流式解密代理（逐样本 / Range / 不落盘 / seek） | 2 融合 | duanju-zero 自有、已验证（`src/core/stream-decrypt-proxy.js` + `decrypt-worker.cjs`） |
| 封面解析（多源降级 + 严格匹配 + 双层缓存） | 2 融合 | duanju-zero 自有、已验证（`src/core/cover-resolver.js`）；78 集硬边已通 |
| 诊断日志与路由健康熔断 | 2 融合 | duanju-zero 自有、已验证（`app-request-log.js`、`route-health.js`） |
| 下载断点续传（含崩溃后孤儿恢复） | 2 融合 | duanju-zero 自有、已验证（`download-resume.js`、`download-temporary.js`、`download-task-store.js`） |
| 取流回退链 / 签名 / djapi / ByteVC2 等其余引擎 | 2 融合 | 同批复制的 duanju-zero 自有模块（见 `src/core/`），只复制、不改逻辑 |
| 核心服务 Action + JSON 驱动 | 1 借鉴 + 2 融合 | 借鉴 lvguo-core 分层思路（自己实现，不链接其代码）；融合 duanju-zero 引擎作动作实现底子 |
| `docs/parity-checklist.md` 清单来源 | 3 搜 | 调研报告 70 个项目筛出的最优组合；清单只列、不实现 |
| 逆向 | — | Phase 0 不做。`video_model/v1/` 主通道、unidbg 签名双轨等逆向工作留待后续 phase，按本文件顺序走 |

## Phase 1 每个关键模块走了哪一级

Phase 1 只做核心服务成型 + 协议 profile 接线 + IPC 桥 + 主进程异常处理，
不做取流/签名/播放/封面/弹幕/下载/UI，不做任何逆向。

| 模块 | 级别 | 说明 |
|------|------|------|
| 核心服务 Action + JSON 驱动成型（统一入口/注册表/超时/脱敏/占位） | 1 借鉴 + 2 融合 | 借鉴 lvguo-core 分层思路（自己实现，不链接其代码）；融合 duanju-zero 自有引擎作动作实现底子 |
| 协议 profile 系统（随包基线 + Ed25519 强制验签 + 远端覆盖配置项默认关闭） | 2 融合 | duanju-zero 自有、已验证的 `protocol-profile.js`，只接线不改逻辑；远端拉取代码写在服务层，不进 profile 模块（其红线要求） |
| IPC 桥（`core:call` 单通道 + 白名单 + 参数/错误脱敏） | 1 借鉴 | duanju-zero 旧壳 `createIpcBoundary` 的思路自己实现，不抄代码；新薄壳只留一个通道 |
| 主进程全局异常处理（日志 + 弹框 + 退出）与 preload platform | 1 借鉴 | 3.0.2 审计结论的直接落地；`syncMainWindowScale` / `get-app-info` 动态 import 两项在新薄壳无对应逻辑，不生造 |
| `cover.resolve` 接完整 cover-resolver、`observability.*` 接诊断日志与路由健康 | 2 融合 | 同批复制的 duanju-zero 自有模块，只接线、不改逻辑 |
| 逆向 | — | Phase 1 不做 |

## Phase 2 每个关键模块走了哪一级

Phase 2 只做取流/签名 + 播放引擎（主通道、签名双轨、bytevc2、画质、
流式优先、流式记账、HEVC/转码回落、核心服务接线、预取 + 找下一季），
不做封面/弹幕/下载/UI/播放器 UI。沙盒无法真机真网验证的部分一律标注
“代码已做、真机真网验证待定”，不写成已验证的定论。

| 模块 | 级别 | 说明 |
|------|------|------|
| bytevc2 修法②（无 librempeg 时过滤/降级 bytevc2 候选） | 2 融合 | duanju-zero 3.0.2 审计第 1 项的修法②；`codec-capability.js` 加 `librempegAvailable` 标志位 + 启动探测（`service.init`），`isCodecPlayable('bytevc2')` 依赖它；修法①（编 Windows 版 `librempeg.exe` 进包）未做：沙盒无 mingw 交叉编译器且需联网拉源码/头文件，记为“待 Windows 构建步骤”，不造假文件 |
| 主通道 `video_model/v1/` + 顶层 `video_id`（`fetchVideoModelPlayUrl`） | 3 搜 + 4 逆向-待验证 | 搜到调研报告的最优组合（miaoxiaohu 等多项目印证的活端点）；响应包络未证实，按 4 种可能形状宽容解析（`extractVideoModel`），需真机真网验证；`multi_video_model/v1/` 死活三方冲突未决，只作回退候选，不写定论 |
| 签名双轨（本地优先、3 败切远程、2 次本地探测成功切回） | 1 借鉴（superhuluwa 双轨共识）+ 2 融合 | 借鉴 superhuluwa 的双轨阈值思路；融合为本项目形态（`sign-track.js`，本地轨 = 现有纯 JS 签名器 Argus/Ladon + V5 Medusa/Helios，不是 unidbg jar——jar 未接入，见下行）；远程轨是自定契约（POST `{base, values, bodyBase64}`），未接任何第三方签名服务，未配置时留在本地 |
| 本地 unidbg jar 接入 | 未做 | 沙盒无 JDK、无 jar、无可信下载源；本地轨现用纯 JS 签名器算同一算法。jar 接入（JDK + jar 首用下载 + SHA-256 校验）是后续步骤，不伪装已接 |
| 每次签名换新随机设备身份（防静默拉黑） | 2 融合 | duanju-zero 自有 `playback-device.js` 加 `freshRandomIdentity()`，主通道每次尝试换新身份；其余环仍用注册身份，主通道失败时由回退链兜底 |
| 目录接口兜底（`/reading/bookapi/directory/all_items/v/`） | 3 搜 | 搜到 miaoxiaohu v1.0.2 的走法（2026-11-27 官网详情页 `vid_list` 被混淆后改走 App 目录接口）；请求形态未证实，按通用签名形态发 GET、按 4 种响应形状解析，需真机真网验证 |
| 画质：默认最高档 + 有序列表 + 每档编码信息 | 2 融合 | duanju-zero 自有 `parseAppPlayModel` 上加 `buildQualityList`（像素降序、同像素按编码兼容度排、同档去重）；`defaultQuality` = 最高档，`fallbackChain` = 列表 + `auto` |
| 流式优先（`serveRange` 按 512 KiB 切片流式供片） | 2 融合 | duanju-zero 自有流式代理的演进：无 Range 全量不再一次性 `Buffer.alloc` 整集；第一片先拉（拉不到直接抛错，handler 回 502），后续片按需拉（ReadableStream + pull 背压）；`memoryBytes` 记账 + `streamingMemoryBytes`（审计第 5 项） |
| 预取（`playback.prefetch`）+ 找下一季（`catalog.nextSeason`） | 1 借鉴（3.0.2 的 Player.jsx + SequelFinder.jsx + series-search.js） | 直接复用 3.0.2 已验证的自动连播 + 季末预取逻辑：预取 = 提前建好下一集的流式计划并注册进 plan 缓存（PREFETCH_AHEAD=2 由播放器侧调两次）；找下一季 = 按季关联（base 标题 + 季号排序）取下一个 `series_id` 第 1 集，找不到返回 `found:false` 停在季末；`series-search.js` 自含 `seasonTitle`/`sourceOf`/`findSequels`（3.0.2 watch-history.js 的纯函数内联，新项目暂无 watch-history 服务） |
| 核心服务接线（`stream.*` / `playback.*` / `catalog.nextSeason`） | 2 融合 | Phase 1 服务骨架 + 上面各引擎模块；单个动作失败只返回 `{ok:false}`；密钥不出返回体（`contentKey`/`spadeA` 只放内存）；`min_app_version` 基线 `2.0.10` 未动（版本门对齐等 profile 重新发布时处理） |
| 逆向 | 4 逆向-待验证 | 只有两处沾逆向边且都未证实：主通道响应包络、目录接口请求形态；都按宽容解析 + 标注待验证处理，不写定论 |

## Phase 3 每个关键模块走了哪一级

Phase 3 只做封面（预解析接通、多源降级验通、分级占位、失败率埋点、
审计小项），不做弹幕/下载/UI/播放器 UI/设置页，不碰
`multi_video_model/v1/` 与 `video_model/v1/` 的冲突结论。

| 模块 | 级别 | 说明 |
|------|------|------|
| 预解析队列（`cover.prefetch` + `cover-prefetch.js`） | 1 借鉴 + 2 融合 | 借鉴 Emby 服已验证的预解析模式（新剧插最前面、第 1 集先解析）；融合 duanju-zero 自有 cover-resolver 作解析底子；与 Phase 2 的 `catalog.nextSeason` 共用同一套找季逻辑（`findNextSeasonFor`），不重复造轮子 |
| 榜单 rung（总榜第 1 页） | 3 搜 + 2 融合 | 链路顺序来自调研报告 §6.3（搜到的最优组合：详情→搜索→榜单→镜像→公开页）；取数用 duanju-zero 自有 `catalog.browseList`（融合），只查总榜第 1 页、严格匹配 |
| 公开页 rung（播放页，带第 1 集 vid） | 2 融合 | duanju-zero 自有 `public-details.fetchPublicDetails`（与镜像详情页同源，换 vid 走播放页、不同 CDN 边缘）；只有调用方给了 `firstVid` 才走 |
| 分级占位排版卡（`cover-placeholder.js`） | 1 借鉴 + 自研 | 借鉴 shortdramabox Aurora“耗尽后纯色占位、绝不留白”的思路；确定性取色纯函数是自研（无上游可抄）；骨架屏（加载态）属 UI 层，留给 UI phase |
| 失败率埋点（`cover.stats`） | 2 融合 | duanju-zero Phase 1 诊断日志思路的延伸：`[CoverRequest]` 日志已有，内存聚合计数（请求/命中/失败率/各级尝试数）是新增 |
| `evictCover` file:// 反查（审计小项） | 2 融合 | 审计修法原样落：先反查回源 https 再逐出；反查不到时直接删文件本身 |
| `covers.json` 上限（审计小项） | 2 融合 | 审计修法原样落：写盘时顺带清过期条目；另加 2000 条上限、超限丢最旧 |
| `coverImageModel.mjs` Map 上限（审计小项） | 2 融合（引擎侧）+ 留给 UI phase（渲染层） | 引擎侧 `memoryUrlCache` / `memoryByteIndex` 已有 360 条上限（Phase 3 复核，测试覆盖）；渲染层模型在新项目不存在（duanju-zero 旧壳坐标），重建时再加条数上限 |
| 逆向 | — | Phase 3 不做。封面逆向需求轻（调研 §7：只需摸清各端点封面字段与 URL 有效期/格式变体），本 phase 只做工程链路（多源降级 + 双层缓存 + 分级占位） |

## Phase 4 每个关键模块走了哪一级

Phase 4 只做弹幕 + 下载（引擎侧：取源接线、渲染规则、发弹幕未登录错误、
任务系统接线、断点续传与孤儿恢复、命名模板与 NAS 落盘、ByteVC2 下载侧过滤），
不做 UI（播放器弹幕层、下载管理页）、登录系统、播放器 UI，不碰
`multi_video_model/v1/` 与 `video_model/v1/` 的冲突结论。

| 模块 | 级别 | 说明 |
|------|------|------|
| 弹幕取源接线（`danmaku.fetch`） | 2 融合 | duanju-zero 自有、已验证的 `danmaku.js`（官方弹幕源 + 签名 + 分页 + 失败语义），只接线、不改逻辑 |
| 渲染规则（`danmaku-layout.js`） | 1 借鉴（Danmaku 2.0.10 固定速度模型 + miaoxiaohu/dddmiku 轨道/密度思路） | 只借思路与做法，不复制代码；固定速度/轨道分配/密度过滤/降字号是本项目自研纯函数，15 项测试覆盖；DOM 渲染层留给 UI phase |
| 发弹幕未登录错误（`danmaku.send`） | 2 融合 + 待账号 phase | 参数校验与请求体形状是自有实现；登录检查走注入的 `getLoginStatus`（默认未登录，账号 phase 注入真实状态）；发送端点待账号 phase 实测确认，未登录/未接线时都返回明确错误，不编造端点、不静默失败 |
| 下载任务系统接线（`download-runner.js` + `download.*`） | 1 借鉴（zhenyong97/327 任务系统思路）+ 2 融合 | 借鉴任务系统形态（任务列表/状态机/统计）；融合 duanju-zero 自有 `download-task-store.js` 状态机（只接线、不改逻辑）；泵 + 槽位 + 统计是本项目新增 |
| 断点续传 + 孤儿恢复 | 2 融合 | duanju-zero 自有、已验证的 `download-resume.js`（.part 续传）+ `download-temporary.js`（owner-marker 临时目录 + 身份校验），只接线；与 `download-temporary.js` 的分工有意调整：状态机由执行器独占，不接它的 taskStore 绑定（否则两边各 tryStart 一次撞 INVALID_TRANSITION） |
| 命名模板 + 复合区间选集 + NAS 落盘 | 1 借鉴（zhenyong97/327 命名模板与选集语法思路 + yuchen0x1 NAS 规范） | 只借思路；模板渲染/选集解析/NAS 布局是本项目自研纯函数，10 项测试覆盖 |
| ByteVC2 下载侧过滤 | 2 融合 | Phase 2 修法②的复用：无 librempeg 时沿 `fallbackChain` 逐档重取可播编码，无档可降时任务失败并明说；不绕过过滤 |
| 多线程 Range | 未做 | 单线程顺序拉取已满足“下完”；并行分片需每片独立续传状态，与现有单 `.part` 不兼容，改动面超出 Phase 4 范围；parity 5.5 仍为 🟡 部分 |
| 逆向 | — | Phase 4 不做 |

## Phase 5 每个关键模块走了哪一级

Phase 5 只做 UI（壳 + 视觉层 + 页面 + 播放器 + 设置 + 登录态查通），
不做取流/签名/弹幕发送端点，不碰 `multi_video_model/v1/` 与
`video_model/v1/` 的冲突结论（仍标 unresolved，需真机判定）。

| 模块 | 级别 | 说明 |
|------|------|------|
| 壳拆接（yuchen 渲染层 + preload 方法名清单） | 2 融合 | yuchen0x1/hongguo-pc v6.46（GPL-3.0，Electron 45 / React 19 / Vite 8）整套渲染层 + preload 契约直接采用（App.jsx / Player.jsx 除外见下）；`src/native/` 与 `main.js` 全部删除，复用咱们的薄 main + 核心服务；119 方法映射表 + 28 事件通道由新建的 `src/adapter/` 翻译，不污染 `src/core/` |
| 播放器（Player.jsx） | 2 融合（duanju-zero 3.0.2 底子） | 任务要求的播放器底子是 3.0.2 的 Player（2756 行）：耗尽标记 bug 只存在于它里面；yuchen 的 Player 机制不同（无此 bug、与 yuchen 引擎的 prepareOnlinePlay/streamId 协议深度耦合），不采用。播放器闭包（PlayerControls/弹幕/对话框/CoverImage/SeriesPicker/SoftwareVideo 等）随 3.0.2 Player 一起从 hg-drama 8.5-patched 覆盖，yuchen 版同名文件不用 |
| 播放会话仿真（`stream-protocol.js`，方案 A） | 2 融合 | 适配器维护 streamId→planKey 会话表，Player 基本不动；供片直接调 Phase 2 的 `serveRange`（流式解密代理），协议 handler 只做会话查找 + CORS + 过期作废（URL_EXPIRED → 502，Player 重准备）；记账按 `streamingMemoryBytes`（审计第 5 项） |
| HEVC 兼容转码（`transcode.js`） | 2 融合 | duanju-zero 3.0.2 的 auto-compat/转码后播放路径接过来：FFmpeg 由 `scripts/setup-ffmpeg.js` 从 GyanD 7.1 essentials 取（pinned URL + SHA-256），输出进 `<userData>/compat-cache/`，同集同画质只转一次；输入是流式计划 + 127.0.0.1 临时 HTTP 服务（FFmpeg 读不到 Chromium 内自定义协议）；contentKey-only 整集加密源流式建不起来，返回明确的 NO_COMPATIBLE_SOURCE，不产坏文件 |
| 视觉层（琥珀 + 直角 + 去玻璃） | 自研（用户定稿） | 配色/圆角/去发光全部按用户定稿改：`--primary/--accent` 两主题改琥珀 `#f2a93b`；圆角 token + 275 处硬编码 `border-radius` 全扫成 0；62 处 `backdrop-filter` 模糊删除；玻璃 token 改实色；CYBER HUD 霓虹层整段删除；末尾环境柔光关闭；默认主题改深色；图标自生成（PIL，琥珀底白播放键），不复制 yuchen 的 icon |
| 耗尽标记修复（审计第 3 项） | 2 融合（3.0.2 代码上修） | 修法（1）：只在 `reconnectOnce` 的画质递进分支里确认降档时先清 `autoCompatExhaustedRef` 再 `startOnlinePlay(..., next)`；档位有限（1080p/720p/auto），不会复活无限转码循环；普通重试分支不清除。修完 `check-player-online-quality` 的 online 用例由失败变通过（local-first 用例仍失败，见下） |
| 设置页代理锁死修复（审计第 2 项） | 2 融合（yuchen 主进程逻辑移植 + 修法） | `getDefaultSettings` 与代理 resolve/validate/apply 从 yuchen 主进程移植；修法：只在代理相关键真的变了才校验/应用，代理失败只警告不阻塞落盘；另补 `show_danmaku_controls: true`，删 `app_updates_enabled` 死键，不设 `streaming_enabled`（流式常开是产品决定） |
| 登录态查通（`account.*`） | 2 融合 + 待账号 phase | `account.status/login/logout/sync` 接成 service 真实动作；会话文件持久化在 `<userData>/account-session.json`（只存登录态，不存密码/token）；`danmaku.send` 的登录检查默认读该会话。QR 登录本体（account-session.js 853 行 + official-web-playback + media-url-manager + probe 函数）是可选项，未移植：`account.login` 返回明确的 `ACCOUNT_LOGIN_NOT_WIRED`，发送通道仍按 Phase 4 的 `SEND_NOT_WIRED` 语义，不编端点 |
| 窗口行为（老板键/小窗/托盘/单实例/窗口记忆） | 2 融合 | yuchen 的 `boss-key.js` / `window-layout.js` / `close-to-tray.js` / `watch-history.js` 原样移入 `src/adapter/`（纯函数，无引擎依赖）；老板键触发走咱们自己的播放器通道（`boss-key-state` 事件让 Player 自己暂停 + 隐藏窗口）；托盘含“最近看过”；不要更新检查与下载拦截 |
| 搜索/目录/榜单/详情（`search.query` / `catalog.*`） | 2 融合 | 引擎已有模块接线：搜索走 `hongguo-app-search.searchApp`（App 搜索，游标分页）；目录/榜单走 `catalog.browseList`；详情由 `public-details.fetchPublicDetails`（元数据）+ `hongguo.fetchEpisodeList`（vid_list 分集）合成；两路都失败才报错，不编数据 |
| 观看记录/续播/收藏（`library.*`） | 2 融合 | store 的 playback + series registry 直接读；观看记录列表复用 yuchen 的 `watch-history.js`（listHistory/recordPlayback/applyEpisodeUpdate，季关联/续作/未读集数逻辑原样采用） |
| 下载管理页 | 2 融合（yuchen DownloadManager + 本项目 runner） | yuchen 的 `DownloadManager.jsx`（三级折叠视图）经 adapter 的 `download.*` 接线；任务形状按 Phase 4 的 `toDownloadManagerView` 映射（queued→pending、paused→stopped、verified→completed）；进度轮询 1s 差分推送（引擎无推送，yuchen 原来也是轮询思路） |
| 逆向 | — | Phase 5 不做 |

## Phase 6 每个关键模块走了哪一级

Phase 6 只做加固 + 测试 + 收尾（测试收敛、CI 决定、占位收尾、自查、
1.0.0 就绪报告），不做 QR 登录本体、不碰 `multi_video_model/v1/` 与
`video_model/v1/` 的冲突结论、不推库不发版。

| 模块 | 级别 | 说明 |
|------|------|------|
| 测试收敛：danmaku / dramabox / reelshort 5 个失败改写 | 2 融合（按新架构改测试） | 5 个失败全是测试问题：断言旧单体 main.js 的专属 IPC 通道（`get-episode-danmaku` / `enqueueEpisodes` / `searchAtSource` / `requestMedia` / `browse-list`）与旧前端多源模型；适配器模块本身（danmaku 取源、dramabox/reelshort 搜索/分集/锁定语义）全部通过。新架构的等价行为已逐项改写进测试（单通道 `core:call` + `danmaku.fetch`、引擎注册表 opt-in、红果单源前端模型、公网守卫 + 会话表）；海外源桌面路由不在 1.0.0 范围，是定稿 scope，不是回归 |
| 播放器耗尽标记 local-first 变体修复 | 2 融合（3.0.2 代码上修，审计第 3 项同类） | 真 bug：本地文件解码失败置位耗尽标记后，经 `reconnectOnce` 第二分支（本地→在线回落）切到在线 1080p，但该分支不清标记，后续在线解码错误直接撞标记停在 1080p。修法：只在“本地→在线”源切换时清零（本分支每集最多一次，标记会在后续在线转码失败时重新置位，不复活无限转码循环）；pristine 8.5 亲手复核同败（39/41），修完新项目 41/41 |
| 预取 IPC 结构化来源码透传 | 2 融合（旧单体行为的恢复） | 真缺口：`service.call` 原来只回脱敏 message，`code`/`sources` 全丢，Player 的画质梯/显式拒绝决策在生产链路拿不到输入。修法：`call()` 按白名单透传 code（安全 token）与 sources（只留 `{source, code}`，message 丢弃）；适配器 `prepareOnlinePlay` 三处失败返回同样透传；`check-player-prefetch-ahead` 的 IPC 用例改按新架构（适配器 + service + 注入的取流失败）重写，测真实预取 IPC 行为 |
| 壳层动作接线（`shell.*`） | 2 融合（Phase 5 适配器）+ 1 借鉴（注入模式同登录状态注入） | `shell.bossKey` / `shell.toggleTray` / `shell.toggleMiniWindow` 由 main.js 在 initAdapter 之后经 `setShellActions` 注入真实窗口操作（老板键控制器/主窗口显隐/`setStealthMode`）；service 层不直接碰 Electron，未注入返回 `SHELL_NOT_WIRED` |
| 可观测自检（`observability.selfCheck`） | 2 融合（Phase 1 诊断日志 + 路由健康思路的延伸） | 本机聚合实测值（profile/路由熔断/封面/下载/流式计划），不发网络请求、不编数据；联网三态探针仍待补，如实标注 |
| 搜索联想（`search.suggest`） | 未做 | 渲染层用本机联想（搜索历史 + 已浏览剧名），引擎侧无联想端点；占位返回明确的 `NOT_WIRED`，不编联想词。联想端点需新逆向面，排最后一级，未走 |
| 逆向 | — | Phase 6 不做 |

## 后续 phase 的用法

每个模块定方案时，先在 `docs/parity-checklist.md` 里找到对应条目，再按本文件四级顺序定：

1. 先问：有没有成熟方案可借鉴？有 → 借鉴。
2. 再问：有没有已验证的硬核可融合？有 → 融合。
3. 都没有 → 去搜，搜到最优的、核实通过的再引进。
4. 搜不到 → 才深度逆向；逆向结果进清单，标注来源与验证方式。

每次定方案，在相关文档或 commit 里写明走了哪一级；走了第 4 级的，必须写清“前三级为什么走不通”。
