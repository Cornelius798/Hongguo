[简体中文](README.zh-CN.md)

<div align="center">

<img src="build/icon.png" width="128" alt="Hongguo icon">

# Hongguo · Short Drama Player

**A desktop player built for short dramas: discover, follow, watch, download, and danmaku — all in one**

[![GitHub release](https://img.shields.io/github/v/release/Cornelius798/Hongguo)](https://github.com/Cornelius798/Hongguo/releases)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Windows build](https://github.com/Cornelius798/Hongguo/actions/workflows/windows.yml/badge.svg)](https://github.com/Cornelius798/Hongguo/actions/workflows/windows.yml)

</div>

> [!IMPORTANT]
> This is an unofficial third-party client, not affiliated with Hongguo's official service. For personal learning and communication only.

## Current version v1.0.5

- The installer filename now matches the version number (`Hongguo-1.0.5-win-x64-portable.exe`)
- The player window can be dragged smaller: portrait minimum 300×400, landscape minimum 300×200
- The player stage centers the video at its real aspect ratio: portrait 9:16 and landscape 16:9 both fill the stage with no black bars

## Download

**[⬇️ Download the latest release (Windows 64-bit, portable)](https://github.com/Cornelius798/Hongguo/releases/download/v1.0.5/Hongguo-1.0.5-win-x64-portable.exe)**

See the [Releases](https://github.com/Cornelius798/Hongguo/releases) page for other and older versions.

System requirements: Windows 10 / 11, 64-bit.

## Screenshots

![Playback](docs/screenshots/playback.jpg)

*Playback — a portrait video centered on screen, with the episode panel on the right; danmaku and episode selection share one rail*

| ![Browse](docs/screenshots/library.jpg) | ![Episode details](docs/screenshots/detail.jpg) |
| :---: | :---: |
| **Browse** — trending charts and categorized poster walls, find something to watch at a glance | **Episode details** — synopsis, episode list, quality and downloads, all on one page |
| ![Search](docs/screenshots/search.jpg) | ![Download manager](docs/screenshots/downloads.jpg) |
| **Search** — search a title, get multi-source results, open any drama to see all its episodes | **Download manager** — batch downloads, resume support, progress and status at a glance |

## Quick start

1. Download the portable build above and double-click to run. On first launch, a data folder is created next to the exe.
2. Search for a drama and click an episode to play.
3. When an episode ends, the next one starts automatically; when a season ends, the next season continues automatically.
4. To download, click download — downloads resume after interruption and pick up automatically after a restart.

## Features

- 🎬 **Multi-source fetching**: openhongguo → SDK → App → djapi → web. If one source fails, the next takes over automatically; a failing source is skipped for a while and retried later — no manual source switching
- ▶️ **Streaming decryption playback**: decrypts while downloading, so playback starts without waiting for the whole episode; seeking responds instantly; expired links are refreshed automatically
- 🔍 **Automatic cover backfill**: each season gets its own poster, strictly matched — a wrong cover is worse than a blank one; missing covers are backfilled automatically after launch
- 📌 **Seamless autoplay**: the next episode starts automatically when one ends (prefetched in advance); the next season continues automatically when a season ends
- 💬 **Danmaku**: official timeline danmaku, with adjustable rows, speed and opacity; top-voted comments first; if danmaku fails, only danmaku is lost — playback is unaffected
- 📥 **Downloads**: batch and per-episode downloads, resumable, failed episodes retry individually; quality selectable; a whole drama can be exported as a single merged video file
- 🖥️ **Native desktop shell**: left sidebar, square corners, amber theme; the player stage centers the video at its real aspect ratio, so dragging the window to any size leaves no black bars
- 🔑 **Optional login**: watch without logging in or registering; scan a QR code to log in and use the official cloud bookshelf and watch history
- ⚡ **Automatic HEVC install**: if HEVC is missing on first launch, it is installed automatically (the official Microsoft installer is bundled with the app; if installation fails, startup is not blocked and a transcoding fallback is used)

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| Space | Play / Pause (hold for temporary 2× speed) |
| ← / → | Seek back / forward 5 seconds |
| ↑ / ↓ | Previous / Next episode |
| A | Toggle autoplay |
| S / D | Slower / Faster playback |
| F | Toggle fullscreen |

Shortcuts can be customized in Settings.

## FAQ

**My antivirus flags it. What should I do?**
The portable build writes nothing to the registry and uploads none of your data. If it is flagged, add the folder containing the program to your antivirus allowlist.

**I hear audio but see no picture. What should I do?**
This usually means the machine lacks HEVC decoding. The app installs HEVC automatically on first launch if it is missing; if it still does not work, the player will prompt you — switch to an H.264 quality.

**Covers are not showing. What should I do?**
Cover backfill starts about 8 seconds after launch and works through dramas one by one — give it a moment. If covers still do not appear, check the log: `%APPDATA%\hongguo-downloader\logs\cover-backfill-YYYY-MM-DD.log`.

**Where is my data stored?**
Only on your own computer: a data folder next to the exe (library, history, favorites) and logs under `%APPDATA%\hongguo-downloader\logs\`. Deleting the folder removes everything cleanly.

**Do I need to log in?**
No. Open and watch; QR-code login is optional, and unlocks the official cloud bookshelf and watch history after logging in.

## Portable & privacy

- **Portable**: a single folder is the whole app — unzip and run; deleting the folder uninstalls it cleanly. Nothing is scattered onto the C: drive, and nothing is written to the registry.
- **No remote control**: the app pulls no remote configuration and nobody can remotely change your settings; the bundled protocol configuration is signed, and if signature verification fails it is not used.
- **Privacy**: no login, and your watch history is never uploaded; all data stays local. Diagnostic logs record no cookie values, signatures, or response bodies.

## Acknowledgments

Hongguo stands on the work of many open-source projects — thanks to every author. The one-line note in parentheses says what was borrowed; the full record (links, how each was used, licenses, constraints) is in [ATTRIBUTIONS.md](ATTRIBUTIONS.md) at the repository root.

- jackotom/hongguo-drama (the fork origin, the skeleton of the player)
- beilunyang/openhongguo (the first source in the chain, an anonymous SDK)
- zfdang/hongguo-open-player (the design of streaming decryption and diagnostic logging)
- ZainCheung/smovie (ideas for route circuit breaking, codec adaptation, the protocol config format, and cover disk caching)
- woshishiq1/drpys (the source of the pure-JS signing and Spade-A)
- zhangbaio/hongguo (ground truth for Spade-A offline unpacking)
- N3urda/hongguoTV (the reference implementation for Kotlin signing and decrypt-while-playing)
- yangbin1322/hongguo-player (the interaction pattern for immersive 9:16 portrait binge-watching)
- kiroswu/hongguo-shortdramabox (the UI topology of top navigation + full-width content, and the cover fallback chain)
- margbug01/MyDouyin (the episode/danmaku drawer on the right of the player page)
- zhaokangbo/hongguo-rust (charts, the binge-watch stream, and the three danmaku opacity levels)
- Minireel/HGhub (gesture state machine parameters for portrait binge-watching)
- yuchen0x1/hongguo-pc (command palette, boss key, and settings search)
- songdx1019-star/hongguo-desktop-player (interaction ideas for the mini window and stealth mode)
- liangzai-kk/hongguo-short-drama-desktop (interaction details for themes and episode selection)
- frostming/dsh-hongguo (scroll-to-adjust-volume and the capsule tooltip)
- sunnysky123/hongguo-web (interaction ideas for the download progress card)
- tsukiyo-zero/hongguoTV (TV remote key semantics and cross-season autoplay hints)
- OOIUa/hongguo-android (three themes and landscape fullscreen interaction)
- skydeadpeng/hongguo-android-cast (the numbers for compacting the controls)
- parallelpan/hongguo-downloader (the architecture of the download task system)
- zhenyong97/hongguo-downloader (ideas for the download task list)
- dawei233/hongguo-drama (the timeline danmaku implementation)
- wxyzh/ffmpeg-bvc2 (ideas for the ByteVC2 decoding patch — evaluated, not adopted yet)
- librempeg/librempeg (the upstream source of ByteVC2 decoding)

## License

This project is licensed under GPL-3.0. For third-party component licenses and source provision obligations, see `THIRD-PARTY-NOTICES.md` at the repository root; the borrowing record is in `ATTRIBUTIONS.md`.

---

⭐ If this helps you, please give it a Star.
