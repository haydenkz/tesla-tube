export interface PesPacket {
  stream: "video" | "audio";
  ptsMs: number;
  dtsMs: number;
  ptsUs: number;
  payload: Uint8Array;
}

export interface MpegTsCallbacks {
  onPes: (packet: PesPacket) => void;
}

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC = 0x0f;
const PTS_WRAP_MODULO = 8589934592; // 2^33 (90 kHz ticks)
const PTS_WRAP_THRESHOLD = PTS_WRAP_MODULO / 2;

function parsePts90k(buf: Uint8Array, offset: number): number {
  const b0 = (buf[offset] & 0x0e) * 536870912; // << 29
  const b1 = buf[offset + 1] * 4194304;        // << 22
  const b2 = (buf[offset + 2] & 0xfe) * 16384; // << 14
  const b3 = buf[offset + 3] * 128;            // << 7
  const b4 = (buf[offset + 4] >>> 1) & 0x7f;
  return b0 + b1 + b2 + b3 + b4;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

class PtsUnwrapper {
  private lastRaw: number | null = null;
  private wrapOffset = 0;

  unwrap(raw90k: number): number {
    if (this.lastRaw !== null) {
      const diff = raw90k - this.lastRaw;
      if (diff < -PTS_WRAP_THRESHOLD) {
        this.wrapOffset += PTS_WRAP_MODULO;
      } else if (diff > PTS_WRAP_THRESHOLD && this.wrapOffset >= PTS_WRAP_MODULO) {
        this.wrapOffset -= PTS_WRAP_MODULO;
      }
    }
    this.lastRaw = raw90k;
    return raw90k + this.wrapOffset;
  }

  reset(): void {
    this.lastRaw = null;
    this.wrapOffset = 0;
  }
}

export class MpegTsDemuxer {
  private remainder: Uint8Array = new Uint8Array(0);
  private pmtPid: number | null = null;
  private videoPid: number | null = null;
  private audioPid: number | null = null;

  private videoChunks: Uint8Array[] = [];
  private audioChunks: Uint8Array[] = [];
  private videoPtsUnwrapper = new PtsUnwrapper();
  private audioPtsUnwrapper = new PtsUnwrapper();

  constructor(private callbacks: MpegTsCallbacks) {}

  reset(): void {
    this.remainder = new Uint8Array(0);
    this.pmtPid = null;
    this.videoPid = null;
    this.audioPid = null;
    this.videoChunks = [];
    this.audioChunks = [];
    this.videoPtsUnwrapper.reset();
    this.audioPtsUnwrapper.reset();
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;

    let data: Uint8Array;
    if (this.remainder.byteLength > 0) {
      data = new Uint8Array(this.remainder.byteLength + chunk.byteLength);
      data.set(this.remainder, 0);
      data.set(chunk, this.remainder.byteLength);
    } else {
      data = chunk;
    }

    let offset = 0;
    const len = data.byteLength;

    while (offset + TS_PACKET_SIZE <= len) {
      // Sync recovery if alignment drifted
      if (data[offset] !== TS_SYNC_BYTE) {
        const nextSync = this.findSync(data, offset, len);
        if (nextSync < 0) {
          offset = len;
          break;
        }
        offset = nextSync;
        if (offset + TS_PACKET_SIZE > len) break;
      }

      this.parsePacket(data, offset);
      offset += TS_PACKET_SIZE;
    }

    if (offset < len) {
      // Copy trailing bytes so incoming ArrayBuffer can be safely released
      this.remainder = data.slice(offset);
    } else {
      this.remainder = new Uint8Array(0);
    }
  }

  flush(): void {
    this.flushPes("video");
    this.flushPes("audio");
  }

  private findSync(data: Uint8Array, start: number, len: number): number {
    for (let i = start; i < len; i++) {
      if (data[i] === TS_SYNC_BYTE) {
        if (i + TS_PACKET_SIZE >= len || data[i + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
          return i;
        }
      }
    }
    return -1;
  }

  private parsePacket(data: Uint8Array, off: number): void {
    const pusi = (data[off + 1] & 0x40) !== 0;
    const pid = ((data[off + 1] & 0x1f) << 8) | data[off + 2];
    const afc = (data[off + 3] >>> 4) & 0x03;

    // 0b00 = reserved, 0b10 = adaptation field only (no payload)
    if (afc === 0 || afc === 2) return;

    let pos = off + 4;
    if (afc === 3) {
      const adaptLen = data[pos];
      pos += 1 + adaptLen;
      if (pos >= off + TS_PACKET_SIZE) return;
    }

    const end = off + TS_PACKET_SIZE;

    if (pid === 0x0000) {
      this.parsePat(data, pos, end, pusi);
      return;
    }

    if (this.pmtPid !== null && pid === this.pmtPid) {
      this.parsePmt(data, pos, end, pusi);
      return;
    }

    if (this.videoPid !== null && pid === this.videoPid) {
      this.accumulatePes("video", data, pos, end, pusi);
    } else if (this.audioPid !== null && pid === this.audioPid) {
      this.accumulatePes("audio", data, pos, end, pusi);
    }
  }

  private parsePat(data: Uint8Array, pos: number, end: number, pusi: boolean): void {
    if (pusi) {
      const pointer = data[pos];
      pos += 1 + pointer;
    }
    if (pos + 8 > end || data[pos] !== 0x00) return;

    const sectionLen = ((data[pos + 1] & 0x0f) << 8) | data[pos + 2];
    const tableEnd = Math.min(end, pos + 3 + sectionLen - 4);
    for (let i = pos + 8; i + 4 <= tableEnd; i += 4) {
      const programNum = (data[i] << 8) | data[i + 1];
      const progPid = ((data[i + 2] & 0x1f) << 8) | data[i + 3];
      if (programNum !== 0) {
        this.pmtPid = progPid;
        return;
      }
    }
  }

  private parsePmt(data: Uint8Array, pos: number, end: number, pusi: boolean): void {
    if (pusi) {
      const pointer = data[pos];
      pos += 1 + pointer;
    }
    if (pos + 12 > end || data[pos] !== 0x02) return;

    const sectionLen = ((data[pos + 1] & 0x0f) << 8) | data[pos + 2];
    const tableEnd = Math.min(end, pos + 3 + sectionLen - 4);
    const programInfoLen = ((data[pos + 10] & 0x0f) << 8) | data[pos + 11];

    let i = pos + 12 + programInfoLen;
    while (i + 5 <= tableEnd) {
      const streamType = data[i];
      const esPid = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
      const esInfoLen = ((data[i + 3] & 0x0f) << 8) | data[i + 4];
      if (streamType === STREAM_TYPE_H264) {
        this.videoPid = esPid;
      } else if (streamType === STREAM_TYPE_AAC) {
        this.audioPid = esPid;
      }
      i += 5 + esInfoLen;
    }
  }

  private accumulatePes(
    stream: "video" | "audio",
    data: Uint8Array,
    pos: number,
    end: number,
    pusi: boolean,
  ): void {
    const chunks = stream === "video" ? this.videoChunks : this.audioChunks;
    if (pusi) {
      if (chunks.length > 0) {
        this.flushPes(stream);
      }
      chunks.push(data.slice(pos, end));
    } else if (chunks.length > 0) {
      chunks.push(data.slice(pos, end));
    }
  }

  private flushPes(stream: "video" | "audio"): void {
    const chunks = stream === "video" ? this.videoChunks : this.audioChunks;
    if (chunks.length === 0) return;

    const pes = concatChunks(chunks);
    chunks.length = 0;

    // Minimum PES header is 9 bytes starting with 0x00 0x00 0x01
    if (pes.byteLength < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) {
      return;
    }

    const ptsDtsFlags = (pes[7] >>> 6) & 0x03;
    const headerDataLen = pes[8];
    const payloadStart = 9 + headerDataLen;
    if (payloadStart >= pes.byteLength) return;

    if (ptsDtsFlags < 2 || pes.byteLength < 14) {
      return;
    }

    const unwrapper = stream === "video" ? this.videoPtsUnwrapper : this.audioPtsUnwrapper;
    const pts90k = unwrapper.unwrap(parsePts90k(pes, 9));
    let dts90k = pts90k;
    if (ptsDtsFlags === 3 && pes.byteLength >= 19) {
      dts90k = parsePts90k(pes, 14);
      // Align dts wrap close to pts
      const diff = pts90k - dts90k;
      if (diff > PTS_WRAP_THRESHOLD) {
        dts90k += Math.round(diff / PTS_WRAP_MODULO) * PTS_WRAP_MODULO;
      }
    }

    const ptsMs = pts90k / 90;
    const dtsMs = dts90k / 90;
    const ptsUs = Math.round((pts90k * 1000) / 90);

    this.callbacks.onPes({
      stream,
      ptsMs,
      dtsMs,
      ptsUs,
      payload: pes.subarray(payloadStart),
    });
  }
}
