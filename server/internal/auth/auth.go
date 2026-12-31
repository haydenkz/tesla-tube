package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	SessionCookieName = "tp_session"
	sessionTTL        = 30 * 24 * time.Hour
	maxFailedAttempts = 6
	rateWindow        = time.Minute
)

func VerifyPin(expected, provided string) bool {
	if expected == "" || provided == "" {
		return false
	}
	h1 := sha256.Sum256([]byte(expected))
	h2 := sha256.Sum256([]byte(provided))
	return subtle.ConstantTimeCompare(h1[:], h2[:]) == 1
}

func CreateSessionToken(secret string, now time.Time) string {
	expMs := now.Add(sessionTTL).UnixMilli()
	payload := strconv.FormatInt(expMs, 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	sig := hex.EncodeToString(mac.Sum(nil))
	return payload + "." + sig
}

func VerifySessionToken(token, secret string, now time.Time) bool {
	if token == "" || secret == "" {
		return false
	}
	payload, sigHex, ok := strings.Cut(token, ".")
	if !ok || payload == "" || len(sigHex) != 64 {
		return false
	}
	expMs, err := strconv.ParseInt(payload, 10, 64)
	if err != nil || expMs <= now.UnixMilli() {
		return false
	}
	sigBytes, err := hex.DecodeString(sigHex)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	expected := mac.Sum(nil)
	return hmac.Equal(sigBytes, expected)
}

func IsRequestSecure(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	proto := r.Header.Get("X-Forwarded-Proto")
	if proto != "" {
		first := strings.TrimSpace(strings.Split(proto, ",")[0])
		return strings.EqualFold(first, "https")
	}
	return false
}

func ClientIP(r *http.Request) string {
	if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" {
		return cf
	}
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		return strings.TrimSpace(strings.Split(xff, ",")[0])
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

type RateLimiter struct {
	mu       sync.Mutex
	attempts map[string][]time.Time
}

func NewRateLimiter() *RateLimiter {
	return &RateLimiter{attempts: make(map[string][]time.Time)}
}

func (rl *RateLimiter) pruneLocked(key string, now time.Time) []time.Time {
	list := rl.attempts[key]
	if len(list) == 0 {
		return nil
	}
	cutoff := now.Add(-rateWindow)
	kept := list[:0]
	for _, ts := range list {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(rl.attempts, key)
		return nil
	}
	rl.attempts[key] = kept
	return kept
}

func (rl *RateLimiter) IsBlocked(key string, now time.Time) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	return len(rl.pruneLocked(key, now)) >= maxFailedAttempts
}

func (rl *RateLimiter) RecordFailure(key string, now time.Time) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	list := rl.pruneLocked(key, now)
	rl.attempts[key] = append(list, now)
}

func (rl *RateLimiter) Clear(key string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.attempts, key)
}

type Manager struct {
	accessPin     string
	sessionSecret string
	limiter       *RateLimiter
}

func NewManager(accessPin, sessionSecret string) *Manager {
	return &Manager{
		accessPin:     accessPin,
		sessionSecret: sessionSecret,
		limiter:       NewRateLimiter(),
	}
}

func (m *Manager) Required() bool {
	return m.accessPin != ""
}

func (m *Manager) IsAuthenticated(r *http.Request) bool {
	if !m.Required() {
		return true
	}
	c, err := r.Cookie(SessionCookieName)
	if err != nil {
		return false
	}
	return VerifySessionToken(c.Value, m.sessionSecret, time.Now())
}

func (m *Manager) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !m.IsAuthenticated(r) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"Authentication required"}`))
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (m *Manager) TryLogin(r *http.Request, w http.ResponseWriter, pin string) (status int, errMsg string) {
	if !m.Required() {
		return http.StatusOK, ""
	}
	now := time.Now()
	ip := ClientIP(r)
	if m.limiter.IsBlocked(ip, now) {
		return http.StatusTooManyRequests, "Too many PIN attempts. Wait a minute and try again."
	}
	if !VerifyPin(m.accessPin, strings.TrimSpace(pin)) {
		m.limiter.RecordFailure(ip, now)
		return http.StatusUnauthorized, "Invalid PIN"
	}
	m.limiter.Clear(ip)
	token := CreateSessionToken(m.sessionSecret, now)
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   IsRequestSecure(r),
		MaxAge:   int(sessionTTL.Seconds()),
	})
	return http.StatusOK, ""
}

func (m *Manager) Logout(r *http.Request, w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   IsRequestSecure(r),
		MaxAge:   -1,
	})
}
