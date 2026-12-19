import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorkersAiRunner } from "../src/adapters/flux-stt.js";
import { GeminiLlmAdapter } from "../src/adapters/gemini-llm.js";
import type { LlmAdapter } from "../src/adapters/llm.js";
import { OpenAiCompatLlmAdapter } from "../src/adapters/openai-compat-llm.js";
import { WorkersAiLlmAdapter } from "../src/adapters/workers-ai-llm.js";
import {
  formatComparisonTable,
  parseEvalPaceMs,
  runLiveScenarios,
  summarizeProviderRun,
} from "../src/eval/live-llm-benchmark.js";
import { GEMINI_DEFAULT_MODEL, OPENAI_COMPAT_DEFAULT_MODEL, WORKERS_AI_DEFAULT_MODEL } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

/**
 * Live golden-call benchmark across Gemini, OpenAI-compatible, and Workers AI.
 *
 * One provider:
 *   GEMINI_API_KEY=... LLM_PROVIDER=gemini LLM_MODEL=gemini-3.1-flash-lite npm run eval:llm
 *   GEMINI_API_KEY=... LLM_PROVIDER=gemini LLM_MODEL=gemini-3.5-flash-lite npm run eval:llm
 *
 * Free-tier Gemini keys are about 15 requests per minute. Pace them:
 *   EVAL_PACE_MS=4500 GEMINI_API_KEY=... LLM_PROVIDER=gemini npm run eval:llm
 *
 * Groq (or any OpenAI-compatible chat endpoint):
 *   LLM_PROVIDER=openai-compat LLM_BASE_URL=https://api.groq.com/openai/v1 LLM_API_KEY=... LLM_MODEL=llama-3.3-70b-versatile npm run eval:llm
 *
 * Workers AI:
 *   LLM_PROVIDER=workers-ai CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run eval:llm
 *
 * Omit LLM_PROVIDER to run every provider that has credentials and print one comparison table.
 * This talks to the provider directly. Production fallback to Workers AI is separate.
 */

interface ProviderRun {
  provider: string;
  model: string;
  adapter: LlmAdapter;
}

function workersRunner(accountId: string, apiToken: string): WorkersAiRunner {
  return {
    async run(model, inputs) {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(inputs),
        }
      );
      const json = (await res.json()) as { success?: boolean; result?: unknown; errors?: unknown };
      if (!res.ok || !json.success) {
        throw new Error(`Workers AI HTTP ${res.status}: ${JSON.stringify(json.errors ?? json).slice(0, 240)}`);
      }
      return json.result;
    },
  };
}

function wanted(provider: string): boolean {
  const only = (process.env["LLM_PROVIDER"] ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!only) return true;
  if (only === "openai" || only === "groq") return provider === "openai-compat";
  if (only === "workersai") return provider === "workers-ai";
  return only === provider;
}

function providersFromEnv(): ProviderRun[] {
  const runs: ProviderRun[] = [];
  const geminiKey = process.env["GEMINI_API_KEY"]?.trim();
  const geminiModel = process.env["LLM_MODEL"]?.startsWith("gemini-")
    ? process.env["LLM_MODEL"]!
    : GEMINI_DEFAULT_MODEL;
  if (wanted("gemini") && geminiKey) {
    runs.push({
      provider: "gemini",
      model: geminiModel,
      adapter: new GeminiLlmAdapter(geminiKey, { thinkingLevel: process.env["GEMINI_THINKING_LEVEL"] }),
    });
  }

  const baseUrl = process.env["LLM_BASE_URL"]?.trim();
  const apiKey = process.env["LLM_API_KEY"]?.trim();
  const openModel =
    process.env["LLM_MODEL"] &&
    !process.env["LLM_MODEL"].startsWith("@cf/") &&
    !process.env["LLM_MODEL"].startsWith("gemini-")
      ? process.env["LLM_MODEL"]
      : OPENAI_COMPAT_DEFAULT_MODEL;
  if (wanted("openai-compat") && baseUrl && apiKey) {
    runs.push({
      provider: "openai-compat",
      model: openModel,
      adapter: new OpenAiCompatLlmAdapter(baseUrl, apiKey),
    });
  }

  const accountId = process.env["CLOUDFLARE_ACCOUNT_ID"]?.trim();
  const cfToken = process.env["CLOUDFLARE_API_TOKEN"]?.trim();
  const workersModel = process.env["LLM_MODEL"]?.startsWith("@cf/")
    ? process.env["LLM_MODEL"]!
    : WORKERS_AI_DEFAULT_MODEL;
  if (wanted("workers-ai") && accountId && cfToken) {
    runs.push({
      provider: "workers-ai",
      model: workersModel,
      adapter: new WorkersAiLlmAdapter(workersRunner(accountId, cfToken)),
    });
  }
  return runs;
}

async function main(): Promise<void> {
  const runs = providersFromEnv();
  if (runs.length === 0) {
    console.error(
      "No LLM provider is configured. Set GEMINI_API_KEY, or LLM_BASE_URL and LLM_API_KEY, or CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN."
    );
    process.exit(1);
  }

  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;

  const paceMs = parseEvalPaceMs(process.env["EVAL_PACE_MS"]);
  const summaries = [];
  for (const run of runs) {
    console.error(`Running ${run.provider} (${run.model})${paceMs > 0 ? ` with ${paceMs} ms pacing` : ""}...`);
    const results = await runLiveScenarios(run.adapter, run.model, menu, undefined, 20000, { paceMs });
    summaries.push(summarizeProviderRun(run.provider, run.model, results));
  }

  console.log(formatComparisonTable(summaries));
  console.log(
    "\nLatency percentiles exclude failed turns (404/429/5xx/timeouts). $/3min scales the measured per-turn token average to 8 LLM turns. gemini-3.1-flash-lite is $0.25 / $1.50 per 1M tokens; gemini-3.5-flash-lite is $0.30 / $2.50. Workers AI uses the neuron rate in src/telemetry/metrics.ts."
  );
}

await main();
