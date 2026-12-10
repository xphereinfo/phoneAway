import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmToolCall } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { normalizeToolArguments } from "../src/adapters/workers-ai-llm.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import {
  extractSpokenPickupTime,
  parseLocalTimeTo24Hour,
  validateScheduledPickupTime,
} from "../src/menu/hours.js";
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

async function createCallHarness(opts: { llm: LlmAdapter; startClockIso?: string }) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_LOOP_${callId.slice(0, 8)}`;
  // Default: 9:04 AM ET on Thu Dec 10, 2026 (14:04 UTC — closed, opens at 11 AM ET)
  let clockMs = Date.parse(opts.startClockIso ?? "2026-12-10T14:04:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_LOOP",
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
    fromHash: "hash_loop",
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
  const spokenCalls: Array<{ text: string; voice: string }> = [];
  let closedReason: string | null = null;
  const secret = "loop-stream-secret";

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_loop" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts: {
        name: "mock-tts",
        async speak(text, o) {
          spokenCalls.push({ text, voice: o.voice });
          return {
            audio: new Uint8Array(160).fill(0x7f),
            characters: text.length,
            firstAudioMs: 25,
            model: o.model,
            voice: o.voice,
          };
        },
      },
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      streamTokenSecret: secret,
      closeMarkGraceMs: 200,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send: () => {},
    close: (_code, reason) => {
      closedReason = reason ?? "closed";
    },
  });

  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 60, clockMs);
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_LOOP",
      start: { streamSid: "MZ_LOOP", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_LOOP", mark: { name: "greeting:0:end" } })
  );

  const say = (text: string) => {
    clockMs += 1000;
    flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
  };

  return {
    core,
    store,
    spokenCalls,
    say,
    getClosedReason: () => closedReason,
  };
}

describe("Confirmation loop fixes after 248b7c0 (call 4aa60b8c)", () => {
  it("Fix 1: normalizes 'none' / 'n/a' to null and saves set_pickup_time with {local_time: '12:00', pickup_at_utc: 'none'}", async () => {
    expect(
      normalizeToolArguments({
        pickup_at_utc: "none",
        local_date: " None ",
        local_time: "12:00",
        first_name: "NONE",
        new_item: "n/a",
        note: "none",
        modifiers: "none",
      })
    ).toEqual({
      pickup_at_utc: null,
      local_date: null,
      local_time: "12:00",
      first_name: null,
      new_item: null,
      note: null,
      modifiers: [],
    });

    const h = await createCallHarness({
      llm: {
        name: "noop",
        async respond(_m, _t, o) {
          return { text: "Ok.", toolCalls: [], model: o.model, usage: { inputTokens: 10, outputTokens: 2 } };
        },
      },
    });

    const res = await h.core.getOrderTools()!.execute({
      id: "pt-1",
      name: "set_pickup_time",
      arguments: { local_time: "12:00", pickup_at_utc: "none" },
    });

    expect(res.ok).toBe(true);
    expect(res.data["pickupAtUtc"]).toBe("2026-12-10T17:00:00.000Z"); // 12:00 PM EST
    expect(res.data["spokenPickupTime"]).toBe("today at 12 PM");
    expect(h.core.getOrderTools()!.getCart().pickupAt).toBe("2026-12-10T17:00:00.000Z");

    h.store.close();
  });

  it("Fix 2: parses spoken local_time formats (12:00 PM, 12 PM, 12pm, noon, 12:30 p.m., twelve pm) and falls back from invalid pickup_at_utc", () => {
    expect(parseLocalTimeTo24Hour("12:00 PM")).toBe("12:00");
    expect(parseLocalTimeTo24Hour("12 PM")).toBe("12:00");
    expect(parseLocalTimeTo24Hour("12pm")).toBe("12:00");
    expect(parseLocalTimeTo24Hour("noon")).toBe("12:00");
    expect(parseLocalTimeTo24Hour("12:30 p.m.")).toBe("12:30");
    expect(parseLocalTimeTo24Hour("1:15 PM")).toBe("13:15");
    expect(parseLocalTimeTo24Hour("11 a.m.")).toBe("11:00");
    expect(parseLocalTimeTo24Hour("twelve pm")).toBe("12:00");
    expect(parseLocalTimeTo24Hour("twelve thirty p.m.")).toBe("12:30");
    expect(extractSpokenPickupTime("I'll pick it up at twelve PM. Can you confirm?")).toBe("12:00");
    expect(extractSpokenPickupTime("Around 12:30 p.m. please")).toBe("12:30");
    expect(extractSpokenPickupTime("At noon")).toBe("12:00");

    const nowUtc = new Date("2026-12-10T14:04:00.000Z"); // 9:04 AM EST

    for (const spoken of ["12:00 PM", "12 PM", "12pm", "noon", "12:30 p.m."]) {
      const res = validateScheduledPickupTime(
        TEST_RESTAURANT.hours,
        TEST_RESTAURANT.holidayHours,
        TEST_RESTAURANT.timezone,
        TEST_RESTAURANT.prepMinutes,
        { pickupAtUtc: "invalid-not-a-date", localTime: spoken },
        nowUtc
      );
      expect(res.valid, spoken).toBe(true);
      expect(res.localDate, spoken).toBe("2026-12-10");
      expect(res.localTime, spoken).toBe(spoken === "12:30 p.m." ? "12:30" : "12:00");
    }
  });

  it("Fix 3: set_name rejects placeholder names ('none', 'null', 'unknown', 'n/a', '') with NAME_REQUIRED", async () => {
    const h = await createCallHarness({
      llm: {
        name: "noop",
        async respond(_m, _t, o) {
          return { text: "Ok.", toolCalls: [], model: o.model, usage: { inputTokens: 10, outputTokens: 2 } };
        },
      },
    });
    const tools = h.core.getOrderTools()!;

    for (const badName of ["none", "None", "null", "unknown", "n/a", "  ", ""]) {
      const res = await tools.execute({
        id: `sn-${badName}`,
        name: "set_name",
        arguments: { first_name: badName },
      });
      expect(res.ok, `badName="${badName}"`).toBe(false);
      expect(res.data["code"]).toBe("NAME_REQUIRED");
      expect(res.data["message"]).toBe("What name should I put the order under?");
      expect(tools.getCart().customerFirstName).toBeNull();
    }

    const okRes = await tools.execute({
      id: "sn-real",
      name: "set_name",
      arguments: { first_name: "Mahmudul" },
    });
    expect(okRes.ok).toBe(true);
    expect(tools.getCart().customerFirstName).toBe("Mahmudul");

    h.store.close();
  });

  it("Fix 4: change_item with only a note and new_item:'none' updates existing item, and failed tools never allow false success claims", async () => {
    let step = 0;
    const h = await createCallHarness({
      llm: {
        name: "dishonest-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "add_item",
                  arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"], note: "none" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 20 },
            };
          }
          if (step === 2) {
            return { text: "Added a Double Smash Burger with crispy onion rings.", toolCalls: [], model: o.model, usage: { inputTokens: 150, outputTokens: 12 } };
          }
          if (step === 3) {
            // Note-only change_item where model fills unused new_item with "none"
            return {
              text: "",
              toolCalls: [
                {
                  id: "c2",
                  name: "change_item",
                  arguments: { match_item: "Double Smash Burger", new_item: "none", note: "no lettuce" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 20 },
            };
          }
          if (step === 4) {
            return { text: "Got it, I added no lettuce to your Double Smash Burger.", toolCalls: [], model: o.model, usage: { inputTokens: 150, outputTokens: 12 } };
          }
          if (step === 5) {
            // Failing set_pickup_time (9:30 AM while closed until 11 AM) where model tries to lie that pickup is set!
            return {
              text: "",
              toolCalls: [{ id: "c3", name: "set_pickup_time", arguments: { local_time: "9:30 AM" } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 20 },
            };
          }
          if (step === 6) {
            return {
              text: "Great, pickup is set for 9:30 AM and your order is confirmed!",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 15 },
            };
          }
          return { text: "Okay.", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 4 } };
        },
      },
    });

    h.say("Double Smash Burger with onion rings.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().items[0]!.note).toBeNull(); // "none" not saved!

    h.say("Actually add no lettuce to that.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(1);
    expect(h.core.getOrderTools()!.getCart().items[0]!.nameCopy).toBe("Double Smash Burger");
    expect(h.core.getOrderTools()!.getCart().items[0]!.note).toBe("no lettuce");

    // Failed set_pickup_time -> truthful guard blocks false "pickup is set / order is confirmed" claim!
    h.say("Can I pick it up at nine thirty?");
    await h.core.flushPendingTurns();
    const reply = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(reply.toLowerCase()).not.toContain("order is confirmed");
    expect(reply.toLowerCase()).not.toContain("pickup is set");
    expect(h.core.getOrderTools()!.getCart().pickupAt).toBeNull();

    h.store.close();
  });

  it("Fix 5: replays call 4aa60b8c sequence and breaks confirmation loop, ending confirmed with 12:00 PM local pickup and real name", async () => {
    let step = 0;
    const responses: Array<{ text: string; toolCalls?: LlmToolCall[] }> = [
      // Turn 1: Add Double Smash Burger with onion rings
      {
        text: "",
        toolCalls: [
          {
            id: "r1",
            name: "add_item",
            arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"], note: "none" },
          },
        ],
      },
      { text: "Got it, one Double Smash Burger with crispy onion rings." },

      // Turn 2: Caller says "no lettuce, pick up at twelve PM" -> model sends placeholder name "none", pickup_at_utc "none", local_time "12:00 PM", change_item with new_item "none"
      {
        text: "",
        toolCalls: [
          { id: "r2", name: "change_item", arguments: { match_item: "Double Smash Burger", new_item: "none", note: "no lettuce" } },
          { id: "r3", name: "set_name", arguments: { first_name: "none" } },
          { id: "r4", name: "set_pickup_time", arguments: { local_time: "12:00 PM", pickup_at_utc: "none" } },
        ],
      },
      // Model tries to falsely say "under none" -> guard must override and ask for name!
      { text: "I've got your order under none for 12:00 PM." },

      // Turn 3: Caller says "Yes." -> model tries confirm_order while name is still missing -> fails NAME_REQUIRED
      {
        text: "",
        toolCalls: [{ id: "r5", name: "confirm_order", arguments: { caller_confirmed: true } }],
      },
      // Model wrongly repeats generic confirmation question -> loop breaker forces focused name question!
      { text: "Would you like me to confirm your order?" },

      // Turn 4: Caller says "Yes." again -> model tries end_call("order confirmed") -> refused -> 2nd consecutive NAME_REQUIRED changes question explicitly!
      {
        text: "",
        toolCalls: [{ id: "r6", name: "end_call", arguments: { reason: "order confirmed" } }],
      },
      { text: "Would you like me to confirm your order?" },

      // Turn 5: Caller finally gives real name "Mahmudul" -> set_name succeeds -> read_back runs!
      {
        text: "",
        toolCalls: [
          { id: "r7", name: "set_name", arguments: { first_name: "Mahmudul" } },
          { id: "r8", name: "read_back", arguments: {} },
        ],
      },
      // Turn 6: Caller says "Yes." -> fast-path confirms immediately without needing another LLM turn!
    ];

    const h = await createCallHarness({
      startClockIso: "2026-12-10T14:04:00.000Z", // 9:04 AM ET Dec 10
      llm: {
        name: "replay-4aa60b8c-llm",
        async respond(_msgs, _tools, o) {
          const r = responses[step++]!;
          return {
            text: r.text,
            toolCalls: r.toolCalls ?? [],
            model: o.model,
            usage: { inputTokens: 250, outputTokens: 20 },
          };
        },
      },
    });

    h.say("I want a Double Smash Burger with crispy onion rings.");
    await h.core.flushPendingTurns();

    h.say("No lettuce, and I'll pick it up at twelve PM.");
    await h.core.flushPendingTurns();
    // Pickup 12:00 PM EST saved, note "no lettuce" saved, name "none" rejected!
    expect(h.core.getOrderTools()!.getCart().pickupAt).toBe("2026-12-10T17:00:00.000Z");
    expect(h.core.getOrderTools()!.getCart().items[0]!.note).toBe("no lettuce");
    expect(h.core.getOrderTools()!.getCart().customerFirstName).toBeNull();
    const afterTurn2 = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterTurn2).not.toContain("under none");
    expect(afterTurn2.toLowerCase()).toContain("name");

    // Caller says "Yes." (1st failed confirm) -> asks ONLY for name, NOT "Would you like me to confirm your order?"
    h.say("Yes.");
    await h.core.flushPendingTurns();
    const afterYes1 = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterYes1.toLowerCase()).toContain("name");
    expect(afterYes1.toLowerCase()).not.toContain("would you like me to confirm");

    // Caller says "Yes." again (2nd consecutive failure) -> phrasing changes to emphasize first name, no loop!
    h.say("Yes.");
    await h.core.flushPendingTurns();
    const afterYes2 = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(afterYes2.toLowerCase()).toContain("first name");
    expect(afterYes2).not.toBe(afterYes1);
    expect(afterYes2.toLowerCase()).not.toContain("would you like me to confirm");
    expect(h.getClosedReason()).toBeNull();

    // Caller gives real name -> read-back delivered with 12 PM pickup and Mahmudul
    h.say("Mahmudul.");
    await h.core.flushPendingTurns();
    const readbackText = h.spokenCalls[h.spokenCalls.length - 1]!.text;
    expect(readbackText).toContain("Mahmudul");
    expect(readbackText).toContain("12 PM");
    expect(readbackText).toContain("no lettuce");
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);

    // Caller says "Yes." -> order confirmed and submitted!
    h.say("Yes.");
    await h.core.flushPendingTurns();

    const confirmed = h.core.getConfirmedOrder();
    expect(confirmed).not.toBeNull();
    expect(confirmed!.status).toBe("submitted");
    expect(confirmed!.customerFirstName).toBe("Mahmudul");
    expect(confirmed!.pickupAt).toBe("2026-12-10T17:00:00.000Z"); // 12:00 PM EST
    expect(confirmed!.readbackConfirmedAt).toBeTruthy();
    expect(confirmed!.items[0]!.note).toBe("no lettuce");
    expect(h.getClosedReason()).toBeNull();

    h.store.close();
  });

  it("Fix 5b: automatically retries saving a spoken pickup time when caller repeats it after an earlier failure", async () => {
    let step = 0;
    const h = await createCallHarness({
      startClockIso: "2026-12-10T14:04:00.000Z", // 9:04 AM ET
      llm: {
        name: "repeat-pickup-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "t1", name: "add_item", arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"] } },
                { id: "t2", name: "set_name", arguments: { first_name: "Mahmudul" } },
              ],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 20 },
            };
          }
          if (step === 2) {
            return { text: "We open at 11 AM. What time would you like to pick up?", toolCalls: [], model: o.model, usage: { inputTokens: 150, outputTokens: 14 } };
          }
          // Caller repeats "I'll pick it up at twelve PM. Can you confirm my order?"
          // Model mistakenly calls confirm_order without calling set_pickup_time -> auto-pickup retry saves 12:00 PM and triggers read_back!
          if (step === 3) {
            return {
              text: "",
              toolCalls: [{ id: "t3", name: "confirm_order", arguments: { caller_confirmed: true } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 14 },
            };
          }
          return { text: "What time would you like to pick up?", toolCalls: [], model: o.model, usage: { inputTokens: 150, outputTokens: 10 } };
        },
      },
    });

    h.say("Double Smash Burger with onion rings for Mahmudul.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().pickupAt).toBeNull();

    // Caller states pickup time -> auto-retry saves 12:00 PM EST and delivers read-back right away!
    h.say("I'll pick it up at twelve PM. I think I already told you that. Can you confirm my order?");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().pickupAt).toBe("2026-12-10T17:00:00.000Z");
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);
    expect(h.spokenCalls[h.spokenCalls.length - 1]!.text).toContain("12 PM");

    // Caller says "Yes." -> confirmed cleanly!
    h.say("Yes.");
    await h.core.flushPendingTurns();
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");
    expect(h.core.getConfirmedOrder()?.pickupAt).toBe("2026-12-10T17:00:00.000Z");

    h.store.close();
  });
});
