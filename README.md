# Radio For All

A live scheduled internet radio broadcast web application where listeners tune into a synchronized broadcast stream and admins upload local music files, configure **Play Once** or **Play in a Loop** playlists, manage listener song requests, customize station branding, insert station jingles/announcements, and schedule shows by date, day of week, and time.

## Features

- **Synchronized Live Radio Stream (`/`)**:
  - Listeners hear the exact live track and timestamp currently broadcasting on the station clock.
  - Real-time Server-Sent Events (`/api/radio/events`) push track transitions, schedule changes, and live listener counts.
  - Live Web Audio frequency spectrum visualizer themed to the station's accent color, custom cover artwork, live announcement banner, up-next queue, and 7-day upcoming schedule.
  - **Listener Song Requests & Dedications**: Listeners can request songs from the station library (or suggest custom songs) with an optional dedication message.
- **Admin Studio (`/admin`)**:
  - Secure admin login (default initial credentials: `admin` / `admin123`, changeable inside **Branding & Settings**).
  - Select local audio files from your computer (`MP3`, `WAV`, `OGG`, `M4A`, `FLAC`, `AAC`, `OPUS`) directly while creating playlists or into the **Music & Jingles** library.
  - Choose **Play Once** (plays tracks once in order and stops when done) or **Play in a Loop** (repeats continuously during the scheduled window).
  - Schedule multiple playlists for any **Specific Date & Time**, **Days of Week & Time**, **Daily**, overnight windows (e.g., `22:00` – `02:00`), or a **24/7 Fallback Auto-DJ**.
  - **Announcements & Jingles**: Upload station IDs/jingles, assign a Show Intro jingle per playlist, or auto-insert a bumper jingle every N songs.
  - **Song Requests Moderation**: Review listener requests and approve them to air next or play immediately.
  - **Custom Station Branding**: Upload custom station logo/cover artwork, pick an accent color theme, and display a live listener announcement banner.
  - Built-in **Schedule Preview & Time Simulator** to check what will air at any future date and time.

## Single-Binary Go Build & Run (Recommended)

All Go source files live cleanly inside `golang/`. You can compile both the backend and the embedded frontend into a **single standalone executable** (`golang/radio-for-all`) that reads your existing `data/` and `uploads/` directories directly:

1. Build the frontend bundle and compile the single Go binary (pure Go, zero CGO):
   ```bash
   npm run build:go
   ```
   *(Or separately: `npm run build` followed by `cd golang && CGO_ENABLED=0 go build -o radio-for-all .`)*
2. Run the single binary from the project root (or from inside `golang/`):
   ```bash
   ./golang/radio-for-all
   ```
   Optional flags / env vars: `-port 3001` (`PORT`), `-data data` (`DATA_DIR`), `-uploads uploads` (`UPLOADS_DIR`).

## Running with Node.js (Alternative)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Build the frontend and start the production server:
   ```bash
   npm run build
   npm start
   ```
   Open `http://localhost:3001` for the public radio and `http://localhost:3001/admin` for Admin Studio.

### Development Mode

Run the backend and Vite dev server in separate terminals:
```bash
npm run dev:server
npm run dev:client
```

## Deploying with Docker

Build and run the container with persistent volumes for the SQLite database (`data/`) and uploaded audio/artwork (`uploads/`):

```bash
docker build -t radio-for-all .
docker run -d \
  -p 3001:3001 \
  -e ADMIN_USER=admin \
  -e ADMIN_PASS=change_this_password \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/uploads:/app/uploads \
  --name radio-for-all \
  radio-for-all
```

## Running Tests

```bash
npm test
npm run test:go
```
