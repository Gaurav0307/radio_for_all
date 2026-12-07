import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { getUpcomingScheduleOccurrences } from '../scheduler.js';

export function createPublicRouter({ db, broadcaster, uploadsDir }) {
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
