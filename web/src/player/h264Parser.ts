export interface ParsedH264AccessUnit {
  sps: Uint8Array | null;
  pps: Uint8Array | null;
  avccData: Uint8Array | null;
  isKey: boolean;
  isDisposable: boolean;
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

/**
 * Splits an H.264 Annex-B byte stream (0x000001 / 0x00000001 start codes)
 * into raw NALU slices (without start codes).
 */
export function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  const len = data.byteLength;
  let i = 0;
  let naluStart = -1;

  while (i + 2 < len) {
    let scLen = 0;
    if (data[i] === 0x00 && data[i + 1] === 0x00) {
      if (data[i + 2] === 0x01) {
        scLen = 3;
      } else if (i + 3 < len && data[i + 2] === 0x00 && data[i + 3] === 0x01) {
        scLen = 4;
      }
    }

    if (scLen > 0) {
      if (naluStart >= 0 && i > naluStart) {
        nalus.push(data.subarray(naluStart, i));
      }
      i += scLen;
      naluStart = i;
    } else {
      i++;
    }
  }

  if (naluStart >= 0 && naluStart < len) {
    nalus.push(data.subarray(naluStart, len));
  }

  return nalus;
}

/**
 * Derives the RFC 6381 WebCodecs codec string (e.g. "avc1.64001f") from an SPS NALU.
 */
export function parseSpsCodecString(sps: Uint8Array): string {
  if (sps.byteLength < 4) {
    return "avc1.42e01e";
  }
  return `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`;
}

/**
 * Builds an ISO/IEC 14496-15 AVCDecoderConfigurationRecord (`avcC`) from SPS and PPS NALUs
 * with 4-byte NALU length prefixes.
 */
export function buildAvccDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const spsLen = sps.byteLength;
  const ppsLen = pps.byteLength;
  const out = new Uint8Array(11 + spsLen + ppsLen);

  out[0] = 1; // configurationVersion
  out[1] = sps[1] ?? 0x42; // AVCProfileIndication
  out[2] = sps[2] ?? 0xe0; // profile_compatibility
  out[3] = sps[3] ?? 0x1e; // AVCLevelIndication
  out[4] = 0xff; // 6 reserved '1' bits + lengthSizeMinusOne (3 => 4-byte lengths)
  out[5] = 0xe1; // 3 reserved '1' bits + numOfSequenceParameterSets (1)
  out[6] = (spsLen >>> 8) & 0xff;
  out[7] = spsLen & 0xff;
  out.set(sps, 8);

  const ppsOffset = 8 + spsLen;
  out[ppsOffset] = 1; // numOfPictureParameterSets
  out[ppsOffset + 1] = (ppsLen >>> 8) & 0xff;
  out[ppsOffset + 2] = ppsLen & 0xff;
  out.set(pps, ppsOffset + 3);

  return out;
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Converts a single Annex-B video PES payload into an AVCC length-prefixed
 * sample suitable for WebCodecs EncodedVideoChunk, extracting any inline SPS/PPS.
 */
export function parseH264AccessUnit(annexB: Uint8Array): ParsedH264AccessUnit {
  const nalus = splitAnnexBNalus(annexB);
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let isKey = false;
  let isDisposable = true;
  const vclNalus: Uint8Array[] = [];
  let totalBytes = 0;

  for (const nalu of nalus) {
    if (nalu.byteLength === 0) continue;
    const nalType = nalu[0] & 0x1f;
    const nalRefIdc = (nalu[0] >>> 5) & 0x03;

    if (nalType === 7) {
      sps = nalu.slice();
    } else if (nalType === 8) {
      pps = nalu.slice();
    } else if (nalType === 9 || nalType === 6 || nalType === 12) {
      // Skip AUD, SEI, filler data
      continue;
    } else if (nalType >= 1 && nalType <= 5) {
      if (nalType === 5) {
        isKey = true;
      }
      if (nalRefIdc !== 0 || nalType === 5) {
        isDisposable = false;
      }
      vclNalus.push(nalu);
      totalBytes += 4 + nalu.byteLength;
    }
  }

  if (vclNalus.length === 0) {
    return { sps, pps, avccData: null, isKey: false, isDisposable: false };
  }

  const avccData = new Uint8Array(totalBytes);
  let pos = 0;
  for (const nalu of vclNalus) {
    const n = nalu.byteLength;
    avccData[pos] = (n >>> 24) & 0xff;
    avccData[pos + 1] = (n >>> 16) & 0xff;
    avccData[pos + 2] = (n >>> 8) & 0xff;
    avccData[pos + 3] = n & 0xff;
    avccData.set(nalu, pos + 4);
    pos += 4 + n;
  }

  return { sps, pps, avccData, isKey, isDisposable };
}
