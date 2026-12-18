package server

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"radio_for_all/internal/auth"
	"radio_for_all/internal/scheduler"
)

type scheduleInput struct {
	ScheduleType      string  `json:"scheduleType"`
	ScheduleTypeSnake string  `json:"schedule_type"`
	SpecificDate      *string `json:"specificDate"`
	SpecificDateSnake *string `json:"specific_date"`
	DaysOfWeek        []int   `json:"daysOfWeek"`
	DaysOfWeekSnake   []int   `json:"days_of_week"`
	StartTime         string  `json:"startTime"`
	StartTimeSnake    string  `json:"start_time"`
	EndTime           *string `json:"endTime"`
	EndTimeSnake      *string `json:"end_time"`
	Enabled           any     `json:"enabled"`
}

type normalizedSchedule struct {
	scheduleType string
	specificDate *string
	daysOfWeek   *string
	startTime    string
	endTime      *string
	enabled      int
}

func validateAndNormalizeSchedules(inputs []scheduleInput) ([]normalizedSchedule, error) {
	out := make([]normalizedSchedule, 0, len(inputs))
	for _, s := range inputs {
		sType := s.ScheduleType
		if sType == "" {
			sType = s.ScheduleTypeSnake
		}
		if sType != "date" && sType != "weekly" && sType != "daily" {
			return nil, fmt.Errorf("Invalid schedule_type: %s", sType)
		}

		startTime := s.StartTime
		if startTime == "" {
			startTime = s.StartTimeSnake
		}
		if !validTimeRe.MatchString(startTime) {
			return nil, fmt.Errorf(`Invalid start_time "%s". Expected HH:MM (24-hour).`, startTime)
		}

		var endTime *string
		if s.EndTime != nil {
			endTime = s.EndTime
		} else if s.EndTimeSnake != nil {
			endTime = s.EndTimeSnake
		}
		if endTime != nil && *endTime == "" {
			endTime = nil
		}
		if endTime != nil && !validTimeRe.MatchString(*endTime) {
			return nil, fmt.Errorf(`Invalid end_time "%s". Expected HH:MM (24-hour).`, *endTime)
		}

		var specDate *string
		var daysJSON *string
		if sType == "date" {
			sd := s.SpecificDate
			if sd == nil {
				sd = s.SpecificDateSnake
			}
			if sd == nil || !validDateRe.MatchString(*sd) {
				return nil, fmt.Errorf("Invalid specific_date. Expected YYYY-MM-DD.")
			}
			specDate = sd
		} else if sType == "weekly" {
			rawDays := s.DaysOfWeek
			if rawDays == nil {
				rawDays = s.DaysOfWeekSnake
			}
			seen := make(map[int]bool)
			var uniq []int
			for _, d := range rawDays {
				if d >= 0 && d <= 6 && !seen[d] {
					seen[d] = true
					uniq = append(uniq, d)
				}
			}
			if len(uniq) == 0 {
				return nil, fmt.Errorf("Weekly schedule requires at least one day of the week.")
			}
			sort.Ints(uniq)
			b, _ := json.Marshal(uniq)
			str := string(b)
			daysJSON = &str
		}

		enabled := 1
		switch v := s.Enabled.(type) {
		case bool:
			if !v {
				enabled = 0
			}
		case float64:
			if v == 0 {
				enabled = 0
			}
		}

		out = append(out, normalizedSchedule{
			scheduleType: sType,
			specificDate: specDate,
			daysOfWeek:   daysJSON,
			startTime:    startTime,
			endTime:      endTime,
			enabled:      enabled,
		})
	}
	return out, nil
}

func savePlaylistTx(tx *sql.Tx, playlistID int64, trackIDs []int64, schedules []normalizedSchedule) error {
	if _, err := tx.Exec("DELETE FROM playlist_tracks WHERE playlist_id = ?", playlistID); err != nil {
		return err
	}
	for idx, tid := range trackIDs {
		var exists int64
		if err := tx.QueryRow("SELECT id FROM tracks WHERE id = ?", tid).Scan(&exists); err == nil {
			if _, err := tx.Exec(
				"INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
				playlistID, tid, idx,
			); err != nil {
				return err
			}
		}
	}

	if _, err := tx.Exec("DELETE FROM schedules WHERE playlist_id = ?", playlistID); err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	for _, sc := range schedules {
		var sd any
		if sc.specificDate != nil {
			sd = *sc.specificDate
		}
		var dow any
		if sc.daysOfWeek != nil {
			dow = *sc.daysOfWeek
		}
		var et any
		if sc.endTime != nil {
			et = *sc.endTime
		}
		if _, err := tx.Exec(`
			INSERT INTO schedules (playlist_id, schedule_type, specific_date, days_of_week, start_time, end_time, enabled, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, playlistID, sc.scheduleType, sd, dow, sc.startTime, et, sc.enabled, now); err != nil {
			return err
		}
	}
	return nil
}

type flexInt64 int64

func (f *flexInt64) UnmarshalJSON(b []byte) error {
	var n int64
	if err := json.Unmarshal(b, &n); err == nil {
		*f = flexInt64(n)
		return nil
	}
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		parsed, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
		if err != nil {
			return err
		}
		*f = flexInt64(parsed)
		return nil
	}
	return fmt.Errorf("invalid integer ID")
}

func (s *Server) handleAdminGetPlaylists(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
	playlists, err := scheduler.LoadPlaylistsWithDetails(s.DB)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if playlists == nil {
		playlists = []scheduler.Playlist{}
	}
	conflicts, err := scheduler.DetectScheduleConflicts(s.DB, 14)
	if err != nil {
		conflicts = []scheduler.ScheduleConflict{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"playlists": playlists,
		"conflicts": conflicts,
	})
}

func parseOptionalInt64(v any) *int64 {
	if v == nil || v == "" {
		return nil
	}
	switch x := v.(type) {
	case float64:
		n := int64(x)
		if n > 0 {
			return &n
		}
	case string:
		if n, err := strconv.ParseInt(x, 10, 64); err == nil && n > 0 {
			return &n
		}
	}
	return nil
}

func (s *Server) handleAdminCreatePlaylist(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	var body struct {
		Name          string          `json:"name"`
		Description   string          `json:"description"`
		PlayMode      string          `json:"playMode"`
		IsFallback    bool            `json:"isFallback"`
		IsActive      *bool           `json:"isActive"`
		Shuffle       bool            `json:"shuffle"`
		IntroJingleID any             `json:"introJingleId"`
		JingleEveryN  int             `json:"jingleEveryN"`
		TrackIDs      []flexInt64     `json:"trackIds"`
		Schedules     []scheduleInput `json:"schedules"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}

	name := strings.TrimSpace(body.Name)
	if name == "" {
		writeError(w, http.StatusBadRequest, "Playlist name is required")
		return
	}
	playMode := body.PlayMode
	if playMode == "" {
		playMode = "loop"
	}
	if playMode != "once" && playMode != "loop" {
		writeError(w, http.StatusBadRequest, `playMode must be "once" or "loop"`)
		return
	}

	normalized, err := validateAndNormalizeSchedules(body.Schedules)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	tx, err := s.DB.Begin()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer func() { _ = tx.Rollback() }()

	isFallback := 0
	if body.IsFallback {
		isFallback = 1
		if _, err := tx.Exec("UPDATE playlists SET is_fallback = 0"); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	isActive := 1
	if body.IsActive != nil && !*body.IsActive {
		isActive = 0
	}
	shuffle := 0
	if body.Shuffle {
		shuffle = 1
	}

	var validIntro any
	if introID := parseOptionalInt64(body.IntroJingleID); introID != nil {
		var tmp int64
		if err := tx.QueryRow("SELECT id FROM tracks WHERE id = ?", *introID).Scan(&tmp); err == nil {
			validIntro = *introID
		}
	}
	everyN := body.JingleEveryN
	if everyN < 0 {
		everyN = 0
	}

	now := time.Now().UnixMilli()
	res, err := tx.Exec(`
		INSERT INTO playlists (name, description, play_mode, is_fallback, is_active, intro_jingle_id, jingle_every_n, shuffle, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, name, strings.TrimSpace(body.Description), playMode, isFallback, isActive, validIntro, everyN, shuffle, now, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pid, _ := res.LastInsertId()
	rawTrackIDs := make([]int64, len(body.TrackIDs))
	for i, tid := range body.TrackIDs {
		rawTrackIDs[i] = int64(tid)
	}
	if err := savePlaylistTx(tx, pid, rawTrackIDs, normalized); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := tx.Commit(); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	playlists, _ := scheduler.LoadPlaylistsWithDetails(s.DB)
	var created *scheduler.Playlist
	for i := range playlists {
		if playlists[i].ID == pid {
			created = &playlists[i]
			break
		}
	}
	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusCreated, map[string]any{"playlist": created})
}

func (s *Server) handleAdminUpdatePlaylist(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid playlist id")
		return
	}

	var curName, curDesc, curMode string
	var curFallback, curActive, curEveryN, curShuffle int
	var curIntro sql.NullInt64
	err = s.DB.QueryRow(`
		SELECT name, description, play_mode, is_fallback, is_active, intro_jingle_id, jingle_every_n, shuffle
		FROM playlists WHERE id = ?
	`, id).Scan(&curName, &curDesc, &curMode, &curFallback, &curActive, &curIntro, &curEveryN, &curShuffle)
	if err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Playlist not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	rawBytes, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "Failed to read body")
		return
	}
	defer r.Body.Close()

	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(rawBytes, &rawMap); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}

	var body struct {
		Name          *string         `json:"name"`
		Description   *string         `json:"description"`
		PlayMode      *string         `json:"playMode"`
		IsFallback    *bool           `json:"isFallback"`
		IsActive      *bool           `json:"isActive"`
		Shuffle       *bool           `json:"shuffle"`
		IntroJingleID any             `json:"introJingleId"`
		JingleEveryN  *int            `json:"jingleEveryN"`
		TrackIDs      []flexInt64     `json:"trackIds"`
		Schedules     []scheduleInput `json:"schedules"`
	}
	if err := json.Unmarshal(rawBytes, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid playlist field types in JSON body")
		return
	}

	nextMode := curMode
	if body.PlayMode != nil {
		nextMode = *body.PlayMode
	}
	if nextMode != "once" && nextMode != "loop" {
		writeError(w, http.StatusBadRequest, `playMode must be "once" or "loop"`)
		return
	}

	_, hasSchedules := rawMap["schedules"]
	var normScheds []normalizedSchedule
	if hasSchedules {
		normScheds, err = validateAndNormalizeSchedules(body.Schedules)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}

	nextName := curName
	if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
		nextName = strings.TrimSpace(*body.Name)
	}
	nextDesc := curDesc
	if body.Description != nil {
		nextDesc = strings.TrimSpace(*body.Description)
	}
	tx, err := s.DB.Begin()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer func() { _ = tx.Rollback() }()

	nextFallback := curFallback
	if body.IsFallback != nil {
		if *body.IsFallback {
			nextFallback = 1
			if _, err := tx.Exec("UPDATE playlists SET is_fallback = 0 WHERE id != ?", id); err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
		} else {
			nextFallback = 0
		}
	}
	nextActive := curActive
	if body.IsActive != nil {
		if *body.IsActive {
			nextActive = 1
		} else {
			nextActive = 0
		}
	}

	var nextIntro any
	if curIntro.Valid {
		nextIntro = curIntro.Int64
	}
	if _, hasIntro := rawMap["introJingleId"]; hasIntro {
		nextIntro = nil
		if introID := parseOptionalInt64(body.IntroJingleID); introID != nil {
			var tmp int64
			if err := tx.QueryRow("SELECT id FROM tracks WHERE id = ?", *introID).Scan(&tmp); err == nil {
				nextIntro = *introID
			}
		}
	}

	nextEveryN := curEveryN
	if body.JingleEveryN != nil {
		nextEveryN = *body.JingleEveryN
		if nextEveryN < 0 {
			nextEveryN = 0
		}
	}
	nextShuffle := curShuffle
	if body.Shuffle != nil {
		if *body.Shuffle {
			nextShuffle = 1
		} else {
			nextShuffle = 0
		}
	}

	if _, err := tx.Exec(`
		UPDATE playlists
		SET name = ?, description = ?, play_mode = ?, is_fallback = ?, is_active = ?, intro_jingle_id = ?, jingle_every_n = ?, shuffle = ?, updated_at = ?
		WHERE id = ?
	`, nextName, nextDesc, nextMode, nextFallback, nextActive, nextIntro, nextEveryN, nextShuffle, time.Now().UnixMilli(), id); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	_, hasTracks := rawMap["trackIds"]
	if hasTracks || hasSchedules {
		var targetTracks []int64
		if hasTracks {
			targetTracks = make([]int64, len(body.TrackIDs))
			for i, tid := range body.TrackIDs {
				targetTracks[i] = int64(tid)
			}
		} else {
			tRows, err := tx.Query("SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC", id)
			if err == nil {
				for tRows.Next() {
					var tid int64
					if err := tRows.Scan(&tid); err == nil {
						targetTracks = append(targetTracks, tid)
					}
				}
				tRows.Close()
			}
		}
		targetScheds := normScheds
		if !hasSchedules {
			sRows, err := tx.Query("SELECT schedule_type, specific_date, days_of_week, start_time, end_time, enabled FROM schedules WHERE playlist_id = ?", id)
			if err == nil {
				for sRows.Next() {
					var ns normalizedSchedule
					var sd, dow, et sql.NullString
					if err := sRows.Scan(&ns.scheduleType, &sd, &dow, &ns.startTime, &et, &ns.enabled); err == nil {
						if sd.Valid {
							v := sd.String
							ns.specificDate = &v
						}
						if dow.Valid {
							v := dow.String
							ns.daysOfWeek = &v
						}
						if et.Valid {
							v := et.String
							ns.endTime = &v
						}
						targetScheds = append(targetScheds, ns)
					}
				}
				sRows.Close()
			}
		}
		if err := savePlaylistTx(tx, id, targetTracks, targetScheds); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	playlists, _ := scheduler.LoadPlaylistsWithDetails(s.DB)
	var updated *scheduler.Playlist
	for i := range playlists {
		if playlists[i].ID == id {
			updated = &playlists[i]
			break
		}
	}
	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusOK, map[string]any{"playlist": updated})
}

func (s *Server) handleAdminDeletePlaylist(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid playlist id")
		return
	}
	res, err := s.DB.Exec("DELETE FROM playlists WHERE id = ?", id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeError(w, http.StatusNotFound, "Playlist not found")
		return
	}
	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminSimulateSchedule(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	q := r.URL.Query()
	dateStr := q.Get("date")
	timeStr := q.Get("time")
	targetMs := time.Now().UnixMilli()

	if validDateRe.MatchString(dateStr) && validTimeRe.MatchString(timeStr) {
		targetMs = scheduler.LocalDateAtTime(dateStr, timeStr)
	} else if atStr := q.Get("at"); atStr != "" {
		if n, err := strconv.ParseInt(atStr, 10, 64); err == nil {
			targetMs = n
		}
	}

	state, err := scheduler.ResolveBroadcastState(s.DB, targetMs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"simulatedAtMs": targetMs,
		"state":         state,
	})
}

func (s *Server) handleAdminGetStation(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
	res := map[string]any{"station": s.Broadcaster.GetStationSettings()}
	if s.IcecastMgr != nil {
		res["icecastRuntime"] = s.IcecastMgr.GetStatus()
	}
	writeJSON(w, http.StatusOK, res)
}

var validAccents = map[string]bool{
	"amber":   true,
	"emerald": true,
	"sky":     true,
	"rose":    true,
	"violet":  true,
}

func asBoolFlag(v any) string {
	switch x := v.(type) {
	case bool:
		if x {
			return "1"
		}
		return "0"
	case float64:
		if x != 0 {
			return "1"
		}
		return "0"
	case string:
		if x == "1" || x == "true" {
			return "1"
		}
		return "0"
	default:
		return "0"
	}
}

func asIntString(v any) string {
	switch x := v.(type) {
	case float64:
		n := int64(x)
		if n < 0 {
			n = 0
		}
		return strconv.FormatInt(n, 10)
	case string:
		n, _ := strconv.ParseInt(x, 10, 64)
		if n < 0 {
			n = 0
		}
		return strconv.FormatInt(n, 10)
	default:
		return "0"
	}
}

func (s *Server) handleAdminUpdateStation(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	var body struct {
		StationName          *string `json:"station_name"`
		StationTagline       *string `json:"station_tagline"`
		StationGenre         *string `json:"station_genre"`
		StationAccent        *string `json:"station_accent"`
		StationAnnouncement  *string `json:"station_announcement"`
		DefaultJingleID      any     `json:"default_jingle_id"`
		JingleIntervalTracks any     `json:"jingle_interval_tracks"`
		RequestsEnabled      any     `json:"requests_enabled"`
		DonationEnabled      any     `json:"donation_enabled"`
		DonationTitle        *string `json:"donation_title"`
		DonationDescription  *string `json:"donation_description"`
		DonationLink         *string `json:"donation_link"`
		CrossfadeSeconds     any     `json:"crossfade_seconds"`
		AudioLimiterEnabled  any     `json:"audio_limiter_enabled"`
		BroadcastMode        *string `json:"broadcast_mode"`
		IcecastStreamURL     *string `json:"icecast_stream_url"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}

	upsert := func(k, v string) {
		_, _ = s.DB.Exec(
			"INSERT INTO station_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			k, v,
		)
	}

	if body.StationName != nil && strings.TrimSpace(*body.StationName) != "" {
		upsert("station_name", strings.TrimSpace(*body.StationName))
	}
	if body.StationTagline != nil {
		upsert("station_tagline", strings.TrimSpace(*body.StationTagline))
	}
	if body.StationGenre != nil {
		upsert("station_genre", strings.TrimSpace(*body.StationGenre))
	}
	if body.StationAccent != nil && validAccents[*body.StationAccent] {
		upsert("station_accent", *body.StationAccent)
	}
	if body.StationAnnouncement != nil {
		upsert("station_announcement", truncStr(*body.StationAnnouncement, 240))
	}
	if body.DefaultJingleID != nil {
		val := ""
		if jid := parseOptionalInt64(body.DefaultJingleID); jid != nil {
			var tmp int64
			if err := s.DB.QueryRow("SELECT id FROM tracks WHERE id = ?", *jid).Scan(&tmp); err == nil {
				val = strconv.FormatInt(*jid, 10)
			}
		}
		upsert("default_jingle_id", val)
	}
	if body.JingleIntervalTracks != nil {
		upsert("jingle_interval_tracks", asIntString(body.JingleIntervalTracks))
	}
	if body.RequestsEnabled != nil {
		upsert("requests_enabled", asBoolFlag(body.RequestsEnabled))
	}
	if body.DonationEnabled != nil {
		upsert("donation_enabled", asBoolFlag(body.DonationEnabled))
	}
	if body.DonationTitle != nil {
		upsert("donation_title", truncStr(*body.DonationTitle, 120))
	}
	if body.DonationDescription != nil {
		upsert("donation_description", truncStr(*body.DonationDescription, 280))
	}
	if body.DonationLink != nil {
		upsert("donation_link", truncStr(*body.DonationLink, 500))
	}
	if body.CrossfadeSeconds != nil {
		cfStr := asIntString(body.CrossfadeSeconds)
		if n, _ := strconv.Atoi(cfStr); n > 10 {
			cfStr = "10"
		}
		upsert("crossfade_seconds", cfStr)
	}
	if body.AudioLimiterEnabled != nil {
		upsert("audio_limiter_enabled", asBoolFlag(body.AudioLimiterEnabled))
	}
	if body.BroadcastMode != nil {
		mode := "direct"
		if strings.TrimSpace(*body.BroadcastMode) == "icecast" {
			mode = "icecast"
		}
		upsert("broadcast_mode", mode)
	}
	if body.IcecastStreamURL != nil {
		cleaned := truncStr(*body.IcecastStreamURL, 500)
		lower := strings.ToLower(cleaned)
		if cleaned == "" || strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
			upsert("icecast_stream_url", cleaned)
		}
	}

	s.Broadcaster.NotifyAdminChange()
	res := map[string]any{"station": s.Broadcaster.GetStationSettings()}
	if s.IcecastMgr != nil {
		res["icecastRuntime"] = s.IcecastMgr.GetStatus()
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAdminBackup(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
	tmpFile := filepath.Join(os.TempDir(), fmt.Sprintf("rfa-backup-%d-%s.db", time.Now().UnixMilli(), randomHex(4)))
	defer os.Remove(tmpFile)

	escaped := strings.ReplaceAll(tmpFile, "'", "''")
	if _, err := s.DB.Exec(fmt.Sprintf("VACUUM INTO '%s'", escaped)); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	dbBytes, err := os.ReadFile(tmpFile)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	playlists, _ := scheduler.LoadPlaylistsWithDetails(s.DB)
	allTracks := []scheduler.Track{}
	if tRows, err := s.DB.Query(`
		SELECT id, filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, file_hash, is_jingle, likes_count, play_count, COALESCE(loudness_gain, 1.0), created_at
		FROM tracks ORDER BY id ASC
	`); err == nil {
		for tRows.Next() {
			var t scheduler.Track
			var fh sql.NullString
			if err := tRows.Scan(
				&t.ID, &t.Filename, &t.OriginalName, &t.Title, &t.Artist, &t.Album,
				&t.DurationMs, &t.MimeType, &t.SizeBytes, &fh, &t.IsJingle, &t.LikesCount, &t.PlayCount, &t.LoudnessGain, &t.CreatedAt,
			); err == nil {
				if fh.Valid {
					v := fh.String
					t.FileHash = &v
				}
				allTracks = append(allTracks, t)
			}
		}
		tRows.Close()
	}

	exportPayload := map[string]any{
		"exportedAt": time.Now().UTC().Format(time.RFC3339),
		"station":    s.Broadcaster.GetStationSettings(),
		"playlists":  playlists,
		"tracks":     allTracks,
	}
	exportJSON, err := json.MarshalIndent(exportPayload, "", "  ")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	var zipErr error
	addZipFile := func(name string, data []byte) {
		if zipErr != nil {
			return
		}
		f, err := zw.Create(name)
		if err != nil {
			zipErr = err
			return
		}
		if _, err := f.Write(data); err != nil {
			zipErr = err
		}
	}
	addZipFile("radio.db", dbBytes)
	addZipFile("station_export.json", exportJSON)

	if s.BrandingDir != "" {
		if entries, err := os.ReadDir(s.BrandingDir); err == nil {
			for _, ent := range entries {
				if !ent.IsDir() {
					if b, err := os.ReadFile(filepath.Join(s.BrandingDir, ent.Name())); err == nil {
						addZipFile("branding/"+ent.Name(), b)
					}
				}
			}
		}
	}
	if err := zw.Close(); err != nil && zipErr == nil {
		zipErr = err
	}
	if zipErr != nil {
		writeError(w, http.StatusInternalServerError, "Failed to assemble backup archive: "+zipErr.Error())
		return
	}

	dateStamp := time.Now().Format("2006-01-02")
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="radio-for-all-backup-%s.zip"`, dateStamp))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

func (s *Server) deleteBrandingFileForKey(settingKey string) {
	var val string
	if err := s.DB.QueryRow("SELECT value FROM station_settings WHERE key = ?", settingKey).Scan(&val); err == nil && val != "" && s.BrandingDir != "" {
		_ = os.Remove(filepath.Join(s.BrandingDir, filepath.Base(val)))
	}
}

func (s *Server) handleBrandingUpload(fieldName, settingKey string) func(http.ResponseWriter, *http.Request, *auth.AdminUser) {
	return func(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
		targetDir := s.BrandingDir
		if targetDir == "" {
			targetDir = s.UploadsDir
		}
		_ = os.MkdirAll(targetDir, 0o755)

		r.Body = http.MaxBytesReader(w, r.Body, 5*1024*1024+4096)
		if err := r.ParseMultipartForm(5 * 1024 * 1024); err != nil {
			writeError(w, http.StatusBadRequest, "Image upload failed (max 5 MB)")
			return
		}
		defer func() {
			if r.MultipartForm != nil {
				_ = r.MultipartForm.RemoveAll()
			}
		}()
		file, hdr, err := r.FormFile(fieldName)
		if err != nil {
			writeError(w, http.StatusBadRequest, "No image file provided")
			return
		}
		defer file.Close()

		ext := strings.ToLower(filepath.Ext(hdr.Filename))
		if imageMimeMap[ext] == "" {
			writeError(w, http.StatusBadRequest, "Supported artwork formats: PNG, JPG, WEBP, GIF")
			return
		}
		newName := fmt.Sprintf("station-artwork-%d-%s%s", time.Now().UnixMilli(), randomHex(4), ext)
		dest := filepath.Join(targetDir, newName)
		out, err := os.Create(dest)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if _, err := io.Copy(out, io.LimitReader(file, 5*1024*1024+1)); err != nil {
			out.Close()
			_ = os.Remove(dest)
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		out.Close()

		s.deleteBrandingFileForKey(settingKey)
		_, _ = s.DB.Exec(
			"INSERT INTO station_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			settingKey, newName,
		)
		s.Broadcaster.NotifyAdminChange()
		writeJSON(w, http.StatusOK, map[string]any{"station": s.Broadcaster.GetStationSettings()})
	}
}

func (s *Server) handleBrandingDelete(settingKey string) func(http.ResponseWriter, *http.Request, *auth.AdminUser) {
	return func(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
		s.deleteBrandingFileForKey(settingKey)
		_, _ = s.DB.Exec(
			"INSERT INTO station_settings (key, value) VALUES (?, '') ON CONFLICT(key) DO UPDATE SET value = ''",
			settingKey,
		)
		s.Broadcaster.NotifyAdminChange()
		writeJSON(w, http.StatusOK, map[string]any{"station": s.Broadcaster.GetStationSettings()})
	}
}

type adminRequestItem struct {
	ID                int64   `json:"id"`
	ListenerName      string  `json:"listener_name"`
	TrackID           *int64  `json:"track_id"`
	RequestedTitle    string  `json:"requested_title"`
	RequestedArtist   string  `json:"requested_artist"`
	DedicationNote    string  `json:"dedication_note"`
	Status            string  `json:"status"`
	PlayAtMs          *int64  `json:"play_at_ms"`
	EndsAtMs          *int64  `json:"ends_at_ms"`
	CreatedAt         int64   `json:"created_at"`
	UpdatedAt         int64   `json:"updated_at"`
	LibraryTitle      *string `json:"library_title"`
	LibraryArtist     *string `json:"library_artist"`
	LibraryDurationMs *int64  `json:"library_duration_ms"`
}

func (s *Server) handleAdminGetRequests(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
	rows, err := s.DB.Query(`
		SELECT sr.id, sr.listener_name, sr.track_id, sr.requested_title, sr.requested_artist,
		       sr.dedication_note, sr.status, sr.play_at_ms, sr.ends_at_ms, sr.created_at, sr.updated_at,
		       t.title, t.artist, t.duration_ms
		FROM song_requests sr
		LEFT JOIN tracks t ON t.id = sr.track_id
		ORDER BY CASE sr.status WHEN 'pending' THEN 0 WHEN 'queued' THEN 1 WHEN 'played' THEN 2 ELSE 3 END,
		         sr.created_at DESC
		LIMIT 100
	`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	list := []adminRequestItem{}
	for rows.Next() {
		var r adminRequestItem
		var tid, playAt, endsAt, libDur sql.NullInt64
		var libTitle, libArtist sql.NullString
		if err := rows.Scan(
			&r.ID, &r.ListenerName, &tid, &r.RequestedTitle, &r.RequestedArtist,
			&r.DedicationNote, &r.Status, &playAt, &endsAt, &r.CreatedAt, &r.UpdatedAt,
			&libTitle, &libArtist, &libDur,
		); err == nil {
			if tid.Valid {
				v := tid.Int64
				r.TrackID = &v
			}
			if playAt.Valid {
				v := playAt.Int64
				r.PlayAtMs = &v
			}
			if endsAt.Valid {
				v := endsAt.Int64
				r.EndsAtMs = &v
			}
			if libTitle.Valid {
				v := libTitle.String
				r.LibraryTitle = &v
			}
			if libArtist.Valid {
				v := libArtist.String
				r.LibraryArtist = &v
			}
			if libDur.Valid {
				v := libDur.Int64
				r.LibraryDurationMs = &v
			}
			list = append(list, r)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": list})
}

func (s *Server) handleAdminApproveRequest(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid request id")
		return
	}

	var curTrackID sql.NullInt64
	if err := s.DB.QueryRow("SELECT track_id FROM song_requests WHERE id = ?", id).Scan(&curTrackID); err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Song request not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var body struct {
		TrackID any    `json:"trackId"`
		Mode    string `json:"mode"`
	}
	_ = decodeJSONBody(r, &body)

	var targetTrackID int64
	if tid := parseOptionalInt64(body.TrackID); tid != nil {
		targetTrackID = *tid
	} else if curTrackID.Valid {
		targetTrackID = curTrackID.Int64
	}
	if targetTrackID <= 0 {
		writeError(w, http.StatusBadRequest, "Select a matching track from your Music Library to broadcast this request.")
		return
	}

	var tTitle, tArtist string
	var tDur int64
	err = s.DB.QueryRow("SELECT title, artist, duration_ms FROM tracks WHERE id = ?", targetTrackID).Scan(&tTitle, &tArtist, &tDur)
	if err != nil || tDur <= 0 {
		writeError(w, http.StatusNotFound, "Selected library track not found")
		return
	}

	now := time.Now().UnixMilli()
	playAtMs := now
	if body.Mode != "immediate" {
		curState := s.Broadcaster.BuildFullState(now)
		nextAvail := now
		if curState.OnAir && curState.Playback != nil && curState.Playback.TrackEndsAtMs > nextAvail {
			nextAvail = curState.Playback.TrackEndsAtMs
		}
		var maxEnd sql.NullInt64
		_ = s.DB.QueryRow(
			"SELECT MAX(ends_at_ms) FROM song_requests WHERE status = 'queued' AND ends_at_ms > ?", now,
		).Scan(&maxEnd)
		if maxEnd.Valid && maxEnd.Int64 > nextAvail {
			nextAvail = maxEnd.Int64
		}
		playAtMs = nextAvail
	}

	endsAtMs := playAtMs + tDur
	if _, err := s.DB.Exec(`
		UPDATE song_requests
		SET track_id = ?, requested_title = ?, requested_artist = ?, status = 'queued',
		    play_at_ms = ?, ends_at_ms = ?, updated_at = ?
		WHERE id = ?
	`, targetTrackID, tTitle, tArtist, playAtMs, endsAtMs, now, id); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	changeMode := "skip"
	if body.Mode != "immediate" {
		changeMode = "flush"
	}
	s.Broadcaster.NotifyAdminChangeWithMode(changeMode)

	var updatedReq publicRequestItem
	var tid sql.NullInt64
	var pm, em sql.NullInt64
	err = s.DB.QueryRow(`
		SELECT id, listener_name, track_id, requested_title, requested_artist, dedication_note, status, play_at_ms, ends_at_ms, created_at
		FROM song_requests WHERE id = ?
	`, id).Scan(
		&updatedReq.ID, &updatedReq.ListenerName, &tid, &updatedReq.RequestedTitle, &updatedReq.RequestedArtist,
		&updatedReq.DedicationNote, &updatedReq.Status, &pm, &em, &updatedReq.CreatedAt,
	)
	if err == nil {
		if tid.Valid {
			v := tid.Int64
			updatedReq.TrackID = &v
		}
		if pm.Valid {
			v := pm.Int64
			updatedReq.PlayAtMs = &v
		}
		if em.Valid {
			v := em.Int64
			updatedReq.EndsAtMs = &v
		}
	} else {
		updatedReq = publicRequestItem{
			ID:              id,
			TrackID:         &targetTrackID,
			RequestedTitle:  tTitle,
			RequestedArtist: tArtist,
			Status:          "queued",
			PlayAtMs:        &playAtMs,
			EndsAtMs:        &endsAtMs,
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"request": updatedReq})
}

func (s *Server) handleAdminDeclineRequest(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	res, err := s.DB.Exec(
		"UPDATE song_requests SET status = 'declined', play_at_ms = NULL, ends_at_ms = NULL, updated_at = ? WHERE id = ?",
		time.Now().UnixMilli(), id,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeError(w, http.StatusNotFound, "Song request not found")
		return
	}
	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminDeleteRequest(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	_, _ = s.DB.Exec("DELETE FROM song_requests WHERE id = ?", id)
	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
