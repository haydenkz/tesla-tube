package youtube

import "testing"

func intPtr(v int) *int { return &v }

func TestExtractID(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"aqz-KE-bpKQ", "aqz-KE-bpKQ"},
		{"https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=42s", "aqz-KE-bpKQ"},
		{"https://youtu.be/aqz-KE-bpKQ?si=abc", "aqz-KE-bpKQ"},
		{"https://m.youtube.com/shorts/aqz-KE-bpKQ", "aqz-KE-bpKQ"},
		{"https://youtube.com/live/aqz-KE-bpKQ", "aqz-KE-bpKQ"},
		{"https://youtube.com/embed/aqz-KE-bpKQ", "aqz-KE-bpKQ"},
		{"https://evil.com/watch?v=aqz-KE-bpKQ", ""},
		{"aqz-KE-bpKQ; rm -rf /", ""},
		{"not a url", ""},
	}
	for _, tc := range cases {
		if got := ExtractID(tc.in); got != tc.want {
			t.Errorf("ExtractID(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSelectFormatsPrefersHlsAndOriginalAudioOverDubbed(t *testing.T) {
	raw := RawInfo{
		ID:       "0e3GPea1Tyg",
		Title:    "Multi-Language Video",
		Language: "en-US",
		Formats: []RawFormat{
			// Dubbed HLS audio tracks (Korean, Japanese)
			{FormatID: "234-8", URL: "https://hls/ja", Protocol: "m3u8_native", VCodec: "none", Language: "ja", FormatNote: "日本語 - dubbed"},
			{FormatID: "234-9", URL: "https://hls/ko", Protocol: "m3u8_native", VCodec: "none", Language: "ko", FormatNote: "한국어 - dubbed"},
			// Low-bitrate original HLS audio
			{FormatID: "233-23", URL: "https://hls/en-low", Protocol: "m3u8_native", VCodec: "none", Language: "en-US", LanguagePreference: intPtr(10), FormatNote: "American English - original (original)"},
			// High-bitrate original HLS audio (must win!)
			{FormatID: "234-23", URL: "https://hls/en-high", Protocol: "m3u8_native", VCodec: "none", Language: "en-US", LanguagePreference: intPtr(10), FormatNote: "American English - original (original)"},
			// HLS H.264 video tracks
			{FormatID: "230", URL: "https://hls/360", Protocol: "m3u8_native", VCodec: "avc1.4D401E", ACodec: "none", Height: 360, FPS: 24, TBR: 400},
			{FormatID: "232", URL: "https://hls/720", Protocol: "m3u8_native", VCodec: "avc1.4D401F", ACodec: "none", Height: 720, FPS: 24, TBR: 1200},
			{FormatID: "270", URL: "https://hls/1080", Protocol: "m3u8_native", VCodec: "avc1.640028", ACodec: "none", Height: 1080, FPS: 24, TBR: 3200},
			// Direct HTTPS DASH tracks (would 403 without PO token; HLS should be preferred)
			{FormatID: "136", URL: "https://dash/720", Protocol: "https", VCodec: "avc1.4D401F", ACodec: "none", Height: 720, FPS: 24, TBR: 1200},
			{FormatID: "140-11", URL: "https://dash/ko", Protocol: "https", VCodec: "none", ACodec: "mp4a.40.2", ABR: 129.478, Language: "ko", LanguagePreference: intPtr(-1), FormatNote: "Korean, medium"},
			{FormatID: "140-23", URL: "https://dash/en", Protocol: "https", VCodec: "none", ACodec: "mp4a.40.2", ABR: 129.475, Language: "en-US", LanguagePreference: intPtr(10), FormatNote: "English (US) original (default), medium"},
		},
	}

	qualities, def := SelectFormats(raw)
	if len(qualities) != 3 || def != "720p" {
		t.Fatalf("got %d qualities (def=%q), want 3 (def=720p)", len(qualities), def)
	}
	for _, q := range qualities {
		if !q.IsHLS {
			t.Errorf("expected HLS preference for %s", q.Label)
		}
		if q.AudioURL != "https://hls/en-high" {
			t.Errorf("quality %s picked wrong audio %q, want https://hls/en-high (original)", q.Label, q.AudioURL)
		}
	}
}

func TestSelectFormatsDashPicksOriginalOverHigherBitrateDub(t *testing.T) {
	raw := RawInfo{
		ID:       "aqz-KE-bpKQ",
		Title:    "DASH Only Video",
		Language: "en-US",
		Formats: []RawFormat{
			// Dubbed Korean/Japanese have slightly higher abr (129.478) than English original (129.475)
			{FormatID: "140-11", URL: "https://cdn/audio-ko", Protocol: "https", VCodec: "none", ACodec: "mp4a.40.2", ABR: 129.478, Language: "ko", LanguagePreference: intPtr(-1), FormatNote: "Korean, medium"},
			{FormatID: "140-13", URL: "https://cdn/audio-ja", Protocol: "https", VCodec: "none", ACodec: "mp4a.40.2", ABR: 129.478, Language: "ja", LanguagePreference: intPtr(-1), FormatNote: "Japanese, medium"},
			{FormatID: "140-drc", URL: "https://cdn/audio-en-drc", Protocol: "https", VCodec: "none", ACodec: "mp4a.40.2", ABR: 129.475, Language: "en-US", LanguagePreference: intPtr(10), FormatNote: "English (US) original (default), medium, DRC"},
			{FormatID: "140-23", URL: "https://cdn/audio-en", Protocol: "https", VCodec: "none", ACodec: "mp4a.40.2", ABR: 129.475, Language: "en-US", LanguagePreference: intPtr(10), FormatNote: "English (US) original (default), medium"},
			{FormatID: "136", URL: "https://cdn/720", Protocol: "https", VCodec: "avc1.4D401F", ACodec: "none", Height: 720, FPS: 30, TBR: 1200},
		},
	}

	qualities, def := SelectFormats(raw)
	if len(qualities) != 1 || def != "720p" {
		t.Fatalf("got %d qualities (def=%q), want 1 (720p)", len(qualities), def)
	}
	if qualities[0].AudioURL != "https://cdn/audio-en" {
		t.Fatalf("picked audio %q, want https://cdn/audio-en (non-DRC original)", qualities[0].AudioURL)
	}
}

func TestSelectFormatsFallbackTranscode(t *testing.T) {
	raw := RawInfo{
		ID: "test1234567",
		Formats: []RawFormat{
			{FormatID: "251", URL: "https://cdn/opus", Protocol: "https", VCodec: "none", ACodec: "opus", ABR: 160},
			{FormatID: "247", URL: "https://cdn/vp9", Protocol: "https", VCodec: "vp9", ACodec: "none", Height: 720, FPS: 30, TBR: 1500},
		},
	}
	qualities, def := SelectFormats(raw)
	if len(qualities) != 1 || def != "720p" {
		t.Fatalf("expected 1 fallback quality (720p), got %+v (def=%s)", qualities, def)
	}
	if !qualities[0].NeedsVideoTranscode || !qualities[0].NeedsAudioTranscode {
		t.Fatalf("expected video and audio transcode fallback flags")
	}
}
