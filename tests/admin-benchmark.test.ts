import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmAdapter } from "../src/adapters/llm.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { ARCHITECTURE_CANDIDATE_MODELS } from "../src/benchmark/llm-benchmark.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../src/menu/loader.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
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

describe("Protected admin LLM benchmark route (POST /admin/benchmark/llm)", () => {
  it("enforces ADMIN_TOKEN secret header (503 if unset, 401 if missing, 403 if invalid) and never logs it", async () => {
    const { store, menu, checksum, snapshotId, nowIso } = await setupBenchmarkStore();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const secretToken = "super-secret-admin-token-never-log";
    const mockLlm: LlmAdapter = {
      name: "mock-llm",
      async respond(_msgs, tools, opts) {
        if (tools.length > 0) {
          return {
            text: "",
            toolCalls: [{ id: "tc1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } }],
            model: opts.model,
            usage: { inputTokens: 500, outputTokens: 25, ttftMs: 140 },
          };
        }
        return {
          text: "We have pizza, twelve ninety-nine, unavailable today, pine nuts cannot guarantee, open 11 AM to 9:30 PM about 20 minutes.",
          toolCalls: [],
          model: opts.model,
          usage: { inputTokens: 600, outputTokens: 30, ttftMs: 120 },
        };
      },
    };

    const baseDeps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000", LLM_MODEL: "benchmark-pending" }),
      streamTokenSecret: "stream-sec",
      callerHashSalt: "salt",
      llm: mockLlm,
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      nowMs: () => Date.parse(nowIso),
      forwardToCallSession: async () => new Response("ok"),
    };

    // 1. Unset ADMIN_TOKEN -> 503
    const res503 = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark/llm", { method: "POST" }),
      { ...baseDeps, adminToken: undefined }
    );
    expect(res503.status).toBe(503);

    // 2. Missing header -> 401
    const res401 = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark/llm", { method: "POST" }),
      { ...baseDeps, adminToken: secretToken }
    );
    expect(res401.status).toBe(401);

    // 3. Wrong token -> 403
    const res403 = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark/llm", {
        method: "POST",
        headers: { "X-Admin-Token": "wrong-token" },
      }),
      { ...baseDeps, adminToken: secretToken }
    );
    expect(res403.status).toBe(403);

    // 4. Valid token -> runs all 3 architecture candidate models and records usage
    const res200 = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark/llm", {
        method: "POST",
        headers: { "X-Admin-Token": secretToken, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { ...baseDeps, adminToken: secretToken }
    );
    expect(res200.status).toBe(200);
    const report = (await res200.json()) as {
      currentConfigLlmModel: string;
      models: Array<{
        model: string;
        qaPassed: number;
        qaTotal: number;
        toolCallCheck: { passed: boolean };
        estimatedNeurons: number;
      }>;
      budget: { neuronsUsedThisRun: number; neuronsUsedAfter: number; stoppedByBudgetGuard: boolean };
    };

    expect(report.currentConfigLlmModel).toBe("benchmark-pending");
    expect(report.models.map((m) => m.model)).toEqual([...ARCHITECTURE_CANDIDATE_MODELS]);
    expect(report.models[0]!.qaPassed).toBe(5);
    expect(report.models[0]!.qaTotal).toBe(5);
    expect(report.models[0]!.toolCallCheck.passed).toBe(true);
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

  it("blocks benchmark with 429 when daily neuron budget guard is already reached", async () => {
    const { store, menu, checksum, snapshotId, nowIso } = await setupBenchmarkStore();
    await store.recordBenchmarkUsage(menu.restaurantId, "2026-12-09", {
      inputTokens: 10000,
      outputTokens: 1000,
      neurons: 8000,
      updatedAt: nowIso,
    });

    let llmCalled = false;
    const res = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/admin/benchmark/llm", {
        method: "POST",
        headers: { "X-Admin-Token": "tok-123" },
      }),
      {
        telephony: new TwilioTelephonyAdapter(),
        store,
        config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000" }),
        streamTokenSecret: "s",
        callerHashSalt: "c",
        adminToken: "tok-123",
        llm: {
          name: "should-not-run",
          async respond() {
            llmCalled = true;
            throw new Error("should not call LLM when budget exhausted");
          },
        },
        menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
        nowMs: () => Date.parse(nowIso),
        forwardToCallSession: async () => new Response("ok"),
      }
    );

    expect(res.status).toBe(429);
    expect(llmCalled).toBe(false);
    const body = (await res.json()) as { error: string; neuronsUsedToday: number };
    expect(body.error).toBe("daily_neuron_budget_exceeded");
    expect(body.neuronsUsedToday).toBe(8000);

    store.close();
  });
});
