import { stripWavHeader } from "../audio/mulaw.js";
import { prepareTextForTts } from "../menu/spoken-format.js";
import type { WorkersAiRunner } from "./flux-stt.js";
import type { TtsAdapter, TtsResult, TtsSpeakOptions } from "./tts.js";

async function toUint8Array(raw: unknown): Promise<Uint8Array> {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (raw instanceof Response) {
    return new Uint8Array(await raw.arrayBuffer());
  }
  if (raw && typeof (raw as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (raw as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  throw new Error("Unsupported TTS audio response type from Workers AI");
}

/**
 * Deepgram Aura-2 (and Aura-1) TTS adapter on Cloudflare Workers AI (Section 5.3, 6.1, PA-004).
 * Requests raw 8 kHz mu-law directly (`encoding: "mulaw"`, `container: "none"`), formats text
 * for natural Aura-2 prosody, and strips any unexpected RIFF/WAV header before streaming to Twilio.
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
      throw new DOMException("TTS synthesis aborted due to barge-in", "AbortError");
    }

    const rawBytes = await toUint8Array(raw);
    const audio = options.format === "mulaw" ? stripWavHeader(rawBytes) : rawBytes;
    const firstAudioMs = Math.max(0, Date.now() - startedAt);

    return {
      audio,
      characters: cleanText.length,
      firstAudioMs,
      model: options.model,
      voice: options.voice,
    };
  }
}
