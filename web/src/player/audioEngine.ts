import { buildAudioSpecificConfig, parseAdtsFrames, type AdtsFrame } from "./adtsParser";

export interface AudioClockUpdate {
  mediaPtsMs: number;
  epochMs: number;
  running: boolean;
}

export interface AudioEngineCallbacks {
  onAudioStarted: (firstAudioPtsMs: number) => void;
  onClockUpdate: (update: AudioClockUpdate) => void;
}

interface ScheduledSegment {
  ctxStart: number;
  ctxEnd: number;
  mediaStartMs: number;
  mediaEndMs: number;
}

const INITIAL_LEAD_SEC = 0.14;
const UNDERRUN_LEAD_SEC = 0.14;
const FALLBACK_BATCH_FRAMES = 8;

/**
 * Main-thread Web Audio engine with zero HTML <audio> tags.
 * Uses WebCodecs AudioDecoder as primary AAC decoder with automatic fallback
 * to AudioContext.decodeAudioData(). Tracks an exact scheduled-segment timeline
 * so the reported master audio clock always matches the exact audio sample leaving
 * the speakers right now (zero future-anchor jumps or stutter).
 */
export class WebAudioEngine {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private decoder: AudioDecoder | null = null;
  private mode: "webcodecs" | "decodeAudioData" | "none" = "none";
  private useFallback = false;

  private activeSources = new Set<AudioBufferSourceNode>();
  private segments: ScheduledSegment[] = [];
  private generation = -1;
  private volume = 1;
  private muted = false;
  private playbackRate = 1;
  private paused = false;

  private configuredSampleRate = 0;
  private configuredChannels = 0;

  private started = false;
  private nextPlayCtxTime = 0;
  private lastReportedMediaPtsMs = 0;

  // Fallback decodeAudioData batching
  private fallbackBatch: Uint8Array[] = [];
  private fallbackBatchPtsMs = 0;
  private fallbackBatchSampleRate = 44100;
  private fallbackChain: Promise<void> = Promise.resolve();

  private clockTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private callbacks: AudioEngineCallbacks) {}

  getMode(): "webcodecs" | "decodeAudioData" | "none" {
    return this.mode;
  }

  getContextState(): AudioContextState | "uninitialized" {
    return this.ctx ? this.ctx.state : "uninitialized";
  }

  unlock(): void {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx || this.ctx.state === "closed") {
      this.ctx = new AudioCtx({ latencyHint: "playback" });
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.ctx.destination);
    }

    if (this.ctx.state === "suspended" && !this.paused) {
      void this.ctx.resume().catch(() => {});
    }
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.5, Math.min(2.5, rate));
    if (clamped === this.playbackRate) return;

    if (this.ctx && this.started) {
      const now = this.ctx.currentTime;
      const ratio = this.playbackRate / clamped;

      for (const src of this.activeSources) {
        try {
          src.playbackRate.setValueAtTime(clamped, now);
        } catch {
          // ignore
        }
      }

      // Rescale future scheduled segment durations around `now`
      let cursor = now;
      for (const seg of this.segments) {
        if (seg.ctxEnd <= now) continue;
        if (seg.ctxStart < now) {
          const remOld = seg.ctxEnd - now;
          seg.ctxEnd = now + remOld * ratio;
          cursor = seg.ctxEnd;
        } else {
          const durNew = (seg.ctxEnd - seg.ctxStart) * ratio;
          seg.ctxStart = cursor;
          seg.ctxEnd = cursor + durNew;
          cursor = seg.ctxEnd;
        }
      }
      if (cursor > now) {
        this.nextPlayCtxTime = cursor;
      }
    }

    this.playbackRate = clamped;
  }

  pause(): void {
    this.paused = true;
    if (this.ctx && this.ctx.state === "running") {
      void this.ctx.suspend().catch(() => {});
    }
  }

  resume(): void {
    this.paused = false;
    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }
  }

  reset(nextGeneration = -1): void {
    this.generation = nextGeneration;
    this.paused = false;
    this.started = false;
    this.nextPlayCtxTime = 0;
    this.lastReportedMediaPtsMs = 0;
    this.segments = [];
    this.configuredSampleRate = 0;
    this.configuredChannels = 0;
    this.fallbackBatch = [];
    this.fallbackChain = Promise.resolve();

    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeSources.clear();

    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }

    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }

    this.ensureClockTimer();
  }

  destroy(): void {
    if (this.clockTimer !== null) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    this.reset(-1);
    if (this.ctx && this.ctx.state !== "closed") {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.gainNode = null;
  }

  pushPes(data: ArrayBuffer, ptsMs: number, generation: number): void {
    if (this.generation !== generation) {
      this.reset(generation);
    }
    if (!this.ctx) {
      this.unlock();
    }
    if (!this.ctx) return;

    const frames = parseAdtsFrames(new Uint8Array(data));
    if (frames.length === 0) return;

    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const framePtsMs = ptsMs + i * frame.durationMs;

      if (
        !this.useFallback &&
        typeof AudioDecoder === "function" &&
        typeof EncodedAudioChunk === "function"
      ) {
        this.decodeWithWebCodecs(frame, framePtsMs, generation);
      } else {
        this.enqueueFallbackFrame(frame, framePtsMs, generation);
      }
    }
  }

  private sampleClockNow(): AudioClockUpdate | null {
    if (!this.ctx || !this.started) return null;
    const now = this.ctx.currentTime;
    const epochMs = performance.timeOrigin + performance.now();

    // Prune already-played segments
    while (this.segments.length > 1 && this.segments[0].ctxEnd < now - 0.15) {
      this.segments.shift();
    }

    if (this.segments.length === 0) {
      return { mediaPtsMs: this.lastReportedMediaPtsMs, epochMs, running: false };
    }

    // Before first scheduled audio sample starts leaving speakers
    const first = this.segments[0];
    if (now < first.ctxStart) {
      this.lastReportedMediaPtsMs = first.mediaStartMs;
      return { mediaPtsMs: first.mediaStartMs, epochMs, running: false };
    }

    // Find segment covering `now`
    for (let i = 0; i < this.segments.length; i++) {
      const seg = this.segments[i];
      if (now >= seg.ctxStart && now <= seg.ctxEnd) {
        const span = seg.ctxEnd - seg.ctxStart;
        const frac = span > 0 ? (now - seg.ctxStart) / span : 0;
        const mediaPtsMs = seg.mediaStartMs + frac * (seg.mediaEndMs - seg.mediaStartMs);
        this.lastReportedMediaPtsMs = mediaPtsMs;
        return {
          mediaPtsMs,
          epochMs,
          running: this.ctx.state === "running" && !this.paused,
        };
      }
      // Tiny inter-segment gap after underrun recovery
      if (now < seg.ctxStart) {
        return {
          mediaPtsMs: this.lastReportedMediaPtsMs,
          epochMs,
          running: false,
        };
      }
    }

    // Past the end of all scheduled audio (waiting for network/worker)
    const last = this.segments[this.segments.length - 1];
    this.lastReportedMediaPtsMs = last.mediaEndMs;
    return {
      mediaPtsMs: last.mediaEndMs,
      epochMs,
      running: false,
    };
  }

  private emitClock(): void {
    if (this.paused) return;
    const update = this.sampleClockNow();
    if (update) {
      this.callbacks.onClockUpdate(update);
    }
  }

  private ensureClockTimer(): void {
    if (this.clockTimer !== null) return;
    this.clockTimer = setInterval(() => {
      this.emitClock();
    }, 25);
  }

  private decodeWithWebCodecs(frame: AdtsFrame, ptsMs: number, gen: number): void {
    if (
      !this.decoder ||
      this.decoder.state === "closed" ||
      this.configuredSampleRate !== frame.sampleRate ||
      this.configuredChannels !== frame.channels
    ) {
      if (this.decoder) {
        try {
          this.decoder.close();
        } catch {
          // ignore
        }
      }
      try {
        this.decoder = new AudioDecoder({
          output: (audioData: AudioData) => {
            try {
              if (gen !== this.generation || !this.ctx) return;
              const buf = this.audioDataToBuffer(audioData);
              if (buf) {
                this.scheduleBuffer(buf, audioData.timestamp / 1000);
              }
            } finally {
              audioData.close();
            }
          },
          error: () => {
            if (gen !== this.generation) return;
            this.useFallback = true;
            this.mode = "decodeAudioData";
            if (this.decoder) {
              try {
                this.decoder.close();
              } catch {
                // ignore
              }
              this.decoder = null;
            }
          },
        });

        const asc = buildAudioSpecificConfig(
          frame.audioObjectType,
          frame.samplingFreqIndex,
          frame.channelConfig,
        );
        this.decoder.configure({
          codec: "mp4a.40.2",
          sampleRate: frame.sampleRate,
          numberOfChannels: frame.channels,
          description: asc,
        });
        this.configuredSampleRate = frame.sampleRate;
        this.configuredChannels = frame.channels;
        this.mode = "webcodecs";
      } catch {
        this.useFallback = true;
        this.mode = "decodeAudioData";
        this.enqueueFallbackFrame(frame, ptsMs, gen);
        return;
      }
    }

    try {
      this.decoder.decode(
        new EncodedAudioChunk({
          type: "key",
          timestamp: Math.round(ptsMs * 1000),
          data: frame.rawFrame,
        }),
      );
    } catch {
      this.useFallback = true;
      this.mode = "decodeAudioData";
      this.enqueueFallbackFrame(frame, ptsMs, gen);
    }
  }

  private audioDataToBuffer(audioData: AudioData): AudioBuffer | null {
    if (!this.ctx) return null;
    const channels = audioData.numberOfChannels;
    const frames = audioData.numberOfFrames;
    const sampleRate = audioData.sampleRate;
    if (channels <= 0 || frames <= 0 || sampleRate <= 0) return null;

    const buffer = this.ctx.createBuffer(channels, frames, sampleRate);
    const fmt = audioData.format;

    if (fmt === "f32-planar") {
      for (let ch = 0; ch < channels; ch++) {
        audioData.copyTo(buffer.getChannelData(ch), { planeIndex: ch, format: "f32-planar" });
      }
      return buffer;
    }

    const interleaved = new Float32Array(frames * channels);
    audioData.copyTo(interleaved, { planeIndex: 0, format: "f32" });
    for (let ch = 0; ch < channels; ch++) {
      const dst = buffer.getChannelData(ch);
      for (let i = 0; i < frames; i++) {
        dst[i] = interleaved[i * channels + ch];
      }
    }
    return buffer;
  }

  private enqueueFallbackFrame(frame: AdtsFrame, ptsMs: number, gen: number): void {
    this.mode = "decodeAudioData";
    if (this.fallbackBatch.length === 0) {
      this.fallbackBatchPtsMs = ptsMs;
      this.fallbackBatchSampleRate = frame.sampleRate;
    }
    this.fallbackBatch.push(frame.adtsFrame.slice());

    if (this.fallbackBatch.length < FALLBACK_BATCH_FRAMES) return;

    const batch = this.fallbackBatch;
    const batchPtsMs = this.fallbackBatchPtsMs;
    const batchSampleRate = this.fallbackBatchSampleRate;
    this.fallbackBatch = [];

    let totalLen = 0;
    for (const b of batch) totalLen += b.byteLength;
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const b of batch) {
      merged.set(b, pos);
      pos += b.byteLength;
    }

    this.fallbackChain = this.fallbackChain.then(async () => {
      if (gen !== this.generation || !this.ctx) return;
      try {
        const decoded = await this.ctx.decodeAudioData(merged.buffer);
        if (gen !== this.generation || !this.ctx) return;
        const expectedFrames = Math.round(
          (1024 * batch.length * decoded.sampleRate) / batchSampleRate,
        );
        if (decoded.length > expectedFrames && expectedFrames > 0) {
          const trim = decoded.length - expectedFrames;
          const trimmed = this.ctx.createBuffer(
            decoded.numberOfChannels,
            expectedFrames,
            decoded.sampleRate,
          );
          for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
            trimmed.getChannelData(ch).set(decoded.getChannelData(ch).subarray(trim));
          }
          this.scheduleBuffer(trimmed, batchPtsMs);
        } else {
          this.scheduleBuffer(decoded, batchPtsMs);
        }
      } catch {
        // Skip corrupt batch
      }
    });
  }

  private scheduleBuffer(buffer: AudioBuffer, ptsMs: number): void {
    if (!this.ctx || !this.gainNode) return;

    const now = this.ctx.currentTime;
    const durWallSec = buffer.duration / this.playbackRate;
    const durMediaMs = buffer.duration * 1000;

    if (!this.started) {
      this.started = true;
      this.nextPlayCtxTime = now + INITIAL_LEAD_SEC;
      this.lastReportedMediaPtsMs = ptsMs;
      this.callbacks.onAudioStarted(ptsMs);
    } else if (this.nextPlayCtxTime < now - 0.02) {
      // Underrun recovery: add a clean lead buffer so subsequent frames play continuously
      this.nextPlayCtxTime = now + UNDERRUN_LEAD_SEC;
    }

    const startAt = this.nextPlayCtxTime;
    const endAt = startAt + durWallSec;
    this.nextPlayCtxTime = endAt;

    this.segments.push({
      ctxStart: startAt,
      ctxEnd: endAt,
      mediaStartMs: ptsMs,
      mediaEndMs: ptsMs + durMediaMs,
    });

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = this.playbackRate;
    src.connect(this.gainNode);

    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      src.disconnect();
    };
    src.start(startAt);

    if (this.segments.length === 1) {
      this.emitClock();
    }
  }
}
