import { describe, expect, it, vi } from "vitest";
import type { WorkersAiRunner } from "../src/adapters/flux-stt.js";
import { createConfiguredLlmAdapter } from "../src/adapters/llm-router.js";
import { GeminiLlmAdapter } from "../src/adapters/gemini-llm.js";
import { LlmHttpError } from "../src/adapters/llm-http.js";
import { OpenAiCompatLlmAdapter } from "../src/adapters/openai-compat-llm.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import type { CallStore } from "../src/storage/call-store.js";
import type { TelephonyAdapter } from "../src/adapters/telephony.js";
import {
  GEMINI_DEFAULT_MODEL,
  OPENAI_COMPAT_DEFAULT_MODEL,
  WORKERS_AI_DEFAULT_MODEL,
  parseRuntimeConfig,
} from "../src/types/env.js";

const addItemTool = [
  {
    name: "add_item",
    description: "Add an item",
    parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
  },
];

describe("provider-agnostic LLM adapter", () => {
  it("stays on Workers AI when the provider or Gemini key is missing", () => {
    const unset = parseRuntimeConfig({});
    expect(unset.llmProvider).toBe("workers-ai");
    expect(unset.llmModel).toBe("benchmark-pending");
    expect(unset.llmFallbackModel).toBeUndefined();
    expect(unset.llmTimeoutMs).toBe(4000);
    expect(unset.llmPrimaryTimeoutMs).toBe(2500);
    expect(parseRuntimeConfig({ LLM_PRIMARY_TIMEOUT_MS: "1800" }).llmPrimaryTimeoutMs).toBe(1800);
    expect(parseRuntimeConfig({ LLM_PRIMARY_TIMEOUT_MS: "0" }).llmPrimaryTimeoutMs).toBe(2500);

    const missingKey = parseRuntimeConfig({
      LLM_PROVIDER: "gemini",
      LLM_MODEL: WORKERS_AI_DEFAULT_MODEL,
    });
    expect(missingKey.llmProvider).toBe("workers-ai");
    expect(missingKey.llmModel).toBe(WORKERS_AI_DEFAULT_MODEL);
    expect(JSON.stringify(missingKey)).not.toContain("test-gemini-key");

    const gemini = parseRuntimeConfig({
      LLM_PROVIDER: "gemini",
      GEMINI_API_KEY: "test-gemini-key",
      LLM_MODEL: WORKERS_AI_DEFAULT_MODEL,
    });
    expect(gemini.llmProvider).toBe("gemini");
    expect(gemini.llmModel).toBe(GEMINI_DEFAULT_MODEL);
    expect(gemini.llmFallbackModel).toBe(WORKERS_AI_DEFAULT_MODEL);

    const named = parseRuntimeConfig({
      LLM_PROVIDER: "Gemini",
      GEMINI_API_KEY: "test-gemini-key",
      LLM_MODEL: "gemini-2.5-flash-lite",
    });
    expect(named.llmModel).toBe("gemini-2.5-flash-lite");
    expect(named.llmFallbackModel).toBe(WORKERS_AI_DEFAULT_MODEL);

    const groq = parseRuntimeConfig({
      LLM_PROVIDER: "groq",
      LLM_BASE_URL: "https://api.groq.com/openai/v1",
      LLM_API_KEY: "test-groq-key",
      LLM_MODEL: "llama-3.3-70b-versatile",
    });
    expect(groq.llmProvider).toBe("openai-compat");
    expect(groq.llmModel).toBe("llama-3.3-70b-versatile");
    expect(groq.llmFallbackModel).toBe(WORKERS_AI_DEFAULT_MODEL);

    const groqDefault = parseRuntimeConfig({
      LLM_PROVIDER: "openai-compat",
      LLM_BASE_URL: "https://api.groq.com/openai/v1",
      LLM_API_KEY: "test-groq-key",
      LLM_MODEL: WORKERS_AI_DEFAULT_MODEL,
    });
    expect(groqDefault.llmModel).toBe(OPENAI_COMPAT_DEFAULT_MODEL);
    expect(JSON.stringify(groqDefault)).not.toContain("test-groq-key");
  });

  it("exposes provider, model, and fallback on /health", async () => {
    const res = await handleWorkerFetch(new Request("https://phoneaway.example/health"), {
      telephony: {} as TelephonyAdapter,
      store: { isRecordingEnabled: () => false } as CallStore,
      config: parseRuntimeConfig({
        LLM_PROVIDER: "gemini",
        GEMINI_API_KEY: "test-gemini-key",
        LLM_MODEL: WORKERS_AI_DEFAULT_MODEL,
      }),
      streamTokenSecret: "s",
      callerHashSalt: "c",
      forwardToCallSession: async () => new Response("ok"),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      service: "phoneAway",
      status: "ok",
      llmProvider: "gemini",
      llmModel: GEMINI_DEFAULT_MODEL,
      llmFallbackModel: WORKERS_AI_DEFAULT_MODEL,
    });
  });

  it("parses Gemini function calls and falls back on 429 or timeout", async () => {
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("generateContent")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "Adding that." },
                    { functionCall: { name: "add_item", args: { item: "smash burger", qty: "1" } } },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("nope", { status: 500 });
    }) as typeof fetch;

    try {
      const gemini = new GeminiLlmAdapter("test-gemini-key");
      const ok = await gemini.respond([{ role: "user", content: "smash burger" }], addItemTool, {
        model: "gemini-3.1-flash-lite",
        timeoutMs: 1000,
      });
      expect(ok.provider).toBe("gemini");
      expect(ok.text).toContain("Adding");
      expect(ok.toolCalls[0]?.name).toBe("add_item");
      expect(ok.toolCalls[0]?.arguments["item"]).toBe("smash burger");
      expect(ok.toolCalls[0]?.arguments["qty"]).toBe(1);
      expect(ok.usage.inputTokens).toBe(40);
      expect(calls[0]).toContain("gemini-3.1-flash-lite:generateContent");
      expect(calls[0]).not.toContain("test-gemini-key");
    } finally {
      globalThis.fetch = original;
    }

    const models: string[] = [];
    const ai: WorkersAiRunner = {
      async run(model) {
        models.push(model);
        return { response: "Got the smash burger.", usage: { prompt_tokens: 10, completion_tokens: 4 } };
      },
    };
    globalThis.fetch = vi.fn(async () => new Response("busy", { status: 429 })) as typeof fetch;
    try {
      const adapter = createConfiguredLlmAdapter(
        {
          LLM_PROVIDER: "gemini",
          GEMINI_API_KEY: "test-gemini-key",
          LLM_MODEL: "gemini-2.5-flash-lite",
          LLM_FALLBACK_MODEL: WORKERS_AI_DEFAULT_MODEL,
          LLM_PRIMARY_TIMEOUT_MS: "500",
        },
        ai
      );
      const fellBack = await adapter.respond([{ role: "user", content: "hello" }], [], {
        model: "ignored",
        restaurantId: "rest-1",
        callId: "call-1",
      });
      expect(fellBack.fallbackUsed).toBe(true);
      expect(fellBack.provider).toBe("workers-ai");
      expect(fellBack.text).toContain("smash burger");
      expect(models).toEqual([WORKERS_AI_DEFAULT_MODEL]);
    } finally {
      globalThis.fetch = original;
    }

    globalThis.fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    ) as typeof fetch;
    try {
      const adapter = createConfiguredLlmAdapter(
        { LLM_PROVIDER: "gemini", GEMINI_API_KEY: "test-gemini-key", LLM_PRIMARY_TIMEOUT_MS: "30" },
        ai
      );
      const fellBack = await adapter.respond([{ role: "user", content: "hello" }], [], { model: "gemini-3.1-flash-lite" });
      expect(fellBack.fallbackUsed).toBe(true);
      expect(models).toHaveLength(2);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not fall back on a Gemini 400, and parses OpenAI-compatible tool calls", async () => {
    const original = globalThis.fetch;
    const ai: WorkersAiRunner = { async run() { throw new Error("should not run"); } };
    globalThis.fetch = vi.fn(async () => new Response("bad schema", { status: 400 })) as typeof fetch;
    try {
      const adapter = createConfiguredLlmAdapter(
        { LLM_PROVIDER: "gemini", GEMINI_API_KEY: "test-gemini-key" },
        ai
      );
      await expect(
        adapter.respond([{ role: "user", content: "hello" }], [], { model: GEMINI_DEFAULT_MODEL })
      ).rejects.toBeInstanceOf(LlmHttpError);
    } finally {
      globalThis.fetch = original;
    }

    let seenUrl = "";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      const body = JSON.parse(String(init?.body)) as { model?: string };
      expect(body.model).toBe("llama-3.3-70b-versatile");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "add_item", arguments: "{\"item\":\"wings\"}" } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      const openai = new OpenAiCompatLlmAdapter("https://api.groq.com/openai/v1", "test-groq-key");
      const res = await openai.respond([{ role: "user", content: "wings" }], addItemTool, {
        model: "llama-3.3-70b-versatile",
      });
      expect(seenUrl).toBe("https://api.groq.com/openai/v1/chat/completions");
      expect(res.toolCalls[0]?.arguments["item"]).toBe("wings");
      expect(res.provider).toBe("openai-compat");

      const doubled = new OpenAiCompatLlmAdapter("https://example.test/v1/chat/completions/", "test-groq-key");
      await doubled.respond([{ role: "user", content: "wings" }], [], { model: "llama-3.3-70b-versatile" });
      expect(seenUrl).toBe("https://example.test/v1/chat/completions");
    } finally {
      globalThis.fetch = original;
    }
  });
});
