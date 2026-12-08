package server

import (
	"database/sql"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	qrcode "github.com/skip2/go-qrcode"

	"radio_for_all/internal/scheduler"
)

func (s *Server) handleRadioState(w http.ResponseWriter, _ *http.Request) {
	state := s.Broadcaster.BuildFullState(time.Now().UnixMilli())
	writeJSON(w, http.StatusOK, state)
}

func (s *Server) handleRadioEvents(w http.ResponseWriter, r *http.Request) {
	s.Broadcaster.AddClient(w, r)
}

func (s *Server) handleRadioSchedule(w http.ResponseWriter, r *http.Request) {
	days := 7
	if raw := r.URL.Query().Get("days"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			if n < 1 {
				n = 1
			} else if n > 30 {
				n = 30
			}
			days = n
		}
	}
	occurrences, err := scheduler.GetUpcomingScheduleOccurrences(s.DB, time.Now().UnixMilli(), days)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"serverTimeMs": time.Now().UnixMilli(),
		"occurrences":  occurrences,
	})
}

func (s *Server) handleTrackStream(w http.ResponseWriter, r *http.Request) {
	idStr := r.PathValue("id")
	trackID, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil || trackID <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid track id")
		return
	}

	var filename, mimeType string
	err = s.DB.QueryRow("SELECT filename, mime_type FROM tracks WHERE id = ?", trackID).Scan(&filename, &mimeType)
	if err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Track not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	safeName := filepath.Base(filename)
	filePath := filepath.Join(s.UploadsDir, safeName)
	f, err := os.Open(filePath)
	if err != nil {
		writeError(w, http.StatusNotFound, "Audio file missing on disk")
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		writeError(w, http.StatusNotFound, "Audio file missing on disk")
		return
	}

	if mimeType == "" {
		mimeType = "audio/mpeg"
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Cache-Control", "public, max-age=3600")
	http.ServeContent(w, r, safeName, info.ModTime(), f)
}

func (s *Server) serveBrandingFile(settingKey string, w http.ResponseWriter) bool {
	var val string
	if err := s.DB.QueryRow("SELECT value FROM station_settings WHERE key = ?", settingKey).Scan(&val); err != nil || val == "" || s.BrandingDir == "" {
		return false
	}
	safeName := filepath.Base(val)
	filePath := filepath.Join(s.BrandingDir, safeName)
	data, err := os.ReadFile(filePath)
	if err != nil {
		return false
	}
	ext := strings.ToLower(filepath.Ext(safeName))
	ct := imageMimeMap[ext]
	if ct == "" {
		ct = "image/png"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return true
}

func (s *Server) handleStationArtwork(w http.ResponseWriter, _ *http.Request) {
	if !s.serveBrandingFile("station_artwork", w) {
		writeError(w, http.StatusNotFound, "No custom station artwork")
	}
}

func (s *Server) handleDonationQR(w http.ResponseWriter, _ *http.Request) {
	if s.serveBrandingFile("donation_qr_image", w) {
		return
	}
	var link string
	if err := s.DB.QueryRow("SELECT value FROM station_settings WHERE key = 'donation_link'").Scan(&link); err != nil || link == "" {
		writeError(w, http.StatusNotFound, "No donation QR configured")
		return
	}
	pngBytes, err := qrcode.Encode(link, qrcode.Medium, 280)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to generate QR code")
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pngBytes)
}

type catalogTrack struct {
	ID         int64  `json:"id"`
	Title      string `json:"title"`
	Artist     string `json:"artist"`
	Album      string `json:"album"`
	DurationMs int64  `json:"duration_ms"`
}

func (s *Server) handleRadioCatalog(w http.ResponseWriter, _ *http.Request) {
	var enabled string
	_ = s.DB.QueryRow("SELECT value FROM station_settings WHERE key = 'requests_enabled'").Scan(&enabled)
	if enabled == "0" {
		writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "tracks": []catalogTrack{}})
		return
	}

	rows, err := s.DB.Query("SELECT id, title, artist, album, duration_ms FROM tracks WHERE is_jingle = 0 ORDER BY title ASC")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	tracks := []catalogTrack{}
	for rows.Next() {
		var t catalogTrack
		if err := rows.Scan(&t.ID, &t.Title, &t.Artist, &t.Album, &t.DurationMs); err == nil {
			tracks = append(tracks, t)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"enabled": true, "tracks": tracks})
}

type publicRequestItem struct {
	ID              int64  `json:"id"`
	ListenerName    string `json:"listener_name"`
	TrackID         *int64 `json:"track_id"`
	RequestedTitle  string `json:"requested_title"`
	RequestedArtist string `json:"requested_artist"`
	DedicationNote  string `json:"dedication_note"`
	Status          string `json:"status"`
	PlayAtMs        *int64 `json:"play_at_ms,omitempty"`
	EndsAtMs        *int64 `json:"ends_at_ms,omitempty"`
	CreatedAt       int64  `json:"created_at"`
}

func (s *Server) handleGetPublicRequests(w http.ResponseWriter, _ *http.Request) {
	rows, err := s.DB.Query(`
		SELECT id, listener_name, track_id, requested_title, requested_artist,
		       dedication_note, status, play_at_ms, ends_at_ms, created_at
		FROM song_requests
		WHERE status IN ('pending', 'queued', 'played')
		ORDER BY CASE status WHEN 'queued' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
		         COALESCE(play_at_ms, created_at) ASC,
		         id DESC
		LIMIT 25
	`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	requests := []publicRequestItem{}
	for rows.Next() {
		var item publicRequestItem
		var tid, playAt, endsAt sql.NullInt64
		if err := rows.Scan(
			&item.ID, &item.ListenerName, &tid, &item.RequestedTitle, &item.RequestedArtist,
			&item.DedicationNote, &item.Status, &playAt, &endsAt, &item.CreatedAt,
		); err == nil {
			if tid.Valid {
				v := tid.Int64
				item.TrackID = &v
			}
			if playAt.Valid {
				v := playAt.Int64
				item.PlayAtMs = &v
			}
			if endsAt.Valid {
				v := endsAt.Int64
				item.EndsAtMs = &v
			}
			requests = append(requests, item)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": requests})
}

var (
	validTimeRe = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	validDateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
)

func truncStr(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) > max {
		return string(r[:max])
	}
	return string(r)
}

func (s *Server) handleCreatePublicRequest(w http.ResponseWriter, r *http.Request) {
	var enabled string
	_ = s.DB.QueryRow("SELECT value FROM station_settings WHERE key = 'requests_enabled'").Scan(&enabled)
	if enabled == "0" {
		writeError(w, http.StatusForbidden, "Song requests are currently paused by the admin.")
		return
	}

	var body struct {
		ListenerName    string `json:"listenerName"`
		TrackID         any    `json:"trackId"`
		RequestedTitle  string `json:"requestedTitle"`
		RequestedArtist string `json:"requestedArtist"`
		DedicationNote  string `json:"dedicationNote"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid request JSON")
		return
	}

	var resolvedTrackID *int64
	var title, artist string

	if body.TrackID != nil && body.TrackID != "" {
		var parsedID int64
		switch v := body.TrackID.(type) {
		case float64:
			parsedID = int64(v)
		case string:
			parsedID, _ = strconv.ParseInt(v, 10, 64)
		}
		if parsedID > 0 {
			err := s.DB.QueryRow(
				"SELECT id, title, artist FROM tracks WHERE id = ? AND is_jingle = 0",
				parsedID,
			).Scan(&parsedID, &title, &artist)
			if err != nil {
				writeError(w, http.StatusNotFound, "Selected track not found in station library")
				return
			}
			resolvedTrackID = &parsedID
		}
	}

	if resolvedTrackID == nil {
		title = truncStr(body.RequestedTitle, 120)
		artist = truncStr(body.RequestedArtist, 100)
	}
	if title == "" {
		writeError(w, http.StatusBadRequest, "Song title or library track selection is required")
		return
	}

	cleanName := truncStr(body.ListenerName, 60)
	if cleanName == "" {
		cleanName = "Anonymous Listener"
	}
	cleanNote := truncStr(body.DedicationNote, 200)
	now := time.Now().UnixMilli()

	var tidArg any
	if resolvedTrackID != nil {
		tidArg = *resolvedTrackID
	}
	res, err := s.DB.Exec(`
		INSERT INTO song_requests (
			listener_name, track_id, requested_title, requested_artist,
			dedication_note, status, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
	`, cleanName, tidArg, title, artist, cleanNote, now, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	newID, _ := res.LastInsertId()

	writeJSON(w, http.StatusCreated, map[string]any{
		"request": publicRequestItem{
			ID:              newID,
			ListenerName:    cleanName,
			TrackID:         resolvedTrackID,
			RequestedTitle:  title,
			RequestedArtist: artist,
			DedicationNote:  cleanNote,
			Status:          "pending",
			CreatedAt:       now,
		},
	})
}

type playHistoryItem struct {
	ID           int64  `json:"id"`
	TrackID      *int64 `json:"track_id"`
	PlaylistID   *int64 `json:"playlist_id"`
	Title        string `json:"title"`
	Artist       string `json:"artist"`
	PlaylistName string `json:"playlist_name"`
	StartedAtMs  int64  `json:"started_at_ms"`
	IsRequest    int    `json:"is_request"`
	ListenerName string `json:"listener_name"`
	IsJingle     int    `json:"is_jingle"`
	LikesCount   int64  `json:"likes_count"`
}

func (s *Server) handleGetRadioHistory(w http.ResponseWriter, _ *http.Request) {
	rows, err := s.DB.Query(`
		SELECT ph.id, ph.track_id, ph.playlist_id, ph.title, ph.artist,
		       ph.playlist_name, ph.started_at_ms, ph.is_request, ph.listener_name, ph.is_jingle,
		       COALESCE(t.likes_count, 0) AS likes_count
		FROM play_history ph
		LEFT JOIN tracks t ON t.id = ph.track_id
		WHERE ph.is_jingle = 0
		ORDER BY ph.started_at_ms DESC, ph.id DESC
		LIMIT 15
	`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	history := []playHistoryItem{}
	for rows.Next() {
		var h playHistoryItem
		var tid, pid sql.NullInt64
		if err := rows.Scan(
			&h.ID, &tid, &pid, &h.Title, &h.Artist, &h.PlaylistName,
			&h.StartedAtMs, &h.IsRequest, &h.ListenerName, &h.IsJingle, &h.LikesCount,
		); err == nil {
			if tid.Valid {
				v := tid.Int64
				h.TrackID = &v
			}
			if pid.Valid {
				v := pid.Int64
				h.PlaylistID = &v
			}
			history = append(history, h)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"history": history})
}

func (s *Server) handleLikeTrack(w http.ResponseWriter, r *http.Request) {
	trackID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || trackID <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid track id")
		return
	}
	var curLikes int64
	if err := s.DB.QueryRow("SELECT likes_count FROM tracks WHERE id = ?", trackID).Scan(&curLikes); err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Track not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var body struct {
		Action string `json:"action"`
	}
	_ = decodeJSONBody(r, &body)

	nextLikes := curLikes + 1
	if body.Action == "unlike" {
		nextLikes = curLikes - 1
		if nextLikes < 0 {
			nextLikes = 0
		}
	}
	if _, err := s.DB.Exec("UPDATE tracks SET likes_count = ? WHERE id = ?", nextLikes, trackID); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.Broadcaster.NotifyTrackLiked(trackID, nextLikes)
	writeJSON(w, http.StatusOK, map[string]any{
		"trackId":    trackID,
		"likesCount": nextLikes,
	})
}
