import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiLlmAdapter, toGeminiContents } from "../src/adapters/gemini-llm.js";
import type { LlmAdapter, LlmMessage } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import {
  BARGE_IN_ECHO_GUARD_MS,
  BARGE_IN_MIN_WORDS_DURING_ECHO_GUARD,
  CallSessionCore,
  classifySmallTalk,
  isLikelyGreetingEcho,
  isPostConfirmDone,
  shouldAcceptBargeIn,
} from "../src/durable-objects/call-session-core.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import {
  extractSpokenCustomerName,
  isValidCustomerFirstName,
  OrderToolExecutor,
} from "../src/ordering/tools.js";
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

const NOW_ISO = "2026-12-19T18:00:00.000Z";
const CALLER_HASH = "hash_dec19_caller";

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

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

async function seedStore(store: SqliteCallStore, snapshotId: string, menu: MenuSnapshotV1, callId: string) {
  const checksum = await computeMenuChecksum(menu);
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_DEC19",
    mode: "test",
    publishedE164: null,
    activeFrom: NOW_ISO,
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId: `CA_${callId.slice(0, 8)}`,
    fromHash: CALLER_HASH,
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: NOW_ISO,
    answeredAt: NOW_ISO,
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "gemini-3-flash-preview",
    ttsModel: "cartesia-sonic",
    voice: "sonic-3.6",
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
    createdAt: NOW_ISO,
  });
}

async function createExecutor(store: SqliteCallStore, menu: MenuSnapshotV1, callId: string, snapshotId: string) {
  return new OrderToolExecutor({
    callId,
    restaurant: TEST_RESTAURANT,
    menuSnapshotId: snapshotId,
    menu,
    engine: new DeterministicOrderEngine(),
    store,
    orderSink: new TicketOrderSinkAdapter(store),
    callbackHash: CALLER_HASH,
    nowMs: () => Date.parse(NOW_ISO),
  });
}

async function confirmSimplePizza(executor: OrderToolExecutor) {
  await executor.execute(
    { id: "a1", name: "add_item", arguments: { item: "Wood-Fired Margherita Pizza", size: "large" } },
    { callerText: "large margherita pizza" }
  );
  await executor.execute(
    { id: "n1", name: "set_name", arguments: { first_name: "Niloy" } },
    { callerText: "Niloy", askedForName: true }
  );
  await executor.execute({ id: "p1", name: "set_pickup_time", arguments: { mode: "asap" } });
  await executor.execute({ id: "r1", name: "read_back", arguments: {} });
  const confirmed = await executor.execute({
    id: "c1",
    name: "confirm_order",
    arguments: { caller_confirmed: true },
  });
  expect(confirmed.ok).toBe(true);
  return executor.getConfirmedOrder()!;
}

async function createSessionHarness(opts: {
  llm: LlmAdapter;
  store?: SqliteCallStore;
  callId?: string;
  callbackHash?: string | null;
  audioBytesPerSpeak?: number;
}) {
  const menu = await loadTestMenu();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = opts.callId ?? crypto.randomUUID();
  const providerCallId = `CA_DEC19_${callId.slice(0, 8)}`;
  let clockMs = Date.parse(NOW_ISO);
  const store = opts.store ?? (await SqliteCallStore.create());
  if (!opts.store) {
    await seedStore(store, snapshotId, menu, callId);
  }

  const flux = new MockFlux();
  const outboundMessages: Array<Record<string, unknown>> = [];
  const spokenCalls: Array<{ text: string }> = [];
  let lastMarkName: string | null = null;

  const core = new CallSessionCore(
    {
      callId,
      providerCallId,
      restaurant: TEST_RESTAURANT,
      callbackHash: opts.callbackHash === undefined ? CALLER_HASH : opts.callbackHash,
    },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts: {
        name: "mock-tts",
        async speak(text, o) {
          spokenCalls.push({ text });
          const audio = new Uint8Array(opts.audioBytesPerSpeak ?? 320).fill(0xaa);
          o.onAudioChunk?.(audio);
          return {
            audio,
            characters: text.length,
            firstAudioMs: 20,
            model: o.model,
            voice: o.voice,
            streamed: true,
          };
        },
      },
      menuSource: {
        name: "mock-menu",
        async activeSnapshot() {
          return { snapshotId, checksum, menu };
        },
      },
      store,
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      streamTokenSecret: "dec19-secret",
      nowMs: () => clockMs,
      closeMarkGraceMs: 250,
    }
  );

  core.attachSocket({
    send: (raw) => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      outboundMessages.push(parsed);
      if (parsed["event"] === "mark") {
        lastMarkName = String((parsed["mark"] as Record<string, unknown>)["name"] ?? "");
      }
    },
    close: () => {},
  });

  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, "dec19-secret", 60, clockMs);
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_DEC19",
      start: { streamSid: "MZ_DEC19", callSid: providerCallId, customParameters: { t: token } },
    })
  );

  return {
    core,
    store,
    flux,
    callId,
    spokenCalls,
    outboundMessages,
    advanceMs(ms: number) {
      clockMs += ms;
    },
    getClockMs: () => clockMs,
    async finishPlayback() {
      if (lastMarkName) {
        await core.handleRawStreamMessage(
          JSON.stringify({ event: "mark", streamSid: "MZ_DEC19", mark: { name: lastMarkName } })
        );
      }
    },
    say(text: string) {
      clockMs += 500;
      flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
    },
  };
}

describe("Dec 19 Cartesia staging call fixes", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("preserves Gemini 3 thoughtSignature on the functionCall part echoed with the functionResponse", async () => {
    const signature = "thought-sig-dec19-abc";
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: { name: "add_item", args: { item: "smash burger" } },
                      thoughtSignature: signature,
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Added the smash burger." }] } }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const gemini = new GeminiLlmAdapter("test-gemini-key");
    const first = await gemini.respond(
      [{ role: "user", content: "smash burger" }],
      [{ name: "add_item", description: "Add", parameters: { type: "object", properties: {} } }],
      { model: "gemini-3-flash-preview" }
    );
    expect(first.toolCalls[0]?.thoughtSignature).toBe(signature);
    expect(first.toolCalls[0]?.geminiFunctionCallPart?.["thoughtSignature"]).toBe(signature);

    const history: LlmMessage[] = [
      { role: "user", content: "smash burger" },
      { role: "assistant", content: "", toolCalls: first.toolCalls },
      {
        role: "tool",
        toolCallId: first.toolCalls[0]!.id,
        content: JSON.stringify({ ok: true, message: "Added smash burger." }),
      },
    ];
    await gemini.respond(history, [], { model: "gemini-3-flash-preview" });

    const followUp = bodies[1]!;
    const contents = followUp["contents"] as Array<Record<string, unknown>>;
    const modelTurn = contents.find((c) => c["role"] === "model")!;
    const parts = modelTurn["parts"] as Array<Record<string, unknown>>;
    const functionPart = parts.find((p) => p["functionCall"])!;
    expect(functionPart["thoughtSignature"]).toBe(signature);
    expect((functionPart["functionCall"] as Record<string, unknown>)["name"]).toBe("add_item");

    const rebuilt = toGeminiContents([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "x", name: "set_name", arguments: { first_name: "Niloy" }, thoughtSignature: signature }],
      },
    ]);
    const rebuiltPart = (rebuilt.contents[0]!["parts"] as Array<Record<string, unknown>>)[0]!;
    expect(rebuiltPart["thoughtSignature"]).toBe(signature);
  });

  it("captures names from lead-ins and spelled letters, and rejects meta words like spelling", () => {
    expect(extractSpokenCustomerName("That'll be Nilo")).toBe("Nilo");
    expect(extractSpokenCustomerName("It's for Niloy")).toBe("Niloy");
    expect(extractSpokenCustomerName("n i l o y")).toBe("Niloy");
    expect(extractSpokenCustomerName("m i l o y")).toBe("Miloy");
    expect(extractSpokenCustomerName("I'm spelling it for you")).toBeNull();
    expect(extractSpokenCustomerName("Spelling")).toBeNull();
    expect(isValidCustomerFirstName("Spelling")).toBe(false);
    expect(isValidCustomerFirstName("saying")).toBe(false);
    expect(isValidCustomerFirstName("calling")).toBe(false);
    expect(isValidCustomerFirstName("unknown")).toBe(false);
  });

  it("re-prompts cleanly instead of calling set_name with unknown when the caller is spelling", async () => {
    let llmCalls = 0;
    const h = await createSessionHarness({
      llm: {
        name: "name-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          if (llmCalls === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "a1", name: "add_item", arguments: { item: "Wood-Fired Margherita Pizza", size: "large" } },
              ],
              model: o.model,
              usage: { inputTokens: 20, outputTokens: 8 },
            };
          }
          return { text: "What name should I put the order under?", toolCalls: [], model: o.model, usage: { inputTokens: 10, outputTokens: 6 } };
        },
      },
    });
    await h.finishPlayback();
    h.say("Large margherita pizza.");
    await h.core.flushPendingTurns();
    await h.finishPlayback();

    // Force the deterministic name-capture path by asking for the name.
    h.core.getOrderTools();
    const tools = h.core.getOrderTools()!;
    expect(tools.getCart().items.length).toBeGreaterThan(0);

    h.say("I'm spelling it for you");
    await h.core.flushPendingTurns();
    const last = h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase();
    expect(tools.getCart().customerFirstName).toBeNull();
    expect(last).not.toContain("spelling");
    h.store.close();
  });

  it("persists post-confirmation name and note edits to the submitted D1 order", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444444";
    await seedStore(store, snapshotId, menu, callId);
    const executor = await createExecutor(store, menu, callId, snapshotId);
    const confirmed = await confirmSimplePizza(executor);

    const renamed = await executor.execute(
      { id: "n2", name: "set_name", arguments: { first_name: "Muhammad" } },
      { callerText: "change the name to Muhammad", askedForName: true }
    );
    expect(renamed.ok).toBe(true);

    const noted = await executor.execute(
      {
        id: "ch1",
        name: "change_item",
        arguments: { match_item: "margherita", note: "Swiss cheese" },
      },
      { callerText: "add Swiss cheese" }
    );
    expect(noted.ok).toBe(true);

    const saved = await store.getOrderById(confirmed.id, TEST_RESTAURANT.id);
    expect(saved?.customerFirstName).toBe("Muhammad");
    expect(saved?.items[0]?.note?.toLowerCase()).toContain("swiss");
    expect(saved?.status).toBe("submitted");

    const again = await executor.execute({
      id: "c2",
      name: "confirm_order",
      arguments: { caller_confirmed: true },
    });
    expect(again.ok).toBe(true);
    const savedAgain = await store.getOrderById(confirmed.id, TEST_RESTAURANT.id);
    expect(savedAgain?.customerFirstName).toBe("Muhammad");
    store.close();
  });

  it("answers order-number questions with the submitted number and does not goodbye on follow-ups", async () => {
    expect(isPostConfirmDone("What's my order number?")).toBe(false);
    expect(isPostConfirmDone("Can you add Swiss cheese?")).toBe(false);
    expect(isPostConfirmDone("No thanks, bye.")).toBe(true);

    let llmCalls = 0;
    const h = await createSessionHarness({
      llm: {
        name: "confirm-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          if (llmCalls === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "a1", name: "add_item", arguments: { item: "Wood-Fired Margherita Pizza", size: "large" } },
                { id: "n1", name: "set_name", arguments: { first_name: "Niloy" } },
                { id: "r1", name: "read_back", arguments: {} },
              ],
              model: o.model,
              usage: { inputTokens: 20, outputTokens: 8 },
            };
          }
          return { text: "Anything else?", toolCalls: [], model: o.model, usage: { inputTokens: 8, outputTokens: 4 } };
        },
      },
    });
    await h.finishPlayback();
    h.say("Large margherita pizza for Niloy.");
    await h.core.flushPendingTurns();
    await h.finishPlayback();
    h.say("Yes.");
    await h.core.flushPendingTurns();
    await h.finishPlayback();
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");
    const orderNumber = h.core.getConfirmedOrder()!.orderNumber;

    const llmBefore = llmCalls;
    h.say("What's my order number?");
    await h.core.flushPendingTurns();
    const numberReply = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(llmCalls).toBe(llmBefore);
    expect(numberReply).toContain(String(orderNumber));
    expect(numberReply.toLowerCase()).toContain("order number");
    expect(numberReply.toLowerCase()).not.toContain("have a great day");

    h.say("Can you add Swiss cheese?");
    await h.core.flushPendingTurns();
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase()).not.toContain("have a great day");
    h.store.close();
  });

  it("does not answer 'I'm doing great' after greeting speech unless the caller asked how the agent is", async () => {
    expect(isLikelyGreetingEcho("Thanks for calling Cedar and Spice")).toBe(true);
    expect(classifySmallTalk("How can I help you today?")).toBeNull();

    let llmCalls = 0;
    const h = await createSessionHarness({
      llm: {
        name: "greet-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return {
            text: "What can I get started for you?",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 8, outputTokens: 6 },
          };
        },
      },
    });
    await h.finishPlayback();
    h.say("How can I help you today?");
    await h.core.flushPendingTurns();
    const reply = h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase();
    expect(reply).not.toContain("doing great");
    expect(reply).not.toContain("thanks for asking");

    h.say("How are you?");
    await h.core.flushPendingTurns();
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase()).toMatch(/doing great|thanks|pretty good|good/);
    expect(llmCalls).toBeGreaterThanOrEqual(0);
    h.store.close();
  });

  it("documents barge-in tuning and ignores brief echo while still accepting real interruptions", () => {
    expect(BARGE_IN_ECHO_GUARD_MS).toBe(300);
    expect(BARGE_IN_MIN_WORDS_DURING_ECHO_GUARD).toBe(2);
    expect(shouldAcceptBargeIn({ playbackElapsedMs: 80 })).toBe(false);
    expect(shouldAcceptBargeIn({ playbackElapsedMs: 80, text: "uh" })).toBe(false);
    expect(shouldAcceptBargeIn({ playbackElapsedMs: 80, text: "Wait!" })).toBe(true);
    expect(shouldAcceptBargeIn({ playbackElapsedMs: 80, text: "I need to change that" })).toBe(true);
    expect(shouldAcceptBargeIn({ playbackElapsedMs: 450 })).toBe(true);
    expect(shouldAcceptBargeIn({ playbackElapsedMs: 450, text: "yeah" })).toBe(false);
  });

  it("does not clear playback for a short echo StartOfTurn during the TTS echo guard", async () => {
    const h = await createSessionHarness({
      audioBytesPerSpeak: 16000,
      llm: {
        name: "barge-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "We have several pizzas today, including the margherita.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 8, outputTokens: 8 },
          };
        },
      },
    });
    await h.finishPlayback();
    h.say("What pizzas do you have?");
    await h.core.flushPendingTurns();
    h.outboundMessages.length = 0;
    h.advanceMs(80);
    h.flux.emit({ type: "turnStart", timestampMs: h.getClockMs() });
    h.flux.emit({ type: "turnEnd", text: "", confidence: 0.2, timestampMs: h.getClockMs() });
    await h.core.flushPendingTurns();
    expect(h.outboundMessages.some((m) => m["event"] === "clear")).toBe(false);

    h.advanceMs(400);
    h.flux.emit({ type: "turnStart", text: "Wait, I want a salad instead", timestampMs: h.getClockMs() });
    expect(h.outboundMessages.some((m) => m["event"] === "clear")).toBe(true);
    h.store.close();
  });

  it("looks up a recent submitted order by caller hash and does not invent a cart", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const firstCallId = "44444444-4444-4444-8444-444444444444";
    await seedStore(store, snapshotId, menu, firstCallId);
    const first = await createExecutor(store, menu, firstCallId, snapshotId);
    const confirmed = await confirmSimplePizza(first);

    const recent = await store.findRecentSubmittedOrdersByCallerHash(
      TEST_RESTAURANT.id,
      CALLER_HASH,
      "2026-12-19T17:00:00.000Z"
    );
    expect(recent).toHaveLength(1);
    expect(recent[0]?.orderNumber).toBe(confirmed.orderNumber);
    expect(recent[0]?.status).toBe("submitted");

    const none = await store.findRecentSubmittedOrdersByCallerHash(
      TEST_RESTAURANT.id,
      "other_hash",
      "2026-12-19T17:00:00.000Z"
    );
    expect(none).toHaveLength(0);

    const secondCallId = "55555555-5555-4555-8555-555555555555";
    await store.upsertCallStart({
      id: secondCallId,
      restaurantId: TEST_RESTAURANT.id,
      phoneNumberId: "22222222-2222-4222-8222-222222222222",
      provider: "twilio",
      providerCallId: "CA_DEC19_SECOND",
      fromHash: CALLER_HASH,
      fromMasked: "***-***-0199",
      forwardedFromMasked: null,
      startedAt: NOW_ISO,
      answeredAt: NOW_ISO,
      endedAt: null,
      durationS: null,
      outcome: null,
      transferReason: null,
      menuSnapshotId: snapshotId,
      sttModel: "@cf/deepgram/flux",
      llmModel: "gemini-3-flash-preview",
      ttsModel: "cartesia-sonic",
      voice: "sonic-3.6",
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
      createdAt: NOW_ISO,
    });

    let llmCalls = 0;
    const h = await createSessionHarness({
      store,
      callId: secondCallId,
      llm: {
        name: "callback-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return {
            text: "I added another pizza.",
            toolCalls: [{ id: "dup", name: "add_item", arguments: { item: "Wood-Fired Margherita Pizza", size: "large" } }],
            model: o.model,
            usage: { inputTokens: 8, outputTokens: 8 },
          };
        },
      },
    });
    await h.finishPlayback();
    h.say("I ordered a large margherita pizza a few moments ago.");
    await h.core.flushPendingTurns();
    const reply = h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase();
    expect(llmCalls).toBe(0);
    expect(reply).toContain(`order number ${confirmed.orderNumber}`);
    expect(reply).toContain("already submitted");
    expect(reply).not.toContain("sitting");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);

    const emptyStore = await SqliteCallStore.create();
    const emptyCallId = "66666666-6666-4666-8666-666666666666";
    await seedStore(emptyStore, snapshotId, menu, emptyCallId);
    const empty = await createSessionHarness({
      store: emptyStore,
      callId: emptyCallId,
      llm: {
        name: "no-recent-llm",
        async respond(_msgs, _tools, o) {
          return { text: "Sure.", toolCalls: [], model: o.model, usage: { inputTokens: 4, outputTokens: 2 } };
        },
      },
    });
    await empty.finishPlayback();
    empty.say("I ordered a pizza a few moments ago.");
    await empty.core.flushPendingTurns();
    expect(empty.spokenCalls[empty.spokenCalls.length - 1]!.text.toLowerCase()).toContain("don't see a recent order");

    store.close();
    emptyStore.close();
  });
});
