# tesla-tube

A self-hosted YouTube player built for the Tesla in-car browser. Video decodes via **WebCodecs (`VideoDecoder`)** onto a **2D `OffscreenCanvas`** inside a Web Worker on a `setTimeout` presentation loop, synced to a **Web Audio API** (`AudioDecoder` + `AudioContext`) master clock — with **zero `<video>` or `<audio>` HTML tags**.

> **Safety & Legal Notice:** Intended strictly for **passengers** or use while **parked**. Drivers must never watch or operate video playback while driving and must obey all local traffic laws.

## Architecture

1. **Go Backend (`server/`):** Zero-dependency Go HTTP server that resolves YouTube search and original-language HLS (`m3u8_native`) H.264 + AAC formats via `yt-dlp`, then pipes same-origin **MPEG-TS (`video/mp2t`)** using `ffmpeg -c copy` (near-zero CPU remuxing, with automatic transcode fallback when needed).
2. **Off-Main-Thread Worker (`web/src/player/player.worker.ts`):** Streams MPEG-TS with `fetch().body.getReader()`, demuxes 188-byte TS packets into H.264 AVCC + AAC ADTS frames, decodes via WebCodecs `VideoDecoder`, and draws `VideoFrame`s onto a 2D `OffscreenCanvas` using a `setTimeout` loop (surviving Tesla Drive-mode `requestAnimationFrame` throttling) and a smooth PLL clock.
3. **Web Audio Engine (`web/src/player/audioEngine.ts`):** Decodes AAC on the main thread via WebCodecs `AudioDecoder` (with `AudioContext.decodeAudioData` fallback), schedules PCM via `AudioBufferSourceNode`, and reports exact speaker-output timestamps back to the worker.

## Quick Start (Prebuilt Container + Cloudflare Tunnel)

Prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images are published to GitHub Container Registry:

```bash
docker pull ghcr.io/haydenkz/tesla-tube:latest
```

WebCodecs (`VideoDecoder`) requires **HTTPS** (`SecureContext`) in the Tesla browser.

### Instant HTTPS Test (`trycloudflare.com`, no account needed)
```bash
docker compose --profile quick-tunnel up
```
Open the `https://<random>.trycloudflare.com` URL printed in the logs in your Tesla browser.

### Permanent Custom Domain
1. Create a Cloudflare Zero Trust Tunnel pointing your hostname (e.g. `play.yourdomain.com`) to `http://tesla-play:3000`.
2. Copy `.env.example` to `.env`, set `CLOUDFLARE_TUNNEL_TOKEN`, and optionally set `ACCESS_PIN` and `SESSION_SECRET`.
3. Start the stack:
```bash
cp .env.example .env
docker compose --profile tunnel up -d
```

## Local Development

Requires **Go 1.24+**, **Node.js 22+**, **ffmpeg**, and **yt-dlp**.

```bash
npm install
npm run dev
```

- Frontend (Vite dev + API proxy): `http://localhost:5173`
- Go Backend: `http://localhost:3000`
- Production build & start: `npm run build && npm start`

## Verification

```bash
npm run typecheck
npm test
npm run build
```

Tap the activity icon in the top-right header to open **Diagnostics** and confirm `SecureContext`, `OffscreenCanvas`, `VideoDecoder`, `AudioDecoder`, backend health, and `0` native `<video>`/`<audio>` elements.
