package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/haydenkz/tesla-tube/server/internal/config"
	"github.com/haydenkz/tesla-tube/server/internal/providers/youtube"
	"github.com/haydenkz/tesla-tube/server/internal/streaming"
)

func TestHealthAndOptionalPinAuth(t *testing.T) {
	cfg := config.Config{
		Port:          3000,
		AccessPin:     "2468",
		SessionSecret: "0123456789abcdef0123456789abcdef",
		MaxStreams:    4,
		YtDlpPath:     "yt-dlp",
		FfmpegPath:    "ffmpeg",
		CacheTTL:      time.Hour,
	}

	yt := youtube.NewProvider(cfg.YtDlpPath, "", cfg.CacheTTL)
	st := streaming.NewMpegTsStreamer(cfg.FfmpegPath, cfg.MaxStreams)
	api := New(cfg, yt, st)

	srv := httptest.NewServer(api.Handler())
	defer srv.Close()

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}

	// 1. Health is always accessible
	resp, err := client.Get(srv.URL + "/api/health")
	if err != nil {
		t.Fatalf("GET /api/health: %v", err)
	}
	var health map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || health["ok"] != true || health["authRequired"] != true {
		t.Fatalf("unexpected health response: %d %+v", resp.StatusCode, health)
	}

	// 2. Protected route rejected before PIN login
	resp, err = client.Get(srv.URL + "/api/youtube/info/aqz-KE-bpKQ")
	if err != nil {
		t.Fatalf("GET /api/youtube/info: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 before login, got %d", resp.StatusCode)
	}

	// 3. Wrong PIN returns 401
	resp, _ = client.Post(srv.URL+"/api/auth/login", "application/json", bytes.NewBufferString(`{"pin":"9999"}`))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong PIN, got %d", resp.StatusCode)
	}

	// 4. Correct PIN sets cookie and unlocks endpoints
	resp, err = client.Post(srv.URL+"/api/auth/login", "application/json", bytes.NewBufferString(`{"pin":"2468"}`))
	if err != nil {
		t.Fatalf("POST /api/auth/login: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on valid PIN, got %d", resp.StatusCode)
	}

	// 5. Invalid video ID rejected with 400 (confirming auth middleware passed!)
	resp, _ = client.Get(srv.URL + "/api/youtube/info/bad-id!")
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid video ID after login, got %d", resp.StatusCode)
	}

	// 6. Logout clears session cookie
	resp, _ = client.Post(srv.URL+"/api/auth/logout", "application/json", nil)
	_ = resp.Body.Close()
	resp, _ = client.Get(srv.URL + "/api/youtube/info/aqz-KE-bpKQ")
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after logout, got %d", resp.StatusCode)
	}
}
