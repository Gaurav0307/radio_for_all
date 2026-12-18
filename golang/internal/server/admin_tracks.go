package server

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"radio_for_all/internal/audio"
	"radio_for_all/internal/auth"
	"radio_for_all/internal/scheduler"
)

const maxAudioFileBytes = int64(500 * 1024 * 1024) // 500 MB per file

var allowedAudioExts = map[string]bool{
	".mp3":  true,
	".wav":  true,
	".ogg":  true,
	".oga":  true,
	".opus": true,
	".m4a":  true,
	".aac":  true,
	".flac": true,
	".webm": true,
	".weba": true,
}

type duplicateGroup struct {
	Key    string            `json:"key"`
	Reason string            `json:"reason"`
	Tracks []scheduler.Track `json:"tracks"`
}

type duplicateLogRow struct {
	ID                    int64   `json:"id"`
	FileName              string  `json:"file_name"`
	Title                 string  `json:"title"`
	Artist                string  `json:"artist"`
	SizeBytes             int64   `json:"size_bytes"`
	ExistingTrackID       *int64  `json:"existing_track_id"`
	ExistingTitle         string  `json:"existing_title"`
	Reason                string  `json:"reason"`
	CreatedAt             int64   `json:"created_at"`
	CurrentExistingTitle  *string `json:"current_existing_title"`
	CurrentExistingArtist *string `json:"current_existing_artist"`
}

func findLibraryDuplicateGroups(tracks []scheduler.Track) []duplicateGroup {
	groups := []duplicateGroup{}
	seenPair := make(map[string]bool)

	addCluster := func(items []scheduler.Track, reason string) {
		if len(items) < 2 {
			return
		}
		ids := make([]string, len(items))
		for i, t := range items {
			ids[i] = strconv.FormatInt(t.ID, 10)
		}
		sig := strings.Join(ids, ",")
		if seenPair[sig] {
			return
		}
		seenPair[sig] = true
		groups = append(groups, duplicateGroup{
			Key:    reason + ":" + sig,
			Reason: reason,
			Tracks: items,
		})
	}

	byHash := make(map[string][]scheduler.Track)
	byNameSize := make(map[string][]scheduler.Track)
	byMeta := make(map[string][]scheduler.Track)

	for _, t := range tracks {
		if t.FileHash != nil && *t.FileHash != "" {
			byHash[*t.FileHash] = append(byHash[*t.FileHash], t)
		}
		if t.OriginalName != "" && t.SizeBytes > 0 {
			k := strings.ToLower(t.OriginalName) + "::" + strconv.FormatInt(t.SizeBytes, 10)
			byNameSize[k] = append(byNameSize[k], t)
		}
		durBucket := int64(math.Round(float64(t.DurationMs) / 2000.0))
		mk := strings.ToLower(strings.TrimSpace(t.Title)) + "::" +
			strings.ToLower(strings.TrimSpace(t.Artist)) + "::" +
			strconv.FormatInt(durBucket, 10)
		byMeta[mk] = append(byMeta[mk], t)
	}

	for _, items := range byHash {
		addCluster(items, "Identical audio file hash")
	}
	for _, items := range byNameSize {
		addCluster(items, "Same filename and file size")
	}
	for _, items := range byMeta {
		addCluster(items, "Same title, artist, and duration")
	}
	return groups
}

func (s *Server) handleAdminGetTracks(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
	rows, err := s.DB.Query(`
		SELECT t.id, t.filename, t.original_name, t.title, t.artist, t.album,
		       t.duration_ms, t.mime_type, t.size_bytes, t.file_hash, t.is_jingle, t.likes_count, t.play_count, COALESCE(t.loudness_gain, 1.0), t.created_at,
		       (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.track_id = t.id) AS playlist_count
		FROM tracks t
		ORDER BY t.created_at DESC, t.id DESC
	`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	tracks := []scheduler.Track{}
	for rows.Next() {
		var t scheduler.Track
		var fh sql.NullString
		if err := rows.Scan(
			&t.ID, &t.Filename, &t.OriginalName, &t.Title, &t.Artist, &t.Album,
			&t.DurationMs, &t.MimeType, &t.SizeBytes, &fh, &t.IsJingle, &t.LikesCount, &t.PlayCount, &t.LoudnessGain, &t.CreatedAt,
			&t.PlaylistCount,
		); err == nil {
			if fh.Valid {
				str := fh.String
				t.FileHash = &str
			}
			tracks = append(tracks, t)
		}
	}

	dupGroups := findLibraryDuplicateGroups(tracks)
	dupIDs := make(map[int64]bool)
	for _, g := range dupGroups {
		for _, t := range g.Tracks {
			dupIDs[t.ID] = true
		}
	}
	for i := range tracks {
		tracks[i].IsDuplicate = dupIDs[tracks[i].ID]
	}

	logs := []duplicateLogRow{}
	lRows, err := s.DB.Query(`
		SELECT dl.id, dl.file_name, dl.title, dl.artist, dl.size_bytes,
		       dl.existing_track_id, dl.existing_title, dl.reason, dl.created_at,
		       t.title, t.artist
		FROM duplicate_upload_logs dl
		LEFT JOIN tracks t ON t.id = dl.existing_track_id
		ORDER BY dl.created_at DESC, dl.id DESC
		LIMIT 50
	`)
	if err == nil {
		for lRows.Next() {
			var l duplicateLogRow
			var exID sql.NullInt64
			var curTitle, curArtist sql.NullString
			if err := lRows.Scan(
				&l.ID, &l.FileName, &l.Title, &l.Artist, &l.SizeBytes,
				&exID, &l.ExistingTitle, &l.Reason, &l.CreatedAt,
				&curTitle, &curArtist,
			); err == nil {
				if exID.Valid {
					v := exID.Int64
					l.ExistingTrackID = &v
				}
				if curTitle.Valid {
					v := curTitle.String
					l.CurrentExistingTitle = &v
				}
				if curArtist.Valid {
					v := curArtist.String
					l.CurrentExistingArtist = &v
				}
				logs = append(logs, l)
			}
		}
		lRows.Close()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"tracks":          tracks,
		"duplicateGroups": dupGroups,
		"duplicateLogs":   logs,
	})
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

type stagedUpload struct {
	tempPath     string
	filename     string
	originalName string
	mimeHeader   string
	sizeBytes    int64
	fileHash     string
}

type duplicateMatch struct {
	id     int64
	title  string
	artist string
	reason string
}

func (s *Server) findDuplicateTrack(fileHash, originalName string, sizeBytes int64, title, artist string, durationMs int64) *duplicateMatch {
	var m duplicateMatch
	if err := s.DB.QueryRow(
		"SELECT id, title, artist FROM tracks WHERE file_hash = ? LIMIT 1", fileHash,
	).Scan(&m.id, &m.title, &m.artist); err == nil {
		m.reason = "Identical audio file already exists in library"
		return &m
	}
	if err := s.DB.QueryRow(
		"SELECT id, title, artist FROM tracks WHERE LOWER(original_name) = LOWER(?) AND size_bytes = ? LIMIT 1",
		originalName, sizeBytes,
	).Scan(&m.id, &m.title, &m.artist); err == nil {
		m.reason = "File with same name and size already exists"
		return &m
	}
	if err := s.DB.QueryRow(
		"SELECT id, title, artist FROM tracks WHERE LOWER(TRIM(title)) = LOWER(?) AND LOWER(TRIM(artist)) = LOWER(?) AND ABS(duration_ms - ?) <= 2000 LIMIT 1",
		strings.TrimSpace(title), strings.TrimSpace(artist), durationMs,
	).Scan(&m.id, &m.title, &m.artist); err == nil {
		m.reason = "Song with matching title, artist, and duration already exists"
		return &m
	}
	return nil
}

func (s *Server) handleAdminUploadTracks(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	if err := os.MkdirAll(s.UploadsDir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	mr, err := r.MultipartReader()
	if err != nil {
		writeError(w, http.StatusBadRequest, "Expected multipart/form-data upload")
		return
	}

	clientDurations := make(map[string]float64)
	clientLoudnessGains := make(map[string]float64)
	isJingleFlag := 0
	var staged []stagedUpload

	cleanupStaged := func() {
		for _, st := range staged {
			_ = os.Remove(st.tempPath)
		}
	}

	partCount := 0
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		partCount++
		if partCount > 100 {
			_ = part.Close()
			cleanupStaged()
			writeError(w, http.StatusBadRequest, "Too many multipart fields in upload")
			return
		}
		if err != nil {
			cleanupStaged()
			writeError(w, http.StatusBadRequest, "Upload interrupted: "+err.Error())
			return
		}

		formName := part.FormName()
		origName := part.FileName()

		if origName == "" {
			valBytes, _ := io.ReadAll(io.LimitReader(part, 1<<20))
			_ = part.Close()
			val := string(valBytes)
			if formName == "durations" {
				_ = json.Unmarshal([]byte(val), &clientDurations)
			} else if formName == "loudnessGains" {
				_ = json.Unmarshal([]byte(val), &clientLoudnessGains)
			} else if formName == "isJingle" {
				if val == "1" || val == "true" {
					isJingleFlag = 1
				}
			}
			continue
		}

		if formName != "files" {
			_ = part.Close()
			continue
		}

		if len(staged) >= 50 {
			_ = part.Close()
			cleanupStaged()
			writeError(w, http.StatusBadRequest, "Too many files in one upload (max 50)")
			return
		}

		ext := strings.ToLower(filepath.Ext(origName))
		ct := strings.ToLower(strings.TrimSpace(part.Header.Get("Content-Type")))
		if ext == "" && strings.HasPrefix(ct, "audio/") {
			switch ct {
			case "audio/wav", "audio/x-wav", "audio/wave":
				ext = ".wav"
			case "audio/ogg":
				ext = ".ogg"
			case "audio/opus":
				ext = ".opus"
			case "audio/flac":
				ext = ".flac"
			case "audio/aac":
				ext = ".aac"
			case "audio/mp4", "audio/x-m4a":
				ext = ".m4a"
			case "audio/webm":
				ext = ".webm"
			case "audio/mpeg", "audio/mp3":
				ext = ".mp3"
			}
		}
		if !allowedAudioExts[ext] {
			_ = part.Close()
			cleanupStaged()
			writeError(w, http.StatusBadRequest, "Unsupported audio file type: "+origName)
			return
		}
		uniqueName := fmt.Sprintf("%d-%s%s", time.Now().UnixMilli(), randomHex(6), ext)
		destPath := filepath.Join(s.UploadsDir, uniqueName)

		outFile, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = part.Close()
			cleanupStaged()
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}

		hasher := sha256.New()
		limited := io.LimitReader(part, maxAudioFileBytes+1)
		nWritten, copyErr := io.Copy(outFile, io.TeeReader(limited, hasher))
		_ = outFile.Close()
		_ = part.Close()

		if copyErr != nil {
			_ = os.Remove(destPath)
			cleanupStaged()
			writeError(w, http.StatusBadRequest, "Failed writing uploaded file: "+copyErr.Error())
			return
		}
		if nWritten > maxAudioFileBytes {
			_ = os.Remove(destPath)
			cleanupStaged()
			writeError(w, http.StatusRequestEntityTooLarge, "File exceeds the 500 MB per-file upload limit.")
			return
		}

		staged = append(staged, stagedUpload{
			tempPath:     destPath,
			filename:     uniqueName,
			originalName: filepath.Base(origName),
			mimeHeader:   ct,
			sizeBytes:    nWritten,
			fileHash:     hex.EncodeToString(hasher.Sum(nil)),
		})
	}

	if len(staged) == 0 {
		writeError(w, http.StatusBadRequest, "No audio files provided")
		return
	}

	type dupReport struct {
		FileName        string `json:"fileName"`
		Title           string `json:"title"`
		Artist          string `json:"artist"`
		ExistingTrackID int64  `json:"existingTrackId"`
		ExistingTitle   string `json:"existingTitle"`
		Reason          string `json:"reason"`
	}

	created := []scheduler.Track{}
	duplicates := []dupReport{}

	for _, f := range staged {
		meta := audio.ExtractMetadata(f.tempPath, f.originalName, clientDurations[f.originalName])
		if dup := s.findDuplicateTrack(f.fileHash, f.originalName, f.sizeBytes, meta.Title, meta.Artist, meta.DurationMs); dup != nil {
			_ = os.Remove(f.tempPath)
			_, _ = s.DB.Exec(`
				INSERT INTO duplicate_upload_logs (
					file_name, title, artist, size_bytes, existing_track_id, existing_title, reason, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`, f.originalName, meta.Title, meta.Artist, f.sizeBytes, dup.id, dup.title, dup.reason, time.Now().UnixMilli())

			duplicates = append(duplicates, dupReport{
				FileName:        f.originalName,
				Title:           meta.Title,
				Artist:          meta.Artist,
				ExistingTrackID: dup.id,
				ExistingTitle:   dup.title,
				Reason:          dup.reason,
			})
			continue
		}

		ext := strings.ToLower(filepath.Ext(f.originalName))
		mimeType := audioExtMimeMap[ext]
		if mimeType == "" {
			if f.mimeHeader != "" && f.mimeHeader != "application/octet-stream" {
				mimeType = f.mimeHeader
			} else {
				mimeType = "audio/mpeg"
			}
		}

		loudnessGain := 1.0
		if g, ok := clientLoudnessGains[f.originalName]; ok && !math.IsNaN(g) && g > 0 {
			if g < 0.25 {
				g = 0.25
			} else if g > 2.5 {
				g = 2.5
			}
			loudnessGain = g
		}

		now := time.Now().UnixMilli()
		res, err := s.DB.Exec(`
			INSERT INTO tracks (filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, file_hash, is_jingle, loudness_gain, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, f.filename, f.originalName, meta.Title, meta.Artist, meta.Album, meta.DurationMs, mimeType, f.sizeBytes, f.fileHash, isJingleFlag, loudnessGain, now)
		if err != nil {
			_ = os.Remove(f.tempPath)
			writeError(w, http.StatusInternalServerError, "Failed to save track metadata: "+err.Error())
			return
		}
		newID, _ := res.LastInsertId()
		fhCopy := f.fileHash
		created = append(created, scheduler.Track{
			ID:           newID,
			Filename:     f.filename,
			OriginalName: f.originalName,
			Title:        meta.Title,
			Artist:       meta.Artist,
			Album:        meta.Album,
			DurationMs:   meta.DurationMs,
			MimeType:     mimeType,
			SizeBytes:    f.sizeBytes,
			FileHash:     &fhCopy,
			IsJingle:     isJingleFlag,
			LoudnessGain: loudnessGain,
			CreatedAt:    now,
		})
	}

	if len(created) == 0 && len(duplicates) > 0 {
		names := make([]string, len(duplicates))
		for i, d := range duplicates {
			names[i] = `"` + d.FileName + `"`
		}
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":      fmt.Sprintf("Duplicate song upload blocked: %s already exists in the library.", strings.Join(names, ", ")),
			"tracks":     []scheduler.Track{},
			"duplicates": duplicates,
		})
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"tracks":     created,
		"duplicates": duplicates,
	})
}

func (s *Server) handleAdminPatchTrack(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid track id")
		return
	}

	var curTitle, curArtist, curAlbum string
	var curDur int64
	var curJingle int
	err = s.DB.QueryRow(
		"SELECT title, artist, album, duration_ms, is_jingle FROM tracks WHERE id = ?", id,
	).Scan(&curTitle, &curArtist, &curAlbum, &curDur, &curJingle)
	if err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Track not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var body struct {
		Title      *string  `json:"title"`
		Artist     *string  `json:"artist"`
		Album      *string  `json:"album"`
		DurationMs *float64 `json:"duration_ms"`
		IsJingle   *bool    `json:"is_jingle"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}

	nextTitle := curTitle
	if body.Title != nil && strings.TrimSpace(*body.Title) != "" {
		nextTitle = strings.TrimSpace(*body.Title)
	}
	nextArtist := curArtist
	if body.Artist != nil {
		a := strings.TrimSpace(*body.Artist)
		if a == "" {
			a = "Unknown Artist"
		}
		nextArtist = a
	}
	nextAlbum := curAlbum
	if body.Album != nil {
		nextAlbum = strings.TrimSpace(*body.Album)
	}
	nextDur := curDur
	if body.DurationMs != nil && *body.DurationMs > 0 {
		nextDur = int64(math.Round(*body.DurationMs))
	}
	nextJingle := curJingle
	if body.IsJingle != nil {
		if *body.IsJingle {
			nextJingle = 1
		} else {
			nextJingle = 0
		}
	}

	if _, err := s.DB.Exec(
		"UPDATE tracks SET title = ?, artist = ?, album = ?, duration_ms = ?, is_jingle = ? WHERE id = ?",
		nextTitle, nextArtist, nextAlbum, nextDur, nextJingle, id,
	); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var updated scheduler.Track
	var fh sql.NullString
	_ = s.DB.QueryRow(`
		SELECT id, filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, file_hash, is_jingle, likes_count, play_count, COALESCE(loudness_gain, 1.0), created_at
		FROM tracks WHERE id = ?
	`, id).Scan(
		&updated.ID, &updated.Filename, &updated.OriginalName, &updated.Title, &updated.Artist, &updated.Album,
		&updated.DurationMs, &updated.MimeType, &updated.SizeBytes, &fh, &updated.IsJingle, &updated.LikesCount, &updated.PlayCount, &updated.LoudnessGain, &updated.CreatedAt,
	)
	if fh.Valid {
		v := fh.String
		updated.FileHash = &v
	}

	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusOK, map[string]any{"track": updated})
}

func (s *Server) handleAdminDeleteTrack(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid track id")
		return
	}
	var filename string
	err = s.DB.QueryRow("SELECT filename FROM tracks WHERE id = ?", id).Scan(&filename)
	if err == sql.ErrNoRows {
		writeError(w, http.StatusNotFound, "Track not found")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	_, _ = s.DB.Exec("DELETE FROM tracks WHERE id = ?", id)
	_ = os.Remove(filepath.Join(s.UploadsDir, filepath.Base(filename)))
	s.Broadcaster.NotifyAdminChange()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminClearDuplicateLogs(w http.ResponseWriter, _ *http.Request, _ *auth.AdminUser) {
	_, _ = s.DB.Exec("DELETE FROM duplicate_upload_logs")
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminDismissDuplicateLog(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	logID, _ := strconv.ParseInt(r.PathValue("logId"), 10, 64)
	_, _ = s.DB.Exec("DELETE FROM duplicate_upload_logs WHERE id = ?", logID)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminAnnounceTrack(w http.ResponseWriter, r *http.Request, _ *auth.AdminUser) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "Invalid track id")
		return
	}
	var title, artist string
	var durMs int64
	err = s.DB.QueryRow("SELECT title, artist, duration_ms FROM tracks WHERE id = ?", id).Scan(&title, &artist, &durMs)
	if err != nil || durMs <= 0 {
		writeError(w, http.StatusNotFound, "Track not found")
		return
	}

	var body struct {
		Mode string `json:"mode"`
	}
	_ = decodeJSONBody(r, &body)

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

	endsAtMs := playAtMs + durMs
	res, err := s.DB.Exec(`
		INSERT INTO song_requests (
			listener_name, track_id, requested_title, requested_artist,
			dedication_note, status, play_at_ms, ends_at_ms, created_at, updated_at
		) VALUES ('Studio DJ', ?, ?, ?, 'Live Studio Announcement', 'queued', ?, ?, ?, ?)
	`, id, title, artist, playAtMs, endsAtMs, now, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	newID, _ := res.LastInsertId()
	changeMode := "skip"
	if body.Mode != "immediate" {
		changeMode = "flush"
	}
	s.Broadcaster.NotifyAdminChangeWithMode(changeMode)
	writeJSON(w, http.StatusCreated, map[string]any{
		"id":       newID,
		"playAtMs": playAtMs,
		"endsAtMs": endsAtMs,
	})
}
