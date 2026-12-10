import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import { OrderToolExecutor } from "../src/ordering/tools.js";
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

class ScriptedFlux implements SttSession {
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

async function loadTestMenu(): Promise<{ menu: MenuSnapshotV1; checksum: string }> {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  return { menu, checksum };
}

describe("Duplicate add_item guard (turn-scoped and idempotency_key)", () => {
  it("deduplicates identical add_item calls within the same turn, honors idempotency_key, and allows genuine repeat orders in later turns", async () => {
    const { menu, checksum } = await loadTestMenu();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444444";
    const nowIso = "2026-12-09T18:00:00.000Z";

    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_DEDUP",
      mode: "test",
      publishedE164: null,
      activeFrom: nowIso,
      activeTo: null,
    });
    store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);

    const executor = new OrderToolExecutor({
      callId,
      restaurant: TEST_RESTAURANT,
      menuSnapshotId: snapshotId,
      menu,
      engine: new DeterministicOrderEngine(),
      store,
      orderSink: new TicketOrderSinkAdapter(store),
      callbackHash: "hash_dedup",
      nowMs: () => Date.parse(nowIso),
    });

    // Turn 1: first add succeeds
    const first = await executor.execute(
      {
        id: "t1",
        name: "add_item",
        arguments: {
          item: "margherita pizza",
          size: "small",
          qty: 1,
          modifiers: ["Extra Fresh Mozzarella", "Cup-and-Char Pepperoni"],
        },
      },
      { turnId: 1 }
    );
    expect(first.ok).toBe(true);
    expect(first.data["deduplicated"]).toBeUndefined();
    expect(executor.getCart().items.length).toBe(1);

    // Turn 1 (same turn): duplicate with alias name + reversed modifier order -> deduplicated, returns current cart
    const dupSameTurn = await executor.execute(
      {
        id: "t2",
        name: "add_item",
        arguments: {
          item: "Wood-Fired Margherita Pizza",
          size: "Small 10 inch",
          qty: 1,
          modifiers: ["Cup-and-Char Pepperoni", "Extra Fresh Mozzarella"],
        },
      },
      { turnId: 1 }
    );
    expect(dupSameTurn.ok).toBe(true);
    expect(dupSameTurn.data["deduplicated"]).toBe(true);
    expect(dupSameTurn.data["duplicateReason"]).toBe("duplicate_in_turn");
    expect((dupSameTurn.data["items"] as unknown[]).length).toBe(1);
    expect(dupSameTurn.data["cart"]).toBeTruthy();
    expect(dupSameTurn.data["quote"]).toBeTruthy();
    expect(executor.getCart().items.length).toBe(1);

    // Turn 1 (same turn): DIFFERENT size of the same pizza IS allowed
    const diffSizeSameTurn = await executor.execute(
      {
        id: "t3",
        name: "add_item",
        arguments: {
          item: "Wood-Fired Margherita Pizza",
          size: "medium",
          qty: 1,
          modifiers: ["Extra Fresh Mozzarella", "Cup-and-Char Pepperoni"],
        },
      },
      { turnId: 1 }
    );
    expect(diffSizeSameTurn.ok).toBe(true);
    expect(diffSizeSameTurn.data["deduplicated"]).toBeUndefined();
    expect(executor.getCart().items.length).toBe(2);

    // Turn 2 (later caller turn): caller genuinely asks for the exact same small pizza again -> ALLOWED
    const laterTurnRepeat = await executor.execute(
      {
        id: "t4",
        name: "add_item",
        arguments: {
          item: "margherita pizza",
          size: "small",
          qty: 1,
          modifiers: ["Extra Fresh Mozzarella", "Cup-and-Char Pepperoni"],
          idempotency_key: "req-turn2-pizza",
        },
      },
      { turnId: 2 }
    );
    expect(laterTurnRepeat.ok).toBe(true);
    expect(laterTurnRepeat.data["deduplicated"]).toBeUndefined();
    expect(executor.getCart().items.length).toBe(3);

    // Turn 3: repeating the same idempotency_key even in a later turn is deduplicated
    const dupIdemKey = await executor.execute(
      {
        id: "t5",
        name: "add_item",
        arguments: {
          item: "margherita pizza",
          size: "small",
          qty: 1,
          modifiers: ["Extra Fresh Mozzarella", "Cup-and-Char Pepperoni"],
          idempotency_key: "req-turn2-pizza",
        },
      },
      { turnId: 3 }
    );
    expect(dupIdemKey.ok).toBe(true);
    expect(dupIdemKey.data["deduplicated"]).toBe(true);
    expect(dupIdemKey.data["duplicateReason"]).toBe("duplicate_idempotency_key");
    expect(executor.getCart().items.length).toBe(3);

    store.close();
  });

  it("prevents double-add in a simulated CallSessionCore turn while allowing a second identical item in a later caller turn", async () => {
    const { menu, checksum } = await loadTestMenu();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = crypto.randomUUID();
    const providerCallId = "CA_DEDUP_LIVE";
    let clockMs = Date.parse("2026-12-09T18:00:00.000Z");

    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_DEDUP",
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
      fromHash: "hash_live",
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
      voice: "asteria",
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

    const flux = new ScriptedFlux();
    let step = 0;
    const toolResultMessages: string[] = [];

    const scripted: Array<(msgs: LlmMessage[]) => { text: string; toolCalls?: LlmToolCall[] }> = [
      // Turn 1, round 0: LLM emits duplicate add_item calls in the same response (Llama benchmark quirk)
      () => ({
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "add_item",
            arguments: { item: "Wood-Fired Margherita Pizza", size: "Small", qty: 1 },
          },
          {
            id: "c2",
            name: "add_item",
            arguments: { item: "margherita pizza", size: "small", qty: 1 },
          },
        ],
      }),
      // Turn 1, round 1: LLM tries calling add_item a third time in the SAME caller turn
      (msgs) => {
        const lastTool = [...msgs].reverse().find((m) => m.role === "tool");
        if (lastTool) toolResultMessages.push(lastTool.content);
        return {
          text: "",
          toolCalls: [
            {
              id: "c3",
              name: "add_item",
              arguments: { item: "Wood-Fired Margherita Pizza", size: "Small", qty: 1 },
            },
          ],
        };
      },
      // Turn 1, round 2: LLM responds to caller
      (msgs) => {
        const lastTool = [...msgs].reverse().find((m) => m.role === "tool");
        if (lastTool) toolResultMessages.push(lastTool.content);
        return {
          text: "I've added one small Margherita pizza. Would you like anything else?",
        };
      },
      // Turn 2, round 0: Caller genuinely asks to add another identical small Margherita pizza
      () => ({
        text: "",
        toolCalls: [
          {
            id: "c4",
            name: "add_item",
            arguments: { item: "Wood-Fired Margherita Pizza", size: "Small", qty: 1 },
          },
        ],
      }),
      // Turn 2, round 1: LLM confirms second pizza added
      () => ({
        text: "Got it, I've added a second small Margherita pizza.",
      }),
    ];

    const llm: LlmAdapter = {
      name: "scripted-dedup-llm",
      async respond(messages, _tools, opts) {
        const res = scripted[step++]!(messages);
        return {
          text: res.text,
          toolCalls: res.toolCalls ?? [],
          model: opts.model,
          usage: { inputTokens: 300, outputTokens: 25, ttftMs: 120 },
        };
      },
    };

    const core = new CallSessionCore(
      { callId, providerCallId, restaurant: TEST_RESTAURANT },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: { name: "mock-flux", async open() { return flux; } },
        llm,
        tts: {
          name: "mock-tts",
          async speak(text, o) {
            return {
              audio: new Uint8Array(160).fill(0xff),
              characters: text.length,
              firstAudioMs: 40,
              model: o.model,
              voice: o.voice,
            };
          },
        },
        menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
        store,
        config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
        streamTokenSecret: "dedup-stream-secret",
        nowMs: () => clockMs,
      }
    );

    core.attachSocket({ send: () => {}, close: () => {} });
    const startToken = await mintStreamToken(
      providerCallId,
      TEST_RESTAURANT.id,
      "dedup-stream-secret",
      60,
      clockMs
    );
    await core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_DEDUP",
        start: {
          streamSid: "MZ_DEDUP",
          callSid: providerCallId,
          customParameters: { t: startToken },
        },
      })
    );

    // Caller Turn 1: one pizza requested + price question (so follow-up LLM round runs and attempts a 3rd add) -> still only 1 in cart
    clockMs += 1000;
    flux.emit({
      type: "turnEnd",
      text: "I'd like a small Margherita pizza please, and how much is it?",
      confidence: 0.96,
      timestampMs: clockMs,
    });
    await core.flushPendingTurns();

    expect(core.getOrderTools()!.getCart().items.length).toBe(1);
    expect(toolResultMessages.length).toBe(2);
    expect(JSON.parse(toolResultMessages[0]!)["deduplicated"]).toBe(true);
    expect(JSON.parse(toolResultMessages[1]!)["deduplicated"]).toBe(true);

    // Caller Turn 2: caller genuinely asks for another identical small Margherita pizza -> 2 in cart
    clockMs += 1500;
    flux.emit({
      type: "turnEnd",
      text: "Actually, add one more small Margherita pizza too.",
      confidence: 0.96,
      timestampMs: clockMs,
    });
    await core.flushPendingTurns();

    expect(core.getOrderTools()!.getCart().items.length).toBe(2);
    store.close();
  });

  it("deduplicates repeated search_menu, set_pickup_time, get_cart, and remove_item calls in the same turn and resets on a new turn", async () => {
    const { menu, checksum } = await loadTestMenu();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444455";
    const nowIso = "2026-12-09T18:00:00.000Z"; // Wed 1:00 PM EST

    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_DEDUP_ALL",
      mode: "test",
      publishedE164: null,
      activeFrom: nowIso,
      activeTo: null,
    });
    store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);

    const executor = new OrderToolExecutor({
      callId,
      restaurant: TEST_RESTAURANT,
      menuSnapshotId: snapshotId,
      menu,
      engine: new DeterministicOrderEngine(),
      store,
      orderSink: new TicketOrderSinkAdapter(store),
      callbackHash: "hash_dedup_all",
      nowMs: () => Date.parse(nowIso),
    });

    // 1. Duplicate search_menu in Turn 1 reuses first result
    const s1 = await executor.execute(
      { id: "sm1", name: "search_menu", arguments: { query: "Sandwiches & Wraps" } },
      { turnId: 1 }
    );
    expect(s1.ok).toBe(true);
    expect(s1.data["deduplicated"]).toBeUndefined();

    const s2 = await executor.execute(
      { id: "sm2", name: "search_menu", arguments: { query: "  sandwiches & wraps " } },
      { turnId: 1 }
    );
    expect(s2.ok).toBe(true);
    expect(s2.toolCallId).toBe("sm2");
    expect(s2.data["deduplicated"]).toBe(true);
    expect(s2.data["matches"]).toEqual(s1.data["matches"]);

    // 2. Duplicate set_pickup_time in Turn 1 (even with reordered keys) reuses first result
    const p1 = await executor.execute(
      {
        id: "pt1",
        name: "set_pickup_time",
        arguments: { mode: "scheduled", local_date: "2026-12-10", local_time: "12:00" },
      },
      { turnId: 1 }
    );
    expect(p1.ok).toBe(true);
    expect(p1.data["deduplicated"]).toBeUndefined();

    const p2 = await executor.execute(
      {
        id: "pt2",
        name: "set_pickup_time",
        arguments: { local_time: "12:00", local_date: "2026-12-10", mode: "scheduled" },
      },
      { turnId: 1 }
    );
    expect(p2.ok).toBe(true);
    expect(p2.toolCallId).toBe("pt2");
    expect(p2.data["deduplicated"]).toBe(true);
    expect(p2.data["pickupAtUtc"]).toBe(p1.data["pickupAtUtc"]);

    // 3. Duplicate remove_item in same turn does NOT double-remove quantity
    await executor.execute(
      { id: "a1", name: "add_item", arguments: { item: "Cane Sugar Cola", qty: 2 } },
      { turnId: 1 }
    );
    const r1 = await executor.execute(
      { id: "rm1", name: "remove_item", arguments: { match_item: "Cane Sugar Cola", qty_to_remove: 1 } },
      { turnId: 1 }
    );
    expect(r1.ok).toBe(true);
    expect(executor.getCart().items[0]!.qty).toBe(1);

    const r2 = await executor.execute(
      { id: "rm2", name: "remove_item", arguments: { match_item: "Cane Sugar Cola", qty_to_remove: 1 } },
      { turnId: 1 }
    );
    expect(r2.ok).toBe(true);
    expect(r2.data["deduplicated"]).toBe(true);
    expect(executor.getCart().items.length).toBe(1);
    expect(executor.getCart().items[0]!.qty).toBe(1);

    // 4. get_cart caches within same turn, then invalidates after cart mutation
    const g1 = await executor.execute({ id: "gc1", name: "get_cart", arguments: {} }, { turnId: 1 });
    const g2 = await executor.execute({ id: "gc2", name: "get_cart", arguments: {} }, { turnId: 1 });
    expect(g2.data["deduplicated"]).toBe(true);
    expect((g1.data["items"] as unknown[]).length).toBe(1);

    await executor.execute(
      { id: "a2", name: "add_item", arguments: { item: "Margherita Pizza", size: "small" } },
      { turnId: 1 }
    );
    const g3 = await executor.execute({ id: "gc3", name: "get_cart", arguments: {} }, { turnId: 1 });
    expect(g3.data["deduplicated"]).toBeUndefined();
    expect((g3.data["items"] as unknown[]).length).toBe(2);

    // 5. Next caller turn (Turn 2) clears per-turn tool cache so search_menu runs fresh
    const s3 = await executor.execute(
      { id: "sm3", name: "search_menu", arguments: { query: "Sandwiches & Wraps" } },
      { turnId: 2 }
    );
    expect(s3.ok).toBe(true);
    expect(s3.data["deduplicated"]).toBeUndefined();

    store.close();
  });
});
