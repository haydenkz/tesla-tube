import { useCallback, useEffect, useState } from "react";
import { Activity, ListVideo, Loader2, LogOut, Play, Search, X } from "lucide-react";
import {
  api,
  clearHistoryStorage,
  loadHistory,
  loadQueue,
  saveHistoryEntry,
  saveQueue,
  UnauthorizedError,
  type HistoryEntry,
  type YouTubeSearchItem,
  type YouTubeVideoInfo,
} from "./api/client";
import { CanvasPlayer } from "./player/CanvasPlayer";
import type { PlayerStats } from "./player/types";
import { DiagnosticsModal } from "./components/DiagnosticsModal";
import { PinGate } from "./components/PinGate";
import { QueueDrawer } from "./components/QueueDrawer";
import { SearchView } from "./components/SearchView";

export function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);

  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<YouTubeSearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [activeVideo, setActiveVideo] = useState<{ id: string; startSec: number } | null>(null);
  const [queue, setQueue] = useState<YouTubeSearchItem[]>(() => loadQueue());
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory());

  const [queueOpen, setQueueOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [liveStats, setLiveStats] = useState<PlayerStats | null>(null);

  const checkAuth = useCallback(async () => {
    try {
      const status = await api.authStatus();
      setAuthRequired(status.required);
      setAuthenticated(status.authenticated);
    } catch {
      setAuthRequired(false);
      setAuthenticated(true);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  const handleSearch = useCallback(async (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    setSearchInput(q);
    setQuery(q);
    setSearching(true);
    setSearchError(null);
    try {
      const items = await api.searchYouTube(q, 16);
      setResults(items);
      if (items.length === 1 && (q.includes("youtube.com") || q.includes("youtu.be"))) {
        setActiveVideo({ id: items[0].id, startSec: 0 });
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthenticated(false);
        return;
      }
      setSearchError(err instanceof Error ? err.message : "Search failed");
    } finally {
      setSearching(false);
    }
  }, []);

  const handlePlayVideo = useCallback((item: YouTubeSearchItem, resumeSec = 0) => {
    setActiveVideo({ id: item.id, startSec: resumeSec });
  }, []);

  const handleToggleQueue = useCallback((item: YouTubeSearchItem) => {
    setQueue((prev) => {
      const exists = prev.some((q) => q.id === item.id);
      const next = exists ? prev.filter((q) => q.id !== item.id) : [...prev, item];
      saveQueue(next);
      return next;
    });
  }, []);

  const handleRemoveFromQueue = useCallback((id: string) => {
    setQueue((prev) => {
      const next = prev.filter((q) => q.id !== id);
      saveQueue(next);
      return next;
    });
  }, []);

  const handleClearQueue = useCallback(() => {
    setQueue([]);
    saveQueue([]);
  }, []);

  const handleClearHistory = useCallback(() => {
    setHistory([]);
    clearHistoryStorage();
  }, []);

  const handleNextInQueue = useCallback(() => {
    setQueue((prev) => {
      if (prev.length === 0) return prev;
      const [nextItem, ...rest] = prev;
      saveQueue(rest);
      setActiveVideo({ id: nextItem.id, startSec: 0 });
      return rest;
    });
  }, []);

  const handleProgressSave = useCallback((info: YouTubeVideoInfo, positionSec: number) => {
    const next = saveHistoryEntry({
      id: info.id,
      title: info.title,
      channel: info.channel,
      thumbnail: info.thumbnail,
      duration: info.duration,
      isLive: info.isLive,
      positionSec: Math.floor(positionSec),
      updatedAt: Date.now(),
    });
    setHistory(next);
  }, []);

  const handleLogout = async () => {
    try {
      await api.logout();
    } finally {
      setActiveVideo(null);
      setAuthenticated(false);
    }
  };

  if (!authChecked) {
    return (
      <div className="min-h-dvh bg-[#090a0d] flex items-center justify-center">
        <Loader2 className="w-7 h-7 text-zinc-500 animate-spin" />
      </div>
    );
  }

  if (authRequired && !authenticated) {
    return <PinGate onAuthenticated={() => setAuthenticated(true)} />;
  }

  const queuedIds = new Set(queue.map((q) => q.id));

  return (
    <div className="min-h-dvh bg-[#090a0d] text-zinc-100 flex flex-col">
      {/* Unified browse header — hidden during playback so video fills 100% of the screen */}
      {!activeVideo && (
        <header className="sticky top-0 z-40 h-16 px-4 sm:px-6 border-b border-white/[0.06] bg-[#090a0d]/90 backdrop-blur-xl flex items-center gap-3 sm:gap-5">
          <button
            onClick={() => {
              setQuery("");
              setSearchInput("");
              setResults([]);
              setSearchError(null);
            }}
            className="flex items-center gap-2.5 shrink-0"
          >
            <div className="w-9 h-9 rounded-xl bg-red-600 flex items-center justify-center shadow-lg shadow-red-600/20">
              <Play className="w-4 h-4 fill-white ml-0.5" />
            </div>
            <span className="font-semibold text-base tracking-tight hidden sm:inline">
              TeslaPlay
            </span>
          </button>

          {/* Integrated Search Input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSearch(searchInput);
            }}
            className="flex-1 max-w-2xl mx-auto flex items-center gap-2"
          >
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-zinc-500 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search YouTube or paste a link..."
                className="w-full h-11 pl-11 pr-10 rounded-full bg-white/[0.06] border border-white/[0.08] focus:border-white/25 focus:bg-white/[0.09] focus:outline-none text-sm sm:text-base placeholder:text-zinc-500 transition"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => setSearchInput("")}
                  className="w-8 h-8 rounded-full hover:bg-white/10 text-zinc-400 flex items-center justify-center absolute right-1.5 top-1/2 -translate-y-1/2"
                  aria-label="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
            <button
              type="submit"
              disabled={searching || !searchInput.trim()}
              className="h-11 px-5 rounded-full bg-red-600 hover:bg-red-500 active:scale-95 disabled:bg-white/[0.06] disabled:text-zinc-500 text-sm font-medium transition flex items-center justify-center shrink-0"
            >
              {searching ? <Loader2 className="w-4 h-4 animate-spin" /> : "Search"}
            </button>
          </form>

          {/* Compact Utility Actions */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => setQueueOpen(true)}
              className="h-10 px-3 rounded-full bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] text-sm font-medium flex items-center gap-2 transition"
              title="Queue & History"
            >
              <ListVideo className="w-4 h-4 text-zinc-300" />
              <span className="hidden md:inline text-zinc-300">Queue</span>
              {queue.length > 0 && (
                <span className="min-w-5 h-5 px-1.5 rounded-full bg-red-600 text-[11px] font-semibold flex items-center justify-center">
                  {queue.length}
                </span>
              )}
            </button>

            <button
              onClick={() => setDiagOpen(true)}
              className="w-10 h-10 rounded-full bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.07] flex items-center justify-center text-zinc-400 hover:text-zinc-100 transition"
              title="Diagnostics"
              aria-label="Diagnostics"
            >
              <Activity className="w-4 h-4" />
            </button>

            {authRequired && (
              <button
                onClick={() => void handleLogout()}
                className="w-10 h-10 rounded-full bg-white/[0.05] hover:bg-red-500/20 border border-white/[0.07] flex items-center justify-center text-zinc-400 hover:text-red-400 transition"
                title="Lock"
                aria-label="Lock"
              >
                <LogOut className="w-4 h-4" />
              </button>
            )}
          </div>
        </header>
      )}

      {/* Main Content */}
      <main className="flex-1">
        {activeVideo ? (
          <CanvasPlayer
            videoId={activeVideo.id}
            initialStartSec={activeVideo.startSec}
            queueCount={queue.length}
            onBack={() => setActiveVideo(null)}
            onOpenQueue={() => setQueueOpen(true)}
            onNextInQueue={handleNextInQueue}
            onProgressSave={handleProgressSave}
            onStatsUpdate={setLiveStats}
          />
        ) : (
          <SearchView
            query={query}
            results={results}
            searching={searching}
            error={searchError}
            history={history}
            queuedIds={queuedIds}
            onSearch={(q) => void handleSearch(q)}
            onPlay={handlePlayVideo}
            onToggleQueue={handleToggleQueue}
          />
        )}
      </main>

      <QueueDrawer
        open={queueOpen}
        onClose={() => setQueueOpen(false)}
        queue={queue}
        history={history}
        activeVideoId={activeVideo?.id || null}
        onPlayVideo={handlePlayVideo}
        onRemoveFromQueue={handleRemoveFromQueue}
        onClearQueue={handleClearQueue}
        onClearHistory={handleClearHistory}
      />

      <DiagnosticsModal
        open={diagOpen}
        onClose={() => setDiagOpen(false)}
        liveStats={liveStats}
      />
    </div>
  );
}
