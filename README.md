# Hongguo

Hongguo 是一款 Windows 桌面短剧播放器：看红果短剧，支持搜索、选集播放、弹幕、
下载与断点续传。Electron + React + Vite 薄壳，核心服务 Action + JSON 驱动。

当前版本：1.0.0（发版名与 tag 从 v1.0.0 起）。包名 `hongguo-downloader` 不可改——
用户数据目录与之绑定。

## 功能

Phase 0 已就绪的引擎能力（均有单元测试覆盖）：

- **封面**：多源降级、严格匹配（标题 + 季 + 集全相等才用）、磁盘 / 内存双层缓存、
  URL 归一化
- **取流**：djapi 中继、openhongguo 签名服务
- **内容**：搜索
- **弹幕**：官方弹幕源
- **下载**：任务系统、断点续传（含崩溃后孤儿恢复）
- **播放**：流式解密代理（逐样本解密、Range、不落盘、支持 seek）、
  ByteVC2 集数自动重取 H.264 / H.265 可硬解档
- **可观测**：诊断日志、路由健康熔断

其余能力（取流回退链、扫码登录、下载选集、播放器、壳层等）按
`docs/parity-checklist.md` 的 62 项对齐清单分 phase 接入，Phase 0 不提前实现。

Phase 1 已就绪：核心服务成型（`src/core/service.js`，Action + JSON 驱动，
`core.*`/`cover.*`/`stream.*`/`search.*`/`catalog.*`/`library.*`/`account.*`/
`danmaku.*`/`download.*`/`playback.*`/`shell.*`/`observability.*` 十二命名空间，
7 个真实动作、28 个占位动作）、协议 profile 接线（随包基线 + Ed25519 强制验签，
远端覆盖默认关闭）、IPC 单通道 `core:call`（白名单 + 脱敏）、主进程全局异常处理。
3.0.2 残留 bug 清单见 `docs/residual-bugs-3.0.2.md`。

## 安装

需要 Node.js ≥ 22.12。

```sh
git clone https://github.com/Cornelius798/Hongguo.git
cd Hongguo
npm install
```

## 用法

```sh
npm run dev    # 开发模式：Vite 开发服务 + Electron
npm start      # 运行已构建的 React 产物
npm test       # 单元测试基线
```

Phase 1 的界面只是占位（标题 + 核心服务通路验证：启动自动调一次 `core.ping`），完整界面在后续 UI phase
按短剧之家设计参照 + 已定标准（直角、琥珀 `#f2a93b`、带字左侧边栏）重建。

## 构建

```sh
npm run build:portable   # Windows portable（x64），产物在 dist/
```

发版格式（用户 2026-12-05 21:54 定，至少 1.0 先这样）：只发便携版 exe
（`Hongguo-<版本>-win-x64-portable.exe`），不做安装器、不做多平台。
理由：便携是硬性要求（不往 C 盘散文件、删文件夹即干净），安装器跟这条冲突；
用的人都是 Windows，macOS/Linux 没人用；自动更新已取消，安装器的好处用不上。
构建配置里只有 `portable` 一个目标，无 nsis、无 mac/linux 目标。
以后真有人要安装器再单独加当可选项，不替换便携版——现在不做。

产物为免安装的 portable 可执行文件，删文件夹即干净，不往系统盘散乱写文件。

## 许可证

GPL-3.0（见 [LICENSE](LICENSE)）。无远端控制点：协议 profile
（`profile_default.json`）只含协议数据，不含开关与指令。

## 致谢

- 引擎源自 duanju-zero（GPL-3.0 自有模块），经验证后融合进本项目。
- 界面壳源自 yuchen0x1/hongguo-pc（GPL-3.0）：渲染层与 preload 契约经适配器接线，播放器仍用 duanju-zero 3.0.2 的底子。
- 弹幕签名改编自 dawei233/hongguo-drama（GPL-3.0）。
- 签名服务一环使用 openhongguo（Apache-2.0）。
- 播放 v5 测试向量来自 N3urda/hongguoTV（GPL-3.0）。
- 取流与封面思路参考了调研报告中列出的各开源项目，完整清单见
  `docs/parity-checklist.md`。
