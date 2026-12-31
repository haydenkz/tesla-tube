package config

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Port          int
	AccessPin     string
	SessionSecret string
	MaxStreams    int
	YtDlpPath     string
	FfmpegPath    string
	YtDlpCookies  string
	CacheTTL      time.Duration
	StaticDir     string
}

// loadDotEnv loads simple KEY=VALUE lines into the process environment without
// overwriting already-set environment variables.
func loadDotEnv(paths ...string) {
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			key, val, ok := strings.Cut(line, "=")
			if !ok {
				continue
			}
			key = strings.TrimSpace(key)
			val = strings.TrimSpace(val)
			if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
				val = val[1 : len(val)-1]
			}
			if key != "" && os.Getenv(key) == "" {
				_ = os.Setenv(key, val)
			}
		}
		_ = f.Close()
	}
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v <= 0 {
		return fallback
	}
	return v
}

func envStr(key, fallback string) string {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	return raw
}

func resolveStaticDir() string {
	if custom := strings.TrimSpace(os.Getenv("STATIC_DIR")); custom != "" {
		return custom
	}
	candidates := []string{
		"web/dist",
		"../web/dist",
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			abs, err := filepath.Abs(c)
			if err == nil {
				return abs
			}
			return c
		}
	}
	return "web/dist"
}

func randomSecret() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func Load() Config {
	loadDotEnv(".env", "../.env")

	secret := strings.TrimSpace(os.Getenv("SESSION_SECRET"))
	if len(secret) < 16 {
		secret = randomSecret()
	}

	return Config{
		Port:          envInt("PORT", 3000),
		AccessPin:     strings.TrimSpace(os.Getenv("ACCESS_PIN")),
		SessionSecret: secret,
		MaxStreams:    envInt("MAX_STREAMS", 4),
		YtDlpPath:     envStr("YT_DLP_PATH", "yt-dlp"),
		FfmpegPath:    envStr("FFMPEG_PATH", "ffmpeg"),
		YtDlpCookies:  strings.TrimSpace(os.Getenv("YT_DLP_COOKIES")),
		CacheTTL:      90 * time.Minute,
		StaticDir:     resolveStaticDir(),
	}
}
