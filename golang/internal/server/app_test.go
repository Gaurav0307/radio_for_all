package server_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"radio_for_all/internal/audio"
	"radio_for_all/internal/auth"
	"radio_for_all/internal/scheduler"
	"radio_for_all/internal/server"
)

func createSilentWavBytes(durationSec, sampleRate int) []byte {
	numSamples := durationSec * sampleRate
	dataSize := numSamples * 2
	buf := make([]byte, 44+dataSize)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataSize))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1)
	binary.LittleEndian.PutUint16(buf[22:24], 1)
	binary.LittleEndian.PutUint32(buf[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(buf[28:32], uint32(sampleRate*2))
	binary.LittleEndian.PutUint16(buf[32:34], 2)
	binary.LittleEndian.PutUint16(buf[34:36], 16)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataSize))
	return buf
}

func TestAuthNodeCompatibility(t *testing.T) {
	hash, err := auth.HashPassword("admin123")
	if err != nil {
		t.Fatalf("HashPassword error: %v", err)
	}
	if !auth.VerifyPassword("admin123", hash) {
		t.Fatal("VerifyPassword failed for valid password")
	}
	if auth.VerifyPassword("wrong", hash) {
		t.Fatal("VerifyPassword succeeded for wrong password")
	}

	tok, err := auth.CreateSessionToken(1, "admin", "my-secret")
	if err != nil {
		t.Fatalf("CreateSessionToken error: %v", err)
	}
	sess := auth.VerifySessionToken(tok, "my-secret")
	if sess == nil || sess.AdminID != 1 || sess.Username != "admin" {
		t.Fatalf("VerifySessionToken returned unexpected payload: %+v", sess)
	}
	if auth.VerifySessionToken(tok, "bad-secret") != nil {
		t.Fatal("VerifySessionToken accepted wrong secret")
	}
}

func TestEndToEndGoSingleBinaryServer(t *testing.T) {
	tmpRoot := t.TempDir()
	dataDir := filepath.Join(tmpRoot, "data")
	uploadsDir := filepath.Join(tmpRoot, "uploads", "audio")
	brandingDir := filepath.Join(tmpRoot, "uploads", "branding")

	fakeDist := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html><body>Radio For All SPA</body></html>")},
	}

	app, err := server.NewApp(server.AppConfig{
		DataDir:     dataDir,
		UploadsDir:  uploadsDir,
		BrandingDir: brandingDir,
		DistFS:      fakeDist,
	})
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}
	app.Broadcaster.Start()
	defer func() {
		app.Broadcaster.Stop()
		_ = app.DB.Close()
	}()

	ts := httptest.NewServer(app.Handler)
	defer ts.Close()

	// 1. Embedded SPA works on / and /admin
	for _, route := range []string{"/", "/admin"} {
		resp, err := http.Get(ts.URL + route)
		if err != nil {
			t.Fatalf("GET %s error: %v", route, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || !bytes.Contains(body, []byte("Radio For All SPA")) {
			t.Fatalf("unexpected SPA response for %s: %d %s", route, resp.StatusCode, string(body))
		}
	}

	// 2. Unauthenticated admin request returns 401
	unauthResp, err := http.Get(ts.URL + "/api/admin/playlists")
	if err != nil {
		t.Fatal(err)
	}
	unauthResp.Body.Close()
	if unauthResp.StatusCode != 401 {
		t.Fatalf("expected 401, got %d", unauthResp.StatusCode)
	}

	// 3. Login as default admin
	loginBody, _ := json.Marshal(map[string]string{"username": "admin", "password": "admin123"})
	loginResp, err := http.Post(ts.URL+"/api/admin/login", "application/json", bytes.NewReader(loginBody))
	if err != nil {
		t.Fatal(err)
	}
	loginResp.Body.Close()
	if loginResp.StatusCode != 200 {
		t.Fatalf("login failed with %d", loginResp.StatusCode)
	}
	cookies := loginResp.Cookies()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie")
	}
	sessionCookie := cookies[0]

	doAuthReq := func(method, url string, body io.Reader, contentType string) *http.Response {
		req, err := http.NewRequest(method, url, body)
		if err != nil {
			t.Fatal(err)
		}
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		req.AddCookie(sessionCookie)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 4. Upload a 2-second WAV file with loudness gain metadata
	wav2s := createSilentWavBytes(2, 8000)
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	_ = mw.WriteField("loudnessGains", `{"studio_jingle.wav":1.35}`)
	fw, _ := mw.CreateFormFile("files", "studio_jingle.wav")
	_, _ = fw.Write(wav2s)
	mw.Close()

	upResp := doAuthReq("POST", ts.URL+"/api/admin/tracks/upload", &mpBuf, mw.FormDataContentType())
	var upData struct {
		Tracks []scheduler.Track `json:"tracks"`
	}
	_ = json.NewDecoder(upResp.Body).Decode(&upData)
	upResp.Body.Close()
	if upResp.StatusCode != 201 || len(upData.Tracks) != 1 {
		t.Fatalf("upload failed: status=%d tracks=%d", upResp.StatusCode, len(upData.Tracks))
	}
	track := upData.Tracks[0]
	if track.DurationMs != 2000 {
		t.Fatalf("expected 2000ms duration, got %d", track.DurationMs)
	}
	if track.LoudnessGain != 1.35 {
		t.Fatalf("expected 1.35 loudness_gain, got %v", track.LoudnessGain)
	}

	// 5. Duplicate upload is blocked with 409 and cleaned up on disk
	entriesBefore, _ := os.ReadDir(uploadsDir)
	var dupBuf bytes.Buffer
	mwDup := multipart.NewWriter(&dupBuf)
	fwDup, _ := mwDup.CreateFormFile("files", "studio_jingle_copy.wav")
	_, _ = fwDup.Write(wav2s)
	mwDup.Close()
	dupResp := doAuthReq("POST", ts.URL+"/api/admin/tracks/upload", &dupBuf, mwDup.FormDataContentType())
	dupResp.Body.Close()
	if dupResp.StatusCode != 409 {
		t.Fatalf("expected 409 for duplicate upload, got %d", dupResp.StatusCode)
	}
	entriesAfter, _ := os.ReadDir(uploadsDir)
	if len(entriesAfter) != len(entriesBefore) {
		t.Fatalf("duplicate temp file was not cleaned up")
	}

	// 6. Create daily looping playlist & check public radio state + Range stream
	plPayload, _ := json.Marshal(map[string]any{
		"name":       "All Day Go Radio",
		"playMode":   "loop",
		"isActive":   true,
		"isFallback": false,
		"trackIds":   []int64{track.ID},
		"schedules": []map[string]any{
			{"scheduleType": "daily", "startTime": "00:00", "endTime": "23:59"},
		},
	})
	plResp := doAuthReq("POST", ts.URL+"/api/admin/playlists", bytes.NewReader(plPayload), "application/json")
	plResp.Body.Close()
	if plResp.StatusCode != 201 {
		t.Fatalf("create playlist failed: %d", plResp.StatusCode)
	}

	stateResp, _ := http.Get(ts.URL + "/api/radio/state")
	var st struct {
		OnAir    bool                     `json:"onAir"`
		Playlist scheduler.PlaylistSummary `json:"playlist"`
		Track    scheduler.TrackInfo      `json:"track"`
	}
	_ = json.NewDecoder(stateResp.Body).Decode(&st)
	stateResp.Body.Close()
	if !st.OnAir || st.Playlist.Name != "All Day Go Radio" || st.Track.ID != track.ID || st.Track.LoudnessGain != 1.35 {
		t.Fatalf("unexpected radio state: %+v", st)
	}

	// HTTP Range streaming (206 Partial Content)
	rangeReq, _ := http.NewRequest("GET", ts.URL+st.Track.StreamUrl, nil)
	rangeReq.Header.Set("Range", "bytes=0-63")
	rangeResp, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatal(err)
	}
	chunk, _ := io.ReadAll(rangeResp.Body)
	rangeResp.Body.Close()
	if rangeResp.StatusCode != 206 || len(chunk) != 64 || string(chunk[:4]) != "RIFF" {
		t.Fatalf("unexpected range response: status=%d len=%d", rangeResp.StatusCode, len(chunk))
	}

	// 7. Donation QR PNG generation + Song Request immediate approval
	donPayload, _ := json.Marshal(map[string]any{
		"donation_enabled": "1",
		"donation_link":    "https://example.com/donate",
	})
	donResp := doAuthReq("PUT", ts.URL+"/api/admin/station", bytes.NewReader(donPayload), "application/json")
	donResp.Body.Close()
	if donResp.StatusCode != 200 {
		t.Fatalf("update station failed: %d", donResp.StatusCode)
	}

	qrResp, _ := http.Get(ts.URL + "/api/station/donation-qr")
	qrBytes, _ := io.ReadAll(qrResp.Body)
	qrResp.Body.Close()
	if qrResp.StatusCode != 200 || qrResp.Header.Get("Content-Type") != "image/png" || len(qrBytes) < 100 {
		t.Fatalf("unexpected donation QR response: status=%d ct=%s", qrResp.StatusCode, qrResp.Header.Get("Content-Type"))
	}

	reqBody, _ := json.Marshal(map[string]any{
		"listenerName":   "Maya",
		"trackId":        track.ID,
		"dedicationNote": "Go single binary test!",
	})
	reqCreateResp, _ := http.Post(ts.URL+"/api/radio/requests", "application/json", bytes.NewReader(reqBody))
	var createdReq struct {
		Request struct {
			ID int64 `json:"id"`
		} `json:"request"`
	}
	_ = json.NewDecoder(reqCreateResp.Body).Decode(&createdReq)
	reqCreateResp.Body.Close()

	appReqBody, _ := json.Marshal(map[string]any{"mode": "immediate"})
	appResp := doAuthReq(
		"POST",
		ts.URL+"/api/admin/requests/"+jsonNumber(createdReq.Request.ID)+"/approve",
		bytes.NewReader(appReqBody),
		"application/json",
	)
	appResp.Body.Close()
	if appResp.StatusCode != 200 {
		t.Fatalf("approve request failed: %d", appResp.StatusCode)
	}

	time.Sleep(20 * time.Millisecond)
	stateAfterReq, _ := http.Get(ts.URL + "/api/radio/state")
	var stReq struct {
		OnAir     bool                   `json:"onAir"`
		IsRequest bool                   `json:"isRequest"`
		Request   *scheduler.RequestInfo `json:"request"`
	}
	_ = json.NewDecoder(stateAfterReq.Body).Decode(&stReq)
	stateAfterReq.Body.Close()
	if !stReq.OnAir || !stReq.IsRequest || stReq.Request == nil || stReq.Request.ListenerName != "Maya" {
		t.Fatalf("expected live listener request airing, got %+v", stReq)
	}

	// 8. History, Track Likes, Announce Next, Crossfade/Limiter & ZIP Backup
	histResp, _ := http.Get(ts.URL + "/api/radio/history")
	var histData struct {
		History []map[string]any `json:"history"`
	}
	_ = json.NewDecoder(histResp.Body).Decode(&histData)
	histResp.Body.Close()
	if histResp.StatusCode != 200 || len(histData.History) == 0 {
		t.Fatalf("expected non-empty play history, status=%d len=%d", histResp.StatusCode, len(histData.History))
	}

	likeBody, _ := json.Marshal(map[string]string{"action": "like"})
	likeResp, _ := http.Post(ts.URL+"/api/tracks/"+jsonNumber(track.ID)+"/like", "application/json", bytes.NewReader(likeBody))
	var likeRes struct {
		LikesCount int `json:"likesCount"`
	}
	_ = json.NewDecoder(likeResp.Body).Decode(&likeRes)
	likeResp.Body.Close()
	if likeResp.StatusCode != 200 || likeRes.LikesCount != 1 {
		t.Fatalf("expected likesCount=1, got status=%d likes=%d", likeResp.StatusCode, likeRes.LikesCount)
	}

	annPayload, _ := json.Marshal(map[string]string{"mode": "next"})
	annResp := doAuthReq("POST", ts.URL+"/api/admin/tracks/"+jsonNumber(track.ID)+"/announce", bytes.NewReader(annPayload), "application/json")
	annResp.Body.Close()
	if annResp.StatusCode != 201 {
		t.Fatalf("expected 201 from announce, got %d", annResp.StatusCode)
	}

	audioCfg, _ := json.Marshal(map[string]any{
		"crossfade_seconds":     "4",
		"audio_limiter_enabled": "0",
	})
	audioCfgResp := doAuthReq("PUT", ts.URL+"/api/admin/station", bytes.NewReader(audioCfg), "application/json")
	audioCfgResp.Body.Close()
	if audioCfgResp.StatusCode != 200 {
		t.Fatalf("expected 200 updating audio config, got %d", audioCfgResp.StatusCode)
	}

	bkpResp := doAuthReq("GET", ts.URL+"/api/admin/backup", nil, "")
	bkpBytes, _ := io.ReadAll(bkpResp.Body)
	bkpResp.Body.Close()
	if bkpResp.StatusCode != 200 || bkpResp.Header.Get("Content-Type") != "application/zip" {
		t.Fatalf("unexpected backup response: status=%d ct=%s", bkpResp.StatusCode, bkpResp.Header.Get("Content-Type"))
	}
	zr, err := zip.NewReader(bytes.NewReader(bkpBytes), int64(len(bkpBytes)))
	if err != nil {
		t.Fatalf("invalid backup zip: %v", err)
	}
	found := map[string]bool{}
	for _, f := range zr.File {
		found[f.Name] = true
	}
	if !found["radio.db"] || !found["station_export.json"] {
		t.Fatalf("expected radio.db and station_export.json in backup zip, got %+v", found)
	}

	// 9. Liquidsoap bridge, .m3u playlist, and Icecast /stream proxy
	liqResp, _ := http.Get(ts.URL + "/api/internal/liquidsoap/next")
	var liqData struct {
		OnAir       bool   `json:"onAir"`
		AnnotateURI string `json:"annotateUri"`
	}
	_ = json.NewDecoder(liqResp.Body).Decode(&liqData)
	liqResp.Body.Close()
	if liqResp.StatusCode != 200 || !liqData.OnAir || !strings.HasPrefix(liqData.AnnotateURI, "annotate:") {
		t.Fatalf("unexpected liquidsoap bridge response: status=%d data=%+v", liqResp.StatusCode, liqData)
	}

	m3uResp, _ := http.Get(ts.URL + "/api/radio/stream.m3u")
	m3uBytes, _ := io.ReadAll(m3uResp.Body)
	m3uResp.Body.Close()
	if m3uResp.StatusCode != 200 || !strings.Contains(string(m3uBytes), "#EXTM3U") || !strings.Contains(string(m3uBytes), "/stream") {
		t.Fatalf("unexpected m3u response: status=%d body=%s", m3uResp.StatusCode, string(m3uBytes))
	}

	mockIce := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("MOCK-ICECAST-BYTES"))
	}))
	defer mockIce.Close()

	iceCfg, _ := json.Marshal(map[string]any{
		"broadcast_mode":     "icecast",
		"icecast_stream_url": mockIce.URL + "/radio.mp3",
	})
	iceCfgResp := doAuthReq("PUT", ts.URL+"/api/admin/station", bytes.NewReader(iceCfg), "application/json")
	iceCfgResp.Body.Close()
	if iceCfgResp.StatusCode != 200 {
		t.Fatalf("expected 200 updating broadcast_mode, got %d", iceCfgResp.StatusCode)
	}

	relayResp, _ := http.Get(ts.URL + "/stream")
	relayBytes, _ := io.ReadAll(relayResp.Body)
	relayResp.Body.Close()
	if relayResp.StatusCode != 200 || string(relayBytes) != "MOCK-ICECAST-BYTES" {
		t.Fatalf("unexpected /stream proxy response: status=%d body=%s", relayResp.StatusCode, string(relayBytes))
	}

	cueResp, _ := http.Get(ts.URL + "/api/internal/liquidsoap/next")
	var cueInfo struct {
		CueID   string `json:"cueId"`
		TrackID int64  `json:"trackId"`
	}
	_ = json.NewDecoder(cueResp.Body).Decode(&cueInfo)
	cueResp.Body.Close()
	if cueResp.StatusCode != 200 || cueInfo.CueID == "" {
		t.Fatalf("expected valid cueId, got status=%d info=%+v", cueResp.StatusCode, cueInfo)
	}
	npBody, _ := json.Marshal(map[string]any{"cueId": cueInfo.CueID, "trackId": cueInfo.TrackID, "delayMs": 0})
	npResp, _ := http.Post(ts.URL+"/api/internal/liquidsoap/now-playing", "application/json", bytes.NewReader(npBody))
	npResp.Body.Close()
	if npResp.StatusCode != 200 {
		t.Fatalf("expected 200 from now-playing, got %d", npResp.StatusCode)
	}
	syncedResp, _ := http.Get(ts.URL + "/api/radio/state")
	var syncedSt struct {
		Track    scheduler.TrackInfo    `json:"track"`
		Playback scheduler.PlaybackInfo `json:"playback"`
	}
	_ = json.NewDecoder(syncedResp.Body).Decode(&syncedSt)
	syncedResp.Body.Close()
	if syncedSt.Track.ID != cueInfo.TrackID || syncedSt.Playback.TrackOffsetMs >= 1000 {
		t.Fatalf("expected synced state after now-playing webhook, got %+v", syncedSt)
	}

	// Verify /poll returns FLUSH on Air Next, SKIP on immediate admin change, then OK
	flushAnnBody, _ := json.Marshal(map[string]string{"mode": "next"})
	flushAnnResp := doAuthReq("POST", ts.URL+"/api/admin/tracks/"+jsonNumber(track.ID)+"/announce", bytes.NewReader(flushAnnBody), "application/json")
	flushAnnResp.Body.Close()
	pollFlushResp, _ := http.Get(ts.URL + "/api/internal/liquidsoap/poll?cueId=" + cueInfo.CueID)
	pollFlushBytes, _ := io.ReadAll(pollFlushResp.Body)
	pollFlushResp.Body.Close()
	if string(pollFlushBytes) != "FLUSH" {
		t.Fatalf("expected FLUSH from poll, got %q", string(pollFlushBytes))
	}

	immAnnBody, _ := json.Marshal(map[string]string{"mode": "immediate"})
	immAnnResp := doAuthReq("POST", ts.URL+"/api/admin/tracks/"+jsonNumber(track.ID)+"/announce", bytes.NewReader(immAnnBody), "application/json")
	immAnnResp.Body.Close()
	pollSkipResp, _ := http.Get(ts.URL + "/api/internal/liquidsoap/poll?cueId=" + cueInfo.CueID)
	pollSkipBytes, _ := io.ReadAll(pollSkipResp.Body)
	pollSkipResp.Body.Close()
	if string(pollSkipBytes) != "SKIP" {
		t.Fatalf("expected SKIP from poll, got %q", string(pollSkipBytes))
	}

	// Switch back cleanly from icecast -> direct mode
	directCfg, _ := json.Marshal(map[string]any{"broadcast_mode": "direct"})
	directCfgResp := doAuthReq("PUT", ts.URL+"/api/admin/station", bytes.NewReader(directCfg), "application/json")
	directCfgResp.Body.Close()
	if directCfgResp.StatusCode != 200 {
		t.Fatalf("expected 200 reverting to direct mode, got %d", directCfgResp.StatusCode)
	}
	directStResp, _ := http.Get(ts.URL + "/api/radio/state")
	var directSt struct {
		Station map[string]any `json:"station"`
	}
	_ = json.NewDecoder(directStResp.Body).Decode(&directSt)
	directStResp.Body.Close()
	if directSt.Station["broadcast_mode"] != "direct" {
		t.Fatalf("expected broadcast_mode=direct, got %v", directSt.Station["broadcast_mode"])
	}
}

func jsonNumber(id int64) string {
	b, _ := json.Marshal(id)
	return string(b)
}

func TestSecurityAndConcurrencyBugFixes(t *testing.T) {
	tmpRoot := t.TempDir()

	// 1. Metadata DoS guards: huge WAV fmt chunk & deeply nested MP4 moov boxes
	craftedWav := filepath.Join(tmpRoot, "bad.wav")
	var hdr [36]byte
	copy(hdr[0:4], "RIFF")
	binary.LittleEndian.PutUint32(hdr[4:8], 28)
	copy(hdr[8:12], "WAVE")
	copy(hdr[12:16], "fmt ")
	binary.LittleEndian.PutUint32(hdr[16:20], 0xffffffff)
	if err := os.WriteFile(craftedWav, hdr[:], 0o600); err != nil {
		t.Fatal(err)
	}
	wavMeta := audio.ExtractMetadata(craftedWav, "bad.wav", 0)
	if wavMeta.DurationMs != 180000 {
		t.Fatalf("expected safe fallback 180000ms for malformed WAV, got %d", wavMeta.DurationMs)
	}

	craftedMp4 := filepath.Join(tmpRoot, "nested.m4a")
	const levels = 64
	mp4Buf := make([]byte, levels*8)
	for i := 0; i < levels; i++ {
		off := i * 8
		binary.BigEndian.PutUint32(mp4Buf[off:off+4], uint32((levels-i)*8))
		copy(mp4Buf[off+4:off+8], "moov")
	}
	_ = os.WriteFile(craftedMp4, mp4Buf, 0o600)
	mp4Meta := audio.ExtractMetadata(craftedMp4, "nested.m4a", 0)
	if mp4Meta.DurationMs != 180000 {
		t.Fatalf("expected safe fallback for deep nested MP4, got %d", mp4Meta.DurationMs)
	}

	// 2. Boot app with assets subdir to verify DistFS directory fallback
	distFS := fstest.MapFS{
		"index.html":    &fstest.MapFile{Data: []byte("<html>SPA</html>")},
		"assets/app.js": &fstest.MapFile{Data: []byte("console.log('ok')")},
	}
	app, err := server.NewApp(server.AppConfig{
		DataDir:     filepath.Join(tmpRoot, "data"),
		UploadsDir:  filepath.Join(tmpRoot, "uploads/audio"),
		BrandingDir: filepath.Join(tmpRoot, "uploads/branding"),
		DistFS:      distFS,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer app.DB.Close()
	app.Broadcaster.Start()
	defer app.Broadcaster.Stop()

	ts := httptest.NewServer(app.Handler)
	defer ts.Close()

	// Concurrent SSE connect/disconnect + BroadcastState must not panic
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, "GET", ts.URL+"/api/radio/events", nil)
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				resp.Body.Close()
			}
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			app.Broadcaster.BroadcastState("tick")
			app.Broadcaster.NotifyTrackLiked(1, 3)
		}()
	}
	wg.Wait()

	// Directory request /assets should render SPA index.html rather than directory listing
	dirResp, err := http.Get(ts.URL + "/assets")
	if err != nil {
		t.Fatal(err)
	}
	dirBody, _ := io.ReadAll(dirResp.Body)
	dirResp.Body.Close()
	if !strings.Contains(string(dirBody), "SPA") {
		t.Fatalf("expected SPA index.html for directory path /assets, got %q", string(dirBody))
	}

	// Authenticate admin
	loginBody, _ := json.Marshal(map[string]string{"username": "admin", "password": "admin123"})
	loginResp, err := http.Post(ts.URL+"/api/admin/login", "application/json", bytes.NewReader(loginBody))
	if err != nil || loginResp.StatusCode != 200 {
		t.Fatalf("admin login failed: err=%v status=%v", err, loginResp.StatusCode)
	}
	cookie := strings.Split(loginResp.Header.Get("Set-Cookie"), ";")[0]
	loginResp.Body.Close()

	doReq := func(method, url string, body io.Reader, ctype string, ck string) *http.Response {
		req, _ := http.NewRequest(method, url, body)
		if ctype != "" {
			req.Header.Set("Content-Type", ctype)
		}
		if ck != "" {
			req.Header.Set("Cookie", ck)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 3. Disallowed extension (.html) with Content-Type: audio/mpeg must be rejected
	var badForm bytes.Buffer
	mw := multipart.NewWriter(&badForm)
	partHdr := make(map[string][]string)
	partHdr["Content-Disposition"] = []string{`form-data; name="files"; filename="evil.html"`}
	partHdr["Content-Type"] = []string{"audio/mpeg"}
	pw, _ := mw.CreatePart(partHdr)
	_, _ = pw.Write([]byte("<script>alert(1)</script>"))
	mw.Close()
	badUploadResp := doReq("POST", ts.URL+"/api/admin/tracks/upload", &badForm, mw.FormDataContentType(), cookie)
	badUploadResp.Body.Close()
	if badUploadResp.StatusCode != 400 {
		t.Fatalf("expected 400 for .html upload with audio/mpeg MIME, got %d", badUploadResp.StatusCode)
	}

	// Upload a valid WAV track
	var okForm bytes.Buffer
	mwOk := multipart.NewWriter(&okForm)
	partOk, _ := mwOk.CreateFormFile("files", "song.wav")
	_, _ = partOk.Write(createSilentWavBytes(2, 8000))
	mwOk.Close()
	upResp := doReq("POST", ts.URL+"/api/admin/tracks/upload", &okForm, mwOk.FormDataContentType(), cookie)
	var upData struct {
		Tracks []scheduler.Track `json:"tracks"`
	}
	_ = json.NewDecoder(upResp.Body).Decode(&upData)
	upResp.Body.Close()
	if len(upData.Tracks) != 1 {
		t.Fatalf("expected 1 uploaded track, got %d", len(upData.Tracks))
	}
	trackID := upData.Tracks[0].ID

	// Create playlist, then send PUT with invalid type trackIds & valid string trackIds
	plBody, _ := json.Marshal(map[string]any{
		"name":     "Safe Show",
		"playMode": "loop",
		"trackIds": []int64{trackID},
	})
	plResp := doReq("POST", ts.URL+"/api/admin/playlists", bytes.NewReader(plBody), "application/json", cookie)
	var plOut struct {
		Playlist scheduler.Playlist `json:"playlist"`
	}
	_ = json.NewDecoder(plResp.Body).Decode(&plOut)
	plResp.Body.Close()

	badUpdate, _ := json.Marshal(map[string]any{
		"trackIds": []any{map[string]any{"bad": true}},
	})
	badPut := doReq("PUT", ts.URL+"/api/admin/playlists/"+jsonNumber(plOut.Playlist.ID), bytes.NewReader(badUpdate), "application/json", cookie)
	badPut.Body.Close()
	if badPut.StatusCode != 400 {
		t.Fatalf("expected 400 for bad trackIds type, got %d", badPut.StatusCode)
	}

	strUpdate, _ := json.Marshal(map[string]any{
		"trackIds": []string{jsonNumber(trackID)},
	})
	strPut := doReq("PUT", ts.URL+"/api/admin/playlists/"+jsonNumber(plOut.Playlist.ID), bytes.NewReader(strUpdate), "application/json", cookie)
	var strPutOut struct {
		Playlist scheduler.Playlist `json:"playlist"`
	}
	_ = json.NewDecoder(strPut.Body).Decode(&strPutOut)
	strPut.Body.Close()
	if strPut.StatusCode != 200 || len(strPutOut.Playlist.Tracks) != 1 {
		t.Fatalf("expected string trackIds to succeed without wiping tracks, status=%d len=%d", strPut.StatusCode, len(strPutOut.Playlist.Tracks))
	}

	// Backup ZIP must include tracks in station_export.json
	bkResp := doReq("GET", ts.URL+"/api/admin/backup", nil, "", cookie)
	bkBytes, _ := io.ReadAll(bkResp.Body)
	bkResp.Body.Close()
	zr, err := zip.NewReader(bytes.NewReader(bkBytes), int64(len(bkBytes)))
	if err != nil {
		t.Fatal(err)
	}
	foundTracksExport := false
	for _, f := range zr.File {
		if f.Name == "station_export.json" {
			rc, _ := f.Open()
			b, _ := io.ReadAll(rc)
			rc.Close()
			var parsed map[string]any
			_ = json.Unmarshal(b, &parsed)
			if arr, ok := parsed["tracks"].([]any); ok && len(arr) == 1 {
				foundTracksExport = true
			}
		}
	}
	if !foundTracksExport {
		t.Fatalf("expected tracks array inside station_export.json in backup ZIP")
	}

	// Password change invalidates prior session cookie
	pwBody, _ := json.Marshal(map[string]string{
		"currentPassword": "admin123",
		"newPassword":     "newpass123",
	})
	pwResp := doReq("POST", ts.URL+"/api/admin/change-password", bytes.NewReader(pwBody), "application/json", cookie)
	pwResp.Body.Close()
	if pwResp.StatusCode != 200 {
		t.Fatalf("expected 200 on password change, got %d", pwResp.StatusCode)
	}
	staleMe := doReq("GET", ts.URL+"/api/admin/tracks", nil, "", cookie)
	staleMe.Body.Close()
	if staleMe.StatusCode != 401 {
		t.Fatalf("expected old session cookie to be rejected (401) after password change, got %d", staleMe.StatusCode)
	}
}
