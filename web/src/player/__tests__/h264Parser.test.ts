import { describe, expect, it } from "vitest";
import {
  buildAvccDescription,
  parseH264AccessUnit,
  parseSpsCodecString,
  splitAnnexBNalus,
} from "../h264Parser";

describe("h264Parser", () => {
  it("splits 3-byte and 4-byte Annex-B start codes cleanly", () => {
    const stream = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1f, // SPS (4-byte start code)
      0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80,       // PPS (3-byte start code)
      0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,       // IDR (4-byte start code)
    ]);

    const nalus = splitAnnexBNalus(stream);
    expect(nalus).toHaveLength(3);
    expect(Array.from(nalus[0])).toEqual([0x67, 0x64, 0x00, 0x1f]);
    expect(Array.from(nalus[1])).toEqual([0x68, 0xee, 0x3c, 0x80]);
    expect(Array.from(nalus[2])).toEqual([0x65, 0x88, 0x84]);
  });

  it("derives RFC 6381 codec string and ISO 14496-15 avcC record", () => {
    const sps = new Uint8Array([0x67, 0x64, 0x00, 0x20, 0xac]);
    const pps = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);

    expect(parseSpsCodecString(sps)).toBe("avc1.640020");

    const avcc = buildAvccDescription(sps, pps);
    expect(avcc[0]).toBe(1);    // version
    expect(avcc[1]).toBe(0x64); // High profile
    expect(avcc[2]).toBe(0x00); // compatibility
    expect(avcc[3]).toBe(0x20); // level 3.2
    expect(avcc[4]).toBe(0xff); // 4-byte length prefix
    expect(avcc[5]).toBe(0xe1); // 1 SPS
    expect((avcc[6] << 8) | avcc[7]).toBe(sps.length);
    expect(avcc[8 + sps.length]).toBe(1); // 1 PPS
    expect((avcc[9 + sps.length] << 8) | avcc[10 + sps.length]).toBe(pps.length);
  });

  it("strips AUD/SEI, extracts SPS/PPS, detects IDR, and writes 4-byte AVCC lengths", () => {
    const annexB = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x09, 0x10,             // AUD (skip)
      0x00, 0x00, 0x00, 0x01, 0x06, 0x05, 0xaa,       // SEI (skip)
      0x00, 0x00, 0x00, 0x01, 0x67, 0x4d, 0x40, 0x1f, // SPS
      0x00, 0x00, 0x01, 0x68, 0xee, 0x06,             // PPS
      0x00, 0x00, 0x00, 0x01, 0x65, 0x11, 0x22, 0x33, // IDR slice (4 bytes)
    ]);

    const au = parseH264AccessUnit(annexB);
    expect(au.isKey).toBe(true);
    expect(au.isDisposable).toBe(false);
    expect(au.sps).not.toBeNull();
    expect(au.pps).not.toBeNull();
    expect(Array.from(au.avccData!)).toEqual([0x00, 0x00, 0x00, 0x04, 0x65, 0x11, 0x22, 0x33]);
  });

  it("identifies non-reference (disposable) B-frames", () => {
    // nal_ref_idc = 0, nal_unit_type = 1 => header 0x01
    const annexB = new Uint8Array([0x00, 0x00, 0x01, 0x01, 0x9a, 0xbc]);
    const au = parseH264AccessUnit(annexB);
    expect(au.isKey).toBe(false);
    expect(au.isDisposable).toBe(true);
    expect(au.avccData?.byteLength).toBe(7);
  });
});
