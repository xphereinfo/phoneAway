import { describe, expect, it } from "vitest";
import {
  extractToolCallsFromText,
  sanitizeSpokenReply,
  UNPARSEABLE_TOOL_FALLBACK_SPEECH,
} from "../src/adapters/tool-call-parser.js";
import { WorkersAiLlmAdapter } from "../src/adapters/workers-ai-llm.js";
import { ORDER_TOOL_DEFINITIONS } from "../src/ordering/tools.js";

describe("Text-embedded tool-call JSON parser and speech guard", () => {
  it("parses exact tool-call JSON strings seen on live Llama calls (search_menu, add_item, get_cart, read_back, set_pickup_time, transfer)", () => {
    const exactExamples: Array<{
      raw: string;
      expectedName: string;
      expectedArgs: Record<string, unknown>;
    }> = [
      {
        raw: '{"type": "function", "function": {"name": "search_menu", "parameters": {"query": "Sandwiches & Wraps"}}}',
        expectedName: "search_menu",
        expectedArgs: { query: "Sandwiches & Wraps" },
      },
      {
        raw: '{"type": "function", "function": {"name": "add_item", "parameters": {"item": "Wood-Fired Margherita Pizza", "size": "Small", "qty": 1}}}',
        expectedName: "add_item",
        expectedArgs: { item: "Wood-Fired Margherita Pizza", size: "Small", qty: 1 },
      },
      {
        raw: '{"type": "function", "function": {"name": "get_cart", "parameters": {}}}',
        expectedName: "get_cart",
        expectedArgs: {},
      },
      {
        raw: '{"type": "function", "function": {"name": "read_back", "parameters": {}}}',
        expectedName: "read_back",
        expectedArgs: {},
      },
      {
        raw: '{"type": "function", "function": {"name": "set_pickup_time", "parameters": {"mode": "scheduled", "local_date": "2026-12-10", "local_time": "12:00"}}}',
        expectedName: "set_pickup_time",
        expectedArgs: { mode: "scheduled", local_date: "2026-12-10", local_time: "12:00" },
      },
      {
        raw: '{"type": "function", "function": {"name": "transfer", "parameters": {"reason": "caller_requested_human"}}}',
        expectedName: "transfer",
        expectedArgs: { reason: "caller_requested_human" },
      },
    ];

    for (const ex of exactExamples) {
      const parsed = extractToolCallsFromText(ex.raw);
      expect(parsed.toolCalls.length, ex.expectedName).toBe(1);
      expect(parsed.toolCalls[0]!.name).toBe(ex.expectedName);
      expect(parsed.toolCalls[0]!.arguments).toEqual(ex.expectedArgs);
      expect(parsed.remainingText).toBe("");
      expect(parsed.hadUnparseableToolJson).toBe(false);
    }
  });

  it("parses tool calls inside markdown code fences, arrays, and multiple concatenated objects", () => {
    const fenced = [
      "```json",
      '{"type": "function", "function": {"name": "search_menu", "parameters": {"query": "Sandwiches & Wraps"}}}',
      "```",
    ].join("\n");
    const fencedRes = extractToolCallsFromText(fenced);
    expect(fencedRes.toolCalls.length).toBe(1);
    expect(fencedRes.toolCalls[0]!.name).toBe("search_menu");
    expect(fencedRes.toolCalls[0]!.arguments).toEqual({ query: "Sandwiches & Wraps" });
    expect(fencedRes.remainingText).toBe("");

    const multi =
      '{"type": "function", "function": {"name": "set_name", "parameters": {"first_name": "Maya"}}}\n' +
      '{"type": "function", "function": {"name": "read_back", "parameters": {}}}';
    const multiRes = extractToolCallsFromText(multi);
    expect(multiRes.toolCalls.map((t) => t.name)).toEqual(["set_name", "read_back"]);
    expect(multiRes.remainingText).toBe("");
  });

  it("flags unparseable/truncated tool-call JSON and never allows sanitizeSpokenReply to speak it", () => {
    const truncated =
      '{"type": "function", "function": {"name": "add_item", "parameters": {"item": "Sandwiches';
    const extracted = extractToolCallsFromText(truncated);
    expect(extracted.toolCalls).toEqual([]);
    expect(extracted.hadUnparseableToolJson).toBe(true);
    expect(extracted.remainingText).toBe("");

    const sanitized = sanitizeSpokenReply(truncated);
    expect(sanitized.wasFallback).toBe(true);
    expect(sanitized.text).toBe(UNPARSEABLE_TOOL_FALLBACK_SPEECH);
    expect(sanitized.text).not.toContain("{");
    expect(sanitized.text).not.toContain("function");
  });

  it("recovers text-emitted tool calls in WorkersAiLlmAdapter and preserves assistant tool_calls in outbound messages", async () => {
    const capturedInputs: Array<Record<string, unknown>> = [];
    const adapter = new WorkersAiLlmAdapter({
      async run(_model, input) {
        capturedInputs.push(input as Record<string, unknown>);
        return {
          response:
            '{"type": "function", "function": {"name": "search_menu", "parameters": {"query": "Sandwiches & Wraps"}}}',
          usage: { prompt_tokens: 400, completion_tokens: 28 },
        };
      },
    });

    const res = await adapter.respond(
      [
        { role: "system", content: "You are helpful." },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc_prev", name: "get_cart", arguments: {} }],
        },
        { role: "tool", toolCallId: "tc_prev", content: '{"ok":true}' },
        { role: "user", content: "What sandwiches do you have?" },
      ],
      ORDER_TOOL_DEFINITIONS,
      { model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }
    );

    expect(res.text).toBe("");
    expect(res.toolCalls.length).toBe(1);
    expect(res.toolCalls[0]!.name).toBe("search_menu");
    expect(res.toolCalls[0]!.arguments).toEqual({ query: "Sandwiches & Wraps" });

    // Verify outbound assistant message retained structured tool_calls
    const sentMessages = capturedInputs[0]!["messages"] as Array<Record<string, unknown>>;
    expect(sentMessages[1]!["role"]).toBe("assistant");
    expect(Array.isArray(sentMessages[1]!["tool_calls"])).toBe(true);
  });
});
