package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"
)

const (
	CookieName   = "rfa_session"
	SessionTTLMs = int64(7 * 24 * 60 * 60 * 1000)
)

type SessionPayload struct {
	AdminID  int64  `json:"adminId"`
	Username string `json:"username"`
	Ver      int64  `json:"ver,omitempty"`
	Exp      int64  `json:"exp"`
}

type AdminUser struct {
	ID                 int64  `json:"id"`
	Username           string `json:"username"`
	MustChangePassword bool   `json:"mustChangePassword"`
}

// HashPassword uses scrypt with Node.js-compatible parameters (N=16384, r=8, p=1, keyLen=64)
// and passes the 32-char hex salt string as UTF-8 bytes so hashes match server/auth.js.
func HashPassword(password string) (string, error) {
	saltBytes := make([]byte, 16)
	if _, err := rand.Read(saltBytes); err != nil {
		return "", err
	}
	saltHex := hex.EncodeToString(saltBytes)
	derived, err := scrypt.Key([]byte(password), []byte(saltHex), 16384, 8, 1, 64)
	if err != nil {
		return "", err
	}
	return saltHex + ":" + hex.EncodeToString(derived), nil
}

func VerifyPassword(password, storedHash string) bool {
	parts := strings.Split(storedHash, ":")
	if len(parts) != 2 {
		return false
	}
	saltHex, keyHex := parts[0], parts[1]
	keyBytes, err := hex.DecodeString(keyHex)
	if err != nil || len(keyBytes) == 0 {
		return false
	}
	derived, err := scrypt.Key([]byte(password), []byte(saltHex), 16384, 8, 1, len(keyBytes))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(keyBytes, derived) == 1
}

func LoadOrCreateSecret(dataDir string) (string, error) {
	if envSecret := os.Getenv("SESSION_SECRET"); envSecret != "" {
		return envSecret, nil
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return "", err
	}
	secretPath := filepath.Join(dataDir, ".session_secret")
	if b, err := os.ReadFile(secretPath); err == nil {
		if existing := strings.TrimSpace(string(b)); existing != "" {
			return existing, nil
		}
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	secret := hex.EncodeToString(raw)
	if err := os.WriteFile(secretPath, []byte(secret), 0o600); err != nil {
		return "", err
	}
	return secret, nil
}

func CreateSessionToken(adminID int64, username, secret string) (string, error) {
	return CreateSessionTokenWithVersion(adminID, username, 1, secret)
}

func CreateSessionTokenWithVersion(adminID int64, username string, tokenVersion int64, secret string) (string, error) {
	payload := SessionPayload{
		AdminID:  adminID,
		Username: username,
		Ver:      tokenVersion,
		Exp:      time.Now().UnixMilli() + SessionTTLMs,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(encoded))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return encoded + "." + sig, nil
}

func VerifySessionToken(token, secret string) *SessionPayload {
	if token == "" {
		return nil
	}
	dotIdx := strings.IndexByte(token, '.')
	if dotIdx <= 0 {
		return nil
	}
	encoded := token[:dotIdx]
	sig := token[dotIdx+1:]

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(encoded))
	expectedSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))

	if len(sig) != len(expectedSig) || subtle.ConstantTimeCompare([]byte(sig), []byte(expectedSig)) != 1 {
		return nil
	}

	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil
	}
	var payload SessionPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil
	}
	if payload.Exp <= time.Now().UnixMilli() || payload.AdminID <= 0 {
		return nil
	}
	return &payload
}

func SetSessionCookie(w http.ResponseWriter, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   int(SessionTTLMs / 1000),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

func ClearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   0,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

func GetAdminFromRequest(r *http.Request, secret string, db *sql.DB) *AdminUser {
	cookie, err := r.Cookie(CookieName)
	if err != nil || cookie.Value == "" {
		return nil
	}
	session := VerifySessionToken(cookie.Value, secret)
	if session == nil {
		return nil
	}
	var admin AdminUser
	var mustChange int
	var tokenVer int64
	err = db.QueryRow(
		`SELECT id, username, must_change_password, COALESCE(token_version, 1) FROM admins WHERE id = ?`,
		session.AdminID,
	).Scan(&admin.ID, &admin.Username, &mustChange, &tokenVer)
	if err != nil {
		return nil
	}
	if session.Ver > 0 && session.Ver != tokenVer {
		return nil
	}
	if session.Ver == 0 && tokenVer > 1 {
		return nil
	}
	admin.MustChangePassword = mustChange != 0
	return &admin
}
