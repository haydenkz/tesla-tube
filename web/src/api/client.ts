export interface YouTubeSearchItem {
  id: string;
  title: string;
  channel: string;
  duration: number | null;
  thumbnail: string;
  isLive: boolean;
  viewCount: number | null;
}

export interface YouTubeQuality {
  label: string;
  height: number;
  fps: number;
  bitrateKbps: number;
  remux: boolean;
}

export interface YouTubeVideoInfo {
  id: string;
  title: string;
  channel: string;
  duration: number | null;
  thumbnail: string;
  isLive: boolean;
  qualities: YouTubeQuality[];
  defaultQuality: string;
}

export interface HealthStatus {
  ok: boolean;
  activeStreams: number;
  maxStreams: number;
  authRequired: boolean;
}

export interface AuthStatus {
  required: boolean;
  authenticated: boolean;
}

export interface HistoryEntry {
  id: string;
  title: string;
  channel: string;
  thumbnail: string;
  duration: number | null;
  isLive: boolean;
  positionSec: number;
  updatedAt: number;
}

export class UnauthorizedError extends Error {
  constructor() {
    super("Authentication required");
    this.name = "UnauthorizedError";
  }
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  if (res.status === 401) {
    throw new UnauthorizedError();
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return body;
}

export const api = {
  health(): Promise<HealthStatus> {
    return apiFetch<HealthStatus>("/api/health");
  },

  authStatus(): Promise<AuthStatus> {
    return apiFetch<AuthStatus>("/api/auth/status");
  },

  login(pin: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ pin }),
    });
  },

  logout(): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>("/api/auth/logout", {
      method: "POST",
    });
  },

  async searchYouTube(query: string, limit = 16): Promise<YouTubeSearchItem[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    const data = await apiFetch<{ items: YouTubeSearchItem[] }>(`/api/youtube/search?${params}`);
    return data.items || [];
  },

  getYouTubeInfo(id: string): Promise<YouTubeVideoInfo> {
    return apiFetch<YouTubeVideoInfo>(`/api/youtube/info/${encodeURIComponent(id)}`);
  },

  buildStreamUrl(id: string, quality: string, startSec: number): string {
    const params = new URLSearchParams();
    if (quality) params.set("quality", quality);
    if (startSec > 0.5) params.set("t", startSec.toFixed(2));
    return `/api/youtube/stream/${encodeURIComponent(id)}?${params.toString()}`;
  },
};

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

const HISTORY_KEY = "tesla_play_history_v1";
const QUEUE_KEY = "tesla_play_queue_v1";
const QUALITY_KEY = "tesla_play_quality_v1";

export function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 24) : [];
  } catch {
    return [];
  }
}

export function saveHistoryEntry(entry: HistoryEntry): HistoryEntry[] {
  const current = loadHistory().filter((h) => h.id !== entry.id);
  const next = [entry, ...current].slice(0, 24);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function clearHistoryStorage(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // ignore
  }
}

export function loadQueue(): YouTubeSearchItem[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 50) : [];
  } catch {
    return [];
  }
}

export function saveQueue(items: YouTubeSearchItem[]): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    // ignore
  }
}

export function loadPreferredQuality(): string {
  try {
    return localStorage.getItem(QUALITY_KEY) || "720p";
  } catch {
    return "720p";
  }
}

export function savePreferredQuality(q: string): void {
  try {
    localStorage.setItem(QUALITY_KEY, q);
  } catch {
    // ignore
  }
}
