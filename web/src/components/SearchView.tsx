import { Check, Clock, Plus, Radio, Search } from "lucide-react";
import {
  formatDuration,
  type HistoryEntry,
  type YouTubeSearchItem,
} from "../api/client";

interface SearchViewProps {
  query: string;
  results: YouTubeSearchItem[];
  searching: boolean;
  error: string | null;
  history: HistoryEntry[];
  queuedIds: Set<string>;
  onSearch: (q: string) => void;
  onPlay: (item: YouTubeSearchItem, resumeSec?: number) => void;
  onToggleQueue: (item: YouTubeSearchItem) => void;
}

const TOPICS = [
  { label: "Tech", query: "tech reviews" },
  { label: "Music", query: "music videos" },
  { label: "Gaming", query: "gaming highlights" },
  { label: "Science", query: "science documentary" },
  { label: "Motorsports", query: "formula 1 highlights" },
  { label: "Podcasts", query: "podcast full episode" },
  { label: "Comedy", query: "stand up comedy" },
  { label: "Live", query: "lofi live stream" },
];

export function SearchView({
  query,
  results,
  searching,
  error,
  history,
  queuedIds,
  onSearch,
  onPlay,
  onToggleQueue,
}: SearchViewProps) {
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-5 space-y-7">
      {/* Compact topic pills */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {TOPICS.map((t) => {
          const active = query.toLowerCase() === t.query.toLowerCase();
          return (
            <button
              key={t.label}
              type="button"
              onClick={() => onSearch(t.query)}
              className={`h-9 px-4 rounded-full text-sm font-medium whitespace-nowrap transition shrink-0 ${
                active
                  ? "bg-zinc-100 text-zinc-950"
                  : "bg-white/[0.06] hover:bg-white/[0.11] text-zinc-300"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="rounded-2xl bg-red-500/10 border border-red-500/25 px-5 py-3.5 text-red-200 text-sm">
          {error}
        </div>
      )}

      {/* Loading skeleton grid */}
      {searching && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-6">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="space-y-3 animate-pulse">
              <div className="aspect-video rounded-2xl bg-white/[0.06]" />
              <div className="space-y-2 px-1">
                <div className="h-4 w-5/6 rounded bg-white/[0.07]" />
                <div className="h-3 w-2/5 rounded bg-white/[0.05]" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Search Results */}
      {!searching && results.length > 0 && (
        <section className="space-y-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-base font-semibold text-zinc-200">
              {query ? `Results for "${query}"` : "Results"}
            </h2>
            <span className="text-xs text-zinc-500">{results.length} videos</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-6">
            {results.map((item) => {
              const inQueue = queuedIds.has(item.id);
              return (
                <div key={item.id} className="group flex flex-col">
                  <div className="relative aspect-video rounded-2xl overflow-hidden bg-zinc-900">
                    <button
                      onClick={() => onPlay(item, 0)}
                      className="w-full h-full block text-left"
                    >
                      <img
                        src={item.thumbnail}
                        alt={item.title}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-300"
                      />
                    </button>

                    {/* Duration / Live badge */}
                    <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-md bg-black/80 backdrop-blur-sm text-[11px] font-semibold tracking-wide pointer-events-none flex items-center gap-1">
                      {item.isLive ? (
                        <>
                          <Radio className="w-3 h-3 text-red-500" />
                          <span className="text-red-400">LIVE</span>
                        </>
                      ) : (
                        formatDuration(item.duration)
                      )}
                    </div>

                    {/* Quick queue toggle */}
                    <button
                      onClick={() => onToggleQueue(item)}
                      className={`absolute top-2 right-2 w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center transition active:scale-90 ${
                        inQueue
                          ? "bg-red-600 text-white shadow-lg"
                          : "bg-black/65 hover:bg-black/85 text-zinc-200"
                      }`}
                      title={inQueue ? "Remove from queue" : "Add to queue"}
                      aria-label={inQueue ? "Remove from queue" : "Add to queue"}
                    >
                      {inQueue ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                    </button>
                  </div>

                  <button
                    onClick={() => onPlay(item, 0)}
                    className="pt-2.5 px-0.5 text-left"
                  >
                    <h3 className="font-medium text-sm sm:text-[15px] text-zinc-100 group-hover:text-white line-clamp-2 leading-snug">
                      {item.title}
                    </h3>
                    <p className="text-xs text-zinc-400 mt-1 truncate">{item.channel}</p>
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Continue Watching */}
      {history.length > 0 && (
        <section className="space-y-4">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-zinc-400" />
            <h2 className="text-base font-semibold text-zinc-200">Continue Watching</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-4 gap-y-6">
            {history.slice(0, 8).map((h) => (
              <button
                key={h.id}
                onClick={() =>
                  onPlay(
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
                  )
                }
                className="group text-left flex flex-col active:scale-[0.98] transition"
              >
                <div className="relative aspect-video rounded-2xl overflow-hidden bg-zinc-900">
                  <img
                    src={h.thumbnail}
                    alt={h.title}
                    loading="lazy"
                    className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-300"
                  />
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
                <div className="pt-2.5 px-0.5">
                  <div className="font-medium text-sm text-zinc-100 line-clamp-2 leading-snug">
                    {h.title}
                  </div>
                  <div className="text-xs text-zinc-400 mt-1 truncate">
                    {h.channel}
                    {!h.isLive && h.positionSec > 5
                      ? ` · ${formatDuration(h.positionSec)}`
                      : ""}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Minimal welcome state */}
      {results.length === 0 && !searching && history.length === 0 && (
        <div className="py-20 text-center space-y-3">
          <div className="w-14 h-14 rounded-2xl bg-white/[0.05] border border-white/[0.07] text-zinc-400 flex items-center justify-center mx-auto">
            <Search className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-semibold text-zinc-200">
            Search YouTube or paste a link
          </h2>
          <p className="text-sm text-zinc-500 max-w-md mx-auto">
            Pick a topic above or use the search bar to start watching. Passenger &amp; parked use
            only.
          </p>
        </div>
      )}
    </div>
  );
}
