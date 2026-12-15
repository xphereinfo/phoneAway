import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import {
  CallSessionCore,
  classifySmallTalk,
  extractLeadingSmallTalkPrefix,
} from "../src/durable-objects/call-session-core.js";
import {
  buildMenuQaSystemPrompt,
  normalizeMenuQuerySynonyms,
  searchMenu,
} from "../src/menu/menu-search.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { resolveMenuItem } from "../src/ordering/order-engine.js";
import { isNameSupportedByCallerSpeech } from "../src/ordering/tools.js";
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

async function createToneHarness(opts: {
  llm: LlmAdapter;
  startClockIso?: string;
  echoGreetingMark?: boolean;
}) {
  const menu = await loadTestMenu();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_TONE_${callId.slice(0, 8)}`;
  // Default: Fri Dec 11, 2026 12:51 PM ET (17:51 UTC — open!)
  let clockMs = Date.parse(opts.startClockIso ?? "2026-12-11T17:51:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_TONE",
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
    fromHash: "hash_tone",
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
  const spokenCalls: Array<{ text: string; voice?: string }> = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  let closedReason: string | null = null;

  const tts: TtsAdapter = {
    name: "mock-tts",
    async speak(text, o) {
      spokenCalls.push({ text, voice: o.voice });
      const audio = new Uint8Array(640).fill(0x7f);
      o.onAudioChunk?.(audio);
      return {
        audio,
        characters: text.length,
        estimatedNeurons: 5,
        firstAudioMs: 5,
        model: o.model,
        voice: o.voice,
        streamed: true,
      };
    },
  };

  const secret = "test-stream-secret-tone-1234";
  const token = await mintStreamToken(
    providerCallId,
    TEST_RESTAURANT.id,
    secret,
    60,
    clockMs
  );

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_tone" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: {
        name: "mock-flux",
        async open() {
          return flux;
        },
      },
      llm: opts.llm,
      tts,
      menuSource: {
        name: "test-menu-source",
        async activeSnapshot() {
          return { snapshotId, checksum, menu };
        },
      },
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: secret,
      fillerDelayMs: 0,
      closeMarkGraceMs: 30,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send(payload: string) {
      sentFrames.push(JSON.parse(payload) as Record<string, unknown>);
    },
    close(_code?: number, reason?: string) {
      closedReason = reason ?? "closed";
    },
  });

  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_TONE",
      start: {
        streamSid: "MZ_TONE",
        callSid: providerCallId,
        customParameters: { t: token },
      },
    })
  );

  if (opts.echoGreetingMark !== false) {
    await core.handleRawStreamMessage(
      JSON.stringify({ event: "mark", streamSid: "MZ_TONE", mark: { name: "greeting:0:end" } })
    );
  }

  return {
    core,
    store,
    menu,
    flux,
    spokenCalls,
    sentFrames,
    getClosedReason: () => closedReason,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    say: async (text: string) => {
      clockMs += 1000;
      flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
      await core.flushPendingTurns();
      return spokenCalls[spokenCalls.length - 1]?.text ?? "";
    },
  };
}

function makeNoCallLlm(onCalled?: () => void): LlmAdapter {
  return {
    name: "no-call-llm",
    async respond(_msgs, _tools, o) {
      onCalled?.();
      return {
        text: "Unexpected LLM call",
        toolCalls: [],
        model: o.model,
        usage: { inputTokens: 100, outputTokens: 10 },
      };
    },
  };
}

describe("Friendly counter-staff tone, small talk, and Dec 11 test-call fixes (277602f1 & eaf57610)", () => {
  // ─── Section 1: Small talk & friendly tone ────────────────────────────────
  it("Section 1: greeting only gets a warm counter-staff greeting with zero LLM or tool calls", async () => {
    let llmCalls = 0;
    const h = await createToneHarness({ llm: makeNoCallLlm(() => llmCalls++) });

    const r1 = await h.say("Good morning!");
    expect(llmCalls).toBe(0);
    expect(r1.toLowerCase()).toMatch(/hi there|hey there|hello/);
    expect(r1.toLowerCase()).toContain("get");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);

    h.store.close();
  });

  it("Section 1: greeting + order acknowledges warmly and handles the order normally", async () => {
    let llmCalls = 0;
    const h = await createToneHarness({
      llm: {
        name: "greeting-plus-order-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return {
            text: "",
            toolCalls: [
              { id: "go1", name: "add_item", arguments: { item: "Double Smash Burger" } },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    const reply = await h.say("Hi, how's it going? Can I get a smash burger?");
    expect(llmCalls).toBe(1);
    expect(reply.toLowerCase()).toMatch(/doing great|thanks/);
    expect(reply.toLowerCase()).toContain("double smash burger");
    expect(reply.toLowerCase()).toContain("side");

    h.store.close();
  });

  it("Section 1: weather question gets a friendly generic reply without inventing weather conditions or calling tools", async () => {
    let llmCalls = 0;
    const h = await createToneHarness({ llm: makeNoCallLlm(() => llmCalls++) });

    const reply = await h.say("Crazy weather out there today, huh?");
    expect(llmCalls).toBe(0);
    expect(reply.toLowerCase()).toContain("hope it's treating you well");
    expect(reply.toLowerCase()).not.toMatch(/\b(sunny|rain|snow|degrees|forecast|cloudy|storm)\b/);
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);

    h.store.close();
  });

  it("Section 1: repeated chit-chat allows 1-2 warm turns before gently steering back to ordering", async () => {
    let llmCalls = 0;
    const h = await createToneHarness({ llm: makeNoCallLlm(() => llmCalls++) });

    // Turn 1: reciprocates without being pushy
    const r1 = await h.say("Hey, how's it going?");
    expect(r1.toLowerCase()).toMatch(/doing great|thanks for asking|pretty good|thanks/);
    expect(r1.toLowerCase()).toMatch(/how about you|how's your day|how are you/);

    // Turn 2: caller responds to "How about you?" -> warm reply & gentle ease into ordering
    const r2 = await h.say("Pretty good, thanks!");
    expect(r2.toLowerCase()).toMatch(/glad to hear it|awesome to hear/);
    expect(r2.toLowerCase()).toMatch(/get started|sounds good/);

    // Turn 3: compliment -> warm reply & eases back to ordering
    const r3 = await h.say("You're so friendly!");
    expect(r3.toLowerCase()).toMatch(/thank|kind/);
    expect(r3.toLowerCase()).toContain("get started");

    expect(llmCalls).toBe(0);
    expect(classifySmallTalk("Hi, how's it going? Can I get a smash burger?")).toBeNull();
    expect(extractLeadingSmallTalkPrefix("Hi, how's it going? Can I get a smash burger?")).toBe("how_are_you");

    h.store.close();
  });

  it("Section 1: small talk after order confirmation replies warmly without repeating 'Order number N is already confirmed'", async () => {
    const h = await createToneHarness({
      llm: {
        name: "post-confirm-smalltalk-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "",
            toolCalls: [
              { id: "pc1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } },
              { id: "pc2", name: "set_name", arguments: { first_name: "Sam" } },
              { id: "pc3", name: "read_back", arguments: {} },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 25 },
          };
        },
      },
    });

    await h.say("Small margherita pizza for Sam.");
    await h.say("Yes.");
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");

    const r1 = await h.say("How's your day going?");
    expect(r1.toLowerCase()).toMatch(/doing great|doing wonderfully|thanks/);
    expect(r1.toLowerCase()).not.toContain("already confirmed");
    expect(h.getClosedReason()).toBeNull();

    const r2 = await h.say("Nice weather today, isn't it?");
    expect(r2.toLowerCase()).toContain("hope it's treating you well");
    expect(r2.toLowerCase()).not.toContain("already confirmed");
    expect(h.getClosedReason()).toBeNull();

    h.store.close();
  });

  it("Section 1: system prompt includes friendly counter-staff persona and small-talk rules under 3500 chars", async () => {
    const menu = await loadTestMenu();
    const { systemPrompt } = buildMenuQaSystemPrompt(TEST_RESTAURANT, menu, "Hi, how are you?");
    expect(systemPrompt.toLowerCase()).toContain("friendly counter staff");
    expect(systemPrompt.toLowerCase()).toContain("small talk");
    expect(systemPrompt.length).toBeLessThan(3500);
  });

  // ─── Section 2: Call 277602f1 fixes (a - i) ───────────────────────────────
  it("Fix 2a: Hello during the opening disclosure does not jump ahead of it", async () => {
    let llmCalls = 0;
    const h = await createToneHarness({
      llm: makeNoCallLlm(() => llmCalls++),
      echoGreetingMark: false, // greeting still playing!
    });

    const spokenBefore = h.spokenCalls.length;
    const disclosure = h.spokenCalls[spokenBefore - 1]?.text ?? "";
    expect(disclosure.toLowerCase()).toContain("recorded");

    // Caller says "Hi." while the disclosure is still playing
    h.advanceMs(3600);
    h.flux.emit({ type: "turnStart", text: "Hi.", timestampMs: Date.now() });
    const r1 = await h.say("Hi.");
    expect(h.spokenCalls.length).toBe(spokenBefore);
    expect(r1.toLowerCase()).toContain("recorded");

    const r2 = await h.say("Hello?");
    expect(h.spokenCalls.length).toBe(spokenBefore);
    expect(r2).toBe(r1);
    expect(llmCalls).toBe(0);

    h.store.close();
  });

  it("Fix 2b (277602f1): ambiguous 'I want to order a burger.' lists burger choices instead of silently picking Cedar Classic Cheeseburger", async () => {
    const menu = await loadTestMenu();
    const resolved = resolveMenuItem(menu, "burger");
    expect(resolved.kind).toBe("ambiguous");
    if (resolved.kind === "ambiguous") {
      expect(resolved.candidates.length).toBeGreaterThanOrEqual(3);
    }

    let llmCalls = 0;
    const h = await createToneHarness({ llm: makeNoCallLlm(() => llmCalls++) });
    const reply = await h.say("I want to order a burger.");
    expect(llmCalls).toBe(0);
    expect(reply).toContain("Cedar Classic Cheeseburger");
    expect(reply).toContain("Double Smash Burger");
    expect(reply.toLowerCase()).toContain("which one");
    expect(reply.toLowerCase()).not.toContain("cooked");
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();

    h.store.close();
  });

  it("Fix 2c (277602f1): 'I don't want this. ... I want a simple normal barbecue burger.' drops pending Cedar Classic Cheeseburger and handles BBQ burger", async () => {
    const seenSystemPrompts: string[] = [];
    let step = 0;
    const h = await createToneHarness({
      llm: {
        name: "reject-pending-llm",
        async respond(msgs: LlmMessage[], _tools, o) {
          seenSystemPrompts.push(msgs[0]!.content);
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "c1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "c2", name: "add_item", arguments: { item: "barbecue burger" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    const r1 = await h.say("I'll try the classic cheeseburger.");
    expect(r1).toContain("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");

    // Caller rejects Cedar Classic Cheeseburger and asks for a barbecue burger instead
    const r2 = await h.say("I don't want this. I want a simple normal barbecue burger.");
    expect(seenSystemPrompts[1]).not.toContain("PENDING ITEM AWAITING CHOICE: Cedar Classic Cheeseburger");
    expect(r2).toContain("Smokehouse BBQ Bacon Burger");
    expect(r2).not.toContain("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Smokehouse BBQ Bacon Burger");

    h.store.close();
  });

  it("Fix 2d (277602f1): 'barbecue burger, not a cheeseburger' and 'spooky barbecue burger' resolve to Smokehouse BBQ Bacon Burger", async () => {
    const menu = await loadTestMenu();

    expect(normalizeMenuQuerySynonyms("spooky barbecue burger")).toBe("smoky bbq burger");
    expect(normalizeMenuQuerySynonyms("barbecue burger")).toBe("bbq burger");

    const rBarbecue = resolveMenuItem(menu, "barbecue burger");
    expect(rBarbecue.kind).toBe("matched");
    if (rBarbecue.kind === "matched") {
      expect(rBarbecue.item.name).toBe("Smokehouse BBQ Bacon Burger");
    }

    const rSpooky = resolveMenuItem(menu, "spooky barbecue burger");
    expect(rSpooky.kind).toBe("matched");
    if (rSpooky.kind === "matched") {
      expect(rSpooky.item.name).toBe("Smokehouse BBQ Bacon Burger");
    }

    const searchNegated = searchMenu(menu, "I want a barbecue burger, not a cheeseburger.", 3);
    expect(searchNegated[0]?.item.name).toBe("Smokehouse BBQ Bacon Burger");

    const searchSpooky = searchMenu(menu, "spooky barbecue burger", 3);
    expect(searchSpooky[0]?.item.name).toBe("Smokehouse BBQ Bacon Burger");
  });

  it("Fix 2e (277602f1): 'Yes. Please.' after 'Can I interest you in one of our other burgers?' lists burgers, never BBQ pizza", async () => {
    let step = 0;
    const h = await createToneHarness({
      llm: {
        name: "offer-burgers-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "Can I interest you in one of our other burgers?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "We have a Smoky BBQ Chicken Pizza, would you like to try that?",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("Do you have an elk burger?");
    const reply = await h.say("Yes. Please.");
    expect(step).toBe(1); // handled directly by category-offer fast path!
    expect(reply).toContain("Cedar Classic Cheeseburger");
    expect(reply).toContain("Double Smash Burger");
    expect(reply).toContain("Smokehouse BBQ Bacon Burger");
    expect(reply).not.toContain("Pizza");

    h.store.close();
  });

  it("Fix 2f (277602f1): item the assistant just offered ('Smoky BBQ Chicken Pizza') counts as mentioned when accepted", async () => {
    let step = 0;
    const h = await createToneHarness({
      llm: {
        name: "accepted-offer-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "We have a Smoky BBQ Chicken Pizza, would you like to try that?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [
              { id: "ao1", name: "add_item", arguments: { item: "Smoky BBQ Chicken Pizza", size: "Small" } },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 18 },
          };
        },
      },
    });

    await h.say("What do you recommend?");
    const reply = await h.say("Yes, sure!");
    expect(reply.toLowerCase()).not.toContain("what would you like to order");
    expect(reply).toContain("Smoky BBQ Chicken Pizza");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(1);
    expect(h.core.getOrderTools()!.getCart().items[0]!.nameCopy).toBe("Smoky BBQ Chicken Pizza");

    h.store.close();
  });

  it("Fix 2g (277602f1): 'I want a mushroom switch burger.' strips hallucinated 'Medium Rare' and 'no onions' and asks for cook temperature", async () => {
    const h = await createToneHarness({
      llm: {
        name: "guessed-mods-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "",
            toolCalls: [
              {
                id: "gm1",
                name: "add_item",
                arguments: {
                  item: "Mushroom Swiss Burger",
                  modifiers: ["Medium Rare"],
                  note: "no onions",
                },
              },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 24 },
          };
        },
      },
    });

    const reply = await h.say("I want a mushroom switch burger.");
    expect(reply).toContain("Mushroom Swiss Burger");
    expect(reply.toLowerCase()).toContain("cooked");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);
    const pending = h.core.getOrderTools()!.getPendingItemSelection();
    expect(pending?.itemName).toBe("Mushroom Swiss Burger");
    expect(pending?.modifiersSoFar).toEqual([]);
    expect(pending?.note).toBeNull();

    h.store.close();
  });

  it("Fix 2h (277602f1): set_name rejects invented name 'May' when caller never gave a name, accepts spoken name", async () => {
    expect(isNameSupportedByCallerSpeech("May", "May I get a Double Smash Burger?", undefined, false)).toBe(false);
    expect(isNameSupportedByCallerSpeech("May", "I want a burger with fries", undefined, false)).toBe(false);
    expect(isNameSupportedByCallerSpeech("May", "Under May", undefined, false)).toBe(true);
    expect(isNameSupportedByCallerSpeech("May", "May", undefined, true)).toBe(true);
    expect(isNameSupportedByCallerSpeech("Sam", "My name is Sam", undefined, false)).toBe(true);

    let step = 0;
    const h = await createToneHarness({
      llm: {
        name: "hallucinated-name-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "hn1", name: "add_item", arguments: { item: "Double Smash Burger", modifiers: ["Sea Salt Fries"] } },
                { id: "hn2", name: "set_name", arguments: { first_name: "May" } },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 24 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "hn3", name: "set_name", arguments: { first_name: "Sam" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    // Turn 1: caller says "May I get a Double Smash Burger with fries?" — never gave a name!
    const r1 = await h.say("May I get a Double Smash Burger with sea salt fries?");
    expect(h.core.getOrderTools()!.getCart().customerFirstName).toBeNull();
    expect(r1.toLowerCase()).toMatch(/name/);
    expect(r1).not.toContain("May");

    // Turn 2: caller answers the name prompt with "Sam" -> accepted and proceeds to read_back!
    const r2 = await h.say("Sam");
    expect(h.core.getOrderTools()!.getCart().customerFirstName).toBe("Sam");
    expect(r2).toContain("Sam");

    h.store.close();
  });

  it("Fix 2i (277602f1): after confirmation, 'No. Thank you.' says a warm goodbye and ends the call without looping", async () => {
    const h = await createToneHarness({
      llm: {
        name: "closing-goodbye-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "",
            toolCalls: [
              { id: "cg1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } },
              { id: "cg2", name: "set_name", arguments: { first_name: "Sam" } },
              { id: "cg3", name: "read_back", arguments: {} },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 25 },
          };
        },
      },
    });

    await h.say("Small margherita pizza for Sam.");
    await h.say("Yes.");
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");

    const byeReply = await h.say("No. Thank you.");
    expect(byeReply.toLowerCase()).toContain("thanks");
    expect(byeReply.toLowerCase()).toContain("have a great day");
    expect(byeReply.toLowerCase()).not.toContain("anything else");
    expect(h.getClosedReason()).toBe("end_call");

    h.store.close();
  });

  // ─── Section 2: Call eaf57610 fixes (j - l) ───────────────────────────────
  it("Fix 2j (eaf57610): side change confirms 'House Side Salad' by name, and an unavailable side suggests the closest side by name", async () => {
    let step = 0;
    const h = await createToneHarness({
      llm: {
        name: "side-change-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "sc1",
                  name: "add_item",
                  arguments: { item: "Double Smash Burger", modifiers: ["Sea Salt Fries"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 2) {
            // Model switches side to House Side Salad -> must confirm "House Side Salad" by name!
            return {
              text: "",
              toolCalls: [
                {
                  id: "sc2",
                  name: "change_item",
                  arguments: { match_item: "Double Smash Burger", modifiers: ["House Side Salad"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          // Model passes an unavailable side ("baked potato") -> offers closest side ("Sweet Potato Fries") by name
          return {
            text: "",
            toolCalls: [
              {
                id: "sc3",
                name: "change_item",
                arguments: { match_item: "Double Smash Burger", modifiers: ["baked potato"] },
              },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    await h.say("I'll take a Double Smash Burger with sea salt fries.");

    // Switching to House Side Salad confirms the side by name (not bare "Updated to a Double Smash Burger.")
    const rSwitched = await h.say("I don't want the sea salt fries. I want garden salad.");
    expect(rSwitched).toContain("House Side Salad");
    expect(rSwitched).toContain("Double Smash Burger");
    expect(rSwitched).not.toMatch(/^Updated to a Double Smash Burger\./);
    expect(
      h.core.getOrderTools()!.getCart().items[0]!.modifiers.map((m) => m.nameCopy)
    ).toEqual(["House Side Salad"]);

    // Unmatched side offers the closest available side by name
    const rSuggest = await h.say("Actually could you swap the side to a baked potato?");
    expect(rSuggest).toContain("Sweet Potato Fries");
    expect(rSuggest.toLowerCase()).toContain("instead");

    h.store.close();
  });

  it("Fix 2k (eaf57610): 'Could you add one of the option on the sides' lists pending burger's included-side options, not standalone Sides", async () => {
    let llmCalls = 0;
    const h = await createToneHarness({
      llm: {
        name: "pending-sides-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return {
            text: "",
            toolCalls: [{ id: "ps1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("I want a Double Smash Burger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.missingGroupName).toBe("Choice of Side");

    const reply = await h.say("Could you add one of the option on the sides");
    expect(llmCalls).toBe(1); // handled directly with 0 extra LLM rounds!
    expect(reply).toContain("Sea Salt Fries");
    expect(reply).toContain("Sweet Potato Fries");
    expect(reply).toContain("House Side Salad");
    expect(reply.toLowerCase()).toContain("crispy onion rings");
    expect(reply).not.toContain("Mac & Cheese");
    expect(reply).not.toContain("Broccolini");
    expect(reply).not.toContain("Mashed Potatoes");

    h.store.close();
  });

  it("Fix 2l (eaf57610): 'So I'll get the I'll get the crispy onion ring.' applies Crispy Onion Rings to pending Double Smash Burger instead of firing UNMENTIONED_ITEM", async () => {
    let step = 0;
    const h = await createToneHarness({
      llm: {
        name: "side-choice-guard-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "sg1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          // Model calls add_item("Crispy Onion Rings") as if standalone -> must apply to pending burger!
          return {
            text: "",
            toolCalls: [{ id: "sg2", name: "add_item", arguments: { item: "Crispy Onion Rings" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("I want a Double Smash Burger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");

    const reply = await h.say("So I'll get the I'll get the crispy onion ring.");
    expect(reply.toLowerCase()).not.toContain("what would you like to order");
    expect(reply).toContain("Double Smash Burger");
    expect(reply.toLowerCase()).toContain("crispy onion rings");

    const cart = h.core.getOrderTools()!.getCart();
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0]!.nameCopy).toBe("Double Smash Burger");
    expect(cart.items[0]!.modifiers.map((m) => m.nameCopy)).toEqual(["Crispy Onion Rings"]);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();

    h.store.close();
  });
});
