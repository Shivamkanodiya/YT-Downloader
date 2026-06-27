# 🎬 YT Downloader

<div align="center">

A modern, fully **local** YouTube video & playlist downloader — no API keys, no cloud, no limits.

![Node.js](https://img.shields.io/badge/Node.js-18+-339933?style=flat-square&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-4.x-000000?style=flat-square&logo=express&logoColor=white)
![yt-dlp](https://img.shields.io/badge/yt--dlp-latest-FF0000?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

</div>

---

## ✨ Features

- 🎬 **Download any YouTube video or playlist**
- 📐 **Quality selector** — 4K / 1080p / 720p / 480p / 360p
- 🎵 **Audio-only** — MP3 at 320 / 192 / 128 kbps
- 📡 **Real-time progress** — live progress bar, speed & ETA via Server-Sent Events
- 📋 **Playlist support** — download all or select specific videos via checkboxes
- 🖼 **Metadata embedding** — title, artist, thumbnail baked into the file
- 📁 **Download history** — last 20 downloads with Open File / Open Folder
- 🔍 **Dependency checker** — detects yt-dlp & ffmpeg on startup, shows install guide if missing
- 📱 **Responsive** — works on mobile browsers too
- 🌑 **Dark theme** — premium UI with YouTube red accent

---

## 🖥 Tech Stack

| Layer | Tech |
|---|---|
| Backend | Node.js + Express |
| Download engine | yt-dlp (via `child_process.spawn`) |
| Video merging | ffmpeg |
| Progress streaming | Server-Sent Events (SSE) |
| Frontend | Vanilla HTML + CSS + JS (single file) |

---

## 📁 Project Structure

```
/yt-downloader
  server.js        ← Express backend (API + SSE + yt-dlp subprocess)
  package.json
  .gitignore
  LICENSE
  README.md
  /public
    index.html     ← Full frontend (HTML + CSS + JS, one file)
  history.json     ← Auto-created, persists download history
```

---

## 🛠 Prerequisites

### 1. Node.js (v18+)
Download from https://nodejs.org/

### 2. yt-dlp
```bash
# Windows
pip install yt-dlp
# OR
winget install yt-dlp

# macOS
brew install yt-dlp

# Linux
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
  -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
```

### 3. ffmpeg
```bash
# Windows — download from https://www.gyan.dev/ffmpeg/builds/
# Extract and add C:\ffmpeg\bin to your system PATH

# macOS
brew install ffmpeg

# Linux
sudo apt install ffmpeg
```

---

## 🚀 Quick Start

```bash
# 1. Clone the repo
git clone https://github.com/YOUR_USERNAME/yt-downloader.git
cd yt-downloader

# 2. Install dependencies
npm install

# 3. Start the server
node server.js

# 4. Open in browser
# → http://localhost:3000
```

---

## 🔌 API Routes

| Method | Route | Description |
|---|---|---|
| GET | `/api/check-deps` | Checks if yt-dlp & ffmpeg are installed |
| POST | `/api/fetch-info` | Returns video/playlist metadata |
| POST | `/api/download` | Starts a download job, returns `jobId` |
| GET | `/api/progress/:jobId` | SSE stream — progress, speed, ETA, done/error |
| GET | `/api/history` | Returns last 20 downloads |
| POST | `/api/open-file` | Opens file or folder (cross-platform) |

---

## ⚙️ How It Works

1. User pastes a YouTube URL → server calls `yt-dlp --dump-json` to fetch metadata
2. User selects format + quality → server builds yt-dlp command with `--ffmpeg-location`
3. Server spawns yt-dlp, parses stdout line-by-line for progress data
4. Progress is streamed to browser via SSE in real-time
5. On completion, entry is saved to `history.json`

---

## 📝 Notes

- **No YouTube API key required** — yt-dlp handles all fetching
- **100% local** — nothing leaves your machine
- `ytdl-core` is intentionally NOT used (deprecated, broken for many videos)
- yt-dlp is called as a CLI subprocess, not via wrapper libraries

---

## 📄 License

MIT © 2025
