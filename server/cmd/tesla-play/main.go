package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/haydenkz/tesla-tube/server/internal/config"
	"github.com/haydenkz/tesla-tube/server/internal/httpapi"
	"github.com/haydenkz/tesla-tube/server/internal/providers/youtube"
	"github.com/haydenkz/tesla-tube/server/internal/streaming"
)

func main() {
	cfg := config.Load()

	yt := youtube.NewProvider(cfg.YtDlpPath, cfg.YtDlpCookies, cfg.CacheTTL)
	st := streaming.NewMpegTsStreamer(cfg.FfmpegPath, cfg.MaxStreams)
	api := httpapi.New(cfg, yt, st)

	addr := fmt.Sprintf("0.0.0.0:%d", cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
		WriteTimeout:      0, // Streaming MPEG-TS responses stay open indefinitely
		IdleTimeout:       65 * time.Second,
	}

	authLabel := "disabled"
	if cfg.AccessPin != "" {
		authLabel = "enabled"
	}
	log.Printf("[tesla-play] Go server listening on http://%s (PIN auth: %s, max streams: %d)", addr, authLabel, cfg.MaxStreams)

	errCh := make(chan error, 1)
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		log.Fatalf("[tesla-play] server error: %v", err)
	case sig := <-sigCh:
		log.Printf("[tesla-play] received %s, shutting down...", sig)
		st.KillAll()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}
}
