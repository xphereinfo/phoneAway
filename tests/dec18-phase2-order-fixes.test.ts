import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmRespondOptions, LlmResponse } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { LlmTimeoutError } from "../src/adapters/workers-ai-llm.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { callerExplicitlyNamedItem, normalizeMenuQuerySynonyms } from "../src/menu/menu-search.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { modifierOptionsFittingSpeech, resolveMenuItem } from "../src/ordering/order-engine.js";
import {
  extractSpokenCustomerName,
  isValidCustomerFirstName,
  type OrderToolExecutor,
} from "../src/ordering/tools.js";
import { extractExplicitDishes } from "../src/ordering/utterance-dishes.js";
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

const NOW = "2026-12-18T18:00:00.000Z";
const STREAM_SECRET = "test-stream-secret-dec18";

function okLlmResponse(
  text: string,
  toolCalls: LlmResponse["toolCalls"] = []
): LlmResponse {
  return {
    text,
    toolCalls,
    model: "test-llm",
    usage: { inputTokens: 100, outputTokens: 20, estimatedNeurons: 5 },
  };
}

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

class MockFlux implements SttSession {
  readonly listeners = new Set<SttEventListener>();
  sendAudio(): void {}
  onEvent(listener: SttEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: SttEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  getAudioSeconds(): number {
    return 1;
  }
  async close(): Promise<void> {}
}

async function createSessionHarness(
  menu: MenuSnapshotV1,
  llm: LlmAdapter,
  options?: {
    storeWrapper?: (store: SqliteCallStore) => SqliteCallStore;
    llmTimeoutMs?: number;
  }
) {
  const baseStore = await SqliteCallStore.create();
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  baseStore.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_D18",
    mode: "test",
    publishedE164: null,
    activeFrom: NOW,
    activeTo: null,
  });
  const checksum = await computeMenuChecksum(menu);
  baseStore.seedMenuSnapshot(
    snapshotId,
    TEST_RESTAURANT.id,
    1,
    checksum,
    menu.items.length,
    menu.publishedAt
  );
  const callId = crypto.randomUUID();
  const providerCallId = `CA_${callId.slice(0, 8)}`;
  await baseStore.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId,
    fromHash: "hash_d18",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: NOW,
    answeredAt: NOW,
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "test",
    ttsModel: "@cf/deepgram/aura-2-en",
    voice: "helena",
    configVersion: "v0.1",
    latencyP50Ms: null,
    latencyP95Ms: null,
    bargeIns: 0,
    falseBargeIns: 0,
    neuronsUsed: 0,
    estCostMicrousd: 0,
    recordingR2Key: null,
    retentionUntil: null,
    evalConsent: false,
    createdAt: NOW,
  });

  const store = options?.storeWrapper ? options.storeWrapper(baseStore) : baseStore;
  const flux = new MockFlux();
  const spokenReplies: string[] = [];
  const transferredReasons: string[] = [];
  const baseConfig = parseRuntimeConfig({
    ENVIRONMENT: "staging",
    TTS_VOICE: "helena",
    LLM_TIMEOUT_MS: String(options?.llmTimeoutMs ?? 4000),
  });

  const telephony = new TwilioTelephonyAdapter();
  const origTransfer = telephony.transfer.bind(telephony);
  telephony.transfer = (toE164: string, announcement?: string) => {
    transferredReasons.push(announcement ?? toE164);
    return origTransfer(toE164, announcement);
  };

  let clock = Date.parse(NOW);
  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: null },
    {
      telephony,
      stt: { name: "mock-stt", open: async () => flux },
      llm,
      tts: {
        name: "mock-tts",
        speak: async (text) => {
          spokenReplies.push(text);
          return {
            audio: new Uint8Array(800).fill(0x7f),
            characters: text.length,
            estimatedNeurons: 1,
            firstAudioMs: 5,
            model: "test",
            voice: "helena",
            streamed: true,
          };
        },
      },
      menuSource: {
        name: "mock-menu",
        activeSnapshot: async () => ({
          snapshotId,
          checksum,
          menu,
        }),
      },
      store,
      config: baseConfig,
      streamTokenSecret: STREAM_SECRET,
      fillerDelayMs: 0,
      prewarmFiller: false,
      closeMarkGraceMs: 10,
      nowMs: () => clock,
    }
  );

  const token = await mintStreamToken(
    providerCallId,
    TEST_RESTAURANT.id,
    STREAM_SECRET,
    120,
    clock
  );

  core.attachSocket({
    send: () => {},
    close: () => {},
  });

  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_D18",
      start: {
        streamSid: "MZ_D18",
        callSid: providerCallId,
        customParameters: { t: token },
      },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_D18", mark: { name: "greeting:0:end" } })
  );

  async function say(text: string): Promise<string> {
    const before = spokenReplies.length;
    clock += 1000;
    flux.emit({
      type: "turnEnd",
      text,
      confidence: 0.99,
      timestampMs: clock,
      transcriptConfidence: 0.99,
    });
    await core.flushPendingTurns();
    return spokenReplies.slice(before).join(" ").trim();
  }

  function getOrderTools(): OrderToolExecutor {
    return core.getOrderTools()!;
  }

  return {
    core,
    store: baseStore,
    callId,
    flux,
    say,
    spokenReplies,
    transferredReasons,
    getOrderTools,
  };
}

describe("Phase 2 Dec 16-18 staging order-accuracy fixes (all 6 issues)", () => {
  it("Issue 1: blocks unrequested Cane Sugar Cola, honors soup Bowl & melt side without re-asking, deduplicates cross-turn soup adds, and refuses premature transfer on 'You got it completely wrong.'", async () => {
    const menu = await loadTestMenu();

    // 1a. Utterance extraction: "bowl" is captured for soup; "three" in "three-cheese sourdough melt" is NOT a size
    const extracted = extractExplicitDishes(
      "I'd like a bowl of tomato basil soup and a three-cheese sourdough melt.",
      menu
    );
    expect(extracted.dishes.map((d) => ({ id: d.item.id, size: d.sizeQuery }))).toEqual([
      { id: "item-tomato-soup", size: "bowl" },
      { id: "item-grilled-cheese", size: undefined },
    ]);

    let turn = 0;
    const llm: LlmAdapter = {
      name: "mock-issue1",
      respond: async () => {
        turn++;
        if (turn === 1) {
          // Model adds soup (with bowl) AND hallucinates unrequested Cane Sugar Cola
          return okLlmResponse("", [
            {
              id: "t1-soup",
              name: "add_item",
              arguments: { item: "Roasted Tomato Basil Soup", size: "Bowl" },
            },
            {
              id: "t1-cola",
              name: "add_item",
              arguments: { item: "Cane Sugar Cola" },
            },
          ]);
        }
        if (turn === 2) {
          // Caller answered "Sea salt fries." for the pending melt side, but LLM forgets to pass the modifier
          return okLlmResponse("What side would you like with the Three-Cheese Sourdough Melt?");
        }
        if (turn === 3) {
          // Model accidentally re-adds the already-in-cart soup on a later turn before reading back
          return okLlmResponse("", [
            {
              id: "t3-dup-soup",
              name: "add_item",
              arguments: { item: "Roasted Tomato Basil Soup", size: "Bowl" },
            },
          ]);
        }
        if (turn === 4) {
          return okLlmResponse("All set! Anything else for your order?");
        }
        if (turn === 5) {
          // Caller complains "You got it completely wrong." -> LLM wrongly tries to transfer
          return okLlmResponse("", [
            { id: "t5-xfer", name: "transfer", arguments: { reason: "caller_unhappy" } },
          ]);
        }
        return okLlmResponse("", [{ id: "t6-rb", name: "read_back", arguments: {} }]);
      },
    };

    const h = await createSessionHarness(menu, llm);

    // Turn 1: Soup added (bowl), Cane Sugar Cola blocked, Three-Cheese Sourdough Melt auto-added & asks for side
    const r1 = await h.say("I'd like a bowl of tomato basil soup and a three-cheese sourdough melt.");
    expect(h.getOrderTools().getCart().items.some((i) => i.itemRef === "item-craft-cola")).toBe(false);
    expect(h.getOrderTools().getCart().items.filter((i) => i.itemRef === "item-tomato-soup")).toHaveLength(1);
    expect(h.getOrderTools().getCart().items[0]?.sizeCopy).toBe("Bowl");
    expect(h.getOrderTools().getPendingItemSelection()?.itemId).toBe("item-grilled-cheese");
    expect(r1.toLowerCase()).toMatch(/side/);

    // Turn 2: Caller answers "Sea salt fries." -> rescued even though LLM returned plain text re-asking side!
    const r2 = await h.say("Sea salt fries.");
    expect(h.getOrderTools().getPendingItemSelection()).toBeNull();
    expect(h.getOrderTools().getCart().items).toHaveLength(2);
    const meltLine = h.getOrderTools().getCart().items.find((i) => i.itemRef === "item-grilled-cheese");
    expect(meltLine?.modifiers.some((m) => m.nameCopy === "Sea Salt Fries")).toBe(true);
    expect(r2.toLowerCase()).toContain("three-cheese sourdough melt");
    expect(r2.toLowerCase()).not.toContain("what side would you like");

    // Turn 3: Accidental duplicate add_item for soup on a later turn is deduplicated (still 1 soup, no cola!)
    await h.say("That sounds right.");
    expect(h.getOrderTools().getCart().items.filter((i) => i.itemRef === "item-tomato-soup")).toHaveLength(1);
    expect(h.getOrderTools().getCart().items).toHaveLength(2);

    // Turn 4: Caller says "You got it completely wrong." -> refuses transfer, offers to fix order!
    const rWrong = await h.say("You got it completely wrong.");
    expect(h.transferredReasons).toHaveLength(0);
    expect(rWrong.toLowerCase()).toMatch(/fix your order|take off or change/);

    // Verify read-back lists soup and melt ONCE each, never cola
    await h.getOrderTools().execute({ id: "sn", name: "set_name", arguments: { first_name: "Alex" } });
    const rb = await h.getOrderTools().execute({ id: "rb", name: "read_back", arguments: {} });
    expect(rb.ok).toBe(true);
    const script = rb.mandatorySpokenText ?? "";
    expect(script.match(/Roasted Tomato Basil Soup/g)?.length).toBe(1);
    expect(script.match(/Three-Cheese Sourdough Melt/g)?.length).toBe(1);
    expect(script).not.toContain("Cane Sugar Cola");
  });

  it("Issue 2: maps 'Caesar's classic cheeseburger' to ONLY Cedar Classic Cheeseburger and answers 'what's my order?' with a read-back before any open question", async () => {
    const menu = await loadTestMenu();

    // Normalization & single-phrase extraction never split into Classic Romaine Caesar
    expect(normalizeMenuQuerySynonyms("Caesar's classic cheeseburger")).toBe("cedar classic cheeseburger");
    const res = resolveMenuItem(menu, "Caesar's classic cheeseburger");
    expect(res.kind).toBe("matched");
    if (res.kind === "matched") {
      expect(res.item.id).toBe("item-classic-burger");
    }
    const caesarSalad = menu.items.find((i) => i.id === "item-caesar-salad")!;
    expect(callerExplicitlyNamedItem("Caesar's classic cheeseburger", caesarSalad)).toBe(false);

    const extracted = extractExplicitDishes("I want a Caesar's classic cheeseburger.", menu);
    expect(extracted.dishes.map((d) => d.item.id)).toEqual(["item-classic-burger"]);

    let llmCalls = 0;
    const llm: LlmAdapter = {
      name: "mock-issue2",
      respond: async () => {
        llmCalls++;
        if (llmCalls === 1) {
          // Even if the model tries to add BOTH Cedar Classic Cheeseburger AND Classic Romaine Caesar
          return okLlmResponse("", [
            { id: "c1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } },
            { id: "c2", name: "add_item", arguments: { item: "Classic Romaine Caesar" } },
          ]);
        }
        return okLlmResponse("What size would you like?");
      },
    };

    const h = await createSessionHarness(menu, llm);

    // Turn 1: Only Cedar Classic Cheeseburger is started; Classic Romaine Caesar is blocked
    await h.say("I'd like a Caesar's classic cheeseburger.");
    expect(h.getOrderTools().getCart().items).toHaveLength(0);
    expect(h.getOrderTools().getPendingItemSelection()?.itemId).toBe("item-classic-burger");
    expect(h.getOrderTools().isItemQueued("item-caesar-salad")).toBe(false);

    // Turn 2: "what's my order?" runs with ZERO LLM calls, reads back the pending burger FIRST,
    // and puts the open cook-temperature question AFTER the order summary!
    const llmBeforeSummary = llmCalls;
    const summaryReply = await h.say("What's my order?");
    expect(llmCalls).toBe(llmBeforeSummary); // 0 LLM calls
    const idxBurger = summaryReply.indexOf("Cedar Classic Cheeseburger");
    const idxQuestion = summaryReply.toLowerCase().indexOf("cooked");
    expect(idxBurger).toBeGreaterThan(-1);
    expect(idxQuestion).toBeGreaterThan(idxBurger);
  });

  it("Issue 3: matches 'grilled chicken' to Grilled Chicken Breast (never 10 oz Grilled Top Sirloin) and applies later 'creamy dressing' updates cleanly", async () => {
    const menu = await loadTestMenu();

    // Unit check: "grilled chicken" must NOT match 10 oz Grilled Top Sirloin
    const sirloin = menu.items.find((i) => i.id === "item-sirloin-steak")!;
    expect(callerExplicitlyNamedItem("grilled chicken", sirloin)).toBe(false);

    // Unit check: "creamy dressing" on mg-dressing resolves ONLY to Creamy Caesar (never No Dressing)
    const dressingGroup = menu.modifierGroups.find((g) => g.id === "mg-dressing")!;
    expect(
      modifierOptionsFittingSpeech(dressingGroup, "creamy dressing", menu).map((o) => o.name)
    ).toEqual(["Creamy Caesar"]);

    // Unit check: ambiguous "grilled" alone does not silently guess Grilled Chicken Breast
    const proteinGroup = menu.modifierGroups.find((g) => g.id === "mg-salad-protein")!;
    expect(modifierOptionsFittingSpeech(proteinGroup, "grilled", menu)).toEqual([]);
    expect(
      modifierOptionsFittingSpeech(proteinGroup, "grilled chicken", menu).map((o) => o.name)
    ).toEqual(["Grilled Chicken Breast"]);

    let turn = 0;
    const llm: LlmAdapter = {
      name: "mock-issue3",
      respond: async () => {
        turn++;
        if (turn === 1) {
          return okLlmResponse("", [
            { id: "s1", name: "add_item", arguments: { item: "Classic Romaine Caesar", size: "Full" } },
          ]);
        }
        if (turn === 2) {
          // Caller says "add grilled chicken" -> LLM mistakenly tries to add 10 oz Grilled Top Sirloin!
          return okLlmResponse("", [
            { id: "s2", name: "add_item", arguments: { item: "10 oz Grilled Top Sirloin" } },
          ]);
        }
        if (turn === 3) {
          // Caller asks for "creamy dressing" -> LLM ignores it in plain text without calling change_item
          return okLlmResponse("Anything else for you?");
        }
        return okLlmResponse("Anything else?");
      },
    };

    const h = await createSessionHarness(menu, llm);

    // Turn 1: Add Full Classic Romaine Caesar
    await h.say("Can I get a full Caesar salad?");
    expect(h.getOrderTools().getCart().items).toHaveLength(1);
    expect(h.getOrderTools().getCart().items[0]?.itemRef).toBe("item-caesar-salad");

    // Turn 2: "Add grilled chicken" -> sirloin is BLOCKED, and Grilled Chicken Breast is added to the Caesar salad!
    const rProt = await h.say("Add grilled chicken to that.");
    expect(h.getOrderTools().getCart().items).toHaveLength(1);
    expect(h.getOrderTools().getCart().items.some((i) => i.itemRef === "item-sirloin-steak")).toBe(false);
    expect(
      h.getOrderTools().getCart().items[0]?.modifiers.some((m) => m.nameCopy === "Grilled Chicken Breast")
    ).toBe(true);
    expect(rProt).toContain("Grilled Chicken Breast");

    // Turn 3: "Actually, can I get creamy dressing on it?" -> rescued and saved on Caesar salad + confirmed!
    const rDress = await h.say("Actually, can I get creamy dressing on it?");
    expect(h.getOrderTools().getCart().items[0]?.note).toContain("creamy dressing");
    expect(rDress.toLowerCase()).toContain("creamy dressing");
  });

  it("Issue 4: adds requested 'Diet Coke' on polite '?' orders and plain-text misses, and includes it in read-back", async () => {
    const menu = await loadTestMenu();
    let llmTurn = 0;
    const llm: LlmAdapter = {
      name: "mock-issue4",
      respond: async () => {
        llmTurn++;
        if (llmTurn === 1) {
          // Caller orders a burger and a Diet Coke with trailing '?' -> LLM only adds the burger
          return okLlmResponse("", [
            {
              id: "d1",
              name: "add_item",
              arguments: {
                item: "Cedar Classic Cheeseburger",
                modifiers: ["Medium", "Sea Salt Fries"],
              },
            },
          ]);
        }
        return okLlmResponse("Sure, I got that!");
      },
    };

    const h = await createSessionHarness(menu, llm);

    // Turn 1: "Can I get a Cedar Classic Cheeseburger medium with sea salt fries and a Diet Coke?"
    await h.say("Can I get a Cedar Classic Cheeseburger medium with sea salt fries and a Diet Coke?");
    expect(h.getOrderTools().getCart().items.some((i) => i.itemRef === "item-classic-burger")).toBe(true);
    expect(h.getOrderTools().getCart().items.some((i) => i.itemRef === "item-craft-cola")).toBe(true);

    // Verify read-back includes Cane Sugar Cola
    await h.getOrderTools().execute({ id: "sn", name: "set_name", arguments: { first_name: "Alex" } });
    const rb = await h.getOrderTools().execute({ id: "rb", name: "read_back", arguments: {} });
    expect(rb.ok).toBe(true);
    expect(rb.mandatorySpokenText).toContain("Cane Sugar Cola");

    // Also verify standalone "Can I get a Diet Coke?" when LLM replies in plain text without calling add_item
    const plainLlm: LlmAdapter = {
      name: "mock-issue4-plain",
      respond: async () => okLlmResponse("Sure thing, I added a Diet Coke."),
    };
    const h2 = await createSessionHarness(menu, plainLlm);
    const rDrink = await h2.say("Can I get a Diet Coke?");
    expect(h2.getOrderTools().getCart().items.some((i) => i.itemRef === "item-craft-cola")).toBe(true);
    expect(rDrink).toContain("Cane Sugar Cola");
  });

  it("Issue 5: strips fillers ('I'm', 'It's', 'My name is', 'This is'), never stores 'I'm', captures 'Alex' once, and never re-asks", async () => {
    // Unit validation checks
    expect(isValidCustomerFirstName("I'm")).toBe(false);
    expect(isValidCustomerFirstName("It's")).toBe(false);
    expect(isValidCustomerFirstName("That's")).toBe(false);
    expect(extractSpokenCustomerName("I'm")).toBeNull();
    expect(extractSpokenCustomerName("I'm Alex")).toBe("Alex");
    expect(extractSpokenCustomerName("It's Alex")).toBe("Alex");
    expect(extractSpokenCustomerName("My name is Alex")).toBe("Alex");
    expect(extractSpokenCustomerName("This is Alex")).toBe("Alex");
    expect(extractSpokenCustomerName("Alex")).toBe("Alex");

    const menu = await loadTestMenu();
    let llmCalls = 0;
    const llm: LlmAdapter = {
      name: "mock-issue5",
      respond: async () => {
        llmCalls++;
        if (llmCalls === 1) {
          return okLlmResponse("", [
            { id: "n1", name: "add_item", arguments: { item: "Cane Sugar Cola" } },
          ]);
        }
        return okLlmResponse("Anything else?");
      },
    };

    const h = await createSessionHarness(menu, llm);
    await h.say("Can I get a Diet Coke?");

    // Even if LLM calls set_name("I'm") on lone "I'm", it MUST be rejected and never stored
    const badName = await h.getOrderTools().execute(
      { id: "bad", name: "set_name", arguments: { first_name: "I'm" } },
      { turnId: 98, callerText: "I'm", askedForName: true }
    );
    expect(badName.ok).toBe(false);
    expect(h.getOrderTools().getCart().customerFirstName).toBeNull();

    // Even if LLM mistakenly passes "I'm" when caller said "I'm Alex", handleSetName recovers "Alex"
    const recovered = await h.getOrderTools().execute(
      { id: "rec", name: "set_name", arguments: { first_name: "I'm" } },
      { turnId: 99, callerText: "I'm Alex", askedForName: true }
    );
    expect(recovered.ok).toBe(true);
    expect(h.getOrderTools().getCart().customerFirstName).toBe("Alex");

    // Full conversation test: "That's all" asks for name -> "I'm Alex" saves "Alex" once and reads back (never re-asks!)
    const h2 = await createSessionHarness(menu, {
      name: "mock-issue5-full",
      respond: async () =>
        okLlmResponse("", [{ id: "c1", name: "add_item", arguments: { item: "Cane Sugar Cola" } }]),
    });
    await h2.say("Can I get a Cane Sugar Cola?");
    const askName = await h2.say("That's all.");
    expect(askName.toLowerCase()).toContain("name");

    const afterName = await h2.say("I'm Alex.");
    expect(h2.getOrderTools().getCart().customerFirstName).toBe("Alex");
    expect(afterName).toContain("Alex");
    expect(afterName.toLowerCase()).not.toContain("what name should i put");
  });

  it("Issue 6: overlaps caller-turn D1 writes with LLM startup, direct-speaks get_cart in 1 round, and tightens Round-0 retry timeout caps", async () => {
    const menu = await loadTestMenu();
    const events: string[] = [];
    const seenOptions: LlmRespondOptions[] = [];
    let attemptNum = 0;

    const llm: LlmAdapter = {
      name: "mock-issue6",
      respond: async (_messages, _tools, options) => {
        events.push("llm_start");
        seenOptions.push(options);
        attemptNum++;
        if (attemptNum <= 2) {
          throw new LlmTimeoutError(options.timeoutMs ?? 4000);
        }
        return okLlmResponse("", [{ id: "gc1", name: "get_cart", arguments: {} }]);
      },
    };

    const h = await createSessionHarness(menu, llm, {
      llmTimeoutMs: 4000,
      storeWrapper: (baseStore) => {
        const origRecord = baseStore.recordCallTurn.bind(baseStore);
        baseStore.recordCallTurn = async (turn) => {
          if (turn.speaker === "caller") {
            events.push("caller_write_start");
            await new Promise((r) => setTimeout(r, 60));
            await origRecord(turn);
            events.push("caller_write_done");
            return;
          }
          events.push("agent_write_start");
          await origRecord(turn);
        };
        return baseStore;
      },
    });

    // Clear greeting event
    events.length = 0;
    const reply = await h.say("Check my items please.");

    // 1. Concurrent caller-turn write: LLM started BEFORE caller D1 write finished, yet caller write
    //    completed BEFORE agent turn was written (strict D1 ordering preserved!)
    expect(events.indexOf("llm_start")).toBeGreaterThan(-1);
    expect(events.indexOf("caller_write_done")).toBeGreaterThan(events.indexOf("llm_start"));
    expect(events.indexOf("agent_write_start")).toBeGreaterThan(events.indexOf("caller_write_done"));

    // 2. Direct-speak get_cart: succeeded on attempt 3 with NO Round 2 LLM call (total 3 calls, 1 round)
    expect(seenOptions).toHaveLength(3);
    expect(reply.toLowerCase()).toContain("anything on your order yet");

    // 3. Tighter retry timeout caps & output token caps on attempt 1 (2200ms / 100) and attempt 2 (1800ms / 90)
    expect(seenOptions[0]?.timeoutMs).toBe(4000);
    expect(seenOptions[0]?.maxTokens).toBe(140);
    expect(seenOptions[1]?.timeoutMs).toBe(2200);
    expect(seenOptions[1]?.maxTokens).toBe(100);
    expect(seenOptions[2]?.timeoutMs).toBe(1800);
    expect(seenOptions[2]?.maxTokens).toBe(90);
  });
});
