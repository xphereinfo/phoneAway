import { stripWavHeader } from "../audio/mulaw.js";
import { prepareTextForTts } from "../menu/spoken-format.js";
import type { WorkersAiRunner } from "./flux-stt.js";
import type { TtsAdapter, TtsResult, TtsSpeakOptions } from "./tts.js";

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function extractReadableStream(raw: unknown): ReadableStream<Uint8Array> | null {
  if (raw instanceof Response) {
    return raw.body;
  }
  if (raw && typeof (raw as ReadableStream<Uint8Array>).getReader === "function") {
    return raw as ReadableStream<Uint8Array>;
  }
  return null;
}

function toBufferedBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

/**
 * Deepgram Aura-2 (and Aura-1) TTS adapter on Cloudflare Workers AI (Section 5.3, 6.1, PA-004).
 * Requests raw 8 kHz mu-law directly (`encoding: "mulaw"`, `container: "none"`), streams
 * audio chunks via `options.onAudioChunk` as soon as the first bytes arrive (avoiding full-buffer
 * waits), strips any unexpected RIFF/WAVE header on the fly, and supports immediate barge-in abort.
 */
export class AuraTtsAdapter implements TtsAdapter {
  readonly name = "workers-ai-aura";

  constructor(private readonly ai: WorkersAiRunner) {}

  async speak(text: string, options: TtsSpeakOptions): Promise<TtsResult> {
    const cleanText = prepareTextForTts(text);
    if (!cleanText) {
      return {
        audio: new Uint8Array(0),
        characters: 0,
        firstAudioMs: 0,
        model: options.model,
        voice: options.voice,
        streamed: false,
        provider: "workers-ai",
        fallbackUsed: false,
      };
    }

    const startedAt = Date.now();
    const raw = await this.ai.run(options.model, {
      text: cleanText,
      speaker: options.voice,
      encoding: options.format,
      sample_rate: options.rate,
      container: "none",
    });

    if (options.signal?.aborted) {
      const streamToCancel = extractReadableStream(raw);
      await streamToCancel?.cancel().catch(() => {});
      throw new DOMException("TTS synthesis aborted due to barge-in", "AbortError");
    }

    const stream = extractReadableStream(raw);
    if (stream) {
      return this.consumeAudioStream(stream, cleanText.length, startedAt, options);
    }

    let rawBytes = toBufferedBytes(raw);
    if (!rawBytes && raw instanceof Response) {
      rawBytes = new Uint8Array(await raw.arrayBuffer());
    }
    if (!rawBytes) {
      throw new Error("Unsupported TTS audio response type from Workers AI");
    }

    const audio = options.format === "mulaw" ? stripWavHeader(rawBytes) : rawBytes;
    const firstAudioMs = Math.max(0, Date.now() - startedAt);
    if (audio.byteLength > 0 && !options.signal?.aborted) {
      options.onAudioChunk?.(audio);
    }

    return {
      audio,
      characters: cleanText.length,
      firstAudioMs,
      model: options.model,
      voice: options.voice,
      streamed: false,
      provider: "workers-ai",
      fallbackUsed: false,
    };
  }

  private async consumeAudioStream(
    stream: ReadableStream<Uint8Array>,
    characters: number,
    startedAt: number,
    options: TtsSpeakOptions
  ): Promise<TtsResult> {
    const reader = stream.getReader();
    const emittedChunks: Uint8Array[] = [];
    let totalEmitted = 0;
    let firstAudioMs: number | null = null;
    let headerResolved = options.format !== "mulaw";
    let headerProbeChunks: Uint8Array[] = [];
    let headerProbeBytes = 0;

    const emitCleanChunk = (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      if (firstAudioMs === null) {
        firstAudioMs = Math.max(0, Date.now() - startedAt);
      }
      emittedChunks.push(chunk);
      totalEmitted += chunk.byteLength;
      options.onAudioChunk?.(chunk);
    };

    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      while (true) {
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new DOMException("TTS synthesis aborted due to barge-in", "AbortError");
        }

        const { done, value } = await reader.read();
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new DOMException("TTS synthesis aborted due to barge-in", "AbortError");
        }
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        if (headerResolved) {
          emitCleanChunk(value);
          continue;
        }

        // Fast path: raw container="none" mu-law does not start with 'R' (0x52) of "RIFF",
        // so forward the very first chunk immediately with zero buffering delay.
        if (headerProbeBytes === 0 && value[0] !== 0x52) {
          headerResolved = true;
          emitCleanChunk(value);
          continue;
        }

        headerProbeChunks.push(value);
        headerProbeBytes += value.byteLength;

        if (headerProbeBytes >= 4) {
          const probe = concatChunks(headerProbeChunks, headerProbeBytes);
          const isRiff =
            probe[0] === 0x52 && probe[1] === 0x49 && probe[2] === 0x46 && probe[3] === 0x46;
          if (!isRiff) {
            headerResolved = true;
            headerProbeChunks = [];
            headerProbeBytes = 0;
            emitCleanChunk(probe);
          } else if (probe.byteLength >= 44) {
            headerResolved = true;
            headerProbeChunks = [];
            headerProbeBytes = 0;
            emitCleanChunk(stripWavHeader(probe));
          }
        }
      }

      // Flush any tiny <44 byte probe buffer if stream ended early
      if (!headerResolved && headerProbeBytes > 0) {
        const probe = concatChunks(headerProbeChunks, headerProbeBytes);
        emitCleanChunk(stripWavHeader(probe));
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }

    return {
      audio: concatChunks(emittedChunks, totalEmitted),
      characters,
      firstAudioMs: firstAudioMs ?? Math.max(0, Date.now() - startedAt),
      model: options.model,
      voice: options.voice,
      streamed: true,
      provider: "workers-ai",
      fallbackUsed: false,
    };
  }
}
