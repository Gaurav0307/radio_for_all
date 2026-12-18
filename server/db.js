import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function initDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      must_change_password INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT 'Unknown Artist',
      album TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT 'audio/mpeg',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      file_hash TEXT,
      is_jingle INTEGER NOT NULL DEFAULT 0,
      loudness_gain REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      play_mode TEXT NOT NULL DEFAULT 'loop' CHECK (play_mode IN ('once', 'loop')),
      is_fallback INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      intro_jingle_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
      jingle_every_n INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS playlist_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
      position INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pid ON playlist_tracks(playlist_id, position);

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      schedule_type TEXT NOT NULL CHECK (schedule_type IN ('date', 'weekly', 'daily')),
      specific_date TEXT,
      days_of_week TEXT,
      start_time TEXT NOT NULL,
      end_time TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_schedules_pid ON schedules(playlist_id);

    CREATE TABLE IF NOT EXISTS song_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      listener_name TEXT NOT NULL DEFAULT 'Anonymous Listener',
      track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
      requested_title TEXT NOT NULL,
      requested_artist TEXT NOT NULL DEFAULT '',
      dedication_note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'played', 'declined')),
      play_at_ms INTEGER,
      ends_at_ms INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_song_requests_status ON song_requests(status, play_at_ms);

    CREATE TABLE IF NOT EXISTS station_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS duplicate_upload_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name TEXT NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      existing_track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
      existing_title TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS play_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
      playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT '',
      playlist_name TEXT NOT NULL DEFAULT '',
      started_at_ms INTEGER NOT NULL,
      is_request INTEGER NOT NULL DEFAULT 0,
      listener_name TEXT NOT NULL DEFAULT '',
      is_jingle INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_play_history_started ON play_history(started_at_ms DESC, id DESC);
  `);

  // Safe migrations for existing databases
  ensureColumn(db, 'admins', 'token_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'tracks', 'is_jingle', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'tracks', 'file_hash', 'TEXT');
  ensureColumn(db, 'tracks', 'likes_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'tracks', 'play_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'tracks', 'loudness_gain', 'REAL NOT NULL DEFAULT 1.0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tracks_file_hash ON tracks(file_hash);');
  ensureColumn(
    db,
    'playlists',
    'intro_jingle_id',
    'INTEGER REFERENCES tracks(id) ON DELETE SET NULL'
  );
  ensureColumn(db, 'playlists', 'jingle_every_n', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'playlists', 'shuffle', 'INTEGER NOT NULL DEFAULT 0');

  // Seed default station settings
  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO station_settings (key, value) VALUES (?, ?)'
  );
  insertSetting.run('station_name', 'Radio For All');
  insertSetting.run('station_tagline', '24/7 Curated Live Broadcast');
  insertSetting.run('station_genre', 'Eclectic / Community Radio');
  insertSetting.run('station_accent', 'amber');
  insertSetting.run('station_artwork', '');
  insertSetting.run('station_announcement', '');
  insertSetting.run('default_jingle_id', '');
  insertSetting.run('jingle_interval_tracks', '0');
  insertSetting.run('requests_enabled', '1');
  insertSetting.run('donation_enabled', '0');
  insertSetting.run('donation_title', 'Support Our Station');
  insertSetting.run(
    'donation_description',
    'Help keep our radio station commercial-free and broadcasting 24/7.'
  );
  insertSetting.run('donation_link', '');
  insertSetting.run('donation_qr_image', '');
  insertSetting.run('crossfade_seconds', '2');
  insertSetting.run('audio_limiter_enabled', '1');
  insertSetting.run('broadcast_mode', 'direct');
  insertSetting.run('icecast_stream_url', '');

  // Seed initial admin if none exist
  const adminCount = db.prepare('SELECT COUNT(*) AS cnt FROM admins').get().cnt;
  if (adminCount === 0) {
    const defaultUser = process.env.ADMIN_USER || 'admin';
    const defaultPass = process.env.ADMIN_PASS || 'admin123';
    const isDefault = !process.env.ADMIN_PASS;
    db.prepare(
      'INSERT INTO admins (username, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?)'
    ).run(defaultUser, hashPassword(defaultPass), isDefault ? 1 : 0, Date.now());
  }

  return db;
}
