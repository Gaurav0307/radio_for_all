<div align="center">

# 📻 Radio For All

**Live Scheduled Internet Radio Studio & Synchronized Broadcast Platform**

[![Go](https://img.shields.io/badge/Go-1.26%2B_Single_Binary-00ADD8?style=flat-square&logo=go&logoColor=white)](golang/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B_Express-339933?style=flat-square&logo=node.js&logoColor=white)](server/)
[![React](https://img.shields.io/badge/React-19_%2B_Web_Audio_API-61DAFB?style=flat-square&logo=react&logoColor=black)](client/)
[![SQLite](https://img.shields.io/badge/SQLite-Embedded_Storage-003B57?style=flat-square&logo=sqlite&logoColor=white)](data/)
[![Broadcast](https://img.shields.io/badge/Icecast2_%2B_Liquidsoap-FFmpeg_Pipeline-FF6B35?style=flat-square)](broadcast/)

*Run a complete, studio-grade internet radio station on localhost, Wi-Fi LAN, or Docker — with zero external dependencies by default, or full Icecast2 + Liquidsoap + FFmpeg live streaming on demand.*

[Features](#-features) •
[Architecture](#-architecture) •
[How to Run](#-how-to-run) •
[Icecast + Liquidsoap](#-native-icecast--liquidsoap--ffmpeg-setup-linux) •
[Docker](#-deploying-with-docker) •
[Configuration](#%EF%B8%8F-configuration-reference) •
[Tests](#-running-tests)

</div>

---

## ✨ Features

### 🎛️ Dual Broadcast Delivery Engines

| Engine | How It Works | Best For |
| :--- | :--- | :--- |
| **Direct Sync Engine** *(Default)* | Zero dependencies. Listeners stream HTTP Range audio synced to the station clock, with standby-deck preloading, equal-power ($\sin/\cos$) crossfading (`0–5s`), per-track loudness leveling (`loudness_gain`), and a **3-Band Linkwitz-Riley Broadcast Compressor + Limiter**. | Instant setup, Windows/macOS/Linux, low server CPU, synchronized browser playback. |
| **Icecast + Liquidsoap + FFmpeg** *(Optional)* | Auto-supervised local `icecast2` + `liquidsoap` + `ffmpeg` encoding **256 kbps MP3** (`/radio.mp3`) and **160 kbps Opus** (`/radio.opus`). Proxied on same-origin `/stream` (no CORS/extra ports) with `.m3u` export (`/api/radio/stream.m3u`), real-time `liq_cue_in` schedule sync, and **Harbor Live DJ Input** (`:8005`, mount `/live`). | Continuous broadcast stream, VLC / Sonos / hardware players, OBS / Mixxx / BUTT live DJs. |

---

### 🎧 Listener Experience (`/`)
- **Real-Time Broadcast Sync**: Live **Server-Sent Events** (`/api/radio/events`) push track changes, schedule transitions, active listener counts, and live track likes.
- **Audio Visualizer & Mastering EQ**: Theme-matched Web Audio frequency spectrum visualizer, volume/mute controls, and listener **EQ Presets** (*Broadcast*, *Flat*, *Warm Bass*, *Vocal Clarity*).
- **Discovery & Audience Engagement**: Live track **Likes (`❤️`)**, **Recently Played** history (`/api/radio/history`), **Up Next** queue, **7-Day Schedule**, and **Song Requests & Dedications**.
- **Mobile, Lock Screen & PWA**: Native **Media Session API** metadata/controls plus installable **PWA** (`manifest.webmanifest` + app-shell service worker).
- **Custom Branding & Support**: Station artwork, accent color themes, announcement banner, and configurable **Donation / Support QR Code** section.

### 🛠️ Admin Studio (`/admin`)
- **Authentication**: Protected studio login (default initial credentials: `admin` / `admin123`, changeable inside **Branding & Settings**).
- **Media Library & Uploads**: Single-file or **Folder Upload** (`webkitdirectory`) supporting `MP3`, `WAV`, `OGG`, `M4A`, `AAC`, `FLAC`, and `OPUS` (up to `500 MB` per file) with SHA-256 + metadata duplicate blocking and per-track Play/Like analytics.
- **Browser Voice Recorder**: Record DJ voice breaks directly from your microphone (`48 kHz / 128 kbps` with high-pass filter and vocal compression) and save to Jingles or click **Save & Air Next** / **Air Next**.
- **Smart Playlist Scheduler**: Drag-and-drop track ordering, **Play Once** or **Play in a Loop**, deterministic **Shuffle**, **Specific Date**, **Weekly**, **Daily**, overnight time slots, **24/7 Fallback Auto-DJ**, conflict detection, intro/bumper jingles, and a **Schedule Simulator**.
- **1-Click Station Backup**: Export a complete `.zip` archive containing an atomic SQLite snapshot (`radio.db`), full `station_export.json`, and custom `branding/` assets.

---

## 🏗️ Architecture

```mermaid
flowchart LR
    Admin["Admin Studio (/admin)"] -->|Manage Tracks, Schedules & Settings| Core
    Core["Go Binary or Node.js Server (:8080)<br/>Scheduler • SQLite • SSE"] -->|HTTP Range + SSE| Direct["Direct Sync Engine<br/>(Web Audio Crossfade + 3-Band EQ)"]
    Core -->|Auto-Supervised + /api/internal/liquidsoap/*| Liq["Liquidsoap + FFmpeg<br/>(Crossfade, Loudness, Harbor DJ :8005)"]
    Liq --> Ice["Icecast2 (:8000)<br/>/radio.mp3 & /radio.opus"]
    Ice -->|/stream Reverse Proxy| Listener["Listener App (/) & VLC (.m3u)"]
    Direct --> Listener
```

---

## 🚀 How to Run

All server modes standardize on port **`8080`** (`http://localhost:8080` for listeners, `http://localhost:8080/admin` for Admin Studio).

### Option 1 — Single-Binary Go Build & Run *(Recommended)*

Compiles both the React UI (`client/dist`) and `radio.liq` directly into a standalone binary (`golang/radio-for-all`) that reads `data/` and `uploads/`:

```bash
npm run build:go
./golang/radio-for-all
```

> **Tip:** To listen from phones or other devices on the same Wi-Fi, open `http://<your-computer-ip>:8080` (ensure TCP port `8080` is allowed through your firewall).

---

### Option 2 — Node.js Production Server

```bash
npm install
npm run build
npm start
```

---

### Option 3 — Development Mode *(Hot Reload)*

Run the backend (`:8080`) and Vite frontend dev server (`:5173`, proxying `/api` and `/stream` to `:8080`) in two terminals:

```bash
# Terminal 1
npm run dev:server

# Terminal 2
npm run dev:client
```

Open **`http://localhost:5173`** in your browser.

---

### Option 4 — Explicit Icecast Wrapper Script *(Linux)*

Launches the app alongside `icecast2` and `liquidsoap` upfront from [`broadcast/run-local.sh`](broadcast/run-local.sh) with `ICECAST_MANAGED=0`:

```bash
npm run start:icecast
```

---

### 🧭 Which Command Should I Use?

| Command | What It Starts | Direct Sync Mode | Icecast + Liquidsoap Mode |
| :--- | :--- | :--- | :--- |
| **`./golang/radio-for-all`** | Standalone Go binary (after `npm run build:go`) | Works immediately | **Auto-starts & stops** `icecast2` + `liquidsoap` on demand |
| **`npm start`** | Node.js server (after `npm run build`) | Works immediately | **Auto-starts & stops** `icecast2` + `liquidsoap` on demand |
| **`npm run start:icecast`** | Wrapper script (`broadcast/run-local.sh` — Go if built, else Node) | Works immediately | Starts `icecast2` + `liquidsoap` **upfront** in your terminal (`ICECAST_MANAGED=0`) |

- **Everyday use**: Run **`./golang/radio-for-all`** or **`npm start`** — both support Direct Sync and automatically manage local Icecast2 + Liquidsoap whenever you enable Icecast mode in Admin Studio.
- **When to use `npm run start:icecast`**: Only when you want `icecast2` and `liquidsoap` running immediately from startup with upfront package checks, or want to pass custom shell env vars (`ICECAST_PORT`, `HARBOR_DJ_PORT`, `ICECAST_SOURCE_PASSWORD`, `ICECAST_ADMIN_PASSWORD`).
- *(Do not run `npm start` and `./golang/radio-for-all` simultaneously — both bind port `8080`.)*

---

## 📡 Native Icecast + Liquidsoap + FFmpeg Setup (Linux)

When `icecast2`, `liquidsoap`, and `ffmpeg` are installed locally, **Radio For All** (`./golang/radio-for-all`, `npm start`, or `npm run dev:server`) automatically supervises them whenever **Broadcast Delivery Mode** is set to **Icecast + Liquidsoap Stream** (with no custom external URL), showing live runtime status inside Admin Studio.

1. **Install system packages** (Ubuntu / Linux Mint / Debian):
   ```bash
   sudo DEBIAN_FRONTEND=noninteractive apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y icecast2 liquidsoap ffmpeg
   ```
2. **Start Radio For All** (`./golang/radio-for-all` or `npm start`), or run `npm run start:icecast`.
3. Open **Admin Studio (`/admin`) → Branding & Settings → Broadcast Delivery Mode**, choose **Icecast + Liquidsoap Stream**, and save.

| Service | Address / Endpoint | Credentials |
| :--- | :--- | :--- |
| **Web App & Admin Studio** | `http://localhost:8080` | `admin` / `admin123` |
| **Same-Origin Stream Relay** | `http://localhost:8080/stream` (or `/api/radio/stream.m3u`) | Public |
| **Icecast Status / Admin** | `http://localhost:8000` | `admin` / `rfa-icecast-admin` |
| **Harbor Live DJ Input** | `127.0.0.1:8005`, mount `/live` | Password: `rfa-dj-live` |

---

## 🐳 Deploying with Docker

### Full Broadcast Stack (`app` + `icecast` + `liquidsoap` + `ffmpeg`)

```bash
docker compose up -d --build
```

Open `http://localhost:8080/admin`, switch **Broadcast Delivery Mode** to **Icecast + Liquidsoap Stream**, and save (`ICECAST_STREAM_URL=http://icecast:8000/radio.mp3` and `ICECAST_MANAGED=0` are pre-wired automatically).

### Standalone App Container *(Direct Sync Mode Only)*

```bash
docker build -t radio-for-all .
docker run -d \
  -p 8080:8080 \
  -e ADMIN_USER=admin \
  -e ADMIN_PASS=change_this_password \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/uploads:/app/uploads \
  --name radio-for-all \
  radio-for-all
```

---

## ⚙️ Configuration Reference

| Flag *(Go)* | Env Var | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `-port` | `PORT` | `8080` | HTTP server listening port |
| `-data` | `DATA_DIR` | `data` | Directory for SQLite database (`radio.db`), secrets & Icecast runtime config |
| `-uploads` | `UPLOADS_DIR` | `uploads` | Directory for uploaded audio (`audio/`) & branding (`branding/`) |
| — | `ICECAST_MANAGED` | `1` *(enabled)* | Set to `0` to disable built-in Icecast/Liquidsoap child process management |
| — | `ICECAST_STREAM_URL` | `http://127.0.0.1:8000/radio.mp3` | External Icecast mount URL proxied by `/stream` |
| — | `ICECAST_PORT` | `8000` | Local Icecast listening port |
| — | `HARBOR_DJ_PORT` | `8005` | Liquidsoap Harbor live DJ input port (`/live`) |

---

## 📂 Project Structure

```text
radio_for_all/
├── broadcast/       # Liquidsoap script (radio.liq), Icecast XML & local launcher
├── client/          # React 19 + Vite + Tailwind + Web Audio API frontend
├── data/            # SQLite database, session secret & runtime Icecast files
├── golang/          # Pure-Go single-binary server & embedded UI/Liquidsoap build
├── server/          # Node.js / Express alternative backend & SSE broadcaster
├── tests/           # End-to-end Node.js integration tests
├── uploads/         # Uploaded audio tracks & station branding images
├── Dockerfile       # Multi-stage Go + Vite container image
└── docker-compose.yml
```

---

## 🧪 Running Tests

```bash
npm test          # Node.js integration tests
npm run test:go   # Go backend tests
```
