export type PlayerState =
  | "idle"
  | "loading"
  | "buffering"
  | "playing"
  | "paused"
  | "ended"
  | "error";

export interface PlayerStats {
  fps: number;
  width: number;
  height: number;
  videoCodec: string;
  decoderMode: "software" | "auto";
  renderer: "2d" | "none";
  audioMode: "webcodecs" | "decodeAudioData" | "none";
  decodeQueueSize: number;
  videoQueueSize: number;
  packetQueueBytes: number;
  bufferedAheadSec: number;
  droppedFrames: number;
  avDriftMs: number;
  currentTimeSec: number;
}

export type MainToWorkerMessage =
  | { type: "init"; canvas: OffscreenCanvas }
  | { type: "play"; url: string; startSec: number; isLive: boolean; playbackRate: number }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "stop" }
  | { type: "setRate"; rate: number }
  | { type: "audioClock"; mediaPtsMs: number; epochMs: number; running: boolean }
  | { type: "audioStarted"; firstAudioPtsMs: number };

export type WorkerToMainMessage =
  | { type: "ready"; renderer: "2d" }
  | { type: "state"; state: PlayerState; detail?: string }
  | { type: "audio"; data: ArrayBuffer; ptsMs: number; generation: number }
  | { type: "time"; currentTimeSec: number; bufferedSec: number }
  | { type: "stats"; stats: Omit<PlayerStats, "audioMode"> }
  | { type: "error"; message: string }
  | { type: "ended" };
