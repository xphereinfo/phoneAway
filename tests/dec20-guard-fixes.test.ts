import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { classifyUnmentionedItemSttMatch } from "../src/menu/menu-match-index.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import {
  extractSpokenCustomerName,
  isNameSupportedByCallerSpeech,
  isValidCustomerFirstName,
  OrderToolExecutor,
} from "../src/ordering/tools.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuItem, MenuSnapshotV1 } from "../src/types/menu.js";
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

const NOW_ISO = "2026-12-20T18:55:00.000Z";
const CALLER_HASH = "hash_dec20_caller";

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

function genericItem(id: string, name: string, nicknames: string[] = []): MenuItem {
  return {
    id,
    categoryId: "mains",
    name,
    description: name,
    priceCents: 1200,
    modifierGroupIds: [],
    allergens: [],
    allergenText: "",
    dietaryTags: [],
    available: true,
    is86: false,
    allowNotes: true,
    spokenNicknames: nicknames,
  };
}

function genericMenu(): MenuSnapshotV1 {
  return {
    schema: "menu.v1",
    version: 1,
    restaurantId: TEST_RESTAURANT.id,
    restaurantName: "Harbor Grill",
    currency: "USD",
    taxRateBps: 600,
    publishedAt: NOW_ISO,
    categories: [{ id: "mains", name: "Mains", sortOrder: 1 }],
    modifierGroups: [],
    items: [
      genericItem("grain-bowl", "Garden Grain Bowl", ["grain bowl"]),
      genericItem("citrus-chicken", "Citrus Herb Chicken", ["herb chicken"]),
      genericItem("miso-salmon", "Miso Glazed Salmon", ["miso salmon"]),
    ],
  };
}

async function seedStore(store: SqliteCallStore, snapshotId: string, menu: MenuSnapshotV1, callId: string) {
  const checksum = await computeMenuChecksum(menu);
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_DEC20",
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

async function createExecutor(menu: MenuSnapshotV1, callId: string) {
  const store = await SqliteCallStore.create();
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  await seedStore(store, snapshotId, menu, callId);
  const executor = new OrderToolExecutor({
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
  return { store, executor };
}

async function createSessionHarness(opts: { llm: LlmAdapter; menu?: MenuSnapshotV1 }) {
  const menu = opts.menu ?? (await loadTestMenu());
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_DEC20_${callId.slice(0, 8)}`;
  let clockMs = Date.parse(NOW_ISO);
  const store = await SqliteCallStore.create();
  await seedStore(store, snapshotId, menu, callId);

  const flux = new MockFlux();
  const spokenCalls: Array<{ text: string }> = [];
  const tts: TtsAdapter = {
    name: "mock-tts",
    async speak(text, o) {
      spokenCalls.push({ text });
      const audio = new Uint8Array(320).fill(0xaa);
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
    {
      callId,
      providerCallId,
      restaurant: TEST_RESTAURANT,
      callbackHash: CALLER_HASH,
    },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts,
      menuSource: {
        name: "mock-menu",
        async activeSnapshot() {
          return { snapshotId, checksum, menu };
        },
      },
      store,
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      streamTokenSecret: "dec20-secret",
      fillerDelayMs: 0,
      closeMarkGraceMs: 30,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({ send() {}, close() {} });
  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, "dec20-secret", 60, clockMs);
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_DEC20",
      start: { streamSid: "MZ_DEC20", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_DEC20", mark: { name: "greeting:0:end" } })
  );

  return {
    core,
    store,
    spokenCalls,
    async say(text: string) {
      clockMs += 1000;
      flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
      await core.flushPendingTurns();
      return spokenCalls[spokenCalls.length - 1]?.text ?? "";
    },
  };
}

describe("Dec 20 guard fixes: spelled names and STT mishearings", () => {
  it("reconstructs spaced spelled names and grounds set_name against them", async () => {
    expect(extractSpokenCustomerName("So it's p a m n a")).toBe("Pamna");
    expect(extractSpokenCustomerName("P a n n a. That is pallor.")).toBe("Panna");
    expect(extractSpokenCustomerName("n i l o y")).toBe("Niloy");
    expect(extractSpokenCustomerName("A N D R E W")).toBe("Andrew");

    expect(isNameSupportedByCallerSpeech("Pamna", "So it's p a m n a")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Panna", "P a n n a. That is pallor.")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Pamna", "P a n n a. That is pallor.")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Niloy", "n i l o y", undefined, true)).toBe(true);

    expect(isValidCustomerFirstName("spelling")).toBe(false);
    expect(isValidCustomerFirstName("saying")).toBe(false);
    expect(isValidCustomerFirstName("calling")).toBe(false);
    expect(isValidCustomerFirstName("unknown")).toBe(false);
    expect(isNameSupportedByCallerSpeech("spelling", "I'm spelling it")).toBe(false);
    expect(isNameSupportedByCallerSpeech("saying", "I'm saying Sam")).toBe(false);
    expect(isNameSupportedByCallerSpeech("calling", "I'm calling for pickup")).toBe(false);
    expect(extractSpokenCustomerName("I'm spelling")).toBeNull();

    const menu = await loadTestMenu();
    const { store, executor } = await createExecutor(menu, "44444444-4444-4444-8444-444444444444");

    const pamna = await executor.execute(
      { id: "n1", name: "set_name", arguments: { first_name: "Pamna" } },
      { turnId: 1, callerText: "So it's p a m n a", askedForName: true }
    );
    expect(pamna.ok).toBe(true);
    expect(executor.getCart().customerFirstName).toBe("Pamna");

    const recovered = await executor.execute(
      { id: "n2", name: "set_name", arguments: { first_name: null } },
      { turnId: 2, callerText: "P a n n a. That is pallor.", askedForName: true }
    );
    expect(recovered.ok).toBe(true);
    expect(executor.getCart().customerFirstName).toBe("Panna");

    for (const bad of ["spelling", "saying", "calling", "unknown"]) {
      const rejected = await executor.execute(
        { id: `bad-${bad}`, name: "set_name", arguments: { first_name: bad } },
        { turnId: 3, callerText: `I'm ${bad}`, askedForName: true }
      );
      expect(rejected.ok).toBe(false);
      expect(rejected.data["code"]).toBe("NAME_REQUIRED");
    }

    store.close();
  });

  it("accepts a unique STT mishearing and still blocks hallucinated items", async () => {
    const menu = await loadTestMenu();
    const smash = menu.items.find((item) => item.name === "Double Smash Burger")!;
    const pizza = menu.items.find((item) => item.name === "Wood-Fired Margherita Pizza")!;
    const liveUtterance = "Okay. I'll get the I'll get the double slice burger.";

    const accepted = classifyUnmentionedItemSttMatch(menu, liveUtterance, smash);
    expect(accepted.accept).toBe(true);
    expect(accepted.suggestion?.name).toBe("Double Smash Burger");

    const hallucinated = classifyUnmentionedItemSttMatch(menu, liveUtterance, pizza);
    expect(hallucinated.accept).toBe(false);
    expect(hallucinated.suggestion?.name).toBe("Double Smash Burger");

    const unmentioned = classifyUnmentionedItemSttMatch(menu, "I'm still deciding.", smash);
    expect(unmentioned.accept).toBe(false);
    expect(unmentioned.suggestion).toBeNull();

    const partial = classifyUnmentionedItemSttMatch(menu, "slice burger", smash);
    expect(partial.accept).toBe(false);
    expect(partial.suggestion?.name).toBe("Double Smash Burger");

    const generic = genericMenu();
    const grain = generic.items.find((item) => item.id === "grain-bowl")!;
    const citrus = generic.items.find((item) => item.id === "citrus-chicken")!;
    const genericHit = classifyUnmentionedItemSttMatch(generic, "I'll get the garden grain bow.", grain);
    expect(genericHit.accept).toBe(true);
    const genericMiss = classifyUnmentionedItemSttMatch(generic, "I'll get the garden grain bow.", citrus);
    expect(genericMiss.accept).toBe(false);
    expect(genericMiss.suggestion?.name).toBe("Garden Grain Bowl");
    const genericHallucination = classifyUnmentionedItemSttMatch(generic, "just water please", citrus);
    expect(genericHallucination.accept).toBe(false);
    expect(genericHallucination.suggestion).toBeNull();
  });

  it("lets add_item through for a unique smash/slice mishearing and asks Did you mean for a weaker miss", async () => {
    const h = await createSessionHarness({
      llm: {
        name: "stt-mishear-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "",
            toolCalls: [{ id: "a1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
            model: o.model,
            usage: { inputTokens: 20, outputTokens: 8 },
          };
        },
      },
    });

    const reply = await h.say("Okay. I'll get the I'll get the double slice burger.");
    expect(reply.toLowerCase()).not.toContain("what would you like to order");
    const pending = h.core.getOrderTools()!.getPendingItemSelection();
    const cartNames = h.core.getOrderTools()!.getCart().items.map((line) => line.nameCopy);
    expect(pending?.itemName === "Double Smash Burger" || cartNames.includes("Double Smash Burger")).toBe(
      true
    );
    h.store.close();

    const clarify = await createSessionHarness({
      llm: {
        name: "stt-clarify-llm",
        async respond(msgs, _tools, o) {
          const last = msgs[msgs.length - 1];
          if (last?.role === "tool" && typeof last.content === "string" && last.content.includes("UNMENTIONED_ITEM")) {
            return {
              text: "Did you mean the Double Smash Burger?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 12, outputTokens: 8 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "a2", name: "add_item", arguments: { item: "Double Smash Burger" } }],
            model: o.model,
            usage: { inputTokens: 20, outputTokens: 8 },
          };
        },
      },
    });
    const clarifyReply = await clarify.say("slice burger");
    expect(clarifyReply.toLowerCase()).toContain("did you mean");
    expect(clarifyReply).toContain("Double Smash Burger");
    expect(clarifyReply.toLowerCase()).not.toContain("what would you like to order");
    expect(clarify.core.getOrderTools()!.getCart().items).toHaveLength(0);
    clarify.store.close();

    const blocked = await createSessionHarness({
      llm: {
        name: "hallucinated-item-llm",
        async respond(msgs, _tools, o) {
          const last = msgs[msgs.length - 1];
          if (last?.role === "tool" && typeof last.content === "string" && last.content.includes("UNMENTIONED_ITEM")) {
            return {
              text: "What would you like to order?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 12, outputTokens: 8 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "a3", name: "add_item", arguments: { item: "Double Smash Burger" } }],
            model: o.model,
            usage: { inputTokens: 20, outputTokens: 8 },
          };
        },
      },
    });
    const blockedReply = await blocked.say("I'm still deciding.");
    expect(blocked.core.getOrderTools()!.getCart().items).toHaveLength(0);
    expect(blocked.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(blockedReply.toLowerCase()).toContain("what would you like to order");
    blocked.store.close();
  });

  it("accepts a generic non-Cedar STT miss on a synthetic menu", async () => {
    const menu = genericMenu();
    const h = await createSessionHarness({
      menu,
      llm: {
        name: "generic-stt-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "",
            toolCalls: [{ id: "g1", name: "add_item", arguments: { item: "Garden Grain Bowl" } }],
            model: o.model,
            usage: { inputTokens: 16, outputTokens: 8 },
          };
        },
      },
    });
    const reply = await h.say("I'll get the garden grain bow.");
    expect(reply.toLowerCase()).not.toContain("what would you like to order");
    expect(h.core.getOrderTools()!.getCart().items.map((line) => line.nameCopy)).toContain("Garden Grain Bowl");
    h.store.close();
  });
});
