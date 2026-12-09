import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { LlmAdapter, LlmMessage, LlmRespondOptions, LlmResponse, LlmToolCall, LlmToolDefinition } from "../src/adapters/llm.js";
import { runLlmBenchmark } from "../src/benchmark/llm-benchmark.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../src/menu/loader.js";
import { ORDER_TOOL_DEFINITIONS } from "../src/ordering/tools.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

/**
 * Week 1 Workers AI LLM benchmark runner (Section 6.1, 19, PA-004).
 * Uses the Cloudflare Workers AI REST API with `CLOUDFLARE_ACCOUNT_ID` and
 * `CLOUDFLARE_API_TOKEN` to measure latency, tokens, menu Q&A accuracy, and
 * tool-calling reliability across candidate models without locking in a model first.
 *
 * Usage:
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run benchmark:llm -- \
 *     --models @cf/meta/llama-3.3-70b-instruct-fp8-fast,@cf/openai/gpt-oss-20b
 */

class WorkersAiRestLlmAdapter implements LlmAdapter {
  readonly name = "workers-ai-rest";

  constructor(
    private readonly accountId: string,
    private readonly apiToken: string
  ) {}

  async respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${options.model}`;
    const body: Record<string, unknown> = {
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 180,
    };
    if (tools.length > 0) {
      body["tools"] = tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const started = Date.now();
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const elapsedMs = Date.now() - started;
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Workers AI HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      success: boolean;
      result?: Record<string, unknown>;
      errors?: unknown[];
    };
    if (!json.success || !json.result) {
      throw new Error(`Workers AI API error: ${JSON.stringify(json.errors ?? json)}`);
    }

    const result = json.result;
    let text = "";
    const toolCalls: LlmToolCall[] = [];

    if (typeof result["response"] === "string") {
      text = result["response"].trim();
    } else if (Array.isArray(result["choices"]) && result["choices"].length > 0) {
      const choice = result["choices"][0] as Record<string, unknown>;
      const msg = (choice["message"] ?? {}) as Record<string, unknown>;
      if (typeof msg["content"] === "string") text = msg["content"].trim();
      if (Array.isArray(msg["tool_calls"])) {
        for (const tc of msg["tool_calls"] as Array<Record<string, unknown>>) {
          const fn = (tc["function"] ?? tc) as Record<string, unknown>;
          const parsedArgs =
            typeof fn["arguments"] === "string"
              ? (JSON.parse(fn["arguments"]) as Record<string, unknown>)
              : ((fn["arguments"] as Record<string, unknown>) ?? {});
          toolCalls.push({
            id: String(tc["id"] ?? crypto.randomUUID()),
            name: String(fn["name"] ?? ""),
            arguments: parsedArgs,
          });
        }
      }
    }

    if (Array.isArray(result["tool_calls"])) {
      for (const tc of result["tool_calls"] as Array<Record<string, unknown>>) {
        toolCalls.push({
          id: String(tc["id"] ?? crypto.randomUUID()),
          name: String(tc["name"] ?? ""),
          arguments: (tc["arguments"] as Record<string, unknown>) ?? {},
        });
      }
    }

    const usage = (result["usage"] ?? {}) as Record<string, unknown>;
    return {
      text,
      toolCalls,
      model: options.model,
      usage: {
        inputTokens: typeof usage["prompt_tokens"] === "number" ? usage["prompt_tokens"] : 0,
        outputTokens:
          typeof usage["completion_tokens"] === "number" ? usage["completion_tokens"] : 0,
        ttftMs: elapsedMs,
      },
    };
  }
}

async function main(): Promise<void> {
  const accountId = process.env["CLOUDFLARE_ACCOUNT_ID"];
  const apiToken = process.env["CLOUDFLARE_API_TOKEN"];

  if (!accountId || !apiToken) {
    console.error(
      "Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN. Benchmark cannot run until Cloudflare credentials are provided."
    );
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const modelsIdx = args.indexOf("--models");
  const modelsArg = modelsIdx >= 0 ? args[modelsIdx + 1] : undefined;
  const candidateModels = modelsArg
    ? modelsArg.split(",").map((s) => s.trim()).filter(Boolean)
    : [
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        "@cf/openai/gpt-oss-20b",
        "@cf/qwen/qwen3-30b-a3b-fp8",
      ];

  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;

  const adapter = new WorkersAiRestLlmAdapter(accountId, apiToken);
  const restaurant = {
    name: menu.restaurantName,
    timezone: "America/New_York",
    prepMinutes: 20,
    hours: DEFAULT_TEST_RESTAURANT_HOURS,
    holidayHours: null,
  };

  console.log(`Running Phase 1 Menu Q&A benchmark across ${candidateModels.length} model(s)...`);
  const qaResults = await runLlmBenchmark(adapter, candidateModels, restaurant, menu);

  console.log("\nRunning Phase 2 Tool-Calling check (add_item for small Margherita pizza)...");
  const toolResults: Array<{
    model: string;
    latencyMs: number;
    calledAddItem: boolean;
    toolNames: string[];
    error?: string;
  }> = [];

  for (const model of candidateModels) {
    const started = Date.now();
    try {
      const res = await adapter.respond(
        [
          {
            role: "system",
            content:
              "You are a restaurant phone ordering assistant. Use the add_item tool whenever the caller orders a menu item.",
          },
          { role: "user", content: "I'd like to order a small Wood-Fired Margherita Pizza please." },
        ],
        ORDER_TOOL_DEFINITIONS,
        { model, temperature: 0.1, maxTokens: 160 }
      );
      toolResults.push({
        model,
        latencyMs: Date.now() - started,
        calledAddItem: res.toolCalls.some((tc) => tc.name === "add_item"),
        toolNames: res.toolCalls.map((tc) => tc.name),
      });
    } catch (err) {
      toolResults.push({
        model,
        latencyMs: Date.now() - started,
        calledAddItem: false,
        toolNames: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  console.log("\n=== Benchmark Summary ===");
  for (const model of candidateModels) {
    const rows = qaResults.filter((r) => r.model === model);
    const passed = rows.filter((r) => r.passedChecks).length;
    const avgLatency =
      rows.length > 0
        ? Math.round(rows.reduce((s, r) => s + r.latencyMs, 0) / rows.length)
        : 0;
    const toolRow = toolResults.find((t) => t.model === model);
    console.log(
      JSON.stringify({
        model,
        qaPassed: `${passed}/${rows.length}`,
        avgQaLatencyMs: avgLatency,
        toolCallPassed: toolRow?.calledAddItem ?? false,
        toolCallLatencyMs: toolRow?.latencyMs ?? null,
        toolError: toolRow?.error,
      })
    );
  }
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
