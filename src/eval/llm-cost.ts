import {
  DEFAULT_LLM_NEURONS_PER_1K_IN,
  DEFAULT_LLM_NEURONS_PER_1K_OUT,
  MICROUSD_PER_NEURON,
} from "../telemetry/metrics.js";

/**
 * Published list prices used only for the live comparison table, USD per 1M tokens.
 * Estimates use the uncached input price. Cached input is recorded for reference.
 *
 * Gemini Flash-Lite (Google list prices):
 * - gemini-3.1-flash-lite: $0.25 input / $1.50 output (cached input $0.025)
 * - gemini-3.5-flash-lite: $0.30 input / $2.50 output (cached input $0.03)
 * - gemini-2.5-flash-lite: legacy keys only; Google returns 404 for new users
 *
 * Gemini Flash (Google list prices):
 * - gemini-3-flash-preview / gemini-3.5-flash: $0.50 input / $3.00 output (cached input $0.05)
 * - gemini-3.6-flash / gemini-3.7-flash / gemini-3.8-flash: $0.75 input / $3.75 output (cached input $0.075)
 *
 * Recommended Gemini models: gemini-3.1-flash-lite and gemini-3.5-flash-lite.
 * Groq Llama 3.3 70B is the OpenAI-compatible default ($0.59 / $0.79 per 1M).
 * Workers AI uses the neuron rate already in phoneAway telemetry.
 */
export const USD_PER_MILLION: Record<string, { input: number; output: number; cachedInput?: number }> = {
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cachedInput: 0.025 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cachedInput: 0.03 },
  "gemini-3-flash-preview": { input: 0.5, output: 3.0, cachedInput: 0.05 },
  "gemini-3.5-flash": { input: 0.5, output: 3.0, cachedInput: 0.05 },
  "gemini-3.6-flash": { input: 0.75, output: 3.75, cachedInput: 0.075 },
  "gemini-3.7-flash": { input: 0.75, output: 3.75, cachedInput: 0.075 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cachedInput: 0.075 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  "gemini-2.0-flash-lite": { input: 0.075, output: 0.3 },
  "llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
};

/** Agent turns we scale a measured average up to when estimating one 3-minute call. */
export const LLM_TURNS_PER_3_MIN_CALL = 8;

export function estimateTurnUsd(
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  if (provider === "workers-ai" || model.startsWith("@cf/")) {
    const neurons =
      (Math.max(0, inputTokens) / 1000) * DEFAULT_LLM_NEURONS_PER_1K_IN +
      (Math.max(0, outputTokens) / 1000) * DEFAULT_LLM_NEURONS_PER_1K_OUT;
    return (neurons * MICROUSD_PER_NEURON) / 1_000_000;
  }
  const price = USD_PER_MILLION[model] ?? { input: 0.5, output: 0.8 };
  return (Math.max(0, inputTokens) * price.input + Math.max(0, outputTokens) * price.output) / 1_000_000;
}

export function estimate3MinCallUsd(
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  measuredTurns: number
): number {
  if (measuredTurns <= 0) return 0;
  const total = estimateTurnUsd(provider, model, inputTokens, outputTokens);
  return (total / measuredTurns) * LLM_TURNS_PER_3_MIN_CALL;
}
