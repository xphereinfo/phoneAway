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
  LLM_MODEL: string;
  LLM_FALLBACK_MODEL?: string;
  LLM_TIMEOUT_MS?: string;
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

export interface RuntimeConfig {
  environment: string;
  configVersion: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  llmModel: string;
  llmFallbackModel?: string;
  llmTimeoutMs: number;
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

export function parseRuntimeConfig(env: Partial<Env>): RuntimeConfig {
  const sampleRateNum = Number(env.STT_SAMPLE_RATE ?? "8000");
  const sttSampleRate: 8000 | 16000 = sampleRateNum === 16000 ? 16000 : 8000;
  const parsedLlmTimeout = Number(env.LLM_TIMEOUT_MS ?? "4000");
  const llmTimeoutMs =
    Number.isFinite(parsedLlmTimeout) && parsedLlmTimeout > 0
      ? Math.round(parsedLlmTimeout)
      : 4000;

  return {
    environment: env.ENVIRONMENT ?? "development",
    configVersion: env.CONFIG_VERSION ?? "v0.1-phase2",
    sttModel: env.STT_MODEL ?? "@cf/deepgram/flux",
    ttsModel: env.TTS_MODEL ?? "@cf/deepgram/aura-2-en",
    ttsVoice: env.TTS_VOICE ?? "asteria",
    llmModel: env.LLM_MODEL ?? "benchmark-pending",
    llmFallbackModel: env.LLM_FALLBACK_MODEL || undefined,
    llmTimeoutMs,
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
