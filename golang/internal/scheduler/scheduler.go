package scheduler

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

type Track struct {
	ID            int64   `json:"id"`
	Filename      string  `json:"filename"`
	OriginalName  string  `json:"original_name"`
	Title         string  `json:"title"`
	Artist        string  `json:"artist"`
	Album         string  `json:"album"`
	DurationMs    int64   `json:"duration_ms"`
	MimeType      string  `json:"mime_type"`
	SizeBytes     int64   `json:"size_bytes"`
	FileHash      *string `json:"file_hash,omitempty"`
	IsJingle      int     `json:"is_jingle"`
	LikesCount    int64   `json:"likes_count"`
	PlayCount     int64   `json:"play_count"`
	LoudnessGain  float64 `json:"loudness_gain"`
	CreatedAt     int64   `json:"created_at"`
	PlaylistCount int     `json:"playlist_count,omitempty"`
	IsDuplicate   bool    `json:"is_duplicate,omitempty"`
	EntryID       int64   `json:"entry_id,omitempty"`
	Position      int     `json:"position,omitempty"`

	isJingleItem bool
	jingleRole   string
}

type Schedule struct {
	ID           int64   `json:"id"`
	PlaylistID   int64   `json:"playlist_id"`
	ScheduleType string  `json:"schedule_type"`
	SpecificDate *string `json:"specific_date"`
	DaysOfWeek   []int   `json:"days_of_week"`
	StartTime    string  `json:"start_time"`
	EndTime      *string `json:"end_time"`
	Enabled      int     `json:"enabled"`
	CreatedAt    int64   `json:"created_at"`
}

type Playlist struct {
	ID              int64      `json:"id"`
	Name            string     `json:"name"`
	Description     string     `json:"description"`
	PlayMode        string     `json:"play_mode"`
	IsFallback      int        `json:"is_fallback"`
	IsActive        int        `json:"is_active"`
	IntroJingleID   *int64     `json:"intro_jingle_id"`
	JingleEveryN    int        `json:"jingle_every_n"`
	Shuffle         int        `json:"shuffle"`
	CreatedAt       int64      `json:"created_at"`
	UpdatedAt       int64      `json:"updated_at"`
	Tracks          []Track    `json:"tracks"`
	IntroJingle     *Track     `json:"introJingle,omitempty"`
	TotalDurationMs int64      `json:"totalDurationMs"`
	Schedules       []Schedule `json:"schedules"`
}

type RequestInfo struct {
	ID             int64  `json:"id"`
	ListenerName   string `json:"listenerName"`
	DedicationNote string `json:"dedicationNote"`
	PlayAtMs       int64  `json:"playAtMs"`
	EndsAtMs       int64  `json:"endsAtMs"`
}

type PlaylistSummary struct {
	ID              *int64 `json:"id"`
	Name            string `json:"name"`
	Description     string `json:"description"`
	PlayMode        string `json:"playMode"`
	IsFallback      bool   `json:"isFallback"`
	Shuffle         bool   `json:"shuffle"`
	TotalDurationMs int64  `json:"totalDurationMs"`
	TrackCount      int    `json:"trackCount"`
}

type ScheduleSummary struct {
	ID           int64   `json:"id"`
	ScheduleType string  `json:"scheduleType"`
	SpecificDate *string `json:"specificDate"`
	DaysOfWeek   []int   `json:"daysOfWeek"`
	StartTime    string  `json:"startTime"`
	EndTime      *string `json:"endTime"`
	SlotStartMs  int64   `json:"slotStartMs"`
	SlotEndMs    int64   `json:"slotEndMs"`
}

type TrackInfo struct {
	ID         int64   `json:"id"`
	Title      string  `json:"title"`
	Artist     string  `json:"artist"`
	Album      string  `json:"album"`
	DurationMs int64   `json:"durationMs"`
	MimeType   string  `json:"mimeType"`
	StreamUrl  string  `json:"streamUrl"`
	IsJingle     bool    `json:"isJingle"`
	JingleRole   *string `json:"jingleRole"`
	LikesCount   int64   `json:"likesCount"`
	LoudnessGain float64 `json:"loudnessGain"`
}

type PlaybackInfo struct {
	TrackIndex        int   `json:"trackIndex"`
	TotalTracks       int   `json:"totalTracks"`
	TrackOffsetMs     int64 `json:"trackOffsetMs"`
	TrackStartedAtMs  int64 `json:"trackStartedAtMs"`
	TrackEndsAtMs     int64 `json:"trackEndsAtMs"`
	CycleNumber       int64 `json:"cycleNumber"`
	PlaylistElapsedMs int64 `json:"playlistElapsedMs"`
}

type UpNextItem struct {
	ID           int64   `json:"id"`
	Title        string  `json:"title"`
	Artist       string  `json:"artist"`
	DurationMs   int64   `json:"durationMs"`
	IsJingle     bool    `json:"isJingle"`
	JingleRole   *string `json:"jingleRole"`
	IsRequest    bool    `json:"isRequest"`
	ListenerName *string `json:"listenerName"`
}

type NextBroadcastInfo struct {
	StartMs      int64  `json:"startMs"`
	PlaylistID   int64  `json:"playlistId"`
	PlaylistName string `json:"playlistName"`
	PlayMode     string `json:"playMode"`
	ScheduleType string `json:"scheduleType"`
}

type BroadcastState struct {
	OnAir            bool               `json:"onAir"`
	ServerTimeMs     int64              `json:"serverTimeMs"`
	ServerTimeIso    string             `json:"serverTimeIso"`
	IsFallback       bool               `json:"isFallback,omitempty"`
	IsRequest        bool               `json:"isRequest,omitempty"`
	Request          *RequestInfo       `json:"request,omitempty"`
	Playlist         *PlaylistSummary   `json:"playlist,omitempty"`
	Schedule         *ScheduleSummary   `json:"schedule,omitempty"`
	Track            *TrackInfo         `json:"track,omitempty"`
	Playback         *PlaybackInfo      `json:"playback,omitempty"`
	UpNext           []UpNextItem       `json:"upNext,omitempty"`
	NextBroadcast    *NextBroadcastInfo `json:"nextBroadcast"`
	NextTransitionMs *int64             `json:"nextTransitionMs"`
}

type UpcomingOccurrence struct {
	DateStr           string  `json:"dateStr"`
	StartMs           int64   `json:"startMs"`
	EndMs             int64   `json:"endMs"`
	IsCurrentlyActive bool    `json:"isCurrentlyActive"`
	PlaylistID        int64   `json:"playlistId"`
	PlaylistName      string  `json:"playlistName"`
	Description       string  `json:"description"`
	PlayMode          string  `json:"playMode"`
	TrackCount        int     `json:"trackCount"`
	TotalDurationMs   int64   `json:"totalDurationMs"`
	ScheduleID        int64   `json:"scheduleId"`
	ScheduleType      string  `json:"scheduleType"`
	StartTime         string  `json:"startTime"`
	EndTime           *string `json:"endTime"`
	DaysOfWeek        []int   `json:"daysOfWeek"`
	SpecificDate      *string `json:"specificDate"`
}

type ConflictSide struct {
	PlaylistID   int64   `json:"playlistId"`
	PlaylistName string  `json:"playlistName"`
	ScheduleType string  `json:"scheduleType"`
	StartTime    string  `json:"startTime"`
	EndTime      *string `json:"endTime"`
}

type ScheduleConflict struct {
	DateStr        string       `json:"dateStr"`
	OverlapStartMs int64        `json:"overlapStartMs"`
	OverlapEndMs   int64        `json:"overlapEndMs"`
	First          ConflictSide `json:"first"`
	Second         ConflictSide `json:"second"`
}

func FormatLocalDate(t time.Time) string {
	return t.Local().Format("2006-01-02")
}

func ParseTimeToMinutes(hhmm string) int {
	parts := strings.Split(hhmm, ":")
	if len(parts) != 2 {
		return 0
	}
	h, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil {
		return 0
	}
	return h*60 + m
}

func LocalDateAtTime(dateStr, hhmm string) int64 {
	partsD := strings.Split(dateStr, "-")
	if len(partsD) != 3 {
		return 0
	}
	y, _ := strconv.Atoi(partsD[0])
	m, _ := strconv.Atoi(partsD[1])
	d, _ := strconv.Atoi(partsD[2])

	hh, mm := 0, 0
	if hhmm != "" {
		partsT := strings.Split(hhmm, ":")
		if len(partsT) == 2 {
			hh, _ = strconv.Atoi(partsT[0])
			mm, _ = strconv.Atoi(partsT[1])
		}
	}
	dt := time.Date(y, time.Month(m), d, hh, mm, 0, 0, time.Local)
	return dt.UnixMilli()
}

func AddDaysToDateStr(dateStr string, deltaDays int) string {
	partsD := strings.Split(dateStr, "-")
	if len(partsD) != 3 {
		return dateStr
	}
	y, _ := strconv.Atoi(partsD[0])
	m, _ := strconv.Atoi(partsD[1])
	d, _ := strconv.Atoi(partsD[2])
	dt := time.Date(y, time.Month(m), d+deltaDays, 12, 0, 0, 0, time.Local)
	return FormatLocalDate(dt)
}

func parseDaysOfWeek(raw sql.NullString) []int {
	if !raw.Valid || raw.String == "" {
		return []int{}
	}
	var parsed []int
	if err := json.Unmarshal([]byte(raw.String), &parsed); err != nil {
		return []int{}
	}
	out := make([]int, 0, len(parsed))
	for _, n := range parsed {
		if n >= 0 && n <= 6 {
			out = append(out, n)
		}
	}
	return out
}

func queryTrackByID(conn *sql.DB, id int64) (*Track, error) {
	var t Track
	var fh sql.NullString
	err := conn.QueryRow(`
		SELECT id, filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, file_hash, is_jingle, likes_count, play_count, COALESCE(loudness_gain, 1.0), created_at
		FROM tracks WHERE id = ?
	`, id).Scan(
		&t.ID, &t.Filename, &t.OriginalName, &t.Title, &t.Artist, &t.Album,
		&t.DurationMs, &t.MimeType, &t.SizeBytes, &fh, &t.IsJingle, &t.LikesCount, &t.PlayCount, &t.LoudnessGain, &t.CreatedAt,
	)
	if err != nil {
		return nil, err
	}
	if fh.Valid {
		s := fh.String
		t.FileHash = &s
	}
	return &t, nil
}

func LoadPlaylistsWithDetails(conn *sql.DB) ([]Playlist, error) {
	rows, err := conn.Query(`
		SELECT id, name, description, play_mode, is_fallback, is_active, intro_jingle_id, jingle_every_n, shuffle, created_at, updated_at
		FROM playlists
		ORDER BY is_fallback ASC, id DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var playlists []Playlist
	for rows.Next() {
		var p Playlist
		var introID sql.NullInt64
		if err := rows.Scan(
			&p.ID, &p.Name, &p.Description, &p.PlayMode, &p.IsFallback, &p.IsActive,
			&introID, &p.JingleEveryN, &p.Shuffle, &p.CreatedAt, &p.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if introID.Valid {
			v := introID.Int64
			p.IntroJingleID = &v
		}
		p.Tracks = []Track{}
		p.Schedules = []Schedule{}
		playlists = append(playlists, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	jingleCfg := loadJingleSettings(conn)
	for i := range playlists {
		p := &playlists[i]

		tRows, err := conn.Query(`
			SELECT pt.id AS entry_id, pt.position,
			       t.id, t.filename, t.original_name, t.title, t.artist, t.album,
			       t.duration_ms, t.mime_type, t.size_bytes, t.file_hash, t.is_jingle, t.likes_count, t.play_count, COALESCE(t.loudness_gain, 1.0), t.created_at
			FROM playlist_tracks pt
			JOIN tracks t ON t.id = pt.track_id
			WHERE pt.playlist_id = ?
			ORDER BY pt.position ASC, pt.id ASC
		`, p.ID)
		if err != nil {
			return nil, err
		}
		for tRows.Next() {
			var t Track
			var fh sql.NullString
			if err := tRows.Scan(
				&t.EntryID, &t.Position,
				&t.ID, &t.Filename, &t.OriginalName, &t.Title, &t.Artist, &t.Album,
				&t.DurationMs, &t.MimeType, &t.SizeBytes, &fh, &t.IsJingle, &t.LikesCount, &t.PlayCount, &t.LoudnessGain, &t.CreatedAt,
			); err != nil {
				tRows.Close()
				return nil, err
			}
			if fh.Valid {
				s := fh.String
				t.FileHash = &s
			}
			p.Tracks = append(p.Tracks, t)
		}
		tRows.Close()

		if p.IntroJingleID != nil {
			if j, err := queryTrackByID(conn, *p.IntroJingleID); err == nil {
				p.IntroJingle = j
			}
		}

		var baseDur int64
		var playableCount int
		for _, t := range p.Tracks {
			if t.DurationMs > 0 {
				baseDur += t.DurationMs
				playableCount++
			}
		}
		var introDur int64
		if p.IntroJingle != nil && p.IntroJingle.DurationMs > 0 {
			introDur = p.IntroJingle.DurationMs
		}
		var bumperDur int64
		everyN := p.JingleEveryN
		if everyN <= 0 {
			everyN = jingleCfg.globalInterval
		}
		var bumper *Track
		if jingleCfg.defaultJingle != nil && jingleCfg.defaultJingle.DurationMs > 0 {
			bumper = jingleCfg.defaultJingle
		} else if p.IntroJingle != nil && p.IntroJingle.DurationMs > 0 {
			bumper = p.IntroJingle
		}
		if everyN > 0 && bumper != nil && playableCount > 0 {
			maxIdx := playableCount
			if p.PlayMode == "once" {
				maxIdx = playableCount - 1
			}
			bumperDur = int64(maxIdx/everyN) * bumper.DurationMs
		}
		if baseDur > 0 {
			p.TotalDurationMs = baseDur + introDur + bumperDur
		}

		sRows, err := conn.Query(`
			SELECT id, playlist_id, schedule_type, specific_date, days_of_week, start_time, end_time, enabled, created_at
			FROM schedules
			WHERE playlist_id = ?
			ORDER BY id ASC
		`, p.ID)
		if err != nil {
			return nil, err
		}
		for sRows.Next() {
			var s Schedule
			var specDate, daysRaw, endTime sql.NullString
			if err := sRows.Scan(
				&s.ID, &s.PlaylistID, &s.ScheduleType, &specDate, &daysRaw,
				&s.StartTime, &endTime, &s.Enabled, &s.CreatedAt,
			); err != nil {
				sRows.Close()
				return nil, err
			}
			if specDate.Valid {
				v := specDate.String
				s.SpecificDate = &v
			}
			if endTime.Valid {
				v := endTime.String
				s.EndTime = &v
			}
			s.DaysOfWeek = parseDaysOfWeek(daysRaw)
			p.Schedules = append(p.Schedules, s)
		}
		sRows.Close()
	}

	return playlists, nil
}

func scheduleMatchesDateStr(s Schedule, dateStr string) bool {
	switch s.ScheduleType {
	case "date":
		return s.SpecificDate != nil && *s.SpecificDate == dateStr
	case "daily":
		return true
	case "weekly":
		parts := strings.Split(dateStr, "-")
		if len(parts) != 3 {
			return false
		}
		y, _ := strconv.Atoi(parts[0])
		m, _ := strconv.Atoi(parts[1])
		d, _ := strconv.Atoi(parts[2])
		dow := int(time.Date(y, time.Month(m), d, 12, 0, 0, 0, time.Local).Weekday())
		for _, day := range s.DaysOfWeek {
			if day == dow {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func ComputeSlotWindow(s Schedule, anchorDateStr string, p Playlist) (int64, int64) {
	startMs := LocalDateAtTime(anchorDateStr, s.StartTime)
	startMin := ParseTimeToMinutes(s.StartTime)
	var endMs int64

	if s.EndTime != nil && *s.EndTime != "" {
		endMin := ParseTimeToMinutes(*s.EndTime)
		if endMin > startMin {
			endMs = LocalDateAtTime(anchorDateStr, *s.EndTime)
		} else if endMin < startMin {
			endMs = LocalDateAtTime(AddDaysToDateStr(anchorDateStr, 1), *s.EndTime)
		} else {
			endMs = startMs + 24*60*60*1000
		}
	} else if p.PlayMode == "once" {
		endMs = startMs + p.TotalDurationMs
	} else {
		endMs = LocalDateAtTime(AddDaysToDateStr(anchorDateStr, 1), "00:00")
	}
	return startMs, endMs
}

func priorityRank(scheduleType string) int {
	switch scheduleType {
	case "date":
		return 3
	case "weekly":
		return 2
	case "daily":
		return 1
	default:
		return 0
	}
}

type jingleConfig struct {
	defaultJingle  *Track
	globalInterval int
}

func loadJingleSettings(conn *sql.DB) jingleConfig {
	var cfg jingleConfig
	rows, err := conn.Query("SELECT key, value FROM station_settings WHERE key IN ('default_jingle_id', 'jingle_interval_tracks')")
	if err != nil {
		return cfg
	}
	defer rows.Close()

	var defaultID int64
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			continue
		}
		if k == "default_jingle_id" {
			defaultID, _ = strconv.ParseInt(v, 10, 64)
		} else if k == "jingle_interval_tracks" {
			n, _ := strconv.Atoi(v)
			if n > 0 {
				cfg.globalInterval = n
			}
		}
	}
	if defaultID > 0 {
		if j, err := queryTrackByID(conn, defaultID); err == nil {
			cfg.defaultJingle = j
		}
	}
	return cfg
}

func SeededShuffle(items []Track, seedInt uint32) []Track {
	copyItems := make([]Track, len(items))
	copy(copyItems, items)
	s := seedInt
	if s == 0 {
		s = 1
	}
	for i := len(copyItems) - 1; i > 0; i-- {
		s = uint32(1664525)*s + uint32(1013904223)
		j := int(s % uint32(i+1))
		copyItems[i], copyItems[j] = copyItems[j], copyItems[i]
	}
	return copyItems
}

func computeCycleSeed(playlistID, slotStartMs, cycleNumber int64) uint32 {
	pid := playlistID
	if pid == 0 {
		pid = 1
	}
	c := cycleNumber
	if c == 0 {
		c = 1
	}
	a := uint32(pid) * uint32(2654435761)
	b := uint32(slotStartMs / 1000)
	cv := uint32(c) * uint32(374761393)
	res := a ^ b ^ cv
	if res == 0 {
		return 1
	}
	return res
}

func buildPlaylistCycleSequence(p Playlist, cfg jingleConfig, slotStartMs, cycleNumber int64) (*Track, []Track) {
	var playable []Track
	for _, t := range p.Tracks {
		if t.DurationMs > 0 {
			playable = append(playable, t)
		}
	}
	if len(playable) == 0 {
		return nil, nil
	}

	if p.Shuffle != 0 && len(playable) > 1 {
		playable = SeededShuffle(playable, computeCycleSeed(p.ID, slotStartMs, cycleNumber))
	}

	var intro *Track
	if p.IntroJingle != nil && p.IntroJingle.DurationMs > 0 {
		copyIntro := *p.IntroJingle
		copyIntro.isJingleItem = true
		copyIntro.jingleRole = "Show Intro"
		intro = &copyIntro
	}

	everyN := p.JingleEveryN
	if everyN <= 0 {
		everyN = cfg.globalInterval
	}

	var bumper *Track
	if cfg.defaultJingle != nil && cfg.defaultJingle.DurationMs > 0 {
		bumper = cfg.defaultJingle
	} else if p.IntroJingle != nil && p.IntroJingle.DurationMs > 0 {
		bumper = p.IntroJingle
	}

	var cycle []Track
	for i, t := range playable {
		item := t
		item.isJingleItem = t.IsJingle != 0
		if item.isJingleItem {
			item.jingleRole = "Station Jingle"
		}
		cycle = append(cycle, item)

		isLast := i == len(playable)-1
		if everyN > 0 && bumper != nil && (i+1)%everyN == 0 && !(p.PlayMode == "once" && isLast) {
			bItem := *bumper
			bItem.isJingleItem = true
			bItem.jingleRole = "Station ID"
			cycle = append(cycle, bItem)
		}
	}
	return intro, cycle
}

type resolvedTrack struct {
	track             Track
	trackIndex        int
	totalTracks       int
	trackOffsetMs     int64
	trackEndsAtMs     int64
	cycleNumber       int64
	totalDurationMs   int64
	playlistElapsedMs int64
	sequence          []Track
	nextCycleSequence []Track
	sequenceIndex     int
	isJingle          bool
	jingleRole        string
}

func resolveTrackAtElapsed(p Playlist, elapsedMs, nowMs int64, cfg jingleConfig, slotStartMs int64) *resolvedTrack {
	intro, baseCycle := buildPlaylistCycleSequence(p, cfg, slotStartMs, 1)
	if len(baseCycle) == 0 {
		return nil
	}

	var introDur int64
	if intro != nil {
		introDur = intro.DurationMs
	}
	var cycleDur int64
	for _, t := range baseCycle {
		cycleDur += t.DurationMs
	}
	if cycleDur <= 0 {
		return nil
	}

	totalOnceDur := introDur + cycleDur
	if p.PlayMode == "once" && elapsedMs >= totalOnceDur {
		return nil
	}

	if intro != nil && elapsedMs < introDur {
		seq := make([]Track, 0, len(baseCycle)+1)
		seq = append(seq, *intro)
		seq = append(seq, baseCycle...)
		var nextCyc []Track
		if p.PlayMode == "loop" {
			_, nextCyc = buildPlaylistCycleSequence(p, cfg, slotStartMs, 2)
		}
		return &resolvedTrack{
			track:             *intro,
			trackIndex:        0,
			totalTracks:       len(baseCycle) + 1,
			trackOffsetMs:     elapsedMs,
			trackEndsAtMs:     nowMs + (introDur - elapsedMs),
			cycleNumber:       1,
			totalDurationMs:   totalOnceDur,
			playlistElapsedMs: elapsedMs,
			sequence:          seq,
			nextCycleSequence: nextCyc,
			sequenceIndex:     0,
			isJingle:          true,
			jingleRole:        intro.jingleRole,
		}
	}

	bodyElapsed := elapsedMs - introDur
	if bodyElapsed < 0 {
		bodyElapsed = 0
	}
	effectiveElapsed := bodyElapsed
	cycleNum := int64(1)
	if p.PlayMode == "loop" {
		effectiveElapsed = ((bodyElapsed % cycleDur) + cycleDur) % cycleDur
		cycleNum = (bodyElapsed / cycleDur) + 1
	}

	cycle := baseCycle
	if cycleNum > 1 && p.Shuffle != 0 {
		_, cycle = buildPlaylistCycleSequence(p, cfg, slotStartMs, cycleNum)
	}
	var nextCyc []Track
	if p.PlayMode == "loop" {
		if p.Shuffle != 0 {
			_, nextCyc = buildPlaylistCycleSequence(p, cfg, slotStartMs, cycleNum+1)
		} else {
			nextCyc = baseCycle
		}
	}

	var acc int64
	for i, t := range cycle {
		dur := t.DurationMs
		if effectiveElapsed < acc+dur {
			offset := effectiveElapsed - acc
			totalDur := cycleDur
			if p.PlayMode == "once" {
				totalDur = totalOnceDur
			}
			return &resolvedTrack{
				track:             t,
				trackIndex:        i,
				totalTracks:       len(cycle),
				trackOffsetMs:     offset,
				trackEndsAtMs:     nowMs + (dur - offset),
				cycleNumber:       cycleNum,
				totalDurationMs:   totalDur,
				playlistElapsedMs: effectiveElapsed,
				sequence:          cycle,
				nextCycleSequence: nextCyc,
				sequenceIndex:     i,
				isJingle:          t.isJingleItem,
				jingleRole:        t.jingleRole,
			}
		}
		acc += dur
	}
	return nil
}

type nextSlotInfo struct {
	startMs  int64
	playlist Playlist
	schedule Schedule
	dateStr  string
}

func getNextScheduledSlotStart(playlists []Playlist, nowMs int64, horizonHours int) *nextSlotInfo {
	nowDate := time.UnixMilli(nowMs).Local()
	todayStr := FormatLocalDate(nowDate)
	daysToCheck := (horizonHours / 24) + 2

	var earliest *nextSlotInfo
	for _, p := range playlists {
		if p.IsActive == 0 || p.TotalDurationMs <= 0 {
			continue
		}
		for _, s := range p.Schedules {
			if s.Enabled == 0 {
				continue
			}
			for d := 0; d < daysToCheck; d++ {
				candDate := AddDaysToDateStr(todayStr, d)
				if !scheduleMatchesDateStr(s, candDate) {
					continue
				}
				startMs, _ := ComputeSlotWindow(s, candDate, p)
				if startMs > nowMs && (earliest == nil || startMs < earliest.startMs) {
					earliest = &nextSlotInfo{
						startMs:  startMs,
						playlist: p,
						schedule: s,
						dateStr:  candDate,
					}
				}
			}
		}
	}
	return earliest
}

type queuedReqRow struct {
	id             int64
	listenerName   string
	trackID        int64
	dedicationNote string
	playAtMs       int64
	endsAtMs       int64
	trackTitle     string
	trackArtist    string
	trackAlbum     string
	trackDurMs     int64
	trackMimeType  string
	trackLikes     int64
	trackLoudness  float64
}

func ResolveBroadcastState(conn *sql.DB, nowMs int64) (BroadcastState, error) {
	playlists, err := LoadPlaylistsWithDetails(conn)
	if err != nil {
		return BroadcastState{}, err
	}
	jingleCfg := loadJingleSettings(conn)
	nowDate := time.UnixMilli(nowMs).Local()
	todayStr := FormatLocalDate(nowDate)
	yesterdayStr := AddDaysToDateStr(todayStr, -1)

	var queuedReqs []queuedReqRow
	qRows, err := conn.Query(`
		SELECT sr.id, sr.listener_name, sr.track_id, sr.dedication_note, sr.play_at_ms, sr.ends_at_ms,
		       t.title, t.artist, t.album, t.duration_ms, t.mime_type, t.likes_count, COALESCE(t.loudness_gain, 1.0)
		FROM song_requests sr
		JOIN tracks t ON t.id = sr.track_id
		WHERE sr.status = 'queued' AND sr.play_at_ms IS NOT NULL AND sr.ends_at_ms IS NOT NULL
		ORDER BY sr.play_at_ms ASC, sr.id ASC
	`)
	if err == nil {
		for qRows.Next() {
			var r queuedReqRow
			if err := qRows.Scan(
				&r.id, &r.listenerName, &r.trackID, &r.dedicationNote, &r.playAtMs, &r.endsAtMs,
				&r.trackTitle, &r.trackArtist, &r.trackAlbum, &r.trackDurMs, &r.trackMimeType, &r.trackLikes, &r.trackLoudness,
			); err == nil {
				queuedReqs = append(queuedReqs, r)
			}
		}
		qRows.Close()
	}

	var activeReq *queuedReqRow
	var upcomingReqs []queuedReqRow
	for i := range queuedReqs {
		r := queuedReqs[i]
		if activeReq == nil && nowMs >= r.playAtMs && nowMs < r.endsAtMs {
			copyR := r
			activeReq = &copyR
		} else if r.playAtMs > nowMs {
			upcomingReqs = append(upcomingReqs, r)
		}
	}

	nextSlot := getNextScheduledSlotStart(playlists, nowMs, 72)
	var nextBroadcast *NextBroadcastInfo
	if nextSlot != nil {
		nextBroadcast = &NextBroadcastInfo{
			StartMs:      nextSlot.startMs,
			PlaylistID:   nextSlot.playlist.ID,
			PlaylistName: nextSlot.playlist.Name,
			PlayMode:     nextSlot.playlist.PlayMode,
			ScheduleType: nextSlot.schedule.ScheduleType,
		}
	}

	isoStr := time.UnixMilli(nowMs).UTC().Format(time.RFC3339Nano)

	if activeReq != nil {
		offset := nowMs - activeReq.playAtMs
		minNext := activeReq.endsAtMs
		if nextSlot != nil && nextSlot.startMs > nowMs && nextSlot.startMs < minNext {
			minNext = nextSlot.startMs
		}
		if len(upcomingReqs) > 0 && upcomingReqs[0].playAtMs < minNext {
			minNext = upcomingReqs[0].playAtMs
		}
		desc := fmt.Sprintf("Requested by %s", activeReq.listenerName)
		if activeReq.dedicationNote != "" {
			desc = fmt.Sprintf(`Dedicated by %s: "%s"`, activeReq.listenerName, activeReq.dedicationNote)
		}
		upNext := make([]UpNextItem, 0, 4)
		for i := 0; i < len(upcomingReqs) && i < 4; i++ {
			ur := upcomingReqs[i]
			ln := ur.listenerName
			upNext = append(upNext, UpNextItem{
				ID:           ur.trackID,
				Title:        ur.trackTitle,
				Artist:       ur.trackArtist,
				DurationMs:   ur.trackDurMs,
				IsRequest:    true,
				ListenerName: &ln,
			})
		}

		return BroadcastState{
			OnAir:         true,
			ServerTimeMs:  nowMs,
			ServerTimeIso: isoStr,
			IsFallback:    false,
			IsRequest:     true,
			Request: &RequestInfo{
				ID:             activeReq.id,
				ListenerName:   activeReq.listenerName,
				DedicationNote: activeReq.dedicationNote,
				PlayAtMs:       activeReq.playAtMs,
				EndsAtMs:       activeReq.endsAtMs,
			},
			Playlist: &PlaylistSummary{
				ID:              nil,
				Name:            "Listener Song Request",
				Description:     desc,
				PlayMode:        "once",
				IsFallback:      false,
				TotalDurationMs: activeReq.trackDurMs,
				TrackCount:      1,
			},
			Track: &TrackInfo{
				ID:         activeReq.trackID,
				Title:      activeReq.trackTitle,
				Artist:     activeReq.trackArtist,
				Album:      activeReq.trackAlbum,
				DurationMs: activeReq.trackDurMs,
				MimeType:     activeReq.trackMimeType,
				StreamUrl:    fmt.Sprintf("/api/tracks/%d/stream", activeReq.trackID),
				LikesCount:   activeReq.trackLikes,
				LoudnessGain: activeReq.trackLoudness,
			},
			Playback: &PlaybackInfo{
				TrackIndex:        0,
				TotalTracks:       1,
				TrackOffsetMs:     offset,
				TrackStartedAtMs:  activeReq.playAtMs,
				TrackEndsAtMs:     activeReq.endsAtMs,
				CycleNumber:       1,
				PlaylistElapsedMs: offset,
			},
			UpNext:           upNext,
			NextBroadcast:    nextBroadcast,
			NextTransitionMs: &minNext,
		}, nil
	}

	type candidate struct {
		rank       int
		startMs    int64
		endMs      int64
		hasEndMs   bool
		playlist   Playlist
		schedule   *Schedule
		resolved   *resolvedTrack
		isFallback bool
	}

	var candidates []candidate
	for _, p := range playlists {
		if p.IsActive == 0 || p.TotalDurationMs <= 0 {
			continue
		}
		for _, s := range p.Schedules {
			if s.Enabled == 0 {
				continue
			}
			for _, anchorDate := range []string{yesterdayStr, todayStr} {
				if !scheduleMatchesDateStr(s, anchorDate) {
					continue
				}
				startMs, endMs := ComputeSlotWindow(s, anchorDate, p)
				if nowMs >= startMs && nowMs < endMs {
					elapsed := nowMs - startMs
					res := resolveTrackAtElapsed(p, elapsed, nowMs, jingleCfg, startMs)
					if res != nil {
						sCopy := s
						candidates = append(candidates, candidate{
							rank:     priorityRank(s.ScheduleType),
							startMs:  startMs,
							endMs:    endMs,
							hasEndMs: true,
							playlist: p,
							schedule: &sCopy,
							resolved: res,
						})
					}
				}
			}
		}
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].rank != candidates[j].rank {
			return candidates[i].rank > candidates[j].rank
		}
		if candidates[i].startMs != candidates[j].startMs {
			return candidates[i].startMs > candidates[j].startMs
		}
		return candidates[i].playlist.ID > candidates[j].playlist.ID
	})

	var chosen *candidate
	if len(candidates) > 0 {
		chosen = &candidates[0]
	} else {
		for _, p := range playlists {
			if p.IsActive != 0 && p.IsFallback != 0 && p.TotalDurationMs > 0 {
				var anchorMs int64
				if p.PlayMode == "once" {
					anchorMs = p.UpdatedAt
				}
				elapsed := nowMs - anchorMs
				if elapsed < 0 {
					elapsed = 0
				}
				res := resolveTrackAtElapsed(p, elapsed, nowMs, jingleCfg, anchorMs)
				if res != nil {
					chosen = &candidate{
						startMs:    anchorMs,
						playlist:   p,
						resolved:   res,
						isFallback: true,
					}
					break
				}
			}
		}
	}

	if chosen == nil {
		var nextTrans *int64
		if nextSlot != nil {
			v := nextSlot.startMs
			nextTrans = &v
		}
		if len(upcomingReqs) > 0 && (nextTrans == nil || upcomingReqs[0].playAtMs < *nextTrans) {
			v := upcomingReqs[0].playAtMs
			nextTrans = &v
		}
		return BroadcastState{
			OnAir:            false,
			ServerTimeMs:     nowMs,
			ServerTimeIso:    isoStr,
			NextBroadcast:    nextBroadcast,
			NextTransitionMs: nextTrans,
		}, nil
	}

	res := chosen.resolved
	minNext := res.trackEndsAtMs
	if chosen.hasEndMs && chosen.endMs > nowMs && chosen.endMs < minNext {
		minNext = chosen.endMs
	}
	if chosen.playlist.PlayMode == "once" {
		onceEnd := chosen.startMs + res.totalDurationMs
		if onceEnd > nowMs && onceEnd < minNext {
			minNext = onceEnd
		}
	}
	if nextSlot != nil && nextSlot.startMs > nowMs && nextSlot.startMs < minNext {
		minNext = nextSlot.startMs
	}
	if len(upcomingReqs) > 0 && upcomingReqs[0].playAtMs < minNext {
		minNext = upcomingReqs[0].playAtMs
	}

	upNext := make([]UpNextItem, 0, 5)
	for i := 0; i < len(upcomingReqs) && i < 2; i++ {
		ur := upcomingReqs[i]
		ln := ur.listenerName
		upNext = append(upNext, UpNextItem{
			ID:           ur.trackID,
			Title:        ur.trackTitle,
			Artist:       ur.trackArtist,
			DurationMs:   ur.trackDurMs,
			IsRequest:    true,
			ListenerName: &ln,
		})
	}
	nextSeq := res.nextCycleSequence
	if len(nextSeq) == 0 {
		nextSeq = res.sequence
	}
	maxMore := 5 - len(upNext)
	if len(res.sequence)-1 < maxMore {
		maxMore = len(res.sequence) - 1
	}
	for off := 1; off <= maxMore; off++ {
		idx := res.sequenceIndex + off
		var item Track
		if idx < len(res.sequence) {
			item = res.sequence[idx]
		} else if chosen.playlist.PlayMode == "loop" && len(nextSeq) > 0 {
			item = nextSeq[(idx-len(res.sequence))%len(nextSeq)]
		} else {
			continue
		}
		var jRole *string
		if item.jingleRole != "" {
			r := item.jingleRole
			jRole = &r
		}
		upNext = append(upNext, UpNextItem{
			ID:         item.ID,
			Title:      item.Title,
			Artist:     item.Artist,
			DurationMs: item.DurationMs,
			IsJingle:   item.isJingleItem,
			JingleRole: jRole,
		})
	}

	pid := chosen.playlist.ID
	var schedSum *ScheduleSummary
	if chosen.schedule != nil {
		schedSum = &ScheduleSummary{
			ID:           chosen.schedule.ID,
			ScheduleType: chosen.schedule.ScheduleType,
			SpecificDate: chosen.schedule.SpecificDate,
			DaysOfWeek:   chosen.schedule.DaysOfWeek,
			StartTime:    chosen.schedule.StartTime,
			EndTime:      chosen.schedule.EndTime,
			SlotStartMs:  chosen.startMs,
			SlotEndMs:    chosen.endMs,
		}
	}

	var trackJRole *string
	if res.jingleRole != "" {
		r := res.jingleRole
		trackJRole = &r
	}

	return BroadcastState{
		OnAir:         true,
		ServerTimeMs:  nowMs,
		ServerTimeIso: isoStr,
		IsFallback:    chosen.isFallback,
		IsRequest:     false,
		Playlist: &PlaylistSummary{
			ID:              &pid,
			Name:            chosen.playlist.Name,
			Description:     chosen.playlist.Description,
			PlayMode:        chosen.playlist.PlayMode,
			IsFallback:      chosen.playlist.IsFallback != 0,
			Shuffle:         chosen.playlist.Shuffle != 0,
			TotalDurationMs: res.totalDurationMs,
			TrackCount:      res.totalTracks,
		},
		Schedule: schedSum,
		Track: &TrackInfo{
			ID:         res.track.ID,
			Title:      res.track.Title,
			Artist:     res.track.Artist,
			Album:      res.track.Album,
			DurationMs: res.track.DurationMs,
			MimeType:   res.track.MimeType,
			StreamUrl:  fmt.Sprintf("/api/tracks/%d/stream", res.track.ID),
			IsJingle:     res.isJingle,
			JingleRole:   trackJRole,
			LikesCount:   res.track.LikesCount,
			LoudnessGain: res.track.LoudnessGain,
		},
		Playback: &PlaybackInfo{
			TrackIndex:        res.trackIndex,
			TotalTracks:       res.totalTracks,
			TrackOffsetMs:     res.trackOffsetMs,
			TrackStartedAtMs:  nowMs - res.trackOffsetMs,
			TrackEndsAtMs:     res.trackEndsAtMs,
			CycleNumber:       res.cycleNumber,
			PlaylistElapsedMs: res.playlistElapsedMs,
		},
		UpNext:           upNext,
		NextBroadcast:    nextBroadcast,
		NextTransitionMs: &minNext,
	}, nil
}

func GetUpcomingScheduleOccurrences(conn *sql.DB, nowMs int64, daysAhead int) ([]UpcomingOccurrence, error) {
	playlists, err := LoadPlaylistsWithDetails(conn)
	if err != nil {
		return nil, err
	}
	todayStr := FormatLocalDate(time.UnixMilli(nowMs).Local())
	occurrences := []UpcomingOccurrence{}

	for d := -1; d < daysAhead; d++ {
		dateStr := AddDaysToDateStr(todayStr, d)
		for _, p := range playlists {
			if p.IsActive == 0 || p.TotalDurationMs <= 0 {
				continue
			}
			for _, s := range p.Schedules {
				if s.Enabled == 0 || !scheduleMatchesDateStr(s, dateStr) {
					continue
				}
				startMs, endMs := ComputeSlotWindow(s, dateStr, p)
				if endMs <= nowMs {
					continue
				}
				occurrences = append(occurrences, UpcomingOccurrence{
					DateStr:           dateStr,
					StartMs:           startMs,
					EndMs:             endMs,
					IsCurrentlyActive: nowMs >= startMs && nowMs < endMs,
					PlaylistID:        p.ID,
					PlaylistName:      p.Name,
					Description:       p.Description,
					PlayMode:          p.PlayMode,
					TrackCount:        len(p.Tracks),
					TotalDurationMs:   p.TotalDurationMs,
					ScheduleID:        s.ID,
					ScheduleType:      s.ScheduleType,
					StartTime:         s.StartTime,
					EndTime:           s.EndTime,
					DaysOfWeek:        s.DaysOfWeek,
					SpecificDate:      s.SpecificDate,
				})
			}
		}
	}

	sort.Slice(occurrences, func(i, j int) bool {
		if occurrences[i].StartMs != occurrences[j].StartMs {
			return occurrences[i].StartMs < occurrences[j].StartMs
		}
		return occurrences[i].PlaylistID > occurrences[j].PlaylistID
	})
	return occurrences, nil
}

func DetectScheduleConflicts(conn *sql.DB, daysAhead int) ([]ScheduleConflict, error) {
	occurrences, err := GetUpcomingScheduleOccurrences(conn, time.Now().UnixMilli(), daysAhead)
	if err != nil {
		return nil, err
	}
	conflicts := []ScheduleConflict{}
	for i := 0; i < len(occurrences); i++ {
		for j := i + 1; j < len(occurrences); j++ {
			a := occurrences[i]
			b := occurrences[j]
			if b.StartMs >= a.EndMs {
				break
			}
			if a.PlaylistID == b.PlaylistID {
				continue
			}
			if priorityRank(a.ScheduleType) == priorityRank(b.ScheduleType) {
				overlapStart := a.StartMs
				if b.StartMs > overlapStart {
					overlapStart = b.StartMs
				}
				overlapEnd := a.EndMs
				if b.EndMs < overlapEnd {
					overlapEnd = b.EndMs
				}
				conflicts = append(conflicts, ScheduleConflict{
					DateStr:        a.DateStr,
					OverlapStartMs: overlapStart,
					OverlapEndMs:   overlapEnd,
					First: ConflictSide{
						PlaylistID:   a.PlaylistID,
						PlaylistName: a.PlaylistName,
						ScheduleType: a.ScheduleType,
						StartTime:    a.StartTime,
						EndTime:      a.EndTime,
					},
					Second: ConflictSide{
						PlaylistID:   b.PlaylistID,
						PlaylistName: b.PlaylistName,
						ScheduleType: b.ScheduleType,
						StartTime:    b.StartTime,
						EndTime:      b.EndTime,
					},
				})
				if len(conflicts) >= 20 {
					return conflicts, nil
				}
			}
		}
	}
	return conflicts, nil
}
