import { Clock, ListVideo, Play, Trash2, X } from "lucide-react";
import { formatDuration, type HistoryEntry, type YouTubeSearchItem } from "../api/client";

interface QueueDrawerProps {
  open: boolean;
  onClose: () => void;
  queue: YouTubeSearchItem[];
  history: HistoryEntry[];
  activeVideoId: string | null;
  onPlayVideo: (item: YouTubeSearchItem, resumeSec?: number) => void;
  onRemoveFromQueue: (id: string) => void;
  onClearQueue: () => void;
  onClearHistory: () => void;
}

export function QueueDrawer({
  open,
  onClose,
  queue,
  history,
  activeVideoId,
  onPlayVideo,
  onRemoveFromQueue,
  onClearQueue,
  onClearHistory,
}: QueueDrawerProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex justify-end"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md h-full bg-[#111318] border-l border-white/[0.08] flex flex-col shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5">
            <ListVideo className="w-5 h-5 text-red-400" />
            <h2 className="text-base font-semibold">Queue & History</h2>
          </div>
          <button
            onClick={onClose}
            className="w-10 h-10 rounded-full bg-white/[0.06] hover:bg-white/[0.12] flex items-center justify-center transition"
            aria-label="Close queue"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {/* Up Next Queue */}
          <section>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-[11px] uppercase tracking-wider text-zinc-400 font-semibold">
                Up Next ({queue.length})
              </h3>
              {queue.length > 0 && (
                <button
                  onClick={onClearQueue}
                  className="text-xs text-zinc-400 hover:text-red-400 px-2 py-1 transition"
                >
                  Clear
                </button>
              )}
            </div>

            {queue.length === 0 ? (
              <p className="text-sm text-zinc-500 rounded-2xl bg-black/35 border border-white/[0.06] p-4">
                Tap <span className="text-zinc-300 font-medium">+</span> on any video to add it to
                your queue.
              </p>
            ) : (
              <div className="space-y-2">
                {queue.map((item) => (
                  <div
                    key={item.id}
                    className={`flex items-center gap-3 p-2 rounded-2xl border transition ${
                      item.id === activeVideoId
                        ? "bg-red-500/10 border-red-500/35"
                        : "bg-black/35 border-white/[0.06]"
                    }`}
                  >
                    <button
                      onClick={() => {
                        onPlayVideo(item, 0);
                        onClose();
                      }}
                      className="flex items-center gap-3 flex-1 min-w-0 text-left"
                    >
                      <div className="relative w-24 aspect-video rounded-xl overflow-hidden bg-zinc-900 shrink-0">
                        <img
                          src={item.thumbnail}
                          alt={item.title}
                          className="w-full h-full object-cover"
                        />
                        <div className="absolute inset-0 bg-black/30 flex items-center justify-center opacity-0 hover:opacity-100 transition">
                          <Play className="w-4 h-4 fill-white" />
                        </div>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium line-clamp-2 leading-snug">
                          {item.title}
                        </div>
                        <div className="text-xs text-zinc-400 mt-0.5 truncate">
                          {item.channel} · {item.isLive ? "LIVE" : formatDuration(item.duration)}
                        </div>
                      </div>
                    </button>
                    <button
                      onClick={() => onRemoveFromQueue(item.id)}
                      className="w-9 h-9 rounded-full bg-white/[0.05] hover:bg-red-500/20 hover:text-red-400 flex items-center justify-center shrink-0 transition"
                      aria-label="Remove from queue"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Recently Watched */}
          <section>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-[11px] uppercase tracking-wider text-zinc-400 font-semibold flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5" /> Recently Watched ({history.length})
              </h3>
              {history.length > 0 && (
                <button
                  onClick={onClearHistory}
                  className="text-xs text-zinc-400 hover:text-red-400 px-2 py-1 transition"
                >
                  Clear
                </button>
              )}
            </div>

            {history.length === 0 ? (
              <p className="text-sm text-zinc-500 rounded-2xl bg-black/35 border border-white/[0.06] p-4">
                Watched videos and resume timestamps appear here.
              </p>
            ) : (
              <div className="space-y-2">
                {history.map((h) => (
                  <button
                    key={h.id}
                    onClick={() => {
                      onPlayVideo(
                        {
                          id: h.id,
                          title: h.title,
                          channel: h.channel,
                          duration: h.duration,
                          thumbnail: h.thumbnail,
                          isLive: h.isLive,
                          viewCount: null,
                        },
                        h.isLive ? 0 : h.positionSec,
                      );
                      onClose();
                    }}
                    className="w-full flex items-center gap-3 p-2 rounded-2xl bg-black/35 hover:bg-white/[0.06] border border-white/[0.06] text-left transition"
                  >
                    <div className="relative w-24 aspect-video rounded-xl overflow-hidden bg-zinc-900 shrink-0">
                      <img src={h.thumbnail} alt={h.title} className="w-full h-full object-cover" />
                      {!h.isLive && h.duration && h.duration > 0 && h.positionSec > 5 && (
                        <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/20">
                          <div
                            className="h-full bg-red-500"
                            style={{
                              width: `${Math.min(100, (h.positionSec / h.duration) * 100)}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium line-clamp-2 leading-snug">{h.title}</div>
                      <div className="text-xs text-zinc-400 mt-0.5 truncate">
                        {h.channel}
                        {!h.isLive && h.positionSec > 5
                          ? ` · ${formatDuration(h.positionSec)}`
                          : ""}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
