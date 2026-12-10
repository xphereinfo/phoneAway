import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import {
  normalizeToolArguments,
  WorkersAiLlmAdapter,
} from "../src/adapters/workers-ai-llm.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { buildMenuQaSystemPrompt } from "../src/menu/menu-search.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { ORDER_TOOL_DEFINITIONS } from "../src/ordering/tools.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

const TEST_RESTAURANT: Restaurant = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Cedar & Spice Kitchen",
  status: "test",
  timezone: "America/New_York",
  taxRateBps: 600,
  prepMinutes: 20,
  hours: {
    sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
    mon: [],
    tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
    sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  },
  holidayHours: null,
  transferE164: "+14105550999",
  maxOrderCents: 25000,
  tapawayTenantId: null,
  tapawayLocationId: null,
  createdAt: "2026-12-09T12:00:00Z",
};

class MockFlux implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  sendAudio(): void {}
  onEvent(l: SttEventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e: SttEvent): void {
    for (const l of this.listeners) l(e);
  }
  getAudioSeconds(): number {
    return 10;
  }
  async close(): Promise<void> {}
}

async function createCallHarness(opts: {
  llm: LlmAdapter;
  startClockIso?: string;
  audioBytesPerSpeak?: number;
  closeMarkGraceMs?: number;
  fillerDelayMs?: number;
  greetingAudioCache?: Map<string, Uint8Array>;
}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_DEC10_${callId.slice(0, 8)}`;
  let clockMs = Date.parse(opts.startClockIso ?? "2026-12-10T18:00:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_DEC10",
    mode: "test",
    publishedE164: null,
    activeFrom: new Date(clockMs).toISOString(),
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId,
    fromHash: "hash_dec10",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: new Date(clockMs).toISOString(),
    answeredAt: new Date(clockMs).toISOString(),
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ttsModel: "@cf/deepgram/aura-2-en",
    voice: "helena",
    configVersion: "v0.1-phase2",
    latencyP50Ms: null,
    latencyP95Ms: null,
    bargeIns: 0,
    falseBargeIns: 0,
    neuronsUsed: 0,
    estCostMicrousd: 0,
    recordingR2Key: null,
    retentionUntil: null,
    evalConsent: false,
    createdAt: new Date(clockMs).toISOString(),
  });

  const flux = new MockFlux();
  const spokenCalls: Array<{ text: string; voice: string }> = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  let closedReason: string | null = null;
  const secret = "dec10-stream-secret";

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_dec10" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts: {
        name: "mock-tts",
        async speak(text, o) {
          spokenCalls.push({ text, voice: o.voice });
          const len = opts.audioBytesPerSpeak ?? 160;
          return {
            audio: new Uint8Array(len).fill(0x7f),
            characters: text.length,
            firstAudioMs: 25,
            model: o.model,
            voice: o.voice,
          };
        },
      },
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      streamTokenSecret: secret,
      closeMarkGraceMs: opts.closeMarkGraceMs ?? 200,
      fillerDelayMs: opts.fillerDelayMs ?? 2000,
      greetingAudioCache: opts.greetingAudioCache,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send: (raw) => {
      sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
    },
    close: (_code, reason) => {
      closedReason = reason ?? "closed";
    },
  });

  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 60, clockMs);
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_DEC10",
      start: { streamSid: "MZ_DEC10", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_DEC10", mark: { name: "greeting:0:end" } })
  );

  const say = (text: string) => {
    clockMs += 1000;
    flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
  };

  const echoMark = async (name?: string) => {
    const targetName =
      name ??
      (() => {
        const marks = sentFrames.filter((f) => f["event"] === "mark");
        const last = marks[marks.length - 1];
        return String((last?.["mark"] as Record<string, unknown> | undefined)?.["name"] ?? "");
      })();
    if (targetName) {
      await core.handleRawStreamMessage(
        JSON.stringify({ event: "mark", streamSid: "MZ_DEC10", mark: { name: targetName } })
      );
    }
    return targetName;
  };

  return {
    callId,
    core,
    store,
    menu,
    flux,
    spokenCalls,
    sentFrames,
    say,
    echoMark,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    getClockMs: () => clockMs,
    getClosedReason: () => closedReason,
  };
}

describe("Dec 10 live test call fixes (Fixes 1–6)", () => {
  it("Fix 1: parses each tool call once when Workers AI populates both choices[0].message.tool_calls and top-level tool_calls", async () => {
    const aiRequests: Array<Record<string, unknown>> = [];
    let aiCallIndex = 0;

    const adapter = new WorkersAiLlmAdapter({
      async run(_model, input) {
        aiRequests.push(input as Record<string, unknown>);
        aiCallIndex++;

        // Enforce real Workers AI Llama 3.3 constraint: reject any assistant message with >1 tool_calls!
        const msgs = (input["messages"] ?? []) as Array<Record<string, unknown>>;
        for (const m of msgs) {
          if (m["role"] === "assistant" && Array.isArray(m["tool_calls"]) && m["tool_calls"].length > 1) {
            throw new Error("400 This model only supports single tool-calls at once!");
          }
        }

        if (aiCallIndex === 1) {
          // Real Workers AI shape that duplicated tool calls on Dec 10 calls
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "chatcmpl-tool-abc123",
                      type: "function",
                      function: {
                        name: "search_menu",
                        arguments: JSON.stringify({ query: "burger" }),
                      },
                    },
                  ],
                },
              },
            ],
            tool_calls: [
              {
                name: "search_menu",
                arguments: { query: "burger" },
              },
            ],
            usage: { prompt_tokens: 450, completion_tokens: 20 },
          };
        }

        // Round 2: receives the single tool result and speaks the reply
        const hasToolResult = msgs.some(
          (m) => m["role"] === "tool" && m["tool_call_id"] === "chatcmpl-tool-abc123"
        );
        expect(hasToolResult).toBe(true);
        return {
          choices: [
            {
              message: {
                role: "assistant",
                content: "We have the Smokehouse BBQ Bacon Burger and the Double Smash Burger. Which sounds good?",
              },
            },
          ],
          usage: { prompt_tokens: 520, completion_tokens: 18 },
        };
      },
    });

    // Direct adapter check
    const direct = await adapter.respond(
      [{ role: "user", content: "What burgers do you have?" }],
      ORDER_TOOL_DEFINITIONS,
      { model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }
    );
    expect(direct.toolCalls.length).toBe(1);
    expect(direct.toolCalls[0]!.id).toBe("chatcmpl-tool-abc123");
    expect(direct.toolCalls[0]!.name).toBe("search_menu");

    // End-to-end through CallSessionCore: tool runs ONCE, round 2 receives tool result, model speaks reply
    aiCallIndex = 0;
    aiRequests.length = 0;
    const h = await createCallHarness({ llm: adapter });
    h.say("What burgers do you have?");
    await h.core.flushPendingTurns();

    expect(aiCallIndex).toBe(2);
    expect(
      h.spokenCalls.some((s) => s.text.includes("Smokehouse BBQ Bacon Burger") && s.text.includes("Double Smash Burger"))
    ).toBe(true);

    // Stored turn tool_calls must only contain 1 search_menu call (never duplicated!)
    const detail = await h.store.getCallTranscriptDetail(h.callId);
    const agentTurn = detail?.turns.find((t) => t.speaker === "agent" && t.toolCalls && t.toolCalls.length > 0);
    expect(agentTurn?.toolCalls?.length).toBe(1);
    expect((agentTurn?.toolCalls?.[0] as Record<string, unknown> | undefined)?.["id"]).toBe("chatcmpl-tool-abc123");

    h.store.close();
  });

  it("Fix 2: speaks tool errors naturally (closed hours, missing name, missing modifier) and never answers failed tools with 'Got it. What else can I help you with?'", async () => {
    // Call at 4:41 AM ET (09:41 UTC on Thu Dec 10) when restaurant is closed (opens 11 AM)
    let callerTurn = 0;
    const h = await createCallHarness({
      startClockIso: "2026-12-10T09:41:00.000Z",
      llm: {
        name: "failing-followup-llm",
        async respond(msgs, _tools, o) {
          // If this is the post-tool round (including its retry), throw so buildToolFallbackSpeech runs!
          if (msgs[msgs.length - 1]?.role === "tool") {
            throw new Error("Simulated round-2 LLM error");
          }
          callerTurn++;
          if (callerTurn === 1) {
            return {
              text: "",
              toolCalls: [{ id: "m1", name: "add_item", arguments: { item: "Smokehouse BBQ Bacon Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (callerTurn === 2) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "m2",
                  name: "add_item",
                  arguments: {
                    item: "Smokehouse BBQ Bacon Burger",
                    modifiers: ["Medium", "Sea Salt Fries"],
                  },
                },
                { id: "m3", name: "confirm_order", arguments: { caller_confirmed: true } },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          return {
            text: "",
            toolCalls: [
              { id: "m4", name: "set_name", arguments: { first_name: "Mahmudul" } },
              { id: "m5", name: "read_back", arguments: {} },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    // 1. Missing required modifier -> natural question, NOT robotic "please choose a Cook Temperature"
    h.say("Can I get a Smokehouse BBQ Bacon Burger?");
    await h.core.flushPendingTurns();
    const afterModErr = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterModErr.toLowerCase()).toContain("medium rare");
    expect(afterModErr.toLowerCase()).toContain("well done");
    expect(afterModErr).not.toContain("please choose a Cook Temperature");
    expect(afterModErr).not.toContain("Got it. What else");

    // 2. confirm_order missing name -> asks for name, NEVER "Got it..."
    h.say("Medium with fries, confirm it.");
    await h.core.flushPendingTurns();
    const afterNameErr = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterNameErr).toContain("What name should I put the order under?");
    expect(afterNameErr).not.toContain("Got it. What else");

    // 3. read_back while closed -> tells caller opening time & asks pickup time, NEVER "Got it..."
    h.say("My name is Mahmudul.");
    await h.core.flushPendingTurns();
    const afterClosedErr = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterClosedErr).toContain("11 AM");
    expect(afterClosedErr.toLowerCase()).toContain("what time");
    expect(afterClosedErr).not.toContain("Got it. What else");

    h.store.close();
  });

  it("Fix 3: includes ordering flow in system prompt and refuses end_call on unconfirmed drafts unless caller explicitly cancels or hangs up", async () => {
    const menu = JSON.parse(
      await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
    ) as MenuSnapshotV1;

    // Verify ordering flow steps are present in buildMenuQaSystemPrompt
    const { systemPrompt } = buildMenuQaSystemPrompt(TEST_RESTAURANT, menu, "I want a burger");
    expect(systemPrompt).toContain("Ordering steps:");
    expect(systemPrompt).toContain("set_name");
    expect(systemPrompt).toContain("set_pickup_time");
    expect(systemPrompt).toContain("read_back");
    expect(systemPrompt).toContain("confirm_order");
    expect(systemPrompt).toContain("end_call");

    let step = 0;
    const h = await createCallHarness({
      llm: {
        name: "premature-hangup-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "p1", name: "add_item", arguments: { item: "margherita pizza", size: "small" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 2) {
            return { text: "Added a small Margherita pizza. Anything else?", toolCalls: [], model: o.model, usage: { inputTokens: 200, outputTokens: 12 } };
          }
          if (step === 3) {
            // Caller said "Nothing." -> model wrongly tries to call end_call while order is still a draft!
            return {
              text: "",
              toolCalls: [{ id: "p2", name: "end_call", arguments: { reason: "completed order" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 12 },
            };
          }
          if (step === 4) {
            return {
              text: "Before we finish, your order isn't confirmed yet — would you like to confirm it? What name should I put it under?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 22 },
            };
          }
          // Caller explicitly cancels and says goodbye -> end_call IS allowed now
          if (step === 5) {
            return {
              text: "",
              toolCalls: [{ id: "p3", name: "end_call", arguments: { reason: "caller_cancelled" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 12 },
            };
          }
          return {
            text: "No problem, I cancelled that. Have a great day!",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 12 },
          };
        },
      },
    });

    h.say("Small margherita pizza please.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(1);

    // Caller says "Nothing." -> end_call MUST be refused and socket stays open!
    h.say("Nothing.");
    await h.core.flushPendingTurns();
    expect(h.getClosedReason()).toBeNull();
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase()).toContain("confirm");

    // Caller explicitly asks to cancel and hang up -> end_call succeeds and closes after mark!
    h.say("Actually cancel my order, goodbye.");
    await new Promise((r) => setTimeout(r, 30));
    await h.echoMark();
    await h.core.flushPendingTurns();
    expect(h.getClosedReason()).toBe("end_call");

    h.store.close();
  });

  it("Fix 4: waits for Twilio mark before closing on transfer (and falls back cleanly after timeout)", async () => {
    const h = await createCallHarness({
      audioBytesPerSpeak: 16000, // 2 s audio
      closeMarkGraceMs: 3000,
      llm: {
        name: "noop-llm",
        async respond(_msgs, _tools, o) {
          return { text: "Okay.", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 5 } };
        },
      },
    });

    // Human transfer request -> queues transfer announcement -> MUST wait for Twilio mark!
    h.say("Let me speak to a manager please.");
    await new Promise((r) => setTimeout(r, 40));
    expect(h.getClosedReason()).toBeNull();
    expect(h.core.getOutcome()).toBe("transfer");

    // Echoing Twilio's `:end` mark releases the socket close immediately
    await h.echoMark();
    await h.core.flushPendingTurns();
    expect(h.getClosedReason()).toBe("transfer");

    h.store.close();
  });

  it("Fix 5: keeps discussed menu items, cart, pending item, and tool results in memory (5:53 burger case) and coerces string args without silent defaults (4:41 smash burger case)", async () => {
    // 1. String tool argument normalization check
    expect(
      normalizeToolArguments({
        item: "Double Smash Burger",
        size: "null",
        qty: "2",
        use_defaults: "false",
        confirmed_large_qty: "true",
        note: "undefined",
        modifiers: '["Crispy Onion Rings", "null"]',
      })
    ).toEqual({
      item: "Double Smash Burger",
      size: null,
      qty: 2,
      use_defaults: false,
      confirmed_large_qty: true,
      note: null,
      modifiers: ["Crispy Onion Rings"],
    });

    // 2. Replay the 5:53 Smokehouse BBQ Bacon Burger + "I want it in medium" case AND 4:41 Double Smash Burger + onion rings case
    const capturedTurn2Messages: LlmMessage[] = [];
    let step = 0;

    const h = await createCallHarness({
      llm: {
        name: "burger-memory-llm",
        async respond(msgs, _tools, o) {
          step++;
          if (step === 1) {
            // Turn 1: Caller asks for Smokehouse BBQ Bacon Burger without cook temp or side
            return {
              text: "",
              toolCalls: [
                {
                  id: "b1",
                  name: "add_item",
                  arguments: {
                    item: "Smokehouse BBQ Bacon Burger",
                    size: "null",
                    qty: "1",
                    use_defaults: "false",
                    note: "null",
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 300, outputTokens: 25 },
            };
          }
          if (step === 2) {
            return {
              text: "How would you like the Smokehouse BBQ Bacon Burger cooked: medium rare, medium, medium well, or well done?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 320, outputTokens: 20 },
            };
          }
          if (step === 3) {
            // Turn 2: Caller says ONLY "I want it in medium"
            capturedTurn2Messages.push(...msgs);
            // Verify prompt still remembers Smokehouse BBQ Bacon Burger + pending choice + prior tool result!
            return {
              text: "",
              toolCalls: [
                {
                  id: "b2",
                  name: "add_item",
                  arguments: {
                    item: "Smokehouse BBQ Bacon Burger",
                    modifiers: ["Medium"],
                    use_defaults: "true", // MUST be ignored: side is still missing!
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 340, outputTokens: 25 },
            };
          }
          if (step === 4) {
            return {
              text: "And what side would you like with the Smokehouse BBQ Bacon Burger: sea salt fries, sweet potato fries, apple cider slaw, house side salad, or crispy onion rings?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 360, outputTokens: 24 },
            };
          }
          if (step === 5) {
            // Turn 3: Caller says "Fries please, and also a Double Smash Burger with onion rings."
            return {
              text: "",
              toolCalls: [
                {
                  id: "b3",
                  name: "add_item",
                  arguments: {
                    item: "Smokehouse BBQ Bacon Burger",
                    modifiers: ["Medium", "fries"],
                  },
                },
                {
                  id: "b4",
                  name: "add_item",
                  arguments: {
                    item: "Double Smash Burger",
                    modifiers: ["onion rings"],
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 380, outputTokens: 30 },
            };
          }
          return {
            text: "Got it — a Smokehouse BBQ Bacon Burger cooked medium with sea salt fries, and a Double Smash Burger with crispy onion rings. Anything else?",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 400, outputTokens: 25 },
          };
        },
      },
    });

    h.say("I want a Smokehouse BBQ Bacon Burger.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(0);
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Smokehouse BBQ Bacon Burger");

    // Turn 2: "I want it in medium" -> MUST keep Smokehouse BBQ Bacon Burger in context and NOT add a different burger or silently apply default side!
    h.say("I want it in medium.");
    await h.core.flushPendingTurns();

    const turn2SystemPrompt = capturedTurn2Messages.find((m) => m.role === "system")?.content ?? "";
    expect(turn2SystemPrompt).toContain("Smokehouse BBQ Bacon Burger");
    expect(turn2SystemPrompt).toContain("PENDING ITEM AWAITING CHOICE: Smokehouse BBQ Bacon Burger");
    expect(turn2SystemPrompt).toContain("Cook Temperature");
    // Prior tool call & tool result must be preserved in history!
    expect(capturedTurn2Messages.some((m) => m.role === "tool" && m.content.includes("MISSING_REQUIRED_MODIFIER"))).toBe(true);
    // Still NOT added to cart because Choice of Side is missing (use_defaults: "true" ignored!)
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(0);

    // Turn 3: Caller gives side + Double Smash Burger with onion rings -> exact items and modifiers recorded!
    h.say("Fries please, and a Double Smash Burger with onion rings.");
    await h.core.flushPendingTurns();

    const cartItems = h.core.getOrderTools()!.getCart().items;
    expect(cartItems.length).toBe(2);
    expect(cartItems[0]!.nameCopy).toBe("Smokehouse BBQ Bacon Burger");
    expect(cartItems[0]!.modifiers.map((m) => m.nameCopy)).toEqual(["Medium", "Sea Salt Fries"]);
    expect(cartItems[1]!.nameCopy).toBe("Double Smash Burger");
    expect(cartItems[1]!.modifiers.map((m) => m.nameCopy)).toEqual(["Crispy Onion Rings"]);

    h.store.close();
  });

  it("Fix 6: synthesizes full read-back in one TTS request, caches greeting audio in memory, and prevents false 'Are you still there?' during caller speech or stale filler marks", async () => {
    const sharedGreetingCache = new Map<string, Uint8Array>();

    let releaseLlm!: () => void;
    let callStep = 0;

    const h1 = await createCallHarness({
      greetingAudioCache: sharedGreetingCache,
      fillerDelayMs: 25,
      llm: {
        name: "voice-and-silence-llm",
        async respond(_msgs, _tools, o) {
          callStep++;
          if (callStep === 1) {
            await new Promise<void>((r) => {
              releaseLlm = r;
            });
            return {
              text: "",
              toolCalls: [
                { id: "r1", name: "add_item", arguments: { item: "margherita pizza", size: "small" } },
                { id: "r2", name: "set_name", arguments: { first_name: "Mahmudul" } },
                { id: "r3", name: "read_back", arguments: {} },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          return { text: "Sure thing.", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 5 } };
        },
      },
    });

    // Greeting was synthesized once and cached in sharedGreetingCache
    expect(sharedGreetingCache.size).toBe(1);
    expect(h1.spokenCalls.length).toBe(1);

    // 1. Caller starts speaking and sends interim updates over 8 seconds (no turnEnd yet) -> MUST NOT play "Are you still there?"
    h1.flux.emit({ type: "turnStart", timestampMs: h1.getClockMs() });
    h1.advanceMs(4000);
    h1.flux.emit({ type: "interim", text: "I want a small margherita pizza", timestampMs: h1.getClockMs() });
    h1.advanceMs(4000);
    expect(await h1.core.checkSilenceTimeout()).toBe("none");

    // 2. Caller finishes turn -> filler plays after 25ms -> then LLM finishes and queues read-back in ONE TTS call!
    const speaksBeforeTurn = h1.spokenCalls.length;
    h1.say("Small margherita pizza for Mahmudul.");
    await new Promise((r) => setTimeout(r, 45)); // lets filler fire
    releaseLlm();
    await h1.core.flushPendingTurns();

    // Verify filler was 1 speak call and the entire multi-sentence read-back was ONE single TTS call!
    const newSpeaks = h1.spokenCalls.slice(speaksBeforeTurn);
    expect(newSpeaks.length).toBe(2); // [filler, full read-back]
    expect(newSpeaks[1]!.text).toContain("Okay, let me read that back for Mahmudul");
    expect(newSpeaks[1]!.text).toContain("Does everything sound right?");

    // 3. Stale `filler:...:end` mark arrives AFTER the read-back was queued -> MUST NOT clear isSpeaking or trigger "Are you still there?"!
    const fillerMark = h1.sentFrames
      .filter((f) => f["event"] === "mark")
      .map((f) => String((f["mark"] as Record<string, unknown>)["name"]))
      .find((name) => name.startsWith("filler:"));
    expect(fillerMark).toBeTruthy();

    await h1.echoMark(fillerMark);
    h1.advanceMs(10_000);
    expect(await h1.core.checkSilenceTimeout()).toBe("none");

    // 4. Only after the ACTUAL latest read-back `:end` mark arrives does the 6s silence clock start
    await h1.echoMark();
    h1.advanceMs(5_000);
    expect(await h1.core.checkSilenceTimeout()).toBe("none");
    h1.advanceMs(1_000);
    expect(await h1.core.checkSilenceTimeout()).toBe("prompted");

    // 5. Second call reuses sharedGreetingCache -> 0 greeting TTS calls!
    const h2 = await createCallHarness({
      greetingAudioCache: sharedGreetingCache,
      llm: {
        name: "noop",
        async respond(_m, _t, o) {
          return { text: "Hi.", toolCalls: [], model: o.model, usage: { inputTokens: 10, outputTokens: 2 } };
        },
      },
    });
    expect(h2.spokenCalls.length).toBe(0);

    h1.store.close();
    h2.store.close();
  });
});
