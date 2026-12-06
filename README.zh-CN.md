[English](README.md)

<div align="center">

<img src="build/icon.png" width="128" alt="红果短剧图标">

# 红果短剧 · Hongguo

**为短剧而生的桌面播放器：发现、追剧、播放、下载、弹幕一体**

[![GitHub release](https://img.shields.io/github/v/release/Cornelius798/Hongguo)](https://github.com/Cornelius798/Hongguo/releases)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Windows build](https://github.com/Cornelius798/Hongguo/actions/workflows/windows.yml/badge.svg)](https://github.com/Cornelius798/Hongguo/actions/workflows/windows.yml)

</div>

> [!IMPORTANT]
> 本项目为非官方第三方客户端，与红果短剧官方无关，仅供个人学习交流。

## 当前版本 v1.0.5

- 安装包文件名终于跟版本号一致了（`Hongguo-1.0.5-win-x64-portable.exe`）
- 播放页窗口能拉得更小：竖屏最小 300×400，横屏最小 300×200
- 播放页按视频真实比例居中显示：竖屏 9:16、宽屏 16:9 都铺满、不出黑边

## 下载

**[⬇️ 下载最新版（Windows 64 位，便携版）](https://github.com/Cornelius798/Hongguo/releases/download/v1.0.5/Hongguo-1.0.5-win-x64-portable.exe)**

其他版本与历史版本见 [Releases](https://github.com/Cornelius798/Hongguo/releases) 页。

系统要求：Windows 10 / 11，64 位。

## 界面预览

![播放页](docs/screenshots/playback.jpg)

*播放页——竖屏视频居中播放，右侧选集栏随时切换，弹幕与选集同在一个 rail 里*

| ![发现页](docs/screenshots/library.jpg) | ![剧集详情](docs/screenshots/detail.jpg) |
| :---: | :---: |
| **发现页**——热播榜与分类海报墙，一眼找到想看的剧 | **剧集详情**——简介、选集、清晰度与下载，一页搞定 |
| ![搜索](docs/screenshots/search.jpg) | ![下载管理](docs/screenshots/downloads.jpg) |
| **搜索**——搜一个剧名，多来源结果，点一部查看全部剧集 | **下载管理**——批量下载、断点续传，进度与状态一目了然 |

## 快速上手

1. 下载上面的便携版，双击运行。首次运行会在 exe 所在目录生成数据文件夹。
2. 搜索想看的剧，点一集就播。
3. 看完一集自动切下一集，一季播完自动找下一季续上。
4. 想下载就点下载，断点续传，重启后自动续跑。

## 特性

- 🎬 **多路取源**：openhongguo → SDK → App → djapi → 网站，一路不通自动换下一路；出问题的线路会自动跳过一阵子再试，不用手动换源
- ▶️ **流式解密播放**：边下边解边播，不用等整集下完；拖动 Seek 即时响应；链接过期自动重取
- 🔍 **封面自动回填**：每季各自的海报，严格匹配、宁缺勿错；缺失的封面启动后自动回填
- 📌 **无缝连播**：一集播完自动切下一集（提前预取），一季播完自动找下一季续上
- 💬 **弹幕**：官方时间轴弹幕，行数、速度、不透明度可调，高赞优先；弹幕断了只丢弹幕，不影响播放
- 📥 **下载**：批量下载、按集下载、断点续传、失败集单独重试；清晰度自选；整剧可合并导出为单个视频文件
- 🖥️ **桌面原生壳**：左侧边栏、直角界面、琥珀主题；播放页按视频真实比例居中，窗口随便拉都不出黑边
- 🔑 **登录可选**：不用登录、不用注册就能看；扫码登录后可用官方云端书架与官方历史记录
- ⚡ **HEVC 自动安装**：首次启动缺 HEVC 时自动安装（微软官方安装包随程序附带，装不上也不阻塞启动、走转码兜底）

## 快捷键

| 按键 | 操作 |
| --- | --- |
| 空格 | 播放 / 暂停（长按临时 2 倍速） |
| ← / → | 快退 / 快进 5 秒 |
| ↑ / ↓ | 上一集 / 下一集 |
| A | 切换连播 |
| S / D | 减速 / 加速播放 |
| F | 切换全屏 |

快捷键可在设置里自定义。

## 常见问题

**杀毒软件报毒怎么办？**
便携版不写注册表、不联网上传你的数据。如遇误报，可将程序所在文件夹加入杀毒软件白名单。

**只有声音、没有画面怎么办？**
一般是本机缺 HEVC 解码。程序首次启动缺 HEVC 时会自动安装；仍不行时会在播放页提示，改选 H.264 清晰度即可。

**封面不显示怎么办？**
封面回填在启动后约 8 秒开始、按剧逐个回填，等一会儿就好。仍不显示可看日志：`%APPDATA%\hongguo-downloader\logs\cover-backfill-YYYY-MM-DD.log`。

**数据存在哪？**
只存在你自己的电脑上：exe 所在目录的数据文件夹（剧库、历史、收藏）与 `%APPDATA%\hongguo-downloader\logs\` 下的日志。删文件夹即干净。

**需要登录吗？**
不用。打开即看；扫码登录是可选的，登录后可用官方云端书架与官方历史记录。

## 便携与隐私

- **便携**：单个文件夹即全部，解压就能用；删掉文件夹就是卸载干净，不往 C 盘散写文件，不写注册表。
- **没有远程控制点**：不拉取任何远程配置，不接受任何人远程改你的设置；协议配置随包内置基线并经签名校验，验签不过就不用。
- **隐私**：不登录、不上传你的观看记录；所有数据只存本地。诊断日志不记 Cookie 值、签名与响应正文。

## 致谢 / Acknowledgments

红果短剧站在不少开源项目的工作之上，感谢每一位作者。括号里一句话说明借了什么；完整记录（含链接、借用方式、许可证、约束）见仓库根目录的 [ATTRIBUTIONS.md](ATTRIBUTIONS.md)。

- jackotom/hongguo-drama（fork 的起点，播放器的骨架）
- beilunyang/openhongguo（首个取源环，匿名 SDK）
- zfdang/hongguo-open-player（流式解密与诊断日志的设计思路）
- ZainCheung/smovie（路由熔断、编解码自适应、协议配置格式与封面磁盘缓存的思路）
- woshishiq1/drpys（纯 JS 签名与 Spade-A 的源头）
- zhangbaio/hongguo（Spade-A 离线解包的验证真值）
- N3urda/hongguoTV（Kotlin 签名与边播边解密的对照实现）
- yangbin1322/hongguo-player（9:16 竖屏沉浸式刷剧的交互范式）
- kiroswu/hongguo-shortdramabox（顶部导航 + 全幅内容的 UI 拓扑与封面降级链）
- margbug01/MyDouyin（播放页右侧选集/弹幕抽屉）
- zhaokangbo/hongguo-rust（榜单、刷剧流与弹幕透明度三档）
- Minireel/HGhub（竖屏刷剧手势状态机参数）
- yuchen0x1/hongguo-pc（命令面板、老板键与设置搜索）
- songdx1019-star/hongguo-desktop-player（小窗与隐身模式的交互思路）
- liangzai-kk/hongguo-short-drama-desktop（主题与选集细节的交互思路）
- frostming/dsh-hongguo（滚轮调音量与胶囊提示）
- sunnysky123/hongguo-web（下载进度卡片的交互思路）
- tsukiyo-zero/hongguoTV（TV 遥控键位语义与跨季连播提示）
- OOIUa/hongguo-android（三套主题与横屏全屏的交互思路）
- skydeadpeng/hongguo-android-cast（控制条紧凑化的数值）
- parallelpan/hongguo-downloader（下载任务系统的架构思想）
- zhenyong97/hongguo-downloader（下载管理任务列表的思路）
- dawei233/hongguo-drama（时间轴弹幕的实现）
- wxyzh/ffmpeg-bvc2（ByteVC2 解码补丁的思路，已评估、暂未采用）
- librempeg/librempeg（ByteVC2 解码的上游正本）

## 许可证

本项目遵循 GPL-3.0。第三方组件的许可证与源码提供义务见仓库根目录的
`THIRD-PARTY-NOTICES.md`；借鉴档案见 `ATTRIBUTIONS.md`。

---

⭐ 如果对你有帮助，欢迎点个 Star。
