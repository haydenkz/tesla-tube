package httpapi

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/haydenkz/tesla-tube/server/internal/auth"
	"github.com/haydenkz/tesla-tube/server/internal/config"
	"github.com/haydenkz/tesla-tube/server/internal/providers/youtube"
	"github.com/haydenkz/tesla-tube/server/internal/streaming"
)

type Server struct {
	cfg      config.Config
	authMgr  *auth.Manager
	youtube  *youtube.Provider
	streamer *streaming.MpegTsStreamer
	mux      *http.ServeMux
}

func New(cfg config.Config, yt *youtube.Provider, st *streaming.MpegTsStreamer) *Server {
	s := &Server{
		cfg:      cfg,
		authMgr:  auth.NewManager(cfg.AccessPin, cfg.SessionSecret),
		youtube:  yt,
		streamer: st,
		mux:      http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		s.mux.ServeHTTP(w, r)
	})
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/auth/status", s.handleAuthStatus)
	s.mux.HandleFunc("POST /api/auth/login", s.handleAuthLogin)
	s.mux.HandleFunc("POST /api/auth/logout", s.handleAuthLogout)

	s.mux.Handle("GET /api/youtube/search", s.authMgr.Middleware(http.HandlerFunc(s.handleYouTubeSearch)))
	s.mux.Handle("GET /api/youtube/info/{id}", s.authMgr.Middleware(http.HandlerFunc(s.handleYouTubeInfo)))
	s.mux.Handle("GET /api/youtube/stream/{id}", s.authMgr.Middleware(http.HandlerFunc(s.handleYouTubeStream)))

	// Static SPA fallback if web/dist exists
	s.mux.HandleFunc("/", s.handleStatic)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"activeStreams": s.streamer.ActiveCount(),
		"maxStreams":    s.streamer.MaxStreams(),
		"authRequired":  s.authMgr.Required(),
	})
}

func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"required":      s.authMgr.Required(),
		"authenticated": s.authMgr.IsAuthenticated(r),
	})
}

func (s *Server) handleAuthLogin(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var body struct {
		Pin string `json:"pin"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	status, errMsg := s.authMgr.TryLogin(r, w, body.Pin)
	if status != http.StatusOK {
		writeJSON(w, status, map[string]string{"error": errMsg})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	s.authMgr.Logout(r, w)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleYouTubeSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Missing search query parameter 'q'"})
		return
	}
	limit := 16
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	items, err := s.youtube.Search(r.Context(), q, limit)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleYouTubeInfo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !youtube.IsValidID(id) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid YouTube video ID"})
		return
	}
	resolved, err := s.youtube.Resolve(r.Context(), id, false)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, resolved.ToPublic())
}

func (s *Server) handleYouTubeStream(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !youtube.IsValidID(id) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid YouTube video ID"})
		return
	}

	requestedQuality := strings.TrimSpace(r.URL.Query().Get("quality"))
	startSec := 0.0
	if rawT := r.URL.Query().Get("t"); rawT != "" {
		if v, err := strconv.ParseFloat(rawT, 64); err == nil && v > 0 {
			startSec = v
		}
	}

	resolved, err := s.youtube.Resolve(r.Context(), id, false)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}

	quality, ok := youtube.PickQuality(resolved.Qualities, requestedQuality, resolved.DefaultQuality)
	if !ok {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "No playable quality available"})
		return
	}

	res := s.streamer.StreamToResponse(r.Context(), w, quality, startSec, resolved.IsLive)

	// Transparent single retry if cached YouTube URL expired before bytes were sent
	if !res.Started && r.Context().Err() == nil {
		log.Printf("[stream] %s (%s) first attempt failed before headers: %s — refreshing yt-dlp URLs", id, quality.FormatID, res.Stderr)
		s.youtube.Invalidate(id)
		resolved, err = s.youtube.Resolve(r.Context(), id, true)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}
		quality, ok = youtube.PickQuality(resolved.Qualities, requestedQuality, resolved.DefaultQuality)
		if !ok {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": "No playable quality available"})
			return
		}
		res = s.streamer.StreamToResponse(r.Context(), w, quality, startSec, resolved.IsLive)
	}

	if !res.Started && r.Context().Err() == nil {
		log.Printf("[stream] %s (%s) failed after retry: %s", id, quality.FormatID, res.Stderr)
		msg := res.Stderr
		if msg == "" {
			msg = "Unable to open media stream from YouTube"
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": msg})
	}
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Not found"})
		return
	}
	if s.cfg.StaticDir == "" {
		http.NotFound(w, r)
		return
	}
	indexPath := filepath.Join(s.cfg.StaticDir, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
		http.NotFound(w, r)
		return
	}

	cleanPath := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
	if cleanPath != "." && cleanPath != "" {
		candidate := filepath.Join(s.cfg.StaticDir, cleanPath)
		// Prevent directory traversal outside StaticDir
		rel, err := filepath.Rel(s.cfg.StaticDir, candidate)
		if err == nil && !strings.HasPrefix(rel, "..") {
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				if strings.HasPrefix(cleanPath, "assets/") {
					w.Header().Set("Cache-Control", "public, max-age=604800, immutable")
				} else {
					w.Header().Set("Cache-Control", "no-cache")
				}
				http.ServeFile(w, r, candidate)
				return
			}
		}
	}

	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, indexPath)
}
