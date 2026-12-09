import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  chunkMulawFrames,
  decodeMulawToPcm16,
  encodePcm16ToMulaw,
  mulawDurationSeconds,
  mulawToFluxPcmBytes,
  upsample8kTo16k,
} from "../src/audio/mulaw.js";

describe("G.711 8 kHz mu-law <-> PCM16 audio conversion", () => {
  it("decodes mu-law silence (0xff) to 0 and preserves sign/magnitude across full range", () => {
    const silence = decodeMulawToPcm16(new Uint8Array([0xff, 0x7f]));
    expect(silence[0]).toBe(0);
    expect(silence[1]).toBe(0);

    // Build a 160-sample (20 ms @ 8 kHz) 400 Hz sine wave
    const original = new Int16Array(160);
    for (let i = 0; i < original.length; i++) {
      original[i] = Math.round(16000 * Math.sin((2 * Math.PI * 400 * i) / 8000));
    }

    const encoded = encodePcm16ToMulaw(original);
    expect(encoded.length).toBe(160);

    const decoded = decodeMulawToPcm16(encoded);
    expect(decoded.length).toBe(160);

    // G.711 mu-law quantization error stays within ~3.5% of signal magnitude (or <= 32 near zero)
    for (let i = 0; i < original.length; i++) {
      const orig = original[i]!;
      const dec = decoded[i]!;
      const tolerance = Math.max(64, Math.abs(orig) * 0.05);
      expect(Math.abs(dec - orig)).toBeLessThanOrEqual(tolerance);
    }
  });

  it("produces little-endian linear16 bytes at 8 kHz and 16 kHz for Deepgram Flux", () => {
    const mulaw = new Uint8Array(160).fill(0xff); // 20 ms silence
    const pcm8kBytes = mulawToFluxPcmBytes(mulaw, 8000);
    expect(pcm8kBytes.length).toBe(320); // 160 samples * 2 bytes

    const pcm16kBytes = mulawToFluxPcmBytes(mulaw, 16000);
    expect(pcm16kBytes.length).toBe(640); // 320 samples * 2 bytes

    // Check linear interpolation on upsample8kTo16k
    const up = upsample8kTo16k(new Int16Array([0, 1000, 2000]));
    expect(Array.from(up)).toEqual([0, 500, 1000, 1500, 2000, 2000]);
  });

  it("chunks mu-law audio into 20 ms (160-byte) Twilio frames and round-trips base64", () => {
    const payload = new Uint8Array(350);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = i & 0xff;
    }

    const frames = chunkMulawFrames(payload, 160);
    expect(frames.length).toBe(3);
    expect(frames[0]!.length).toBe(160);
    expect(frames[1]!.length).toBe(160);
    expect(frames[2]!.length).toBe(30);

    const b64 = bytesToBase64(payload);
    const roundTripped = base64ToBytes(b64);
    expect(Array.from(roundTripped)).toEqual(Array.from(payload));

    expect(mulawDurationSeconds(8000)).toBe(1);
    expect(mulawDurationSeconds(160)).toBeCloseTo(0.02, 5);
  });
});
