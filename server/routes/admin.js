import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';
import { buildZipBuffer } from '../zip.js';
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

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VALID_ACCENTS = new Set(['amber', 'emerald', 'sky', 'rose', 'violet']);

export function createAdminRouter({ db, secret, broadcaster, uploadsDir, brandingDir }) {
  const router = express.Router();
  const requireAdmin = makeRequireAdmin(secret, db);

  fs.mkdirSync(uploadsDir, { recursive: true });
  if (brandingDir) fs.mkdirSync(brandingDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.mp3';
      const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
      cb(null, unique);
    },
  });

  const MAX_AUDIO_FILE_BYTES = 500 * 1024 * 1024; // 500 MB per music file

  const upload = multer({
    storage,
    limits: { fileSize: MAX_AUDIO_FILE_BYTES, files: 50 },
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

  function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  function safeUnlink(filePath) {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }

  function findDuplicateTrack({ fileHash, originalName, sizeBytes, title, artist, durationMs }) {
    const byHash = db
      .prepare('SELECT id, title, artist, original_name FROM tracks WHERE file_hash = ? LIMIT 1')
      .get(fileHash);
    if (byHash) return { track: byHash, reason: 'Identical audio file already exists in library' };

    const byNameSize = db
      .prepare(
        'SELECT id, title, artist, original_name FROM tracks WHERE LOWER(original_name) = LOWER(?) AND size_bytes = ? LIMIT 1'
      )
      .get(originalName, sizeBytes);
    if (byNameSize) return { track: byNameSize, reason: 'File with same name and size already exists' };

    const byMeta = db
      .prepare(
        'SELECT id, title, artist, original_name FROM tracks WHERE LOWER(TRIM(title)) = LOWER(?) AND LOWER(TRIM(artist)) = LOWER(?) AND ABS(duration_ms - ?) <= 2000 LIMIT 1'
      )
      .get(title.trim(), artist.trim(), durationMs);
    if (byMeta) return { track: byMeta, reason: 'Song with matching title, artist, and duration already exists' };

    return null;
  }

  const artworkStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, brandingDir || uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.png';
      cb(null, `station-artwork-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  });

  const uploadArtwork = multer({
    storage: artworkStorage,
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (ALLOWED_IMAGE_EXTS.has(ext)) {
        cb(null, true);
      } else {
        cb(new Error('Supported artwork formats: PNG, JPG, WEBP, GIF'));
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

  function findLibraryDuplicateGroups(tracks) {
    const groups = [];
    const seenPair = new Set();

    const addCluster = (items, reason) => {
      if (items.length < 2) return;
      const ids = items.map((t) => t.id).sort((a, b) => a - b);
      const sig = ids.join(',');
      if (seenPair.has(sig)) return;
      seenPair.add(sig);
      groups.push({
        key: `${reason}:${sig}`,
        reason,
        tracks: items,
      });
    };

    const byHash = new Map();
    const byNameSize = new Map();
    const byMeta = new Map();

    for (const t of tracks) {
      if (t.file_hash) {
        const list = byHash.get(t.file_hash) || [];
        list.push(t);
        byHash.set(t.file_hash, list);
      }
      if (t.original_name && t.size_bytes > 0) {
        const key = `${t.original_name.toLowerCase()}::${t.size_bytes}`;
        const list = byNameSize.get(key) || [];
        list.push(t);
        byNameSize.set(key, list);
      }
      const metaKey = `${String(t.title || '').trim().toLowerCase()}::${String(t.artist || '').trim().toLowerCase()}::${Math.round((Number(t.duration_ms) || 0) / 2000)}`;
      const mList = byMeta.get(metaKey) || [];
      mList.push(t);
      byMeta.set(metaKey, mList);
    }

    for (const items of byHash.values()) addCluster(items, 'Identical audio file hash');
    for (const items of byNameSize.values()) addCluster(items, 'Same filename and file size');
    for (const items of byMeta.values()) addCluster(items, 'Same title, artist, and duration');

    return groups;
  }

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

    const duplicateGroups = findLibraryDuplicateGroups(tracks);
    const dupTrackIds = new Set();
    for (const g of duplicateGroups) {
      for (const t of g.tracks) dupTrackIds.add(t.id);
    }

    const duplicateLogs = db
      .prepare(`
        SELECT dl.*, t.title AS current_existing_title, t.artist AS current_existing_artist
        FROM duplicate_upload_logs dl
        LEFT JOIN tracks t ON t.id = dl.existing_track_id
        ORDER BY dl.created_at DESC, dl.id DESC
        LIMIT 50
      `)
      .all();

    res.json({
      tracks: tracks.map((t) => ({ ...t, is_duplicate: dupTrackIds.has(t.id) })),
      duplicateGroups,
      duplicateLogs,
    });
  });

  router.delete('/tracks/duplicates/logs', requireAdmin, (_req, res) => {
    db.prepare('DELETE FROM duplicate_upload_logs').run();
    res.json({ ok: true });
  });

  router.delete('/tracks/duplicates/logs/:logId', requireAdmin, (req, res) => {
    db.prepare('DELETE FROM duplicate_upload_logs WHERE id = ?').run(Number(req.params.logId));
    res.json({ ok: true });
  });

  router.post('/tracks/upload', requireAdmin, (req, res) => {
    upload.array('files', 50)(req, res, async (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res
            .status(413)
            .json({ error: 'File exceeds the 500 MB per-file upload limit.' });
        }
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

      let clientLoudnessGains = {};
      if (req.body?.loudnessGains) {
        try {
          clientLoudnessGains = JSON.parse(req.body.loudnessGains);
        } catch {
          clientLoudnessGains = {};
        }
      }

      const isJingleFlag =
        req.body?.isJingle === '1' || req.body?.isJingle === 'true' ? 1 : 0;

      const insertStmt = db.prepare(`
        INSERT INTO tracks (filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, file_hash, is_jingle, loudness_gain, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const created = [];
      const duplicates = [];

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

        const fileHash = await computeFileSha256(file.path);
        const dup = findDuplicateTrack({
          fileHash,
          originalName: file.originalname,
          sizeBytes: file.size,
          title,
          artist,
          durationMs,
        });

        if (dup) {
          safeUnlink(file.path);
          db.prepare(`
            INSERT INTO duplicate_upload_logs (
              file_name, title, artist, size_bytes, existing_track_id, existing_title, reason, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            file.originalname,
            title,
            artist,
            file.size,
            dup.track.id,
            dup.track.title,
            dup.reason,
            Date.now()
          );
          duplicates.push({
            fileName: file.originalname,
            title,
            artist,
            existingTrackId: dup.track.id,
            existingTitle: dup.track.title,
            reason: dup.reason,
          });
          continue;
        }

        const mimeType =
          EXT_MIME_MAP[ext] ||
          (file.mimetype && file.mimetype !== 'application/octet-stream'
            ? file.mimetype
            : 'audio/mpeg');

        const rawLoudness = Number(clientLoudnessGains[file.originalname]);
        const loudnessGain =
          Number.isFinite(rawLoudness) && rawLoudness > 0
            ? Math.max(0.25, Math.min(2.5, rawLoudness))
            : 1.0;

        const info = insertStmt.run(
          file.filename,
          file.originalname,
          title,
          artist,
          album,
          durationMs,
          mimeType,
          file.size,
          fileHash,
          isJingleFlag,
          loudnessGain,
          Date.now()
        );

        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(info.lastInsertRowid);
        created.push(row);
      }

      if (created.length === 0 && duplicates.length > 0) {
        const names = duplicates.map((d) => `"${d.fileName}"`).join(', ');
        return res.status(409).json({
          error: `Duplicate song upload blocked: ${names} already exists in the library.`,
          tracks: [],
          duplicates,
        });
      }

      return res.status(201).json({ tracks: created, duplicates });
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
    const isJingle =
      req.body?.is_jingle !== undefined
        ? req.body.is_jingle
          ? 1
          : 0
        : existing.is_jingle;

    db.prepare(
      'UPDATE tracks SET title = ?, artist = ?, album = ?, duration_ms = ?, is_jingle = ? WHERE id = ?'
    ).run(title || existing.title, artist || 'Unknown Artist', album, durationMs, isJingle, id);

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

  router.post('/tracks/:id/announce', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!track || Number(track.duration_ms) <= 0) {
      return res.status(404).json({ error: 'Track not found' });
    }
    const now = Date.now();
    const mode = req.body?.mode === 'immediate' ? 'immediate' : 'next';
    let playAtMs = now;
    if (mode === 'next') {
      const curState = broadcaster.buildFullState(now);
      let nextAvail = curState.onAir && curState.playback ? curState.playback.trackEndsAtMs : now;
      const lastQueued = db
        .prepare("SELECT MAX(ends_at_ms) AS max_end FROM song_requests WHERE status = 'queued' AND ends_at_ms > ?")
        .get(now);
      if (lastQueued?.max_end && Number(lastQueued.max_end) > nextAvail) {
        nextAvail = Number(lastQueued.max_end);
      }
      playAtMs = nextAvail;
    }
    const endsAtMs = playAtMs + Number(track.duration_ms);
    const info = db
      .prepare(`
        INSERT INTO song_requests (
          listener_name, track_id, requested_title, requested_artist,
          dedication_note, status, play_at_ms, ends_at_ms, created_at, updated_at
        ) VALUES ('Studio DJ', ?, ?, ?, 'Live Studio Announcement', 'queued', ?, ?, ?, ?)
      `)
      .run(track.id, track.title, track.artist, playAtMs, endsAtMs, now, now);

    broadcaster.notifyAdminChange();
    res.status(201).json({ id: Number(info.lastInsertRowid), playAtMs, endsAtMs });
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
      shuffle = false,
      introJingleId = null,
      jingleEveryN = 0,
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

    const validIntroJingle =
      introJingleId && db.prepare('SELECT id FROM tracks WHERE id = ?').get(Number(introJingleId))
        ? Number(introJingleId)
        : null;
    const safeJingleEveryN = Math.max(0, Math.floor(Number(jingleEveryN) || 0));

    const info = db
      .prepare(`
        INSERT INTO playlists (name, description, play_mode, is_fallback, is_active, intro_jingle_id, jingle_every_n, shuffle, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        String(name).trim(),
        String(description || '').trim(),
        playMode,
        isFallback ? 1 : 0,
        isActive ? 1 : 0,
        validIntroJingle,
        safeJingleEveryN,
        shuffle ? 1 : 0,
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
      shuffle,
      introJingleId,
      jingleEveryN,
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

    let nextIntroJingle = existing.intro_jingle_id;
    if (introJingleId !== undefined) {
      nextIntroJingle =
        introJingleId && db.prepare('SELECT id FROM tracks WHERE id = ?').get(Number(introJingleId))
          ? Number(introJingleId)
          : null;
    }
    const nextJingleEveryN =
      jingleEveryN !== undefined
        ? Math.max(0, Math.floor(Number(jingleEveryN) || 0))
        : existing.jingle_every_n;

    const nextShuffle = shuffle !== undefined ? (shuffle ? 1 : 0) : existing.shuffle;

    db.prepare(`
      UPDATE playlists
      SET name = ?, description = ?, play_mode = ?, is_fallback = ?, is_active = ?, intro_jingle_id = ?, jingle_every_n = ?, shuffle = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name !== undefined && String(name).trim() ? String(name).trim() : existing.name,
      description !== undefined ? String(description).trim() : existing.description,
      nextPlayMode,
      nextFallback,
      isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active,
      nextIntroJingle,
      nextJingleEveryN,
      nextShuffle,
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

  router.post('/tracks/:id/announce', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!track || Number(track.duration_ms) <= 0) {
      return res.status(404).json({ error: 'Track not found' });
    }
    const now = Date.now();
    const mode = req.body?.mode === 'immediate' ? 'immediate' : 'next';
    let playAtMs = now;
    if (mode === 'next') {
      const curState = broadcaster.buildFullState(now);
      let nextAvail = curState.onAir && curState.playback ? curState.playback.trackEndsAtMs : now;
      const lastQueued = db
        .prepare("SELECT MAX(ends_at_ms) AS max_end FROM song_requests WHERE status = 'queued' AND ends_at_ms > ?")
        .get(now);
      if (lastQueued?.max_end && Number(lastQueued.max_end) > nextAvail) {
        nextAvail = Number(lastQueued.max_end);
      }
      playAtMs = nextAvail;
    }
    const endsAtMs = playAtMs + Number(track.duration_ms);
    const info = db
      .prepare(`
        INSERT INTO song_requests (
          listener_name, track_id, requested_title, requested_artist,
          dedication_note, status, play_at_ms, ends_at_ms, created_at, updated_at
        ) VALUES ('Studio DJ', ?, ?, ?, 'Live Studio Announcement', 'queued', ?, ?, ?, ?)
      `)
      .run(track.id, track.title, track.artist, playAtMs, endsAtMs, now, now);

    broadcaster.notifyAdminChange();
    res.status(201).json({ id: Number(info.lastInsertRowid), playAtMs, endsAtMs });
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
    const {
      station_name,
      station_tagline,
      station_genre,
      station_accent,
      station_announcement,
      default_jingle_id,
      jingle_interval_tracks,
      requests_enabled,
      donation_enabled,
      donation_title,
      donation_description,
      donation_link,
      crossfade_seconds,
      audio_limiter_enabled,
    } = req.body || {};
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
    if (station_accent !== undefined && VALID_ACCENTS.has(String(station_accent))) {
      upsert.run('station_accent', String(station_accent));
    }
    if (station_announcement !== undefined) {
      upsert.run('station_announcement', String(station_announcement).trim().slice(0, 240));
    }
    if (default_jingle_id !== undefined) {
      const jid = Number(default_jingle_id);
      const valid = jid && db.prepare('SELECT id FROM tracks WHERE id = ?').get(jid) ? String(jid) : '';
      upsert.run('default_jingle_id', valid);
    }
    if (jingle_interval_tracks !== undefined) {
      const val = Math.max(0, Math.floor(Number(jingle_interval_tracks) || 0));
      upsert.run('jingle_interval_tracks', String(val));
    }
    if (requests_enabled !== undefined) {
      upsert.run('requests_enabled', requests_enabled === true || requests_enabled === '1' ? '1' : '0');
    }
    if (donation_enabled !== undefined) {
      upsert.run('donation_enabled', donation_enabled === true || donation_enabled === '1' ? '1' : '0');
    }
    if (donation_title !== undefined) {
      upsert.run('donation_title', String(donation_title).trim().slice(0, 120));
    }
    if (donation_description !== undefined) {
      upsert.run('donation_description', String(donation_description).trim().slice(0, 280));
    }
    if (donation_link !== undefined) {
      upsert.run('donation_link', String(donation_link).trim().slice(0, 500));
    }
    if (crossfade_seconds !== undefined) {
      const cf = Math.min(10, Math.max(0, Math.floor(Number(crossfade_seconds) || 0)));
      upsert.run('crossfade_seconds', String(cf));
    }
    if (audio_limiter_enabled !== undefined) {
      upsert.run(
        'audio_limiter_enabled',
        audio_limiter_enabled === true || audio_limiter_enabled === '1' ? '1' : '0'
      );
    }
    broadcaster.notifyAdminChange();
    res.json({ station: broadcaster.getStationSettings() });
  });

  router.get('/backup', requireAdmin, (_req, res) => {
    const tmpFile = path.join(
      os.tmpdir(),
      `rfa-backup-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`
    );
    try {
      const escaped = tmpFile.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      const dbBytes = fs.readFileSync(tmpFile);
      const exportPayload = {
        exportedAt: new Date().toISOString(),
        station: broadcaster.getStationSettings(),
        playlists: loadPlaylistsWithDetails(db),
        tracks: db.prepare('SELECT * FROM tracks ORDER BY id ASC').all(),
      };
      const entries = [
        { name: 'radio.db', data: dbBytes },
        { name: 'station_export.json', data: JSON.stringify(exportPayload, null, 2) },
      ];
      if (brandingDir && fs.existsSync(brandingDir)) {
        for (const fname of fs.readdirSync(brandingDir)) {
          const full = path.join(brandingDir, fname);
          if (fs.statSync(full).isFile()) {
            entries.push({ name: `branding/${fname}`, data: fs.readFileSync(full) });
          }
        }
      }
      const zipBuf = buildZipBuffer(entries);
      const dateStamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="radio-for-all-backup-${dateStamp}.zip"`
      );
      res.send(zipBuf);
    } catch (err) {
      res.status(500).json({ error: err.message || 'Backup failed' });
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  });

  function deleteBrandingFileForKey(settingKey) {
    const prevRow = db
      .prepare('SELECT value FROM station_settings WHERE key = ?')
      .get(settingKey);
    if (prevRow?.value && brandingDir) {
      const oldPath = path.join(brandingDir, path.basename(prevRow.value));
      if (fs.existsSync(oldPath)) {
        try {
          fs.unlinkSync(oldPath);
        } catch {
          // ignore
        }
      }
    }
  }

  function makeBrandingUploadHandler(fieldName, settingKey) {
    return (req, res) => {
      uploadArtwork.single(fieldName)(req, res, (err) => {
        if (err) {
          return res.status(400).json({ error: err.message || 'Image upload failed' });
        }
        if (!req.file) {
          return res.status(400).json({ error: 'No image file provided' });
        }
        deleteBrandingFileForKey(settingKey);
        db.prepare(
          'INSERT INTO station_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run(settingKey, req.file.filename);
        broadcaster.notifyAdminChange();
        res.json({ station: broadcaster.getStationSettings() });
      });
    };
  }

  function makeBrandingDeleteHandler(settingKey) {
    return (_req, res) => {
      deleteBrandingFileForKey(settingKey);
      db.prepare(
        'INSERT INTO station_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).run(settingKey, '');
      broadcaster.notifyAdminChange();
      res.json({ station: broadcaster.getStationSettings() });
    };
  }

  router.post('/station/artwork', requireAdmin, makeBrandingUploadHandler('artwork', 'station_artwork'));
  router.delete('/station/artwork', requireAdmin, makeBrandingDeleteHandler('station_artwork'));

  router.post(
    '/station/donation-qr',
    requireAdmin,
    makeBrandingUploadHandler('qr', 'donation_qr_image')
  );
  router.delete(
    '/station/donation-qr',
    requireAdmin,
    makeBrandingDeleteHandler('donation_qr_image')
  );

  // --- Listener Song Requests Management ---
  router.get('/requests', requireAdmin, (_req, res) => {
    const requests = db
      .prepare(`
        SELECT sr.*, t.title AS library_title, t.artist AS library_artist, t.duration_ms AS library_duration_ms
        FROM song_requests sr
        LEFT JOIN tracks t ON t.id = sr.track_id
        ORDER BY CASE sr.status WHEN 'pending' THEN 0 WHEN 'queued' THEN 1 WHEN 'played' THEN 2 ELSE 3 END,
                 sr.created_at DESC
        LIMIT 100
      `)
      .all();
    res.json({ requests });
  });

  router.post('/requests/:id/approve', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM song_requests WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Song request not found' });

    const targetTrackId = req.body?.trackId ? Number(req.body.trackId) : existing.track_id;
    if (!targetTrackId) {
      return res.status(400).json({
        error: 'Select a matching track from your Music Library to broadcast this request.',
      });
    }

    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(targetTrackId);
    if (!track || Number(track.duration_ms) <= 0) {
      return res.status(404).json({ error: 'Selected library track not found' });
    }

    const now = Date.now();
    const mode = req.body?.mode === 'immediate' ? 'immediate' : 'next';
    let playAtMs = now;

    if (mode === 'next') {
      const currentState = broadcaster.buildFullState(now);
      let nextAvailableMs = currentState.onAir && currentState.playback
        ? currentState.playback.trackEndsAtMs
        : now;

      const lastQueued = db
        .prepare("SELECT MAX(ends_at_ms) AS max_end FROM song_requests WHERE status = 'queued' AND ends_at_ms > ?")
        .get(now);
      if (lastQueued?.max_end && Number(lastQueued.max_end) > nextAvailableMs) {
        nextAvailableMs = Number(lastQueued.max_end);
      }
      playAtMs = nextAvailableMs;
    }

    const endsAtMs = playAtMs + Number(track.duration_ms);
    db.prepare(`
      UPDATE song_requests
      SET track_id = ?, requested_title = ?, requested_artist = ?, status = 'queued',
          play_at_ms = ?, ends_at_ms = ?, updated_at = ?
      WHERE id = ?
    `).run(track.id, track.title, track.artist, playAtMs, endsAtMs, now, id);

    const updated = db.prepare('SELECT * FROM song_requests WHERE id = ?').get(id);
    broadcaster.notifyAdminChange();
    res.json({ request: updated });
  });

  router.post('/requests/:id/decline', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM song_requests WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Song request not found' });

    db.prepare(
      "UPDATE song_requests SET status = 'declined', play_at_ms = NULL, ends_at_ms = NULL, updated_at = ? WHERE id = ?"
    ).run(Date.now(), id);

    broadcaster.notifyAdminChange();
    res.json({ ok: true });
  });

  router.post('/tracks/:id/announce', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!track || Number(track.duration_ms) <= 0) {
      return res.status(404).json({ error: 'Track not found' });
    }
    const now = Date.now();
    const mode = req.body?.mode === 'immediate' ? 'immediate' : 'next';
    let playAtMs = now;
    if (mode === 'next') {
      const curState = broadcaster.buildFullState(now);
      let nextAvail = curState.onAir && curState.playback ? curState.playback.trackEndsAtMs : now;
      const lastQueued = db
        .prepare("SELECT MAX(ends_at_ms) AS max_end FROM song_requests WHERE status = 'queued' AND ends_at_ms > ?")
        .get(now);
      if (lastQueued?.max_end && Number(lastQueued.max_end) > nextAvail) {
        nextAvail = Number(lastQueued.max_end);
      }
      playAtMs = nextAvail;
    }
    const endsAtMs = playAtMs + Number(track.duration_ms);
    const info = db
      .prepare(`
        INSERT INTO song_requests (
          listener_name, track_id, requested_title, requested_artist,
          dedication_note, status, play_at_ms, ends_at_ms, created_at, updated_at
        ) VALUES ('Studio DJ', ?, ?, ?, 'Live Studio Announcement', 'queued', ?, ?, ?, ?)
      `)
      .run(track.id, track.title, track.artist, playAtMs, endsAtMs, now, now);

    broadcaster.notifyAdminChange();
    res.status(201).json({ id: Number(info.lastInsertRowid), playAtMs, endsAtMs });
  });

  router.delete('/requests/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM song_requests WHERE id = ?').run(id);
    broadcaster.notifyAdminChange();
    res.json({ ok: true });
  });

  router.post('/tracks/:id/announce', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    if (!track || Number(track.duration_ms) <= 0) {
      return res.status(404).json({ error: 'Track not found' });
    }
    const now = Date.now();
    const mode = req.body?.mode === 'immediate' ? 'immediate' : 'next';
    let playAtMs = now;
    if (mode === 'next') {
      const curState = broadcaster.buildFullState(now);
      let nextAvail = curState.onAir && curState.playback ? curState.playback.trackEndsAtMs : now;
      const lastQueued = db
        .prepare("SELECT MAX(ends_at_ms) AS max_end FROM song_requests WHERE status = 'queued' AND ends_at_ms > ?")
        .get(now);
      if (lastQueued?.max_end && Number(lastQueued.max_end) > nextAvail) {
        nextAvail = Number(lastQueued.max_end);
      }
      playAtMs = nextAvail;
    }
    const endsAtMs = playAtMs + Number(track.duration_ms);
    const info = db
      .prepare(`
        INSERT INTO song_requests (
          listener_name, track_id, requested_title, requested_artist,
          dedication_note, status, play_at_ms, ends_at_ms, created_at, updated_at
        ) VALUES ('Studio DJ', ?, ?, ?, 'Live Studio Announcement', 'queued', ?, ?, ?, ?)
      `)
      .run(track.id, track.title, track.artist, playAtMs, endsAtMs, now, now);

    broadcaster.notifyAdminChange();
    res.status(201).json({ id: Number(info.lastInsertRowid), playAtMs, endsAtMs });
  });

  return router;
}
