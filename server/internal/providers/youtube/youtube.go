package youtube

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

var youtubeIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

type SearchItem struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Channel   string   `json:"channel"`
	Duration  *float64 `json:"duration"`
	Thumbnail string   `json:"thumbnail"`
	IsLive    bool     `json:"isLive"`
	ViewCount *int64   `json:"viewCount"`
}

type QualityOption struct {
	Label               string
	Height              int
	FPS                 int
	BitrateKbps         int
	FormatID            string
	VideoURL            string
	AudioURL            string
	UserAgent           string
	IsHLS               bool
	IsMuxed             bool
	NeedsVideoTranscode bool
	NeedsAudioTranscode bool
}

type PublicQuality struct {
	Label       string `json:"label"`
	Height      int    `json:"height"`
	FPS         int    `json:"fps"`
	BitrateKbps int    `json:"bitrateKbps"`
	Remux       bool   `json:"remux"`
}

type ResolvedVideo struct {
	ID             string
	Title          string
	Channel        string
	Duration       *float64
	Thumbnail      string
	IsLive         bool
	Qualities      []QualityOption
	DefaultQuality string
	ResolvedAt     time.Time
}

type PublicVideoInfo struct {
	ID             string          `json:"id"`
	Title          string          `json:"title"`
	Channel        string          `json:"channel"`
	Duration       *float64        `json:"duration"`
	Thumbnail      string          `json:"thumbnail"`
	IsLive         bool            `json:"isLive"`
	Qualities      []PublicQuality `json:"qualities"`
	DefaultQuality string          `json:"defaultQuality"`
}

type RawFormat struct {
	FormatID           string            `json:"format_id"`
	FormatNote         string            `json:"format_note"`
	URL                string            `json:"url"`
	Protocol           string            `json:"protocol"`
	VCodec             string            `json:"vcodec"`
	ACodec             string            `json:"acodec"`
	Language           string            `json:"language"`
	LanguagePreference *int              `json:"language_preference"`
	Height             int               `json:"height"`
	FPS                float64           `json:"fps"`
	TBR                float64           `json:"tbr"`
	ABR                float64           `json:"abr"`
	HTTPHeaders        map[string]string `json:"http_headers"`
}

type RawInfo struct {
	ID          string      `json:"id"`
	Title       string      `json:"title"`
	Uploader    string      `json:"uploader"`
	Channel     string      `json:"channel"`
	Language    string      `json:"language"`
	Duration    *float64    `json:"duration"`
	Thumbnail   string      `json:"thumbnail"`
	IsLive      bool        `json:"is_live"`
	LiveStatus  string      `json:"live_status"`
	ViewCount   *int64      `json:"view_count"`
	URL         string      `json:"url"`
	ManifestURL string      `json:"manifest_url"`
	Formats     []RawFormat `json:"formats"`
	Entries     []RawInfo   `json:"entries"`
}

func IsValidID(id string) bool {
	return youtubeIDRe.MatchString(id)
}

func ExtractID(input string) string {
	trimmed := strings.TrimSpace(input)
	if trimmed == "" {
		return ""
	}
	if youtubeIDRe.MatchString(trimmed) {
		return trimmed
	}

	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return ""
	}
	host := strings.ToLower(strings.TrimPrefix(u.Hostname(), "www."))
	var candidate string

	switch host {
	case "youtu.be":
		parts := splitNonEmpty(u.Path)
		if len(parts) > 0 {
			candidate = parts[0]
		}
	case "youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com":
		if u.Path == "/watch" {
			candidate = u.Query().Get("v")
		} else {
			parts := splitNonEmpty(u.Path)
			if len(parts) >= 2 && (parts[0] == "shorts" || parts[0] == "live" || parts[0] == "embed" || parts[0] == "v") {
				candidate = parts[1]
			}
		}
	}

	if youtubeIDRe.MatchString(candidate) {
		return candidate
	}
	return ""
}

func splitNonEmpty(p string) []string {
	raw := strings.Split(p, "/")
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func pickThumbnail(id, thumb string) string {
	if strings.HasPrefix(thumb, "http://") || strings.HasPrefix(thumb, "https://") {
		return thumb
	}
	return fmt.Sprintf("https://i.ytimg.com/vi/%s/hqdefault.jpg", id)
}

func isDirectHTTP(protocol string) bool {
	return protocol == "https" || protocol == "http"
}

func isHLSProtocol(protocol string) bool {
	return protocol == "m3u8" || protocol == "m3u8_native"
}

func qualityBucket(height, fps int) string {
	switch {
	case height <= 360:
		return "360p"
	case height <= 480:
		return "480p"
	case height <= 720:
		if fps > 35 {
			return "720p60"
		}
		return "720p"
	default:
		return "1080p"
	}
}

func bucketOrder(label string) int {
	switch label {
	case "360p":
		return 1
	case "480p":
		return 2
	case "720p":
		return 3
	case "720p60":
		return 4
	case "1080p":
		return 5
	default:
		return 99
	}
}

func roundInt(v float64, fallback int) int {
	if v <= 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return fallback
	}
	return int(math.Round(v))
}

func maxRate(f RawFormat) float64 {
	if f.ABR > 0 {
		return f.ABR
	}
	return f.TBR
}

func formatUserAgent(f RawFormat) string {
	if f.HTTPHeaders == nil {
		return ""
	}
	if ua, ok := f.HTTPHeaders["User-Agent"]; ok {
		return ua
	}
	return ""
}

// audioLanguageRank computes a strict priority score so the video's ORIGINAL audio
// track is always chosen over YouTube's AI auto-dubbed tracks (Korean, Japanese, etc.).
func audioLanguageRank(f RawFormat, videoLang string) int {
	score := 0
	note := strings.ToLower(f.FormatNote)

	// 1. yt-dlp sets language_preference = 10 for the original/default audio track
	// and -1 for dubbed/non-original tracks.
	if f.LanguagePreference != nil {
		score += (*f.LanguagePreference) * 1000
	}

	// 2. Explicit original/default vs dubbed annotations in format_note
	if strings.Contains(note, "original") {
		score += 5000
	}
	if strings.Contains(note, "default") {
		score += 2000
	}
	if strings.Contains(note, "dubbed") || strings.Contains(note, "auto-dubbed") {
		score -= 8000
	}
	// Avoid audio-described tracks unless nothing else exists
	if strings.Contains(note, "descriptive") || strings.Contains(note, "audio description") {
		score -= 4000
	}

	// 3. Match video's primary language metadata when available
	if videoLang != "" && f.Language != "" {
		vBase := strings.ToLower(strings.Split(videoLang, "-")[0])
		fBase := strings.ToLower(strings.Split(f.Language, "-")[0])
		if strings.EqualFold(videoLang, f.Language) {
			score += 600
		} else if vBase == fBase {
			score += 400
		}
	}

	// 4. Prefer standard (non-DRC) track over DRC at the same language tier
	if !strings.Contains(strings.ToLower(f.FormatID), "drc") && !strings.Contains(note, "drc") {
		score += 50
	}

	return score
}

// pickBestHlsAudio chooses the best original-language AAC HLS audio format (234 high / 233 low).
func pickBestHlsAudio(formats []RawFormat, videoLang string) *RawFormat {
	var cands []RawFormat
	for _, f := range formats {
		if f.URL == "" || !isHLSProtocol(f.Protocol) || f.VCodec != "none" {
			continue
		}
		// YouTube HLS audio formats are 234 (128k AAC-LC high) and 233 (48k AAC low),
		// sometimes with language suffixes like 234-23 or 234-0.
		if strings.HasPrefix(f.FormatID, "234") || strings.HasPrefix(f.FormatID, "233") || strings.HasPrefix(f.ACodec, "mp4a") {
			cands = append(cands, f)
		}
	}
	if len(cands) == 0 {
		return nil
	}

	sort.SliceStable(cands, func(i, j int) bool {
		ri := audioLanguageRank(cands[i], videoLang)
		rj := audioLanguageRank(cands[j], videoLang)
		if ri != rj {
			return ri > rj
		}
		// Prefer 234 (high-bitrate AAC-LC) over 233 (low-bitrate)
		i234 := strings.HasPrefix(cands[i].FormatID, "234")
		j234 := strings.HasPrefix(cands[j].FormatID, "234")
		if i234 != j234 {
			return i234
		}
		return maxRate(cands[i]) > maxRate(cands[j])
	})

	return &cands[0]
}

// pickBestDirectAudio chooses the best original-language direct HTTPS audio format.
func pickBestDirectAudio(formats []RawFormat, videoLang string) (*RawFormat, bool) {
	var cands []RawFormat
	for _, f := range formats {
		if f.URL != "" && isDirectHTTP(f.Protocol) && f.VCodec == "none" && f.ACodec != "" && f.ACodec != "none" {
			cands = append(cands, f)
		}
	}
	if len(cands) == 0 {
		return nil, true
	}

	sort.SliceStable(cands, func(i, j int) bool {
		ri := audioLanguageRank(cands[i], videoLang)
		rj := audioLanguageRank(cands[j], videoLang)
		if ri != rj {
			return ri > rj
		}
		// Within the same language tier, prefer AAC-LC (mp4a.40.2) -> any mp4a -> other
		ci := codecAudioPriority(cands[i].ACodec)
		cj := codecAudioPriority(cands[j].ACodec)
		if ci != cj {
			return ci > cj
		}
		return maxRate(cands[i]) > maxRate(cands[j])
	})

	best := cands[0]
	needsTranscode := !strings.HasPrefix(best.ACodec, "mp4a.40.2")
	return &best, needsTranscode
}

func codecAudioPriority(acodec string) int {
	switch {
	case strings.HasPrefix(acodec, "mp4a.40.2"):
		return 3
	case strings.HasPrefix(acodec, "mp4a"):
		return 2
	default:
		return 1
	}
}

func SelectFormats(raw RawInfo) ([]QualityOption, string) {
	isLive := raw.IsLive || raw.LiveStatus == "is_live"

	// 1. Live streams: muxed HLS manifests
	if isLive {
		byLabel := make(map[string]RawFormat)
		for _, f := range raw.Formats {
			if f.URL == "" || !isHLSProtocol(f.Protocol) {
				continue
			}
			if f.Height <= 0 || f.Height > 1080 {
				continue
			}
			fps := roundInt(f.FPS, 30)
			label := qualityBucket(f.Height, fps)
			prev, ok := byLabel[label]
			isAvc := strings.HasPrefix(f.VCodec, "avc1")
			prevAvc := strings.HasPrefix(prev.VCodec, "avc1")
			if !ok || (isAvc && !prevAvc) || (isAvc == prevAvc && f.TBR > prev.TBR) {
				byLabel[label] = f
			}
		}

		qualities := make([]QualityOption, 0, len(byLabel))
		for label, f := range byLabel {
			isAvc := f.VCodec == "" || f.VCodec == "none" || strings.HasPrefix(f.VCodec, "avc1")
			isAac := f.ACodec == "" || f.ACodec == "none" || strings.HasPrefix(f.ACodec, "mp4a")
			qualities = append(qualities, QualityOption{
				Label:               label,
				Height:              f.Height,
				FPS:                 roundInt(f.FPS, 30),
				BitrateKbps:         roundInt(f.TBR, 2000),
				FormatID:            f.FormatID,
				VideoURL:            f.URL,
				UserAgent:           formatUserAgent(f),
				IsHLS:               true,
				IsMuxed:             true,
				NeedsVideoTranscode: !isAvc,
				NeedsAudioTranscode: !isAac,
			})
		}

		if len(qualities) == 0 && (raw.ManifestURL != "" || raw.URL != "") {
			liveURL := raw.ManifestURL
			if liveURL == "" {
				liveURL = raw.URL
			}
			qualities = append(qualities, QualityOption{
				Label:               "720p",
				Height:              720,
				FPS:                 30,
				BitrateKbps:         2500,
				FormatID:            "live",
				VideoURL:            liveURL,
				IsHLS:               true,
				IsMuxed:             true,
				NeedsVideoTranscode: true,
				NeedsAudioTranscode: true,
			})
		}

		sort.Slice(qualities, func(i, j int) bool {
			return bucketOrder(qualities[i].Label) < bucketOrder(qualities[j].Label)
		})
		return qualities, pickDefaultQuality(qualities)
	}

	byLabel := make(map[string]QualityOption)

	// 2. VOD Primary Path: YouTube HLS (m3u8_native) H.264 + AAC
	// Avoids YouTube's GVS PO-Token 403 Forbidden errors on direct HTTPS DASH URLs,
	// delivers clean H.264 + AAC-LC segments, and remuxes via ffmpeg -c copy at ~0% CPU.
	bestHlsAudio := pickBestHlsAudio(raw.Formats, raw.Language)
	if bestHlsAudio != nil {
		for _, f := range raw.Formats {
			if f.URL == "" || !isHLSProtocol(f.Protocol) || !strings.HasPrefix(f.VCodec, "avc1") {
				continue
			}
			if f.ACodec != "none" || f.Height < 240 || f.Height > 1080 {
				continue
			}
			fps := roundInt(f.FPS, 30)
			label := qualityBucket(f.Height, fps)
			br := roundInt(f.TBR+128, 1200)
			prev, ok := byLabel[label]
			if !ok || f.Height > prev.Height || (f.Height == prev.Height && br > prev.BitrateKbps) {
				byLabel[label] = QualityOption{
					Label:               label,
					Height:              f.Height,
					FPS:                 fps,
					BitrateKbps:         br,
					FormatID:            f.FormatID + "+" + bestHlsAudio.FormatID,
					VideoURL:            f.URL,
					AudioURL:            bestHlsAudio.URL,
					UserAgent:           formatUserAgent(f),
					IsHLS:               true,
					IsMuxed:             false,
					NeedsVideoTranscode: false,
					NeedsAudioTranscode: false,
				}
			}
		}
	}

	// 3. VOD Fallback 1: Direct HTTPS DASH H.264 + AAC-LC (when HLS isn't offered)
	bestDirectAudio, needsAudioTranscode := pickBestDirectAudio(raw.Formats, raw.Language)
	if len(byLabel) == 0 && bestDirectAudio != nil {
		audioRate := maxRate(*bestDirectAudio)
		if audioRate <= 0 {
			audioRate = 128
		}
		for _, f := range raw.Formats {
			if f.URL == "" || !isDirectHTTP(f.Protocol) || !strings.HasPrefix(f.VCodec, "avc1") {
				continue
			}
			if f.ACodec != "none" || f.Height < 240 || f.Height > 1080 {
				continue
			}
			fps := roundInt(f.FPS, 30)
			label := qualityBucket(f.Height, fps)
			br := roundInt(f.TBR+audioRate, 1000)
			prev, ok := byLabel[label]
			if !ok || f.Height > prev.Height || (f.Height == prev.Height && br > prev.BitrateKbps) {
				byLabel[label] = QualityOption{
					Label:               label,
					Height:              f.Height,
					FPS:                 fps,
					BitrateKbps:         br,
					FormatID:            f.FormatID + "+" + bestDirectAudio.FormatID,
					VideoURL:            f.URL,
					AudioURL:            bestDirectAudio.URL,
					UserAgent:           formatUserAgent(f),
					IsHLS:               false,
					IsMuxed:             false,
					NeedsVideoTranscode: false,
					NeedsAudioTranscode: needsAudioTranscode,
				}
			}
		}
	}

	// 4. VOD Fallback 2: Muxed H.264 + AAC (e.g., format 18 360p)
	if len(byLabel) == 0 {
		for _, f := range raw.Formats {
			if f.URL == "" || (!isDirectHTTP(f.Protocol) && !isHLSProtocol(f.Protocol)) {
				continue
			}
			if !strings.HasPrefix(f.VCodec, "avc1") || f.ACodec == "" || f.ACodec == "none" {
				continue
			}
			h := f.Height
			if h <= 0 {
				h = 360
			}
			fps := roundInt(f.FPS, 30)
			label := qualityBucket(h, fps)
			byLabel[label] = QualityOption{
				Label:               label,
				Height:              h,
				FPS:                 fps,
				BitrateKbps:         roundInt(f.TBR, 500),
				FormatID:            f.FormatID,
				VideoURL:            f.URL,
				UserAgent:           formatUserAgent(f),
				IsHLS:               isHLSProtocol(f.Protocol),
				IsMuxed:             true,
				NeedsVideoTranscode: false,
				NeedsAudioTranscode: !strings.HasPrefix(f.ACodec, "mp4a"),
			}
		}
	}

	// 5. VOD Fallback 3: Non-H.264 video (VP9/AV1) -> server transcodes on the fly
	if len(byLabel) == 0 && (bestHlsAudio != nil || bestDirectAudio != nil) {
		chosenAudio := bestHlsAudio
		audioXCode := false
		if chosenAudio == nil {
			chosenAudio = bestDirectAudio
			audioXCode = needsAudioTranscode
		}
		for _, f := range raw.Formats {
			if f.URL == "" || (!isDirectHTTP(f.Protocol) && !isHLSProtocol(f.Protocol)) {
				continue
			}
			if f.VCodec == "" || f.VCodec == "none" || f.ACodec != "none" {
				continue
			}
			if f.Height < 360 || f.Height > 1080 {
				continue
			}
			fps := roundInt(f.FPS, 30)
			label := qualityBucket(f.Height, fps)
			if _, exists := byLabel[label]; !exists {
				byLabel[label] = QualityOption{
					Label:               label,
					Height:              f.Height,
					FPS:                 fps,
					BitrateKbps:         roundInt(f.TBR+128, 1500),
					FormatID:            f.FormatID + "+" + chosenAudio.FormatID,
					VideoURL:            f.URL,
					AudioURL:            chosenAudio.URL,
					UserAgent:           formatUserAgent(f),
					IsHLS:               isHLSProtocol(f.Protocol),
					IsMuxed:             false,
					NeedsVideoTranscode: true,
					NeedsAudioTranscode: audioXCode,
				}
			}
		}
	}

	qualities := make([]QualityOption, 0, len(byLabel))
	for _, q := range byLabel {
		qualities = append(qualities, q)
	}
	sort.Slice(qualities, func(i, j int) bool {
		return bucketOrder(qualities[i].Label) < bucketOrder(qualities[j].Label)
	})

	return qualities, pickDefaultQuality(qualities)
}

func pickDefaultQuality(qualities []QualityOption) string {
	if len(qualities) == 0 {
		return "720p"
	}
	preferred := []string{"720p", "720p60", "480p", "1080p", "360p"}
	for _, pref := range preferred {
		for _, q := range qualities {
			if q.Label == pref {
				return pref
			}
		}
	}
	return qualities[0].Label
}

func (v *ResolvedVideo) ToPublic() PublicVideoInfo {
	qs := make([]PublicQuality, len(v.Qualities))
	for i, q := range v.Qualities {
		qs[i] = PublicQuality{
			Label:       q.Label,
			Height:      q.Height,
			FPS:         q.FPS,
			BitrateKbps: q.BitrateKbps,
			Remux:       !q.NeedsVideoTranscode && !q.NeedsAudioTranscode,
		}
	}
	return PublicVideoInfo{
		ID:             v.ID,
		Title:          v.Title,
		Channel:        v.Channel,
		Duration:       v.Duration,
		Thumbnail:      v.Thumbnail,
		IsLive:         v.IsLive,
		Qualities:      qs,
		DefaultQuality: v.DefaultQuality,
	}
}

func PickQuality(qualities []QualityOption, requested, fallback string) (QualityOption, bool) {
	if len(qualities) == 0 {
		return QualityOption{}, false
	}
	if requested != "" {
		for _, q := range qualities {
			if strings.EqualFold(q.Label, requested) {
				return q, true
			}
		}
	}
	for _, q := range qualities {
		if q.Label == fallback {
			return q, true
		}
	}
	return qualities[0], true
}

type inFlightCall struct {
	done chan struct{}
	val  *ResolvedVideo
	err  error
}

type Provider struct {
	ytDlpPath   string
	cookiesPath string
	cacheTTL    time.Duration

	mu       sync.Mutex
	cache    map[string]*ResolvedVideo
	inFlight map[string]*inFlightCall
}

func NewProvider(ytDlpPath, cookiesPath string, cacheTTL time.Duration) *Provider {
	return &Provider{
		ytDlpPath:   ytDlpPath,
		cookiesPath: cookiesPath,
		cacheTTL:    cacheTTL,
		cache:       make(map[string]*ResolvedVideo),
		inFlight:    make(map[string]*inFlightCall),
	}
}

func (p *Provider) Invalidate(id string) {
	p.mu.Lock()
	delete(p.cache, id)
	p.mu.Unlock()
}

func (p *Provider) Search(ctx context.Context, query string, limit int) ([]SearchItem, error) {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		return []SearchItem{}, nil
	}

	if directID := ExtractID(trimmed); directID != "" {
		resolved, err := p.Resolve(ctx, directID, false)
		if err != nil {
			return nil, err
		}
		return []SearchItem{
			{
				ID:        resolved.ID,
				Title:     resolved.Title,
				Channel:   resolved.Channel,
				Duration:  resolved.Duration,
				Thumbnail: resolved.Thumbnail,
				IsLive:    resolved.IsLive,
			},
		}, nil
	}

	if limit < 1 {
		limit = 16
	}
	if limit > 24 {
		limit = 24
	}

	args := []string{
		"--flat-playlist",
		"--dump-single-json",
		"--no-warnings",
		"--skip-download",
	}
	if p.cookiesPath != "" {
		args = append(args, "--cookies", p.cookiesPath)
	}
	args = append(args, fmt.Sprintf("ytsearch%d:%s", limit, trimmed))

	raw, err := p.runYtDlpJSON(ctx, args, 20*time.Second)
	if err != nil {
		return nil, err
	}

	items := make([]SearchItem, 0, len(raw.Entries))
	for _, e := range raw.Entries {
		if !IsValidID(e.ID) {
			continue
		}
		title := e.Title
		if title == "" {
			title = "Untitled video"
		}
		ch := e.Channel
		if ch == "" {
			ch = e.Uploader
		}
		if ch == "" {
			ch = "YouTube"
		}
		items = append(items, SearchItem{
			ID:        e.ID,
			Title:     title,
			Channel:   ch,
			Duration:  e.Duration,
			Thumbnail: pickThumbnail(e.ID, e.Thumbnail),
			IsLive:    e.IsLive || e.LiveStatus == "is_live",
			ViewCount: e.ViewCount,
		})
	}
	return items, nil
}

func (p *Provider) Resolve(ctx context.Context, id string, forceRefresh bool) (*ResolvedVideo, error) {
	if !IsValidID(id) {
		return nil, errors.New("invalid YouTube video ID")
	}

	p.mu.Lock()
	if !forceRefresh {
		if cached, ok := p.cache[id]; ok && time.Since(cached.ResolvedAt) < p.cacheTTL {
			p.mu.Unlock()
			return cached, nil
		}
		if call, ok := p.inFlight[id]; ok {
			p.mu.Unlock()
			select {
			case <-call.done:
				return call.val, call.err
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
	}

	call := &inFlightCall{done: make(chan struct{})}
	p.inFlight[id] = call
	p.mu.Unlock()

	fetchCtx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	val, err := p.fetchVideoInfo(fetchCtx, id)
	cancel()

	p.mu.Lock()
	if err == nil && val != nil {
		p.cache[id] = val
	}
	if p.inFlight[id] == call {
		delete(p.inFlight, id)
	}
	call.val = val
	call.err = err
	close(call.done)
	p.mu.Unlock()

	return val, err
}

func (p *Provider) fetchVideoInfo(ctx context.Context, id string) (*ResolvedVideo, error) {
	args := []string{
		"-J",
		"--no-playlist",
		"--no-warnings",
		"--skip-download",
	}
	if p.cookiesPath != "" {
		args = append(args, "--cookies", p.cookiesPath)
	}
	args = append(args, "https://www.youtube.com/watch?v="+id)

	raw, err := p.runYtDlpJSON(ctx, args, 25*time.Second)
	if err != nil {
		return nil, err
	}

	qualities, defQuality := SelectFormats(raw)
	if len(qualities) == 0 {
		return nil, errors.New("no playable streams found for this video")
	}

	title := raw.Title
	if title == "" {
		title = "Untitled video"
	}
	channel := raw.Channel
	if channel == "" {
		channel = raw.Uploader
	}
	if channel == "" {
		channel = "YouTube"
	}

	return &ResolvedVideo{
		ID:             id,
		Title:          title,
		Channel:        channel,
		Duration:       raw.Duration,
		Thumbnail:      pickThumbnail(id, raw.Thumbnail),
		IsLive:         raw.IsLive || raw.LiveStatus == "is_live",
		Qualities:      qualities,
		DefaultQuality: defQuality,
		ResolvedAt:     time.Now(),
	}, nil
}

func (p *Provider) runYtDlpJSON(ctx context.Context, args []string, timeout time.Duration) (RawInfo, error) {
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, p.ytDlpPath, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return RawInfo{}, errors.New("yt-dlp timed out")
		}
		errMsg := strings.TrimSpace(stderr.String())
		if errMsg != "" {
			lines := strings.Split(errMsg, "\n")
			return RawInfo{}, errors.New(strings.TrimSpace(lines[len(lines)-1]))
		}
		return RawInfo{}, fmt.Errorf("yt-dlp failed: %w", err)
	}

	out := stdout.Bytes()
	idx := bytes.IndexByte(out, '{')
	if idx < 0 {
		return RawInfo{}, errors.New("yt-dlp returned empty output")
	}

	var parsed RawInfo
	if err := json.Unmarshal(out[idx:], &parsed); err != nil {
		return RawInfo{}, fmt.Errorf("failed to parse yt-dlp JSON: %w", err)
	}
	return parsed, nil
}
