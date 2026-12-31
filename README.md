# tesla-tube

A self-hosted YouTube player built for the Tesla in-car browser. Video decodes via **WebCodecs (`VideoDecoder`)** onto a **2D `OffscreenCanvas`** inside a Web Worker on a `setTimeout` presentation loop, synced to a **Web Audio API** (`AudioDecoder` + `AudioContext`) master clock — with **zero `<video>` or `<audio>` HTML tags**.

> **Safety & Legal Notice:** Intended strictly for **passengers** or use while **parked**. Drivers must never watch or operate video playback while driving and must obey all local traffic laws.

## Architecture

1. **Go Backend (`server/`):** Zero-dependency Go HTTP server that resolves YouTube search and original-language HLS (`m3u8_native`) H.264 + AAC formats via `yt-dlp`, then pipes same-origin **MPEG-TS (`video/mp2t`)** using `ffmpeg -c copy` (near-zero CPU remuxing, with automatic transcode fallback when needed).
2. **Off-Main-Thread Worker (`web/src/player/player.worker.ts`):** Streams MPEG-TS with `fetch().body.getReader()`, demuxes 188-byte TS packets into H.264 AVCC + AAC ADTS frames, decodes via WebCodecs `VideoDecoder`, and draws `VideoFrame`s onto a 2D `OffscreenCanvas` using a `setTimeout` loop (surviving Tesla Drive-mode `requestAnimationFrame` throttling) and a smooth PLL clock.
3. **Web Audio Engine (`web/src/player/audioEngine.ts`):** Decodes AAC on the main thread via WebCodecs `AudioDecoder` (with `AudioContext.decodeAudioData` fallback), schedules PCM via `AudioBufferSourceNode`, and reports exact speaker-output timestamps back to the worker.

## Quick Start (Docker Compose)

Prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images are published to GitHub Container Registry (`ghcr.io/haydenkz/tesla-tube:latest`). WebCodecs (`VideoDecoder`) requires **HTTPS** (`SecureContext`) in the Tesla browser.

Save this `docker-compose.yml` anywhere on your server (no need to clone the repo):

```yaml
services:
  tesla-play:
    image: ghcr.io/haydenkz/tesla-tube:latest
    container_name: tesla-tube
    restart: unless-stopped
    ports:
      - "${PORT:-3000}:3000"
    environment:
      - PORT=3000
      - ACCESS_PIN=${ACCESS_PIN:-}           # Optional 4-8 digit PIN gate
      - SESSION_SECRET=${SESSION_SECRET:-}   # Optional fixed hex secret for persistent login cookies
      - MAX_STREAMS=${MAX_STREAMS:-4}

  # Option A: Instant zero-config HTTPS (prints a https://<random>.trycloudflare.com URL)
  cloudflared-quick:
    image: cloudflare/cloudflared:latest
    container_name: tesla-tube-quick-tunnel
    profiles: ["quick-tunnel"]
    restart: unless-stopped
    depends_on:
      tesla-play:
        condition: service_healthy
    command: tunnel --no-autoupdate --url http://tesla-play:3000

  # Option B: Permanent custom domain via Cloudflare Zero Trust Tunnel
  cloudflared:
    image: cloudflare/cloudflared:latest
    container_name: tesla-tube-tunnel
    profiles: ["tunnel"]
    restart: unless-stopped
    depends_on:
      tesla-play:
        condition: service_healthy
    command: tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN:-}
```

### Option A — Instant HTTPS Test (`trycloudflare.com`, no account needed)
```bash
docker compose --profile quick-tunnel up
```
Open the `https://<random>.trycloudflare.com` URL printed in the logs in your Tesla browser.

### Option B — Permanent Custom Domain (Cloudflare Tunnel)
1. Create a Cloudflare Zero Trust Tunnel pointing your hostname (e.g. `play.yourdomain.com`) to `http://tesla-play:3000`.
2. Create a `.env` file with `CLOUDFLARE_TUNNEL_TOKEN=...` (and optionally `ACCESS_PIN=1234` and a random `SESSION_SECRET`).
3. Start the stack:
```bash
docker compose --profile tunnel up -d
```

### Option C — Own Reverse Proxy (Caddy / Nginx / Traefik / Tailscale Funnel)
```bash
docker compose up -d
```
Then proxy HTTPS traffic to `http://127.0.0.1:3000` (disable response buffering for `/api/youtube/stream/`).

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
