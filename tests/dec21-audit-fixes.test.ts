import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { toGeminiContents } from "../src/adapters/gemini-llm.js";
import type { LlmAdapter } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { normalizeToolArguments } from "../src/adapters/workers-ai-llm.js";
import {
  CallSessionCore,
  classifySmallTalk,
} from "../src/durable-objects/call-session-core.js";
import {
  checkOpeningHours,
  localBusinessDate,
  validateScheduledPickupTime,
} from "../src/menu/hours.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import { OrderToolExecutor } from "../src/ordering/tools.js";
import { extractExplicitDishes } from "../src/ordering/utterance-dishes.js";
import {
  verifyCloudflareAccessJwt,
  verifyReviewerAccess,
} from "../src/security/reviewer-access.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant, WeeklyHours } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

const TEST_RESTAURANT: Restaurant = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Neighborhood Kitchen",
  status: "test",
  timezone: "America/New_York",
  taxRateBps: 600,
  prepMinutes: 20,
  hours: {
    sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
    mon: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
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

const OVERNIGHT_HOURS: WeeklyHours = {
  sun: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
  mon: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
  tue: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
  wed: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
  thu: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
  fri: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
  sat: [{ open: "17:00", close: "02:00", lastOrderCutoffMinutes: 15 }],
};

const MIDNIGHT_CLOSE_HOURS: WeeklyHours = {
  sun: [{ open: "11:00", close: "00:00" }],
  mon: [{ open: "11:00", close: "00:00" }],
  tue: [{ open: "11:00", close: "00:00" }],
  wed: [{ open: "11:00", close: "00:00" }],
  thu: [{ open: "11:00", close: "00:00" }],
  fri: [{ open: "11:00", close: "00:00" }],
  sat: [{ open: "11:00", close: "00:00" }],
};

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

class MockFlux implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  closed = false;
  sendAudio(): void {}
  onEvent(listener: SttEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: SttEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  getAudioSeconds(): number {
    return 4;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

async function seedStore(store: SqliteCallStore, restaurant: Restaurant, snapshotId: string, menu: MenuSnapshotV1) {
  const checksum = await computeMenuChecksum(menu);
  store.seedRestaurant(restaurant, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: restaurant.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_AUDIT",
    mode: "test",
    publishedE164: null,
    activeFrom: "2026-12-09T12:00:00Z",
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, restaurant.id, 1, checksum, menu.items.length, menu.publishedAt);
}

async function startCall(store: SqliteCallStore, restaurant: Restaurant, snapshotId: string, callId: string, startedAt: string) {
  await store.upsertCallStart({
    id: callId,
    restaurantId: restaurant.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId: `CA_${callId}`,
    fromHash: "hash_audit",
    fromMasked: "***-***-0100",
    forwardedFromMasked: null,
    startedAt,
    answeredAt: startedAt,
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "test-model",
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
    createdAt: startedAt,
  });
}

function makeExecutor(
  store: SqliteCallStore,
  restaurant: Restaurant,
  menu: MenuSnapshotV1,
  snapshotId: string,
  callId: string,
  nowIso: string
) {
  return new OrderToolExecutor({
    callId,
    restaurant,
    menuSnapshotId: snapshotId,
    menu,
    engine: new DeterministicOrderEngine(),
    store,
    orderSink: new TicketOrderSinkAdapter(store),
    callbackHash: "hash_audit",
    nowMs: () => Date.parse(nowIso),
  });
}

async function confirmClassicBurger(executor: OrderToolExecutor) {
  const added = await executor.execute({
    id: "add-burger",
    name: "add_item",
    arguments: {
      item: "classic burger",
      modifiers: ["Medium", "Aged Sharp Cheddar", "Sea Salt Fries"],
    },
  });
  expect(added.ok).toBe(true);
  await executor.execute({ id: "name", name: "set_name", arguments: { first_name: "Sam" } });
  await executor.execute({ id: "pickup", name: "set_pickup_time", arguments: { mode: "asap" } });
  const read = await executor.execute({ id: "rb", name: "read_back", arguments: {} });
  expect(read.ok).toBe(true);
  const confirmed = await executor.execute({
    id: "confirm",
    name: "confirm_order",
    arguments: { caller_confirmed: true },
  });
    expect(confirmed.ok, JSON.stringify(confirmed.data)).toBe(true);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signAccessJwt(payload: Record<string, unknown>, audience: string) {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const header = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid: "test-kid", typ: "JWT" })));
  const body = bytesToBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        ...payload,
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    )
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(`${header}.${body}`))
  );
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  return {
    jwt: `${header}.${body}.${bytesToBase64Url(signature)}`,
    jwk: { kid: "test-kid", kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e },
  };
}

async function createCallHarness(opts: {
  llm?: LlmAdapter;
  ttsDelayMs?: number;
  restaurant?: Restaurant;
  startClockIso?: string;
}) {
  const restaurant = opts.restaurant ?? TEST_RESTAURANT;
  const menu = await loadTestMenu();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_AUD_${callId.slice(0, 8)}`;
  let clockMs = Date.parse(opts.startClockIso ?? "2026-12-09T18:00:00.000Z");
  const store = await SqliteCallStore.create();
  await seedStore(store, restaurant, snapshotId, menu);
  await startCall(store, restaurant, snapshotId, callId, new Date(clockMs).toISOString());

  const sessions: MockFlux[] = [];
  const spoken: string[] = [];
  let closedReason: string | null = null;
  const secret = "audit-stream-secret";
  const llm: LlmAdapter = opts.llm ?? {
    name: "audit-llm",
    async respond(_messages, _tools, options) {
      return {
        text: "How can I help?",
        toolCalls: [],
        model: options.model,
        usage: { inputTokens: 8, outputTokens: 4 },
      };
    },
  };

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant, callbackHash: "hash_audit" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: {
        name: "mock-flux",
        async open() {
          const session = new MockFlux();
          sessions.push(session);
          return session;
        },
      },
      llm,
      tts: {
        name: "mock-tts",
        async speak(text, options) {
          spoken.push(text);
          if (opts.ttsDelayMs) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, opts.ttsDelayMs);
              options.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(new DOMException("aborted", "AbortError"));
              });
            });
          }
          return {
            audio: new Uint8Array(160).fill(0x7f),
            characters: text.length,
            firstAudioMs: 5,
            model: options.model,
            voice: options.voice,
          };
        },
      },
      menuSource: {
        name: "mock-menu",
        async activeSnapshot() {
          return { snapshotId, checksum, menu };
        },
      },
      store,
      config: parseRuntimeConfig({
        LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        SILENCE_PROMPT_MS: "6000",
        SILENCE_HANGUP_MS: "8000",
      }),
      streamTokenSecret: secret,
      closeMarkGraceMs: 50,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send: () => {},
    close: (_code, reason) => {
      closedReason = reason ?? "closed";
    },
  });
  const token = await mintStreamToken(providerCallId, restaurant.id, secret, 60, clockMs);
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_AUDIT",
      start: { streamSid: "MZ_AUDIT", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_AUDIT", mark: { name: "greeting:0:end" } })
  );

  return {
    core,
    store,
    sessions,
    spoken,
    say: async (text: string) => {
      clockMs += 1000;
      sessions[sessions.length - 1]!.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
      await core.flushPendingTurns();
    },
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    getClosedReason: () => closedReason,
    getClockMs: () => clockMs,
  };
}

describe("Dec 21 restaurant-agnostic audit fixes", () => {
  it("1. downgrades unsigned Gemini tool turns and keeps signed parallel calls in one model turn", () => {
    const unsigned = toGeminiContents([
      { role: "user", content: "add a burger" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "auto-extra-1", name: "add_item", arguments: { item: "burger" } }],
      },
      { role: "tool", toolCallId: "auto-extra-1", content: JSON.stringify({ ok: true }) },
    ]);
    const unsignedParts = unsigned.contents.flatMap((entry) =>
      Array.isArray(entry["parts"]) ? (entry["parts"] as Array<Record<string, unknown>>) : []
    );
    expect(unsignedParts.some((part) => part["functionCall"])).toBe(false);
    expect(unsignedParts.some((part) => String(part["text"] ?? "").includes("add_item"))).toBe(true);

    const signature = "sig-parallel-1";
    const parallel = toGeminiContents([
      { role: "user", content: "burger and fries" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "c1",
            name: "add_item",
            arguments: { item: "burger" },
            thoughtSignature: signature,
            geminiFunctionCallPart: {
              functionCall: { name: "add_item", args: { item: "burger" } },
              thoughtSignature: signature,
            },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: JSON.stringify({ ok: true }) },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "c2",
            name: "add_item",
            arguments: { item: "fries" },
            geminiFunctionCallPart: { functionCall: { name: "add_item", args: { item: "fries" } } },
          },
        ],
      },
      { role: "tool", toolCallId: "c2", content: JSON.stringify({ ok: true }) },
    ]);
    const modelTurns = parallel.contents.filter((entry) => entry["role"] === "model");
    expect(modelTurns).toHaveLength(1);
    const parts = modelTurns[0]!["parts"] as Array<Record<string, unknown>>;
    expect(parts.filter((part) => part["functionCall"])).toHaveLength(2);
    expect(parts[0]!["thoughtSignature"]).toBe(signature);
  });

  it("2. lets a second post-confirmation single-select modifier edit succeed", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444401";
    const nowIso = "2026-12-09T18:00:00.000Z";
    await seedStore(store, TEST_RESTAURANT, snapshotId, menu);
    await startCall(store, TEST_RESTAURANT, snapshotId, callId, nowIso);
    const executor = makeExecutor(store, TEST_RESTAURANT, menu, snapshotId, callId, nowIso);
    await confirmClassicBurger(executor);

    const first = await executor.execute({
      id: "chg-1",
      name: "change_item",
      arguments: { match_item: "cheeseburger", modifiers: ["Well Done"] },
    });
    expect(first.ok, JSON.stringify(first.data)).toBe(true);
    expect(executor.getCart().items[0]!.modifiers.some((mod) => mod.modifierGroupId === "mg-cook-temp")).toBe(true);

    const second = await executor.execute({
      id: "chg-2",
      name: "change_item",
      arguments: { match_item: "cheeseburger", modifiers: ["Medium Well"] },
    });
    expect(second.ok).toBe(true);
    expect(second.data["code"]).not.toBe("MODIFIER_MAX_EXCEEDED");
    const temps = executor.getCart().items[0]!.modifiers.filter((mod) => mod.modifierGroupId === "mg-cook-temp");
    expect(temps).toHaveLength(1);
    expect(temps[0]!.nameCopy.toLowerCase()).toContain("medium well");
    store.close();
  });

  it("3. rejects removing the last item after confirmation instead of saving a $0 order", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444402";
    const nowIso = "2026-12-09T18:00:00.000Z";
    await seedStore(store, TEST_RESTAURANT, snapshotId, menu);
    await startCall(store, TEST_RESTAURANT, snapshotId, callId, nowIso);
    const executor = makeExecutor(store, TEST_RESTAURANT, menu, snapshotId, callId, nowIso);
    await confirmClassicBurger(executor);

    const removed = await executor.execute({
      id: "rm-last",
      name: "remove_item",
      arguments: { match_item: "cheeseburger" },
    });
    expect(removed.ok).toBe(false);
    expect(removed.data["code"]).toBe("EMPTY_ORDER_UPDATE");
    expect(executor.getCart().items.length).toBe(1);
    const saved = await store.getOrderById(executor.getConfirmedOrder()!.id, TEST_RESTAURANT.id);
    expect(saved!.items.length).toBe(1);
    expect(saved!.totalCents).toBeGreaterThan(0);
    store.close();
  });

  it("4. allocates daily order numbers atomically on the restaurant local business date", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    await seedStore(store, TEST_RESTAURANT, snapshotId, menu);

    // 2026-12-10 02:00 UTC is still 2026-12-09 21:00 in America/New_York, while the restaurant is open.
    const eveningUtc = "2026-12-10T02:00:00.000Z";
    expect(localBusinessDate(new Date(eveningUtc), "America/New_York")).toBe("2026-12-09");
    expect(eveningUtc.slice(0, 10)).toBe("2026-12-10");

    const firstCall = "44444444-4444-4444-8444-444444444403";
    const secondCall = "44444444-4444-4444-8444-444444444404";
    await startCall(store, TEST_RESTAURANT, snapshotId, firstCall, eveningUtc);
    await startCall(store, TEST_RESTAURANT, snapshotId, secondCall, eveningUtc);

    const first = makeExecutor(store, TEST_RESTAURANT, menu, snapshotId, firstCall, eveningUtc);
    const second = makeExecutor(store, TEST_RESTAURANT, menu, snapshotId, secondCall, eveningUtc);
    await confirmClassicBurger(first);
    await confirmClassicBurger(second);
    expect(first.getConfirmedOrder()!.orderNumber).toBe(1);
    expect(second.getConfirmedOrder()!.orderNumber).toBe(2);

    const [a, b] = await Promise.all([
      store.getNextDailyOrderNumber(TEST_RESTAURANT.id, "2026-12-09", "confirmed"),
      store.getNextDailyOrderNumber(TEST_RESTAURANT.id, "2026-12-09", "confirmed"),
    ]);
    expect(new Set([a, b]).size).toBe(2);
    store.close();
  });

  it("5. treats overnight and midnight-close windows as open", () => {
    const evening = checkOpeningHours(
      OVERNIGHT_HOURS,
      null,
      "America/New_York",
      new Date("2026-12-10T03:00:00Z") // 22:00 ET
    );
    expect(evening.isOpenNow).toBe(true);

    const afterMidnight = checkOpeningHours(
      OVERNIGHT_HOURS,
      null,
      "America/New_York",
      new Date("2026-12-10T06:30:00Z") // 01:30 ET
    );
    expect(afterMidnight.isOpenNow).toBe(true);

    const midnightClose = checkOpeningHours(
      MIDNIGHT_CLOSE_HOURS,
      null,
      "America/New_York",
      new Date("2026-12-10T03:30:00Z") // 22:30 ET
    );
    expect(midnightClose.isOpenNow).toBe(true);

    const pickup = validateScheduledPickupTime(
      OVERNIGHT_HOURS,
      null,
      "America/New_York",
      20,
      { localDate: "2026-12-10", localTime: "01:00" },
      new Date("2026-12-10T04:00:00Z")
    );
    expect(pickup.valid).toBe(true);
  });

  it("6. finalizes a call once and does not double-count usage_daily", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444405";
    await seedStore(store, TEST_RESTAURANT, snapshotId, menu);
    await startCall(store, TEST_RESTAURANT, snapshotId, callId, "2026-12-09T18:00:00.000Z");

    const metrics = {
      turnCount: 2,
      latencyP50Ms: 400,
      latencyP95Ms: 800,
      sttMinutes: 1,
      ttsChars: 40,
      cartesiaTtsChars: 0,
      llmInputTokens: 10,
      llmOutputTokens: 8,
      bargeIns: 0,
      falseBargeIns: 0,
      sttNeurons: 1,
      ttsNeurons: 1,
      llmNeurons: 1,
      totalNeurons: 12,
      cartesiaEstCostMicrousd: 0,
      estCostMicrousd: 100,
    };
    await store.finalizeCall(callId, TEST_RESTAURANT.id, "2026-12-09", {
      endedAt: "2026-12-09T18:05:00.000Z",
      durationS: 300,
      outcome: "order",
      transferReason: null,
      menuSnapshotId: snapshotId,
      retentionUntil: "2027-01-08T18:05:00.000Z",
      metrics,
    });
    await store.finalizeCall(callId, TEST_RESTAURANT.id, "2026-12-09", {
      endedAt: "2026-12-09T18:06:00.000Z",
      durationS: 10,
      outcome: "error",
      transferReason: null,
      menuSnapshotId: snapshotId,
      retentionUntil: "2027-01-08T18:06:00.000Z",
      metrics: { ...metrics, totalNeurons: 0, estCostMicrousd: 0 },
    });

    const row = store.db.prepare(`SELECT outcome, ended_at, neurons_used FROM call WHERE id = ?`).get(callId) as {
      outcome: string;
      ended_at: string;
      neurons_used: number;
    };
    expect(row.outcome).toBe("order");
    expect(row.ended_at).toBe("2026-12-09T18:05:00.000Z");
    expect(row.neurons_used).toBe(12);
    const usage = store.db
      .prepare(`SELECT calls, neurons FROM usage_daily WHERE restaurant_id = ? AND date = ?`)
      .get(TEST_RESTAURANT.id, "2026-12-09") as { calls: number; neurons: number };
    expect(usage.calls).toBe(1);
    expect(usage.neurons).toBe(12);
    store.close();
  });

  it("7. does not treat bare Hot/Cold/Warm answers as weather small talk", async () => {
    expect(classifySmallTalk("Hot")).toBeNull();
    expect(classifySmallTalk("Cold")).toBeNull();
    expect(classifySmallTalk("Warm")).toBeNull();
    expect(classifySmallTalk("Crazy weather out there today, huh?")).toBe("weather");

    const h = await createCallHarness({
      llm: {
        name: "pending-llm",
        async respond(_m, _t, o) {
          return {
            text: "",
            toolCalls: [{ id: "w1", name: "add_item", arguments: { item: "wings", size: "6 piece" } }],
            model: o.model,
            usage: { inputTokens: 10, outputTokens: 4 },
          };
        },
      },
    });
    await h.say("Can I get wings?");
    await h.say("Hot");
    expect(h.spoken.some((line) => /weather|umbrella|stay dry|bundle up/i.test(line))).toBe(false);
    h.store.close();
  });

  it("8. lets cart edits and questions through while waiting for a name", async () => {
    const h = await createCallHarness({
      llm: {
        name: "name-llm",
        async respond(messages, _t, o) {
          const lastUser = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
          if (/classic burger/i.test(lastUser) && !/remove|total|how much/i.test(lastUser)) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "n-add",
                  name: "add_item",
                  arguments: {
                    item: "classic burger",
                    modifiers: ["Medium", "Aged Sharp Cheddar", "Sea Salt Fries"],
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 10, outputTokens: 4 },
            };
          }
          if (/remove/i.test(lastUser)) {
            return {
              text: "",
              toolCalls: [{ id: "n-rm", name: "remove_item", arguments: { match_item: "cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 10, outputTokens: 4 },
            };
          }
          return { text: "Your total is ready.", toolCalls: [], model: o.model, usage: { inputTokens: 8, outputTokens: 4 } };
        },
      },
    });
    await h.say("I'll have a classic burger, medium, cheddar, fries");
    await h.say("that's all");
    expect(h.spoken.some((line) => /name/i.test(line))).toBe(true);
    await h.say("what's the total?");
    expect(h.spoken.at(-1)?.toLowerCase()).not.toMatch(/what name should i put/);
    await h.say("remove the burger");
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(0);
    h.store.close();
  });

  it("9. reconnects Flux once when error and close fire for the same session", async () => {
    const h = await createCallHarness({});
    expect(h.sessions).toHaveLength(1);
    h.sessions[0]!.emit({ type: "error", error: new Error("socket boom") });
    h.sessions[0]!.emit({ type: "close", reason: "socket boom" });
    await h.core.flushPendingTurns();
    expect(h.sessions.length).toBe(2);
    expect(h.sessions[0]!.closed).toBe(true);
    h.store.close();
  });

  it("10. keeps first names Na/Nil and modifier None through argument normalization", () => {
    expect(normalizeToolArguments({ first_name: "Na" })).toEqual({ first_name: "Na" });
    expect(normalizeToolArguments({ first_name: "Nil" })).toEqual({ first_name: "Nil" });
    expect(normalizeToolArguments({ first_name: "none" })).toEqual({ first_name: null });
    expect(normalizeToolArguments({ modifiers: ["None", "Hot"] })).toEqual({ modifiers: ["None", "Hot"] });
    expect(normalizeToolArguments({ modifiers: "none" })).toEqual({ modifiers: [] });
  });

  it("11. fails closed without a Twilio token outside development and verifies Access JWTs", async () => {
    const store = await SqliteCallStore.create();
    const staging = await handleWorkerFetch(
      new Request("https://phoneaway.example.workers.dev/webhooks/twilio/voice", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "CallSid=CA_NO_TOKEN&To=%2B14105550100",
      }),
      {
        telephony: new TwilioTelephonyAdapter(),
        store,
        config: parseRuntimeConfig({ ENVIRONMENT: "staging" }),
        streamTokenSecret: "secret",
        callerHashSalt: "salt",
        forwardToCallSession: async () => new Response("no"),
      }
    );
    expect(staging.status).toBe(503);

    const signed = await signAccessJwt({ email: "reviewer@examplecorp.com" }, "aud-123");
    const verified = await verifyCloudflareAccessJwt(signed.jwt, { aud: "aud-123", jwks: [signed.jwk] });
    expect(verified.ok).toBe(true);
    const badAud = await verifyCloudflareAccessJwt(signed.jwt, { aud: "other-aud", jwks: [signed.jwk] });
    expect(badAud.ok).toBe(false);

    const access = await verifyReviewerAccess(
      new Request("https://example.com/tickets", {
        headers: { "Cf-Access-Jwt-Assertion": signed.jwt },
      }),
      {
        requireCloudflareAccess: true,
        accessAud: "aud-123",
        fetchJwks: async () => [signed.jwk],
        accessCertsUrl: "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
      }
    );
    expect(access.allowed).toBe(true);
    store.close();
  });

  it("12. keeps 'and' dish names intact and does not treat quantity as a numeric size", async () => {
    const menu = await loadTestMenu();
    const dishes = extractExplicitDishes("I'll have mac and cheese and fries", menu);
    expect(dishes.dishes.some((dish) => /mac/i.test(dish.item.name)), JSON.stringify(dishes)).toBe(true);
    expect(dishes.dishes.some((dish) => /fries/i.test(dish.item.name))).toBe(true);

    const wings = extractExplicitDishes("two 12-piece wings", menu);
    const wingDish = wings.dishes.find((dish) => dish.item.id === "item-wings");
    expect(wingDish?.sizeQuery).toBe("12");
  });

  it("13. rejects zero, negative, and fractional qty_to_remove", async () => {
    const menu = await loadTestMenu();
    const store = await SqliteCallStore.create();
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444406";
    const nowIso = "2026-12-09T18:00:00.000Z";
    await seedStore(store, TEST_RESTAURANT, snapshotId, menu);
    await startCall(store, TEST_RESTAURANT, snapshotId, callId, nowIso);
    const executor = makeExecutor(store, TEST_RESTAURANT, menu, snapshotId, callId, nowIso);
    await executor.execute({
      id: "add",
      name: "add_item",
      arguments: { item: "margherita pizza", size: "small", qty: 2 },
    });
    for (const qty of [0, -1, 1.5]) {
      const result = await executor.execute({
        id: `rm-${qty}`,
        name: "remove_item",
        arguments: { match_item: "margherita", qty_to_remove: qty },
      });
      expect(result.ok).toBe(false);
      expect(result.data["code"]).toBe("INVALID_QUANTITY");
    }
    expect(executor.getCart().items[0]!.qty).toBe(2);
    store.close();
  });

  it("14. lets a caller barge in on the silence goodbye instead of hanging up", async () => {
    const h = await createCallHarness({ ttsDelayMs: 80 });
    h.advanceMs(6000);
    expect(await h.core.checkSilenceTimeout()).toBe("prompted");
    await h.core.handleRawStreamMessage(
      JSON.stringify({ event: "mark", streamSid: "MZ_AUDIT", mark: { name: "turn:1:s0:end" } })
    );
    h.advanceMs(8000);
    const hangup = h.core.checkSilenceTimeout();
    await new Promise((resolve) => setTimeout(resolve, 10));
    h.sessions[0]!.emit({ type: "turnStart", text: "wait I am still here", timestampMs: h.getClockMs() });
    const result = await hangup;
    expect(result).not.toBe("hung_up");
    expect(h.getClosedReason()).toBeNull();
    h.store.close();
  });

  it("15. reports 86 before large-quantity or empty size prompts", async () => {
    const menu = await loadTestMenu();
    const engine = new DeterministicOrderEngine();
    const allSizesOut: MenuSnapshotV1 = {
      ...menu,
      items: menu.items.map((item) =>
        item.id === "item-wings"
          ? {
              ...item,
              sizes: item.sizes?.map((size) => ({ ...size, available: false, is86: true })),
            }
          : item
      ),
    };
    const sized = engine.buildValidatedCartItem({ itemQuery: "wings", qty: 12 }, allSizesOut);
    expect(sized.ok).toBe(false);
    expect(sized.code).toBe("UNAVAILABLE_86");
    expect(sized.message.toLowerCase()).not.toMatch(/we have\s*\./);
    expect(sized.message.length).toBeGreaterThan(10);

    const missing = engine.buildValidatedCartItem({ itemQuery: "not-a-real-dish", qty: 12 }, menu);
    expect(missing.code).toBe("ITEM_NOT_FOUND");
  });
});
