import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFluxMessage } from "../src/adapters/flux-stt.js";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import {
  containsMetaOrReasoningText,
  isTruncatedSpokenText,
  sanitizeSpokenReply,
} from "../src/adapters/tool-call-parser.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import {
  CallSessionCore,
  estimateHeardText,
  isBackchannelUtterance,
  isShortCutoffFragment,
} from "../src/durable-objects/call-session-core.js";
import { extractFluxKeyterms } from "../src/menu/menu-search.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { isValidCustomerFirstName } from "../src/ordering/tools.js";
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

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

async function createFlowHarness(opts: {
  llm: LlmAdapter;
  tts?: TtsAdapter;
  startClockIso?: string;
  fillerDelayMs?: number;
  fillerAudioCache?: Map<string, Uint8Array>;
  prewarmFiller?: boolean;
  audioBytesPerSpeak?: number;
  nowMs?: () => number;
}) {
  const menu = await loadTestMenu();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_FLOW_${callId.slice(0, 8)}`;
  // Default: 2:55 PM ET on Thu Dec 10, 2026 (19:55 UTC — open!)
  let clockMs = Date.parse(opts.startClockIso ?? "2026-12-10T19:55:00.000Z");
  const getNowMs = opts.nowMs ?? (() => clockMs);

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_FLOW",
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
    fromHash: "hash_flow",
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
  const outboundMessages: Array<Record<string, unknown>> = [];
  const spokenCalls: Array<{ text: string; voice: string }> = [];
  let closedReason: string | null = null;
  let lastMarkName: string | null = null;

  const defaultTts: TtsAdapter = {
    name: "mock-tts",
    async speak(text, o) {
      spokenCalls.push({ text, voice: o.voice });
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
  };

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts: opts.tts ?? defaultTts,
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({
        LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      }),
      streamTokenSecret: "flow-test-secret",
      nowMs: getNowMs,
      fillerDelayMs: opts.fillerDelayMs,
      fillerAudioCache: opts.fillerAudioCache,
      prewarmFiller: opts.prewarmFiller,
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
    close: (_code, reason) => {
      closedReason = reason ?? "closed";
    },
  });

  const token = await mintStreamToken(
    providerCallId,
    TEST_RESTAURANT.id,
    "flow-test-secret",
    60,
    getNowMs()
  );
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_FLOW",
      start: { streamSid: "MZ_FLOW", callSid: providerCallId, customParameters: { t: token } },
    })
  );

  return {
    core,
    store,
    flux,
    callId,
    outboundMessages,
    spokenCalls,
    getClosedReason: () => closedReason,
    advanceMs(ms: number) {
      clockMs += ms;
    },
    getClockMs: () => getNowMs(),
    async finishPlayback() {
      if (lastMarkName) {
        await core.handleRawStreamMessage(
          JSON.stringify({ event: "mark", streamSid: "MZ_FLOW", mark: { name: lastMarkName } })
        );
      }
    },
    say(text: string, extra?: { confidence?: number; transcriptConfidence?: number }) {
      clockMs += 500;
      flux.emit({
        type: "turnEnd",
        text,
        confidence: extra?.confidence ?? 0.96,
        transcriptConfidence: extra?.transcriptConfidence,
        timestampMs: getNowMs(),
      });
    },
  };
}

describe("Natural conversation flow & turn-taking fixes (call 388375cb + review I-01..I-11)", () => {
  it("Fix 1: handles pickup opening & 'I know what I want' naturally without offering the menu or inventing unmentioned wings", async () => {
    let llmCalls = 0;
    const h = await createFlowHarness({
      llm: {
        name: "hallucinating-wings-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          // Even if the model tries to hallucinate Crispy Chicken Wings on a generic turn, guard blocks it!
          return {
            text: "",
            toolCalls: [{ id: "w1", name: "add_item", arguments: { item: "Crispy Chicken Wings" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });
    await h.finishPlayback();

    // Exact line 1 from call 388375cb
    h.say("I would like to make an order for pickup.");
    await h.core.flushPendingTurns();
    const reply1 = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(llmCalls).toBe(0);
    expect(reply1.toLowerCase()).toMatch(/what (would you like|can i get)/);
    expect(reply1.toLowerCase()).not.toContain("read some");
    expect(reply1.toLowerCase()).not.toContain("variety of options");

    // Exact line 2 from call 388375cb
    h.say("No. I think I know what I want.");
    await h.core.flushPendingTurns();
    const reply2 = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(llmCalls).toBe(0);
    expect(reply2.toLowerCase()).not.toContain("wing");
    expect(reply2.toLowerCase()).not.toContain("sauce");
    expect(reply2.toLowerCase()).toMatch(/what (would you like|can i get)/);

    // Unmentioned-item code guard: LLM tries to hallucinate Crispy Chicken Wings on a non-item phrase
    h.say("Let's get started please.");
    await h.core.flushPendingTurns();
    const reply3 = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(llmCalls).toBe(1);
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(0);
    expect(reply3.toLowerCase()).not.toContain("wing");
    expect(reply3.toLowerCase()).not.toContain("sauce");
    expect(reply3.toLowerCase()).toContain("what would you like to order");

    h.store.close();
  });

  it("Fix 2: saves 'extra sauce', 'more sauce', and 'no onions' as item kitchen notes instead of rejecting as missing menu options", async () => {
    let step = 0;
    const h = await createFlowHarness({
      llm: {
        name: "extra-sauce-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "cp1", name: "add_item", arguments: { item: "Classic Chicken Parmesan" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 2) {
            // Exact call 388375cb failure mode: model passes "Extra Sauce" inside `modifiers`!
            return {
              text: "",
              toolCalls: [
                {
                  id: "cp2",
                  name: "change_item",
                  arguments: { match_item: "Classic Chicken Parmesan", modifiers: ["Extra Sauce"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 22 },
            };
          }
          if (step === 3) {
            // Also verify item with required modifier (Double Smash Burger + Crispy Onion Rings) + "no onions" in modifiers
            return {
              text: "",
              toolCalls: [
                {
                  id: "cp3",
                  name: "add_item",
                  arguments: {
                    item: "Double Smash Burger",
                    modifiers: ["Crispy Onion Rings", "no onions"],
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 24 },
            };
          }
          return { text: "Anything else?", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 5 } };
        },
      },
    });
    await h.finishPlayback();

    h.say("I'd like the Classic Chicken Parmesan.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().items[0]!.nameCopy).toBe("Classic Chicken Parmesan");

    // Exact line from call 388375cb
    h.say("Letting add more sauce to it, extra sauce.");
    await h.core.flushPendingTurns();
    const noteReply = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(noteReply.toLowerCase()).not.toContain("don't have");
    expect(noteReply.toLowerCase()).toContain("extra sauce");
    expect(noteReply).toContain("Classic Chicken Parmesan");
    expect(h.core.getOrderTools()!.getCart().items[0]!.note).toBe("extra sauce");

    // Add burger with required side + kitchen note "no onions" inside modifiers -> preserves side AND saves note!
    h.say("Also a Double Smash Burger with crispy onion rings, no onions.");
    await h.core.flushPendingTurns();
    const burger = h.core.getOrderTools()!.getCart().items[1]!;
    expect(burger.nameCopy).toBe("Double Smash Burger");
    expect(burger.modifiers.map((m) => m.nameCopy)).toEqual(["Crispy Onion Rings"]);
    expect(burger.note).toBe("no onions");

    h.store.close();
  });

  it("Fix 3: blocks read_back before valid name, rejects meta/reasoning names, and strips/replaces leaked reasoning or truncated text before TTS", async () => {
    // Unit checks on validators & sanitizer
    expect(isValidCustomerFirstName("Mahmudul")).toBe(true);
    expect(isValidCustomerFirstName("Mary Jane")).toBe(true);
    expect(
      isValidCustomerFirstName("caller's first name, which is unknown at this point, so we'l")
    ).toBe(false);
    expect(isValidCustomerFirstName("unknown")).toBe(false);
    expect(containsMetaOrReasoningText("Okay, let me read that back for caller's first name, which is unknown at this point, so we'l.")).toBe(true);
    expect(isTruncatedSpokenText("Okay, so we'l")).toBe(true);
    expect(sanitizeSpokenReply("Okay, let me read that back for caller's first name, which is unknown at this point, so we'l.", undefined, "What name should I put the order under?").text).toBe(
      "What name should I put the order under?"
    );

    let step = 0;
    const h = await createFlowHarness({
      llm: {
        name: "leaked-reasoning-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "m1", name: "add_item", arguments: { item: "Classic Chicken Parmesan" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 2) {
            // Exact bug from call 388375cb: LLM passes reasoning into set_name + calls read_back!
            return {
              text: "",
              toolCalls: [
                {
                  id: "m2",
                  name: "set_name",
                  arguments: {
                    first_name: "caller's first name, which is unknown at this point, so we'll ask",
                  },
                },
                { id: "m3", name: "read_back", arguments: {} },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 30 },
            };
          }
          // Turn 3: LLM tries to speak meta-text + truncated word directly without tools
          return {
            text: "Okay, let me read that back for caller's first name, which is unknown at this point, so we'l",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 25 },
          };
        },
      },
    });
    await h.finishPlayback();

    h.say("Classic Chicken Parmesan please.");
    await h.core.flushPendingTurns();

    // Exact line from call 388375cb: "Okay." -> must NOT save reasoning as name or read back!
    h.say("Okay.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().customerFirstName).toBeNull();
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(false);
    const afterOkay = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterOkay.toLowerCase()).toContain("name");
    expect(afterOkay.toLowerCase()).not.toContain("unknown at this point");
    expect(afterOkay.toLowerCase()).not.toContain("caller's first name");

    // Turn 3: direct LLM leaked meta-reasoning / truncated text -> blocked before TTS!
    h.say("Go ahead.");
    await h.core.flushPendingTurns();
    const afterDirectLeak = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterDirectLeak.toLowerCase()).toMatch(/name/);
    expect(afterDirectLeak).not.toContain("so we'l");

    h.store.close();
  });

  it("Fix 4: responds quickly to short cut-off fragments like 'Can you' with zero LLM rounds", async () => {
    expect(isShortCutoffFragment("Can you")).toBe(true);
    expect(isShortCutoffFragment("Could you")).toBe(true);
    expect(isShortCutoffFragment("I want to")).toBe(true);
    expect(isShortCutoffFragment("Let me")).toBe(true);
    expect(isShortCutoffFragment("Mahmudul")).toBe(false);
    expect(isShortCutoffFragment("Yes")).toBe(false);
    expect(isShortCutoffFragment("12 PM")).toBe(false);
    expect(isShortCutoffFragment("Medium")).toBe(false);

    let llmCalls = 0;
    const h = await createFlowHarness({
      llm: {
        name: "unused-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return { text: "What name should I put the order under?", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 10 } };
        },
      },
    });
    await h.finishPlayback();

    // Exact cut-off fragment from call 388375cb
    h.say("Can you");
    await h.core.flushPendingTurns();
    expect(llmCalls).toBe(0);
    const reply = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(reply.toLowerCase()).toContain("go ahead");
    expect(reply.toLowerCase()).not.toContain("what name");

    h.store.close();
  });

  it("Fix 5: responds warmly to post-confirmation 'That sounds good' / 'Thanks' without repeating 'Order number N is already confirmed'", async () => {
    let llmCalls = 0;
    const h = await createFlowHarness({
      llm: {
        name: "post-confirm-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          if (llmCalls === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "pc1", name: "add_item", arguments: { item: "Classic Chicken Parmesan" } },
                { id: "pc2", name: "set_name", arguments: { first_name: "Mahmudul" } },
                { id: "pc3", name: "read_back", arguments: {} },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 30 },
            };
          }
          // Caller explicitly asks for their order number -> LLM answers
          return {
            text: "Your order number is 1.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 10 },
          };
        },
      },
    });
    await h.finishPlayback();

    h.say("Classic Chicken Parmesan for Mahmudul, that's all.");
    await h.core.flushPendingTurns();
    h.say("Yes.");
    await h.core.flushPendingTurns();
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");

    // Exact line from call 388375cb after confirmation!
    const llmCallsBeforeAck = llmCalls;
    h.say("That sounds good.");
    await h.core.flushPendingTurns();
    expect(llmCalls).toBe(llmCallsBeforeAck); // 0 LLM rounds!
    const ackReply = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(ackReply.toLowerCase()).not.toContain("already confirmed");
    expect(ackReply.toLowerCase()).not.toContain("order number");
    expect(ackReply.toLowerCase()).toContain("anything else");

    // Explicit order-number question answers the submitted number directly, without an LLM round.
    h.say("Actually what was my order number?");
    await h.core.flushPendingTurns();
    expect(llmCalls).toBe(llmCallsBeforeAck);
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase()).toContain("order number");
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text).toContain("1");

    // Closing goodbye ("No, thanks, bye.") -> warm goodbye and clean close after mark!
    h.say("No, thanks, bye.");
    await new Promise((r) => setTimeout(r, 25));
    await h.finishPlayback();
    await h.core.flushPendingTurns();
    const byeReply = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(byeReply.toLowerCase()).toContain("have a great day");
    expect(byeReply.toLowerCase()).not.toContain("already confirmed");
    expect(h.getClosedReason()).toBe("end_call");

    h.store.close();
  });

  it("Fix 6 (I-02): cancels a pending reply on turnStart while still generating (before audio plays) and keeps the cart intact", async () => {
    let releaseSlowLlm!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowLlm = r;
    });
    let llmStep = 0;

    const h = await createFlowHarness({
      llm: {
        name: "generating-bargein-llm",
        async respond(_msgs, _tools, o) {
          llmStep++;
          if (llmStep === 1) {
            return {
              text: "",
              toolCalls: [{ id: "g1", name: "add_item", arguments: { item: "Classic Chicken Parmesan" } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 20 },
            };
          }
          if (llmStep === 2) {
            await slowGate;
            return {
              text: "This stale reply must never play over the caller.",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 15 },
            };
          }
          return {
            text: "Sure, we have Sea Salt Fries and Sweet Potato Fries.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 150, outputTokens: 15 },
          };
        },
      },
    });
    await h.finishPlayback();

    // Put an item in the cart first
    h.say("Classic Chicken Parmesan.");
    await h.core.flushPendingTurns();
    await h.finishPlayback();
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(1);

    const spokenBefore = h.spokenCalls.length;

    // Start a slow turn (LLM is generating, audio is NOT playing yet!)
    h.say("How much is the crab dip?");
    await new Promise((r) => setTimeout(r, 25));

    // Caller starts talking while LLM is still generating -> MUST cancel pending reply!
    h.flux.emit({ type: "turnStart", timestampMs: h.getClockMs() });
    releaseSlowLlm();
    await h.core.flushPendingTurns();

    // Stale reply was NEVER spoken to TTS, and cart is still intact!
    expect(h.spokenCalls.length).toBe(spokenBefore);
    expect(h.spokenCalls.some((s) => s.text.includes("stale reply"))).toBe(false);
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(1);
    expect(h.core.getOrderTools()!.getCart().items[0]!.nameCopy).toBe("Classic Chicken Parmesan");

    // Next caller turn works normally
    h.say("What fries do you have?");
    await h.core.flushPendingTurns();
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text).toContain("Sea Salt Fries");

    h.store.close();
  });

  it("Fix 7 (I-01): pre-warms cached filler at call start and plays it at ~1000 ms default without TTS delay or blocking the real reply", async () => {
    const sharedFillerCache = new Map<string, Uint8Array>();
    let fillerTtsCount = 0;

    const trackingTts: TtsAdapter = {
      name: "prewarm-tracking-tts",
      async speak(text, o) {
        if (text === "One moment.") {
          fillerTtsCount++;
        }
        const audio = new Uint8Array(160).fill(0xbb);
        o.onAudioChunk?.(audio);
        return {
          audio,
          characters: text.length,
          firstAudioMs: 10,
          model: o.model,
          voice: o.voice,
          streamed: true,
        };
      },
    };

    const h = await createFlowHarness({
      tts: trackingTts,
      fillerAudioCache: sharedFillerCache,
      // Omit fillerDelayMs to verify default is ~1000 ms (800-1200 ms target)
      llm: {
        name: "1100ms-llm",
        async respond(_msgs, _tools, o) {
          await new Promise((r) => setTimeout(r, 1100));
          return {
            text: "We have wood-fired pizzas and burgers.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 150, outputTokens: 12 },
          };
        },
      },
    });
    await h.finishPlayback();

    // Give background prewarm a moment to finish
    await new Promise((r) => setTimeout(r, 20));
    expect(fillerTtsCount).toBe(1);
    expect(sharedFillerCache.size).toBe(1);

    h.outboundMessages.length = 0;
    h.say("What do you have on the menu?");
    await h.core.flushPendingTurns();

    // Filler played at ~1000 ms from cache (ZERO additional TTS call!) and real reply followed cleanly!
    expect(fillerTtsCount).toBe(1);
    const marks = h.outboundMessages
      .filter((m) => m["event"] === "mark")
      .map((m) => String((m["mark"] as Record<string, unknown>)["name"]));
    expect(marks.some((m) => m.startsWith("filler:"))).toBe(true);
    expect(marks.some((m) => m.startsWith("turn:"))).toBe(true);

    h.store.close();
  });

  it("Fix 8 (I-03): ignores short backchannels while speaking and not waiting for an answer, but NEVER suppresses 'yeah' on read-back or yes/no questions", async () => {
    expect(isBackchannelUtterance("mm-hm")).toBe(true);
    expect(isBackchannelUtterance("uh-huh")).toBe(true);
    expect(isBackchannelUtterance("yeah")).toBe(true);
    expect(isBackchannelUtterance("Classic Chicken Parmesan")).toBe(false);

    let llmCalls = 0;
    const h = await createFlowHarness({
      llm: {
        name: "backchannel-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          if (llmCalls === 1) {
            // Statement (NOT a yes/no question)
            return {
              text: "I'm noting that down for the kitchen right now.",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 120, outputTokens: 12 },
            };
          }
          if (llmCalls === 2) {
            // Yes/no question!
            return {
              text: "Would you like to add fries to your order?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 120, outputTokens: 12 },
            };
          }
          if (llmCalls === 3) {
            return {
              text: "",
              toolCalls: [
                { id: "bc1", name: "add_item", arguments: { item: "Classic Chicken Parmesan" } },
                { id: "bc2", name: "set_name", arguments: { first_name: "Mahmudul" } },
                { id: "bc3", name: "read_back", arguments: {} },
              ],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 24 },
            };
          }
          return { text: "Got it.", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 5 } };
        },
      },
    });
    await h.finishPlayback();

    // 1. Agent speaks a statement (isSpeaking === true, NOT awaiting yes/no)
    h.say("Just letting you know I am on my way.");
    await h.core.flushPendingTurns();
    expect(llmCalls).toBe(1);
    h.outboundMessages.length = 0;
    const spokenBeforeBackchannel = h.spokenCalls.length;

    // Caller utters backchannels "mm-hm", "uh-huh", "yeah" while agent is still speaking -> MUST NOT barge-in or trigger LLM!
    for (const bc of ["mm-hm", "uh-huh", "yeah"]) {
      h.flux.emit({ type: "turnStart", text: bc, timestampMs: h.getClockMs() });
      h.flux.emit({ type: "turnEnd", text: bc, confidence: 0.9, timestampMs: h.getClockMs() });
    }
    await h.core.flushPendingTurns();
    expect(h.outboundMessages.some((m) => m["event"] === "clear")).toBe(false);
    expect(llmCalls).toBe(1);
    expect(h.spokenCalls.length).toBe(spokenBeforeBackchannel);
    await h.finishPlayback();

    // 2. Agent asks a yes/no question ("Would you like to add fries to your order?")
    h.say("I want a Chicken Parmesan for Mahmudul.");
    await h.core.flushPendingTurns();
    expect(llmCalls).toBe(2);

    // Caller answers "Yeah." even while the question is still finishing -> MUST NOT be suppressed!
    h.say("Yeah.");
    await h.core.flushPendingTurns();
    expect(llmCalls).toBe(3);
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);

    // 3. Read-back confirmation is pending -> caller says "Yeah." while audio is still playing -> MUST confirm order!
    h.flux.emit({ type: "turnStart", text: "yeah", timestampMs: h.getClockMs() });
    h.flux.emit({ type: "turnEnd", text: "Yeah.", confidence: 0.95, timestampMs: h.getClockMs() });
    await h.core.flushPendingTurns();
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");

    h.store.close();
  });

  it("Fix 9 (I-04): on barge-in, records only the plausibly heard prefix in history and persists heardUntilMs", async () => {
    // Unit check on estimateHeardText
    const full =
      "We have the Classic Chicken Parmesan, Wood-Fired Margherita Pizza, and Double Smash Burger available today.";
    const partial = estimateHeardText(full, 2000, 6000);
    expect(partial.startsWith("We have")).toBe(true);
    expect(partial.endsWith("...")).toBe(true);
    expect(partial).not.toContain("Double Smash Burger");

    const capturedNextTurnMessages: LlmMessage[] = [];
    let llmStep = 0;

    const h = await createFlowHarness({
      // 48000 bytes of 8 kHz mu-law = 6000 ms of playback audio
      audioBytesPerSpeak: 48000,
      llm: {
        name: "heard-until-llm",
        async respond(msgs, _tools, o) {
          llmStep++;
          if (llmStep === 1) {
            return {
              text: full,
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 25 },
            };
          }
          capturedNextTurnMessages.push(...msgs);
          return {
            text: "Sure, I can add the Classic Chicken Parmesan.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 150, outputTokens: 12 },
          };
        },
      },
    });
    await h.finishPlayback();

    h.say("How much is the chicken parmesan?");
    await h.core.flushPendingTurns();

    // Advance clock 2000 ms into the 6000 ms reply, then caller interrupts (barge-in)!
    h.advanceMs(2000);
    h.flux.emit({ type: "turnStart", timestampMs: h.getClockMs() });
    await new Promise((r) => setTimeout(r, 20));

    // Caller speaks next turn -> LLM history MUST contain only the heard prefix (not the unheard end!)
    h.say("I'll take the Chicken Parmesan.");
    await h.core.flushPendingTurns();

    const assistantHistoryMsgs = capturedNextTurnMessages
      .filter((m) => m.role === "assistant" && m.content.trim().length > 0)
      .map((m) => m.content);
    const interruptedEntry = assistantHistoryMsgs[assistantHistoryMsgs.length - 1]!;
    expect(interruptedEntry).toContain("We have");
    expect(interruptedEntry.endsWith("...")).toBe(true);
    expect(interruptedEntry).not.toContain("Double Smash Burger");

    // Verify persisted call_turn row has interrupted=true and heardUntilMs ~2000!
    const detail = await h.store.getCallTranscriptDetail(h.callId);
    const interruptedTurn = detail!.turns.find((t) => t.speaker === "agent" && t.interrupted);
    expect(interruptedTurn).toBeDefined();
    expect(interruptedTurn!.heardUntilMs).toBe(2000);

    h.store.close();
  });

  it("Fix 10 (I-10): never uses Flux end_of_turn_confidence for 'Could you repeat that' or transfer on caller pauses", async () => {
    // 1. parseFluxMessage keeps end_of_turn_confidence in `confidence` but does NOT populate `transcriptConfidence`
    const eotTimeoutEvt = parseFluxMessage(
      JSON.stringify({
        event: "EndOfTurn",
        transcript: "Classic Chicken Parmesan",
        end_of_turn_confidence: 0.12,
      })
    );
    expect(eotTimeoutEvt?.type).toBe("turnEnd");
    if (eotTimeoutEvt?.type === "turnEnd") {
      expect(eotTimeoutEvt.confidence).toBe(0.12);
      expect(eotTimeoutEvt.transcriptConfidence).toBeUndefined();
    }

    // When Flux DOES include word-level confidence scores, transcriptConfidence reflects their mean
    const wordConfEvt = parseFluxMessage(
      JSON.stringify({
        event: "EndOfTurn",
        transcript: "mumble static",
        end_of_turn_confidence: 0.85,
        words: [
          { word: "mumble", confidence: 0.2 },
          { word: "static", confidence: 0.3 },
        ],
      })
    );
    expect(wordConfEvt?.type).toBe("turnEnd");
    if (wordConfEvt?.type === "turnEnd") {
      expect(wordConfEvt.transcriptConfidence).toBeCloseTo(0.25, 5);
    }

    // 2. Two consecutive paused turns with low Flux end_of_turn_confidence (0.12, 0.15) and no transcriptConfidence
    //    MUST be answered normally — NEVER "Could you repeat that" and NEVER transferred!
    let llmCalls = 0;
    const h = await createFlowHarness({
      llm: {
        name: "pause-tolerant-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return {
            text: llmCalls === 1 ? "We open at eleven AM." : "Yes, we have Margherita pizza.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 120, outputTokens: 10 },
          };
        },
      },
    });
    await h.finishPlayback();

    h.say("What time do you open?", { confidence: 0.12 });
    await h.core.flushPendingTurns();
    h.say("Do you have Margherita pizza?", { confidence: 0.15 });
    await h.core.flushPendingTurns();

    expect(llmCalls).toBe(2);
    expect(h.core.getOutcome()).not.toBe("transfer");
    expect(h.core.getTransferReason()).toBeNull();
    expect(h.spokenCalls.some((s) => s.text.toLowerCase().includes("repeat"))).toBe(false);

    h.store.close();
  });

  it("Fix 11 (I-11): spreads Flux keyterms across all 8 menu categories (item names first, then nicknames) within the 50 limit", async () => {
    const menu = await loadTestMenu();
    const keyterms = extractFluxKeyterms(menu, 50);

    expect(keyterms.length).toBe(50);

    // Every entry on a 70-item menu with max 50 must be a real item name (Pass 1 item names first!)
    const itemNameToCat = new Map(menu.items.map((i) => [i.name, i.categoryId]));
    const coveredCategories = new Set<string>();
    for (const kt of keyterms) {
      expect(itemNameToCat.has(kt)).toBe(true);
      coveredCategories.add(itemNameToCat.get(kt)!);
    }
    // Must cover ALL 8 categories across the menu (not just the first ~17 items!)
    expect(coveredCategories.size).toBe(menu.categories.length);
    expect(keyterms).toContain("Classic Chicken Parmesan");
    expect(keyterms).toContain("Wood-Fired Margherita Pizza");

    // On a smaller menu (<50 items), Pass 1 includes all item names first, then Pass 2 fills nicknames
    const smallMenu: MenuSnapshotV1 = {
      ...menu,
      categories: menu.categories.slice(0, 2),
      items: menu.items.slice(0, 3),
    };
    const smallKeyterms = extractFluxKeyterms(smallMenu, 50);
    const firstThree = smallKeyterms.slice(0, 3);
    for (const item of smallMenu.items) {
      expect(firstThree).toContain(item.name);
    }
    // Nicknames appear after all item names
    expect(smallKeyterms.length).toBeGreaterThan(3);
  });
});
