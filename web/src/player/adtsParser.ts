export const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

export interface AdtsFrame {
  rawFrame: Uint8Array;
  adtsFrame: Uint8Array;
  audioObjectType: number;
  samplingFreqIndex: number;
  sampleRate: number;
  channelConfig: number;
  channels: number;
  durationMs: number;
}

/**
 * Builds the 2-byte ISO 14496-3 AudioSpecificConfig required by WebCodecs AudioDecoder
 * when feeding raw AAC payloads (ADTS header stripped).
 */
export function buildAudioSpecificConfig(
  audioObjectType: number,
  samplingFreqIndex: number,
  channelConfig: number,
): Uint8Array {
  const b0 = ((audioObjectType & 0x1f) << 3) | ((samplingFreqIndex & 0x0e) >>> 1);
  const b1 = ((samplingFreqIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
  return new Uint8Array([b0, b1]);
}

/**
 * Splits a PES audio payload containing one or more concatenated ADTS AAC frames.
 */
export function parseAdtsFrames(data: Uint8Array): AdtsFrame[] {
  const frames: AdtsFrame[] = [];
  const len = data.byteLength;
  let i = 0;

  while (i + 7 <= len) {
    // ADTS 12-bit syncword 0xFFF
    if (data[i] !== 0xff || (data[i + 1] & 0xf0) !== 0xf0) {
      i++;
      continue;
    }

    const protectionAbsent = data[i + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    if (i + headerLen > len) break;

    const profile = (data[i + 2] >>> 6) & 0x03;
    const samplingFreqIndex = (data[i + 2] >>> 2) & 0x0f;
    const channelConfig = ((data[i + 2] & 0x01) << 2) | ((data[i + 3] >>> 6) & 0x03);
    const frameLength =
      ((data[i + 3] & 0x03) << 11) | (data[i + 4] << 3) | ((data[i + 5] >>> 5) & 0x07);

    const sampleRate = ADTS_SAMPLE_RATES[samplingFreqIndex];
    if (!sampleRate || frameLength < headerLen || i + frameLength > len) {
      i++;
      continue;
    }

    const channels = channelConfig === 7 ? 8 : Math.max(1, channelConfig);
    const audioObjectType = profile + 1;

    frames.push({
      rawFrame: data.subarray(i + headerLen, i + frameLength),
      adtsFrame: data.subarray(i, i + frameLength),
      audioObjectType,
      samplingFreqIndex,
      sampleRate,
      channelConfig,
      channels,
      durationMs: (1024 * 1000) / sampleRate,
    });

    i += frameLength;
  }

  return frames;
}
