package broadcaster

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"radio_for_all/internal/scheduler"
)

type FullState struct {
	scheduler.BroadcastState
	Station       map[string]any `json:"station"`
	ListenerCount int            `json:"listenerCount"`
	Reason        string         `json:"reason,omitempty"`
}

type cueEntry struct {
	state    scheduler.BroadcastState
	cueInMs  int64
	adminRev int64
	slotKey  string
	reqID    int64
}

type Broadcaster struct {
	db        *sql.DB
	mu        sync.RWMutex
	historyMu sync.Mutex
	clients   map[chan []byte]struct{}
	timer     *time.Timer
	lastSig   string
	stopped   bool

	liqHasCursor    bool
	liqCursorEndMs  int64
	liqResetPending bool
	liqFlushPending bool
	liqAdminRev     int64
	liqGen          uint64
	liqLiveAdminRev int64
	liqLiveCueSeq   int64
	liqLiveSlotKey  string
	liqCueSeq       int64
	liqCueOrder     []string
	liqPendingCues  map[string]cueEntry
	liqCuedReqIDs   map[int64]int64
	liqCuedOrder    []int64
	liqAiredReqIDs  map[int64]bool
	liqAiredOrder   []int64
	liqSkippedRev   map[string]int64
	liqSkippedOrder []string
	liqLiveState    *scheduler.BroadcastState
	liqDelayTimer   *time.Timer
	OnAdminChange   func()
}

func New(db *sql.DB) *Broadcaster {
	return &Broadcaster{
		db:             db,
		clients:        make(map[chan []byte]struct{}),
		liqPendingCues: make(map[string]cueEntry),
		liqCuedReqIDs:  make(map[int64]int64),
		liqAiredReqIDs: make(map[int64]bool),
		liqSkippedRev:  make(map[string]int64),
	}
}

func buildSlotKey(st scheduler.BroadcastState) string {
	if !st.OnAir {
		return "off"
	}
	if st.IsRequest {
		var rid int64
		if st.Request != nil {
			rid = st.Request.ID
		}
		return fmt.Sprintf("req:%d", rid)
	}
	var pid, sid, sm int64
	if st.Playlist != nil && st.Playlist.ID != nil {
		pid = *st.Playlist.ID
	}
	schLabel := "fallback"
	if st.Schedule != nil {
		sid = st.Schedule.ID
		sm = st.Schedule.SlotStartMs
		schLabel = strconv.FormatInt(sid, 10)
	}
	return fmt.Sprintf("pl:%d:sch:%s:st:%d", pid, schLabel, sm)
}

func (b *Broadcaster) GetStationSettings() map[string]any {
	settings := make(map[string]any)
	rows, err := b.db.Query("SELECT key, value FROM station_settings")
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var k, v string
			if err := rows.Scan(&k, &v); err == nil {
				settings[k] = v
			}
		}
	}
	if art, ok := settings["station_artwork"].(string); ok && art != "" {
		settings["artworkUrl"] = "/api/station/artwork?v=" + url.QueryEscape(art)
	} else {
		settings["artworkUrl"] = nil
	}
	if qrImg, ok := settings["donation_qr_image"].(string); ok && qrImg != "" {
		settings["donationQrUrl"] = "/api/station/donation-qr?v=" + url.QueryEscape(qrImg)
	} else if dLink, ok := settings["donation_link"].(string); ok && dLink != "" {
		settings["donationQrUrl"] = "/api/station/donation-qr?text=" + url.QueryEscape(dLink)
	} else {
		settings["donationQrUrl"] = nil
	}
	return settings
}

func (b *Broadcaster) settleFinishedRequests(nowMs int64) {
	var hasExpired int
	err := b.db.QueryRow(
		"SELECT 1 FROM song_requests WHERE status = 'queued' AND ends_at_ms IS NOT NULL AND ends_at_ms <= ? LIMIT 1",
		nowMs,
	).Scan(&hasExpired)
	if err == nil && hasExpired == 1 {
		_, _ = b.db.Exec(
			"UPDATE song_requests SET status = 'played', updated_at = ? WHERE status = 'queued' AND ends_at_ms IS NOT NULL AND ends_at_ms <= ?",
			nowMs, nowMs,
		)
	}
}

func (b *Broadcaster) BuildFullState(nowMs int64) FullState {
	b.settleFinishedRequests(nowMs)
	station := b.GetStationSettings()

	b.mu.RLock()
	count := len(b.clients)
	mode, _ := station["broadcast_mode"].(string)
	var liqSnap *scheduler.BroadcastState
	if mode == "icecast" && b.liqLiveState != nil && b.liqLiveState.OnAir && b.liqLiveState.Playback != nil && nowMs < b.liqLiveState.Playback.TrackEndsAtMs+20000 {
		copyState := *b.liqLiveState
		if copyState.Track != nil {
			trCopy := *copyState.Track
			copyState.Track = &trCopy
		}
		pbCopy := *copyState.Playback
		copyState.Playback = &pbCopy
		liqSnap = &copyState
	}
	b.mu.RUnlock()

	if liqSnap != nil {
		dur := liqSnap.Track.DurationMs
		offsetMs := nowMs - liqSnap.Playback.TrackStartedAtMs
		if offsetMs < 0 {
			offsetMs = 0
		}
		if dur > 0 && offsetMs > dur {
			offsetMs = dur
		}
		var dbLikes int64
		if err := b.db.QueryRow("SELECT likes_count FROM tracks WHERE id = ?", liqSnap.Track.ID).Scan(&dbLikes); err == nil {
			liqSnap.Track.LikesCount = dbLikes
		}
		liqSnap.ServerTimeMs = nowMs
		liqSnap.ServerTimeIso = time.UnixMilli(nowMs).UTC().Format(time.RFC3339Nano)
		liqSnap.Playback.TrackOffsetMs = offsetMs
		liqSnap.Playback.PlaylistElapsedMs = offsetMs
		return FullState{
			BroadcastState: *liqSnap,
			Station:        station,
			ListenerCount:  count,
		}
	}

	state, _ := scheduler.ResolveBroadcastState(b.db, nowMs)
	return FullState{
		BroadcastState: state,
		Station:        station,
		ListenerCount:  count,
	}
}

func (b *Broadcaster) GetNextLiquidsoapCue(nowMs int64) (scheduler.BroadcastState, string, int64, error) {
	b.settleFinishedRequests(nowMs)

	type qReq struct {
		id       int64
		playAtMs int64
	}
	var queuedRows []qReq
	if rows, err := b.db.Query(
		"SELECT id, play_at_ms FROM song_requests WHERE status = 'queued' AND play_at_ms IS NOT NULL ORDER BY play_at_ms ASC, id ASC",
	); err == nil {
		for rows.Next() {
			var qr qReq
			if err := rows.Scan(&qr.id, &qr.playAtMs); err == nil {
				queuedRows = append(queuedRows, qr)
			}
		}
		rows.Close()
	}

	b.mu.Lock()
	horizonMs := nowMs
	if b.liqLiveState != nil && b.liqLiveState.Playback != nil && b.liqLiveState.Playback.TrackEndsAtMs > horizonMs {
		horizonMs = b.liqLiveState.Playback.TrackEndsAtMs
	}
	if b.liqCursorEndMs > horizonMs {
		horizonMs = b.liqCursorEndMs
	}
	horizonMs += 15000

	var dueReq *qReq
	for i := range queuedRows {
		r := queuedRows[i]
		_, alreadyCued := b.liqCuedReqIDs[r.id]
		if !alreadyCued && !b.liqAiredReqIDs[r.id] && r.playAtMs <= horizonMs {
			dueReq = &r
			break
		}
	}

	targetMs := nowMs
	isFresh := true
	var cuedReqID int64
	if dueReq != nil {
		targetMs = dueReq.playAtMs
		if nowMs > targetMs {
			targetMs = nowMs
		}
		targetMs += 100
		cuedReqID = dueReq.id
		isFresh = false
	} else if b.liqHasCursor && !b.liqResetPending && nowMs <= b.liqCursorEndMs+30000 {
		targetMs = b.liqCursorEndMs + 500
		isFresh = false
	}
	b.mu.Unlock()

	state, err := scheduler.ResolveBroadcastState(b.db, targetMs)
	if err != nil {
		return scheduler.BroadcastState{}, "", 0, err
	}

	var cueInMs int64
	if isFresh && state.OnAir && state.Track != nil && state.Playback != nil {
		dur := state.Track.DurationMs
		if dur < 1000 {
			dur = 1000
		}
		offMs := state.Playback.TrackOffsetMs
		if offMs > 1500 {
			if dur-offMs < 3000 && state.Playback.TrackEndsAtMs > 0 {
				if nextSt, nextErr := scheduler.ResolveBroadcastState(b.db, state.Playback.TrackEndsAtMs+500); nextErr == nil {
					state = nextSt
				}
			} else {
				cueInMs = offMs
			}
		}
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	if !state.OnAir || state.Track == nil || state.Playback == nil {
		b.liqHasCursor = false
		b.liqCursorEndMs = 0
		b.liqResetPending = false
		return state, "", 0, nil
	}

	dur := state.Track.DurationMs
	if dur < 1000 {
		dur = 1000
	}
	endsAtMs := state.Playback.TrackEndsAtMs
	if endsAtMs <= targetMs {
		endsAtMs = targetMs + dur
	}
	b.liqCursorEndMs = endsAtMs
	b.liqHasCursor = true
	b.liqResetPending = false
	b.liqFlushPending = false

	b.liqCueSeq++
	if cuedReqID > 0 {
		if _, exists := b.liqCuedReqIDs[cuedReqID]; !exists {
			b.liqCuedOrder = append(b.liqCuedOrder, cuedReqID)
			if len(b.liqCuedOrder) > 50 {
				evict := b.liqCuedOrder[0]
				b.liqCuedOrder = b.liqCuedOrder[1:]
				delete(b.liqCuedReqIDs, evict)
			}
		}
		b.liqCuedReqIDs[cuedReqID] = b.liqCueSeq
	}
	cueID := fmt.Sprintf("%d-%d", nowMs, b.liqCueSeq)
	b.liqPendingCues[cueID] = cueEntry{
		state:    state,
		cueInMs:  cueInMs,
		adminRev: b.liqAdminRev,
		slotKey:  buildSlotKey(state),
		reqID:    cuedReqID,
	}
	b.liqCueOrder = append(b.liqCueOrder, cueID)
	if len(b.liqCueOrder) > 12 {
		evict := b.liqCueOrder[0]
		b.liqCueOrder = b.liqCueOrder[1:]
		delete(b.liqPendingCues, evict)
	}
	return state, cueID, cueInMs, nil
}

func parseCueSeq(cueID string) int64 {
	idx := strings.LastIndexByte(cueID, '-')
	if idx < 0 || idx+1 >= len(cueID) {
		return 0
	}
	n, _ := strconv.ParseInt(cueID[idx+1:], 10, 64)
	return n
}

func (b *Broadcaster) releasePrefetchedReqAfterLocked(curCueID string) {
	afterSeq := parseCueSeq(curCueID)
	if afterSeq <= 0 {
		afterSeq = b.liqLiveCueSeq
	}
	for reqID, seq := range b.liqCuedReqIDs {
		if seq > afterSeq {
			delete(b.liqCuedReqIDs, reqID)
		}
	}
}

func (b *Broadcaster) GetLiquidsoapPollAction(currentCueID string, nowMs int64) string {
	b.mu.Lock()
	if b.liqFlushPending {
		b.liqFlushPending = false
		b.liqResetPending = true
		b.releasePrefetchedReqAfterLocked(currentCueID)
		b.mu.Unlock()
		return "FLUSH"
	}
	if currentCueID != "" {
		if skippedRev, ok := b.liqSkippedRev[currentCueID]; ok && skippedRev >= b.liqAdminRev {
			b.mu.Unlock()
			return "OK"
		}
	}
	hasLive := b.liqLiveState != nil
	liveAdminRev := b.liqLiveAdminRev
	adminRev := b.liqAdminRev
	liveSlotKey := b.liqLiveSlotKey
	b.mu.Unlock()

	nowState, err := scheduler.ResolveBroadcastState(b.db, nowMs)
	if err != nil {
		return "OK"
	}
	nowSlotKey := buildSlotKey(nowState)

	shouldSkip := false
	if hasLive && adminRev > liveAdminRev {
		shouldSkip = true
	} else if liveSlotKey != "" && liveSlotKey != nowSlotKey {
		if !strings.HasPrefix(liveSlotKey, "req:") || strings.HasPrefix(nowSlotKey, "req:") {
			shouldSkip = true
		}
	}

	if shouldSkip {
		b.mu.Lock()
		if currentCueID != "" {
			if _, exists := b.liqSkippedRev[currentCueID]; !exists {
				b.liqSkippedOrder = append(b.liqSkippedOrder, currentCueID)
				if len(b.liqSkippedOrder) > 20 {
					evict := b.liqSkippedOrder[0]
					b.liqSkippedOrder = b.liqSkippedOrder[1:]
					delete(b.liqSkippedRev, evict)
				}
			}
			b.liqSkippedRev[currentCueID] = b.liqAdminRev
		}
		b.liqResetPending = true
		b.releasePrefetchedReqAfterLocked(currentCueID)
		b.mu.Unlock()
		return "SKIP"
	}
	return "OK"
}

func (b *Broadcaster) ReportLiquidsoapTrackStarted(cueID string, trackID int64, delayMsOverride *int64) bool {
	now := time.Now().UnixMilli()
	b.mu.Lock()
	entry, ok := b.liqPendingCues[cueID]
	fallbackRev := b.liqAdminRev
	b.mu.Unlock()

	snap := entry.state
	cueInMs := entry.cueInMs
	cueAdminRev := entry.adminRev
	cueSlotKey := entry.slotKey
	if !ok {
		cueAdminRev = fallbackRev
	}

	if !ok && trackID > 0 {
		resState, err := scheduler.ResolveBroadcastState(b.db, now)
		if err == nil && resState.OnAir && resState.Track != nil && resState.Track.ID == trackID {
			snap = resState
			ok = true
		} else {
			var title, artist, album, mimeType string
			var durMs, likesCount int64
			var isJingleInt int
			var gain float64
			if err := b.db.QueryRow(
				"SELECT title, artist, album, duration_ms, mime_type, likes_count, is_jingle, COALESCE(loudness_gain, 1.0) FROM tracks WHERE id = ?",
				trackID,
			).Scan(&title, &artist, &album, &durMs, &mimeType, &likesCount, &isJingleInt, &gain); err == nil {
				var jRole *string
				if isJingleInt != 0 {
					r := "Station ID"
					jRole = &r
				}
				pl := resState.Playlist
				if pl == nil {
					pl = &scheduler.PlaylistSummary{
						Name:            "Live Stream",
						PlayMode:        "loop",
						TotalDurationMs: durMs,
						TrackCount:      1,
					}
				}
				snap = scheduler.BroadcastState{
					OnAir:         true,
					ServerTimeMs:  now,
					ServerTimeIso: time.UnixMilli(now).UTC().Format(time.RFC3339Nano),
					Playlist:      pl,
					Schedule:      resState.Schedule,
					Track: &scheduler.TrackInfo{
						ID:           trackID,
						Title:        title,
						Artist:       artist,
						Album:        album,
						DurationMs:   durMs,
						MimeType:     mimeType,
						StreamUrl:    fmt.Sprintf("/api/tracks/%d/stream", trackID),
						IsJingle:     isJingleInt != 0,
						JingleRole:   jRole,
						LikesCount:   likesCount,
						LoudnessGain: gain,
					},
					Playback: &scheduler.PlaybackInfo{
						TotalTracks:       1,
						TrackStartedAtMs:  now,
						TrackEndsAtMs:     now + durMs,
						CycleNumber:       1,
					},
					UpNext:        resState.UpNext,
					NextBroadcast: resState.NextBroadcast,
				}
				ok = true
			}
		}
	}
	if !ok || !snap.OnAir || snap.Track == nil {
		return false
	}

	delayMs := int64(1500)
	if env := os.Getenv("ICECAST_BUFFER_MS"); env != "" {
		if n, err := strconv.ParseInt(env, 10, 64); err == nil {
			delayMs = n
		}
	}
	if delayMsOverride != nil {
		delayMs = *delayMsOverride
	}
	if delayMs < 0 {
		delayMs = 0
	} else if delayMs > 10000 {
		delayMs = 10000
	}

	b.mu.Lock()
	if b.liqDelayTimer != nil {
		b.liqDelayTimer.Stop()
		b.liqDelayTimer = nil
	}
	if s := parseCueSeq(cueID); s > b.liqLiveCueSeq {
		b.liqLiveCueSeq = s
	}
	if entry.reqID > 0 && !b.liqAiredReqIDs[entry.reqID] {
		b.liqAiredReqIDs[entry.reqID] = true
		b.liqAiredOrder = append(b.liqAiredOrder, entry.reqID)
		if len(b.liqAiredOrder) > 50 {
			evict := b.liqAiredOrder[0]
			b.liqAiredOrder = b.liqAiredOrder[1:]
			delete(b.liqAiredReqIDs, evict)
		}
	}
	b.liqGen++
	timerGen := b.liqGen
	b.mu.Unlock()

	apply := func() {
		b.mu.Lock()
		if b.stopped || b.liqGen != timerGen {
			b.mu.Unlock()
			return
		}
		applyNow := time.Now().UnixMilli()
		dur := snap.Track.DurationMs
		if dur < 1000 {
			dur = 1000
		}
		effOffset := int64(0)
		if cueInMs > 0 && cueInMs < dur {
			effOffset = cueInMs
		}
		effStart := applyNow - effOffset
		nextLive := snap
		trCopy := *snap.Track
		nextLive.Track = &trCopy
		var pbCopy scheduler.PlaybackInfo
		if snap.Playback != nil {
			pbCopy = *snap.Playback
		}
		pbCopy.TrackOffsetMs = effOffset
		pbCopy.TrackStartedAtMs = effStart
		pbCopy.TrackEndsAtMs = effStart + dur
		pbCopy.PlaylistElapsedMs = effOffset
		nextLive.Playback = &pbCopy
		nextLive.NextTransitionMs = nil
		b.liqLiveState = &nextLive
		b.liqLiveAdminRev = cueAdminRev
		if cueSlotKey != "" {
			b.liqLiveSlotKey = cueSlotKey
		} else {
			b.liqLiveSlotKey = buildSlotKey(nextLive)
		}

		var pid int64
		if nextLive.Playlist != nil && nextLive.Playlist.ID != nil {
			pid = *nextLive.Playlist.ID
		}
		b.lastSig = fmt.Sprintf("%d:%d:%d", pid, nextLive.Track.ID, effStart)
		b.mu.Unlock()

		b.BroadcastState("transition")
	}

	if delayMs <= 0 {
		apply()
	} else {
		b.mu.Lock()
		if !b.stopped && b.liqGen == timerGen {
			b.liqDelayTimer = time.AfterFunc(time.Duration(delayMs)*time.Millisecond, apply)
		}
		b.mu.Unlock()
	}
	return true
}

func formatSSE(event string, data any) []byte {
	raw, _ := json.Marshal(data)
	return []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", event, raw))
}

func (b *Broadcaster) sendToAll(payload []byte) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	for ch := range b.clients {
		select {
		case ch <- payload:
		default:
			// slow client dropped
		}
	}
}

func (b *Broadcaster) recordPlayHistory(state FullState) {
	if !state.OnAir || state.Track == nil || state.Playback == nil {
		return
	}
	trackID := state.Track.ID
	startedAtMs := state.Playback.TrackStartedAtMs

	b.historyMu.Lock()
	defer b.historyMu.Unlock()

	var lastTrackID sql.NullInt64
	var lastStartedMs sql.NullInt64
	err := b.db.QueryRow(
		"SELECT track_id, started_at_ms FROM play_history ORDER BY id DESC LIMIT 1",
	).Scan(&lastTrackID, &lastStartedMs)
	if err == nil && lastTrackID.Valid && lastTrackID.Int64 == trackID && lastStartedMs.Valid {
		diff := lastStartedMs.Int64 - startedAtMs
		if diff < 0 {
			diff = -diff
		}
		if diff <= 2000 {
			return
		}
	}

	var playlistID any
	playlistName := ""
	if state.Playlist != nil {
		if state.Playlist.ID != nil {
			playlistID = *state.Playlist.ID
		}
		playlistName = state.Playlist.Name
	}
	isReq := 0
	listenerName := ""
	if state.IsRequest {
		isReq = 1
		if state.Request != nil {
			listenerName = state.Request.ListenerName
		}
	}
	isJingle := 0
	if state.Track.IsJingle {
		isJingle = 1
	}

	_, _ = b.db.Exec(`
		INSERT INTO play_history (
			track_id, playlist_id, title, artist, playlist_name, started_at_ms, is_request, listener_name, is_jingle
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, trackID, playlistID, state.Track.Title, state.Track.Artist, playlistName, startedAtMs, isReq, listenerName, isJingle)

	_, _ = b.db.Exec("UPDATE tracks SET play_count = play_count + 1 WHERE id = ?", trackID)
	_, _ = b.db.Exec("DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY id DESC LIMIT 200)")
}

func (b *Broadcaster) BroadcastState(reason string) FullState {
	state := b.BuildFullState(time.Now().UnixMilli())
	b.recordPlayHistory(state)
	state.Reason = reason
	b.sendToAll(formatSSE("broadcast_state", state))
	b.scheduleNextTick(state)
	return state
}

func computeStateSignature(st FullState) string {
	if st.OnAir && st.Track != nil && st.Playback != nil {
		var pid int64
		if st.Playlist != nil && st.Playlist.ID != nil {
			pid = *st.Playlist.ID
		}
		return fmt.Sprintf("%d:%d:%d", pid, st.Track.ID, st.Playback.TrackStartedAtMs)
	}
	if st.NextBroadcast != nil {
		return fmt.Sprintf("off:%d", st.NextBroadcast.StartMs)
	}
	return "off:none"
}

func (b *Broadcaster) scheduleNextTick(currentState FullState) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		return
	}
	if b.timer != nil {
		b.timer.Stop()
	}

	now := time.Now().UnixMilli()
	delayMs := int64(15000)
	if currentState.NextTransitionMs != nil && *currentState.NextTransitionMs > now {
		until := *currentState.NextTransitionMs - now + 40
		if until < 100 {
			until = 100
		}
		if until < delayMs {
			delayMs = until
		}
	}

	b.timer = time.AfterFunc(time.Duration(delayMs)*time.Millisecond, func() {
		b.mu.RLock()
		if b.stopped {
			b.mu.RUnlock()
			return
		}
		b.mu.RUnlock()

		nowState := b.BuildFullState(time.Now().UnixMilli())
		sig := computeStateSignature(nowState)

		b.mu.Lock()
		if b.stopped {
			b.mu.Unlock()
			return
		}
		reason := "heartbeat"
		if sig != b.lastSig {
			reason = "transition"
		}
		b.lastSig = sig
		b.mu.Unlock()

		b.BroadcastState(reason)
	})
}

func (b *Broadcaster) broadcastListenerCount() {
	b.mu.RLock()
	count := len(b.clients)
	b.mu.RUnlock()
	b.sendToAll(formatSSE("listener_count", map[string]int{"listenerCount": count}))
}

func (b *Broadcaster) NotifyAdminChangeWithMode(mode string) FullState {
	st := b.GetStationSettings()
	b.mu.Lock()
	b.lastSig = ""
	b.liqResetPending = true
	b.liqGen++
	if b.liqDelayTimer != nil {
		b.liqDelayTimer.Stop()
		b.liqDelayTimer = nil
	}
	if mode == "flush" {
		b.liqFlushPending = true
	} else {
		b.liqAdminRev++
	}
	if bMode, _ := st["broadcast_mode"].(string); bMode != "icecast" {
		b.liqLiveState = nil
		b.liqLiveSlotKey = ""
	}
	cb := b.OnAdminChange
	b.mu.Unlock()
	if cb != nil {
		cb()
	}
	return b.BroadcastState("admin_update")
}

func (b *Broadcaster) NotifyAdminChange() FullState {
	return b.NotifyAdminChangeWithMode("skip")
}

func (b *Broadcaster) NotifyTrackLiked(trackID, likesCount int64) {
	b.sendToAll(formatSSE("track_liked", map[string]int64{
		"trackId":    trackID,
		"likesCount": likesCount,
	}))
}

func (b *Broadcaster) Start() {
	initial := b.BuildFullState(time.Now().UnixMilli())
	b.mu.Lock()
	b.lastSig = computeStateSignature(initial)
	b.mu.Unlock()
	b.recordPlayHistory(initial)
	b.scheduleNextTick(initial)
}

func (b *Broadcaster) Stop() {
	b.mu.Lock()
	b.stopped = true
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	if b.liqDelayTimer != nil {
		b.liqDelayTimer.Stop()
		b.liqDelayTimer = nil
	}
	for ch := range b.clients {
		close(ch)
		delete(b.clients, ch)
	}
	b.mu.Unlock()
}

func (b *Broadcaster) AddClient(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch := make(chan []byte, 16)
	b.mu.Lock()
	if b.stopped {
		b.mu.Unlock()
		return
	}
	b.clients[ch] = struct{}{}
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		if _, exists := b.clients[ch]; exists {
			delete(b.clients, ch)
			close(ch)
		}
		b.mu.Unlock()
		b.broadcastListenerCount()
	}()

	initial := b.BuildFullState(time.Now().UnixMilli())
	initial.Reason = "initial"
	_, _ = w.Write(formatSSE("broadcast_state", initial))
	flusher.Flush()
	b.broadcastListenerCount()

	for {
		select {
		case <-r.Context().Done():
			return
		case msg, open := <-ch:
			if !open {
				return
			}
			if _, err := w.Write(msg); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
