import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';
import {
  clearSessionCookie,
  createSessionToken,
  getAdminFromRequest,
  hashPassword,
  makeRequireAdmin,
  setSessionCookie,
  verifyPassword,
} from '../auth.js';
import {
  detectScheduleConflicts,
  loadPlaylistsWithDetails,
  resolveBroadcastState,
} from '../scheduler.js';

const ALLOWED_EXTS = new Set([
  '.mp3',
  '.wav',
  '.ogg',
  '.oga',
  '.opus',
  '.m4a',
  '.aac',
  '.flac',
  '.webm',
  '.weba',
]);

const EXT_MIME_MAP = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.weba': 'audio/webm',
};

function cleanTitleFromFilename(originalName) {
  return path
    .basename(originalName, path.extname(originalName))
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isValidTimeHHMM(val) {
  return typeof val === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(val);
}

function isValidDateYYYYMMDD(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val);
}

function validateAndNormalizeSchedules(schedules) {
  if (!Array.isArray(schedules)) return [];
  const normalized = [];

  for (const s of schedules) {
    if (!s || typeof s !== 'object') continue;
    const type = s.schedule_type || s.scheduleType;
    if (!['date', 'weekly', 'daily'].includes(type)) {
      throw new Error(`Invalid schedule_type: ${type}`);
    }
    const startTime = s.start_time ?? s.startTime;
    const endTime = s.end_time ?? s.endTime ?? null;
    if (!isValidTimeHHMM(startTime)) {
      throw new Error(`Invalid start_time "${startTime}". Expected HH:MM (24-hour).`);
    }
    if (endTime !== null && endTime !== '' && !isValidTimeHHMM(endTime)) {
      throw new Error(`Invalid end_time "${endTime}". Expected HH:MM (24-hour).`);
    }

    let specificDate = null;
    let daysOfWeek = null;

    if (type === 'date') {
      specificDate = s.specific_date ?? s.specificDate;
      if (!isValidDateYYYYMMDD(specificDate)) {
        throw new Error(`Invalid specific_date "${specificDate}". Expected YYYY-MM-DD.`);
      }
    } else if (type === 'weekly') {
      const rawDays = s.days_of_week ?? s.daysOfWeek ?? [];
      const uniqueDays = [
        ...new Set(
          (Array.isArray(rawDays) ? rawDays : [])
            .map(Number)
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
        ),
      ].sort((a, b) => a - b);
      if (uniqueDays.length === 0) {
        throw new Error('Weekly schedule requires at least one day of the week.');
      }
      daysOfWeek = JSON.stringify(uniqueDays);
    }

    normalized.push({
      schedule_type: type,
      specific_date: specificDate,
      days_of_week: daysOfWeek,
      start_time: startTime,
      end_time: endTime === '' ? null : endTime,
      enabled: s.enabled === false || s.enabled === 0 ? 0 : 1,
    });
  }

  return normalized;
}

export function createAdminRouter({ db, secret, broadcaster, uploadsDir }) {
  const router = express.Router();
  const requireAdmin = makeRequireAdmin(secret, db);

  fs.mkdirSync(uploadsDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.mp3';
      const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
      cb(null, unique);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: 150 * 1024 * 1024, files: 50 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const isAudioMime = file.mimetype && file.mimetype.startsWith('audio/');
      if (ALLOWED_EXTS.has(ext) || isAudioMime) {
        cb(null, true);
      } else {
        cb(new Error(`Unsupported audio file type: ${file.originalname}`));
      }
    },
  });

  // --- Auth Routes ---
  router.get('/me', (req, res) => {
    const admin = getAdminFromRequest(req, secret, db);
    if (!admin) {
      return res.json({ authenticated: false, admin: null });
    }
    return res.json({
      authenticated: true,
      admin: {
        id: admin.id,
        username: admin.username,
        mustChangePassword: Boolean(admin.must_change_password),
      },
    });
  });

  router.post('/login', (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const admin = db
      .prepare('SELECT * FROM admins WHERE username = ?')
      .get(String(username).trim());

    if (!admin || !verifyPassword(String(password), admin.password_hash)) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = createSessionToken(
      { adminId: admin.id, username: admin.username },
      secret
    );
    setSessionCookie(res, token);

    return res.json({
      authenticated: true,
      admin: {
        id: admin.id,
        username: admin.username,
        mustChangePassword: Boolean(admin.must_change_password),
      },
    });
  });

  router.post('/logout', (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  router.post('/change-password', requireAdmin, (req, res) => {
    const { currentPassword, newPassword, newUsername } = req.body || {};
    if (!currentPassword || !newPassword || String(newPassword).length < 6) {
      return res
        .status(400)
        .json({ error: 'Current password and new password (min 6 chars) are required' });
    }

    const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
    if (!admin || !verifyPassword(String(currentPassword), admin.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const targetUsername =
      newUsername && String(newUsername).trim().length >= 3
        ? String(newUsername).trim()
        : admin.username;

    try {
      db.prepare(
        'UPDATE admins SET username = ?, password_hash = ?, must_change_password = 0 WHERE id = ?'
      ).run(targetUsername, hashPassword(String(newPassword)), admin.id);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const token = createSessionToken(
      { adminId: admin.id, username: targetUsername },
      secret
    );
    setSessionCookie(res, token);

    return res.json({
      ok: true,
      admin: {
        id: admin.id,
        username: targetUsername,
        mustChangePassword: false,
      },
    });
  });

  // --- Track / Media Library Routes ---
  router.get('/tracks', requireAdmin, (_req, res) => {
    const tracks = db
      .prepare(`
        SELECT t.*,
          (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.track_id = t.id) AS playlist_count
        FROM tracks t
        ORDER BY t.created_at DESC, t.id DESC
      `)
      .all();
    res.json({ tracks });
  });

  router.post('/tracks/upload', requireAdmin, (req, res) => {
    upload.array('files', 50)(req, res, async (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || 'Upload failed' });
      }
      const files = req.files || [];
      if (files.length === 0) {
        return res.status(400).json({ error: 'No audio files provided' });
      }

      let clientDurations = {};
      if (req.body?.durations) {
        try {
          clientDurations = JSON.parse(req.body.durations);
        } catch {
          clientDurations = {};
        }
      }

      const insertStmt = db.prepare(`
        INSERT INTO tracks (filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const created = [];
      for (const file of files) {
        const ext = path.extname(file.originalname).toLowerCase();
        let title = cleanTitleFromFilename(file.originalname) || 'Untitled Track';
        let artist = 'Unknown Artist';
        let album = '';
        let durationMs = 0;

        try {
          const meta = await parseFile(file.path, { duration: true });
          if (meta.common?.title) title = meta.common.title.trim();
          if (meta.common?.artist) artist = meta.common.artist.trim();
          if (meta.common?.album) album = meta.common.album.trim();
          if (meta.format?.duration && Number.isFinite(meta.format.duration)) {
            durationMs = Math.round(meta.format.duration * 1000);
          }
        } catch {
          // Ignore parse errors and check client fallback
        }

        if (durationMs <= 0 && clientDurations[file.originalname]) {
          const fallbackMs = Math.round(Number(clientDurations[file.originalname]) * 1000);
          if (Number.isFinite(fallbackMs) && fallbackMs > 0) {
            durationMs = fallbackMs;
          }
        }

        // Last-resort safe fallback so track can still play if metadata completely lacked duration
        if (durationMs <= 0) {
          durationMs = 180000;
        }

        const mimeType =
          EXT_MIME_MAP[ext] ||
          (file.mimetype && file.mimetype !== 'application/octet-stream'
            ? file.mimetype
            : 'audio/mpeg');

        const info = insertStmt.run(
          file.filename,
          file.originalname,
          title,
          artist,
          album,
          durationMs,
          mimeType,
          file.size,
          Date.now()
        );

        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(info.lastInsertRowid);
        created.push(row);
      }

      return res.status(201).json({ tracks: created });
    });
  });

  router.patch('/tracks/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Track not found' });

    const title = req.body?.title !== undefined ? String(req.body.title).trim() : existing.title;
    const artist = req.body?.artist !== undefined ? String(req.body.artist).trim() : existing.artist;
    const album = req.body?.album !== undefined ? String(req.body.album).trim() : existing.album;
    const durationMs =
      req.body?.duration_ms !== undefined && Number(req.body.duration_ms) > 0
        ? Math.round(Number(req.body.duration_ms))
        : existing.duration_ms;

    db.prepare(
      'UPDATE tracks SET title = ?, artist = ?, album = ?, duration_ms = ? WHERE id = ?'
    ).run(title || existing.title, artist || 'Unknown Artist', album, durationMs, id);

    const updated = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    broadcaster.notifyAdminChange();
    res.json({ track: updated });
  });

  router.delete('/tracks/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Track not found' });

    db.prepare('DELETE FROM tracks WHERE id = ?').run(id);
    const filePath = path.join(uploadsDir, path.basename(existing.filename));
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore disk cleanup error
      }
    }

    broadcaster.notifyAdminChange();
    res.json({ ok: true });
  });

  // --- Playlist & Schedule Routes ---
  router.get('/playlists', requireAdmin, (_req, res) => {
    const playlists = loadPlaylistsWithDetails(db);
    const conflicts = detectScheduleConflicts(db, 14);
    res.json({ playlists, conflicts });
  });

  function savePlaylistTracksAndSchedules(playlistId, trackIds, schedules) {
    db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlistId);
    const insertTrack = db.prepare(
      'INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
    );
    const validTracks = Array.isArray(trackIds) ? trackIds : [];
    validTracks.forEach((tid, index) => {
      const exists = db.prepare('SELECT id FROM tracks WHERE id = ?').get(Number(tid));
      if (exists) {
        insertTrack.run(playlistId, Number(tid), index);
      }
    });

    db.prepare('DELETE FROM schedules WHERE playlist_id = ?').run(playlistId);
    const insertSchedule = db.prepare(`
      INSERT INTO schedules (playlist_id, schedule_type, specific_date, days_of_week, start_time, end_time, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    for (const s of schedules) {
      insertSchedule.run(
        playlistId,
        s.schedule_type,
        s.specific_date,
        s.days_of_week,
        s.start_time,
        s.end_time,
        s.enabled,
        now
      );
    }
  }

  router.post('/playlists', requireAdmin, (req, res) => {
    const {
      name,
      description = '',
      playMode = 'loop',
      isFallback = false,
      isActive = true,
      trackIds = [],
      schedules = [],
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Playlist name is required' });
    }
    if (!['once', 'loop'].includes(playMode)) {
      return res.status(400).json({ error: 'playMode must be "once" or "loop"' });
    }

    let normalizedSchedules;
    try {
      normalizedSchedules = validateAndNormalizeSchedules(schedules);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const now = Date.now();
    if (isFallback) {
      db.prepare('UPDATE playlists SET is_fallback = 0').run();
    }

    const info = db
      .prepare(`
        INSERT INTO playlists (name, description, play_mode, is_fallback, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        String(name).trim(),
        String(description || '').trim(),
        playMode,
        isFallback ? 1 : 0,
        isActive ? 1 : 0,
        now,
        now
      );

    const playlistId = Number(info.lastInsertRowid);
    savePlaylistTracksAndSchedules(playlistId, trackIds, normalizedSchedules);

    const playlists = loadPlaylistsWithDetails(db);
    const created = playlists.find((p) => p.id === playlistId);
    broadcaster.notifyAdminChange();
    res.status(201).json({ playlist: created });
  });

  router.put('/playlists/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM playlists WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    const {
      name,
      description,
      playMode,
      isFallback,
      isActive,
      trackIds,
      schedules,
    } = req.body || {};

    const nextPlayMode = playMode ?? existing.play_mode;
    if (!['once', 'loop'].includes(nextPlayMode)) {
      return res.status(400).json({ error: 'playMode must be "once" or "loop"' });
    }

    let normalizedSchedules = null;
    if (schedules !== undefined) {
      try {
        normalizedSchedules = validateAndNormalizeSchedules(schedules);
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }

    const nextFallback =
      isFallback !== undefined ? (isFallback ? 1 : 0) : existing.is_fallback;
    if (nextFallback === 1) {
      db.prepare('UPDATE playlists SET is_fallback = 0 WHERE id != ?').run(id);
    }

    db.prepare(`
      UPDATE playlists
      SET name = ?, description = ?, play_mode = ?, is_fallback = ?, is_active = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name !== undefined && String(name).trim() ? String(name).trim() : existing.name,
      description !== undefined ? String(description).trim() : existing.description,
      nextPlayMode,
      nextFallback,
      isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active,
      Date.now(),
      id
    );

    if (trackIds !== undefined || normalizedSchedules !== null) {
      const currentTracks =
        trackIds !== undefined
          ? trackIds
          : db
              .prepare(
                'SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC'
              )
              .all(id)
              .map((r) => r.track_id);

      const currentSchedules =
        normalizedSchedules !== null
          ? normalizedSchedules
          : db.prepare('SELECT * FROM schedules WHERE playlist_id = ?').all(id);

      savePlaylistTracksAndSchedules(id, currentTracks, currentSchedules);
    }

    const playlists = loadPlaylistsWithDetails(db);
    const updated = playlists.find((p) => p.id === id);
    broadcaster.notifyAdminChange();
    res.json({ playlist: updated });
  });

  router.delete('/playlists/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM playlists WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Playlist not found' });

    db.prepare('DELETE FROM playlists WHERE id = ?').run(id);
    broadcaster.notifyAdminChange();
    res.json({ ok: true });
  });

  // --- Schedule Simulator & Station Settings ---
  router.get('/schedule/simulate', requireAdmin, (req, res) => {
    const { date, time } = req.query;
    let targetMs = Date.now();
    if (isValidDateYYYYMMDD(date) && isValidTimeHHMM(time)) {
      const [y, m, d] = date.split('-').map(Number);
      const [hh, mm] = time.split(':').map(Number);
      targetMs = new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
    } else if (req.query.at) {
      const parsed = Number(req.query.at);
      if (Number.isFinite(parsed)) targetMs = parsed;
    }

    const simulatedState = resolveBroadcastState(db, targetMs);
    res.json({ simulatedAtMs: targetMs, state: simulatedState });
  });

  router.get('/station', requireAdmin, (_req, res) => {
    res.json({ station: broadcaster.getStationSettings() });
  });

  router.put('/station', requireAdmin, (req, res) => {
    const { station_name, station_tagline, station_genre } = req.body || {};
    const upsert = db.prepare(
      'INSERT INTO station_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    if (station_name !== undefined && String(station_name).trim()) {
      upsert.run('station_name', String(station_name).trim());
    }
    if (station_tagline !== undefined) {
      upsert.run('station_tagline', String(station_tagline).trim());
    }
    if (station_genre !== undefined) {
      upsert.run('station_genre', String(station_genre).trim());
    }
    broadcaster.notifyAdminChange();
    res.json({ station: broadcaster.getStationSettings() });
  });

  return router;
}
