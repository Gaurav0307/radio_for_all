package db

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"radio_for_all/internal/auth"

	_ "modernc.org/sqlite"
)

func ensureColumn(conn *sql.DB, table, column, definition string) error {
	rows, err := conn.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var cid int
		var name, colType string
		var notNull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return err
		}
		if name == column {
			return nil
		}
	}
	_, err = conn.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, column, definition))
	return err
}

func InitDatabase(dbPath string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, err
	}

	conn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	conn.SetMaxOpenConns(1)

	pragmas := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA foreign_keys = ON;",
		"PRAGMA busy_timeout = 5000;",
	}
	for _, p := range pragmas {
		if _, err := conn.Exec(p); err != nil {
			conn.Close()
			return nil, err
		}
	}

	schema := `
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
	`
	if _, err := conn.Exec(schema); err != nil {
		conn.Close()
		return nil, err
	}

	if err := ensureColumn(conn, "admins", "token_version", "INTEGER NOT NULL DEFAULT 1"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "tracks", "is_jingle", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "tracks", "file_hash", "TEXT"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "tracks", "likes_count", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "tracks", "play_count", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "tracks", "loudness_gain", "REAL NOT NULL DEFAULT 1.0"); err != nil {
		conn.Close()
		return nil, err
	}
	if _, err := conn.Exec("CREATE INDEX IF NOT EXISTS idx_tracks_file_hash ON tracks(file_hash);"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "playlists", "intro_jingle_id", "INTEGER REFERENCES tracks(id) ON DELETE SET NULL"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "playlists", "jingle_every_n", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		conn.Close()
		return nil, err
	}
	if err := ensureColumn(conn, "playlists", "shuffle", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		conn.Close()
		return nil, err
	}

	defaults := [][2]string{
		{"station_name", "Radio For All"},
		{"station_tagline", "24/7 Curated Live Broadcast"},
		{"station_genre", "Eclectic / Community Radio"},
		{"station_accent", "amber"},
		{"station_artwork", ""},
		{"station_announcement", ""},
		{"default_jingle_id", ""},
		{"jingle_interval_tracks", "0"},
		{"requests_enabled", "1"},
		{"donation_enabled", "0"},
		{"donation_title", "Support Our Station"},
		{"donation_description", "Help keep our radio station commercial-free and broadcasting 24/7."},
		{"donation_link", ""},
		{"donation_qr_image", ""},
		{"crossfade_seconds", "2"},
		{"audio_limiter_enabled", "1"},
		{"broadcast_mode", "direct"},
		{"icecast_stream_url", ""},
	}
	for _, kv := range defaults {
		if _, err := conn.Exec("INSERT OR IGNORE INTO station_settings (key, value) VALUES (?, ?)", kv[0], kv[1]); err != nil {
			conn.Close()
			return nil, err
		}
	}

	var adminCount int
	if err := conn.QueryRow("SELECT COUNT(*) FROM admins").Scan(&adminCount); err != nil {
		conn.Close()
		return nil, err
	}
	if adminCount == 0 {
		defaultUser := os.Getenv("ADMIN_USER")
		if defaultUser == "" {
			defaultUser = "admin"
		}
		defaultPass := os.Getenv("ADMIN_PASS")
		isDefault := 0
		if defaultPass == "" {
			defaultPass = "admin123"
			isDefault = 1
		}
		hash, err := auth.HashPassword(defaultPass)
		if err != nil {
			conn.Close()
			return nil, err
		}
		if _, err := conn.Exec(
			"INSERT INTO admins (username, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?)",
			defaultUser, hash, isDefault, time.Now().UnixMilli(),
		); err != nil {
			conn.Close()
			return nil, err
		}
	}

	return conn, nil
}
