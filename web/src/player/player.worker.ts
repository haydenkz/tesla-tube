import { MpegTsDemuxer, type PesPacket } from "./mpegtsDemuxer";
import {
  buildAvccDescription,
  bytesEqual,
  parseH264AccessUnit,
  parseSpsCodecString,
} from "./h264Parser";
import type { MainToWorkerMessage, PlayerState, WorkerToMainMessage } from "./types";

interface QueuedVideoPacket {
  data: Uint8Array;
  ptsMs: number;
  ptsUs: number;
  isKey: boolean;
  sps: Uint8Array | null;
  pps: Uint8Array | null;
}

interface WorkerScope {
  onmessage: ((ev: MessageEvent<MainToWorkerMessage>) => void) | null;
  postMessage: (msg: WorkerToMainMessage, transfer?: Transferable[]) => void;
  navigator?: { userAgent?: string };
}

const workerSelf = self as unknown as WorkerScope;

// Keep decoded VideoFrame count modest (<= 12) so even hardware decoder surface pools
// on constrained devices (Tesla MCU2 / Linux VA-API) never overflow.
const MAX_VIDEO_QUEUE = 12;
const MAX_DECODE_QUEUE = 6;
const MAX_PACKET_BYTES = 28 * 1024 * 1024;
const PAUSED_PACKET_BYTES = 8 * 1024 * 1024;
const AUDIO_LEAD_MS = 1200;
const MIN_STARTUP_FRAMES = 4;
const STARTUP_WAIT_MAX_MS = 1600;
const SILENT_FALLBACK_WAIT_MS = 2200;

let canvas: OffscreenCanvas | null = null;
let ctx2d: OffscreenCanvasRenderingContext2D | null = null;
let rendererKind: "2d" | "none" = "none";

// Desktop browsers (Linux AMD/Intel VA-API, macOS VideoToolbox, Windows) frequently exhibit
// B-frame reordering glitches or surface-pool corruption with WebCodecs `prefer-hardware`.
// Chromium's multi-threaded FFmpeg software decoder (`prefer-software` with optimizeForLatency:false)
// is artifact-free and handles 1080p60 effortlessly; Tesla browsers use `"no-preference"`.
function isTeslaBrowser(): boolean {
  try {
    const ua = workerSelf.navigator?.userAgent || "";
    return /Tesla\/|QtCarBrowser/i.test(ua);
  } catch {
    return false;
  }
}

const preferSoftwareOnHost = !isTeslaBrowser();
let activeDecoderMode: "software" | "auto" = preferSoftwareOnHost ? "software" : "auto";

let generation = 0;
let playing = false;
let paused = false;
let isLive = false;
let startSec = 0;
let playbackRate = 1;
let abortCtrl: AbortController | null = null;
let eofReached = false;

let decoder: VideoDecoder | null = null;
let decoderConfigured = false;
let waitingForKeyframe = true;
let activeSps: Uint8Array | null = null;
let activePps: Uint8Array | null = null;
let activeCodecString = "";

let packetQueue: QueuedVideoPacket[] = [];
let packetBytes = 0;
let videoQueue: VideoFrame[] = [];
let audioPacketQueue: Array<{ data: Uint8Array<ArrayBuffer>; ptsMs: number }> = [];

let firstAudioPtsMs: number | null = null;
let streamOriginPtsMs: number | null = null;
let firstFrameDrawn = false;
let audioReleaseOpen = false;
let streamStartedAt = 0;

// Smooth monotonic local clock gently PLL-synced to main-thread speaker audio clock
let clockCalibrated = false;
let clockRunning = false;
let clockPtsBase = 0;
let clockWallBase = 0;
let lastAudioEpochMs = 0;
let pauseFrozenClockMs: number | null = null;

let lastBufferedPtsMs = 0;
let lastPresentedPtsMs = 0;
let estimatedFrameMs = 33.33;
let currentState: PlayerState = "idle";

// Telemetry
let videoWidth = 0;
let videoHeight = 0;
let droppedFrames = 0;
let avDriftMs = 0;
let framesThisWindow = 0;
let fpsWindowStart = 0;
let currentFps = 0;
let lastStatsAt = 0;
let lastTimePostAt = 0;

let tickTimer: ReturnType<typeof setTimeout> | null = null;
let decodeBusy = false;

const demuxer = new MpegTsDemuxer({
  onPes: handlePesPacket,
});

function post(msg: WorkerToMainMessage, transfer?: Transferable[]): void {
  workerSelf.postMessage(msg, transfer);
}

function setState(next: PlayerState, detail?: string): void {
  if (currentState === next && !detail) return;
  currentState = next;
  post({ type: "state", state: next, detail });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function initCanvas(c: OffscreenCanvas): void {
  canvas = c;
  // 2D OffscreenCanvas is GPU-composited via Skia in Chromium and avoids WebGL/EGL
  // VideoFrame texture fence races on Linux VA-API and macOS.
  ctx2d = c.getContext("2d", { alpha: false });
  rendererKind = "2d";
  post({ type: "ready", renderer: "2d" });
}

function drawFrame(frame: VideoFrame): void {
  const w = frame.displayWidth || frame.codedWidth;
  const h = frame.displayHeight || frame.codedHeight;
  if (!w || !h || !canvas || !ctx2d) return;

  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    videoWidth = w;
    videoHeight = h;
  }

  ctx2d.drawImage(frame, 0, 0, w, h);
}

function insertFrameSorted(frame: VideoFrame): void {
  const ts = frame.timestamp;
  let i = videoQueue.length;
  while (i > 0 && videoQueue[i - 1].timestamp > ts) {
    i--;
  }
  if (i === videoQueue.length) {
    videoQueue.push(frame);
  } else {
    videoQueue.splice(i, 0, frame);
  }
}

function prunePreRollVideoFrames(minPtsMs: number): void {
  let kept = 0;
  for (let i = 0; i < videoQueue.length; i++) {
    const f = videoQueue[i];
    if (f.timestamp / 1000 < minPtsMs) {
      f.close();
    } else {
      videoQueue[kept++] = f;
    }
  }
  videoQueue.length = kept;
}

function clearVideoQueue(): void {
  for (const f of videoQueue) {
    try {
      f.close();
    } catch {
      // ignore
    }
  }
  videoQueue = [];
}

function closeDecoder(): void {
  if (decoder) {
    try {
      decoder.close();
    } catch {
      // ignore
    }
    decoder = null;
  }
  decoderConfigured = false;
  waitingForKeyframe = true;
}

function resetSessionState(): void {
  if (abortCtrl) {
    abortCtrl.abort();
    abortCtrl = null;
  }
  if (tickTimer !== null) {
    clearTimeout(tickTimer);
    tickTimer = null;
  }

  playing = false;
  paused = false;
  eofReached = false;
  decodeBusy = false;

  demuxer.reset();
  closeDecoder();
  clearVideoQueue();
  packetQueue = [];
  packetBytes = 0;
  audioPacketQueue = [];

  activeSps = null;
  activePps = null;
  activeCodecString = "";

  firstAudioPtsMs = null;
  streamOriginPtsMs = null;
  firstFrameDrawn = false;
  audioReleaseOpen = false;
  clockCalibrated = false;
  clockRunning = false;
  clockPtsBase = 0;
  clockWallBase = 0;
  lastAudioEpochMs = 0;
  pauseFrozenClockMs = null;

  lastBufferedPtsMs = 0;
  lastPresentedPtsMs = 0;
  estimatedFrameMs = 33.33;
  droppedFrames = 0;
  avDriftMs = 0;
  framesThisWindow = 0;
  currentFps = 0;
  fpsWindowStart = performance.now();
}

function handlePesPacket(pes: PesPacket): void {
  if (!playing) return;

  if (pes.stream === "audio") {
    if (firstAudioPtsMs === null) {
      firstAudioPtsMs = pes.ptsMs;
      if (streamOriginPtsMs === null) {
        streamOriginPtsMs = pes.ptsMs;
      }
      if (!firstFrameDrawn) {
        prunePreRollVideoFrames(firstAudioPtsMs - 45);
      }
    }
    const copy = pes.payload.slice();
    audioPacketQueue.push({ data: copy, ptsMs: pes.ptsMs });
    packetBytes += copy.byteLength;
    return;
  }

  const au = parseH264AccessUnit(pes.payload);
  if (!au.avccData) {
    if (au.sps) activeSps = au.sps;
    if (au.pps) activePps = au.pps;
    return;
  }

  packetQueue.push({
    data: au.avccData,
    ptsMs: pes.ptsMs,
    ptsUs: pes.ptsUs,
    isKey: au.isKey,
    sps: au.sps,
    pps: au.pps,
  });
  packetBytes += au.avccData.byteLength;
  if (pes.ptsMs > lastBufferedPtsMs) {
    lastBufferedPtsMs = pes.ptsMs;
  }
}

async function ensureDecoderConfigured(sps: Uint8Array, pps: Uint8Array): Promise<boolean> {
  const codec = parseSpsCodecString(sps);
  const description = buildAvccDescription(sps, pps);

  // Prefer Chromium's multi-threaded software H.264 decoder on desktop OSes to avoid
  // VA-API / VideoToolbox B-frame reordering & GPU surface glitches; use "no-preference" on Tesla.
  let chosenPref: HardwareAcceleration = preferSoftwareOnHost ? "prefer-software" : "no-preference";
  activeDecoderMode = chosenPref === "prefer-software" ? "software" : "auto";

  const check1 = await VideoDecoder.isConfigSupported({
    codec,
    description,
    optimizeForLatency: false,
    hardwareAcceleration: chosenPref,
  }).catch(() => ({ supported: false }));

  if (!check1.supported) {
    chosenPref = "no-preference";
    activeDecoderMode = "auto";
    const check2 = await VideoDecoder.isConfigSupported({
      codec,
      description,
      optimizeForLatency: false,
      hardwareAcceleration: "no-preference",
    }).catch(() => ({ supported: false }));
    if (!check2.supported) {
      post({ type: "error", message: `Browser VideoDecoder does not support ${codec}` });
      return false;
    }
  }

  const myGen = generation;
  if (!decoder || decoder.state === "closed") {
    decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        if (myGen !== generation || !playing) {
          frame.close();
          return;
        }
        const framePtsMs = frame.timestamp / 1000;

        // Seek pre-roll trim: decode unseen frames from the IDR keyframe prior to target time
        if (!firstFrameDrawn && firstAudioPtsMs !== null && framePtsMs < firstAudioPtsMs - 45) {
          frame.close();
          return;
        }

        insertFrameSorted(frame);

        while (videoQueue.length > MAX_VIDEO_QUEUE + 8) {
          const old = videoQueue.shift();
          old?.close();
          droppedFrames++;
        }
      },
      error: (err) => {
        if (myGen !== generation) return;
        waitingForKeyframe = true;
        closeDecoder();
        if (playing) {
          setState("buffering", `Decoder reset: ${err.message}`);
        }
      },
    });
  }

  decoder.configure({
    codec,
    description,
    // Keep optimizeForLatency=false so Chromium's software decoder enables multi-threaded frame decoding
    optimizeForLatency: false,
    hardwareAcceleration: chosenPref,
  });

  activeCodecString = codec;
  decoderConfigured = true;
  waitingForKeyframe = true;
  return true;
}

async function feedDecoder(): Promise<void> {
  if (decodeBusy || !playing || paused) return;
  decodeBusy = true;

  try {
    const batchLimit = firstFrameDrawn ? 6 : 24;
    let submitted = 0;

    while (
      playing &&
      !paused &&
      submitted < batchLimit &&
      packetQueue.length > 0 &&
      videoQueue.length < MAX_VIDEO_QUEUE &&
      (decoder?.decodeQueueSize ?? 0) < MAX_DECODE_QUEUE
    ) {
      const pkt = packetQueue[0];

      const spsChanged = pkt.sps !== null && !bytesEqual(pkt.sps, activeSps);
      const ppsChanged = pkt.pps !== null && !bytesEqual(pkt.pps, activePps);
      if (pkt.sps) activeSps = pkt.sps;
      if (pkt.pps) activePps = pkt.pps;

      if (!decoderConfigured || spsChanged || ppsChanged) {
        if (!activeSps || !activePps) {
          packetQueue.shift();
          packetBytes = Math.max(0, packetBytes - pkt.data.byteLength);
          continue;
        }
        const ok = await ensureDecoderConfigured(activeSps, activePps);
        if (!ok || !playing) return;
      }

      packetQueue.shift();
      packetBytes = Math.max(0, packetBytes - pkt.data.byteLength);

      if (waitingForKeyframe) {
        if (!pkt.isKey) {
          continue;
        }
        waitingForKeyframe = false;
      }

      if (!decoder || decoder.state !== "configured") {
        decoderConfigured = false;
        waitingForKeyframe = true;
        continue;
      }

      try {
        decoder.decode(
          new EncodedVideoChunk({
            type: pkt.isKey ? "key" : "delta",
            timestamp: pkt.ptsUs,
            data: pkt.data,
          }),
        );
        submitted++;
      } catch {
        waitingForKeyframe = true;
      }
    }
  } finally {
    decodeBusy = false;
  }
}

function getPresentationClockMs(now: number): number | null {
  if (paused && pauseFrozenClockMs !== null) {
    return pauseFrozenClockMs;
  }

  if (clockCalibrated) {
    if (clockRunning) {
      return clockPtsBase + (now - clockWallBase) * playbackRate;
    }
    return clockPtsBase;
  }

  if (now - streamStartedAt < SILENT_FALLBACK_WAIT_MS) {
    return null;
  }

  // Fallback wall-clock for videos without an audio track
  if (videoQueue.length > 0) {
    const startPts = videoQueue[0].timestamp / 1000;
    clockCalibrated = true;
    clockRunning = true;
    clockPtsBase = startPts;
    clockWallBase = now;
    if (streamOriginPtsMs === null) {
      streamOriginPtsMs = startPts;
    }
    return startPts;
  }
  return null;
}

function followAudioClock(mediaPtsMs: number, epochMs: number, running: boolean): void {
  if (!playing || paused) return;
  if (epochMs < lastAudioEpochMs) return;
  lastAudioEpochMs = epochMs;

  const now = performance.now();
  const workerEpochNow = performance.timeOrigin + now;
  const transitMs = Math.max(0, Math.min(250, workerEpochNow - epochMs));
  const trueAudioPtsMs = mediaPtsMs + (running ? transitMs * playbackRate : 0);

  if (!clockCalibrated) {
    clockCalibrated = true;
    clockRunning = running;
    clockPtsBase = trueAudioPtsMs;
    clockWallBase = now;
    return;
  }

  if (!running) {
    // Audio is arming or buffering — freeze smooth clock at exact audio position
    clockPtsBase = trueAudioPtsMs;
    clockWallBase = now;
    clockRunning = false;
    return;
  }

  if (!clockRunning) {
    // Transitioning from frozen/arming to running
    clockPtsBase = trueAudioPtsMs;
    clockWallBase = now;
    clockRunning = true;
    return;
  }

  // Smooth PLL tracking: ignore tiny IPC jitter (<20ms), gently pull medium drift,
  // and hard-anchor only on real discontinuities (>250ms).
  const currentLocal = clockPtsBase + (now - clockWallBase) * playbackRate;
  const err = trueAudioPtsMs - currentLocal;
  avDriftMs = Math.round(-err);

  if (Math.abs(err) < 20) {
    return;
  }
  if (Math.abs(err) <= 250) {
    clockPtsBase = currentLocal + err * 0.25;
    clockWallBase = now;
  } else {
    clockPtsBase = trueAudioPtsMs;
    clockWallBase = now;
  }
}

function drainAudioQueue(now: number): void {
  if (!playing || paused || audioPacketQueue.length === 0) return;

  if (!audioReleaseOpen) {
    const readyByVideo = videoQueue.length >= MIN_STARTUP_FRAMES;
    const readyByTimeout = now - streamStartedAt >= STARTUP_WAIT_MAX_MS;
    if (!readyByVideo && !readyByTimeout && !eofReached) {
      return;
    }
    audioReleaseOpen = true;
  }

  const clockMs = getPresentationClockMs(now);
  const horizonMs =
    clockMs !== null
      ? clockMs + AUDIO_LEAD_MS * playbackRate
      : (firstAudioPtsMs ?? audioPacketQueue[0].ptsMs) + AUDIO_LEAD_MS;

  let sent = 0;
  while (audioPacketQueue.length > 0 && sent < 16) {
    const head = audioPacketQueue[0];
    if (head.ptsMs > horizonMs) break;
    audioPacketQueue.shift();
    packetBytes = Math.max(0, packetBytes - head.data.byteLength);
    post(
      { type: "audio", data: head.data.buffer, ptsMs: head.ptsMs, generation },
      [head.data.buffer],
    );
    sent++;
  }
}

function scheduleTick(delayMs: number): void {
  if (!playing) return;
  const clamped = Math.max(2, Math.min(12, Math.round(delayMs)));
  tickTimer = setTimeout(presentTick, clamped);
}

function presentTick(): void {
  tickTimer = null;
  if (!playing) return;

  const now = performance.now();
  void feedDecoder();
  drainAudioQueue(now);

  let nextDelayMs = 8;

  if (!paused) {
    const clockMs = getPresentationClockMs(now);

    if (clockMs !== null && videoQueue.length > 0) {
      const headPtsMs = videoQueue[0].timestamp / 1000;
      const earlyWindowMs = Math.min(8, estimatedFrameMs * 0.4);
      const lateDropWindowMs = Math.min(12, estimatedFrameMs * 0.5);

      if (!firstFrameDrawn || headPtsMs <= clockMs + earlyWindowMs) {
        let frameToDraw = videoQueue.shift()!;
        let drawPtsMs = frameToDraw.timestamp / 1000;

        // Only drop a frame if the *next* frame is already behind the clock
        while (
          videoQueue.length > 0 &&
          videoQueue[0].timestamp / 1000 <= clockMs - lateDropWindowMs
        ) {
          frameToDraw.close();
          droppedFrames++;
          frameToDraw = videoQueue.shift()!;
          drawPtsMs = frameToDraw.timestamp / 1000;
        }

        if (firstFrameDrawn && drawPtsMs > lastPresentedPtsMs) {
          const delta = drawPtsMs - lastPresentedPtsMs;
          if (delta >= 10 && delta <= 80) {
            estimatedFrameMs = estimatedFrameMs * 0.8 + delta * 0.2;
          }
        }

        drawFrame(frameToDraw);
        frameToDraw.close();

        firstFrameDrawn = true;
        lastPresentedPtsMs = drawPtsMs;
        framesThisWindow++;

        if (currentState !== "playing") {
          setState("playing");
        }
      }

      if (videoQueue.length > 0) {
        const nextPtsMs = videoQueue[0].timestamp / 1000;
        const waitMs = (nextPtsMs - clockMs) / playbackRate;
        nextDelayMs = waitMs > 2 ? Math.min(10, waitMs - 1) : 2;
      }
    } else if (firstFrameDrawn && videoQueue.length === 0 && !eofReached) {
      if (currentState !== "buffering") {
        setState("buffering");
      }
    }

    if (
      eofReached &&
      packetQueue.length === 0 &&
      audioPacketQueue.length === 0 &&
      videoQueue.length === 0 &&
      (decoder?.decodeQueueSize ?? 0) === 0
    ) {
      playing = false;
      setState("ended");
      post({ type: "ended" });
      return;
    }

    if (now - lastTimePostAt >= 250 && streamOriginPtsMs !== null) {
      lastTimePostAt = now;
      const clockForUi = clockMs ?? lastPresentedPtsMs;
      const currentTimeSec = isLive
        ? Math.max(0, (clockForUi - streamOriginPtsMs) / 1000)
        : startSec + Math.max(0, (clockForUi - streamOriginPtsMs) / 1000);
      const bufferedSec = isLive
        ? Math.max(0, (lastBufferedPtsMs - clockForUi) / 1000)
        : startSec + Math.max(0, (lastBufferedPtsMs - streamOriginPtsMs) / 1000);

      post({ type: "time", currentTimeSec, bufferedSec });
    }
  }

  if (now - lastStatsAt >= 500) {
    const elapsedSec = (now - fpsWindowStart) / 1000;
    if (elapsedSec >= 0.5) {
      currentFps = Math.round((framesThisWindow / elapsedSec) * 10) / 10;
      framesThisWindow = 0;
      fpsWindowStart = now;
    }
    lastStatsAt = now;

    const clockForStats = getPresentationClockMs(now) ?? lastPresentedPtsMs;
    const bufferedAheadSec = Math.max(0, (lastBufferedPtsMs - clockForStats) / 1000);
    const currentTimeSec =
      streamOriginPtsMs !== null
        ? (isLive ? 0 : startSec) + Math.max(0, (clockForStats - streamOriginPtsMs) / 1000)
        : startSec;

    post({
      type: "stats",
      stats: {
        fps: currentFps,
        width: videoWidth,
        height: videoHeight,
        videoCodec: activeCodecString || "detecting",
        decoderMode: activeDecoderMode,
        renderer: rendererKind,
        decodeQueueSize: decoder?.decodeQueueSize ?? 0,
        videoQueueSize: videoQueue.length,
        packetQueueBytes: packetBytes,
        bufferedAheadSec: Math.round(bufferedAheadSec * 10) / 10,
        droppedFrames,
        avDriftMs,
        currentTimeSec,
      },
    });
  }

  scheduleTick(nextDelayMs);
}

async function startStream(
  url: string,
  reqStartSec: number,
  live: boolean,
  rate: number,
): Promise<void> {
  resetSessionState();
  generation++;
  const myGen = generation;

  playing = true;
  paused = false;
  isLive = live;
  startSec = Math.max(0, reqStartSec);
  playbackRate = rate;
  streamStartedAt = performance.now();
  fpsWindowStart = streamStartedAt;

  setState("loading");
  scheduleTick(4);

  abortCtrl = new AbortController();
  const signal = abortCtrl.signal;

  try {
    const resp = await fetch(url, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });

    if (myGen !== generation) return;

    if (!resp.ok || !resp.body) {
      let errText = `Stream error (HTTP ${resp.status})`;
      try {
        const json = (await resp.json()) as { error?: string };
        if (json.error) errText = json.error;
      } catch {
        // ignore non-json error body
      }
      setState("error", errText);
      post({ type: "error", message: errText });
      playing = false;
      return;
    }

    const reader = resp.body.getReader();

    while (playing && myGen === generation) {
      const cap = paused ? PAUSED_PACKET_BYTES : MAX_PACKET_BYTES;
      if (packetBytes >= cap) {
        await sleep(60);
        continue;
      }

      const { value, done } = await reader.read();
      if (myGen !== generation || !playing) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return;
      }

      if (done) {
        demuxer.flush();
        eofReached = true;
        if (decoder && decoder.state === "configured") {
          try {
            await decoder.flush();
          } catch {
            // ignore
          }
        }
        break;
      }

      if (value && value.byteLength > 0) {
        demuxer.push(value);
      }
    }
  } catch (err) {
    if (myGen !== generation) return;
    if (signal.aborted) return;
    const msg = err instanceof Error ? err.message : "Network stream error";
    setState("error", msg);
    post({ type: "error", message: msg });
    playing = false;
  }
}

workerSelf.onmessage = (ev: MessageEvent<MainToWorkerMessage>) => {
  const msg = ev.data;
  switch (msg.type) {
    case "init":
      initCanvas(msg.canvas);
      break;

    case "play":
      void startStream(msg.url, msg.startSec, msg.isLive, msg.playbackRate);
      break;

    case "pause":
      if (playing && !paused) {
        pauseFrozenClockMs = getPresentationClockMs(performance.now());
        paused = true;
        setState("paused");
      }
      break;

    case "resume":
      if (playing && paused) {
        paused = false;
        if (clockCalibrated && pauseFrozenClockMs !== null) {
          clockPtsBase = pauseFrozenClockMs;
          clockWallBase = performance.now();
        }
        pauseFrozenClockMs = null;
        drainAudioQueue(performance.now());
        setState(videoQueue.length > 0 ? "playing" : "buffering");
      }
      break;

    case "stop":
      generation++;
      resetSessionState();
      setState("idle");
      break;

    case "setRate":
      if (clockCalibrated && clockRunning) {
        const now = performance.now();
        clockPtsBase = clockPtsBase + (now - clockWallBase) * playbackRate;
        clockWallBase = now;
      }
      playbackRate = msg.rate;
      break;

    case "audioStarted":
      if (firstAudioPtsMs === null) {
        firstAudioPtsMs = msg.firstAudioPtsMs;
      }
      if (streamOriginPtsMs === null) {
        streamOriginPtsMs = msg.firstAudioPtsMs;
      }
      break;

    case "audioClock":
      followAudioClock(msg.mediaPtsMs, msg.epochMs, msg.running);
      break;
  }
};
