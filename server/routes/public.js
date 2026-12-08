import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { getUpcomingScheduleOccurrences } from '../scheduler.js';

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function createPublicRouter({ db, broadcaster, uploadsDir, brandingDir }) {
  const router = express.Router();

  router.get('/radio/state', (_req, res) => {
    const state = broadcaster.buildFullState(Date.now());
    res.json(state);
  });

  router.get('/radio/events', (req, res) => {
    broadcaster.addClient(req, res);
  });

  router.get('/radio/schedule', (req, res) => {
    const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
    const occurrences = getUpcomingScheduleOccurrences(db, Date.now(), days);
    res.json({
      serverTimeMs: Date.now(),
      occurrences,
    });
  });

  function serveBrandingFile(settingKey, res) {
    const row = db
      .prepare('SELECT value FROM station_settings WHERE key = ?')
      .get(settingKey);
    if (!row?.value || !brandingDir) return false;
    const safeName = path.basename(row.value);
    const filePath = path.join(brandingDir, safeName);
    if (!fs.existsSync(filePath)) return false;
    const ext = path.extname(safeName).toLowerCase();
    res.setHeader('Content-Type', IMAGE_MIME_MAP[ext] || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    fs.createReadStream(filePath).pipe(res);
    return true;
  }

  router.get('/station/artwork', (_req, res) => {
    if (!serveBrandingFile('station_artwork', res)) {
      return res.status(404).json({ error: 'No custom station artwork' });
    }
  });

  router.get('/station/donation-qr', async (_req, res) => {
    if (serveBrandingFile('donation_qr_image', res)) {
      return;
    }
    const linkRow = db
      .prepare("SELECT value FROM station_settings WHERE key = 'donation_link'")
      .get();
    if (!linkRow?.value) {
      return res.status(404).json({ error: 'No donation QR configured' });
    }
    try {
      const svg = await QRCode.toString(linkRow.value, {
        type: 'svg',
        width: 280,
        margin: 2,
        color: { dark: '#09090b', light: '#ffffff' },
      });
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(svg);
    } catch {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  router.get('/radio/catalog', (_req, res) => {
    const enabledRow = db
      .prepare("SELECT value FROM station_settings WHERE key = 'requests_enabled'")
      .get();
    if (enabledRow?.value === '0') {
      return res.json({ enabled: false, tracks: [] });
    }
    const tracks = db
      .prepare(
        'SELECT id, title, artist, album, duration_ms FROM tracks WHERE is_jingle = 0 ORDER BY title ASC'
      )
      .all();
    res.json({ enabled: true, tracks });
  });

  router.get('/radio/requests', (_req, res) => {
    const requests = db
      .prepare(`
        SELECT id, listener_name, track_id, requested_title, requested_artist,
               dedication_note, status, play_at_ms, ends_at_ms, created_at
        FROM song_requests
        WHERE status IN ('pending', 'queued', 'played')
        ORDER BY CASE status WHEN 'queued' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                 COALESCE(play_at_ms, created_at) ASC,
                 id DESC
        LIMIT 25
      `)
      .all();
    res.json({ requests });
  });

  router.post('/radio/requests', (req, res) => {
    const enabledRow = db
      .prepare("SELECT value FROM station_settings WHERE key = 'requests_enabled'")
      .get();
    if (enabledRow?.value === '0') {
      return res.status(403).json({ error: 'Song requests are currently paused by the admin.' });
    }

    const { listenerName, trackId, requestedTitle, requestedArtist, dedicationNote } =
      req.body || {};

    let resolvedTrack = null;
    if (trackId !== undefined && trackId !== null && trackId !== '') {
      resolvedTrack = db
        .prepare('SELECT id, title, artist FROM tracks WHERE id = ? AND is_jingle = 0')
        .get(Number(trackId));
      if (!resolvedTrack) {
        return res.status(404).json({ error: 'Selected track not found in station library' });
      }
    }

    const title = resolvedTrack
      ? resolvedTrack.title
      : String(requestedTitle || '').trim().slice(0, 120);
    const artist = resolvedTrack
      ? resolvedTrack.artist
      : String(requestedArtist || '').trim().slice(0, 100);

    if (!title) {
      return res.status(400).json({ error: 'Song title or library track selection is required' });
    }

    const cleanName = String(listenerName || 'Anonymous Listener').trim().slice(0, 60) || 'Anonymous Listener';
    const cleanNote = String(dedicationNote || '').trim().slice(0, 200);
    const now = Date.now();

    const info = db
      .prepare(`
        INSERT INTO song_requests (
          listener_name, track_id, requested_title, requested_artist,
          dedication_note, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
      `)
      .run(
        cleanName,
        resolvedTrack ? resolvedTrack.id : null,
        title,
        artist,
        cleanNote,
        now,
        now
      );

    const created = db
      .prepare(
        'SELECT id, listener_name, track_id, requested_title, requested_artist, dedication_note, status, created_at FROM song_requests WHERE id = ?'
      )
      .get(info.lastInsertRowid);

    res.status(201).json({ request: created });
  });

  router.get('/radio/history', (_req, res) => {
    const history = db
      .prepare(`
        SELECT ph.*, COALESCE(t.likes_count, 0) AS likes_count
        FROM play_history ph
        LEFT JOIN tracks t ON t.id = ph.track_id
        WHERE ph.is_jingle = 0
        ORDER BY ph.started_at_ms DESC, ph.id DESC
        LIMIT 15
      `)
      .all();
    res.json({ history });
  });

  router.post('/tracks/:id/like', (req, res) => {
    const trackId = Number(req.params.id);
    if (!Number.isInteger(trackId) || trackId <= 0) {
      return res.status(400).json({ error: 'Invalid track id' });
    }
    const existing = db.prepare('SELECT id, likes_count FROM tracks WHERE id = ?').get(trackId);
    if (!existing) {
      return res.status(404).json({ error: 'Track not found' });
    }
    const unlike = req.body?.action === 'unlike';
    const nextLikes = Math.max(0, (Number(existing.likes_count) || 0) + (unlike ? -1 : 1));
    db.prepare('UPDATE tracks SET likes_count = ? WHERE id = ?').run(nextLikes, trackId);
    broadcaster.notifyTrackLiked(trackId, nextLikes);
    res.json({ trackId, likesCount: nextLikes });
  });

  router.get('/tracks/:id/stream', (req, res) => {
    const trackId = Number(req.params.id);
    if (!Number.isInteger(trackId) || trackId <= 0) {
      return res.status(400).json({ error: 'Invalid track id' });
    }

    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
    if (!track) {
      return res.status(404).json({ error: 'Track not found' });
    }

    const safeName = path.basename(track.filename);
    const filePath = path.join(uploadsDir, safeName);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Audio file missing on disk' });
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const mimeType = track.mime_type || 'audio/mpeg';
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : fileSize - 1;

      if (start >= fileSize || end >= fileSize || start > end) {
        return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      }

      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': mimeType,
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });

  return router;
}
