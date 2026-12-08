package broadcaster

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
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

type Broadcaster struct {
	db     *sql.DB
	mu     sync.RWMutex
	clients map[chan []byte]struct{}
	timer  *time.Timer
	lastSig string
	stopped bool
}

func New(db *sql.DB) *Broadcaster {
	return &Broadcaster{
		db:      db,
		clients: make(map[chan []byte]struct{}),
	}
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
	state, _ := scheduler.ResolveBroadcastState(b.db, nowMs)
	b.mu.RLock()
	count := len(b.clients)
	b.mu.RUnlock()

	return FullState{
		BroadcastState: state,
		Station:        b.GetStationSettings(),
		ListenerCount:  count,
	}
}

func formatSSE(event string, data any) []byte {
	raw, _ := json.Marshal(data)
	return []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", event, raw))
}

func (b *Broadcaster) sendToAll(payload []byte) {
	b.mu.RLock()
	chans := make([]chan []byte, 0, len(b.clients))
	for ch := range b.clients {
		chans = append(chans, ch)
	}
	b.mu.RUnlock()

	for _, ch := range chans {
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
		nowState := b.BuildFullState(time.Now().UnixMilli())
		sig := "off:none"
		if nowState.OnAir && nowState.Track != nil && nowState.Playback != nil {
			var pid int64
			if nowState.Playlist != nil && nowState.Playlist.ID != nil {
				pid = *nowState.Playlist.ID
			}
			sig = fmt.Sprintf("%d:%d:%d", pid, nowState.Track.ID, nowState.Playback.TrackStartedAtMs)
		} else if nowState.NextBroadcast != nil {
			sig = fmt.Sprintf("off:%d", nowState.NextBroadcast.StartMs)
		}

		b.mu.Lock()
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

func (b *Broadcaster) NotifyAdminChange() FullState {
	b.mu.Lock()
	b.lastSig = ""
	b.mu.Unlock()
	return b.BroadcastState("admin_update")
}

func (b *Broadcaster) NotifyTrackLiked(trackID, likesCount int64) {
	b.sendToAll(formatSSE("track_liked", map[string]int64{
		"trackId":    trackID,
		"likesCount": likesCount,
	}))
}

func (b *Broadcaster) Start() {
	initial := b.BuildFullState(time.Now().UnixMilli())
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
