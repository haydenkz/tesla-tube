import { useEffect, useState } from "react";
import { Activity, CheckCircle2, X, XCircle } from "lucide-react";
import { api, type HealthStatus } from "../api/client";
import type { PlayerStats } from "../player/types";

interface DiagnosticsModalProps {
  open: boolean;
  onClose: () => void;
  liveStats: PlayerStats | null;
}

interface ProbeCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export function DiagnosticsModal({ open, onClose, liveStats }: DiagnosticsModalProps) {
  const [checks, setChecks] = useState<ProbeCheck[]>([]);
  const [health, setHealth] = useState<HealthStatus | null>(null);

  useEffect(() => {
    if (!open) return;

    let cancelled = false;

    async function runProbe() {
      const results: ProbeCheck[] = [];

      const secure = window.isSecureContext === true;
      results.push({
        label: "Secure Context (HTTPS / localhost)",
        ok: secure,
        detail: secure
          ? window.location.origin
          : "WebCodecs requires HTTPS (use Cloudflare Tunnel)",
      });

      const hasWorker = typeof Worker === "function";
      const hasOffscreen =
        typeof HTMLCanvasElement !== "undefined" &&
        typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function";
      results.push({
        label: "Web Worker & OffscreenCanvas (2D)",
        ok: hasWorker && hasOffscreen,
        detail: hasWorker && hasOffscreen ? "Supported" : "Unavailable",
      });

      const hasVideoDec =
        typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
      let h264Detail = "Unavailable";
      let h264Ok = false;
      if (hasVideoDec) {
        try {
          const sw = await VideoDecoder.isConfigSupported({
            codec: "avc1.640028",
            hardwareAcceleration: "prefer-software",
          });
          if (sw.supported) {
            h264Ok = true;
            h264Detail = "H.264 High (software / auto)";
          } else {
            const auto = await VideoDecoder.isConfigSupported({
              codec: "avc1.42e01e",
              hardwareAcceleration: "no-preference",
            });
            h264Ok = Boolean(auto.supported);
            h264Detail = auto.supported ? "H.264 Baseline (auto)" : "Not supported";
          }
        } catch (err) {
          h264Detail = err instanceof Error ? err.message : "Probe error";
        }
      }
      results.push({
        label: "WebCodecs VideoDecoder (H.264)",
        ok: hasVideoDec && h264Ok,
        detail: h264Detail,
      });

      const hasAudioDec =
        typeof AudioDecoder === "function" && typeof EncodedAudioChunk === "function";
      const hasAudioCtx =
        typeof window.AudioContext === "function" ||
        typeof (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext ===
          "function";
      results.push({
        label: "Web Audio & AudioDecoder",
        ok: hasAudioCtx,
        detail: hasAudioDec
          ? "WebCodecs AudioDecoder + AudioContext"
          : hasAudioCtx
            ? "AudioContext.decodeAudioData fallback"
            : "Unavailable",
      });

      const mediaTagCount = document.querySelectorAll("video, audio").length;
      results.push({
        label: "Zero <video>/<audio> DOM Tags",
        ok: mediaTagCount === 0,
        detail: `${mediaTagCount} native media elements`,
      });

      if (!cancelled) setChecks(results);

      try {
        const h = await api.health();
        if (!cancelled) setHealth(h);
      } catch {
        if (!cancelled) setHealth(null);
      }
    }

    void runProbe();
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-3xl bg-zinc-900/95 border border-white/10 p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-3 min-w-0">
            <Activity className="w-5 h-5 text-red-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">Diagnostics</h2>
              <p className="text-[11px] text-zinc-500 truncate">{navigator.userAgent}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-10 h-10 rounded-full bg-white/[0.06] hover:bg-white/[0.12] flex items-center justify-center shrink-0 transition"
            aria-label="Close diagnostics"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-2 mb-5">
          {checks.map((c) => (
            <div
              key={c.label}
              className="flex items-center justify-between gap-3 rounded-2xl bg-black/40 border border-white/[0.06] px-4 py-3"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {c.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <XCircle className="w-4 h-4 text-red-400 shrink-0" />
                )}
                <span className="text-sm font-medium">{c.label}</span>
              </div>
              <span className="text-xs text-zinc-400 text-right truncate max-w-[45%]">
                {c.detail}
              </span>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="rounded-2xl bg-black/40 border border-white/[0.06] p-4">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">Server</div>
            {health ? (
              <div className="space-y-1 text-xs text-zinc-300">
                <div>
                  Status: <span className="text-emerald-400 font-medium">Healthy</span>
                </div>
                <div>
                  Active Streams: {health.activeStreams} / {health.maxStreams}
                </div>
                <div>PIN Gate: {health.authRequired ? "Enabled" : "Disabled"}</div>
              </div>
            ) : (
              <div className="text-xs text-red-400">Backend unreachable</div>
            )}
          </div>

          <div className="rounded-2xl bg-black/40 border border-white/[0.06] p-4">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500 mb-2">
              Live Player
            </div>
            {liveStats ? (
              <div className="space-y-1 text-xs text-zinc-300">
                <div>
                  {liveStats.width}×{liveStats.height} @ {liveStats.fps} fps ({liveStats.renderer},{" "}
                  {liveStats.decoderMode})
                </div>
                <div>
                  {liveStats.videoCodec} · audio: {liveStats.audioMode}
                </div>
                <div>
                  Buf {liveStats.bufferedAheadSec}s · Drift {liveStats.avDriftMs}ms · Drops{" "}
                  {liveStats.droppedFrames}
                </div>
              </div>
            ) : (
              <div className="text-xs text-zinc-500">Play a video to inspect live metrics</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
