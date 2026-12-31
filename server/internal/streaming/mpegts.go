package streaming

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"math"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/haydenkz/tesla-tube/server/internal/providers/youtube"
)

func BuildFFmpegArgs(quality youtube.QualityOption, startSec float64, isLive bool) []string {
	safeStart := 0.0
	if !isLive && !math.IsNaN(startSec) && !math.IsInf(startSec, 0) && startSec > 0 {
		safeStart = startSec
	}

	args := []string{"-hide_banner", "-loglevel", "error"}

	appendInputOpts := func(url string) {
		if strings.HasPrefix(url, "http://") || strings.HasPrefix(url, "https://") {
			if quality.UserAgent != "" {
				args = append(args, "-user_agent", quality.UserAgent)
			}
			if quality.IsHLS {
				args = append(args, "-http_persistent", "1")
			} else if !isLive {
				args = append(args,
					"-reconnect", "1",
					"-reconnect_streamed", "1",
					"-reconnect_delay_max", "5",
				)
			}
		}
		if safeStart > 0 {
			args = append(args, "-ss", strconv.FormatFloat(safeStart, 'f', 3, 64))
		}
		args = append(args, "-i", url)
	}

	// Input 0: Video (or muxed stream)
	appendInputOpts(quality.VideoURL)

	// Input 1: Separate audio stream (HLS or DASH)
	if !quality.IsMuxed && quality.AudioURL != "" {
		appendInputOpts(quality.AudioURL)
		args = append(args, "-map", "0:v:0", "-map", "1:a:0")
	} else {
		args = append(args, "-map", "0:v:0", "-map", "0:a:0?")
	}

	// Video codec: copy H.264 directly (zero transcode CPU), or fallback to ultrafast x264
	if !quality.NeedsVideoTranscode {
		args = append(args, "-c:v", "copy")
		// MP4/DASH H.264 uses AVCC length prefixes and needs conversion to Annex-B for MPEG-TS;
		// HLS MPEG-TS segments are already Annex-B.
		if !quality.IsHLS && !isLive {
			args = append(args, "-bsf:v", "h264_mp4toannexb")
		}
	} else {
		args = append(args,
			"-c:v", "libx264",
			"-preset", "ultrafast",
			"-tune", "zerolatency",
			"-pix_fmt", "yuv420p",
			"-profile:v", "main",
			"-g", "60",
		)
	}

	// Audio codec: copy AAC-LC directly, or transcode to stereo AAC-LC 44.1kHz
	if !quality.NeedsAudioTranscode {
		args = append(args, "-c:a", "copy")
	} else {
		args = append(args, "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2")
	}

	args = append(args,
		"-mpegts_flags", "+resend_headers",
		"-muxdelay", "0",
		"-muxpreload", "0",
		"-f", "mpegts",
		"pipe:1",
	)
	return args
}

type StreamResult struct {
	Started bool
	Stderr  string
}

type MpegTsStreamer struct {
	ffmpegPath string
	maxStreams int
	sem        chan struct{}
	activeCnt  atomic.Int32

	mu    sync.Mutex
	procs map[*exec.Cmd]struct{}
}

func NewMpegTsStreamer(ffmpegPath string, maxStreams int) *MpegTsStreamer {
	if maxStreams <= 0 {
		maxStreams = 4
	}
	return &MpegTsStreamer{
		ffmpegPath: ffmpegPath,
		maxStreams: maxStreams,
		sem:        make(chan struct{}, maxStreams),
		procs:      make(map[*exec.Cmd]struct{}),
	}
}

func (s *MpegTsStreamer) ActiveCount() int {
	return int(s.activeCnt.Load())
}

func (s *MpegTsStreamer) MaxStreams() int {
	return s.maxStreams
}

func (s *MpegTsStreamer) KillAll() {
	s.mu.Lock()
	cmds := make([]*exec.Cmd, 0, len(s.procs))
	for c := range s.procs {
		cmds = append(cmds, c)
	}
	s.mu.Unlock()

	for _, c := range cmds {
		terminateCmd(c)
	}
}

func terminateCmd(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pgid := cmd.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	go func() {
		time.Sleep(2 * time.Second)
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}()
}

// StreamToResponse spawns ffmpeg and pipes MPEG-TS directly to w.
// If ffmpeg fails before producing any bytes (e.g. expired YouTube URL 403),
// no response headers are written and Result.Started == false so the caller can refresh & retry.
func (s *MpegTsStreamer) StreamToResponse(
	ctx context.Context,
	w http.ResponseWriter,
	quality youtube.QualityOption,
	startSec float64,
	isLive bool,
) StreamResult {
	select {
	case s.sem <- struct{}{}:
		s.activeCnt.Add(1)
		defer func() {
			<-s.sem
			s.activeCnt.Add(-1)
		}()
	default:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = fmt.Fprintf(w, `{"error":"Stream limit reached (%d active streams). Stop another player first."}`, s.maxStreams)
		return StreamResult{Started: true}
	}

	args := BuildFFmpegArgs(quality, startSec, isLive)
	cmd := exec.Command(s.ffmpegPath, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return StreamResult{Started: false, Stderr: err.Error()}
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &limitedWriter{buf: &stderrBuf, limit: 8192}

	if err := cmd.Start(); err != nil {
		return StreamResult{Started: false, Stderr: err.Error()}
	}

	s.mu.Lock()
	s.procs[cmd] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.procs, cmd)
		s.mu.Unlock()
	}()

	// Kill ffmpeg process group immediately if client disconnects
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			terminateCmd(cmd)
		case <-done:
		}
	}()
	defer close(done)

	flusher, canFlush := w.(http.Flusher)
	buf := make([]byte, 32*1024)
	headersSent := false

	for {
		n, readErr := stdout.Read(buf)
		if n > 0 {
			if !headersSent {
				headersSent = true
				effectiveStart := 0.0
				if !isLive && startSec > 0 {
					effectiveStart = startSec
				}
				w.Header().Set("Content-Type", "video/mp2t")
				w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
				w.Header().Set("X-Accel-Buffering", "no")
				w.Header().Set("X-Stream-Start-Sec", strconv.FormatFloat(effectiveStart, 'f', 3, 64))
				w.Header().Set("X-Stream-Quality", quality.Label)
				w.WriteHeader(http.StatusOK)
			}
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				terminateCmd(cmd)
				break
			}
			if canFlush {
				flusher.Flush()
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				terminateCmd(cmd)
			}
			break
		}
	}

	_ = cmd.Wait()
	return StreamResult{
		Started: headersSent || ctx.Err() != nil,
		Stderr:  strings.TrimSpace(stderrBuf.String()),
	}
}

type limitedWriter struct {
	buf   *bytes.Buffer
	limit int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	rem := l.limit - l.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = l.buf.Write(p[:rem])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}
