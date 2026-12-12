import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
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

async function createPendingQueueHarness(opts: { llm: LlmAdapter }) {
  const menu = await loadTestMenu();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_PQ_${callId.slice(0, 8)}`;
  let clockMs = Date.parse("2026-12-11T17:51:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_PQ",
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
    fromHash: "hash_pq",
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
  const spokenCalls: Array<{ text: string }> = [];

  const tts: TtsAdapter = {
    name: "mock-tts",
    async speak(text, o) {
      spokenCalls.push({ text });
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

  const secret = "test-stream-secret-pq-9012";
  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 60, clockMs);

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_pq" },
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
      closeMarkGraceMs: 30,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send() {},
    close() {},
  });

  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_PQ",
      start: { streamSid: "MZ_PQ", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_PQ", mark: { name: "greeting:0:end" } })
  );

  return {
    core,
    store,
    spokenCalls,
    say: async (text: string) => {
      clockMs += 1000;
      flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
      await core.flushPendingTurns();
      return spokenCalls[spokenCalls.length - 1]?.text ?? "";
    },
  };
}

describe("Keep pending items and ask to finish them first", () => {
  it("keeps pending Cedar Classic Cheeseburger during cook temperature when caller says 'I'll have the wings', queues wings, and isolates speech windows", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "cook-temp-queue-llm",
        async respond(_msgs: LlmMessage[], _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "q1",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", note: "no onions" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 2) {
            // Caller says "I'll have the wings" (without "also" or "add")
            return {
              text: "",
              toolCalls: [
                {
                  id: "q2",
                  name: "add_item",
                  arguments: { item: "Crispy Chicken Wings", note: "no onions" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 3) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "q3",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", modifiers: ["Medium"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 4) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "q4",
                  name: "add_item",
                  arguments: { item: "Sea Salt Fries" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          // Step 5: resolve queued wings (model tries to leak "no onions" note from turn 1 -> must be stripped!)
          return {
            text: "",
            toolCalls: [
              {
                id: "q5",
                name: "add_item",
                arguments: {
                  item: "Crispy Chicken Wings",
                  size: "12 Piece",
                  modifiers: ["Buffalo"],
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

    // Turn 1: Cedar Classic Cheeseburger awaiting Cook Temperature
    const r1 = await h.say("I'd like a Cedar Classic Cheeseburger, no onions.");
    expect(r1.toLowerCase()).toContain("cooked");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");

    // Turn 2: Caller names a different dish without "also"/"add" -> burger NOT dropped, wings queued!
    const r2 = await h.say("I'll have the wings.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName)).toEqual([
      "Crispy Chicken Wings",
    ]);
    expect(r2).toContain("Crispy Chicken Wings");
    expect(r2.toLowerCase()).toContain("cooked");

    // Turn 3: Caller answers cook temperature -> burger now asks for side, wings still queued
    const r3 = await h.say("Medium.");
    expect(r3.toLowerCase()).toContain("side");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getQueuedItemRequests()).toHaveLength(1);

    // Turn 4: Caller answers side -> burger enters cart AND queued wings automatically starts asking for size!
    const r4 = await h.say("Sea salt fries.");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(1);
    const burger = h.core.getOrderTools()!.getCart().items[0]!;
    expect(burger.nameCopy).toBe("Cedar Classic Cheeseburger");
    expect(burger.modifiers.map((m) => m.nameCopy)).toEqual(["Medium", "Sea Salt Fries"]);
    expect(burger.note).toBe("no onions");

    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Crispy Chicken Wings");
    expect(h.core.getOrderTools()!.getQueuedItemRequests()).toHaveLength(0);
    expect(r4).toContain("Cedar Classic Cheeseburger");
    expect(r4).toContain("Crispy Chicken Wings");
    expect(r4.toLowerCase()).toContain("size");

    // Turn 5: Caller finishes wings -> both burger & wings in cart, and wings did NOT inherit "no onions"
    await h.say("12 piece, buffalo.");
    const items = h.core.getOrderTools()!.getCart().items;
    expect(items).toHaveLength(2);
    const wings = items.find((i) => i.nameCopy === "Crispy Chicken Wings")!;
    expect(wings.sizeCopy).toBe("12 Piece");
    expect(wings.modifiers.map((m) => m.nameCopy)).toEqual(["Classic Buffalo"]);
    expect(wings.note).toBeNull();
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();

    h.store.close();
  });

  it("applies to side choices too: queues mozzarella sticks while Double Smash Burger awaits side and adds both automatically", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "side-queue-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "s1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            return {
              text: "",
              toolCalls: [{ id: "s2", name: "add_item", arguments: { item: "Herb-Crusted Mozzarella Sticks" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "s3", name: "add_item", arguments: { item: "Crispy Onion Rings" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("I want a Double Smash Burger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");

    const r2 = await h.say("I'll have the mozzarella sticks.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);
    expect(h.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName)).toEqual([
      "Herb-Crusted Mozzarella Sticks",
    ]);
    expect(r2).toContain("Herb-Crusted Mozzarella Sticks");
    expect(r2.toLowerCase()).toContain("side");

    // Answering the pending side completes the burger AND auto-adds the queued mozzarella sticks!
    const r3 = await h.say("Onion rings.");
    const items = h.core.getOrderTools()!.getCart().items;
    expect(items.map((i) => i.nameCopy)).toEqual([
      "Double Smash Burger",
      "Herb-Crusted Mozzarella Sticks",
    ]);
    expect(r3).toContain("Double Smash Burger");
    expect(r3).toContain("Herb-Crusted Mozzarella Sticks");
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(h.core.getOrderTools()!.getQueuedItemRequests()).toHaveLength(0);

    h.store.close();
  });

  it("treats swap wording ('actually, make it the BBQ burger instead') as a replacement, not an addition", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "swap-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "sw1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "sw2", name: "add_item", arguments: { item: "Smokehouse BBQ Bacon Burger" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("Cedar Classic Cheeseburger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");

    const swapReply = await h.say("Actually, make it the BBQ burger instead.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Smokehouse BBQ Bacon Burger");
    expect(h.core.getOrderTools()!.getQueuedItemRequests()).toHaveLength(0);
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);
    expect(swapReply).toContain("Smokehouse BBQ Bacon Burger");
    expect(swapReply).not.toContain("Cedar Classic Cheeseburger");

    h.store.close();
  });

  it("drops pending item on explicit rejection ('never mind the burger', 'cancel that', 'I don't want the burger') and promotes queued dishes if any", async () => {
    let llmCalls = 0;
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "reject-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "rj1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            return {
              text: "",
              toolCalls: [{ id: "rj2", name: "add_item", arguments: { item: "Double Smash Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "rj3", name: "add_item", arguments: { item: "Crispy Chicken Wings" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    // 1. "Never mind the burger." with nothing queued -> drops cleanly with 0 LLM rounds
    await h.say("Cedar Classic Cheeseburger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    const callsBeforeDrop = llmCalls;
    const dropReply = await h.say("Never mind the burger.");
    expect(llmCalls).toBe(callsBeforeDrop);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(dropReply).toContain("Cedar Classic Cheeseburger");

    // 2. "Cancel that." while wings are queued behind Double Smash Burger -> drops burger and promotes wings!
    await h.say("Double Smash Burger.");
    await h.say("I'll have the wings.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");
    expect(h.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName)).toEqual([
      "Crispy Chicken Wings",
    ]);

    const promoteReply = await h.say("Cancel that.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Crispy Chicken Wings");
    expect(h.core.getOrderTools()!.getQueuedItemRequests()).toHaveLength(0);
    expect(promoteReply).toContain("Double Smash Burger");
    expect(promoteReply).toContain("Crispy Chicken Wings");

    // 3. "I don't want the wings." -> clears wings cleanly
    const dropWings = await h.say("I don't want the wings.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(dropWings).toContain("Crispy Chicken Wings");

    h.store.close();
  });

  it("handles answer plus new dish in one utterance ('medium, and the wings', 'onion rings, and the wings') without leaking choices", async () => {
    // Subcase A: Llama 3.3 emits ONLY the pending burger choice on "Medium, and the wings."
    // -> Medium applied to burger AND wings auto-queued!
    let stepA = 0;
    const hA = await createPendingQueueHarness({
      llm: {
        name: "combo-single-tool-llm",
        async respond(_msgs, _tools, o) {
          stepA++;
          if (stepA === 1) {
            return {
              text: "",
              toolCalls: [{ id: "a1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (stepA === 2) {
            // Single-tool-call LLM only updates the burger; core must still queue the wings!
            return {
              text: "",
              toolCalls: [
                {
                  id: "a2",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", modifiers: ["Medium"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "a3", name: "add_item", arguments: { item: "Sea Salt Fries" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await hA.say("Cedar Classic Cheeseburger.");
    const comboReplyA = await hA.say("Medium, and the wings.");
    expect(hA.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(hA.core.getOrderTools()!.getPendingItemSelection()?.modifiersSoFar).toContain("Medium");
    expect(hA.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName)).toEqual([
      "Crispy Chicken Wings",
    ]);
    expect(comboReplyA).toContain("Crispy Chicken Wings");
    expect(comboReplyA.toLowerCase()).toContain("side");

    // Finishing the side adds the Medium burger and immediately asks for wings size
    const afterSideA = await hA.say("Sea salt fries.");
    expect(hA.core.getOrderTools()!.getCart().items[0]!.modifiers.map((m) => m.nameCopy)).toEqual([
      "Medium",
      "Sea Salt Fries",
    ]);
    expect(hA.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Crispy Chicken Wings");
    expect(afterSideA).toContain("Crispy Chicken Wings");
    hA.store.close();

    // Subcase B: LLM jumps straight to the new dish on "Onion rings, and the wings."
    // -> Onion rings still applied to Double Smash Burger (completing it!) AND wings starts right away!
    let stepB = 0;
    const hB = await createPendingQueueHarness({
      llm: {
        name: "combo-dish-first-llm",
        async respond(_msgs, _tools, o) {
          stepB++;
          if (stepB === 1) {
            return {
              text: "",
              toolCalls: [{ id: "b1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "b2", name: "add_item", arguments: { item: "Crispy Chicken Wings" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await hB.say("Double Smash Burger.");
    const comboReplyB = await hB.say("Onion rings, and the wings.");
    expect(hB.core.getOrderTools()!.getCart().items).toHaveLength(1);
    expect(hB.core.getOrderTools()!.getCart().items[0]!.nameCopy).toBe("Double Smash Burger");
    expect(hB.core.getOrderTools()!.getCart().items[0]!.modifiers.map((m) => m.nameCopy)).toEqual([
      "Crispy Onion Rings",
    ]);
    expect(hB.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Crispy Chicken Wings");
    expect(comboReplyB).toContain("Double Smash Burger");
    expect(comboReplyB).toContain("Crispy Chicken Wings");
    hB.store.close();

    // Subcase C: Speech-window isolation inside one sentence ("Medium, and the margherita pizza.")
    // -> Rogue LLM passes size: "Medium" on the pizza -> MUST be stripped because "Medium" was the burger's cook temp!
    let stepC = 0;
    const hC = await createPendingQueueHarness({
      llm: {
        name: "combo-no-leak-llm",
        async respond(_msgs, _tools, o) {
          stepC++;
          if (stepC === 1) {
            return {
              text: "",
              toolCalls: [{ id: "c1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (stepC === 2) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "c2a",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", modifiers: ["Medium"] },
                },
                {
                  id: "c2b",
                  name: "add_item",
                  arguments: { item: "Wood-Fired Margherita Pizza", size: "Medium" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 24 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "c3", name: "add_item", arguments: { item: "Sea Salt Fries" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await hC.say("Cedar Classic Cheeseburger.");
    await hC.say("Medium, and the margherita pizza.");
    expect(hC.core.getOrderTools()!.getQueuedItemRequests()[0]?.sizeQuery).toBeUndefined();

    // Once burger finishes, pizza MUST ask for its size rather than auto-adding Medium!
    const afterSideC = await hC.say("Sea salt fries.");
    expect(hC.core.getOrderTools()!.getCart().items).toHaveLength(1);
    expect(hC.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Wood-Fired Margherita Pizza");
    expect(afterSideC.toLowerCase()).toContain("size");
    hC.store.close();
  });

  it("handles multiple queued dishes in FIFO order with varied phrasing and accepts queued items in UNMENTIONED_ITEM guard", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "multi-queue-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "m1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            return {
              text: "",
              toolCalls: [{ id: "m2", name: "add_item", arguments: { item: "Crispy Chicken Wings" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 3) {
            return {
              text: "",
              toolCalls: [
                { id: "m3", name: "add_item", arguments: { item: "Herb-Crusted Mozzarella Sticks" } },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 4) {
            return {
              text: "",
              toolCalls: [{ id: "m4", name: "add_item", arguments: { item: "Sea Salt Fries" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 5) {
            // Wings size first
            return {
              text: "",
              toolCalls: [
                { id: "m5", name: "add_item", arguments: { item: "Crispy Chicken Wings", size: "6 Piece" } },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          // Wings sauce finishes wings -> mozzarella sticks auto-add right after!
          return {
            text: "",
            toolCalls: [
              {
                id: "m6",
                name: "add_item",
                arguments: { item: "Crispy Chicken Wings", modifiers: ["Garlic Parmesan"] },
              },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    await h.say("I'll take a Double Smash Burger.");
    const qReply1 = await h.say("I'll have the wings.");
    const qReply2 = await h.say("And mozzarella sticks.");

    // Both queued in FIFO order, burger still pending, phrasing is varied (not identical back-to-back)
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");
    expect(h.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName)).toEqual([
      "Crispy Chicken Wings",
      "Herb-Crusted Mozzarella Sticks",
    ]);
    expect(qReply1).not.toBe(qReply2);
    expect(qReply1.toLowerCase()).toContain("side");
    expect(qReply2.toLowerCase()).toContain("side");

    // Finish burger -> wings becomes pending, mozzarella sticks still queued behind wings
    const afterBurger = await h.say("Sea salt fries.");
    expect(h.core.getOrderTools()!.getCart().items.map((i) => i.nameCopy)).toEqual(["Double Smash Burger"]);
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Crispy Chicken Wings");
    expect(h.core.getOrderTools()!.getQueuedItemRequests().map((q) => q.itemName)).toEqual([
      "Herb-Crusted Mozzarella Sticks",
    ]);
    expect(afterBurger).toContain("Crispy Chicken Wings");

    // Answer wings size ("6 piece") -> sizeSoFar preserved, now asks for Wing Sauce
    const afterSize = await h.say("6 piece.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.sizeSoFar).toBe("6 Piece");
    expect(afterSize.toLowerCase()).toContain("sauce");

    // Answer wings sauce ("Garlic Parmesan") -> wings complete AND mozzarella sticks auto-add!
    const afterSauce = await h.say("Garlic parmesan.");
    const finalItems = h.core.getOrderTools()!.getCart().items;
    expect(finalItems.map((i) => i.nameCopy)).toEqual([
      "Double Smash Burger",
      "Crispy Chicken Wings",
      "Herb-Crusted Mozzarella Sticks",
    ]);
    const wingsLine = finalItems[1]!;
    expect(wingsLine.sizeCopy).toBe("6 Piece");
    expect(wingsLine.modifiers.map((m) => m.nameCopy)).toEqual(["Garlic Parmesan"]);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(h.core.getOrderTools()!.getQueuedItemRequests()).toHaveLength(0);
    expect(afterSauce).toContain("Crispy Chicken Wings");
    expect(afterSauce).toContain("Herb-Crusted Mozzarella Sticks");

    h.store.close();
  });

  it("UNMENTIONED_ITEM guard still accepts a queued dish even after >6 turns scroll its original mention out of recentCallerUtterances", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "long-queue-guard-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "lq1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            return {
              text: "",
              toolCalls: [{ id: "lq2", name: "add_item", arguments: { item: "Crispy Chicken Wings" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 3) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "lq3",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", modifiers: ["Medium"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 4) {
            return {
              text: "",
              toolCalls: [{ id: "lq4", name: "add_item", arguments: { item: "Sea Salt Fries" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [
              {
                id: "lq5",
                name: "add_item",
                arguments: {
                  item: "Crispy Chicken Wings",
                  size: "6 Piece",
                  modifiers: ["Classic Buffalo"],
                },
              },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    await h.say("Cedar Classic Cheeseburger.");
    await h.say("I'll have the wings.");
    // Intervene with 6 turns of options questions / small talk so "wings" scrolls out of recentCallerUtterances (cap 6)
    await h.say("What temps do you have?");
    await h.say("What temps do you have?");
    await h.say("What temps do you have?");
    await h.say("What temps do you have?");
    await h.say("Medium.");
    await h.say("What sides do you have?");
    await h.say("Sea salt fries.");

    // Now wings is active pending; caller only says "6 piece, buffalo" (does NOT re-say "wings")
    const wingsReply = await h.say("6 piece, buffalo.");
    expect(wingsReply).toContain("Crispy Chicken Wings");
    expect(h.core.getOrderTools()!.getCart().items.map((i) => i.nameCopy)).toEqual([
      "Cedar Classic Cheeseburger",
      "Crispy Chicken Wings",
    ]);

    h.store.close();
  });

  it("keeps pending burger on 'skip the onions', 'drop the pickles', and 'no cheese' during cook temperature, records note, and re-asks temperature", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "skip-onions-note-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "so1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            // Caller says "skip the onions" -> LLM updates burger with note
            return {
              text: "",
              toolCalls: [
                {
                  id: "so2",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", note: "no onions" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 3) {
            // Caller says "drop the pickles" -> even if LLM replies plain text with no tool call, note is saved & temp re-asked!
            return {
              text: "Got it, no pickles.",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 10 },
            };
          }
          return {
            text: "",
            toolCalls: [
              {
                id: "so4",
                name: "add_item",
                arguments: { item: "Cedar Classic Cheeseburger", note: "no cheese" },
              },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    await h.say("I'll take a Cedar Classic Cheeseburger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");

    // 1. "skip the onions" must NOT drop the burger; records "no onions" and re-asks cook temperature
    const rSkipOnions = await h.say("Skip the onions.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toBe("no onions");
    expect(rSkipOnions.toLowerCase()).toContain("no onions");
    expect(rSkipOnions.toLowerCase()).toContain("cooked");
    expect(rSkipOnions.toLowerCase()).not.toContain("leave off");
    expect(rSkipOnions.toLowerCase()).not.toContain("dropped");

    // 2. "drop the pickles" keeps the burger, appends "no pickles", and still asks cook temperature
    const rDropPickles = await h.say("Drop the pickles.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toContain("no onions");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toContain("no pickles");
    expect(rDropPickles.toLowerCase()).toContain("cooked");

    // 3. "no cheese" keeps the burger, appends "no cheese", and still asks cook temperature
    const rNoCheese = await h.say("No cheese.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toContain("no cheese");
    expect(rNoCheese.toLowerCase()).toContain("cooked");

    h.store.close();
  });

  it("still drops pending burger on 'skip the burger', 'forget that', and 'drop that one'", async () => {
    let llmCalls = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "skip-burger-reject-llm",
        async respond(_msgs, _tools, o) {
          llmCalls++;
          return {
            text: "",
            toolCalls: [{ id: `sb${llmCalls}`, name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    // "skip the burger" drops pending burger with 0 extra LLM rounds
    await h.say("Cedar Classic Cheeseburger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    const calls1 = llmCalls;
    const r1 = await h.say("Skip the burger.");
    expect(llmCalls).toBe(calls1);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(r1).toContain("Cedar Classic Cheeseburger");

    // "forget that" drops pending burger with 0 extra LLM rounds
    await h.say("Cedar Classic Cheeseburger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    const calls2 = llmCalls;
    const r2 = await h.say("Forget that.");
    expect(llmCalls).toBe(calls2);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(r2).toContain("Cedar Classic Cheeseburger");

    // "drop that one" drops pending burger with 0 extra LLM rounds
    await h.say("Cedar Classic Cheeseburger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    const calls3 = llmCalls;
    const r3 = await h.say("Drop that one.");
    expect(llmCalls).toBe(calls3);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(r3).toContain("Cedar Classic Cheeseburger");

    h.store.close();
  });

  it("handles 'Medium, skip the onions' cleanly: applies cook temp and note, asks for side, and saves both in cart", async () => {
    let step = 0;
    const h = await createPendingQueueHarness({
      llm: {
        name: "medium-skip-onions-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "ms1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            // Even if LLM only passes Medium (forgetting note), core preserves "no onions"!
            return {
              text: "",
              toolCalls: [
                {
                  id: "ms2",
                  name: "add_item",
                  arguments: { item: "Cedar Classic Cheeseburger", modifiers: ["Medium"] },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "ms3", name: "add_item", arguments: { item: "Sea Salt Fries" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("Cedar Classic Cheeseburger.");
    const rCombo = await h.say("Medium, skip the onions.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Cedar Classic Cheeseburger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.modifiersSoFar).toContain("Medium");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toBe("no onions");
    expect(rCombo.toLowerCase()).toContain("no onions");
    expect(rCombo.toLowerCase()).toContain("side");

    await h.say("Sea salt fries.");
    const items = h.core.getOrderTools()!.getCart().items;
    expect(items).toHaveLength(1);
    expect(items[0]!.nameCopy).toBe("Cedar Classic Cheeseburger");
    expect(items[0]!.modifiers.map((m) => m.nameCopy)).toEqual(["Medium", "Sea Salt Fries"]);
    expect(items[0]!.note).toBe("no onions");

    h.store.close();
  });
});
