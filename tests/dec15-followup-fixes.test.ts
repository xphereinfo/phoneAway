import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { LlmTimeoutError } from "../src/adapters/workers-ai-llm.js";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import {
  CallSessionCore,
  isCallerHoldRequest,
  shouldReplayUnheardReply,
} from "../src/durable-objects/call-session-core.js";
import { buildFluxKeyterms } from "../src/menu/menu-search.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine, resolveMenuItem } from "../src/ordering/order-engine.js";
import { buildReadbackScript } from "../src/ordering/readback.js";
import {
  confirmationLine,
  nameQuestionVariant,
  readbackOpener,
  speakItemPhrase,
} from "../src/ordering/spoken-order.js";
import { OrderToolExecutor } from "../src/ordering/tools.js";
import { DRAFT_ORDER_NUMBER_BASE } from "../src/storage/call-store.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { ConfirmedOrder, Restaurant } from "../src/types/domain.js";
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

const NOW = "2026-12-09T18:00:00.000Z";

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

async function makeStore(menu: MenuSnapshotV1) {
  const store = await SqliteCallStore.create();
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_D15",
    mode: "test",
    publishedE164: null,
    activeFrom: NOW,
    activeTo: null,
  });
  store.seedMenuSnapshot(
    snapshotId,
    TEST_RESTAURANT.id,
    1,
    await computeMenuChecksum(menu),
    menu.items.length,
    menu.publishedAt
  );
  return { store, snapshotId };
}

async function startCall(store: SqliteCallStore, snapshotId: string, callId: string) {
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId: `CA_${callId.slice(0, 8)}`,
    fromHash: "hash_d15",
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
}

function makeExecutor(store: SqliteCallStore, snapshotId: string, menu: MenuSnapshotV1, callId: string) {
  return new OrderToolExecutor({
    callId,
    restaurant: TEST_RESTAURANT,
    menuSnapshotId: snapshotId,
    menu,
    engine: new DeterministicOrderEngine(),
    store,
    orderSink: new TicketOrderSinkAdapter(store),
    callbackHash: null,
    nowMs: () => Date.parse(NOW),
  });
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

describe("December 15 follow-up fixes", () => {
  it("asks when seasoned fries or a large pizza could be more than one item", async () => {
    const menu = await loadTestMenu();
    const pizzas = resolveMenuItem(menu, "a large pizza");
    expect(pizzas.kind).toBe("ambiguous");
    if (pizzas.kind === "ambiguous") {
      const names = pizzas.candidates.map((item) => item.name);
      expect(names).toContain("Smoky BBQ Chicken Pizza");
      expect(names).toContain("Buffalo Chicken Flatbread Pizza");
    }
    const named = resolveMenuItem(menu, "smoky barbecue chicken pizza");
    expect(named.kind).toBe("matched");
    if (named.kind === "matched") expect(named.item.name).toBe("Smoky BBQ Chicken Pizza");

    const { store, snapshotId } = await makeStore(menu);
    const callId = crypto.randomUUID();
    await startCall(store, snapshotId, callId);
    const executor = makeExecutor(store, snapshotId, menu, callId);

    const guessedPizza = await executor.execute(
      { id: "pz", name: "add_item", arguments: { item: "Smoky BBQ Chicken Pizza", size: "Large" } },
      { callerText: "I want a large pizza." }
    );
    expect(guessedPizza.ok).toBe(false);
    expect(guessedPizza.data["code"]).toBe("ITEM_AMBIGUOUS");
    expect(String(guessedPizza.data["message"]).toLowerCase()).toMatch(/which|did you mean/);
    expect(executor.getCart().items).toHaveLength(0);

    const namedPizza = await executor.execute(
      { id: "pz2", name: "add_item", arguments: { item: "Smoky BBQ Chicken Pizza", size: "Large" } },
      { callerText: "I want the large smoky barbecue chicken pizza." }
    );
    expect(namedPizza.ok).toBe(true);

    const pending = await executor.execute(
      { id: "bg", name: "add_item", arguments: { item: "Double Smash Burger" } },
      { callerText: "I want the double smash burger." }
    );
    expect(pending.ok).toBe(false);
    expect(pending.data["code"]).toBe("MISSING_REQUIRED_MODIFIER");

    const guessedFries = await executor.execute(
      {
        id: "fr",
        name: "add_item",
        arguments: { item: "Double Smash Burger", modifiers: ["Sweet Potato Fries"] },
      },
      { callerText: "Seasoned fries, please." }
    );
    expect(guessedFries.ok).toBe(false);
    expect(guessedFries.data["code"]).toBe("MODIFIER_AMBIGUOUS");
    expect(String(guessedFries.data["message"])).toMatch(/Sea Salt Fries/);
    expect(String(guessedFries.data["message"])).toMatch(/Sweet Potato Fries/);
    expect(executor.getCart().items).toHaveLength(1);

    const sweet = await executor.execute(
      {
        id: "fr2",
        name: "add_item",
        arguments: { item: "Double Smash Burger", modifiers: ["Sweet Potato Fries"] },
      },
      { callerText: "Sweet potato fries, please." }
    );
    expect(sweet.ok).toBe(true);
    expect(executor.getCart().items[1]?.modifiers.map((mod) => mod.nameCopy)).toContain("Sweet Potato Fries");
    store.close();
  });

  it("says every modifier and note back when the item is added and at read-back", async () => {
    const menu = await loadTestMenu();
    const { store, snapshotId } = await makeStore(menu);
    const callId = crypto.randomUUID();
    await startCall(store, snapshotId, callId);
    const executor = makeExecutor(store, snapshotId, menu, callId);
    const added = await executor.execute(
      {
        id: "bg",
        name: "add_item",
        arguments: {
          item: "Double Smash Burger",
          modifiers: ["Crispy Onion Rings", "No Cheese"],
        },
      },
      {
        callerText:
          "I'll get the crispy onion ring, and could you not put any cheese on my burger?",
      }
    );
    expect(added.ok).toBe(true);
    const line = executor.getCart().items[0]!;
    expect(line.modifiers.map((mod) => mod.nameCopy)).toContain("Crispy Onion Rings");
    expect(line.note?.toLowerCase()).toMatch(/cheese/);
    const spoken = String(added.data["message"]).toLowerCase();
    expect(spoken).toMatch(/onion rings/);
    expect(spoken).toMatch(/cheese/);
    expect(spoken).not.toMatch(/with note/);

    await executor.execute(
      { id: "nm", name: "set_name", arguments: { first_name: "Sam" } },
      { callerText: "Sam", askedForName: true }
    );
    const read = await executor.execute({ id: "rb", name: "read_back", arguments: {} }, { callerText: "That's all." });
    expect(read.ok).toBe(true);
    const script = String(read.mandatorySpokenText ?? read.data["message"]).toLowerCase();
    expect(script).toMatch(/onion rings/);
    expect(script).toMatch(/cheese/);
    expect(script).not.toMatch(/with note/);
    expect(script).toMatch(/sam/);
    store.close();
  });

  it("assigns order numbers only when an order is confirmed, and keeps them unique", async () => {
    const menu = await loadTestMenu();
    const { store, snapshotId } = await makeStore(menu);

    const draftCall = crypto.randomUUID();
    await startCall(store, snapshotId, draftCall);
    const draftTools = makeExecutor(store, snapshotId, menu, draftCall);
    await draftTools.execute(
      {
        id: "d1",
        name: "add_item",
        arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"] },
      },
      { callerText: "double smash burger with crispy onion rings" }
    );
    const draft = await draftTools.saveDraftIfUnconfirmed();
    expect(draft).not.toBeNull();
    expect(draft!.orderNumber).toBeGreaterThanOrEqual(DRAFT_ORDER_NUMBER_BASE);
    expect(draft!.status).toBe("draft");

    const secondDraftCall = crypto.randomUUID();
    await startCall(store, snapshotId, secondDraftCall);
    const secondDraft = makeExecutor(store, snapshotId, menu, secondDraftCall);
    await secondDraft.execute(
      {
        id: "d2",
        name: "add_item",
        arguments: { item: "Classic Chicken Parmesan" },
      },
      { callerText: "classic chicken parmesan" }
    );
    const draft2 = await secondDraft.saveDraftIfUnconfirmed();
    expect(draft2!.orderNumber).toBeGreaterThan(draft!.orderNumber);

    async function confirmOne(label: string): Promise<number> {
      const callId = crypto.randomUUID();
      await startCall(store, snapshotId, callId);
      const tools = makeExecutor(store, snapshotId, menu, callId);
      const added = await tools.execute(
        {
          id: `${label}-add`,
          name: "add_item",
          arguments: { item: "Double Smash Burger", modifiers: ["Sea Salt Fries"] },
        },
        { callerText: "double smash burger with sea salt fries" }
      );
      expect(added.ok).toBe(true);
      await tools.execute(
        { id: `${label}-name`, name: "set_name", arguments: { first_name: "Sam" } },
        { callerText: "Sam", askedForName: true }
      );
      const read = await tools.execute(
        { id: `${label}-rb`, name: "read_back", arguments: {} },
        { callerText: "That's all." }
      );
      expect(read.ok).toBe(true);
      const confirmed = await tools.execute(
        { id: `${label}-ok`, name: "confirm_order", arguments: { caller_confirmed: true } },
        { callerText: "Yes." }
      );
      expect(confirmed.ok).toBe(true);
      return Number((confirmed.data["order"] as ConfirmedOrder).orderNumber);
    }

    expect(await confirmOne("first")).toBe(1);
    expect(await confirmOne("second")).toBe(2);

    const existingCall = crypto.randomUUID();
    await startCall(store, snapshotId, existingCall);
    const existing: ConfirmedOrder = {
      id: crypto.randomUUID(),
      restaurantId: TEST_RESTAURANT.id,
      callId: existingCall,
      orderNumber: 4,
      status: "submitted",
      idempotencyKey: `${existingCall}:seed`,
      customerFirstName: "Pat",
      callbackHash: null,
      pickupAt: NOW,
      isScheduled: false,
      subtotalCents: 1000,
      taxCents: 60,
      totalCents: 1060,
      payment: "pay_at_pickup",
      menuSnapshotId: snapshotId,
      readbackConfirmedAt: NOW,
      externalRef: null,
      items: [],
      createdAt: NOW,
    };
    await store.saveOrderIdempotent(existing);
    expect(await confirmOne("after-existing")).toBe(5);

    store.db
      .prepare(`UPDATE "order" SET order_number = 1 WHERE id = ?`)
      .run(draft!.id);
    const skipped = await store.getNextDailyOrderNumber(TEST_RESTAURANT.id, NOW.slice(0, 10), "confirmed");
    expect(skipped).toBeGreaterThan(5);
    expect(skipped).not.toBe(1);
    store.close();
  });

  it("varies the scripted lines and says modifiers the way a person would", () => {
    const nameQuestions = new Set(
      ["alpha", "bravo", "call-3", "delta", "echo", "foxtrot", "golf", "hotel"].map((id) =>
        nameQuestionVariant(id, 0, 0)
      )
    );
    expect(nameQuestions.size).toBeGreaterThan(1);
    for (const question of nameQuestions) expect(question.toLowerCase()).toMatch(/name/);
    expect(nameQuestionVariant("alpha", 0, 2).toLowerCase()).toMatch(/spell/);

    const openers = new Set(["c1", "c2", "c3", "c4", "c5", "c6"].map((id) => readbackOpener("Sam", id)));
    expect(openers.size).toBeGreaterThan(1);
    for (const opener of openers) expect(opener).toContain("Sam");

    const confirmations = new Set(
      ["c1", "c2", "c3", "c4", "c5"].map((id) =>
        confirmationLine({
          customerFirstName: "Sam",
          orderNumber: 2,
          pickupPhrase: "ready in about 20 minutes",
          totalSpoken: "eighteen oh one",
          seed: id,
        })
      )
    );
    expect(confirmations.size).toBeGreaterThan(1);
    for (const line of confirmations) {
      expect(line).toContain("You're all set, Sam");
      expect(line).toContain("2");
      expect(line.toLowerCase()).toMatch(/anything else/);
      expect(line).toContain("eighteen oh one");
    }

    const phrase = speakItemPhrase(
      {
        qty: 1,
        nameCopy: "Double Smash Burger",
        modifiers: [{ nameCopy: "Well Done" }, { nameCopy: "Crispy Onion Rings" }],
        note: "no cheese",
      },
      "one"
    );
    expect(phrase.toLowerCase()).toContain("cooked well done");
    expect(phrase.toLowerCase()).toContain("with crispy onion rings");
    expect(phrase.toLowerCase()).toContain("no cheese");
    expect(phrase.toLowerCase()).not.toContain("with note");

    const script = buildReadbackScript(
      {
        items: [
          {
            lineId: "1",
            itemRef: "item",
            nameCopy: "Double Smash Burger",
            sizeId: null,
            sizeCopy: null,
            qty: 1,
            unitPriceCents: 1699,
            modifiers: [
              {
                modifierGroupId: "mg",
                modifierOptionId: "opt",
                nameCopy: "Crispy Onion Rings",
                priceCents: 200,
              },
            ],
            note: "hold cheese",
          },
        ],
        customerFirstName: "Sam",
        pickupAt: NOW,
        isScheduled: false,
        restaurantId: TEST_RESTAURANT.id,
        menuSnapshotId: "snapshot",
      },
      { subtotalCents: 1899, taxCents: 114, totalCents: 2013, itemCount: 1 },
      TEST_RESTAURANT,
      "about 20 minutes",
      "seed-a"
    );
    expect(script.script.toLowerCase()).toContain("onion rings");
    expect(script.script.toLowerCase()).toMatch(/no cheese|hold cheese/);
    expect(script.script.toLowerCase()).not.toContain("with note");
  });

  it("waits on one moment, merges a quick follow-up, replays a reply that never played, and retries a clear line quietly", async () => {
    expect(isCallerHoldRequest("One moment.")).toBe(true);
    expect(isCallerHoldRequest("Seasoned fries, please.")).toBe(false);
    expect(shouldReplayUnheardReply("uh")).toBe(true);
    expect(shouldReplayUnheardReply("Hello?")).toBe(true);
    expect(shouldReplayUnheardReply("Muhammad")).toBe(false);

    const menu = await loadTestMenu();
    const { store, snapshotId } = await makeStore(menu);
    const callId = crypto.randomUUID();
    await startCall(store, snapshotId, callId);
    const flux = new MockFlux();
    const spoken: string[] = [];
    let gateNameSpeech = true;
    let releaseAbort: (() => void) | null = null;
    const nameSpeechStarted = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    let clockMs = Date.parse(NOW);
    const providerCallId = `CA_${callId.slice(0, 8)}`;
    const secret = "test-stream-secret-d15";
    const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 120, clockMs);
    let llmCalls = 0;
    const llm: LlmAdapter = {
      name: "flaky",
      async respond(_messages, _tools, options) {
        llmCalls++;
        if (llmCalls < 3) throw new LlmTimeoutError(4000);
        return {
          text: "",
          toolCalls: [
            {
              id: "tea",
              name: "add_item",
              arguments: { item: "Fresh-Brewed Black Iced Tea", size: "Regular" },
            },
          ],
          model: options.model,
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      },
    };
    const core = new CallSessionCore(
      { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: null },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: { name: "mock-flux", async open() { return flux; } },
        llm,
        tts: {
          name: "gated",
          async speak(text, options) {
            if (gateNameSpeech && /name/i.test(text)) {
              gateNameSpeech = false;
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, 3000);
                options?.signal?.addEventListener("abort", () => {
                  clearTimeout(timer);
                  reject(new DOMException("aborted", "AbortError"));
                });
                releaseAbort?.();
              });
            }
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
        },
        menuSource: {
          name: "mock-menu",
          async activeSnapshot() {
            return { snapshotId, checksum: await computeMenuChecksum(menu), menu };
          },
        },
        store,
        config: parseRuntimeConfig({}),
        streamTokenSecret: secret,
        fillerDelayMs: 0,
        closeMarkGraceMs: 20,
        nowMs: () => clockMs,
      }
    );
    core.attachSocket({ send() {}, close() {} });
    const started = core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_D15",
        start: { streamSid: "MZ_D15", callSid: providerCallId, customParameters: { t: token } },
      })
    );
    await started;
    await core.handleRawStreamMessage(
      JSON.stringify({ event: "mark", streamSid: "MZ_D15", mark: { name: "greeting:0:end" } })
    );

    const tools = core.getOrderTools()!;
    await tools.execute(
      {
        id: "seed",
        name: "add_item",
        arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"] },
      },
      { callerText: "double smash burger with crispy onion rings" }
    );

    clockMs += 500;
    const asking = (async () => {
      flux.emit({
        type: "turnEnd",
        text: "That's everything.",
        confidence: 0.9,
        timestampMs: clockMs,
        transcriptConfidence: 0.9,
      });
      await core.flushPendingTurns();
    })();
    await nameSpeechStarted;
    flux.emit({ type: "turnStart", text: "Wait, the name is Alex", timestampMs: clockMs + 10 });
    await asking;

    const cutOff = store.db
      .prepare(
        `SELECT interrupted, heard_until_ms, text_redacted FROM call_turn
         WHERE call_id = ? AND speaker = 'agent' AND interrupted = 1`
      )
      .all(callId) as Array<{ interrupted: number; heard_until_ms: number | null; text_redacted: string }>;
    expect(cutOff.length).toBeGreaterThan(0);
    expect(cutOff.some((turn) => turn.heard_until_ms === 0 && /name/i.test(turn.text_redacted))).toBe(true);

    clockMs += 500;
    flux.emit({
      type: "turnEnd",
      text: "uh",
      confidence: 0.8,
      timestampMs: clockMs,
      transcriptConfidence: 0.8,
    });
    await core.flushPendingTurns();
    expect(spoken[spoken.length - 1]?.toLowerCase()).toMatch(/name/);

    clockMs += 500;
    flux.emit({
      type: "turnEnd",
      text: "One moment.",
      confidence: 0.9,
      timestampMs: clockMs,
      transcriptConfidence: 0.9,
    });
    await core.flushPendingTurns();
    const held = spoken[spoken.length - 1] ?? "";
    expect(held.toLowerCase()).not.toMatch(/name/);
    expect(held.toLowerCase()).toMatch(/time|here|ready/);

    clockMs += 200;
    flux.emit({
      type: "turnEnd",
      text: "I want the",
      confidence: 0.8,
      timestampMs: clockMs,
      transcriptConfidence: 0.8,
    });
    flux.emit({
      type: "turnEnd",
      text: "black iced tea",
      confidence: 0.9,
      timestampMs: clockMs + 50,
      transcriptConfidence: 0.9,
    });
    await core.flushPendingTurns();
    const callerTurns = store.db
      .prepare(`SELECT text_redacted FROM call_turn WHERE call_id = ? AND speaker = 'caller'`)
      .all(callId) as Array<{ text_redacted: string }>;
    expect(callerTurns.some((turn) => /i want the black iced tea/i.test(turn.text_redacted))).toBe(true);
    expect(spoken.some((line) => /iced tea/i.test(line))).toBe(true);
    expect(spoken.some((line) => /hiccup/i.test(line))).toBe(false);

    await core.finalize("test");
    const metrics = store.db
      .prepare(`SELECT barge_ins, false_barge_ins FROM call WHERE id = ?`)
      .get(callId) as { barge_ins: number; false_barge_ins: number };
    expect(metrics.false_barge_ins).toBeGreaterThan(0);
    store.close();
  });

  it("sends menu names and common first names as Flux keyterms without a new secret", async () => {
    const menu = await loadTestMenu();
    const terms = buildFluxKeyterms(menu);
    expect(terms.length).toBeGreaterThan(50);
    expect(terms.length).toBeLessThanOrEqual(70);
    expect(terms.slice(0, 50)).toContain("Classic Chicken Parmesan");
    expect(terms.slice(0, 50)).not.toContain("Muhammad");
    expect(terms).toContain("Muhammad");
    expect(terms).toContain("Ali");
    expect(terms).toContain("Rehab");
    const wrangler = await readFile(resolve(process.cwd(), "wrangler.jsonc"), "utf8");
    expect(wrangler).not.toMatch(/FLUX_KEYTERM/);
    expect(wrangler).toContain('"DAILY_NEURON_BUDGET": "8000"');
  });
});
