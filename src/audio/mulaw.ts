/**
 * ITU-T G.711 mu-law <-> 16-bit signed linear PCM audio conversion for Twilio Media Streams
 * and Deepgram Flux on Workers AI (Sections 2.5, 7 Step 6, 8.1).
 *
 * Twilio streams 8 kHz mu-law (1 byte/sample; 160 bytes = 20 ms frame).
 * Deepgram Flux accepts 16-bit signed little-endian linear PCM (`linear16`).
 * Table lookup keeps decode latency well under 1 ms per frame (Section 8.1).
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

/** Precomputed 256-entry G.711 mu-law -> signed 16-bit PCM lookup table. */
const MULAW_DECODE_TABLE = new Int16Array(256);

for (let i = 0; i < 256; i++) {
  const mu = ~i & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  MULAW_DECODE_TABLE[i] = sign !== 0 ? -sample : sample;
}

/**
 * Decodes 8 kHz mu-law bytes into signed 16-bit PCM samples.
 */
export function decodeMulawToPcm16(mulaw: Uint8Array): Int16Array {
  const out = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i++) {
    out[i] = MULAW_DECODE_TABLE[mulaw[i]!]!;
  }
  return out;
}

/**
 * Encodes a single signed 16-bit PCM sample to ITU-T G.711 mu-law byte.
 */
export function encodeSampleToMulaw(sample: number): number {
  let sign = 0;
  let mag = sample;
  if (mag < 0) {
    sign = 0x80;
    mag = -mag;
  }
  if (mag > MULAW_CLIP) {
    mag = MULAW_CLIP;
  }
  mag += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (mag & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find highest set bit
  }

  const mantissa = (mag >> (exponent + 3)) & 0x0f;
  const muByte = ~(sign | (exponent << 4) | mantissa) & 0xff;
  return muByte;
}

/**
 * Encodes signed 16-bit PCM samples into 8 kHz mu-law bytes.
 */
export function encodePcm16ToMulaw(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = encodeSampleToMulaw(pcm[i]!);
  }
  return out;
}

/**
 * Converts signed 16-bit PCM samples into little-endian bytes (`linear16`) for Flux.
 */
export function pcm16ToLittleEndianBytes(pcm: Int16Array): Uint8Array {
  const bytes = new Uint8Array(pcm.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(i * 2, pcm[i]!, true);
  }
  return bytes;
}

/**
 * Linear 2x upsampler from 8 kHz to 16 kHz PCM16 (Section 7 Step 6 / Risk K7).
 */
export function upsample8kTo16k(pcm8k: Int16Array): Int16Array {
  if (pcm8k.length === 0) {
    return new Int16Array(0);
  }
  const out = new Int16Array(pcm8k.length * 2);
  for (let i = 0; i < pcm8k.length; i++) {
    const curr = pcm8k[i]!;
    const next = i + 1 < pcm8k.length ? pcm8k[i + 1]! : curr;
    out[i * 2] = curr;
    out[i * 2 + 1] = Math.round((curr + next) / 2);
  }
  return out;
}

/**
 * Convenience pipeline: Twilio 8 kHz mu-law bytes -> Flux `linear16` bytes at 8 kHz or 16 kHz.
 */
export function mulawToFluxPcmBytes(mulaw: Uint8Array, targetRate: 8000 | 16000): Uint8Array {
  const pcm8k = decodeMulawToPcm16(mulaw);
  const pcm = targetRate === 16000 ? upsample8kTo16k(pcm8k) : pcm8k;
  return pcm16ToLittleEndianBytes(pcm);
}

const MULAW_SILENCE_BYTE = 0xff;

/**
 * Strips a RIFF/WAVE header if a TTS provider ever prefixes one before raw audio payload,
 * preventing click/pop artifacts when streaming raw 8 kHz mu-law to Twilio Media Streams.
 */
export function stripWavHeader(audio: Uint8Array): Uint8Array {
  if (
    audio.byteLength < 12 ||
    audio[0] !== 0x52 || // 'R'
    audio[1] !== 0x49 || // 'I'
    audio[2] !== 0x46 || // 'F'
    audio[3] !== 0x46 || // 'F'
    audio[8] !== 0x57 || // 'W'
    audio[9] !== 0x41 || // 'A'
    audio[10] !== 0x56 || // 'V'
    audio[11] !== 0x45 // 'E'
  ) {
    return audio;
  }

  // Walk RIFF chunks to locate the `data` chunk payload cleanly (handles 44-byte or extended WAV headers).
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  let offset = 12;
  while (offset + 8 <= audio.byteLength) {
    const isData =
      audio[offset] === 0x64 && // 'd'
      audio[offset + 1] === 0x61 && // 'a'
      audio[offset + 2] === 0x74 && // 't'
      audio[offset + 3] === 0x61; // 'a'
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (isData) {
      const dataEnd =
        chunkSize > 0 && dataStart + chunkSize <= audio.byteLength
          ? dataStart + chunkSize
          : audio.byteLength;
      return audio.subarray(dataStart, dataEnd);
    }
    const nextOffset = dataStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return audio.byteLength > 44 ? audio.subarray(44) : audio;
}

/**
 * Splits raw 8 kHz mu-law audio into fixed-size frames (default 160 bytes = 20 ms at 8 kHz).
 * When `padFinalFrame` is true, pads a partial final frame with mu-law silence (0xff)
 * so Twilio Media Streams always receives exact 20 ms frames without trailing clicks.
 */
export function chunkMulawFrames(
  mulaw: Uint8Array,
  frameSizeBytes = 160,
  padFinalFrame = false
): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < mulaw.length; offset += frameSizeBytes) {
    const slice = mulaw.subarray(offset, Math.min(offset + frameSizeBytes, mulaw.length));
    if (padFinalFrame && slice.length < frameSizeBytes) {
      const padded = new Uint8Array(frameSizeBytes);
      padded.fill(MULAW_SILENCE_BYTE);
      padded.set(slice, 0);
      frames.push(padded);
    } else {
      frames.push(slice);
    }
  }
  return frames;
}

/**
 * Runtime-portable Base64 decoder (works in both Cloudflare Workers and Node 22).
 */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Runtime-portable Base64 encoder (works in both Cloudflare Workers and Node 22).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Duration in seconds of raw 8 kHz mu-law audio bytes. */
export function mulawDurationSeconds(byteLength: number): number {
  return byteLength / 8000;
}
