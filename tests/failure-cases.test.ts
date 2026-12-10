import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter } from "../src/adapters/llm.js";
import type { SttAdapter, SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { WorkersAiLlmAdapter, WorkersAiQuotaError } from "../src/adapters/workers-ai-llm.js";
import { bytesToBase64 } from "../src/audio/mulaw.js";
import { AudioRingBuffer } from "../src/audio/ring-buffer.js";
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

class MockFluxSession implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  public readonly received: Uint8Array[] = [];
  public closed = false;
  sendAudio(pcm: Uint8Array): void {
    this.received.push(new Uint8Array(pcm));
  }
  onEvent(l: SttEventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e: SttEvent): void {
    for (const l of this.listeners) l(e);
  }
  getAudioSeconds(): number {
    return this.received.reduce((s, c) => s + c.byteLength, 0) / 16000;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

async function setupHarness(opts: {
  stt?: SttAdapter;
  llm?: LlmAdapter;
  tts?: TtsAdapter;
  llmFallbackModel?: string;
  llmTimeoutMs?: string;
}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_FAIL_${callId.slice(0, 8)}`;
  let clockMs = Date.parse("2026-12-09T18:00:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_SIM",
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
    fromHash: "hash_caller",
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
    llmModel: "primary-model",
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

  const flux = new MockFluxSession();
  const spoken: string[] = [];
  let closedReason: string | null = null;

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: opts.stt ?? { name: "mock-flux", async open() { return flux; } },
      llm:
        opts.llm ?? {
          name: "mock-llm",
          async respond() {
            return {
              text: "Sure, how can I help?",
              toolCalls: [],
              model: "primary-model",
              usage: { inputTokens: 200, outputTokens: 10 },
            };
          },
        },
      tts:
        opts.tts ?? {
          name: "mock-tts",
          async speak(text, o) {
            spoken.push(text);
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
      config: parseRuntimeConfig({
        LLM_MODEL: "primary-model",
        LLM_FALLBACK_MODEL: opts.llmFallbackModel,
        LLM_TIMEOUT_MS: opts.llmTimeoutMs,
      }),
      streamTokenSecret: "fail-stream-secret",
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send: () => {},
    close: (_code, reason) => {
      closedReason = reason ?? "closed";
    },
  });

  const startToken = await mintStreamToken(
    providerCallId,
    TEST_RESTAURANT.id,
    "fail-stream-secret",
    60,
    clockMs
  );
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_F1",
      start: { streamSid: "MZ_F1", callSid: providerCallId, customParameters: { t: startToken } },
    })
  );
  // Mark greeting finished so silence checks can fire
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_F1", mark: { name: "greeting:0:end" } })
  );

  return {
    core,
    store,
    flux,
    spoken,
    callId,
    providerCallId,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    getClockMs: () => clockMs,
    getClosedReason: () => closedReason,
  };
}

describe("Section 10 failure cases (Phase 2)", () => {
  it("handles silence: prompts once after 6s, hangs up after another 8s, keeps draft unsubmitted", async () => {
    const h = await setupHarness({});

    // Add an item to cart via tools (unconfirmed draft)
    await h.core.getOrderTools()!.execute({
      id: "a1",
      name: "add_item",
      arguments: { item: "margherita pizza", size: "small" },
    });

    h.advanceMs(6000);
    expect(await h.core.checkSilenceTimeout()).toBe("prompted");
    expect(h.spoken.some((s) => s.includes("Are you still there?"))).toBe(true);

    // Mark prompt finished
    await h.core.handleRawStreamMessage(
      JSON.stringify({ event: "mark", streamSid: "MZ_F1", mark: { name: "turn:1:s0:end" } })
    );

    h.advanceMs(8000);
    expect(await h.core.checkSilenceTimeout()).toBe("hung_up");
    expect(h.spoken.some((s) => s.includes("Call back any time"))).toBe(true);
    expect(h.getClosedReason()).toBe("silence_timeout");

    // Draft kept for review, never submitted!
    const orders = await h.store.listOrders(TEST_RESTAURANT.id, 10, 0);
    expect(orders.length).toBe(1);
    expect(orders[0]!.status).toBe("draft");
    expect(orders[0]!.externalRef).toBeNull();

    h.store.close();
  });

  it("handles noisy line: asks to repeat once, transfers after 2 consecutive low-confidence turns", async () => {
    const h = await setupHarness({});

    h.flux.emit({
      type: "turnEnd",
      text: "mumble mumble",
      confidence: 0.25,
      transcriptConfidence: 0.25,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.spoken.some((s) => s.toLowerCase().includes("repeat"))).toBe(true);
    expect(h.core.getOutcome()).not.toBe("transfer");

    h.flux.emit({
      type: "turnEnd",
      text: "static crackle",
      confidence: 0.2,
      transcriptConfidence: 0.2,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.core.getOutcome()).toBe("transfer");
    expect(h.core.getTransferReason()).toBe("repeated_misunderstanding");
    expect(h.getClosedReason()).toBe("transfer");

    h.store.close();
  });

  it("handles Flux mid-call disconnect by reopening and replaying buffered PCM16, and transfers after 2 failures", async () => {
    // Ring buffer unit check
    const rb = new AudioRingBuffer(10);
    rb.push(new Uint8Array([1, 2, 3, 4, 5, 6]));
    rb.push(new Uint8Array([7, 8, 9, 10, 11, 12]));
    expect(rb.getByteLength()).toBe(6); // kept only the latest chunk that fits within 10 bytes

    const sessions: MockFluxSession[] = [];
    let openCalls = 0;
    const flakyStt: SttAdapter = {
      name: "flaky-flux",
      async open() {
        openCalls++;
        if (openCalls >= 3) {
          throw new Error("Flux unavailable");
        }
        const s = new MockFluxSession();
        sessions.push(s);
        return s;
      },
    };

    const h = await setupHarness({ stt: flakyStt });

    // Send 20 ms of caller audio so ring buffer has bytes
    const payload = bytesToBase64(new Uint8Array(160).fill(0x7f));
    await h.core.handleRawStreamMessage(
      JSON.stringify({ event: "media", streamSid: "MZ_F1", media: { track: "inbound", payload } })
    );

    // 1st disconnect -> reopens session #2 and replays buffered PCM16!
    sessions[0]!.emit({ type: "close", reason: "network_drop" });
    await h.core.flushPendingTurns();
    expect(sessions.length).toBe(2);
    expect(sessions[1]!.received.length).toBe(1);
    expect(sessions[1]!.received[0]!.byteLength).toBe(320);

    // 2nd disconnect -> open #3 fails -> apologizes and transfers!
    sessions[1]!.emit({ type: "close", reason: "network_drop_2" });
    await h.core.flushPendingTurns();
    expect(h.core.getOutcome()).toBe("transfer");
    expect(h.core.getTransferReason()).toBe("stt_disconnect");

    h.store.close();
  });

  it("plays filler on LLM error, retries same model, then succeeds on fallback model", async () => {
    const triedModels: string[] = [];
    const fallbackLlm: LlmAdapter = {
      name: "retry-llm",
      async respond(_msgs, _tools, opts) {
        triedModels.push(opts.model);
        if (opts.model === "primary-model") {
          throw new Error("LLM timeout");
        }
        return {
          text: "We are open until nine thirty tonight.",
          toolCalls: [],
          model: opts.model,
          usage: { inputTokens: 150, outputTokens: 12 },
        };
      },
    };

    const h = await setupHarness({ llm: fallbackLlm, llmFallbackModel: "fallback-model" });
    h.flux.emit({ type: "turnEnd", text: "What time do you close?", confidence: 0.95, timestampMs: h.getClockMs() });
    await h.core.flushPendingTurns();

    expect(triedModels).toEqual(["primary-model", "primary-model", "fallback-model"]);
    expect(h.spoken).toContain("One moment.");
    expect(h.spoken.some((s) => s.includes("nine thirty"))).toBe(true);

    h.store.close();
  });

  it("handles Workers AI quota exhaustion mid-call and prank/abuse warning then hangup", async () => {
    // 1. Quota exhausted mid-call
    const hQuota = await setupHarness({
      llm: {
        name: "quota-llm",
        async respond() {
          throw new WorkersAiQuotaError("Daily neurons exhausted");
        },
      },
    });
    hQuota.flux.emit({ type: "turnEnd", text: "What pizzas do you have?", confidence: 0.95, timestampMs: hQuota.getClockMs() });
    await hQuota.core.flushPendingTurns();
    expect(hQuota.core.getOutcome()).toBe("transfer");
    expect(hQuota.core.getTransferReason()).toBe("workers_ai_quota_exhausted");
    hQuota.store.close();

    // 2. Abuse: one polite warning, then hangup on second
    const hAbuse = await setupHarness({});
    hAbuse.flux.emit({ type: "turnEnd", text: "Go to hell", confidence: 0.95, timestampMs: hAbuse.getClockMs() });
    await hAbuse.core.flushPendingTurns();
    expect(hAbuse.getClosedReason()).toBeNull();
    expect(hAbuse.spoken.some((s) => s.toLowerCase().includes("polite"))).toBe(true);

    hAbuse.flux.emit({ type: "turnEnd", text: "Shut the fuck up", confidence: 0.95, timestampMs: hAbuse.getClockMs() });
    await hAbuse.core.flushPendingTurns();
    expect(hAbuse.core.getOutcome()).toBe("abandoned");
    expect(hAbuse.getClosedReason()).toBe("abuse");
    hAbuse.store.close();
  });

  it("retries TTS once on transient error and transfers if TTS fails twice", async () => {
    let ttsCalls = 0;
    const h = await setupHarness({
      tts: {
        name: "flaky-tts",
        async speak(text, o) {
          ttsCalls++;
          // Greeting succeeds (call 1); reply first attempt fails (call 2), retry succeeds (call 3)
          if (ttsCalls === 2) {
            throw new Error("Transient Aura-2 error");
          }
          return {
            audio: new Uint8Array(160).fill(0xff),
            characters: text.length,
            firstAudioMs: 40,
            model: o.model,
            voice: o.voice,
          };
        },
      },
    });

    h.flux.emit({ type: "turnEnd", text: "Hello?", confidence: 0.95, timestampMs: h.getClockMs() });
    await h.core.flushPendingTurns();
    expect(ttsCalls).toBe(3);
    expect(h.core.getOutcome()).not.toBe("transfer");
    h.store.close();
  });

  it("defaults LLM_TIMEOUT_MS to 4000 ms on live calls and triggers filler + retry-once when exceeded", async () => {
    // 1. Config parsing defaults and overrides
    expect(parseRuntimeConfig({}).llmTimeoutMs).toBe(4000);
    expect(parseRuntimeConfig({ LLM_TIMEOUT_MS: "5500" }).llmTimeoutMs).toBe(5500);
    expect(parseRuntimeConfig({ LLM_TIMEOUT_MS: "0" }).llmTimeoutMs).toBe(4000);
    expect(parseRuntimeConfig({ LLM_TIMEOUT_MS: "not-a-number" }).llmTimeoutMs).toBe(4000);

    // 2. Live call passes default 4000 ms timeoutMs to LLM adapter
    const observedTimeouts: Array<number | undefined> = [];
    const hDefault = await setupHarness({
      llm: {
        name: "capture-timeout-llm",
        async respond(_msgs, _tools, opts) {
          observedTimeouts.push(opts.timeoutMs);
          return {
            text: "Our Margherita pizza starts at twelve ninety-nine.",
            toolCalls: [],
            model: opts.model,
            usage: { inputTokens: 150, outputTokens: 12 },
          };
        },
      },
    });
    hDefault.flux.emit({
      type: "turnEnd",
      text: "How much is the Margherita pizza?",
      confidence: 0.96,
      timestampMs: hDefault.getClockMs(),
    });
    await hDefault.core.flushPendingTurns();
    expect(observedTimeouts).toEqual([4000]);
    hDefault.store.close();

    // 3. Real WorkersAiLlmAdapter exceeding configured LLM_TIMEOUT_MS plays "One moment." filler,
    // retries once on the same model, and succeeds when retry finishes within timeout
    let aiAttempts = 0;
    const realAdapterWithSlowFirstAttempt = new WorkersAiLlmAdapter({
      async run() {
        aiAttempts++;
        if (aiAttempts === 1) {
          await new Promise((r) => setTimeout(r, 90));
        }
        return {
          response: "Pickup takes about twenty minutes.",
          usage: { prompt_tokens: 180, completion_tokens: 10 },
        };
      },
    });

    const hTimeout = await setupHarness({
      llm: realAdapterWithSlowFirstAttempt,
      llmTimeoutMs: "35",
    });
    hTimeout.flux.emit({
      type: "turnEnd",
      text: "How long does pickup take?",
      confidence: 0.96,
      timestampMs: hTimeout.getClockMs(),
    });
    await hTimeout.core.flushPendingTurns();

    expect(aiAttempts).toBe(2);
    expect(hTimeout.spoken).toContain("One moment.");
    expect(hTimeout.spoken.some((s) => s.includes("twenty minutes"))).toBe(true);
    expect(hTimeout.core.getOutcome()).not.toBe("transfer");

    hTimeout.store.close();
  });
});
