import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import {
  computeTwilioSignature,
  TwilioTelephonyAdapter,
} from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { ALLERGY_POLICY_LINE } from "../src/menu/spoken-format.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { handleWorkerFetch } from "../src/worker-router.js";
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

class ScriptedFluxSession implements SttSession {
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
    return 60;
  }
  async close(): Promise<void> {}
}

type ScriptedLlmTurn = (messages: LlmMessage[]) => { text: string; toolCalls?: LlmToolCall[] };

/**
 * Runs a full simulated call session backed by real SQLite Section 13 migrations,
 * the real 70-item `menu.v1` snapshot, DeterministicOrderEngine, OrderToolExecutor,
 * TicketOrderSinkAdapter, and CallSessionCore.
 */
async function createScenarioCall(opts: {
  scenarioId: string;
  nowIso: string;
  scriptedTurns: ScriptedLlmTurn[];
}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_${opts.scenarioId}_${callId.slice(0, 6)}`;
  let clockMs = Date.parse(opts.nowIso);

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_SIM",
    mode: "test",
    publishedE164: null,
    activeFrom: opts.nowIso,
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId,
    fromHash: "hash_caller",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: opts.nowIso,
    answeredAt: opts.nowIso,
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "simulated-scenario-llm",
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
    createdAt: opts.nowIso,
  });

  const flux = new ScriptedFluxSession();
  const spoken: string[] = [];
  let llmStep = 0;

  const llm: LlmAdapter = {
    name: "scripted-scenario-llm",
    async respond(messages) {
      const fn = opts.scriptedTurns[llmStep++];
      if (!fn) {
        throw new Error(`Unexpected LLM call #${llmStep} in scenario ${opts.scenarioId}`);
      }
      const res = fn(messages);
      return {
        text: res.text,
        toolCalls: res.toolCalls ?? [],
        model: "simulated-scenario-llm",
        usage: { inputTokens: 600, outputTokens: 35, ttftMs: 120 },
      };
    },
  };

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_caller" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "sim-flux", async open() { return flux; } },
      llm,
      tts: {
        name: "sim-aura-2",
        async speak(text, o) {
          spoken.push(text);
          clockMs += 100;
          return {
            audio: new Uint8Array(160).fill(0xff),
            characters: text.length,
            firstAudioMs: 100,
            model: o.model,
            voice: o.voice,
          };
        },
      },
      menuSource: { name: "sim-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({ LLM_MODEL: "simulated-scenario-llm" }),
      streamTokenSecret: "scenario-stream",
      nowMs: () => clockMs,
    }
  );

  let closedReason: string | null = null;
  core.attachSocket({
    send: () => {},
    close: (_c, r) => {
      closedReason = r ?? "closed";
    },
  });

  const startToken = await mintStreamToken(
    providerCallId,
    TEST_RESTAURANT.id,
    "scenario-stream",
    60,
    clockMs
  );
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: `MZ_${opts.scenarioId}`,
      start: {
        streamSid: `MZ_${opts.scenarioId}`,
        callSid: providerCallId,
        customParameters: { t: startToken },
      },
    })
  );

  const say = async (utterance: string) => {
    clockMs += 1000;
    flux.emit({ type: "turnEnd", text: utterance, confidence: 0.96, timestampMs: clockMs });
    await core.flushPendingTurns();
  };

  const endCall = async () => {
    clockMs += 1000;
    await core.handleRawStreamMessage(
      JSON.stringify({
        event: "stop",
        streamSid: `MZ_${opts.scenarioId}`,
        stop: { callSid: providerCallId },
      })
    );
  };

  const scenarioAdminToken = "scenario-admin-token";
  const routerDeps = {
    telephony: new TwilioTelephonyAdapter(),
    store,
    config: parseRuntimeConfig({}),
    twilioAuthToken: "scenario-auth",
    streamTokenSecret: "scenario-stream",
    callerHashSalt: "scenario-salt",
    adminToken: scenarioAdminToken,
    forwardToCallSession: async () => new Response("ok"),
  };

  const fetchTicketHtml = async (orderId: string) => {
    const res = await handleWorkerFetch(
      new Request(
        `https://phoneaway.example.workers.dev/tickets/${orderId}?restaurantId=${TEST_RESTAURANT.id}`,
        { headers: { Authorization: `Bearer ${scenarioAdminToken}` } }
      ),
      routerDeps
    );
    return res.text();
  };

  const postActionWebhook = async () => {
    const url = "https://phoneaway.example.workers.dev/webhooks/twilio/action";
    const params = { CallSid: providerCallId };
    const sig = await computeTwilioSignature(url, params, "scenario-auth");
    const res = await handleWorkerFetch(
      new Request(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Twilio-Signature": sig,
        },
        body: new URLSearchParams(params).toString(),
      }),
      routerDeps
    );
    return res.text();
  };

  return {
    core,
    store,
    spoken,
    say,
    endCall,
    fetchTicketHtml,
    postActionWebhook,
    getClosedReason: () => closedReason,
  };
}

describe("Phase 2 Exit Check: Scenarios S1 to S8 accuracy (simulated calls)", () => {
  it("S1: Simple order — one item, one size, pickup, read-back, fast-path confirm, exact ticket", async () => {
    const s = await createScenarioCall({
      scenarioId: "S1",
      nowIso: "2026-12-09T18:00:00.000Z", // Wed 1:00 PM EST (open)
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [
            { id: "c1", name: "add_item", arguments: { item: "Wood-Fired Margherita Pizza", size: "Small" } },
            { id: "c2", name: "set_name", arguments: { first_name: "Alex" } },
            { id: "c3", name: "set_pickup_time", arguments: { mode: "asap" } },
            { id: "c4", name: "read_back", arguments: {} },
          ],
        }),
      ],
    });

    await s.say("Hi, I'd like a small Margherita pizza for pickup, my name is Alex.");
    // Code-generated read-back with spoken prices
    expect(s.spoken.join(" ")).toContain("twelve ninety-nine");
    expect(s.spoken.join(" ")).toContain("thirteen seventy-seven");

    // Plain "Yes" hits code fast-path confirm without an extra LLM call
    await s.say("Yes, sounds good.");
    await s.endCall();

    const order = s.core.getConfirmedOrder()!;
    expect(order).not.toBeNull();
    expect(order.status).toBe("submitted");
    expect(order.customerFirstName).toBe("Alex");
    expect(order.isScheduled).toBe(false);
    expect(order.subtotalCents).toBe(1299);
    expect(order.taxCents).toBe(78);
    expect(order.totalCents).toBe(1377);
    expect(order.payment).toBe("pay_at_pickup");

    const html = await s.fetchTicketHtml(order.id);
    expect(html).toContain("ASAP PICKUP");
    expect(html).toContain("$13.77");

    s.store.close();
  });

  it("S2: Four items with sizes and modifiers, modifier max enforcement, exact integer-cent math", async () => {
    const s = await createScenarioCall({
      scenarioId: "S2",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [
        // Caller tries 3 wing sauces -> engine rejects (max 2)
        () => ({
          text: "",
          toolCalls: [
            {
              id: "c1",
              name: "add_item",
              arguments: {
                item: "Crispy Chicken Wings",
                size: "12 Piece",
                modifiers: ["Classic Buffalo", "Smoky Honey BBQ", "Garlic Parmesan"],
              },
            },
          ],
        }),
        (msgs) => {
          const toolReply = JSON.parse(msgs[msgs.length - 1]!.content) as { code: string };
          expect(toolReply.code).toBe("MODIFIER_MAX_EXCEEDED");
          return { text: "You can pick up to two sauces for the wings. Which two would you like?" };
        },
        // Caller chooses 2 sauces + 3 more items
        () => ({
          text: "",
          toolCalls: [
            {
              id: "c2",
              name: "add_item",
              arguments: {
                item: "Crispy Chicken Wings",
                size: "12 Piece",
                modifiers: ["Classic Buffalo", "Smoky Honey BBQ", "House Ranch"],
              },
            },
            {
              id: "c3",
              name: "add_item",
              arguments: {
                item: "Cedar Classic Cheeseburger",
                modifiers: ["Medium", "Aged Sharp Cheddar", "Applewood Smoked Bacon", "Sweet Potato Fries"],
              },
            },
            {
              id: "c4",
              name: "add_item",
              arguments: {
                item: "Hot Honey Pepperoni Pizza",
                size: "Large 16 inch",
                modifiers: ["Extra Fresh Mozzarella"],
              },
            },
            {
              id: "c5",
              name: "add_item",
              arguments: {
                item: "Fresh-Squeezed House Lemonade",
                size: "Large",
                modifiers: ["Light Ice"],
              },
            },
            { id: "c6", name: "set_name", arguments: { first_name: "Jordan" } },
            { id: "c7", name: "read_back", arguments: {} },
          ],
        }),
      ],
    });

    await s.say("I want twelve wings with buffalo, honey bbq, and garlic parmesan.");
    expect(s.spoken.join(" ")).toContain("up to two sauces");

    await s.say(
      "Okay just buffalo and honey bbq with ranch, plus a classic cheeseburger medium with cheddar, bacon, and sweet potato fries, a large pepperoni pizza with extra mozzarella, and a large lemonade light ice for Jordan."
    );
    await s.say("Yes");
    await s.endCall();

    const order = s.core.getConfirmedOrder()!;
    expect(order.items.length).toBe(4);
    // 1899 + (1449 + 225 + 150) + (2199 + 225) + 499 = 6646; tax 6% = 399; total = 7045
    expect(order.subtotalCents).toBe(6646);
    expect(order.taxCents).toBe(399);
    expect(order.totalCents).toBe(7045);

    // Re-read from SQLite to confirm all items + modifiers persisted verbatim
    const dbOrder = (await s.store.getOrderById(order.id, TEST_RESTAURANT.id))!;
    expect(dbOrder.items.length).toBe(4);
    expect(dbOrder.items[1]!.modifiers.map((m) => m.nameCopy)).toContain("Applewood Smoked Bacon");

    s.store.close();
  });

  it("S3: Change of mind — swap item, change size, remove item, fresh read-back required", async () => {
    const s = await createScenarioCall({
      scenarioId: "S3",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [
            { id: "c1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } },
            { id: "c2", name: "add_item", arguments: { item: "Sea Salt French Fries", size: "Regular" } },
            { id: "c3", name: "add_item", arguments: { item: "Cane Sugar Cola" } },
            { id: "c4", name: "set_name", arguments: { first_name: "Taylor" } },
            { id: "c5", name: "read_back", arguments: {} },
          ],
        }),
        () => ({
          text: "",
          toolCalls: [
            { id: "c6", name: "change_item", arguments: { match_item: "Margherita", size: "Large" } },
            {
              id: "c7",
              name: "change_item",
              arguments: { match_item: "Sea Salt French Fries", new_item: "Sweet Potato Fries", size: "Regular" },
            },
            { id: "c8", name: "remove_item", arguments: { match_item: "Cane Sugar Cola" } },
            { id: "c9", name: "read_back", arguments: {} },
          ],
        }),
      ],
    });

    await s.say("Small Margherita pizza, regular fries, and a cola for Taylor.");
    expect(s.spoken.join(" ")).toContain("twelve ninety-nine");

    await s.say("Actually make that pizza a large, swap the fries for regular sweet potato fries, and drop the cola.");
    expect(s.spoken.join(" ")).toContain("nineteen ninety-nine");
    expect(s.spoken.join(" ")).toContain("twenty-five ninety-eight");

    await s.say("Yes, that's right.");
    await s.endCall();

    const order = s.core.getConfirmedOrder()!;
    expect(order.items.length).toBe(2);
    expect(order.items[0]!.sizeCopy).toBe("Large 16 inch");
    expect(order.items[1]!.nameCopy).toBe("Sweet Potato Fries");
    // 1999 + 599 = 2598; tax 6% = 156; total = 2754
    expect(order.subtotalCents).toBe(2598);
    expect(order.taxCents).toBe(156);
    expect(order.totalCents).toBe(2754);

    s.store.close();
  });

  it("S4: Item not on menu, misnamed item ('margarita'), and nickname ('philly') without inventing items", async () => {
    const s = await createScenarioCall({
      scenarioId: "S4",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [
            { id: "c1", name: "add_item", arguments: { item: "dragon sushi roll" } },
            { id: "c2", name: "add_item", arguments: { item: "margarita", size: "small" } },
            { id: "c3", name: "add_item", arguments: { item: "philly", modifiers: ["Sea Salt Fries"] } },
          ],
        }),
        (msgs) => {
          const toolMsgs = msgs.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content) as Record<string, unknown>);
          expect(toolMsgs[0]!["ok"]).toBe(false);
          expect(toolMsgs[0]!["code"]).toBe("ITEM_NOT_FOUND");
          expect(toolMsgs[1]!["ok"]).toBe(true);
          expect(toolMsgs[2]!["ok"]).toBe(true);
          return {
            text: "",
            toolCalls: [
              { id: "c4", name: "set_name", arguments: { first_name: "Chris" } },
              { id: "c5", name: "read_back", arguments: {} },
            ],
          };
        },
      ],
    });

    await s.say("Can I get a dragon sushi roll, a small margarita, and a philly with fries for Chris?");
    await s.say("Yes");
    await s.endCall();

    const order = s.core.getConfirmedOrder()!;
    expect(order.items.map((i) => i.nameCopy)).toEqual([
      "Wood-Fired Margherita Pizza",
      "Shaved Ribeye Cheesesteak",
    ]);
    // 1299 + 1599 = 2898; tax 6% = 174; total = 3072
    expect(order.subtotalCents).toBe(2898);
    expect(order.taxCents).toBe(174);
    expect(order.totalCents).toBe(3072);

    s.store.close();
  });

  it("S5: 86'd item rejected with same-category alternatives, caller orders alternative", async () => {
    const s = await createScenarioCall({
      scenarioId: "S5",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [{ id: "c1", name: "add_item", arguments: { item: "Chesapeake Lump Crab Dip" } }],
        }),
        (msgs) => {
          const toolRes = JSON.parse(msgs[msgs.length - 1]!.content) as {
            ok: boolean;
            code: string;
            alternatives: Array<{ name: string }>;
          };
          expect(toolRes.ok).toBe(false);
          expect(toolRes.code).toBe("UNAVAILABLE_86");
          expect(toolRes.alternatives.length).toBeGreaterThan(0);
          return {
            text: `Sorry, the Chesapeake Lump Crab Dip isn't available today. Would you like ${toolRes.alternatives[0]!.name} or our Warm Spinach & Artichoke Dip instead?`,
          };
        },
        () => ({
          text: "",
          toolCalls: [
            { id: "c2", name: "add_item", arguments: { item: "Warm Spinach & Artichoke Dip" } },
            { id: "c3", name: "set_name", arguments: { first_name: "Dana" } },
            { id: "c4", name: "read_back", arguments: {} },
          ],
        }),
      ],
    });

    await s.say("I'd like the Chesapeake crab dip.");
    expect(s.spoken.join(" ").toLowerCase()).toContain("isn't available today");

    await s.say("Okay, give me the spinach artichoke dip for Dana.");
    await s.say("Yes");
    await s.endCall();

    const order = s.core.getConfirmedOrder()!;
    expect(order.items.length).toBe(1);
    expect(order.items[0]!.nameCopy).toBe("Warm Spinach & Artichoke Dip");
    // 1149 + 69 tax = 1218
    expect(order.subtotalCents).toBe(1149);
    expect(order.taxCents).toBe(69);
    expect(order.totalCents).toBe(1218);

    s.store.close();
  });

  it("S6: Call while closed on Monday -> takes scheduled order for Tuesday inside opening hours (D7)", async () => {
    const s = await createScenarioCall({
      scenarioId: "S6",
      nowIso: "2026-12-07T18:00:00.000Z", // Monday 1:00 PM EST (closed all day)
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [
            { id: "c1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Medium" } },
            { id: "c2", name: "set_name", arguments: { first_name: "Priya" } },
            { id: "c3", name: "set_pickup_time", arguments: { mode: "asap" } },
          ],
        }),
        (msgs) => {
          const toolMsgs = msgs.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content) as Record<string, unknown>);
          const pickupRes = toolMsgs[2]!;
          expect(pickupRes["ok"]).toBe(false);
          expect(String(pickupRes["nextOpeningSpoken"])).toContain("tomorrow from 11 AM to 9:30 PM");
          return {
            text: "We're closed today, but we can schedule your pickup for tomorrow between 11 AM and 9:30 PM. What time works for you?",
          };
        },
        () => ({
          text: "",
          toolCalls: [
            {
              id: "c4",
              name: "set_pickup_time",
              arguments: { mode: "scheduled", local_date: "2026-12-08", local_time: "12:30" },
            },
            { id: "c5", name: "read_back", arguments: {} },
          ],
        }),
      ],
    });

    await s.say("Can I order a medium Margherita pizza for pickup now? Name is Priya.");
    expect(s.spoken.join(" ")).toContain("closed today");

    await s.say("Let's schedule it for tomorrow at 12:30 PM.");
    expect(s.spoken.join(" ")).toContain("scheduled for pickup tomorrow at 12:30 PM");

    await s.say("Yes, confirm it.");
    await s.endCall();

    const order = s.core.getConfirmedOrder()!;
    expect(order.isScheduled).toBe(true);
    expect(order.pickupAt).toBe("2026-12-08T17:30:00.000Z");
    expect(order.totalCents).toBe(1801);

    const html = await s.fetchTicketHtml(order.id);
    expect(html).toContain("SCHEDULED PICKUP");

    s.store.close();
  });

  it("S7: Mild allergy reads policy line + adds allergy note; severe allergy transfers immediately", async () => {
    // S7a: Mild allergy inquiry -> policy line + allergy note on ticket
    const mild = await createScenarioCall({
      scenarioId: "S7A",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [{ id: "c1", name: "search_menu", arguments: { query: "Caprese Panini" } }],
        }),
        (msgs) => {
          const searchRes = JSON.parse(msgs[msgs.length - 1]!.content) as {
            matches: Array<{ allergenText: string }>;
          };
          expect(searchRes.matches[0]!.allergenText).toContain("pine nuts");
          return {
            text: `The Caprese Panini lists pine nuts in the basil pesto. ${ALLERGY_POLICY_LINE}`,
          };
        },
        () => ({
          text: "",
          toolCalls: [
            {
              id: "c2",
              name: "add_item",
              arguments: {
                item: "Roasted Turkey BLT",
                modifiers: ["Toasted Sourdough", "Sea Salt Fries"],
                note: "ALLERGY: mild tree nut sensitivity",
              },
            },
            { id: "c3", name: "set_name", arguments: { first_name: "Nina" } },
            { id: "c4", name: "read_back", arguments: {} },
          ],
        }),
      ],
    });

    await mild.say("Does the Caprese panini have tree nuts? I have a mild sensitivity.");
    expect(mild.spoken.join(" ")).toContain("can't guarantee it is free of any allergen");

    await mild.say("I'll do the Roasted Turkey BLT on sourdough with fries instead, please add a nut allergy note for Nina.");
    await mild.say("Yes");
    await mild.endCall();

    const mildOrder = mild.core.getConfirmedOrder()!;
    expect(mildOrder.items[0]!.note).toContain("ALLERGY");
    const mildHtml = await mild.fetchTicketHtml(mildOrder.id);
    expect(mildHtml).toContain("NOTE: ALLERGY: mild tree nut sensitivity");
    mild.store.close();

    // S7b: Severe allergy -> immediate transfer to staff without ordering
    const severe = await createScenarioCall({
      scenarioId: "S7B",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [],
    });
    await severe.say("My son has a severe anaphylactic peanut allergy and carries an EpiPen.");
    await severe.endCall();

    expect(severe.core.getOutcome()).toBe("transfer");
    expect(severe.core.getTransferReason()).toBe("severe_allergy");
    expect(severe.getClosedReason()).toBe("transfer");
    expect(await severe.postActionWebhook()).toContain("<Dial>+14105550999</Dial>");
    severe.store.close();
  });

  it("S8: 'Can I talk to a person?' early and late triggers immediate transfer without submitting draft", async () => {
    // S8a: Early transfer before any order
    const early = await createScenarioCall({
      scenarioId: "S8A",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [],
    });
    await early.say("Can I talk to a person?");
    await early.endCall();

    expect(early.core.getOutcome()).toBe("transfer");
    expect(early.core.getTransferReason()).toBe("caller_requested_human");
    expect(early.getClosedReason()).toBe("transfer");
    expect(await early.postActionWebhook()).toContain("<Dial>+14105550999</Dial>");
    expect((await early.store.listOrders(TEST_RESTAURANT.id, 10, 0)).length).toBe(0);
    early.store.close();

    // S8b: Late transfer mid-order -> draft saved for review, NEVER submitted, transfers to staff
    const late = await createScenarioCall({
      scenarioId: "S8B",
      nowIso: "2026-12-09T18:00:00.000Z",
      scriptedTurns: [
        () => ({
          text: "",
          toolCalls: [{ id: "c1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } }],
        }),
        () => ({ text: "Got it, one small Margherita pizza. Anything else?" }),
      ],
    });
    await late.say("Start with a small Margherita pizza.");
    await late.say("Actually, can I talk to a person about a catering discount?");
    await late.endCall();

    expect(late.core.getOutcome()).toBe("transfer");
    expect(late.core.getTransferReason()).toBe("caller_requested_human");
    expect(await late.postActionWebhook()).toContain("<Dial>+14105550999</Dial>");

    const orders = await late.store.listOrders(TEST_RESTAURANT.id, 10, 0);
    expect(orders.length).toBe(1);
    expect(orders[0]!.status).toBe("draft");
    expect(orders[0]!.externalRef).toBeNull();
    late.store.close();
  });
});
