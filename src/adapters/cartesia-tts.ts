import { stripWavHeader } from "../audio/mulaw.js";
import { prepareTextForTts } from "../menu/spoken-format.js";
import type { TtsAdapter, TtsResult, TtsSpeakOptions } from "./tts.js";

export const CARTESIA_TTS_BYTES_URL = "https://api.cartesia.ai/tts/bytes";
export const CARTESIA_VERSION = "2026-08-14";
export const CARTESIA_DEFAULT_MODEL = "sonic-3.6";
/** Katie, a commonly used English Cartesia voice. Override with `TTS_VOICE`. */
export const CARTESIA_DEFAULT_VOICE = "f786b574-daa5-4673-aa0c-cbe3e8534c02";
export const CARTESIA_FIRST_AUDIO_TIMEOUT_MS = 4000;

export class CartesiaHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "CartesiaHttpError";
    this.status = status;
  }
}

export class CartesiaTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Cartesia TTS timed out after ${timeoutMs} ms before audio started`);
    this.name = "CartesiaTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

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

async function readErrorSnippet(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.replace(/\s+/g, " ").slice(0, 240);
  } catch {
    return "";
  }
}

function abortError(message: string): DOMException {
  return new DOMException(message, "AbortError");
}

/**
 * Cartesia Sonic TTS adapter. Requests Twilio's native 8 kHz mu-law (`pcm_mulaw` / `raw`)
 * from `POST /tts/bytes`, streams chunks through `onAudioChunk`, and cancels immediately
 * on barge-in via `AbortSignal`.
 */
export class CartesiaTtsAdapter implements TtsAdapter {
  readonly name = "cartesia-sonic";

  constructor(
    private readonly apiKey: string,
    private readonly timeoutMs: number = CARTESIA_FIRST_AUDIO_TIMEOUT_MS
  ) {}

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
        provider: "cartesia",
        fallbackUsed: false,
      };
    }

    if (!this.apiKey.trim()) {
      throw new CartesiaHttpError(401, "CARTESIA_API_KEY is missing");
    }
    if (options.signal?.aborted) {
      throw abortError("TTS synthesis aborted due to barge-in");
    }

    const startedAt = Date.now();
    const timeoutController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(
      () => timeoutController.abort(),
      this.timeoutMs
    );
    const clearFirstAudioTimeout = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const onCallerAbort = () => timeoutController.abort();
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await fetch(CARTESIA_TTS_BYTES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cartesia-Version": CARTESIA_VERSION,
          "X-API-Key": this.apiKey,
        },
        body: JSON.stringify({
          model_id: options.model || CARTESIA_DEFAULT_MODEL,
          transcript: cleanText,
          voice: options.voice || CARTESIA_DEFAULT_VOICE,
          language: "en",
          output_format: {
            container: "raw",
            encoding: "pcm_mulaw",
            sample_rate: 8000,
          },
        }),
        signal: timeoutController.signal,
      });
    } catch (err) {
      clearFirstAudioTimeout();
      options.signal?.removeEventListener("abort", onCallerAbort);
      if (options.signal?.aborted) {
        throw abortError("TTS synthesis aborted due to barge-in");
      }
      if (timeoutController.signal.aborted) {
        throw new CartesiaTimeoutError(this.timeoutMs);
      }
      throw err;
    }

    if (!response.ok) {
      clearFirstAudioTimeout();
      options.signal?.removeEventListener("abort", onCallerAbort);
      const snippet = await readErrorSnippet(response);
      throw new CartesiaHttpError(
        response.status,
        `Cartesia TTS failed (${response.status})${snippet ? `: ${snippet}` : ""}`
      );
    }

    if (options.signal?.aborted) {
      clearFirstAudioTimeout();
      options.signal?.removeEventListener("abort", onCallerAbort);
      await response.body?.cancel().catch(() => {});
      throw abortError("TTS synthesis aborted due to barge-in");
    }

    try {
      if (response.body) {
        return await this.consumeAudioStream(
          response.body,
          cleanText.length,
          startedAt,
          options,
          timeoutController,
          clearFirstAudioTimeout
        );
      }

      const rawBytes = new Uint8Array(await response.arrayBuffer());
      const audio = stripWavHeader(rawBytes);
      const firstAudioMs = Math.max(0, Date.now() - startedAt);
      if (audio.byteLength > 0) clearFirstAudioTimeout();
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
        provider: "cartesia",
        fallbackUsed: false,
      };
    } catch (err) {
      if (options.signal?.aborted) {
        throw abortError("TTS synthesis aborted due to barge-in");
      }
      if (timeoutController.signal.aborted) {
        throw new CartesiaTimeoutError(this.timeoutMs);
      }
      throw err;
    } finally {
      clearFirstAudioTimeout();
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private async consumeAudioStream(
    stream: ReadableStream<Uint8Array>,
    characters: number,
    startedAt: number,
    options: TtsSpeakOptions,
    timeoutController: AbortController,
    clearFirstAudioTimeout: () => void
  ): Promise<TtsResult> {
    const reader = stream.getReader();
    const emittedChunks: Uint8Array[] = [];
    let totalEmitted = 0;
    let firstAudioMs: number | null = null;
    let headerResolved = false;
    let headerProbeChunks: Uint8Array[] = [];
    let headerProbeBytes = 0;

    const emitCleanChunk = (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      if (firstAudioMs === null) {
        firstAudioMs = Math.max(0, Date.now() - startedAt);
        clearFirstAudioTimeout();
      }
      emittedChunks.push(chunk);
      totalEmitted += chunk.byteLength;
      options.onAudioChunk?.(chunk);
    };

    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timeoutController.signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (true) {
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw abortError("TTS synthesis aborted due to barge-in");
        }
        if (timeoutController.signal.aborted && firstAudioMs === null) {
          await reader.cancel().catch(() => {});
          throw new CartesiaTimeoutError(this.timeoutMs);
        }

        const { done, value } = await reader.read();
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw abortError("TTS synthesis aborted due to barge-in");
        }
        if (timeoutController.signal.aborted && firstAudioMs === null) {
          throw new CartesiaTimeoutError(this.timeoutMs);
        }
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        if (headerResolved) {
          emitCleanChunk(value);
          continue;
        }

        // Raw pcm_mulaw does not start with 'R' (0x52) of "RIFF".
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

      if (!headerResolved && headerProbeBytes > 0) {
        const probe = concatChunks(headerProbeChunks, headerProbeBytes);
        emitCleanChunk(stripWavHeader(probe));
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      timeoutController.signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }

    return {
      audio: concatChunks(emittedChunks, totalEmitted),
      characters,
      firstAudioMs: firstAudioMs ?? Math.max(0, Date.now() - startedAt),
      model: options.model,
      voice: options.voice,
      streamed: true,
      provider: "cartesia",
      fallbackUsed: false,
    };
  }
}
