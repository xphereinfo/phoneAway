import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WorkersAiRunner } from "../src/adapters/flux-stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { WorkersAiLlmAdapter } from "../src/adapters/workers-ai-llm.js";
import {
  ARCHITECTURE_CANDIDATE_MODELS,
  type WorkerBenchmarkReport,
} from "../src/benchmark/llm-benchmark.js";
import worker from "../src/index.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../src/menu/loader.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig, type Env } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

async function setupBenchmarkStore() {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const nowIso = "2026-12-09T18:00:00.000Z";
  const restaurant: Restaurant = {
    id: menu.restaurantId,
    name: menu.restaurantName,
    status: "test",
    timezone: "America/New_York",
    taxRateBps: 600,
    prepMinutes: 20,
    hours: DEFAULT_TEST_RESTAURANT_HOURS,
    holidayHours: null,
    transferE164: null,
    maxOrderCents: 25000,
    tapawayTenantId: null,
    tapawayLocationId: null,
    createdAt: nowIso,
  };

  const store = await SqliteCallStore.create();
  store.seedRestaurant(restaurant, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: restaurant.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: null,
    mode: "test",
    publishedE164: null,
    activeFrom: nowIso,
    activeTo: null,
  });
  const snapshotId = "11111111-1111-4111-8111-000000000001";
  store.seedMenuSnapshot(snapshotId, restaurant.id, 1, checksum, menu.items.length, menu.publishedAt);

  return { store, menu, checksum, snapshotId, restaurant, nowIso };
}

function createMockAiBinding(opts: {
  failToolCallForModel?: string;
  tokensPerCall?: { in: number; out: number };
} = {}): {
  ai: WorkersAiRunner;
  calls: Array<{ model: string; hasTools: boolean }>;
} {
  const calls: Array<{ model: string; hasTools: boolean }> = [];
  const inTok = opts.tokensPerCall?.in ?? 600;
  const outTok = opts.tokensPerCall?.out ?? 30;

  const ai: WorkersAiRunner = {
    async run(model, input) {
      const payload = (input ?? {}) as Record<string, unknown>;
      const hasTools = Array.isArray(payload["tools"]) && payload["tools"].length > 0;
      calls.push({ model, hasTools });

      // Simulate OpenAI Chat Completions format for gpt-oss-20b and Cloudflare native format for Llama
      if (model === "@cf/openai/gpt-oss-20b") {
        if (hasTools) {
          if (opts.failToolCallForModel === model) {
            return {
              choices: [{ message: { content: "Sure, I can add a Margherita pizza." } }],
              usage: { prompt_tokens: inTok, completion_tokens: outTok },
            };
          }
          return {
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "call_gpt_1",
                      type: "function",
                      function: {
                        name: "add_item",
                        arguments: JSON.stringify({ item: "Wood-Fired Margherita Pizza", size: "Small" }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: inTok, completion_tokens: outTok },
          };
        }
        return {
          choices: [
            {
              message: {
                content:
                  "We serve pizza, burgers, and salads. Margherita is twelve ninety-nine small, crab dip is unavailable today, Caprese panini has pine nuts and we cannot guarantee allergen-free prep, and pickup takes about 20 minutes while open.",
              },
            },
          ],
          usage: { prompt_tokens: inTok, completion_tokens: outTok },
        };
      }

      if (hasTools) {
        if (opts.failToolCallForModel === model) {
          return {
            response: "I will note your pizza order.",
            usage: { prompt_tokens: inTok, completion_tokens: outTok },
          };
        }
        return {
          response: "",
          tool_calls: [
            {
              id: "call_llama_1",
              name: "add_item",
              arguments: { item: "Wood-Fired Margherita Pizza", size: "Small" },
            },
          ],
          usage: { prompt_tokens: inTok, completion_tokens: outTok },
        };
      }

      return {
        response:
          "We have pizza, burgers, salads, and wings. Margherita starts at twelve ninety-nine, Chesapeake crab dip is unavailable today, Caprese panini contains pine nuts (tree nut allergy note — cannot guarantee), and we are open 11 AM to 9:30 PM with 20 minute pickup.",
        usage: { prompt_tokens: inTok, completion_tokens: outTok },
      };
    },
  };

  return { ai, calls };
}

describe("Protected admin LLM benchmark route (POST /admin/benchmark)", () => {
  it("enforces ADMIN_TOKEN Bearer auth (401 otherwise), runs default models via mocked AI binding, and returns per-model metrics", async () => {
    const { store, menu, checksum, snapshotId, nowIso } = await setupBenchmarkStore();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const secretToken = "super-secret-admin-token-never-log";
    const { ai, calls } = createMockAiBinding();
    const llm = new WorkersAiLlmAdapter(ai);

    const baseDeps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000", LLM_MODEL: "benchmark-pending" }),
      streamTokenSecret: "stream-sec",
      callerHashSalt: "salt",
      llm,
      menuSource: {
        name: "mock-menu",
        async activeSnapshot() {
          return { snapshotId, checksum, menu };
        },
      },
      nowMs: () => Date.parse(nowIso),
      forwardToCallSession: async () => new Response("ok"),
    };

    const url = "https://phoneaway-staging.example.workers.dev/admin/benchmark";

    // 1. Unset ADMIN_TOKEN -> 401
    const resUnset = await handleWorkerFetch(
      new Request(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      { ...baseDeps, adminToken: undefined }
    );
    expect(resUnset.status).toBe(401);

    // 2. Missing Authorization header -> 401
    const resMissing = await handleWorkerFetch(
      new Request(url, { method: "POST" }),
      { ...baseDeps, adminToken: secretToken }
    );
    expect(resMissing.status).toBe(401);
    expect(resMissing.headers.get("WWW-Authenticate")).toContain("Bearer");

    // 3. Wrong Bearer token -> 401
    const resWrong = await handleWorkerFetch(
      new Request(url, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token-value" },
      }),
      { ...baseDeps, adminToken: secretToken }
    );
    expect(resWrong.status).toBe(401);
    expect(calls.length).toBe(0);

    // 4. Valid Bearer token -> runs the 2 default models through mocked AI binding
    const resOk = await handleWorkerFetch(
      new Request(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      { ...baseDeps, adminToken: secretToken }
    );
    expect(resOk.status).toBe(200);
    const report = (await resOk.json()) as WorkerBenchmarkReport;

    expect(report.currentConfigLlmModel).toBe("benchmark-pending");
    expect(ARCHITECTURE_CANDIDATE_MODELS).toEqual([
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/openai/gpt-oss-20b",
    ]);
    expect(report.models.map((m) => m.model)).toEqual([
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/openai/gpt-oss-20b",
    ]);

    // 2 models x (5 menu Q&A + 1 tool-call check) = 12 mocked AI.run calls
    expect(calls.length).toBe(12);

    for (const summary of report.models) {
      expect(summary.correctAnswers).toBe(5);
      expect(summary.totalQuestions).toBe(5);
      expect(summary.toolCallPass).toBe(true);
      expect(typeof summary.ttftMs).toBe("number");
      expect(summary.ttftMs).toBeGreaterThanOrEqual(0);
      expect(typeof summary.totalTimeMs).toBe("number");
      expect(summary.totalTimeMs).toBeGreaterThanOrEqual(0);
      expect(summary.tokens).toEqual({
        input: 3600,
        output: 180,
        total: 3780,
      });
      expect(summary.estimatedNeurons).toBeGreaterThan(0);
    }

    expect(report.budget.neuronsUsedThisRun).toBeGreaterThan(0);
    expect(report.budget.stoppedByBudgetGuard).toBe(false);

    // Verify usage_daily recorded the benchmark neurons
    const neuronsInDb = await store.getDailyNeurons(menu.restaurantId, "2026-12-09");
    expect(neuronsInDb).toBe(report.budget.neuronsUsedThisRun);

    // Verify ADMIN_TOKEN was NEVER logged
    const allLogs = [
      ...logSpy.mock.calls.flat().map(String),
      ...warnSpy.mock.calls.flat().map(String),
    ].join("\n");
    expect(allLogs).not.toContain(secretToken);

    logSpy.mockRestore();
    warnSpy.mockRestore();
    store.close();
  });

  it("supports a custom models list in the request body and reports failed tool-call checks", async () => {
    const { store, menu, checksum, snapshotId, nowIso } = await setupBenchmarkStore();
    const { ai, calls } = createMockAiBinding({
      failToolCallForModel: "@cf/qwen/qwen3-30b-a3b-fp8",
    });

    const res = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark", {
        method: "POST",
        headers: {
          Authorization: "Bearer custom-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          models: ["@cf/qwen/qwen3-30b-a3b-fp8"],
        }),
      }),
      {
        telephony: new TwilioTelephonyAdapter(),
        store,
        config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000" }),
        streamTokenSecret: "s",
        callerHashSalt: "c",
        adminToken: "custom-token",
        llm: new WorkersAiLlmAdapter(ai),
        menuSource: {
          name: "mock-menu",
          async activeSnapshot() {
            return { snapshotId, checksum, menu };
          },
        },
        nowMs: () => Date.parse(nowIso),
        forwardToCallSession: async () => new Response("ok"),
      }
    );

    expect(res.status).toBe(200);
    const report = (await res.json()) as WorkerBenchmarkReport;
    expect(report.models.map((m) => m.model)).toEqual(["@cf/qwen/qwen3-30b-a3b-fp8"]);
    expect(report.models[0]!.correctAnswers).toBe(5);
    expect(report.models[0]!.toolCallPass).toBe(false);
    expect(calls.length).toBe(6);

    store.close();
  });

  it("refuses with 429 when DAILY_NEURON_BUDGET is already reached and stops mid-run when tight budget is exhausted", async () => {
    const { store, menu, checksum, snapshotId, nowIso } = await setupBenchmarkStore();
    await store.recordBenchmarkUsage(menu.restaurantId, "2026-12-09", {
      inputTokens: 10000,
      outputTokens: 1000,
      neurons: 8000,
      updatedAt: nowIso,
    });

    const { ai, calls } = createMockAiBinding();
    const res429 = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark", {
        method: "POST",
        headers: { Authorization: "Bearer tok-123" },
      }),
      {
        telephony: new TwilioTelephonyAdapter(),
        store,
        config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000" }),
        streamTokenSecret: "s",
        callerHashSalt: "c",
        adminToken: "tok-123",
        llm: new WorkersAiLlmAdapter(ai),
        menuSource: {
          name: "mock-menu",
          async activeSnapshot() {
            return { snapshotId, checksum, menu };
          },
        },
        nowMs: () => Date.parse(nowIso),
        forwardToCallSession: async () => new Response("ok"),
      }
    );

    expect(res429.status).toBe(429);
    expect(calls.length).toBe(0);
    const body = (await res429.json()) as { error: string; neuronsUsedToday: number };
    expect(body.error).toBe("daily_neuron_budget_exceeded");
    expect(body.neuronsUsedToday).toBe(8000);

    // Mid-run budget guard: allow enough for ~1 call (100 neurons) out of 8100 budget
    const resMidStop = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark", {
        method: "POST",
        headers: { Authorization: "Bearer tok-123" },
      }),
      {
        telephony: new TwilioTelephonyAdapter(),
        store,
        config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8050" }),
        streamTokenSecret: "s",
        callerHashSalt: "c",
        adminToken: "tok-123",
        llm: new WorkersAiLlmAdapter(ai),
        menuSource: {
          name: "mock-menu",
          async activeSnapshot() {
            return { snapshotId, checksum, menu };
          },
        },
        nowMs: () => Date.parse(nowIso),
        forwardToCallSession: async () => new Response("ok"),
      }
    );
    expect(resMidStop.status).toBe(200);
    const partial = (await resMidStop.json()) as WorkerBenchmarkReport;
    expect(partial.budget.stoppedByBudgetGuard).toBe(true);
    expect(calls.length).toBeLessThan(12);

    store.close();
  });

  it("runs end-to-end through the Worker entrypoint (src/index.ts) using Env.AI with no R2 binding", async () => {
    const { store, menu, checksum, snapshotId } = await setupBenchmarkStore();
    const { ai, calls } = createMockAiBinding();
    const kvMap = new Map<string, string>();
    kvMap.set(`${menu.restaurantId}:menu:active`, JSON.stringify({ snapshotId, checksum, menu }));

    // Minimal D1 adapter backed by the real in-memory SQLite store for Worker entrypoint test
    const mockDb = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        return {
          bind(...args: unknown[]) {
            bound = args;
            return this;
          },
          async first<T>() {
            return (store.db.prepare(sql).get(...(bound as never[])) as T | undefined) ?? null;
          },
          async all<T>() {
            return {
              results: store.db.prepare(sql).all(...(bound as never[])) as T[],
            };
          },
          async run() {
            store.db.prepare(sql).run(...(bound as never[]));
            return { success: true };
          },
        };
      },
    } as unknown as D1Database;

    const mockKv = {
      async get(key: string, type?: string) {
        const val = kvMap.get(key);
        if (val === undefined) return null;
        return type === "json" ? JSON.parse(val) : val;
      },
      async put(key: string, value: string) {
        kvMap.set(key, value);
      },
    } as unknown as KVNamespace;

    const env: Env = {
      CALL_SESSION: {} as DurableObjectNamespace,
      DB: mockDb,
      KV: mockKv,
      // Intentionally omit R2 to confirm no-R2 staging compatibility
      AI: ai as unknown as Ai,
      ENVIRONMENT: "staging",
      CONFIG_VERSION: "v0.1-staging",
      STT_MODEL: "@cf/deepgram/flux",
      TTS_MODEL: "@cf/deepgram/aura-2-en",
      TTS_VOICE: "asteria",
      DAILY_NEURON_BUDGET: "8000",
      LLM_MODEL: "benchmark-pending",
      ADMIN_TOKEN: "worker-entry-admin-token",
    };

    const res = await worker.fetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark", {
        method: "POST",
        headers: {
          Authorization: "Bearer worker-entry-admin-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ restaurantId: menu.restaurantId }),
      }),
      env
    );

    expect(res.status).toBe(200);
    const report = (await res.json()) as WorkerBenchmarkReport;
    expect(report.models.map((m) => m.model)).toEqual([
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/openai/gpt-oss-20b",
    ]);
    expect(report.models[0]!.correctAnswers).toBe(5);
    expect(report.models[0]!.toolCallPass).toBe(true);
    expect(report.models[1]!.correctAnswers).toBe(5);
    expect(report.models[1]!.toolCallPass).toBe(true);
    expect(calls.length).toBe(12);

    store.close();
  });
});
