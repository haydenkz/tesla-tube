import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { MpegTsDemuxer, type PesPacket } from "../mpegtsDemuxer";
import { buildAvccDescription, parseH264AccessUnit, parseSpsCodecString } from "../h264Parser";
import { buildAudioSpecificConfig, parseAdtsFrames } from "../adtsParser";

describe("MpegTsDemuxer with real ffmpeg H.264 + AAC MPEG-TS", () => {
  it("demuxes chunked MPEG-TS with sync recovery into valid AVCC video and ADTS audio", () => {
    // Generate a real 1.2s H.264 + AAC MPEG-TS stream in memory
    const tsBuf = execFileSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=25:duration=1.2",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100:duration=1.2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "25",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-ac",
        "2",
        "-mpegts_flags",
        "+resend_headers",
        "-muxdelay",
        "0",
        "-muxpreload",
        "0",
        "-f",
        "mpegts",
        "pipe:1",
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );

    const packets: PesPacket[] = [];
    const demuxer = new MpegTsDemuxer({
      onPes: (pkt) => packets.push(pkt),
    });

    // Prepend garbage bytes to verify sync recovery, then feed irregular 37-byte chunks
    const garbage = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x44]);
    demuxer.push(garbage);

    const raw = new Uint8Array(tsBuf);
    for (let i = 0; i < raw.byteLength; i += 37) {
      demuxer.push(raw.subarray(i, Math.min(raw.byteLength, i + 37)));
    }
    demuxer.flush();

    const videoPes = packets.filter((p) => p.stream === "video");
    const audioPes = packets.filter((p) => p.stream === "audio");

    expect(videoPes.length).toBeGreaterThanOrEqual(25);
    expect(audioPes.length).toBeGreaterThanOrEqual(10);

    // Validate H.264 SPS/PPS/IDR extraction
    let foundSps: Uint8Array | null = null;
    let foundPps: Uint8Array | null = null;
    let keyframeCount = 0;
    for (const vp of videoPes) {
      const au = parseH264AccessUnit(vp.payload);
      if (au.sps) foundSps = au.sps;
      if (au.pps) foundPps = au.pps;
      if (au.isKey) keyframeCount++;
      expect(au.avccData).not.toBeNull();
    }
    expect(foundSps).not.toBeNull();
    expect(foundPps).not.toBeNull();
    expect(keyframeCount).toBeGreaterThanOrEqual(1);
    expect(parseSpsCodecString(foundSps!)).toMatch(/^avc1\.[0-9a-f]{6}$/);
    expect(buildAvccDescription(foundSps!, foundPps!).byteLength).toBeGreaterThan(15);

    // Validate AAC ADTS parsing and monotonic audio PTS
    let totalAdtsFrames = 0;
    let prevAudioPts = -1;
    for (const ap of audioPes) {
      expect(ap.ptsMs).toBeGreaterThan(prevAudioPts);
      prevAudioPts = ap.ptsMs;
      const frames = parseAdtsFrames(ap.payload);
      expect(frames.length).toBeGreaterThan(0);
      for (const f of frames) {
        expect(f.sampleRate).toBe(44100);
        expect(f.channels).toBe(2);
        const asc = buildAudioSpecificConfig(
          f.audioObjectType,
          f.samplingFreqIndex,
          f.channelConfig,
        );
        expect(Array.from(asc)).toEqual([0x12, 0x10]);
        totalAdtsFrames++;
      }
    }
    expect(totalAdtsFrames).toBeGreaterThanOrEqual(45);
  });
});
