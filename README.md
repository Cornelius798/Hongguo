# duanju-zero

Windows 桌面短剧播放器，便携自包含。下载即用，不用安装；删文件夹即干净，不往系统里写东西。

> 当前版本 3.0.0。

## 是什么

duanju-zero 是一个 Windows 桌面短剧播放器：发现、追剧、播放、下载、弹幕一体，全部在本地完成。
打开即看，不用登录，不用注册；你的剧库、历史、收藏都只存在你自己的电脑上。
扫码登录是可选的——登录后可用官方云端书架与官方历史记录，不登录也能正常看。

## 界面

- **顶部导航 + 全幅内容**：没有左侧边栏，导航在顶部，内容区全宽；搜索框在导航中央，下拉即时结果。
- **流媒体式发现页**：全幅轮播大图（9 秒轮换）+ 继续观看货架 + 横向海报行 + 排行榜，首屏就是想看的剧。
- **详情浮层**：点开一部剧是全屏浮层，海报、简介、选集、换季都在一页里，Esc 或点遮罩关闭，不用来回切页。
- **影院播放页**：视频铺满整个窗口，控制条悬停才出现；右侧可收起的选集栏（分组选集 + 换季），弹幕与选集在同一个 rail 里切换。
- **9:16 竖屏刷剧**：滚轮或方向键切集，边刷边预加载，看完自动连播；竖屏视频窗口自动收窄，不留黑边；小窗置顶可随时开。
- **深色 + 大圆角**：深色默认，iOS/macOS 式大圆角；字体 Windows 优先，拉丁字母与中文各自用最合适的字体渲染。

## 播放

- **多路取源**：openhongguo → SDK → App → djapi → 网站，一路不通自动换下一路；出问题的线路会自动跳过一阵子再试，不用手动换源。
- **流式解密播放**：边下边解边播，不用等整集下完；拖动 Seek 即时响应；链接过期会自动重取，不用手动刷新。
- **编解码自适应**：自动探测本机解码能力，没有 HEVC 就只选 H.264，不再黑屏；只有 HEVC 片源时会明确提示，而不是黑屏。
- **无缝连播**：规划中。
- **弹幕**：官方时间轴弹幕，行数、速度、不透明度（95 / 75 / 50 三档）可调，高赞优先；弹幕断了只丢弹幕，不影响播放。
- **续播与追剧**：断点续播、自动连播、季末自动找下一季、追更提醒。
- **诊断日志**：取源出问题时，本地记一份诊断日志（设置里可开关、查看），出问题不用猜。

## 下载

- 批量下载、按集下载、断点续传、失败集单独重试。
- 清晰度自选；整剧可合并导出为单个视频文件。
- 每集独立的任务状态（排队 / 下载中 / 完成 / 失败 / 已校验），进度、暂停、重试、取消一目了然；应用重启后中断的任务自动续跑。

## 便携与隐私

- **便携**：单个文件夹即全部，解压就能用；删掉文件夹就是卸载干净，不往 C 盘散写文件，不写注册表。
- **没有远程控制点**：不拉取任何远程配置，不接受任何人远程改你的设置；协议配置随包内置基线并经签名校验，验签不过就不用。
- **隐私**：不登录、不上传你的观看记录；所有数据只存本地。诊断日志不记 Cookie 值、签名与响应正文。

## 使用

1. 在 Releases 里下载 `duanju-zero-3.0.0-portable.exe`。
2. 双击运行。首次运行会在 exe 所在目录生成数据文件夹。
3. 搜索想看的剧，点一集就播。

系统要求：Windows 10 / 11，64 位。

## 致谢 / Acknowledgments

duanju-zero 站在不少开源项目的工作之上，感谢每一位作者。括号里一句话说明借了什么；
完整记录（含链接、借用方式、许可证、约束）见仓库根目录的 [ATTRIBUTIONS.md](ATTRIBUTIONS.md)。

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
