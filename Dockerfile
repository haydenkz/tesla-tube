# Stage 1: Build React + Vite frontend (runs natively on build host for fast multi-arch)
FROM --platform=$BUILDPLATFORM node:22-slim AS web-builder
WORKDIR /src
COPY package.json package-lock.json ./
COPY web/package.json ./web/
RUN npm ci -w web
COPY web ./web
RUN npm run build -w web

# Stage 2: Cross-compile static Go backend natively (no QEMU needed)
FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS server-builder
ARG TARGETOS=linux
ARG TARGETARCH=amd64
WORKDIR /src/server
COPY server/go.mod ./
COPY server/cmd ./cmd
COPY server/internal ./internal
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/tesla-play ./cmd/tesla-play

# Stage 3: Minimal multi-arch runtime with ffmpeg, python3, yt-dlp, and deno (JS runtime for yt-dlp)
FROM denoland/deno:bin AS deno-bin

FROM debian:bookworm-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/haydenkz/tesla-tube" \
      org.opencontainers.image.description="Self-hosted YouTube WebCodecs canvas player for Tesla browsers"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    python3 \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

COPY --from=deno-bin /deno /usr/local/bin/deno

RUN useradd --create-home --shell /usr/sbin/nologin appuser
WORKDIR /app
COPY --from=server-builder /out/tesla-play /app/tesla-play
COPY --from=web-builder /src/web/dist /app/web/dist
RUN chown -R appuser:appuser /app

USER appuser
ENV PORT=3000 \
    STATIC_DIR=/app/web/dist

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/health || exit 1

ENTRYPOINT ["/app/tesla-play"]
