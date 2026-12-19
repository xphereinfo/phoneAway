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
  TTS_MODEL: string;
  TTS_VOICE: string;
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

  // Secrets set via `wrangler secret put` (never committed to repo)
  TWILIO_AUTH_TOKEN?: string;
  STREAM_TOKEN_SECRET?: string;
  CALLER_HASH_SALT?: string;
  ADMIN_TOKEN?: string;
}

export type LlmProviderId = "workers-ai" | "gemini" | "openai-compat";

/** Workers AI Llama 3.3 70B. Used when no external provider is configured, and as the fallback. */
export const WORKERS_AI_DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/** Default Gemini model when `LLM_PROVIDER=gemini` and `LLM_MODEL` is not itself a Gemini model. */
export const GEMINI_DEFAULT_MODEL = "gemini-3.1-flash-lite";

/** Default chat model for an OpenAI-compatible endpoint when `LLM_MODEL` still names a Workers AI model. */
export const OPENAI_COMPAT_DEFAULT_MODEL = "llama-3.3-70b-versatile";

export interface RuntimeConfig {
  environment: string;
  configVersion: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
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

  return {
    environment: env.ENVIRONMENT ?? "development",
    configVersion: env.CONFIG_VERSION ?? "v0.1-phase2",
    sttModel: env.STT_MODEL ?? "@cf/deepgram/flux",
    ttsModel: env.TTS_MODEL ?? "@cf/deepgram/aura-2-en",
    ttsVoice: env.TTS_VOICE ?? "helena",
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
  };
}
