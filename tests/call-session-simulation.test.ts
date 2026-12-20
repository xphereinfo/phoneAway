import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage } from "../src/adapters/llm.js";
import type { MenuSourceAdapter } from "../src/adapters/menu-source.js";
import type { SttAdapter, SttEvent, SttEventListener, SttOpenOptions, SttSession } from "../src/adapters/stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import type { TtsAdapter, TtsSpeakOptions } from "../src/adapters/tts.js";
import { bytesToBase64 } from "../src/audio/mulaw.js";
import { runLlmBenchmark } from "../src/benchmark/llm-benchmark.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { Restaurant } from "../src/types/domain.js";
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
    sun: [{ open: "12:00", close: "20:00" }],
    mon: [],
    tue: [{ open: "11:00", close: "21:30" }],
    wed: [{ open: "11:00", close: "21:30" }],
    thu: [{ open: "11:00", close: "21:30" }],
    fri: [{ open: "11:00", close: "22:30" }],
    sat: [{ open: "11:00", close: "22:30" }],
  },
  holidayHours: null,
  transferE164: "+14105550999",
  maxOrderCents: 25000,
  tapawayTenantId: null,
  tapawayLocationId: null,
  createdAt: "2026-12-09T12:00:00Z",
};

class SimulatedFluxSession implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  public readonly receivedPcmChunks: Uint8Array[] = [];
  public closed = false;

  sendAudio(pcm16Bytes: Uint8Array): void {
    this.receivedPcmChunks.push(pcm16Bytes);
  }

  onEvent(listener: SttEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: SttEvent): void {
    for (const l of this.listeners) l(event);
  }

  getAudioSeconds(): number {
    const totalBytes = this.receivedPcmChunks.reduce((acc, c) => acc + c.byteLength, 0);
    return totalBytes / (8000 * 2);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe("Phase 1 end-to-end simulated answered call", () => {
  it("greets with automated-assistant line, decodes mu-law to Flux, answers menu questions via Aura-2, handles barge-in & card redaction, and logs latency/neurons", async () => {
    const menuRaw = await readFile(
      resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"),
      "utf8"
    );
    const menu = JSON.parse(menuRaw) as MenuSnapshotV1;
    const checksum = await computeMenuChecksum(menu);
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444444";

    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_SIM",
      mode: "test",
      publishedE164: null,
      activeFrom: "2026-12-09T12:00:00Z",
      activeTo: null,
    });
    store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);

    let clockMs = Date.parse("2026-12-09T18:00:00.000Z");

    await store.upsertCallStart({
      id: callId,
      restaurantId: TEST_RESTAURANT.id,
      phoneNumberId: "22222222-2222-4222-8222-222222222222",
      provider: "twilio",
      providerCallId: "CA_SIM_PHASE1",
      fromHash: "hash_caller",
      fromMasked: "***-***-0199",
      forwardedFromMasked: null,
      startedAt: new Date(clockMs).toISOString(),
      answeredAt: new Date(clockMs).toISOString(),
      endedAt: null,
      durationS: null,
      outcome: null,
      transferReason: null,
      menuSnapshotId: null,
      sttModel: "@cf/deepgram/flux",
      llmModel: "simulated-benchmark-model",
      ttsModel: "@cf/deepgram/aura-2-en",
      voice: "asteria",
      configVersion: "v0.1-phase1",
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

    // Simulated adapters
    let capturedSttOptions: SttOpenOptions | null = null;
    const fluxSession = new SimulatedFluxSession();
    const sttAdapter: SttAdapter = {
      name: "sim-flux",
      async open(opts) {
        capturedSttOptions = opts;
        return fluxSession;
      },
    };

    const capturedLlmPrompts: LlmMessage[][] = [];
    const llmAdapter: LlmAdapter = {
      name: "sim-llm",
      async respond(messages) {
        capturedLlmPrompts.push(messages);
        clockMs += 260; // Simulate 260 ms LLM latency
        const lastUser = messages[messages.length - 1]?.content.toLowerCase() ?? "";
        if (lastUser.includes("margherita")) {
          return {
            text: "Our Wood-Fired Margherita Pizza comes in three sizes. Small is twelve ninety-nine, medium is sixteen ninety-nine, and large is nineteen ninety-nine.",
            toolCalls: [],
            model: "simulated-benchmark-model",
            usage: { inputTokens: 620, outputTokens: 28, ttftMs: 180 },
          };
        }
        return {
          text: "We serve starters, salads, burgers, sandwiches, wood-fired pizzas, and grill plates. What sounds good today?",
          toolCalls: [],
          model: "simulated-benchmark-model",
          usage: { inputTokens: 540, outputTokens: 20, ttftMs: 160 },
        };
      },
    };

    const spokenByTts: Array<{ text: string; options: TtsSpeakOptions }> = [];
    const ttsAdapter: TtsAdapter = {
      name: "sim-aura-2",
      async speak(text, options) {
        spokenByTts.push({ text, options });
        clockMs += 180; // Simulate 180 ms Aura-2 first audio
        return {
          audio: new Uint8Array(480).fill(0xfe), // 60 ms = three 160-byte Twilio frames
          characters: text.length,
          firstAudioMs: 180,
          model: options.model,
          voice: options.voice,
        };
      },
    };

    const menuSource: MenuSourceAdapter = {
      name: "sim-menu-source",
      async activeSnapshot() {
        return { snapshotId, checksum, menu };
      },
    };

    const outboundFrames: Array<Record<string, unknown>> = [];
    let socketClosed = false;

    const streamSecret = "sim-stream-secret";
    const core = new CallSessionCore(
      { callId, providerCallId: "CA_SIM_PHASE1", restaurant: TEST_RESTAURANT },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: sttAdapter,
        llm: llmAdapter,
        tts: ttsAdapter,
        menuSource,
        store,
        config: parseRuntimeConfig({
          STT_MODEL: "@cf/deepgram/flux",
          TTS_MODEL: "@cf/deepgram/aura-2-en",
          TTS_VOICE: "asteria",
          LLM_MODEL: "simulated-benchmark-model",
        }),
        streamTokenSecret: streamSecret,
        nowMs: () => clockMs,
      }
    );

    expect(
      core.attachSocket({
        send: (data) => outboundFrames.push(JSON.parse(data) as Record<string, unknown>),
        close: () => {
          socketClosed = true;
        },
      })
    ).toBe(true);

    // Second socket must be rejected (one stream per call, Section 10)
    expect(core.attachSocket({ send: () => {}, close: () => {} })).toBe(false);

    // 1. Twilio connected + start events (with signed customParameters.t)
    const startToken = await mintStreamToken("CA_SIM_PHASE1", TEST_RESTAURANT.id, streamSecret, 60, clockMs);
    await core.handleRawStreamMessage(JSON.stringify({ event: "connected", protocol: "Call" }));
    await core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_SIM_1",
        start: {
          streamSid: "MZ_SIM_1",
          callSid: "CA_SIM_PHASE1",
          customParameters: { t: startToken },
        },
      })
    );

    // Verify Flux opened with linear16 and menu keyterms
    expect(capturedSttOptions).not.toBeNull();
    expect(capturedSttOptions!.encoding).toBe("linear16");
    expect(capturedSttOptions!.keyterms?.length).toBeGreaterThan(20);

    // Verify greeting synthesized with recording notice + automated-assistant disclosure (D8)
    expect(spokenByTts[0]?.text.toLowerCase()).toContain("recorded");
    expect(spokenByTts[0]?.text.toLowerCase()).toContain("automated assistant");
    expect(spokenByTts[0]?.options.format).toBe("mulaw");
    expect(spokenByTts[0]?.options.rate).toBe(8000);
    expect(outboundFrames.some((f) => f["event"] === "media")).toBe(true);
    expect(outboundFrames.some((f) => f["event"] === "mark")).toBe(true);

    // 2. Caller sends 1 second of 8 kHz mu-law audio (50 frames x 160 bytes)
    const framePayload = bytesToBase64(new Uint8Array(160).fill(0x7f));
    for (let i = 0; i < 50; i++) {
      await core.handleRawStreamMessage(
        JSON.stringify({
          event: "media",
          streamSid: "MZ_SIM_1",
          media: { track: "inbound", chunk: String(i), timestamp: String(i * 20), payload: framePayload },
        })
      );
    }
    // 50 frames * 160 samples * 2 bytes/sample = 16,000 bytes linear16 PCM forwarded to Flux
    expect(fluxSession.receivedPcmChunks.length).toBe(50);
    expect(fluxSession.receivedPcmChunks[0]!.byteLength).toBe(320);

    // 3. Barge-in during greeting playback -> sends `clear` to Twilio
    fluxSession.emit({ type: "turnStart", text: "Wait, I have a question", timestampMs: clockMs });
    expect(outboundFrames.some((f) => f["event"] === "clear")).toBe(true);

    // 4. Turn 1: "What do you have?" (Phase 1 exit check scenario!)
    clockMs += 1000;
    fluxSession.emit({
      type: "turnEnd",
      text: "What do you have?",
      confidence: 0.94,
      timestampMs: clockMs,
    });
    await core.flushPendingTurns();
    expect(capturedLlmPrompts.length).toBe(1);
    expect(capturedLlmPrompts[0]![0]!.content).toContain("Cedar & Spice Kitchen");

    // 5. Turn 2: "How much is the Margherita pizza?"
    clockMs += 2000;
    fluxSession.emit({
      type: "turnEnd",
      text: "How much is the Margherita pizza?",
      confidence: 0.97,
      timestampMs: clockMs,
    });
    await core.flushPendingTurns();
    expect(capturedLlmPrompts[1]![0]!.content).toContain("twelve ninety-nine");
    expect(spokenByTts.some((s) => s.text.includes("twelve ninety-nine"))).toBe(true);

    // 6. Turn 3: Caller starts reading a card number -> redacted before DB insert & refused
    clockMs += 2000;
    fluxSession.emit({
      type: "turnEnd",
      text: "Can I pay with 4111 2222 3333 4444?",
      confidence: 0.95,
      timestampMs: clockMs,
    });
    await core.flushPendingTurns();
    expect(spokenByTts.some((s) => s.text.toLowerCase().includes("pay at pickup"))).toBe(true);

    // 7. Stream stop -> finalizes call record, latency p50/p95, neurons, and usage_daily
    clockMs += 5000;
    await core.handleRawStreamMessage(
      JSON.stringify({
        event: "stop",
        streamSid: "MZ_SIM_1",
        stop: { callSid: "CA_SIM_PHASE1" },
      })
    );

    expect(fluxSession.closed).toBe(true);
    expect(socketClosed).toBe(false);

    // Verify persisted Section 13 records in real SQLite!
    const callRow = await store.getCallByProviderId("CA_SIM_PHASE1");
    expect(callRow).not.toBeNull();
    expect(callRow!.menuSnapshotId).toBe(snapshotId);
    expect(callRow!.latencyP50Ms).toBeGreaterThan(0);
    expect(callRow!.latencyP95Ms).toBeGreaterThanOrEqual(callRow!.latencyP50Ms!);
    expect(callRow!.bargeIns).toBe(1);
    expect(callRow!.neuronsUsed).toBeGreaterThan(0);
    expect(callRow!.estCostMicrousd).toBeGreaterThan(0);
    expect(callRow!.retentionUntil).toMatch(/^2027-01-08T/); // 30 days from 2026-12-09 (D12)

    // Verify card digits were NEVER stored in call_turn
    const turns = store.db
      .prepare("SELECT speaker, text_redacted, response_latency_ms FROM call_turn WHERE call_id = ? ORDER BY seq")
      .all(callId) as Array<{
      speaker: string;
      text_redacted: string;
      response_latency_ms: number | null;
    }>;
    expect(turns.length).toBe(7); // greeting + 3 caller turns + 3 agent replies
    expect(turns.some((t) => t.text_redacted.includes("4111"))).toBe(false);
    expect(turns.some((t) => t.text_redacted.includes("[REDACTED_CARD]"))).toBe(true);

    // Verify usage_daily updated
    const usage = store.db
      .prepare("SELECT calls, neurons, tts_chars, llm_in_tokens FROM usage_daily WHERE restaurant_id = ?")
      .get(TEST_RESTAURANT.id) as {
      calls: number;
      neurons: number;
      tts_chars: number;
      llm_in_tokens: number;
    };
    expect(usage.calls).toBe(1);
    expect(usage.neurons).toBe(callRow!.neuronsUsed);
    expect(usage.tts_chars).toBeGreaterThan(200);
    expect(usage.llm_in_tokens).toBe(1160);

    // Also smoke-test the Week 1 LLM benchmark harness scaffold
    const benchResults = await runLlmBenchmark(
      llmAdapter,
      ["candidate-a"],
      TEST_RESTAURANT,
      menu
    );
    expect(benchResults.length).toBe(5);

    store.close();
  });

  it("transfers immediately when caller requests a person and handles Workers AI quota errors gracefully", async () => {
    const store = await SqliteCallStore.create();
    const callId = "44444444-4444-4444-8444-444444444499";
    const nowIso = "2026-12-09T18:00:00.000Z";

    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_SIM",
      mode: "test",
      publishedE164: null,
      activeFrom: nowIso,
      activeTo: null,
    });

    await store.upsertCallStart({
      id: callId,
      restaurantId: TEST_RESTAURANT.id,
      phoneNumberId: "22222222-2222-4222-8222-222222222222",
      provider: "twilio",
      providerCallId: "CA_SIM_TRANSFER",
      fromHash: "hash_caller",
      fromMasked: "***-***-0199",
      forwardedFromMasked: null,
      startedAt: nowIso,
      answeredAt: nowIso,
      endedAt: null,
      durationS: null,
      outcome: null,
      transferReason: null,
      menuSnapshotId: null,
      sttModel: "@cf/deepgram/flux",
      llmModel: "simulated-benchmark-model",
      ttsModel: "@cf/deepgram/aura-2-en",
      voice: "asteria",
      configVersion: "v0.1-phase1",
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

    const fluxSession = new SimulatedFluxSession();
    let closedWithReason = "";

    const core = new CallSessionCore(
      { callId, providerCallId: "CA_SIM_TRANSFER", restaurant: TEST_RESTAURANT },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: { name: "sim-flux", async open() { return fluxSession; } },
        llm: {
          name: "sim-llm",
          async respond() {
            throw new Error("LLM should not be called on explicit human transfer fast-path");
          },
        },
        tts: {
          name: "sim-aura-2",
          async speak(text, options) {
            return {
              audio: new Uint8Array(160).fill(0xff),
              characters: text.length,
              firstAudioMs: 50,
              model: options.model,
              voice: options.voice,
            };
          },
        },
        menuSource: { name: "sim-menu", async activeSnapshot() { return null; } },
        store,
        config: parseRuntimeConfig({ LLM_MODEL: "simulated-benchmark-model" }),
        streamTokenSecret: "sim-transfer-secret",
        nowMs: () => Date.parse(nowIso),
      }
    );

    core.attachSocket({
      send: () => {},
      close: (_code, reason) => {
        closedWithReason = reason ?? "";
      },
    });

    const transferToken = await mintStreamToken(
      "CA_SIM_TRANSFER",
      TEST_RESTAURANT.id,
      "sim-transfer-secret",
      60,
      Date.parse(nowIso)
    );
    await core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_SIM_2",
        start: {
          streamSid: "MZ_SIM_2",
          callSid: "CA_SIM_TRANSFER",
          customParameters: { t: transferToken },
        },
      })
    );

    fluxSession.emit({
      type: "turnEnd",
      text: "Can I talk to a person please?",
      confidence: 0.98,
      timestampMs: Date.parse(nowIso) + 500,
    });
    await core.flushPendingTurns();

    expect(core.getOutcome()).toBe("transfer");
    expect(closedWithReason).toBe("transfer");

    await core.finalize("transfer");
    const callRow = await store.getCallByProviderId("CA_SIM_TRANSFER");
    expect(callRow?.outcome).toBe("transfer");
    expect(callRow?.transferReason).toBe("caller_requested_human");

    store.close();
  });
});
