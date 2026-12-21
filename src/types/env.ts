/**
 * Cloudflare Worker environment bindings and configuration for phoneAway.
 * Every provider/model is selected by configuration rather than hardcoded.
 */
export interface Env {
  // Durable Object namespace: one CallSession per inbound call
  CALL_SESSION: DurableObjectNamespace;

  // Workers AI binding (Flux STT, Aura-2 / Aura-1 TTS, benchmarked LLM)
  AI: Ai;

  // D1 relational store (Section 13)
  DB: D1Database;

  // KV store: active menu pointer and called-number-to-restaurant cache
  KV: KVNamespace;

  // R2 object store (optional until enabled on the Cloudflare account):
  // stereo call recordings & menu archival. When absent, audio recording stays off.
  R2?: R2Bucket;

  // Non-secret runtime configuration (wrangler.jsonc vars)
  ENVIRONMENT: string;
  CONFIG_VERSION: string;
  STT_MODEL: string;
  TTS_PROVIDER?: string;
  TTS_MODEL: string;
  TTS_VOICE: string;
  /** Aura-2 speaker used when Cartesia falls back to Workers AI. Defaults to `luna`. */
  TTS_FALLBACK_VOICE?: string;
  LLM_PROVIDER?: string;
  LLM_MODEL: string;
  LLM_FALLBACK_MODEL?: string;
  LLM_TIMEOUT_MS?: string;
  /** Timeout for the external primary provider before Workers AI answers the turn. */
  LLM_PRIMARY_TIMEOUT_MS?: string;
  /** OpenAI-compatible API root, for example https://api.groq.com/openai/v1 */
  LLM_BASE_URL?: string;
  /** Secret for OpenAI-compatible providers. Set with `wrangler secret put`, never as a var. */
  LLM_API_KEY?: string;
  /** Secret for Gemini. Set with `wrangler secret put`, never as a var. */
  GEMINI_API_KEY?: string;
  /** Secret for Cartesia Sonic TTS. Set with `wrangler secret put`, never as a var. */
  CARTESIA_API_KEY?: string;
  /** Optional Gemini 3 thinkingLevel override (`minimal` | `low` | `medium` | `high`). */
  GEMINI_THINKING_LEVEL?: string;
  DAILY_NEURON_BUDGET: string;
  STT_SAMPLE_RATE?: string;
  FLUX_EOT_THRESHOLD?: string;
  FLUX_EOT_TIMEOUT_MS?: string;
  FLUX_EAGER_EOT_THRESHOLD?: string;
  RETENTION_DAYS?: string;
  SILENCE_PROMPT_MS?: string;
  SILENCE_HANGUP_MS?: string;
  LOW_CONFIDENCE_THRESHOLD?: string;
  REQUIRE_CLOUDFLARE_ACCESS?: string;
  CF_ACCESS_ALLOWED_EMAIL_SUFFIX?: string;
  /** Cloudflare Access application Audience (AUD) tag. Required when Access is enabled. */
  CF_ACCESS_AUD?: string;
  /** Team domain host, e.g. `example.cloudflareaccess.com`. Used to build the JWKS URL. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Optional explicit JWKS URL override. Defaults to `https://<team>/cdn-cgi/access/certs`. */
  CF_ACCESS_CERTS_URL?: string;

  // Secrets set via `wrangler secret put` (never committed to repo)
  TWILIO_AUTH_TOKEN?: string;
  STREAM_TOKEN_SECRET?: string;
  CALLER_HASH_SALT?: string;
  ADMIN_TOKEN?: string;
}

export type LlmProviderId = "workers-ai" | "gemini" | "openai-compat";
export type TtsProviderId = "workers-ai" | "cartesia";

/** Workers AI Llama 3.3 70B. Used when no external provider is configured, and as the fallback. */
export const WORKERS_AI_DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/** Default Gemini model when `LLM_PROVIDER=gemini` and `LLM_MODEL` is not itself a Gemini model. */
export const GEMINI_DEFAULT_MODEL = "gemini-3.1-flash-lite";

/** Default chat model for an OpenAI-compatible endpoint when `LLM_MODEL` still names a Workers AI model. */
export const OPENAI_COMPAT_DEFAULT_MODEL = "llama-3.3-70b-versatile";

export const WORKERS_AI_AURA2_MODEL = "@cf/deepgram/aura-2-en";
export const WORKERS_AI_AURA2_VOICE = "helena";
export const WORKERS_AI_TTS_FALLBACK_VOICE = "luna";
export const CARTESIA_DEFAULT_MODEL = "sonic-3.6";
/** Katie, a commonly used English Cartesia voice. Override with `TTS_VOICE`. */
export const CARTESIA_DEFAULT_VOICE = "f786b574-daa5-4673-aa0c-cbe3e8534c02";

export interface RuntimeConfig {
  environment: string;
  configVersion: string;
  sttModel: string;
  ttsProvider: TtsProviderId;
  ttsModel: string;
  ttsVoice: string;
  ttsFallbackVoice: string;
  llmProvider: LlmProviderId;
  llmModel: string;
  llmFallbackModel?: string;
  llmTimeoutMs: number;
  llmPrimaryTimeoutMs: number;
  dailyNeuronBudget: number;
  sttSampleRate: 8000 | 16000;
  fluxEotThreshold: number;
  fluxEotTimeoutMs: number;
  fluxEagerEotThreshold?: number;
  retentionDays: number;
  silencePromptMs: number;
  silenceHangupMs: number;
  lowConfidenceThreshold: number;
  requireCloudflareAccess: boolean;
  cfAccessAllowedEmailSuffix?: string;
  cfAccessAud?: string;
  cfAccessCertsUrl?: string;
}

function positiveMs(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

function isGeminiModel(model: string | undefined): boolean {
  return !!model && model.startsWith("gemini-");
}

function isWorkersModel(model: string | undefined): boolean {
  return !!model && model.startsWith("@cf/");
}

function workersFallbackModel(env: Partial<Env>): string {
  if (isWorkersModel(env.LLM_FALLBACK_MODEL)) return env.LLM_FALLBACK_MODEL!;
  if (isWorkersModel(env.LLM_MODEL)) return env.LLM_MODEL!;
  return WORKERS_AI_DEFAULT_MODEL;
}

const CARTESIA_VOICE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCartesiaModel(model: string | undefined): boolean {
  return !!model && (model.startsWith("sonic-") || model === "sonic-latest");
}

function isWorkersTtsModel(model: string | undefined): boolean {
  return !!model && model.startsWith("@cf/");
}

function isCartesiaVoice(voice: string | undefined): boolean {
  return !!voice && CARTESIA_VOICE_UUID.test(voice.trim());
}

function requestedTtsProvider(raw: string | undefined): TtsProviderId | "invalid" {
  const value = (raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!value || value === "workers-ai" || value === "workersai" || value === "aura" || value === "aura-2") {
    return "workers-ai";
  }
  if (value === "cartesia" || value === "sonic") return "cartesia";
  return "invalid";
}

/**
 * Resolves the active TTS provider. An unset provider, an unknown provider, or a
 * missing Cartesia API key stays on Workers AI Aura-2 so existing deployments
 * keep working and live calls never drop.
 */
export function resolveTtsSelection(env: Partial<Env>): {
  provider: TtsProviderId;
  model: string;
  voice: string;
  fallbackVoice: string;
} {
  const requested = requestedTtsProvider(env.TTS_PROVIDER);
  const cartesiaReady = Boolean(env.CARTESIA_API_KEY?.trim());
  const fallbackVoice = env.TTS_FALLBACK_VOICE?.trim() || WORKERS_AI_TTS_FALLBACK_VOICE;

  if (requested === "cartesia" && cartesiaReady) {
    return {
      provider: "cartesia",
      model: isCartesiaModel(env.TTS_MODEL) ? env.TTS_MODEL! : CARTESIA_DEFAULT_MODEL,
      voice: isCartesiaVoice(env.TTS_VOICE) ? env.TTS_VOICE!.trim() : CARTESIA_DEFAULT_VOICE,
      fallbackVoice,
    };
  }

  return {
    provider: "workers-ai",
    model: isWorkersTtsModel(env.TTS_MODEL) ? env.TTS_MODEL! : WORKERS_AI_AURA2_MODEL,
    voice:
      env.TTS_VOICE && !isCartesiaVoice(env.TTS_VOICE) ? env.TTS_VOICE : WORKERS_AI_AURA2_VOICE,
    fallbackVoice,
  };
}

/** Isolate/KV cache identity so Aura-2 and Cartesia audio never collide. */
export function ttsCacheFingerprint(
  config: Pick<RuntimeConfig, "ttsProvider" | "ttsModel" | "ttsVoice">
): string {
  return `${config.ttsProvider}:${config.ttsModel}:${config.ttsVoice}`;
}

function requestedProvider(raw: string | undefined): LlmProviderId | "invalid" {
  const value = (raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!value || value === "workers-ai" || value === "workersai") return "workers-ai";
  if (value === "gemini") return "gemini";
  if (value === "openai-compat" || value === "openai" || value === "groq") return "openai-compat";
  return "invalid";
}

/**
 * Resolves the active provider. An unset provider, an unknown provider, or a
 * missing API key stays on Workers AI so the Worker still boots.
 */
export function resolveLlmSelection(env: Partial<Env>): {
  provider: LlmProviderId;
  model: string;
  fallbackModel?: string;
} {
  const configuredModel = env.LLM_MODEL ?? "benchmark-pending";
  const explicitFallback = env.LLM_FALLBACK_MODEL || undefined;
  const requested = requestedProvider(env.LLM_PROVIDER);
  const geminiReady = Boolean(env.GEMINI_API_KEY?.trim());
  const openAiReady = Boolean(env.LLM_API_KEY?.trim() && env.LLM_BASE_URL?.trim());

  if (requested === "gemini" && geminiReady) {
    return {
      provider: "gemini",
      model: isGeminiModel(env.LLM_MODEL) ? env.LLM_MODEL! : GEMINI_DEFAULT_MODEL,
      fallbackModel: workersFallbackModel(env),
    };
  }
  if (requested === "openai-compat" && openAiReady) {
    const model =
      env.LLM_MODEL && !isWorkersModel(env.LLM_MODEL) && env.LLM_MODEL !== "benchmark-pending" && !isGeminiModel(env.LLM_MODEL)
        ? env.LLM_MODEL
        : OPENAI_COMPAT_DEFAULT_MODEL;
    return {
      provider: "openai-compat",
      model,
      fallbackModel: workersFallbackModel(env),
    };
  }
  return {
    provider: "workers-ai",
    model: configuredModel,
    fallbackModel: explicitFallback,
  };
}

export function parseRuntimeConfig(env: Partial<Env>): RuntimeConfig {
  const sampleRateNum = Number(env.STT_SAMPLE_RATE ?? "8000");
  const sttSampleRate: 8000 | 16000 = sampleRateNum === 16000 ? 16000 : 8000;
  const llmTimeoutMs = positiveMs(env.LLM_TIMEOUT_MS, 4000);
  const llm = resolveLlmSelection(env);
  const tts = resolveTtsSelection(env);

  return {
    environment: env.ENVIRONMENT ?? "development",
    configVersion: env.CONFIG_VERSION ?? "v0.1-phase2",
    sttModel: env.STT_MODEL ?? "@cf/deepgram/flux",
    ttsProvider: tts.provider,
    ttsModel: tts.model,
    ttsVoice: tts.voice,
    ttsFallbackVoice: tts.fallbackVoice,
    llmProvider: llm.provider,
    llmModel: llm.model,
    llmFallbackModel: llm.fallbackModel,
    llmTimeoutMs,
    llmPrimaryTimeoutMs: positiveMs(env.LLM_PRIMARY_TIMEOUT_MS, 2500),
    dailyNeuronBudget: Math.max(0, Number(env.DAILY_NEURON_BUDGET ?? "8000") || 8000),
    sttSampleRate,
    fluxEotThreshold: Number(env.FLUX_EOT_THRESHOLD ?? "0.7") || 0.7,
    fluxEotTimeoutMs: Number(env.FLUX_EOT_TIMEOUT_MS ?? "5000") || 5000,
    fluxEagerEotThreshold: env.FLUX_EAGER_EOT_THRESHOLD
      ? Number(env.FLUX_EAGER_EOT_THRESHOLD)
      : undefined,
    retentionDays: Math.max(1, Number(env.RETENTION_DAYS ?? "30") || 30),
    silencePromptMs: Math.max(1000, Number(env.SILENCE_PROMPT_MS ?? "6000") || 6000),
    silenceHangupMs: Math.max(1000, Number(env.SILENCE_HANGUP_MS ?? "8000") || 8000),
    lowConfidenceThreshold: Number(env.LOW_CONFIDENCE_THRESHOLD ?? "0.45") || 0.45,
    requireCloudflareAccess: env.REQUIRE_CLOUDFLARE_ACCESS === "true",
    cfAccessAllowedEmailSuffix: env.CF_ACCESS_ALLOWED_EMAIL_SUFFIX || undefined,
    cfAccessAud: env.CF_ACCESS_AUD?.trim() || undefined,
    cfAccessCertsUrl:
      env.CF_ACCESS_CERTS_URL?.trim() ||
      (env.CF_ACCESS_TEAM_DOMAIN?.trim()
        ? `https://${env.CF_ACCESS_TEAM_DOMAIN.trim().replace(/^https?:\/\//, "")}/cdn-cgi/access/certs`
        : undefined),
  };
}
