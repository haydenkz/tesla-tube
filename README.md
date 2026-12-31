# tesla-tube

Self-hosted YouTube player for the Tesla in-car browser. Uses a Go backend streaming MPEG-TS (`H.264 + AAC`) via `yt-dlp` and `ffmpeg` to a WebCodecs + 2D `OffscreenCanvas` Web Worker and Web Audio API master clock — zero `<video>` or `<audio>` tags.

> **Passenger / parked use only.** Obey local traffic laws.

## Docker Compose

Requires HTTPS (`SecureContext`) for WebCodecs — put it behind your reverse proxy, Cloudflare Tunnel, or Tailscale Funnel (disable response buffering for `/api/youtube/stream/`).

```yaml
services:
  tesla-tube:
    image: ghcr.io/haydenkz/tesla-tube:latest
    container_name: tesla-tube
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      PORT: "3000"
      ACCESS_PIN: ""          # Optional numeric PIN login gate
      SESSION_SECRET: ""      # Optional hex secret for persistent sessions
      MAX_STREAMS: "4"
      YT_DLP_COOKIES: ""      # Optional cookies.txt path
```

Multi-arch images (`linux/amd64`, `linux/arm64`) are published to `ghcr.io/haydenkz/tesla-tube`.

## Local Development

Requires **Go 1.24+**, **Node.js 22+**, **ffmpeg**, and **yt-dlp**.

```bash
npm install
npm run dev        # Vite (:5173) + Go API (:3000)
npm test           # Vitest + go test -race
npm run build && npm start
```
