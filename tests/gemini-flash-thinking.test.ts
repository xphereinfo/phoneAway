import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiLlmAdapter } from "../src/adapters/gemini-llm.js";
import { estimateTurnUsd, USD_PER_MILLION } from "../src/eval/llm-cost.js";
import { buildMenuQaSystemPrompt } from "../src/menu/menu-search.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { WeeklyHours } from "../src/types/domain.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

const addItemTool = [
  {
    name: "add_item",
    description: "Add an item",
    parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
  },
];

const SAMPLE_HOURS: WeeklyHours = {
  sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
  mon: [],
  tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
};

function geminiOkResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Gemini 3 thinking budget, Flash pricing, and tool-calling prompt rules", () => {
  const originalFetch = globalThis.fetch;
  const originalThinking = process.env["GEMINI_THINKING_LEVEL"];

  beforeEach(() => {
    delete process.env["GEMINI_THINKING_LEVEL"];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalThinking === undefined) delete process.env["GEMINI_THINKING_LEVEL"];
    else process.env["GEMINI_THINKING_LEVEL"] = originalThinking;
  });

  it("sends thinkingLevel minimal and a 512 maxOutputTokens floor for Gemini 3 models", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return geminiOkResponse({
        candidates: [{ content: { parts: [{ text: "Sure." }] } }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
      });
    }) as typeof fetch;

    const gemini = new GeminiLlmAdapter("test-gemini-key");
    await gemini.respond([{ role: "user", content: "hello" }], [], {
      model: "gemini-3.1-flash-lite",
      maxTokens: 140,
    });
    await gemini.respond([{ role: "user", content: "hello" }], [], {
      model: "gemini-3.8-flash",
      maxTokens: 90,
    });
    await gemini.respond([{ role: "user", content: "hello" }], [], {
      model: "gemini-2.5-flash-lite",
      maxTokens: 140,
    });

    const gemini3Lite = bodies[0]?.["generationConfig"] as Record<string, unknown>;
    expect(gemini3Lite["thinkingConfig"]).toEqual({ thinkingLevel: "minimal" });
    expect(gemini3Lite["maxOutputTokens"]).toBe(512);

    const gemini3Flash = bodies[1]?.["generationConfig"] as Record<string, unknown>;
    expect(gemini3Flash["thinkingConfig"]).toEqual({ thinkingLevel: "minimal" });
    expect(gemini3Flash["maxOutputTokens"]).toBe(512);

    const legacy = bodies[2]?.["generationConfig"] as Record<string, unknown>;
    expect(legacy["thinkingConfig"]).toBeUndefined();
    expect(legacy["maxOutputTokens"]).toBe(140);
  });

  it("honors a thinkingLevel constructor override and GEMINI_THINKING_LEVEL", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return geminiOkResponse({
        candidates: [{ content: { parts: [{ text: "Sure." }] } }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2 },
      });
    }) as typeof fetch;

    process.env["GEMINI_THINKING_LEVEL"] = "low";
    await new GeminiLlmAdapter("test-gemini-key").respond([{ role: "user", content: "hello" }], [], {
      model: "gemini-3.5-flash",
    });
    await new GeminiLlmAdapter("test-gemini-key", { thinkingLevel: "medium" }).respond(
      [{ role: "user", content: "hello" }],
      [],
      { model: "gemini-3.5-flash" }
    );

    expect((bodies[0]?.["generationConfig"] as Record<string, unknown>)["thinkingConfig"]).toEqual({
      thinkingLevel: "low",
    });
    expect((bodies[1]?.["generationConfig"] as Record<string, unknown>)["thinkingConfig"]).toEqual({
      thinkingLevel: "medium",
    });
  });

  it("never speaks thought parts and bills thoughtsTokenCount as output", async () => {
    globalThis.fetch = vi.fn(async () =>
      geminiOkResponse({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "I should search the menu first and then add the burger." },
                { text: "Adding the smash burger." },
                { functionCall: { name: "add_item", args: { item: "smash burger" } } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, thoughtsTokenCount: 21 },
      })
    ) as typeof fetch;

    const result = await new GeminiLlmAdapter("test-gemini-key").respond(
      [{ role: "user", content: "smash burger" }],
      addItemTool,
      { model: "gemini-3.1-flash-lite" }
    );

    expect(result.text).toBe("Adding the smash burger.");
    expect(result.text).not.toContain("search the menu");
    expect(result.toolCalls[0]?.name).toBe("add_item");
    expect(result.usage.inputTokens).toBe(40);
    expect(result.usage.outputTokens).toBe(29);
  });

  it("keeps Workers AI as the default provider and prices Gemini 3 Flash list rates", () => {
    expect(parseRuntimeConfig({}).llmProvider).toBe("workers-ai");
    expect(USD_PER_MILLION["gemini-3.1-flash-lite"]).toEqual({ input: 0.25, output: 1.5, cachedInput: 0.025 });
    expect(USD_PER_MILLION["gemini-3.5-flash-lite"]).toEqual({ input: 0.3, output: 2.5, cachedInput: 0.03 });
    expect(USD_PER_MILLION["gemini-3-flash-preview"]).toEqual({ input: 0.5, output: 3.0, cachedInput: 0.05 });
    expect(USD_PER_MILLION["gemini-3.5-flash"]).toEqual({ input: 0.5, output: 3.0, cachedInput: 0.05 });
    expect(USD_PER_MILLION["gemini-3.6-flash"]).toEqual({ input: 0.75, output: 3.75, cachedInput: 0.075 });
    expect(USD_PER_MILLION["gemini-3.7-flash"]).toEqual({ input: 0.75, output: 3.75, cachedInput: 0.075 });
    expect(USD_PER_MILLION["gemini-3.8-flash"]).toEqual({ input: 0.75, output: 3.75, cachedInput: 0.075 });
    expect(estimateTurnUsd("gemini", "gemini-3-flash-preview", 1_000_000, 1_000_000)).toBeCloseTo(3.5);
    expect(estimateTurnUsd("gemini", "gemini-3.5-flash", 1_000_000, 1_000_000)).toBeCloseTo(3.5);
    expect(estimateTurnUsd("gemini", "gemini-3.6-flash", 1_000_000, 1_000_000)).toBeCloseTo(4.5);
    expect(estimateTurnUsd("gemini", "gemini-3.8-flash", 1_000_000, 1_000_000)).toBeCloseTo(4.5);
    expect(estimateTurnUsd("workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", 1000, 1000)).toBeGreaterThan(0);
  });

  it("adds compact tool-calling rules without dropping existing ordering guards", async () => {
    const menu = JSON.parse(
      await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
    ) as MenuSnapshotV1;
    const { systemPrompt } = buildMenuQaSystemPrompt(
      {
        name: "Cedar & Spice Kitchen",
        timezone: "America/New_York",
        prepMinutes: 20,
        hours: SAMPLE_HOURS,
        holidayHours: null,
      },
      menu,
      "How much is the margherita pizza?",
      new Date("2026-12-09T18:00:00Z")
    );

    expect(systemPrompt).toContain("call add_item");
    expect(systemPrompt).toContain("one per dish");
    expect(systemPrompt).toContain("skip search_menu");
    expect(systemPrompt).toContain("I want a burger");
    expect(systemPrompt).toContain("what pizzas do you have?");
    expect(systemPrompt).toContain("call set_name in that turn");
    expect(systemPrompt).toContain("never add an item they didn't name");
    expect(systemPrompt).toContain("never guess cook temp or side");
    expect(systemPrompt).toContain("set_name only if spoken");
    expect(systemPrompt.length).toBeLessThan(3800);
  });
});
