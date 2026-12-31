import { describe, expect, it } from "vitest";
import { buildAudioSpecificConfig, parseAdtsFrames } from "../adtsParser";

function makeAdtsFrame(payloadLen: number, srIdx = 4, channels = 2): Uint8Array {
  const frameLen = 7 + payloadLen;
  const buf = new Uint8Array(frameLen);
  buf[0] = 0xff;
  buf[1] = 0xf1; // MPEG-4, layer 0, protection_absent=1 (7-byte header)
  buf[2] = (1 << 6) | (srIdx << 2) | ((channels >> 2) & 0x01); // profile=1 (AAC-LC)
  buf[3] = ((channels & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  buf[4] = (frameLen >> 3) & 0xff;
  buf[5] = ((frameLen & 0x07) << 5) | 0x1f;
  buf[6] = 0xfc;
  for (let i = 0; i < payloadLen; i++) {
    buf[7 + i] = (i + 1) & 0xff;
  }
  return buf;
}

describe("adtsParser", () => {
  it("builds standard ISO 14496-3 AudioSpecificConfig bytes", () => {
    // AAC-LC (2), 44100 Hz (srIdx=4), stereo (2) => 0x12 0x10
    const asc44 = buildAudioSpecificConfig(2, 4, 2);
    expect(Array.from(asc44)).toEqual([0x12, 0x10]);

    // AAC-LC (2), 48000 Hz (srIdx=3), stereo (2) => 0x11 0x90
    const asc48 = buildAudioSpecificConfig(2, 3, 2);
    expect(Array.from(asc48)).toEqual([0x11, 0x90]);
  });

  it("splits concatenated ADTS frames and strips 7-byte headers", () => {
    const f1 = makeAdtsFrame(10, 4, 2);
    const f2 = makeAdtsFrame(16, 4, 2);
    const merged = new Uint8Array(f1.length + f2.length);
    merged.set(f1, 0);
    merged.set(f2, f1.length);

    const parsed = parseAdtsFrames(merged);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].sampleRate).toBe(44100);
    expect(parsed[0].channels).toBe(2);
    expect(parsed[0].audioObjectType).toBe(2);
    expect(parsed[0].rawFrame.byteLength).toBe(10);
    expect(parsed[1].rawFrame.byteLength).toBe(16);
  });
});
