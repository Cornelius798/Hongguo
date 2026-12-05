# Phase 4：弹幕 + 下载（引擎侧）

**时间：** 2026-12-05　**状态：** 已完成（引擎侧）；UI 层（播放器弹幕层、下载管理页）与
登录系统留给对应 phase。

本文件是 Phase 4 的接线文档：每项做了什么、播放器/UI phase 从哪里接、
哪些行为是明确“未接线”的（不写成已验证的定论）。

## 1. 弹幕

### 1.1 取源：`danmaku.fetch` 已接真实动作

- 动作：`danmaku.fetch { seriesId, vid, fresh?, limit? }` → `danmaku.js`
  的 `fetchDanmaku`（官方弹幕源，`commentapi/comment/list/{vid}/v1/`，
  X-Gorgon/X-Argus/X-Ladon 签名，分时弹幕带 `offset_time`）。
- 返回：`{ success, source: 'official', series_id, episode_id, items:
  [{ time（秒）, text, color, mode, likes, id }], total, truncated, partial,
  error, notice }`，按时间升序；源不可用时 `success: false` + 人话说明，
  绝不把“拿不到”说成“本集没有弹幕”（见 `danmaku.test.cjs` 失败语义组）。
- 缓存：成功 5 分钟、失败 15 秒；`fresh: true` 绕过失败缓存（界面“重试”用）。

### 1.2 渲染规则：`danmaku.layout`（引擎侧纯函数，DOM 渲染是 UI phase 的事）

- 动作：`danmaku.layout { items, now, width?, trackCount?, speedPxPerSec?, fontSize? }`
  → `danmaku-layout.js` 的 `layoutDanmaku`。
- 规则（Danmaku 2.0.10 固定速度模型 + miaoxiaohu/dddmiku 思路，见
  `danmaku-layout.js` 模块头）：
  - **固定像素速度**：默认 130 px/s（可按容器覆盖）；时长 =
    （容器宽 + 文本宽）/ 速度，下限 4 秒（小窗不加速）；
  - **尾随入场不叠字**：同轨上一条的尾巴出右边缘（留 24 px 间距）后，
    下一条才能进同一轨；否则换轨，轨满则丢弃（`dropReason: 'no-track'`）；
  - **轨道轮转铺满**：按“上一条入场时间最早”选轨；
  - **密度只筛当时可显示的**：只对 `[now, now+10s]` 窗口内做每秒上限
    （默认 8 条/秒，同秒内按 `likes` 留高赞的），窗口外的弹幕原样进
    `future`，到时间再筛，不提前丢；
  - **高密度自动降字号**：窗口内原始密度 >15 条/秒 → 0.8 倍，
    >25 条/秒 → 0.65 倍，下限 12 px；
  - **顶部/底部固定弹幕**：默认各 2 槽、停留 4 秒，槽满丢弃。
- 返回：`{ placed: [{...item, track, enterAt, leaveAt, durationMs, fontSize,
  widthPx}], dropped, future, stats }`。

**播放器接线点（UI phase）：**
1. 切集/开播时调 `danmaku.fetch` 拿整集 items（一次拿全，`limit` 默认 3000）；
2. 播放中每 1 秒（或 `timeupdate`）调一次 `danmaku.layout`，传当前播放时间
   `now` + 播放器容器宽 `width` + 轨数 `trackCount`（按容器高/字号算，
   建议 `(容器高 - 上下边距) / (字号 + 行距)` 取整）；
3. `placed` 里每条按 `enterAt` 定时入场：滚动弹幕用绝对定位 div 从右向左
   做 `transform: translateX` 动画，时长 `durationMs`、线性速度（速度已由
   引擎按固定像素速度算好，CSS 侧不要再改速度）；`top`/`bottom` 按
   `track` 槽固定定位，`leaveAt` 到时移除；
4. `future` 留着下一轮传回来重算；`dropped` 不渲染（密度/轨满丢弃是
   预期行为，不是 bug）；
5. 文本宽度是引擎估算值（中文 1em、拉丁 0.55em）；渲染层拿到真实宽度后
   可微调显示，不影响轨道分配（分配用保守偏大的估计，只多留间距）。

### 1.3 发弹幕：`danmaku.send`（未登录返回明确错误，不静默失败）

- 动作：`danmaku.send { seriesId, vid, text, time?, color?, mode? }`
  → `danmaku-send.js` 的 `sendDanmaku`。
- **未登录时行为（Phase 4 的已定行为）：** 返回
  `{ success: false, code: 'NOT_LOGGED_IN', error: '发弹幕需先登录（扫码登录），登录后才能发送' }`，
  不发任何请求、不假装发出去了。登录状态默认未登录（`account.status`
  目前是占位）；账号 phase 接线后由 `service.init` 的
  `loginStatusProvider`（`() => Promise<{loggedIn}>`）注入真实状态。
- **已登录但发送通道未接线时：** 返回 `{ success: false, code:
  'SEND_NOT_WIRED', error: '发弹幕接口尚未接线（待账号 phase 确认发送端点与登录态传入方式）' }`——
  发送端点与登录态传入方式（cookie/签名头）须由账号 phase 实测确认，
  本 phase 不凭空编一个端点。已登录且注入了 `transport + sendUrl`
  时才真正发送（请求体形状见 `buildSendBody`，与取弹幕同一
  commentapi 族参数；响应 `code 0` 为成功）。
- 参数校验：文本 1–200 字、时间 0–7 天、`mode` 仅 scroll/top/bottom、
  颜色归一 `#RRGGBB`（非法变白）。
- **评论不做**（用户已定，弹幕已覆盖社交层）。

## 2. 下载

### 2.1 动作一览（`download.*`，全部真实动作）

| 动作 | 行为 |
|------|------|
| `download.create` | 建任务（单集或批量，见 2.2），建好即入泵（槽位默认 3，满了排队） |
| `download.list` | 任务列表 + 实时统计（速度/进度/剩余时间，见 2.3）；可用 `state` / `seriesId` 过滤 |
| `download.pause` | 运行中 → 中断并转 paused；排队中 → 直接转 paused |
| `download.resume` | paused → 占槽位后继续下载（槽满时保持 paused，返回 `started: false`）；failed → 重试计数 +1 后回 queued（超 3 次抛 `MAX_RETRIES_EXCEEDED`） |
| `download.cancel` | 从表里移除任务，删 `.part`、清 meta；运行中先中断再移除 |

任务状态机（`download-task-store.js`，与 duanju-zero 一致）：
`queued → downloading → completed → verified`，`downloading ⇄ paused`，
`failed → queued`（单独重试），取消 = 从表里移除（不是状态转移）。

### 2.2 建任务与选集语法

- 单集：`{ seriesId, seriesTitle, vid, vidIndex, episodeTitle?, quality?,
  contentType?, downloadDir?, template?, episodeCount?, coverUrl? }`。
  `vid` 是分集视频编号（取流用），`vidIndex` 是集号（命名/去重用），两者不同。
- 批量：`episodes: [{ vidIndex, vid, episodeTitle?, coverUrl? }]`，
  可配 `selection`（复合区间语法，见下）只下选中的集；`selection` 越界
  直接报错，不静默截断；某集缺 `vid` 时进 `errors`，不影响其它集。
- **复合区间语法**（zhenyong97/327 思路，`download-naming.js` 的
  `parseEpisodeSelection`）：`1-50`、`1-10, 25, 30-45`、`前10`、`后30`
  （“后 N 集”需知道全剧集数）；去重升序；越界/颠倒/无法解析直接抛错。
- 同剧同集已有运行中任务时复用，不重复建（返回 `skipped`）。

### 2.3 统计（速度、进度、剩余）

- `download.list` 每项带 `downloadedBytes / totalBytes / progress（0–100）/
  speedBytesPerSec / etaSeconds`；速度是最近 3 秒窗口的均速，剩余时间 =
  （剩余字节）/ 速度；未开始/速度为 0 时 `etaSeconds` 为 `null`。
- 进度落盘是 1 秒节流的（store 的 `persistSoon`），内存里的进度是实时的。

### 2.4 断点续传与崩溃后孤儿恢复

- 续传文件是 `<userData>/download-resume/<sha16>.part`（`download-resume.js`），
  存的是已写出的**解密后**前缀（加密片源经流式解密边下边解密，见 2.5）；
  偏移量以磁盘实际大小为准，`store` 的 `downloadedBytes` 只作交叉校验；
  `total` 已知时 `offset >= total` 或文件比记录还大时丢弃重下。
- 暂停/失败/崩溃时已写前缀硬链接成 `.part`（跨卷退回复制）；恢复时
  `Range: bytes=<offset>-`，不重下前缀（测试已验：恢复请求的起点
  == 已下载字节数）。
- 崩溃恢复分两层：
  1. `store.load()`：上次残留的 `downloading` 一律打回 `queued`（字节数保留）；
  2. 孤儿临时目录：`.part` 丢了、但上次临时目录的记录（`tempRecord`，建会话时
     由 `onChange` 写进任务 meta sidecar `download-tasks-meta.json`）还在时，
     `recoverOrphanFromTemp` 先验明临时目录身份（owner-marker + 文件
     inode/birthtime 收据），再把已验证的 `decoded.mp4` 恢复成 `.part`
     再续传（只认 `decoded.mp4`；`input.enc.tmp` 的 1 字节占位绝不恢复）。
- **启动时不自动开下**：`recoverOnStartup` 只恢复状态（`downloading →
  queued`），任务留在 `queued` 里等用户点恢复或新建下载时由泵调度。
  （paused/queued 是用户显式状态，泵不会擅自启动 paused 的任务。）

### 2.5 取数路径与 ByteVC2

- 与播放共用同一套取流与解密：`stream-resolver.resolveStream` 取流；
  加密片源（有 `spadeA`）走 `tryCreateStreamingPlan + serveRange` 按
  Range 边解密边写出；明文片源走 `fetch + Range` 直拉。
- **ByteVC2（Phase 2 修法②的下载侧复用）：** 最高档是 bytevc2 且无
  librempeg 时，沿 `fallbackChain` 逐档重取可播编码；无可降级档时
  任务失败并明说原因（`本集最高档为 ByteVC2 编码，当前环境无 librempeg
  解码器，且无可降级画质`），绝不在下载里绕过过滤。
- **明确不支持、直接失败并明说（不产出坏文件）：**
  - `contentKey`-only（无 `spadeA`）的加密整集——需 FFmpeg 整集解密路径，
    下载侧未接；
  - HLS（`.m3u8`）播放列表下载；
  - 服务器不支持 Range 时丢弃续传、从头下（`200` 响应时自动处理）。

### 2.6 命名模板与 NAS 落盘

- 默认模板：`{series_title}/{vid_index} - {ep_title}.mp4`，
  即 `<下载目录>/<剧名>/<集号> - <集标题>.mp4`；集号按全剧集数补零
  （78 集 → 2 位，1000 集 → 4 位），非法字符（Windows `<>:"/\|?*` 等）
  换成 `_`，结尾点/空格去掉。
- **默认下载目录：`<userData>/downloads`**（便携：跟随程序走，不往 C 盘
  散乱写文件）。`service.init` 的 `downloadDir` 或 `download.create` 的
  `downloadDir` 可覆盖；设置 phase 可再加用户自选目录。
- **NAS 落盘规范**（yuchen0x1 思路，`buildNasLayout`）：视频/封面/简介
  NFO 同层保存——`<剧名>/<集号> - <集标题>.mp4`、同名 `.jpg`（本集封面，
  `coverUrl` 给了才拉）、同名 `.nfo`（本集简介）、`<剧名>.nfo`（整剧简介，
  放剧文件夹根）。NFO 是 Kodi/Jellyfin/Emby 通吃的最小字段集，
  不含任何密钥与签名信息。
- 完成校验：文件存在 + 大小与 `total` 一致 → `verified`，同时记
  `sha256`（无上游哈希可对，只作完整性记录）；大小对不上按失败处理，
  不把半截文件当完成。

### 2.7 未做（留给后续 phase）

- **多线程 Range**：本 phase 是单线程顺序拉取（512 KiB 切片来自
  `serveRange`/fetch 流本身）；并行分片需要每片独立的续传状态，
  与现有单 `.part` 续传文件不兼容，改动面超出 Phase 4 范围。
  parity 5.5 仍为 🟡 部分。
- **合并导出**（`merge-plan` 未抄入）：下载是逐集落盘，整剧合并导出
  是另一个动作，待补。parity 5.6 仍为 🟡 部分。
- 下载管理页 UI（任务列表/进度条/暂停按钮等）是 UI phase 的事；
  引擎侧 `download.list` 已返回渲染所需的全部字段
  （`toDownloadManagerView` 的 `pending/downloading/completed/failed/
  stopped` + `verified` 映射保持不变）。

## 3. 方案级别（见 docs/solution-priority.md Phase 4 表）

- 弹幕取源接线、断点续传、孤儿恢复、ByteVC2 下载侧过滤：**2 融合**
  （duanju-zero 自有、已验证的模块，只接线、不改逻辑）。
- 渲染规则、任务系统、命名模板、NAS 落盘：**1 借鉴**
  （Danmaku 2.0.10 固定速度模型；miaoxiaohu/dddmiku 的轨道/密度思路；
  zhenyong97/327 的任务系统与选集/命名模板思路；yuchen0x1 的 NAS 规范）
  ——只借思路与做法，不照搬整套、不复制代码。
- 逆向：Phase 4 不做。`multi_video_model/v1/` 与 `video_model/v1/` 的
  冲突结论未碰（仍为 `unresolved`，需真机判定）。
