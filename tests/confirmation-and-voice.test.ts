import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AuraTtsAdapter } from "../src/adapters/aura-tts.js";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { base64ToBytes, chunkMulawFrames, stripWavHeader } from "../src/audio/mulaw.js";
import {
  CallSessionCore,
  isAffirmativeReadbackReply,
} from "../src/durable-objects/call-session-core.js";
import { prepareTextForTts } from "../src/menu/spoken-format.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { groupSentencesForTts } from "../src/voice/sentence-splitter.js";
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

async function createHarness(opts: {
  llm: LlmAdapter;
  tts?: TtsAdapter;
  orderSink?: import("../src/adapters/order-sink.js").OrderSinkAdapter;
  audioBytesPerSpeak?: number;
  closeMarkGraceMs?: number;
}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_CONF_${callId.slice(0, 8)}`;
  let clockMs = Date.parse("2026-12-09T18:00:00.000Z"); // Wed 1:00 PM EST (open)

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_CONF",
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
    fromHash: "hash_conf",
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
  const sentFrames: Array<Record<string, unknown>> = [];
  let closedReason: string | null = null;
  const secret = "conf-stream-secret";

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_conf" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts:
        opts.tts ?? {
          name: "mock-tts",
          async speak(text, o) {
            spokenCalls.push({ text, voice: o.voice });
            const len = opts.audioBytesPerSpeak ?? 160;
            return {
              audio: new Uint8Array(len).fill(0x7f),
              characters: text.length,
              firstAudioMs: 30,
              model: o.model,
              voice: o.voice,
            };
          },
        },
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      orderSink: opts.orderSink,
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      streamTokenSecret: secret,
      closeMarkGraceMs: opts.closeMarkGraceMs ?? 200,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send: (raw) => {
      sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
    },
    close: (_code, reason) => {
      closedReason = reason ?? "closed";
    },
  });

  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 60, clockMs);
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_CONF",
      start: { streamSid: "MZ_CONF", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_CONF", mark: { name: "greeting:0:end" } })
  );

  const say = (text: string) => {
    clockMs += 1000;
    flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
  };

  const echoLastMark = async () => {
    const marks = sentFrames.filter((f) => f["event"] === "mark");
    const last = marks[marks.length - 1];
    const name = String((last?.["mark"] as Record<string, unknown> | undefined)?.["name"] ?? "");
    if (name) {
      await core.handleRawStreamMessage(
        JSON.stringify({ event: "mark", streamSid: "MZ_CONF", mark: { name } })
      );
    }
    return name;
  };

  return {
    core,
    store,
    flux,
    spokenCalls,
    sentFrames,
    say,
    echoLastMark,
    getClosedReason: () => closedReason,
  };
}

describe("Order confirmation, hang-up at confirmation, and synthetic voice fixes", () => {
  it("broadens affirmative read-back fast-path while rejecting corrections and negations", () => {
    expect(isAffirmativeReadbackReply("Yes")).toBe(true);
    expect(isAffirmativeReadbackReply("Yes, that's right, thank you.")).toBe(true);
    expect(isAffirmativeReadbackReply("Perfect, go ahead.")).toBe(true);
    expect(isAffirmativeReadbackReply("Sounds great!")).toBe(true);
    expect(isAffirmativeReadbackReply("Sure, place the order.")).toBe(true);
    expect(isAffirmativeReadbackReply("Uh-huh, all good.")).toBe(true);

    expect(isAffirmativeReadbackReply("Yes, but make it a medium.")).toBe(false);
    expect(isAffirmativeReadbackReply("Wait, can I add garlic knots?")).toBe(false);
    expect(isAffirmativeReadbackReply("No, that's not right.")).toBe(false);
    expect(isAffirmativeReadbackReply("Actually change the pickup time.")).toBe(false);
    expect(isAffirmativeReadbackReply("Yes, what time will it be ready?")).toBe(false);
  });

  it("confirms cleanly on natural caller affirmative, never hangs up on confirmation, and ignores piggybacked end_call", async () => {
    let llmStep = 0;
    const llmResponses: Array<{ text: string; toolCalls?: LlmToolCall[] }> = [
      // Turn 1: add item + set name + read_back (plus an attempted premature confirm_order that MUST be blocked!)
      {
        text: "",
        toolCalls: [
          { id: "t1", name: "add_item", arguments: { item: "margherita pizza", size: "small" } },
          { id: "t2", name: "set_name", arguments: { first_name: "Mahmudul" } },
          { id: "t3", name: "read_back", arguments: {} },
          { id: "t4", name: "confirm_order", arguments: { caller_confirmed: true } },
        ],
      },
      // Turn 2: caller says "Please go ahead and confirm my order, Mahmudul here" (bypasses fast path only if >10 words; here let's test LLM confirm + piggybacked end_call!)
      {
        text: "",
        toolCalls: [
          // Omitted caller_confirmed while awaiting read-back + piggybacked end_call!
          { id: "t5", name: "confirm_order", arguments: {} },
          { id: "t6", name: "end_call", arguments: { reason: "completed" } },
        ],
      },
    ];

    const h = await createHarness({
      llm: {
        name: "scripted-llm",
        async respond(_msgs, _tools, o) {
          const r = llmResponses[llmStep++]!;
          return {
            text: r.text,
            toolCalls: r.toolCalls ?? [],
            model: o.model,
            usage: { inputTokens: 300, outputTokens: 25 },
          };
        },
      },
    });

    // Turn 1: read_back runs and stops the batch before premature confirm_order executes!
    h.say("I want a small margherita pizza, my name is Mahmudul.");
    await h.core.flushPendingTurns();
    expect(h.core.getConfirmedOrder()).toBeNull();
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);
    expect(h.getClosedReason()).toBeNull();

    // Turn 2: long confirmation sentence hits LLM path; confirm_order({}) succeeds AND piggybacked end_call is suppressed!
    h.say(
      "Everything you just read back to me sounds totally right please place that pickup order for me now."
    );
    await h.core.flushPendingTurns();

    const confirmed = h.core.getConfirmedOrder();
    expect(confirmed).not.toBeNull();
    expect(confirmed!.status).toBe("submitted");
    expect(confirmed!.customerFirstName).toBe("Mahmudul");
    expect(h.core.getOutcome()).toBe("order");
    // Must NOT hang up at confirmation!
    expect(h.getClosedReason()).toBeNull();
    const confirmedSpeech = h.spokenCalls.map((s) => s.text);
    expect(
      confirmedSpeech.some((text) => text.includes("You're all set, Mahmudul") && text.includes("anything else")),
      confirmedSpeech.join("\n---\n")
    ).toBe(true);

    h.store.close();
  });

  it("auto-recovers with deterministic read_back if LLM calls confirm_order before read_back", async () => {
    let llmStep = 0;
    const llmResponses: Array<{ text: string; toolCalls?: LlmToolCall[] }> = [
      // Turn 1: adds item and name, skips read_back -> direct-speaks addition without needing Round 2
      {
        text: "",
        toolCalls: [
          { id: "a1", name: "add_item", arguments: { item: "margherita pizza", size: "small" } },
          { id: "a2", name: "set_name", arguments: { first_name: "Sam" } },
        ],
      },
      // Turn 2: caller says yes -> LLM calls confirm_order without read_back -> gets READBACK_REQUIRED -> auto-runs read_back directly
      {
        text: "",
        toolCalls: [{ id: "a3", name: "confirm_order", arguments: { caller_confirmed: true } }],
      },
    ];

    const h = await createHarness({
      llm: {
        name: "skip-readback-llm",
        async respond(_msgs, _tools, o) {
          const r = llmResponses[llmStep++]!;
          return {
            text: r.text,
            toolCalls: r.toolCalls ?? [],
            model: o.model,
            usage: { inputTokens: 250, outputTokens: 20 },
          };
        },
      },
    });

    h.say("Small margherita pizza for Sam.");
    await h.core.flushPendingTurns();

    // Caller confirms -> safety net automatically executes read_back with exact prices!
    h.say("Yes, confirm it.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);
    expect(h.spokenCalls.some((s) => s.text.includes("thirteen seventy-seven"))).toBe(true);

    // Caller says natural affirmative -> fast-path confirms immediately with zero extra LLM calls!
    h.say("Yes, that's right, thank you.");
    await h.core.flushPendingTurns();
    expect(llmStep).toBe(2); // 1 round for add+name, 1 round for confirm->auto-readback, 0 for fast-confirm!
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");
    expect(h.getClosedReason()).toBeNull();

    h.store.close();
  });

  it("waits for Twilio playback mark before closing on end_call and cancels hang-up on caller barge-in", async () => {
    let llmStep = 0;
    const h = await createHarness({
      audioBytesPerSpeak: 16000, // 2 seconds of 8 kHz mu-law audio
      closeMarkGraceMs: 2000,
      llm: {
        name: "goodbye-llm",
        async respond(_msgs, _tools, o) {
          llmStep++;
          if (llmStep === 1 || llmStep === 3) {
            return {
              text: "",
              toolCalls: [{ id: `end-${llmStep}`, name: "end_call", arguments: { reason: "caller_goodbye" } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 10 },
            };
          }
          return {
            text: "Thanks for calling, have a great day!",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 150, outputTokens: 12 },
          };
        },
      },
    });

    // 1. Caller says goodbye -> end_call starts draining audio -> socket MUST stay open until mark arrives!
    h.say("No thanks, goodbye.");
    await new Promise((r) => setTimeout(r, 30));
    expect(h.getClosedReason()).toBeNull();

    // 2. Caller barges in during goodbye ("Wait!") -> pending hang-up is CANCELLED!
    h.flux.emit({ type: "turnStart", text: "Wait!", timestampMs: Date.now() });
    await h.core.flushPendingTurns();
    expect(h.getClosedReason()).toBeNull();

    // 3. Caller says goodbye again -> now Twilio echoes the `:end` mark -> socket closes immediately!
    h.say("Okay, bye now.");
    await new Promise((r) => setTimeout(r, 30));
    expect(h.getClosedReason()).toBeNull();
    await h.echoLastMark();
    await h.core.flushPendingTurns();
    expect(h.getClosedReason()).toBe("end_call");

    h.store.close();
  });

  it("fixes synthetic voice: helena default, single-call Aura-2 prosody grouping, text prep, WAV strip, and 20ms frame padding", async () => {
    // 1. Default voice is warm conversational "helena" (and configured in wrangler.jsonc)
    expect(parseRuntimeConfig({}).ttsVoice).toBe("helena");
    const wranglerRaw = await readFile(resolve(process.cwd(), "wrangler.jsonc"), "utf8");
    expect(wranglerRaw).toContain('"TTS_VOICE": "helena"');

    // 2. Short multi-sentence replies stay grouped in ONE Aura-2 request (no inter-sentence splice/seam)
    const shortGrouped = groupSentencesForTts("Got it, one small Margherita pizza. Anything else?");
    expect(shortGrouped).toEqual(["Got it, one small Margherita pizza. Anything else?"]);

    // Long replies still chunk cleanly under 220 chars
    const longReply =
      "Okay, let me read that back for Mahmudul. That's one Small 10 inch Wood-Fired Margherita Pizza for twelve ninety-nine, and two Garlic Knots for thirteen ninety-eight. Your subtotal is twenty-six ninety-seven, tax is one sixty-two, for a total of twenty-eight fifty-nine, pay at pickup. Does everything sound right?";
    const longGrouped = groupSentencesForTts(longReply, 220);
    expect(longGrouped.length).toBeGreaterThanOrEqual(2);
    expect(longGrouped.every((c) => c.length <= 220)).toBe(true);

    // 3. Text normalization for Aura-2 prosody
    expect(prepareTextForTts("**Cedar & Spice** — $12.99; 10\" pizza (note: light basil)")).toBe(
      "Cedar and Spice, twelve ninety-nine, 10 inch pizza, with note: light basil"
    );

    // 4. AuraTtsAdapter normalizes text and strips any unexpected RIFF/WAVE header
    const wavBytes = new Uint8Array(44 + 80);
    wavBytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    wavBytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    wavBytes.set([0x64, 0x61, 0x74, 0x61], 36); // data
    new DataView(wavBytes.buffer).setUint32(40, 80, true);
    wavBytes.fill(0xaa, 44);

    let sentText = "";
    const aura = new AuraTtsAdapter({
      async run(_model, inputs) {
        sentText = String(inputs["text"]);
        return wavBytes;
      },
    });
    const ttsRes = await aura.speak("Welcome to Cedar & Spice!", {
      model: "@cf/deepgram/aura-2-en",
      voice: "helena",
      format: "mulaw",
      rate: 8000,
    });
    expect(sentText).toBe("Welcome to Cedar and Spice!");
    expect(ttsRes.audio.byteLength).toBe(80);
    expect(ttsRes.audio[0]).toBe(0xaa);
    expect(stripWavHeader(new Uint8Array([0xaa, 0xbb])).byteLength).toBe(2);

    // 5. Partial final Twilio mu-law frame is padded to exact 160 bytes with 0xff silence
    const paddedFrames = chunkMulawFrames(new Uint8Array(200).fill(0x55), 160, true);
    expect(paddedFrames.length).toBe(2);
    expect(paddedFrames[0]!.length).toBe(160);
    expect(paddedFrames[1]!.length).toBe(160);
    expect(paddedFrames[1]![39]).toBe(0x55);
    expect(paddedFrames[1]![40]).toBe(0xff);

    // 6. Verify CallSessionCore sends a 2-sentence reply in ONE tts.speak call with voice "helena"
    // and pads outgoing Twilio media frames to 160 bytes
    const h = await createHarness({
      audioBytesPerSpeak: 200, // non-multiple of 160
      llm: {
        name: "two-sentence-llm",
        async respond(_msgs: LlmMessage[], _tools, o) {
          return {
            text: "Got it, one small pizza. Anything else?",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 100, outputTokens: 12 },
          };
        },
      },
    });

    const beforeSpeakCount = h.spokenCalls.length;
    const beforeMediaCount = h.sentFrames.filter((f) => f["event"] === "media").length;
    h.say("Do you validate parking?");
    await h.core.flushPendingTurns();

    const newSpeaks = h.spokenCalls.slice(beforeSpeakCount);
    expect(newSpeaks.length).toBe(1);
    expect(newSpeaks[0]!.voice).toBe("helena");
    expect(newSpeaks[0]!.text).toBe("Got it, one small pizza. Anything else?");

    const newMediaFrames = h.sentFrames
      .filter((f) => f["event"] === "media")
      .slice(beforeMediaCount);
    expect(newMediaFrames.length).toBe(2);
    for (const f of newMediaFrames) {
      const payload = String((f["media"] as Record<string, unknown>)["payload"]);
      expect(base64ToBytes(payload).byteLength).toBe(160);
    }

    h.store.close();
  });

  it("isolates transient confirm_order storage errors instead of misclassifying as llm_failure hang-up", async () => {
    let sinkCalls = 0;
    let llmStep = 0;
    const llmResponses: Array<{ text: string; toolCalls?: LlmToolCall[] }> = [
      {
        text: "",
        toolCalls: [
          { id: "e1", name: "add_item", arguments: { item: "margherita pizza", size: "small" } },
          { id: "e2", name: "set_name", arguments: { first_name: "Lina" } },
          { id: "e3", name: "read_back", arguments: {} },
        ],
      },
      // Fast path hits transient error -> falls back to LLM -> LLM retries confirm_order -> fails once inside tool loop -> LLM apologizes cleanly
      {
        text: "",
        toolCalls: [{ id: "e4", name: "confirm_order", arguments: { caller_confirmed: true } }],
      },
      { text: "Sorry, I hit a quick snag saving that. Could you say yes one more time?" },
    ];

    const h = await createHarness({
      orderSink: {
        name: "flaky-sink",
        async submit(order) {
          sinkCalls++;
          if (sinkCalls <= 2) {
            throw new Error("D1 temporary lock");
          }
          return { externalRef: `ticket:${order.id}`, submittedAt: new Date().toISOString() };
        },
      },
      llm: {
        name: "retry-llm",
        async respond(_msgs, _tools, o) {
          const r = llmResponses[llmStep++]!;
          return {
            text: r.text,
            toolCalls: r.toolCalls ?? [],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    h.say("Small margherita pizza for Lina.");
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);

    // First confirmation attempt hits transient sink failure: must NOT hang up or transfer with llm_failure!
    h.say("Yes, place the order.");
    await h.core.flushPendingTurns();
    expect(h.getClosedReason()).toBeNull();
    expect(h.core.getTransferReason()).toBeNull();
    expect(h.core.getConfirmedOrder()).toBeNull();

    // Caller repeats "Yes" -> fast-path succeeds on 3rd sink attempt without hanging up!
    h.say("Yes!");
    await h.core.flushPendingTurns();
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");
    expect(h.getClosedReason()).toBeNull();

    h.store.close();
  });
});
