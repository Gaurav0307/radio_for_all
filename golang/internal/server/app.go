package server

import (
	"database/sql"
	"io"
	"io/fs"
	"net/http"
	"path"
	"path/filepath"
	"strings"

	"radio_for_all/internal/auth"
	"radio_for_all/internal/broadcaster"
	"radio_for_all/internal/db"
	"radio_for_all/internal/icecast"
)

type App struct {
	Handler     http.Handler
	DB          *sql.DB
	Broadcaster *broadcaster.Broadcaster
	Icecast     *icecast.Manager
}

type AppConfig struct {
	DataDir     string
	UploadsDir  string
	BrandingDir string
	DistFS      fs.FS
}

func NewApp(cfg AppConfig) (*App, error) {
	if cfg.DataDir == "" {
		cfg.DataDir = "data"
	}
	if cfg.UploadsDir == "" {
		cfg.UploadsDir = filepath.Join("uploads", "audio")
	}
	if cfg.BrandingDir == "" {
		cfg.BrandingDir = filepath.Join("uploads", "branding")
	}

	conn, err := db.InitDatabase(filepath.Join(cfg.DataDir, "radio.db"))
	if err != nil {
		return nil, err
	}
	secret, err := auth.LoadOrCreateSecret(cfg.DataDir)
	if err != nil {
		conn.Close()
		return nil, err
	}

	b := broadcaster.New(conn)
	iceMgr := icecast.NewManager(icecast.Config{
		DataDir:            cfg.DataDir,
		UploadsDir:         cfg.UploadsDir,
		GetStationSettings: b.GetStationSettings,
	})
	b.OnAdminChange = func() {
		go iceMgr.Reconcile()
	}
	srv := &Server{
		DB:          conn,
		Secret:      secret,
		Broadcaster: b,
		IcecastMgr:  iceMgr,
		UploadsDir:  cfg.UploadsDir,
		BrandingDir: cfg.BrandingDir,
	}

	mux := http.NewServeMux()

	// Public API routes
	mux.HandleFunc("GET /api/radio/state", srv.handleRadioState)
	mux.HandleFunc("GET /api/radio/events", srv.handleRadioEvents)
	mux.HandleFunc("GET /api/radio/schedule", srv.handleRadioSchedule)
	mux.HandleFunc("GET /api/tracks/{id}/stream", srv.handleTrackStream)
	mux.HandleFunc("GET /api/station/artwork", srv.handleStationArtwork)
	mux.HandleFunc("GET /api/station/donation-qr", srv.handleDonationQR)
	mux.HandleFunc("GET /api/radio/catalog", srv.handleRadioCatalog)
	mux.HandleFunc("GET /api/radio/requests", srv.handleGetPublicRequests)
	mux.HandleFunc("POST /api/radio/requests", srv.handleCreatePublicRequest)
	mux.HandleFunc("GET /api/radio/history", srv.handleGetRadioHistory)
	mux.HandleFunc("POST /api/tracks/{id}/like", srv.handleLikeTrack)
	mux.HandleFunc("GET /api/internal/liquidsoap/next", srv.handleLiquidsoapNext)
	mux.HandleFunc("POST /api/internal/liquidsoap/now-playing", srv.handleLiquidsoapNowPlaying)
	mux.HandleFunc("GET /api/internal/liquidsoap/poll", srv.handleLiquidsoapPoll)
	mux.HandleFunc("GET /api/radio/stream.m3u", srv.handleStreamM3U)
	mux.HandleFunc("GET /stream", srv.handleIcecastStreamProxy)

	// Admin Auth
	mux.HandleFunc("GET /api/admin/me", srv.handleAdminMe)
	mux.HandleFunc("POST /api/admin/login", srv.handleAdminLogin)
	mux.HandleFunc("POST /api/admin/logout", srv.handleAdminLogout)
	mux.HandleFunc("POST /api/admin/change-password", srv.requireAdmin(srv.handleAdminChangePassword))

	// Admin Tracks & Duplicates
	mux.HandleFunc("GET /api/admin/tracks", srv.requireAdmin(srv.handleAdminGetTracks))
	mux.HandleFunc("POST /api/admin/tracks/upload", srv.requireAdmin(srv.handleAdminUploadTracks))
	mux.HandleFunc("PATCH /api/admin/tracks/{id}", srv.requireAdmin(srv.handleAdminPatchTrack))
	mux.HandleFunc("DELETE /api/admin/tracks/{id}", srv.requireAdmin(srv.handleAdminDeleteTrack))
	mux.HandleFunc("DELETE /api/admin/tracks/duplicates/logs", srv.requireAdmin(srv.handleAdminClearDuplicateLogs))
	mux.HandleFunc("DELETE /api/admin/tracks/duplicates/logs/{logId}", srv.requireAdmin(srv.handleAdminDismissDuplicateLog))
	mux.HandleFunc("POST /api/admin/tracks/{id}/announce", srv.requireAdmin(srv.handleAdminAnnounceTrack))

	// Admin Playlists & Simulator
	mux.HandleFunc("GET /api/admin/playlists", srv.requireAdmin(srv.handleAdminGetPlaylists))
	mux.HandleFunc("POST /api/admin/playlists", srv.requireAdmin(srv.handleAdminCreatePlaylist))
	mux.HandleFunc("PUT /api/admin/playlists/{id}", srv.requireAdmin(srv.handleAdminUpdatePlaylist))
	mux.HandleFunc("DELETE /api/admin/playlists/{id}", srv.requireAdmin(srv.handleAdminDeletePlaylist))
	mux.HandleFunc("GET /api/admin/schedule/simulate", srv.requireAdmin(srv.handleAdminSimulateSchedule))

	// Admin Station & Branding
	mux.HandleFunc("GET /api/admin/station", srv.requireAdmin(srv.handleAdminGetStation))
	mux.HandleFunc("PUT /api/admin/station", srv.requireAdmin(srv.handleAdminUpdateStation))
	mux.HandleFunc("POST /api/admin/station/artwork", srv.requireAdmin(srv.handleBrandingUpload("artwork", "station_artwork")))
	mux.HandleFunc("DELETE /api/admin/station/artwork", srv.requireAdmin(srv.handleBrandingDelete("station_artwork")))
	mux.HandleFunc("POST /api/admin/station/donation-qr", srv.requireAdmin(srv.handleBrandingUpload("qr", "donation_qr_image")))
	mux.HandleFunc("DELETE /api/admin/station/donation-qr", srv.requireAdmin(srv.handleBrandingDelete("donation_qr_image")))
	mux.HandleFunc("GET /api/admin/backup", srv.requireAdmin(srv.handleAdminBackup))

	// Admin Song Requests
	mux.HandleFunc("GET /api/admin/requests", srv.requireAdmin(srv.handleAdminGetRequests))
	mux.HandleFunc("POST /api/admin/requests/{id}/approve", srv.requireAdmin(srv.handleAdminApproveRequest))
	mux.HandleFunc("POST /api/admin/requests/{id}/decline", srv.requireAdmin(srv.handleAdminDeclineRequest))
	mux.HandleFunc("DELETE /api/admin/requests/{id}", srv.requireAdmin(srv.handleAdminDeleteRequest))

	// Embedded Frontend SPA Handler
	if cfg.DistFS != nil {
		fileServer := http.FileServer(http.FS(cfg.DistFS))
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" {
				writeError(w, http.StatusNotFound, "API endpoint not found")
				return
			}
			cleanPath := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
			if cleanPath == "" || cleanPath == "." {
				cleanPath = "index.html"
			}
			if f, err := cfg.DistFS.Open(cleanPath); err == nil {
				info, statErr := f.Stat()
				f.Close()
				if statErr == nil && !info.IsDir() {
					fileServer.ServeHTTP(w, r)
					return
				}
			}
			// SPA fallback to index.html for client-side routes like /admin
			if indexFile, err := cfg.DistFS.Open("index.html"); err == nil {
				defer indexFile.Close()
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = io.Copy(w, indexFile)
				return
			}
			http.NotFound(w, r)
		})
	}

	return &App{
		Handler:     mux,
		DB:          conn,
		Broadcaster: b,
		Icecast:     iceMgr,
	}, nil
}
