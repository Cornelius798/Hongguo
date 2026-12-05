# duanju-zero 远端配置（source of truth）

本目录的两个文件是取源配置与版本信息的源头，应用启动时从公开仓库拉取它们：

- `source-routes.json` — 播放取源顺序/开关与搜索通道顺序/开关。
- `version.json` — 最新版本号与下载链接，用于应用内更新提醒。

## 为什么必须放在公开仓库

`duanju-zero` 是私有仓库：未授权的 `raw.githubusercontent.com` 请求会返回
404，GitHub releases API 同样需要授权；而且应用内绝不能内置 PAT 之类的凭据。
所以这两个文件不能从本仓库直接拉取，必须复制到公开仓库的指定目录：

- 公开仓库：`Cornelius798/proxy-pool`（public，`master` 分支，`duanju-zero/` 目录）
- 配置拉取地址：`https://raw.githubusercontent.com/Cornelius798/proxy-pool/master/duanju-zero/source-routes.json`
- 版本拉取地址：`https://raw.githubusercontent.com/Cornelius798/proxy-pool/master/duanju-zero/version.json`

发布流程：改好本目录的文件后，把同名文件复制到公开仓库的 `master` 分支 `duanju-zero/` 目录。
公开仓库还没建好、离线或拉取失败时，应用一律静默回退，不阻塞启动、不报错、
不影响播放：先用上一次拉到的本地缓存（`source-routes-cache.json`，在应用
user-data 目录），再用内置默认。

## source-routes.json 格式

```json
{
  "version": 1,
  "updated": "2026-12-03",
  "playback": {
    "order": ["openhongguo", "sdk", "app", "djapi", "web"],
    "disabled": []
  },
  "search": {
    "order": ["mirror", "app"],
    "disabled": []
  }
}
```

- `playback.order`：播放源 ID，只能是 `openhongguo` / `sdk` / `app` / `djapi` / `web`。
- `playback.disabled`：暂时关闭的播放源（保留在顺序里，恢复启用时顺序不变）。
- `search.order`：搜索通道，只能是 `mirror`（官网搜索）/ `app`（App 搜索）。
- `search.disabled`：暂时关闭的搜索通道。
- 只控制路由（启用与顺序），不执行代码，不改动签名逻辑。
- 校验失败（未知 ID、空顺序、类型错误等）时整份文件丢弃；未知字段忽略。

## version.json 格式

```json
{
  "latestVersion": "2.0.5",
  "downloadUrl": "https://github.com/Cornelius798/duanju-zero/releases/tag/v2.0.5",
  "notes": "…"
}
```

- `downloadUrl` 只接受本项目发布页的 tag 链接，其他地址会被拒绝。
- 新版出现时应用只显示可关闭的横幅提醒，带打开下载页的按钮；不自动下载、不自动安装。
- 每次发版时把 `latestVersion` / `downloadUrl` 改成新版。
