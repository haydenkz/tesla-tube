import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ListVideo,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  Radio,
  RotateCcw,
  RotateCw,
  Settings2,
  SkipForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  api,
  formatDuration,
  loadPreferredQuality,
  savePreferredQuality,
  type YouTubeVideoInfo,
} from "../api/client";
import { WebAudioEngine } from "./audioEngine";
import type { MainToWorkerMessage, PlayerState, PlayerStats, WorkerToMainMessage } from "./types";

interface CanvasPlayerProps {
  videoId: string;
  initialStartSec: number;
  queueCount: number;
  onBack: () => void;
  onOpenQueue: () => void;
  onNextInQueue: () => void;
  onProgressSave: (info: YouTubeVideoInfo, positionSec: number) => void;
  onStatsUpdate: (stats: PlayerStats | null) => void;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 2];

export function CanvasPlayer({
  videoId,
  initialStartSec,
  queueCount,
  onBack,
  onOpenQueue,
  onNextInQueue,
  onProgressSave,
  onStatsUpdate,
}: CanvasPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const audioRef = useRef<WebAudioEngine | null>(null);

  const [info, setInfo] = useState<YouTubeVideoInfo | null>(null);
  const [selectedQuality, setSelectedQuality] = useState<string>(() => loadPreferredQuality());
  const [playerState, setPlayerState] = useState<PlayerState>("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [currentTime, setCurrentTime] = useState(initialStartSec);
  const [bufferedTime, setBufferedTime] = useState(initialStartSec);
  const [scrubValue, setScrubValue] = useState<number | null>(null);

  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);

  const [showHud, setShowHud] = useState(true);
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [showStatsOverlay, setShowStatsOverlay] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [stats, setStats] = useState<PlayerStats | null>(null);

  const hideHudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSavedSecRef = useRef<number>(0);
  const currentTimeRef = useRef<number>(initialStartSec);
  const infoRef = useRef<YouTubeVideoInfo | null>(null);
  const hasNextRef = useRef<boolean>(queueCount > 0);
  const onNextRef = useRef(onNextInQueue);

  infoRef.current = info;
  hasNextRef.current = queueCount > 0;
  onNextRef.current = onNextInQueue;

  const postToWorker = useCallback((msg: MainToWorkerMessage, transfer?: Transferable[]) => {
    workerRef.current?.postMessage(msg, transfer || []);
  }, []);

  const resetHudTimer = useCallback(() => {
    if (hideHudTimerRef.current) clearTimeout(hideHudTimerRef.current);
    setShowHud(true);
    hideHudTimerRef.current = setTimeout(() => {
      setShowQualityMenu(false);
      setShowHud(false);
    }, 4000);
  }, []);

  const capabilityError = (() => {
    if (typeof window === "undefined") return null;
    if (!window.isSecureContext) {
      return "WebCodecs requires HTTPS (Secure Context). Open this app over Cloudflare Tunnel HTTPS or localhost.";
    }
    if (typeof VideoDecoder !== "function" || typeof EncodedVideoChunk !== "function") {
      return "This browser does not support WebCodecs (VideoDecoder).";
    }
    if (
      typeof HTMLCanvasElement === "undefined" ||
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== "function"
    ) {
      return "This browser does not support OffscreenCanvas.";
    }
    return null;
  })();

  // Mount fresh <canvas>, Worker, and WebAudioEngine (imperative canvas avoids React StrictMode
  // double transferControlToOffscreen error).
  useEffect(() => {
    if (capabilityError) {
      setPlayerState("error");
      setErrorMsg(capabilityError);
      return;
    }

    const host = canvasHostRef.current;
    if (!host) return;

    const canvasEl = document.createElement("canvas");
    canvasEl.className = "w-full h-full object-contain block";
    host.innerHTML = "";
    host.appendChild(canvasEl);

    const worker = new Worker(new URL("./player.worker.ts", import.meta.url), {
      type: "module",
    });
    workerRef.current = worker;

    const audio = new WebAudioEngine({
      onAudioStarted: (firstAudioPtsMs) => {
        worker.postMessage({
          type: "audioStarted",
          firstAudioPtsMs,
        } satisfies MainToWorkerMessage);
      },
      onClockUpdate: ({ mediaPtsMs, epochMs, running }) => {
        worker.postMessage({
          type: "audioClock",
          mediaPtsMs,
          epochMs,
          running,
        } satisfies MainToWorkerMessage);
      },
    });
    audio.unlock();
    audioRef.current = audio;

    const offscreen = canvasEl.transferControlToOffscreen();
    worker.postMessage({ type: "init", canvas: offscreen } satisfies MainToWorkerMessage, [
      offscreen,
    ]);

    worker.onmessage = (ev: MessageEvent<WorkerToMainMessage>) => {
      const msg = ev.data;
      switch (msg.type) {
        case "state":
          setPlayerState(msg.state);
          if (msg.state === "playing") {
            setErrorMsg(null);
          }
          break;

        case "audio":
          audio.pushPes(msg.data, msg.ptsMs, msg.generation);
          break;

        case "time":
          currentTimeRef.current = msg.currentTimeSec;
          setCurrentTime(msg.currentTimeSec);
          setBufferedTime(msg.bufferedSec);
          if (
            infoRef.current &&
            !infoRef.current.isLive &&
            Math.abs(msg.currentTimeSec - lastSavedSecRef.current) >= 5
          ) {
            lastSavedSecRef.current = msg.currentTimeSec;
            onProgressSave(infoRef.current, msg.currentTimeSec);
          }
          break;

        case "stats": {
          const fullStats: PlayerStats = {
            ...msg.stats,
            audioMode: audio.getMode(),
          };
          setStats(fullStats);
          onStatsUpdate(fullStats);
          break;
        }

        case "error":
          setErrorMsg(msg.message);
          setPlayerState("error");
          break;

        case "ended":
          setPlayerState("ended");
          if (hasNextRef.current) {
            onNextRef.current();
          }
          break;
      }
    };

    worker.onerror = (err) => {
      setErrorMsg(err.message || "Player worker crashed");
      setPlayerState("error");
    };

    return () => {
      if (hideHudTimerRef.current) clearTimeout(hideHudTimerRef.current);
      if (infoRef.current && !infoRef.current.isLive && currentTimeRef.current > 3) {
        onProgressSave(infoRef.current, currentTimeRef.current);
      }
      worker.postMessage({ type: "stop" } satisfies MainToWorkerMessage);
      worker.terminate();
      workerRef.current = null;
      audio.destroy();
      audioRef.current = null;
      onStatsUpdate(null);
      host.innerHTML = "";
    };
  }, [capabilityError, onProgressSave, onStatsUpdate]);

  const startPlayback = useCallback(
    (vidInfo: YouTubeVideoInfo, qualityLabel: string, startSec: number, rate: number) => {
      const audio = audioRef.current;
      audio?.unlock();
      audio?.reset();
      audio?.setPlaybackRate(rate);

      const safeStart = vidInfo.isLive
        ? 0
        : Math.max(0, Math.min(startSec, Math.max(0, (vidInfo.duration || 999999) - 2)));

      currentTimeRef.current = safeStart;
      setCurrentTime(safeStart);
      setBufferedTime(safeStart);
      setErrorMsg(null);
      setPlayerState("loading");

      const url = api.buildStreamUrl(vidInfo.id, qualityLabel, safeStart);
      postToWorker({
        type: "play",
        url,
        startSec: safeStart,
        isLive: vidInfo.isLive,
        playbackRate: rate,
      });
      resetHudTimer();
    },
    [postToWorker, resetHudTimer],
  );

  useEffect(() => {
    if (capabilityError) return;
    let cancelled = false;

    setInfo(null);
    setErrorMsg(null);
    setPlayerState("loading");
    lastSavedSecRef.current = initialStartSec;

    api
      .getYouTubeInfo(videoId)
      .then((vidInfo) => {
        if (cancelled) return;
        setInfo(vidInfo);
        const preferred = loadPreferredQuality();
        const chosen = vidInfo.qualities.some((q) => q.label === preferred)
          ? preferred
          : vidInfo.defaultQuality;
        setSelectedQuality(chosen);
        onProgressSave(vidInfo, initialStartSec);
        startPlayback(vidInfo, chosen, initialStartSec, playbackRate);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Failed to load video");
        setPlayerState("error");
      });

    return () => {
      cancelled = true;
    };
  }, [videoId, initialStartSec, capabilityError]); // eslint-disable-line react-hooks/exhaustive-deps

  const togglePlayPause = useCallback(() => {
    audioRef.current?.unlock();
    if (playerState === "paused") {
      audioRef.current?.resume();
      postToWorker({ type: "resume" });
      resetHudTimer();
    } else if (playerState === "playing" || playerState === "buffering") {
      audioRef.current?.pause();
      postToWorker({ type: "pause" });
      setShowHud(true);
      if (hideHudTimerRef.current) clearTimeout(hideHudTimerRef.current);
    } else if (playerState === "ended" && info) {
      startPlayback(info, selectedQuality, 0, playbackRate);
    }
  }, [playerState, info, selectedQuality, playbackRate, postToWorker, resetHudTimer, startPlayback]);

  const seekTo = useCallback(
    (targetSec: number) => {
      if (!info || info.isLive) return;
      const clamped = Math.max(0, Math.min(targetSec, info.duration || targetSec));
      startPlayback(info, selectedQuality, clamped, playbackRate);
    },
    [info, selectedQuality, playbackRate, startPlayback],
  );

  const commitScrub = () => {
    if (scrubValue !== null) {
      const target = scrubValue;
      setScrubValue(null);
      seekTo(target);
    }
  };

  const handleQualitySelect = (qLabel: string) => {
    setShowQualityMenu(false);
    setSelectedQuality(qLabel);
    savePreferredQuality(qLabel);
    if (info) {
      startPlayback(info, qLabel, info.isLive ? 0 : currentTimeRef.current, playbackRate);
    }
  };

  const cycleSpeed = () => {
    const idx = SPEED_OPTIONS.indexOf(playbackRate);
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
    setPlaybackRate(next);
    audioRef.current?.setPlaybackRate(next);
    postToWorker({ type: "setRate", rate: next });
    resetHudTimer();
  };

  const handleVolumeChange = (val: number) => {
    setVolume(val);
    if (val > 0 && muted) {
      setMuted(false);
      audioRef.current?.setMuted(false);
    }
    audioRef.current?.setVolume(val);
  };

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      audioRef.current?.setMuted(next);
      return next;
    });
    resetHudTimer();
  }, [resetHudTimer]);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen();
        setIsFullscreen(false);
      }
    } catch {
      // Tesla browser may ignore Fullscreen API; layout already fills 100dvh
    }
    resetHudTimer();
  }, [resetHudTimer]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlayPause();
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        seekTo(currentTimeRef.current - 15);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        seekTo(currentTimeRef.current + 15);
      } else if (e.key === "m" || e.key === "M") {
        toggleMute();
      } else if (e.key === "f" || e.key === "F") {
        void toggleFullscreen();
      } else if (e.key === "Escape" && !document.fullscreenElement) {
        onBack();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlayPause, seekTo, toggleMute, toggleFullscreen, onBack]);

  const duration = info?.duration || 0;
  const displayTime = scrubValue !== null ? scrubValue : currentTime;
  const progressPct = duration > 0 ? Math.min(100, (displayTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedTime / duration) * 100) : 0;
  const hudVisible = showHud || playerState === "paused" || playerState === "ended";

  return (
    <div
      ref={containerRef}
      className="relative w-full h-dvh bg-black overflow-hidden select-none flex items-center justify-center"
      onClick={() => {
        if (showHud && playerState === "playing") {
          setShowQualityMenu(false);
          setShowHud(false);
        } else {
          resetHudTimer();
        }
      }}
    >
      {/* Pure OffscreenCanvas host — zero <video> elements */}
      <div
        ref={canvasHostRef}
        className="w-full h-full flex items-center justify-center bg-black"
      />

      {/* Compact live telemetry overlay */}
      {showStatsOverlay && stats && (
        <div className="absolute top-20 left-5 z-30 rounded-xl bg-black/75 backdrop-blur-md border border-white/10 px-3 py-2 text-[11px] font-mono text-zinc-200 space-y-0.5 pointer-events-none">
          <div>
            {stats.width}×{stats.height} @ {stats.fps} fps · {stats.renderer} ({stats.decoderMode})
          </div>
          <div>
            {stats.videoCodec} · audio: {stats.audioMode}
          </div>
          <div>
            buf {stats.bufferedAheadSec}s · drift {stats.avDriftMs}ms · drops {stats.droppedFrames}
          </div>
        </div>
      )}

      {/* Loading / Buffering Spinner */}
      {(playerState === "loading" || playerState === "buffering") && !errorMsg && (
        <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
          <div className="p-4 rounded-full bg-black/55 backdrop-blur-md">
            <Loader2 className="w-9 h-9 text-white animate-spin" />
          </div>
        </div>
      )}

      {/* Error Overlay */}
      {errorMsg && (
        <div
          className="absolute inset-0 z-30 bg-black/85 backdrop-blur-sm flex items-center justify-center p-6"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="max-w-md w-full rounded-3xl bg-zinc-900/95 border border-white/10 p-6 text-center space-y-4 shadow-2xl">
            <AlertTriangle className="w-9 h-9 text-red-400 mx-auto" />
            <h3 className="text-lg font-semibold">Playback Error</h3>
            <p className="text-sm text-zinc-400 break-words">{errorMsg}</p>
            <div className="flex gap-3 justify-center pt-1">
              <button
                onClick={onBack}
                className="h-11 px-5 rounded-full bg-white/10 hover:bg-white/15 text-sm font-medium transition"
              >
                Back
              </button>
              {info && !capabilityError && (
                <button
                  onClick={() =>
                    startPlayback(info, selectedQuality, currentTimeRef.current, playbackRate)
                  }
                  className="h-11 px-6 rounded-full bg-red-600 hover:bg-red-500 text-sm font-semibold transition"
                >
                  Retry
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Touch-friendly Floating HUD Overlay */}
      <div
        className={`absolute inset-0 z-20 flex flex-col justify-between transition-opacity duration-200 ${
          hudVisible ? "opacity-100" : "opacity-0 pointer-events-none"
        }`}
        style={{
          background:
            "linear-gradient(to bottom, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0) 24%, rgba(0,0,0,0) 70%, rgba(0,0,0,0.82) 100%)",
        }}
      >
        {/* Top bar */}
        <div
          className="flex items-center justify-between gap-3 px-4 sm:px-6 pt-4"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={onBack}
              className="w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md flex items-center justify-center shrink-0 transition"
              aria-label="Back to browse"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="font-semibold text-sm sm:text-base truncate drop-shadow">
                {info?.title || "Loading..."}
              </div>
              <div className="text-xs text-zinc-300/80 flex items-center gap-2 truncate">
                <span>{info?.channel || ""}</span>
                {info?.isLive && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-600 text-white font-semibold text-[10px]">
                    <Radio className="w-3 h-3" /> LIVE
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => {
                onOpenQueue();
                resetHudTimer();
              }}
              className="h-10 px-3 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md flex items-center gap-1.5 text-xs font-medium transition"
              title="Queue & History"
            >
              <ListVideo className="w-4 h-4" />
              {queueCount > 0 && <span>{queueCount}</span>}
            </button>

            <button
              onClick={() => {
                setShowStatsOverlay((v) => !v);
                resetHudTimer();
              }}
              className={`w-10 h-10 rounded-full backdrop-blur-md flex items-center justify-center transition ${
                showStatsOverlay
                  ? "bg-red-600/80 text-white"
                  : "bg-white/10 hover:bg-white/20 text-zinc-200"
              }`}
              title="Toggle playback stats"
              aria-label="Toggle playback stats"
            >
              <Activity className="w-4 h-4" />
            </button>

            <button
              onClick={() => void toggleFullscreen()}
              className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md flex items-center justify-center transition"
              aria-label="Toggle fullscreen"
            >
              {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Center transport controls */}
        <div
          className="flex items-center justify-center gap-10 sm:gap-14"
          onClick={(e) => e.stopPropagation()}
        >
          {!info?.isLive && (
            <button
              onClick={() => seekTo(currentTimeRef.current - 15)}
              className="w-15 h-15 rounded-full bg-black/45 hover:bg-white/20 active:scale-95 backdrop-blur-md flex flex-col items-center justify-center transition"
              aria-label="Rewind 15 seconds"
            >
              <RotateCcw className="w-5 h-5" />
              <span className="text-[10px] font-semibold mt-0.5">15</span>
            </button>
          )}

          <button
            onClick={togglePlayPause}
            className="w-20 h-20 rounded-full bg-white text-black hover:scale-105 active:scale-95 shadow-2xl flex items-center justify-center transition"
            aria-label={playerState === "paused" ? "Play" : "Pause"}
          >
            {playerState === "paused" || playerState === "ended" ? (
              <Play className="w-9 h-9 fill-current ml-1" />
            ) : (
              <Pause className="w-9 h-9 fill-current" />
            )}
          </button>

          {!info?.isLive && (
            <button
              onClick={() => seekTo(currentTimeRef.current + 15)}
              className="w-15 h-15 rounded-full bg-black/45 hover:bg-white/20 active:scale-95 backdrop-blur-md flex flex-col items-center justify-center transition"
              aria-label="Forward 15 seconds"
            >
              <RotateCw className="w-5 h-5" />
              <span className="text-[10px] font-semibold mt-0.5">15</span>
            </button>
          )}
        </div>

        {/* Bottom bar: clean scrubber + controls */}
        <div
          className="px-4 sm:px-6 pb-5 pt-2 space-y-2.5"
          onClick={(e) => e.stopPropagation()}
        >
          {!info?.isLive && duration > 0 && (
            <div className="space-y-1">
              <div className="relative h-7 flex items-center">
                <div className="w-full h-1.5 rounded-full bg-white/20 overflow-hidden pointer-events-none">
                  <div
                    className="h-full bg-white/35 transition-all duration-150"
                    style={{ width: `${bufferedPct}%` }}
                  />
                </div>
                <div
                  className="absolute left-0 h-1.5 rounded-full bg-red-500 pointer-events-none"
                  style={{ width: `${progressPct}%` }}
                />
                <input
                  type="range"
                  min={0}
                  max={duration}
                  step={1}
                  value={displayTime}
                  onChange={(e) => {
                    setScrubValue(Number(e.target.value));
                    resetHudTimer();
                  }}
                  onPointerUp={commitScrub}
                  onMouseUp={commitScrub}
                  onTouchEnd={commitScrub}
                  className="tesla-scrubber absolute inset-0 w-full"
                  aria-label="Seek timeline"
                />
              </div>
              <div className="flex justify-between text-xs font-mono text-zinc-300/90">
                <span>{formatDuration(displayTime)}</span>
                <span>{formatDuration(duration)}</span>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-3">
            {/* Volume */}
            <div className="flex items-center gap-2.5">
              <button
                onClick={toggleMute}
                className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md flex items-center justify-center transition"
                aria-label={muted ? "Unmute" : "Mute"}
              >
                {muted || volume === 0 ? (
                  <VolumeX className="w-4 h-4 text-red-400" />
                ) : (
                  <Volume2 className="w-4 h-4" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => handleVolumeChange(Number(e.target.value))}
                className="tesla-range w-24 sm:w-28"
                aria-label="Volume"
              />
            </div>

            {/* Right controls */}
            <div className="flex items-center gap-2 relative">
              {!info?.isLive && (
                <button
                  onClick={cycleSpeed}
                  className="h-10 px-3.5 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md text-xs font-semibold transition"
                >
                  {playbackRate}x
                </button>
              )}

              {info && info.qualities.length > 0 && (
                <div className="relative">
                  <button
                    onClick={() => {
                      setShowQualityMenu((v) => !v);
                      resetHudTimer();
                    }}
                    className="h-10 px-3.5 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md text-xs font-semibold flex items-center gap-1.5 transition"
                  >
                    <Settings2 className="w-3.5 h-3.5 text-zinc-300" />
                    {selectedQuality}
                  </button>

                  {showQualityMenu && (
                    <div className="absolute bottom-13 right-0 w-36 rounded-2xl bg-zinc-900/95 backdrop-blur-xl border border-white/10 p-1.5 shadow-2xl space-y-0.5 z-40">
                      {info.qualities.map((q) => (
                        <button
                          key={q.label}
                          onClick={() => handleQualitySelect(q.label)}
                          className={`w-full h-10 px-3 rounded-xl flex items-center justify-between text-xs font-semibold transition ${
                            q.label === selectedQuality
                              ? "bg-red-600 text-white"
                              : "hover:bg-white/10 text-zinc-200"
                          }`}
                        >
                          <span>{q.label}</span>
                          {q.fps > 35 && <span className="text-[10px] opacity-80">{q.fps}fps</span>}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {queueCount > 0 && (
                <button
                  onClick={onNextInQueue}
                  className="h-10 px-4 rounded-full bg-white/15 hover:bg-white/25 backdrop-blur-md text-xs font-semibold flex items-center gap-1.5 transition"
                >
                  <SkipForward className="w-3.5 h-3.5" />
                  Next
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
