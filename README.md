# Radio For All

A live scheduled internet radio broadcast web application where listeners tune into a synchronized broadcast stream and admins upload local music files, configure **Play Once** or **Play in a Loop** playlists, and schedule shows by date, day of week, and time.

## Features

- **Synchronized Live Radio Stream (`/`)**:
  - Listeners hear the exact live track and timestamp currently broadcasting on the station clock.
  - Real-time Server-Sent Events (`/api/radio/events`) push track transitions, schedule changes, and live listener counts.
  - Live Web Audio frequency spectrum visualizer, up-next queue, and 7-day upcoming schedule.
- **Admin Studio (`/admin`)**:
  - Secure admin login (default initial credentials: `admin` / `admin123`, changeable inside **Station Settings**).
  - Select local audio files from your computer (`MP3`, `WAV`, `OGG`, `M4A`, `FLAC`, `AAC`, `OPUS`) directly while creating playlists or into the Station Music Library.
  - Choose **Play Once** (plays tracks once in order and stops when done) or **Play in a Loop** (repeats continuously during the scheduled window).
  - Schedule multiple playlists for any **Specific Date & Time**, **Days of Week & Time**, **Daily**, overnight windows (e.g., `22:00` – `02:00`), or a **24/7 Fallback Auto-DJ**.
  - Built-in **Schedule Preview & Time Simulator** to check what will air at any future date and time.

## Running the App

1. Install dependencies (if not already installed):
   ```bash
   npm install
   ```
2. Build the frontend and start the production server:
   ```bash
   npm run build
   npm start
   ```
   Then open `http://localhost:3001` in your browser (`http://localhost:3001/admin` for Admin Studio).

### Development Mode

Run the backend and Vite dev server in separate terminals:
```bash
npm run dev:server
npm run dev:client
```

## Running Tests

```bash
npm test
```
