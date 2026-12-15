import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import {
  detectBroadCategoryListQuestion,
  packSizeCaveat,
  searchMenu,
} from "../src/menu/menu-search.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import { OrderToolExecutor } from "../src/ordering/tools.js";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import { D1KvCallStore } from "../src/storage/call-store.js";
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

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

async function makeExecutor(menu: MenuSnapshotV1) {
  const store = await SqliteCallStore.create();
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const nowIso = "2026-12-09T18:00:00.000Z";
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_D14",
    mode: "test",
    publishedE164: null,
    activeFrom: nowIso,
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, await computeMenuChecksum(menu), menu.items.length, menu.publishedAt);
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId: "CA_D14",
    fromHash: "hash_d14",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: nowIso,
    answeredAt: nowIso,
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
    createdAt: nowIso,
  });
  const executor = new OrderToolExecutor({
    callId,
    restaurant: TEST_RESTAURANT,
    menuSnapshotId: snapshotId,
    menu,
    engine: new DeterministicOrderEngine(),
    store,
    orderSink: new TicketOrderSinkAdapter(store),
    callbackHash: null,
    nowMs: () => Date.parse(nowIso),
  });
  return { executor, store };
}

class MockFlux implements SttSession {
  readonly listeners = new Set<SttEventListener>();
  sendAudio(): void {}
  onEvent(l: SttEventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e: SttEvent): void {
    for (const l of this.listeners) l(e);
  }
  getAudioSeconds(): number {
    return 4;
  }
  async close(): Promise<void> {}
}

async function createHarness(opts: { llm: LlmAdapter; tts?: TtsAdapter }) {
  const menu = await loadTestMenu();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = crypto.randomUUID();
  const callId = crypto.randomUUID();
  const providerCallId = `CA_D14_${callId.slice(0, 8)}`;
  let clockMs = Date.parse("2026-12-09T18:00:00.000Z");
  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_D14S",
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
    fromHash: "hash_d14",
    fromMasked: "***-***-0100",
    forwardedFromMasked: null,
    startedAt: new Date(clockMs).toISOString(),
    answeredAt: new Date(clockMs).toISOString(),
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
    createdAt: new Date(clockMs).toISOString(),
  });
  const flux = new MockFlux();
  const spoken: string[] = [];
  const tts: TtsAdapter = opts.tts ?? {
    name: "mock-tts",
    async speak(text) {
      spoken.push(text);
      return {
        audio: new Uint8Array(320).fill(0x7f),
        characters: text.length,
        estimatedNeurons: 1,
        firstAudioMs: 5,
        model: "test",
        voice: "helena",
        streamed: true,
      };
    },
  };
  const secret = "test-stream-secret-d14";
  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 120, clockMs);
  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_d14" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts,
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: secret,
      fillerDelayMs: 0,
      closeMarkGraceMs: 20,
      nowMs: () => clockMs,
    }
  );
  core.attachSocket({ send() {}, close() {} });
  const startPromise = core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_D14",
      start: { streamSid: "MZ_D14", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  return {
    core,
    store,
    flux,
    spoken,
    menu,
    startPromise,
    finishStart: async () => {
      await startPromise;
      await core.handleRawStreamMessage(
        JSON.stringify({ event: "mark", streamSid: "MZ_D14", mark: { name: "greeting:0:end" } })
      );
    },
    say: async (text: string) => {
      clockMs += 800;
      flux.emit({ type: "turnEnd", text, confidence: 0.9, timestampMs: clockMs, transcriptConfidence: 0.9 });
      await core.flushPendingTurns();
      return spoken[spoken.length - 1] ?? "";
    },
  };
}

const quietLlm: LlmAdapter = {
  name: "quiet",
  async respond(_m, _t, o) {
    return { text: "Unexpected model call", toolCalls: [], model: o.model, usage: { inputTokens: 1, outputTokens: 1 } };
  },
};

describe("December 14 call failures", () => {
  it("keeps an unmatched extra-cheese request as a note and says so", async () => {
    const menu = await loadTestMenu();
    const { executor, store } = await makeExecutor(menu);
    const added = await executor.execute(
      {
        id: "cheese",
        name: "add_item",
        arguments: {
          item: "Double Smash Burger",
          modifiers: ["Crispy Onion Rings", "extra cheese"],
        },
      },
      {
        callerText: "Crispy onion ring.",
        recentCallerText: "And also on the burger, could you add extra cheese?",
      }
    );
    expect(added.ok).toBe(true);
    const line = executor.getCart().items[0]!;
    expect(line.modifiers.map((m) => m.nameCopy)).toEqual(["Crispy Onion Rings"]);
    expect(line.note?.toLowerCase()).toContain("extra cheese");
    expect(String(added.data["message"]).toLowerCase()).toContain("extra cheese");
    expect(String(added.data["message"]).toLowerCase()).not.toMatch(/added a double smash burger with crispy onion rings\.$/);
    store.close();
  });

  it("does not fill cook temperature the caller never chose", async () => {
    const menu = await loadTestMenu();
    const { executor, store } = await makeExecutor(menu);
    const added = await executor.execute(
      {
        id: "temp",
        name: "add_item",
        arguments: {
          item: "Mushroom Swiss Burger",
          modifiers: ["Medium Rare", "Crispy Onion Rings"],
        },
      },
      { callerText: "I want the crispy onion rings." }
    );
    expect(added.ok).toBe(false);
    expect(added.data["code"]).toBe("MISSING_REQUIRED_MODIFIER");
    expect(executor.getCart().items).toHaveLength(0);
    expect(executor.getPendingItemSelection()?.itemName).toBe("Mushroom Swiss Burger");
    expect(String(added.data["message"]).toLowerCase()).toContain("cooked");
    expect(executor.getPendingItemSelection()?.modifiersSoFar.join(" ").toLowerCase() ?? "").not.toContain("medium rare");
    store.close();
  });

  it("rejects I and Mild, then asks the caller to spell the name", async () => {
    const menu = await loadTestMenu();
    const { executor, store } = await makeExecutor(menu);
    const first = await executor.execute(
      { id: "n1", name: "set_name", arguments: { first_name: "I" } },
      { callerText: "I'm", askedForName: true }
    );
    expect(first.ok).toBe(false);
    expect(executor.getCart().customerFirstName).toBeNull();
    const second = await executor.execute(
      { id: "n2", name: "set_name", arguments: { first_name: "Mild" } },
      { callerText: "Can you confirm that, Mild", askedForName: true }
    );
    expect(second.ok).toBe(false);
    expect(String(second.data["message"]).toLowerCase()).toContain("spell");
    expect(executor.getCart().customerFirstName).toBeNull();
    const may = await executor.execute(
      { id: "n3", name: "set_name", arguments: { first_name: "May" } },
      { callerText: "No thank you", askedForName: true }
    );
    expect(may.ok).toBe(false);
    expect(executor.getCart().customerFirstName).toBeNull();
    store.close();
  });

  it("blocks read-back when a named dish never reached the cart", async () => {
    const menu = await loadTestMenu();
    const { executor, store } = await makeExecutor(menu);
    await executor.execute(
      {
        id: "pizza",
        name: "add_item",
        arguments: { item: "Smoky BBQ Chicken Pizza", size: "Large" },
      },
      { callerText: "I want a large smoky barbecue chicken pizza and twelve wings." }
    );
    const read = await executor.execute(
      { id: "rb", name: "read_back", arguments: {} },
      { callerText: "That's all." }
    );
    expect(read.ok).toBe(false);
    expect(read.data["code"]).toBe("MISSING_MENTIONED_DISH");
    expect(String(read.data["message"]).toLowerCase()).toContain("wings");
    store.close();
  });

  it("matches barbecue burger, keeps smash off mashed potatoes, and lists every burger", async () => {
    const menu = await loadTestMenu();
    const bbq = searchMenu(menu, "I want a barbecue burger, not a cheeseburger", 5);
    expect(bbq[0]?.item.name).toBe("Smokehouse BBQ Bacon Burger");
    expect(bbq[0]?.item.name.toLowerCase()).not.toContain("cheese");

    const smashed = searchMenu(menu, "smashed burger", 6);
    expect(smashed[0]?.item.name).toBe("Double Smash Burger");
    expect(smashed.map((m) => m.item.name)).not.toContain("Roasted Garlic Mashed Potatoes");

    const sides = searchMenu(menu, "sides", 8);
    const sideSearchViaCategory = detectBroadCategoryListQuestion(menu, "what sides do you have");
    expect(sideSearchViaCategory?.items.every((i) => i.categoryId === "cat-sides")).toBe(true);
    expect(sideSearchViaCategory?.items.some((i) => /pizza|burger/i.test(i.name))).toBe(false);
    expect(sides.length).toBeGreaterThan(0);

    const burgers = detectBroadCategoryListQuestion(menu, "What burgers do you have?");
    expect(burgers?.items.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        "Smokehouse BBQ Bacon Burger",
        "Spicy Jalapeno Pepper Jack Burger",
        "Cedar Classic Cheeseburger",
        "Double Smash Burger",
      ])
    );
    expect(burgers?.items.length).toBe(8);

    const ginger = menu.items.find((i) => i.name === "Spicy Ginger Beer")!;
    expect(packSizeCaveat("two liter ginger ale", ginger)).toMatch(/single bottle/i);
    expect(packSizeCaveat("two liter ginger ale", ginger)).toMatch(/not a two-liter/i);
  });

  it("adds the wings from a two-dish sentence and does not invent a second burger", async () => {
    let step = 0;
    const h = await createHarness({
      llm: {
        name: "two-dish",
        async respond(_m, _t, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "p1", name: "add_item", arguments: { item: "Smoky BBQ Chicken Pizza", size: "Large" } },
              ],
              model: o.model,
              usage: { inputTokens: 10, outputTokens: 10 },
            };
          }
          if (step === 2) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "b1",
                  name: "add_item",
                  arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings", "No Cheese"] },
                },
                { id: "b2", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } },
              ],
              model: o.model,
              usage: { inputTokens: 10, outputTokens: 10 },
            };
          }
          return { text: "ok", toolCalls: [], model: o.model, usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
    await h.finishStart();
    const both = await h.say("I want a large smoky barbecue chicken pizza and twelve wings.");
    expect(both.toLowerCase()).toContain("wing");
    const names = h.core.getOrderTools()!.getCart().items.map((i) => i.nameCopy);
    const pending = h.core.getOrderTools()!.getPendingItemSelection()?.itemName ?? "";
    const queued = h.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName);
    expect([...names, pending, ...queued].join(" ")).toMatch(/wing/i);
    expect(both.toLowerCase()).not.toContain("go right ahead, what would you like to order");

    await h.say("Actually the double smash burger.");
    const reply = await h.say(
      "I'll get the crispy onion ring, and I wanna make an adjustment to my burger. Could you not put any cheese on my burger?"
    );
    expect(reply.toLowerCase()).not.toContain("how would you like the cedar classic");
    const cartNames = h.core.getOrderTools()!.getCart().items.map((i) => i.nameCopy);
    expect(cartNames.filter((n) => n.includes("Burger"))).not.toContain("Cedar Classic Cheeseburger");
    const stillPending = h.core.getOrderTools()!.getPendingItemSelection()?.itemName ?? "";
    expect(stillPending).not.toBe("Cedar Classic Cheeseburger");
    h.store.close();
  });

  it("treats Hello mid-order as a nudge and closes once the caller is done", async () => {
    let step = 0;
    const h = await createHarness({
      llm: {
        name: "close",
        async respond(_m, _t, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "a1",
                  name: "add_item",
                  arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 8, outputTokens: 8 },
            };
          }
          return { text: "Anything else I can help with?", toolCalls: [{ id: "c2", name: "confirm_order", arguments: { caller_confirmed: true } }], model: o.model, usage: { inputTokens: 4, outputTokens: 4 } };
        },
      },
    });
    await h.finishStart();
    await h.say("Double smash burger with crispy onion rings.");
    const hello = await h.say("Hello?");
    expect(hello.toLowerCase()).toContain("i'm right here");
    expect(hello.toLowerCase()).not.toContain("what can i get started");

    const nameAsk = await h.say("That'll be all.");
    expect(nameAsk.toLowerCase()).toContain("name");
    const read = await h.say("Sam");
    expect(read.toLowerCase()).toContain("sam");
    const confirmed = await h.say("Yes.");
    expect(confirmed.toLowerCase()).toContain("you're all set");
    const goodbye = await h.say("That'll be all.");
    expect(goodbye.toLowerCase()).not.toContain("anything else");
    expect(goodbye.toLowerCase()).toMatch(/thanks|great day/);
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");
    h.store.close();
  });

  it("waits through a name fragment and does not answer it with menu items", async () => {
    const h = await createHarness({ llm: quietLlm });
    await h.finishStart();
    h.core.getOrderTools()!.getCart().items;
    const tools = h.core.getOrderTools()!;
    await tools.execute(
      {
        id: "seed",
        name: "add_item",
        arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"] },
      },
      { callerText: "double smash burger with onion rings" }
    );
    const ask = await h.say("That's everything.");
    expect(ask.toLowerCase()).toContain("name");

    h.flux.emit({ type: "turnEnd", text: "I'm", confidence: 0.8, timestampMs: Date.now(), transcriptConfidence: 0.8 });
    h.flux.emit({ type: "turnEnd", text: "Muhammad", confidence: 0.9, timestampMs: Date.now(), transcriptConfidence: 0.9 });
    await h.core.flushPendingTurns();
    const named = h.spoken[h.spoken.length - 1] ?? "";
    expect(named.toLowerCase()).toContain("muhammad");
    expect(named.toLowerCase()).not.toMatch(/for sides|mac & cheese|drinks & desserts/);
    expect(h.core.getOrderTools()!.getCart().customerFirstName).toBe("Muhammad");
    h.store.close();
  });

  it("speaks the disclosure before a Hello that arrives while the greeting is still synthesizing", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const spoken: string[] = [];
    const flux = new MockFlux();
    const menu = await loadTestMenu();
    const checksum = await computeMenuChecksum(menu);
    const snapshotId = crypto.randomUUID();
    const callId = crypto.randomUUID();
    const providerCallId = `CA_GR_${callId.slice(0, 8)}`;
    const clockMs = Date.parse("2026-12-09T18:00:00.000Z");
    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_GR",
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
      fromHash: "hash_gr",
      fromMasked: "***-***-0100",
      forwardedFromMasked: null,
      startedAt: new Date(clockMs).toISOString(),
      answeredAt: new Date(clockMs).toISOString(),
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
      createdAt: new Date(clockMs).toISOString(),
    });
    const secret = "test-stream-secret-gr";
    const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 120, clockMs);
    const core = new CallSessionCore(
      { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: null },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: { name: "mock-flux", async open() { return flux; } },
        llm: quietLlm,
        tts: {
          name: "slow-greeting",
          async speak(text) {
            spoken.push(text);
            if (text.toLowerCase().includes("recorded")) await gate;
            return {
              audio: new Uint8Array(160).fill(0x7f),
              characters: text.length,
              estimatedNeurons: 1,
              firstAudioMs: 20,
              model: "test",
              voice: "helena",
              streamed: false,
            };
          },
        },
        menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
        store,
        config: parseRuntimeConfig({}),
        streamTokenSecret: secret,
        fillerDelayMs: 0,
        nowMs: () => clockMs,
      }
    );
    core.attachSocket({ send() {}, close() {} });
    const startPromise = core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_GR",
        start: { streamSid: "MZ_GR", callSid: providerCallId, customParameters: { t: token } },
      })
    );
    for (let i = 0; i < 50 && (spoken.length === 0 || flux.listeners.size === 0); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    flux.emit({ type: "turnEnd", text: "Hello?", confidence: 0.9, timestampMs: clockMs, transcriptConfidence: 0.9 });
    release();
    await startPromise;
    expect(spoken[0]?.toLowerCase()).toContain("recorded");
    expect(spoken.some((line) => /what can i get started/i.test(line))).toBe(false);
    store.close();
  });

  it("caches greeting audio in KV when R2 is absent", async () => {
    const kv = {
      store: new Map<string, string>(),
      async get(key: string) {
        return this.store.get(key) ?? null;
      },
      async put(key: string, value: string) {
        this.store.set(key, value);
      },
      async delete(key: string) {
        this.store.delete(key);
      },
    };
    const store = new D1KvCallStore({} as D1Database, kv as unknown as KVNamespace, undefined);
    const audio = new Uint8Array([1, 2, 3, 4, 5]);
    await store.putCachedGreetingAudio("rest:greeting:v1", audio);
    expect(await store.getCachedGreetingAudio("rest:greeting:v1")).toEqual(audio);
    expect(store.isRecordingEnabled()).toBe(false);
  });
});
