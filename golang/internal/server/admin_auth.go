package server

import (
	"database/sql"
	"net/http"
	"strings"

	"radio_for_all/internal/auth"
)

func (s *Server) handleAdminMe(w http.ResponseWriter, r *http.Request) {
	admin := auth.GetAdminFromRequest(r, s.Secret, s.DB)
	if admin == nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": false,
			"admin":         nil,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"admin":         admin,
	})
}

func (s *Server) handleAdminLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Username and password are required")
		return
	}
	username := strings.TrimSpace(body.Username)
	if username == "" || body.Password == "" {
		writeError(w, http.StatusBadRequest, "Username and password are required")
		return
	}

	var id, tokenVer int64
	var uname, pwHash string
	var mustChange int
	err := s.DB.QueryRow(
		"SELECT id, username, password_hash, must_change_password, COALESCE(token_version, 1) FROM admins WHERE username = ?",
		username,
	).Scan(&id, &uname, &pwHash, &mustChange, &tokenVer)
	if err == sql.ErrNoRows || !auth.VerifyPassword(body.Password, pwHash) {
		writeError(w, http.StatusUnauthorized, "Invalid username or password")
		return
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	token, err := auth.CreateSessionTokenWithVersion(id, uname, tokenVer, s.Secret)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to create session")
		return
	}
	auth.SetSessionCookie(w, token)

	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"admin": auth.AdminUser{
			ID:                 id,
			Username:           uname,
			MustChangePassword: mustChange != 0,
		},
	})
}

func (s *Server) handleAdminLogout(w http.ResponseWriter, _ *http.Request) {
	auth.ClearSessionCookie(w)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminChangePassword(w http.ResponseWriter, r *http.Request, admin *auth.AdminUser) {
	var body struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
		NewUsername     string `json:"newUsername"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	if body.CurrentPassword == "" || len(body.NewPassword) < 6 {
		writeError(w, http.StatusBadRequest, "Current password and new password (min 6 chars) are required")
		return
	}

	var storedHash string
	err := s.DB.QueryRow("SELECT password_hash FROM admins WHERE id = ?", admin.ID).Scan(&storedHash)
	if err != nil || !auth.VerifyPassword(body.CurrentPassword, storedHash) {
		writeError(w, http.StatusUnauthorized, "Current password is incorrect")
		return
	}

	targetUsername := admin.Username
	if trimmed := strings.TrimSpace(body.NewUsername); len(trimmed) >= 3 {
		targetUsername = trimmed
	}

	newHash, err := auth.HashPassword(body.NewPassword)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to hash password")
		return
	}

	if _, err := s.DB.Exec(
		"UPDATE admins SET username = ?, password_hash = ?, must_change_password = 0, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?",
		targetUsername, newHash, admin.ID,
	); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	var nextVer int64 = 2
	_ = s.DB.QueryRow("SELECT COALESCE(token_version, 1) FROM admins WHERE id = ?", admin.ID).Scan(&nextVer)
	token, err := auth.CreateSessionTokenWithVersion(admin.ID, targetUsername, nextVer, s.Secret)
	if err == nil {
		auth.SetSessionCookie(w, token)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"admin": auth.AdminUser{
			ID:                 admin.ID,
			Username:           targetUsername,
			MustChangePassword: false,
		},
	})
}
