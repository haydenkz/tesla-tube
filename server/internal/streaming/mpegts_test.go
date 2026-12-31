package streaming

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/haydenkz/tesla-tube/server/internal/providers/youtube"
)

func TestBuildFFmpegArgs(t *testing.T) {
	q := youtube.QualityOption{
		Label:               "720p",
		VideoURL:            "https://v.example/vid",
		AudioURL:            "https://a.example/aud",
		IsMuxed:             false,
		NeedsVideoTranscode: false,
		NeedsAudioTranscode: false,
	}

	args := BuildFFmpegArgs(q, 45.5, false)
	if !slices.Contains(args, "-ss") || !slices.Contains(args, "45.500") {
		t.Fatalf("expected -ss 45.500 in args: %v", args)
	}
	if !slices.Contains(args, "copy") || !slices.Contains(args, "h264_mp4toannexb") {
		t.Fatalf("expected copy + h264_mp4toannexb in args: %v", args)
	}
	if !slices.Contains(args, "mpegts") {
		t.Fatalf("expected mpegts output in args: %v", args)
	}

	qHls := youtube.QualityOption{
		Label:               "720p",
		VideoURL:            "https://hls.example/v.m3u8",
		AudioURL:            "https://hls.example/a.m3u8",
		UserAgent:           "Mozilla/5.0 Test",
		IsHLS:               true,
		IsMuxed:             false,
		NeedsVideoTranscode: false,
		NeedsAudioTranscode: false,
	}
	hlsArgs := BuildFFmpegArgs(qHls, 30, false)
	if slices.Contains(hlsArgs, "h264_mp4toannexb") {
		t.Fatalf("HLS stream should not use h264_mp4toannexb: %v", hlsArgs)
	}
	if !slices.Contains(hlsArgs, "-http_persistent") || !slices.Contains(hlsArgs, "-user_agent") {
		t.Fatalf("expected -http_persistent and -user_agent for HLS: %v", hlsArgs)
	}

	qTranscode := q
	qTranscode.NeedsVideoTranscode = true
	qTranscode.NeedsAudioTranscode = true
	tArgs := BuildFFmpegArgs(qTranscode, 0, true)
	if slices.Contains(tArgs, "-ss") {
		t.Fatalf("live stream must not contain -ss: %v", tArgs)
	}
	if !slices.Contains(tArgs, "libx264") || !slices.Contains(tArgs, "aac") {
		t.Fatalf("expected libx264 + aac transcode fallback: %v", tArgs)
	}
}

func TestStreamCancellationCleansUpFFmpeg(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}

	// Generate a tiny local mp4 fixture so ffmpeg streams cleanly without network
	tmpFile := t.TempDir() + "/sample.mp4"
	gen := exec.Command("ffmpeg",
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25:duration=5",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=5",
		"-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
		"-c:a", "aac", "-b:a", "64k",
		"-y", tmpFile,
	)
	if out, err := gen.CombinedOutput(); err != nil {
		t.Fatalf("failed generating fixture: %v (%s)", err, string(out))
	}

	streamer := NewMpegTsStreamer("ffmpeg", 2)
	q := youtube.QualityOption{
		Label:               "360p",
		VideoURL:            tmpFile,
		IsMuxed:             true,
		NeedsVideoTranscode: false,
		NeedsAudioTranscode: false,
	}

	// Run streaming via real HTTP server so we can cancel mid-stream
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		streamer.StreamToResponse(r.Context(), w, q, 0, true)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET stream failed: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "video/mp2t" {
		t.Fatalf("Content-Type = %q, want video/mp2t", ct)
	}

	buf := make([]byte, 188*4)
	n, err := resp.Body.Read(buf)
	if err != nil || n == 0 {
		t.Fatalf("expected MPEG-TS bytes, got n=%d err=%v", n, err)
	}
	if buf[0] != 0x47 {
		t.Fatalf("first byte = 0x%02x, want MPEG-TS sync byte 0x47", buf[0])
	}

	// Close early and confirm ffmpeg exits and ActiveCount returns to 0
	_ = resp.Body.Close()
	cancel()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if streamer.ActiveCount() == 0 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("expected ActiveCount to return to 0 after cancel, still %d", streamer.ActiveCount())
}
