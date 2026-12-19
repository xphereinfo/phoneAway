import type { WorkersAiRunner } from "./flux-stt.js";
import { AuraTtsAdapter } from "./aura-tts.js";
import { CartesiaHttpError, CartesiaTimeoutError, CartesiaTtsAdapter } from "./cartesia-tts.js";
import type { TtsAdapter, TtsResult, TtsSpeakOptions } from "./tts.js";
import { logStructured } from "../telemetry/metrics.js";
import {
  parseRuntimeConfig,
  WORKERS_AI_AURA2_MODEL,
  type Env,
} from "../types/env.js";

let missingKeyLogged = false;

function noteMissingCartesiaKey(): void {
  if (missingKeyLogged) return;
  missingKeyLogged = true;
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "tts.provider_downgrade",
      reason: "TTS_PROVIDER=cartesia but CARTESIA_API_KEY is missing; using workers-ai Aura-2",
    })
  );
}

export function isTtsFallbackEligible(err: unknown): boolean {
  if (err instanceof CartesiaTimeoutError) return true;
  if (err instanceof CartesiaHttpError) {
    return err.status === 401 || err.status === 402 || err.status === 429 || err.status >= 500;
  }
  if (err instanceof Error && err.name === "AbortError") return false;
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  const lower = message.toLowerCase();
  if (lower.includes("abort")) return false;
  return (
    lower.includes("timeout") ||
    lower.includes("network") ||
    lower.includes("fetch failed") ||
    lower.includes("econn") ||
    lower.includes("enotfound") ||
    lower.includes("socket")
  );
}

/**
 * Cartesia Sonic primary with a transparent Workers AI Aura-2 fallback.
 * Fallback runs only when Cartesia fails before any audio is emitted.
 */
export class FallbackTtsAdapter implements TtsAdapter {
  readonly name: string;

  constructor(
    private readonly primary: TtsAdapter,
    private readonly fallback: TtsAdapter,
    private readonly fallbackModel: string,
    private readonly fallbackVoice: string
  ) {
    this.name = "tts-fallback:cartesia";
  }

  async speak(text: string, options: TtsSpeakOptions): Promise<TtsResult> {
    const started = Date.now();
    let emitted = false;
    try {
      const result = await this.primary.speak(text, {
        ...options,
        onAudioChunk: options.onAudioChunk
          ? (chunk) => {
              if (chunk.byteLength > 0) emitted = true;
              options.onAudioChunk?.(chunk);
            }
          : undefined,
      });
      return { ...result, provider: "cartesia", fallbackUsed: false };
    } catch (err) {
      if (options.signal?.aborted || emitted || !isTtsFallbackEligible(err)) throw err;
      logStructured("warn", "tts.fallback", {
        restaurantId: "unscoped",
        provider: "cartesia",
        model: options.model,
        fallback_provider: "workers-ai",
        fallback_model: this.fallbackModel,
        fallback_voice: this.fallbackVoice,
        primary_ms: Date.now() - started,
        error_name: err instanceof Error ? err.name : "Error",
        error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      const result = await this.fallback.speak(text, {
        ...options,
        model: this.fallbackModel,
        voice: this.fallbackVoice,
      });
      return { ...result, provider: "workers-ai", fallbackUsed: true };
    }
  }
}

/**
 * Builds the TTS adapter for this Worker. Unset provider, `workers-ai`, or a
 * missing Cartesia key stays on Aura-2 so existing deployments are unaffected.
 */
export function createConfiguredTtsAdapter(env: Partial<Env>, ai: WorkersAiRunner): TtsAdapter {
  const config = parseRuntimeConfig(env);
  const aura = new AuraTtsAdapter(ai);
  const requested = (env.TTS_PROVIDER ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (config.ttsProvider !== "cartesia") {
    if (requested === "cartesia") {
      noteMissingCartesiaKey();
    }
    return aura;
  }

  const apiKey = env.CARTESIA_API_KEY?.trim();
  if (!apiKey) {
    noteMissingCartesiaKey();
    return aura;
  }

  return new FallbackTtsAdapter(
    new CartesiaTtsAdapter(apiKey),
    aura,
    WORKERS_AI_AURA2_MODEL,
    config.ttsFallbackVoice
  );
}

export { CARTESIA_DEFAULT_MODEL, CARTESIA_DEFAULT_VOICE } from "./cartesia-tts.js";
