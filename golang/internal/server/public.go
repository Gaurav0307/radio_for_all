package server

import (
	"database/sql"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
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
		if parsedID <= 0 {
			writeError(w, http.StatusNotFound, "Selected track not found in station library")
			return
		}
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
	var body struct {
		Action string `json:"action"`
	}
	_ = decodeJSONBody(r, &body)

	var nextLikes int64
	if body.Action == "unlike" {
		err = s.DB.QueryRow(
			"UPDATE tracks SET likes_count = MAX(0, likes_count - 1) WHERE id = ? RETURNING likes_count",
			trackID,
		).Scan(&nextLikes)
	} else {
		err = s.DB.QueryRow(
			"UPDATE tracks SET likes_count = likes_count + 1 WHERE id = ? RETURNING likes_count",
			trackID,
		).Scan(&nextLikes)
	}
	if err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Track not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.Broadcaster.NotifyTrackLiked(trackID, nextLikes)
	writeJSON(w, http.StatusOK, map[string]any{
		"trackId":    trackID,
		"likesCount": nextLikes,
	})
}

func isAuthorizedLiquidsoapBridge(r *http.Request) bool {
	expectedToken := os.Getenv("LIQUIDSOAP_TOKEN")
	if expectedToken != "" {
		provided := r.Header.Get("X-Liquidsoap-Token")
		if provided == "" {
			provided = r.URL.Query().Get("token")
		}
		return provided == expectedToken
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err != nil {
		host = strings.TrimSpace(r.RemoteAddr)
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func (s *Server) handleLiquidsoapNext(w http.ResponseWriter, r *http.Request) {
	if !isAuthorizedLiquidsoapBridge(r) {
		writeError(w, http.StatusUnauthorized, "Unauthorized Liquidsoap bridge request")
		return
	}

	state, cueID, cueInMs, err := s.Broadcaster.GetNextLiquidsoapCue(time.Now().UnixMilli())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	wantAnnotate := r.URL.Query().Get("format") == "annotate"
	if !state.OnAir || state.Track == nil {
		if wantAnnotate {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"onAir": false})
		return
	}

	var filename string
	var loudnessGain float64
	var durMs int64
	err = s.DB.QueryRow(
		"SELECT filename, COALESCE(loudness_gain, 1.0), duration_ms FROM tracks WHERE id = ?",
		state.Track.ID,
	).Scan(&filename, &loudnessGain, &durMs)
	if err != nil || filename == "" {
		if wantAnnotate {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		writeError(w, http.StatusNotFound, "Track file missing")
		return
	}

	uploadsPrefix := os.Getenv("LIQUIDSOAP_UPLOADS_DIR")
	if uploadsPrefix == "" {
		uploadsPrefix = s.UploadsDir
	}
	if absPrefix, absErr := filepath.Abs(uploadsPrefix); absErr == nil {
		uploadsPrefix = absPrefix
	}
	filePath := path.Join(filepath.ToSlash(uploadsPrefix), filepath.Base(filename))

	if loudnessGain < 0.25 {
		loudnessGain = 0.25
	} else if loudnessGain > 2.5 {
		loudnessGain = 2.5
	}
	dbGain := 20 * math.Log10(loudnessGain)
	sign := ""
	if dbGain >= 0 {
		sign = "+"
	}
	liqAmplifyDb := fmt.Sprintf("%s%.2f dB", sign, dbGain)

	esc := func(v string) string {
		v = strings.ReplaceAll(v, "\r", " ")
		v = strings.ReplaceAll(v, "\n", " ")
		v = strings.ReplaceAll(v, `\`, `\\`)
		v = strings.ReplaceAll(v, `"`, `\"`)
		return v
	}
	jingleFlag := "0"
	if state.Track.IsJingle {
		jingleFlag = "1"
	}
	cueInPart := ""
	if cueInMs > 1500 {
		cueInPart = fmt.Sprintf(`,liq_cue_in="%.2f"`, float64(cueInMs)/1000.0)
	}
	annotateUri := fmt.Sprintf(
		`annotate:title="%s",artist="%s",album="%s",liq_amplify="%s",rfa_jingle="%s",rfa_track_id="%d",rfa_cue_id="%s"%s:%s`,
		esc(state.Track.Title), esc(state.Track.Artist), esc(state.Track.Album), liqAmplifyDb, jingleFlag, state.Track.ID, esc(cueID), cueInPart, filePath,
	)

	if wantAnnotate {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte(annotateUri))
		return
	}

	st := s.Broadcaster.GetStationSettings()
	strSetting := func(key string) string {
		if v, ok := st[key].(string); ok {
			return v
		}
		return ""
	}
	cfSec, _ := strconv.Atoi(strSetting("crossfade_seconds"))
	if cfSec < 0 {
		cfSec = 0
	} else if cfSec > 10 {
		cfSec = 10
	}
	if durMs <= 0 {
		durMs = state.Track.DurationMs
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"onAir":            true,
		"cueId":            cueID,
		"cueInMs":          cueInMs,
		"trackId":          state.Track.ID,
		"title":            state.Track.Title,
		"artist":           state.Track.Artist,
		"album":            state.Track.Album,
		"filename":         filename,
		"filePath":         filePath,
		"loudnessGain":     loudnessGain,
		"liqAmplifyDb":     liqAmplifyDb,
		"isJingle":         state.Track.IsJingle,
		"durationMs":       durMs,
		"crossfadeSeconds": cfSec,
		"annotateUri":      annotateUri,
	})
}

func (s *Server) handleLiquidsoapNowPlaying(w http.ResponseWriter, r *http.Request) {
	if !isAuthorizedLiquidsoapBridge(r) {
		writeError(w, http.StatusUnauthorized, "Unauthorized Liquidsoap bridge request")
		return
	}

	var body struct {
		CueID   string `json:"cueId"`
		TrackID any    `json:"trackId"`
		DelayMs *int64 `json:"delayMs"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}

	var trackID int64
	switch v := body.TrackID.(type) {
	case float64:
		trackID = int64(v)
	case string:
		trackID, _ = strconv.ParseInt(v, 10, 64)
	}

	if !s.Broadcaster.ReportLiquidsoapTrackStarted(body.CueID, trackID, body.DelayMs) {
		writeError(w, http.StatusNotFound, "Unknown cue or track id")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleLiquidsoapPoll(w http.ResponseWriter, r *http.Request) {
	if !isAuthorizedLiquidsoapBridge(r) {
		writeError(w, http.StatusUnauthorized, "Unauthorized Liquidsoap bridge request")
		return
	}
	cueID := r.URL.Query().Get("cueId")
	action := s.Broadcaster.GetLiquidsoapPollAction(cueID, time.Now().UnixMilli())
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte(action))
}

func (s *Server) handleStreamM3U(w http.ResponseWriter, r *http.Request) {
	st := s.Broadcaster.GetStationSettings()
	proto := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")))
	if proto != "http" && proto != "https" {
		if r.TLS != nil {
			proto = "https"
		} else {
			proto = "http"
		}
	}
	host := strings.NewReplacer("\r", "", "\n", "").Replace(r.Host)
	if host == "" {
		host = "127.0.0.1:8080"
	}
	name, _ := st["station_name"].(string)
	name = strings.NewReplacer("\r", " ", "\n", " ").Replace(strings.TrimSpace(name))
	if name == "" {
		name = "Radio For All"
	}
	body := fmt.Sprintf("#EXTM3U\n#EXTINF:-1,%s\n%s://%s/stream\n", name, proto, host)
	w.Header().Set("Content-Type", "audio/x-mpegurl; charset=utf-8")
	w.Header().Set("Content-Disposition", `inline; filename="radio-for-all.m3u"`)
	_, _ = w.Write([]byte(body))
}

var icecastProxyClient = &http.Client{
	Transport: &http.Transport{
		DialContext: (&net.Dialer{
			Timeout: 5 * time.Second,
		}).DialContext,
		ResponseHeaderTimeout: 6 * time.Second,
		MaxIdleConnsPerHost:   16,
	},
}

func isBlockedStreamHost(hostname string) bool {
	h := strings.ToLower(strings.TrimSpace(hostname))
	if h == "169.254.169.254" || h == "metadata.google.internal" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLinkLocalUnicast() {
		return true
	}
	return false
}

func sanitizeStreamContentType(ct string) string {
	base := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	if strings.HasPrefix(base, "audio/") || base == "application/ogg" {
		return ct
	}
	return "audio/mpeg"
}

func (s *Server) handleIcecastStreamProxy(w http.ResponseWriter, r *http.Request) {
	st := s.Broadcaster.GetStationSettings()
	rawIce, _ := st["icecast_stream_url"].(string)
	var targetUrl string
	if s.IcecastMgr != nil {
		targetUrl = s.IcecastMgr.ResolveStreamURL(rawIce)
	} else {
		targetUrl = strings.TrimSpace(rawIce)
		if targetUrl == "" {
			targetUrl = strings.TrimSpace(os.Getenv("ICECAST_STREAM_URL"))
		}
		if targetUrl == "" {
			targetUrl = "http://127.0.0.1:8000/radio.mp3"
		}
	}

	parsed, err := url.Parse(targetUrl)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || isBlockedStreamHost(parsed.Hostname()) {
		writeError(w, http.StatusBadRequest, "Invalid Icecast stream URL")
		return
	}

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, parsed.String(), nil)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	req.Header.Set("Icy-MetaData", "0")
	req.Header.Set("User-Agent", "RadioForAll-Relay/1.0")

	resp, err := icecastProxyClient.Do(req)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Icecast broadcast stream is currently unavailable.")
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		writeError(w, http.StatusServiceUnavailable, fmt.Sprintf("Icecast stream returned HTTP %d", resp.StatusCode))
		return
	}

	ct := sanitizeStreamContentType(resp.Header.Get("Content-Type"))
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store, no-cache")
	w.Header().Set("Accept-Ranges", "none")
	for _, h := range []string{"Icy-Name", "Icy-Genre", "Icy-Br", "Icy-Description"} {
		if val := resp.Header.Get(h); val != "" {
			w.Header().Set(h, val)
		}
	}
	w.WriteHeader(http.StatusOK)

	flusher, canFlush := w.(http.Flusher)
	buf := make([]byte, 8192)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
		if readErr != nil {
			return
		}
	}
}
