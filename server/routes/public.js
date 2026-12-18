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

  function serveBrandingFile(settingKey, req, res) {
    const row = db
      .prepare('SELECT value FROM station_settings WHERE key = ?')
      .get(settingKey);
    if (!row?.value || !brandingDir) return false;
    const safeName = path.basename(row.value);
    const filePath = path.join(brandingDir, safeName);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    const ext = path.extname(safeName).toLowerCase();
    res.setHeader('Content-Type', IMAGE_MIME_MAP[ext] || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else if (!res.writableEnded) res.end();
    });
    res.on('close', () => {
      if (!res.writableFinished) stream.destroy();
    });
    stream.pipe(res);
    return true;
  }

  router.get('/station/artwork', (req, res) => {
    if (!serveBrandingFile('station_artwork', req, res)) {
      return res.status(404).json({ error: 'No custom station artwork' });
    }
  });

  router.get('/station/donation-qr', async (req, res) => {
    if (serveBrandingFile('donation_qr_image', req, res)) {
      return;
    }
    try {
      const linkRow = db
        .prepare("SELECT value FROM station_settings WHERE key = 'donation_link'")
        .get();
      if (!linkRow?.value) {
        return res.status(404).json({ error: 'No donation QR configured' });
      }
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
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to generate QR code' });
      }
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
    const unlike = req.body?.action === 'unlike';
    const updated = unlike
      ? db
          .prepare('UPDATE tracks SET likes_count = MAX(0, likes_count - 1) WHERE id = ? RETURNING likes_count')
          .get(trackId)
      : db
          .prepare('UPDATE tracks SET likes_count = likes_count + 1 WHERE id = ? RETURNING likes_count')
          .get(trackId);
    if (!updated) {
      return res.status(404).json({ error: 'Track not found' });
    }
    const nextLikes = Number(updated.likes_count) || 0;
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
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return res.status(404).json({ error: 'Audio file missing on disk' });
    }
    if (!stat.isFile()) {
      return res.status(404).json({ error: 'Audio file missing on disk' });
    }

    const fileSize = stat.size;
    const mimeType = track.mime_type || 'audio/mpeg';
    const range = req.headers.range;

    const pipeStream = (stream) => {
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else if (!res.writableEnded) res.end();
      });
      res.on('close', () => {
        if (!res.writableFinished) stream.destroy();
      });
      stream.pipe(res);
    };

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) {
        return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      }
      let start;
      let end;
      if (!match[1]) {
        const suffixLen = parseInt(match[2], 10);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0 || fileSize === 0) {
          return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
        }
        start = Math.max(0, fileSize - suffixLen);
        end = fileSize - 1;
      } else {
        start = parseInt(match[1], 10);
        end = match[2] ? Math.min(fileSize - 1, parseInt(match[2], 10)) : fileSize - 1;
      }

      if (fileSize === 0 || start >= fileSize || start > end) {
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
      pipeStream(fs.createReadStream(filePath, { start, end }));
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
      });
      pipeStream(fs.createReadStream(filePath));
    }
  });

  function isAuthorizedLiquidsoapBridge(req) {
    const expectedToken = process.env.LIQUIDSOAP_TOKEN || '';
    if (expectedToken) {
      const provided = req.get('x-liquidsoap-token') || String(req.query.token || '');
      return provided === expectedToken;
    }
    const rawIp = String(req.socket?.remoteAddress || req.ip || '');
    const normalized = rawIp.startsWith('::ffff:') ? rawIp.slice(7) : rawIp;
    return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
  }

  // Liquidsoap dynamic source bridge: returns next sequential track cue & annotate URI
  router.get('/internal/liquidsoap/next', (req, res) => {
    if (!isAuthorizedLiquidsoapBridge(req)) {
      return res.status(401).json({ error: 'Unauthorized Liquidsoap bridge request' });
    }

    const { state, cueId, cueInMs = 0 } = broadcaster.getNextLiquidsoapCue(Date.now());
    if (!state?.onAir || !state.track?.id) {
      if (req.query.format === 'annotate') {
        return res.status(204).end();
      }
      return res.json({ onAir: false });
    }

    const row = db
      .prepare('SELECT id, filename, loudness_gain, duration_ms FROM tracks WHERE id = ?')
      .get(state.track.id);
    if (!row?.filename) {
      if (req.query.format === 'annotate') return res.status(204).end();
      return res.status(404).json({ error: 'Track file missing' });
    }

    const uploadsPrefix = path.resolve(process.env.LIQUIDSOAP_UPLOADS_DIR || uploadsDir);
    const filePath = path.posix.join(
      uploadsPrefix.replace(/\\/g, '/'),
      path.basename(row.filename)
    );
    const gain = Math.max(0.25, Math.min(2.5, Number(row.loudness_gain) || 1.0));
    const dbGain = 20 * Math.log10(gain);
    const liqAmplifyDb = `${dbGain >= 0 ? '+' : ''}${dbGain.toFixed(2)} dB`;

    const esc = (v) =>
      String(v || '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
    const cueInPart = cueInMs > 1500 ? `,liq_cue_in="${(cueInMs / 1000).toFixed(2)}"` : '';
    const annotateUri = `annotate:title="${esc(state.track.title)}",artist="${esc(
      state.track.artist
    )}",album="${esc(state.track.album)}",liq_amplify="${liqAmplifyDb}",rfa_jingle="${
      state.track.isJingle ? '1' : '0'
    }",rfa_track_id="${row.id}",rfa_cue_id="${esc(cueId)}"${cueInPart}:${filePath}`;

    if (req.query.format === 'annotate') {
      res.type('text/plain').send(annotateUri);
      return;
    }

    const st = broadcaster.getStationSettings();
    res.json({
      onAir: true,
      cueId,
      cueInMs,
      trackId: row.id,
      title: state.track.title,
      artist: state.track.artist,
      album: state.track.album,
      filename: row.filename,
      filePath,
      loudnessGain: gain,
      liqAmplifyDb,
      isJingle: Boolean(state.track.isJingle),
      durationMs: Number(row.duration_ms) || state.track.durationMs,
      crossfadeSeconds: Math.max(0, Math.min(10, Number(st.crossfade_seconds ?? 2) || 0)),
      annotateUri,
    });
  });

  // Liquidsoap track-start webhook: locks Web UI Now Playing & Progress Bar to Icecast audio
  router.post('/internal/liquidsoap/now-playing', (req, res) => {
    if (!isAuthorizedLiquidsoapBridge(req)) {
      return res.status(401).json({ error: 'Unauthorized Liquidsoap bridge request' });
    }
    const { cueId, trackId, delayMs } = req.body || {};
    const ok = broadcaster.reportLiquidsoapTrackStarted({ cueId, trackId, delayMs });
    if (!ok) {
      return res.status(404).json({ error: 'Unknown cue or track id' });
    }
    res.json({ ok: true });
  });

  // Liquidsoap schedule/override watcher: tells Liquidsoap to SKIP (schedule/admin change) or FLUSH (air-next queue)
  router.get('/internal/liquidsoap/poll', (req, res) => {
    if (!isAuthorizedLiquidsoapBridge(req)) {
      return res.status(401).json({ error: 'Unauthorized Liquidsoap bridge request' });
    }
    const cueId = String(req.query.cueId || '');
    const action = broadcaster.getLiquidsoapPollAction(cueId, Date.now());
    res.type('text/plain').send(action);
  });

  // External player (.m3u) playlist pointing to the same-origin /stream relay
  router.get('/radio/stream.m3u', (req, res) => {
    const st = broadcaster.getStationSettings();
    const rawProto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim().toLowerCase();
    const proto = rawProto === 'https' ? 'https' : 'http';
    const host = String(req.get('host') || '127.0.0.1:8080').replace(/[\r\n]/g, '').trim() || '127.0.0.1:8080';
    const streamUrl = `${proto}://${host}/stream`;
    const stationTitle = String(st.station_name || 'Radio For All').replace(/[\r\n]+/g, ' ').trim() || 'Radio For All';
    const body = `#EXTM3U\n#EXTINF:-1,${stationTitle}\n${streamUrl}\n`;
    res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="radio-for-all.m3u"');
    res.send(body);
  });

  return router;
}
