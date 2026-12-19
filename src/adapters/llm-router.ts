import type { WorkersAiRunner } from "./flux-stt.js";
import { GeminiLlmAdapter } from "./gemini-llm.js";
import type { LlmAdapter, LlmMessage, LlmRespondOptions, LlmResponse, LlmToolDefinition } from "./llm.js";
import { isFallbackEligible } from "./llm-http.js";
import { OpenAiCompatLlmAdapter } from "./openai-compat-llm.js";
import { WorkersAiLlmAdapter } from "./workers-ai-llm.js";
import { logStructured } from "../telemetry/metrics.js";
import { parseRuntimeConfig, WORKERS_AI_DEFAULT_MODEL, type Env } from "../types/env.js";

let downgradeLogged = false;

function noteProviderDowngrade(reason: string): void {
  if (downgradeLogged) return;
  downgradeLogged = true;
  console.warn(JSON.stringify({ level: "warn", event: "llm.provider_downgrade", reason }));
}

/**
 * Primary external provider with a transparent Workers AI fallback for this turn.
 * The fallback runs only after a timeout, 429, 5xx, or network error.
 */
export class FallbackLlmAdapter implements LlmAdapter {
  readonly name: string;

  constructor(
    private readonly primary: LlmAdapter,
    private readonly fallback: LlmAdapter,
    private readonly primaryProvider: string,
    private readonly primaryModel: string,
    private readonly fallbackModel: string,
    private readonly primaryTimeoutMs: number
  ) {
    this.name = `llm-fallback:${primaryProvider}`;
  }

  async respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse> {
    const started = Date.now();
    try {
      const response = await this.primary.respond(messages, tools, {
        ...options,
        model: this.primaryModel,
        timeoutMs: this.primaryTimeoutMs,
      });
      if (this.primaryProvider !== "workers-ai") {
        logStructured("info", "llm.respond", {
          restaurantId: options.restaurantId ?? "unscoped",
          callId: options.callId,
          provider: this.primaryProvider,
          model: response.model,
          fallback_used: false,
          latency_ms: Date.now() - started,
          input_tokens: response.usage.inputTokens,
          output_tokens: response.usage.outputTokens,
        });
      }
      return { ...response, provider: this.primaryProvider, fallbackUsed: false };
    } catch (err) {
      if (options.signal?.aborted || !isFallbackEligible(err)) throw err;
      logStructured("warn", "llm.fallback", {
        restaurantId: options.restaurantId ?? "unscoped",
        callId: options.callId,
        provider: this.primaryProvider,
        model: this.primaryModel,
        fallback_provider: "workers-ai",
        fallback_model: this.fallbackModel,
        primary_ms: Date.now() - started,
        error_name: err instanceof Error ? err.name : "Error",
        error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
      });
      const response = await this.fallback.respond(messages, tools, {
        ...options,
        model: this.fallbackModel,
      });
      return { ...response, provider: "workers-ai", fallbackUsed: true };
    }
  }
}

/**
 * Builds the LLM adapter for this Worker. Missing keys or an unset provider
 * stay on Workers AI instead of throwing at startup.
 */
export function createConfiguredLlmAdapter(env: Partial<Env>, ai: WorkersAiRunner): LlmAdapter {
  const config = parseRuntimeConfig(env);
  const workers = new WorkersAiLlmAdapter(ai);
  const requested = (env.LLM_PROVIDER ?? "").trim();
  if (config.llmProvider === "workers-ai") {
    if (requested && !/^workers/i.test(requested)) {
      noteProviderDowngrade(
        `LLM_PROVIDER=${requested} is missing its API key or base URL; using workers-ai`
      );
    }
    return workers;
  }

  const fallbackModel = config.llmFallbackModel || WORKERS_AI_DEFAULT_MODEL;
  if (config.llmProvider === "gemini") {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      noteProviderDowngrade("LLM_PROVIDER=gemini but GEMINI_API_KEY is missing; using workers-ai");
      return workers;
    }
    return new FallbackLlmAdapter(
      new GeminiLlmAdapter(apiKey, { thinkingLevel: env.GEMINI_THINKING_LEVEL }),
      workers,
      "gemini",
      config.llmModel,
      fallbackModel,
      config.llmPrimaryTimeoutMs
    );
  }

  const baseUrl = env.LLM_BASE_URL?.trim();
  const apiKey = env.LLM_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    noteProviderDowngrade("LLM_PROVIDER=openai-compat but LLM_BASE_URL or LLM_API_KEY is missing; using workers-ai");
    return workers;
  }
  return new FallbackLlmAdapter(
    new OpenAiCompatLlmAdapter(baseUrl, apiKey),
    workers,
    "openai-compat",
    config.llmModel,
    fallbackModel,
    config.llmPrimaryTimeoutMs
  );
}
