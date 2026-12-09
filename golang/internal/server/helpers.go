package server

import (
	"database/sql"
	"encoding/json"
	"net/http"

	"radio_for_all/internal/auth"
	"radio_for_all/internal/broadcaster"
	"radio_for_all/internal/icecast"
)

type Server struct {
	DB          *sql.DB
	Secret      string
	Broadcaster *broadcaster.Broadcaster
	IcecastMgr  *icecast.Manager
	UploadsDir  string
	BrandingDir string
}

var imageMimeMap = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif":  "image/gif",
}

var audioExtMimeMap = map[string]string{
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".ogg":  "audio/ogg",
	".oga":  "audio/ogg",
	".opus": "audio/opus",
	".m4a":  "audio/mp4",
	".aac":  "audio/aac",
	".flac": "audio/flac",
	".webm": "audio/webm",
	".weba": "audio/webm",
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func decodeJSONBody(r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(nil, r.Body, 2<<20)
	defer r.Body.Close()
	dec := json.NewDecoder(r.Body)
	return dec.Decode(dst)
}

func (s *Server) requireAdmin(next func(http.ResponseWriter, *http.Request, *auth.AdminUser)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		admin := auth.GetAdminFromRequest(r, s.Secret, s.DB)
		if admin == nil {
			writeError(w, http.StatusUnauthorized, "Authentication required")
			return
		}
		next(w, r, admin)
	}
}
