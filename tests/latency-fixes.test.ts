import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AuraTtsAdapter } from "../src/adapters/aura-tts.js";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import { LlmTimeoutError } from "../src/adapters/workers-ai-llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { splitFirstSentenceAndRest } from "../src/voice/sentence-splitter.js";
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

function buildWavWithMulawPayload(payload: Uint8Array): Uint8Array {
  // Minimal 44-byte RIFF/WAVE header + mu-law payload
  const wav = new Uint8Array(44 + payload.length);
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  wav.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  wav[16] = 16; // PCM/fmt chunk size
  wav.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  const view = new DataView(wav.buffer);
  view.setUint32(40, payload.length, true);
  wav.set(payload, 44);
  return wav;
}

async function createLatencyHarness(opts: {
  llm: LlmAdapter;
  tts?: TtsAdapter;
  startClockIso?: string;
  fillerDelayMs?: number;
  fillerAudioCache?: Map<string, Uint8Array>;
  prewarmFiller?: boolean;
  preferFirstSentencePipelining?: boolean;
  llmTimeoutMs?: number;
  nowMs?: () => number;
}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_LAT_${callId.slice(0, 8)}`;
  let clockMs = Date.parse(opts.startClockIso ?? "2026-12-10T14:04:00.000Z"); // 9:04 AM ET Thu Dec 10
  const getNowMs = opts.nowMs ?? (() => clockMs);

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_LAT",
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
    fromHash: "hash_lat",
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
  const outboundMessages: Array<Record<string, unknown>> = [];
  const spokenCalls: Array<{ text: string; voice: string }> = [];

  const defaultTts: TtsAdapter = {
    name: "mock-tts",
    async speak(text, o) {
      spokenCalls.push({ text, voice: o.voice });
      const audio = new Uint8Array(320).fill(0xaa);
      o.onAudioChunk?.(audio);
      return {
        audio,
        characters: text.length,
        firstAudioMs: 25,
        model: o.model,
        voice: o.voice,
        streamed: true,
      };
    },
  };

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts: opts.tts ?? defaultTts,
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({
        LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        LLM_TIMEOUT_MS: String(opts.llmTimeoutMs ?? 4000),
      }),
      streamTokenSecret: "latency-test-secret",
      nowMs: getNowMs,
      fillerDelayMs: opts.fillerDelayMs ?? 1000,
      fillerAudioCache: opts.fillerAudioCache,
      prewarmFiller: opts.prewarmFiller,
      preferFirstSentencePipelining: opts.preferFirstSentencePipelining,
      closeMarkGraceMs: 250,
    }
  );

  core.attachSocket({
    send: (raw) => {
      outboundMessages.push(JSON.parse(raw) as Record<string, unknown>);
    },
    close: () => {},
  });

  const token = await mintStreamToken(
    providerCallId,
    TEST_RESTAURANT.id,
    "latency-test-secret",
    60,
    getNowMs()
  );
  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_LAT",
      start: { streamSid: "MZ_LAT", callSid: providerCallId, customParameters: { t: token } },
    })
  );

  return {
    core,
    store,
    flux,
    outboundMessages,
    spokenCalls,
    say(text: string) {
      clockMs += 1000;
      flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: getNowMs() });
    },
  };
}

describe("Latency reduction fixes (Fixes 1–4)", () => {
  it("Fix 1a: streams Aura-2 audio chunks to Twilio immediately as bytes arrive, strips WAV header on the fly, and cancels stream cleanly on barge-in", async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolveGate) => {
      releaseSecondChunk = resolveGate;
    });

    const chunk1Payload = new Uint8Array(320).fill(0x55); // 2 full 160-byte frames
    const chunk2Payload = new Uint8Array(320).fill(0x77); // 2 more 160-byte frames
    const wavChunk1 = buildWavWithMulawPayload(chunk1Payload);

    let streamCancelled = false;
    let aiCallCount = 0;

    const streamingAuraTts = new AuraTtsAdapter({
      async run() {
        aiCallCount++;
        if (aiCallCount === 1) {
          // Greeting returns immediately
          return new Uint8Array(160).fill(0x11);
        }
        // Reply returns a streaming Response whose 2nd chunk waits on secondChunkGate
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(wavChunk1);
            await secondChunkGate;
            if (!streamCancelled) {
              controller.enqueue(chunk2Payload);
              controller.close();
            }
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream);
      },
    });

    const h = await createLatencyHarness({
      tts: streamingAuraTts,
      nowMs: () => Date.now(),
      llm: {
        name: "simple-reply-llm",
        async respond(_msgs, _tools, o) {
          return {
            text: "Got it, we open at eleven today.",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 12 },
          };
        },
      },
    });

    // Clear greeting outbound messages
    h.outboundMessages.length = 0;

    h.say("What time do you open?");
    // Wait briefly for chunk 1 to flow through streaming TTS -> Twilio BEFORE releasing chunk 2!
    await new Promise((r) => setTimeout(r, 40));

    const mediaBeforeChunk2 = h.outboundMessages.filter((m) => m["event"] === "media");
    expect(mediaBeforeChunk2.length).toBe(2); // 320 bytes stripped of 44-byte WAV header = 2 exact 160-byte frames!
    // Verify WAV header bytes were stripped and actual 0x55 mu-law payload reached Twilio
    const firstFrame = Buffer.from(
      String((mediaBeforeChunk2[0]!["media"] as Record<string, unknown>)["payload"]),
      "base64"
    );
    expect(firstFrame.length).toBe(160);
    expect(firstFrame[0]).toBe(0x55);

    // Trigger barge-in mid-stream -> MUST send Twilio clear and cancel the Aura-2 stream before chunk 2!
    h.flux.emit({ type: "turnStart", timestampMs: Date.now() });
    releaseSecondChunk();
    await h.core.flushPendingTurns();

    expect(streamCancelled).toBe(true);
    expect(h.outboundMessages.some((m) => m["event"] === "clear")).toBe(true);
    // Chunk 2 (0x77) must NOT have been sent after barge-in
    const allMedia = h.outboundMessages.filter((m) => m["event"] === "media");
    for (const msg of allMedia) {
      const buf = Buffer.from(String((msg["media"] as Record<string, unknown>)["payload"]), "base64");
      expect(buf[0]).not.toBe(0x77);
    }

    h.store.close();
  });

  it("Fix 1b: pipelines first sentence ahead of the rest on non-streaming TTS with helena voice and a single end mark", async () => {
    const longReply =
      "I have one Double Smash Burger with crispy onion rings and no lettuce for Mahmudul, scheduled for pickup today at 12 PM. Your subtotal is fourteen forty-nine, tax is eighty-seven cents, and your total is fifteen thirty-six. Does that all sound right?";
    const parts = splitFirstSentenceAndRest(longReply);
    expect(parts.length).toBe(2);
    expect(parts[0]).toContain("12 PM.");
    expect(parts[1]).toContain("fifteen thirty-six.");

    let releaseSecondPart!: () => void;
    const secondPartGate = new Promise<void>((r) => {
      releaseSecondPart = r;
    });
    const synthesizedParts: Array<{ text: string; voice: string }> = [];

    const nonStreamingTts: TtsAdapter = {
      name: "slow-non-streaming-tts",
      async speak(text, o) {
        synthesizedParts.push({ text, voice: o.voice });
        if (synthesizedParts.length === 3) {
          // 2nd part of the pipelined reply waits while 1st sentence already plays!
          await secondPartGate;
          return {
            audio: new Uint8Array(160).fill(0x44),
            characters: text.length,
            firstAudioMs: 1800,
            model: o.model,
            voice: o.voice,
            streamed: false,
          };
        }
        return {
          audio: new Uint8Array(160).fill(0x22),
          characters: text.length,
          firstAudioMs: 400,
          model: o.model,
          voice: o.voice,
          streamed: false,
        };
      },
    };

    const h = await createLatencyHarness({
      tts: nonStreamingTts,
      preferFirstSentencePipelining: true,
      llm: {
        name: "long-reply-llm",
        async respond(_msgs, _tools, o) {
          return { text: longReply, toolCalls: [], model: o.model, usage: { inputTokens: 180, outputTokens: 45 } };
        },
      },
    });

    h.outboundMessages.length = 0;

    h.say("Can you read that back?");
    await new Promise((r) => setTimeout(r, 40));

    // First sentence MUST already have reached Twilio while part 2 is still synthesizing!
    const mediaSoFar = h.outboundMessages.filter((m) => m["event"] === "media");
    expect(mediaSoFar.length).toBe(1);
    expect(
      Buffer.from(String((mediaSoFar[0]!["media"] as Record<string, unknown>)["payload"]), "base64")[0]
    ).toBe(0x22);
    // And part 2 was ALREADY kicked off concurrently!
    expect(synthesizedParts.length).toBe(3);

    releaseSecondPart();
    await h.core.flushPendingTurns();

    const finalMedia = h.outboundMessages.filter((m) => m["event"] === "media");
    const finalMarks = h.outboundMessages.filter((m) => m["event"] === "mark");
    expect(finalMedia.length).toBe(2);
    expect(
      Buffer.from(String((finalMedia[1]!["media"] as Record<string, unknown>)["payload"]), "base64")[0]
    ).toBe(0x44);
    // Exactly one final :end mark across the entire pipelined reply, and voice remains helena
    expect(finalMarks.length).toBe(1);
    expect(String((finalMarks[0]!["mark"] as Record<string, unknown>)["name"])).toContain(":end");
    expect(synthesizedParts.every((p) => p.voice === "helena")).toBe(true);

    h.store.close();
  });

  it("Fix 2: skips the extra LLM round on self-contained ordering tools (1 round/turn) while keeping Round 2 for search_menu and menu questions", async () => {
    let llmCalls = 0;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const h = await createLatencyHarness({
        llm: {
          name: "ordering-rounds-llm",
          async respond(_msgs, _tools, o) {
            llmCalls++;
            if (llmCalls === 1) {
              // Turn 1: menu question -> search_menu MUST still run Round 2 so LLM answers the caller!
              return {
                text: "",
                toolCalls: [{ id: "s1", name: "search_menu", arguments: { query: "burgers" } }],
                model: o.model,
                usage: { inputTokens: 200, outputTokens: 20 },
              };
            }
            if (llmCalls === 2) {
              return {
                text: "We have the Double Smash Burger and the Smokehouse BBQ Bacon Burger. Want one?",
                toolCalls: [],
                model: o.model,
                usage: { inputTokens: 240, outputTokens: 18 },
              };
            }
            if (llmCalls === 3) {
              // Turn 2: add_item missing side -> speaks required side choice directly (1 round!)
              return {
                text: "",
                toolCalls: [{ id: "s2", name: "add_item", arguments: { item: "Double Smash Burger" } }],
                model: o.model,
                usage: { inputTokens: 220, outputTokens: 20 },
              };
            }
            if (llmCalls === 4) {
              // Turn 3: add_item with onion rings -> speaks confirmation directly (1 round!)
              return {
                text: "",
                toolCalls: [
                  {
                    id: "s3",
                    name: "add_item",
                    arguments: { item: "Double Smash Burger", modifiers: ["Crispy Onion Rings"] },
                  },
                ],
                model: o.model,
                usage: { inputTokens: 220, outputTokens: 20 },
              };
            }
            if (llmCalls === 5) {
              // Turn 4: set_pickup_time 12 PM -> speaks confirmation + asks for name directly (1 round!)
              return {
                text: "",
                toolCalls: [{ id: "s4", name: "set_pickup_time", arguments: { local_time: "12:00 PM" } }],
                model: o.model,
                usage: { inputTokens: 200, outputTokens: 20 },
              };
            }
            if (llmCalls === 6) {
              // Turn 5: set_name Mahmudul -> all details ready -> auto-runs read_back directly (1 round!)
              return {
                text: "",
                toolCalls: [{ id: "s5", name: "set_name", arguments: { first_name: "Mahmudul" } }],
                model: o.model,
                usage: { inputTokens: 200, outputTokens: 16 },
              };
            }
            return { text: "Anything else?", toolCalls: [], model: o.model, usage: { inputTokens: 150, outputTokens: 5 } };
          },
        },
      });

      // Turn 1: menu search -> 2 LLM rounds
      h.say("What burgers do you have?");
      await h.core.flushPendingTurns();
      expect(llmCalls).toBe(2);

      // Turn 2: add_item missing side -> 1 LLM round (skipped Round 2!)
      h.say("I'll take the Double Smash Burger.");
      await h.core.flushPendingTurns();
      expect(llmCalls).toBe(3);
      expect(h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase()).toContain("side");

      // Turn 3: add_item with side -> 1 LLM round (skipped Round 2!)
      h.say("Crispy onion rings please.");
      await h.core.flushPendingTurns();
      expect(llmCalls).toBe(4);
      expect(h.spokenCalls[h.spokenCalls.length - 1]!.text).toContain("Double Smash Burger");

      // Turn 4: pickup time -> 1 LLM round, asks for name directly
      h.say("Twelve PM.");
      await h.core.flushPendingTurns();
      expect(llmCalls).toBe(5);
      expect(h.spokenCalls[h.spokenCalls.length - 1]!.text.toLowerCase()).toContain("name");

      // Turn 5: name -> 1 LLM round, auto-delivers read-back with exact total!
      h.say("Mahmudul.");
      await h.core.flushPendingTurns();
      expect(llmCalls).toBe(6);
      expect(h.core.getOrderTools()!.isAwaitingReadbackConfirmation()).toBe(true);
      expect(h.spokenCalls[h.spokenCalls.length - 1]!.text).toContain("Mahmudul");
      expect(h.spokenCalls[h.spokenCalls.length - 1]!.text).toContain("12 PM");

      // Turn 6: "Yes." -> 0 LLM rounds (fast-path confirmation!)
      h.say("Yes.");
      await h.core.flushPendingTurns();
      expect(llmCalls).toBe(6);
      expect(h.core.getConfirmedOrder()?.status).toBe("submitted");

      // Confirm turn.completed structured logs emit all latency metrics
      const turnEvents = logSpy.mock.calls
        .map((c) => {
          try {
            return JSON.parse(String(c[0])) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((e): e is Record<string, unknown> => e !== null && e["event"] === "turn.completed");
      expect(turnEvents.length).toBe(6);
      expect(turnEvents.map((e) => e["llm_rounds"])).toEqual([2, 1, 1, 1, 1, 0]);
      for (const ev of turnEvents) {
        expect(typeof ev["llm_attempts"]).toBe("number");
        expect(typeof ev["llm_total_ms"]).toBe("number");
        expect(typeof ev["tts_first_audio_ms"]).toBe("number");
      }

      h.store.close();
    } finally {
      logSpy.mockRestore();
    }
  });

  it("Fix 3: trims old tool payloads, bounds history to 4 caller turns, and omits unrelated menu search on pure checkout turns while preserving cart state", async () => {
    const capturedMessagesPerCall: LlmMessage[][] = [];
    let callNum = 0;

    const h = await createLatencyHarness({
      llm: {
        name: "prompt-size-llm",
        async respond(msgs, _tools, o) {
          capturedMessagesPerCall.push(msgs.map((m) => ({ ...m })));
          callNum++;
          if (callNum === 1) {
            return {
              text: "",
              toolCalls: [{ id: "q1", name: "search_menu", arguments: { query: "pizza" } }],
              model: o.model,
              usage: { inputTokens: 300, outputTokens: 16 },
            };
          }
          if (callNum === 2) {
            return { text: "We have Margherita and Pepperoni pizza.", toolCalls: [], model: o.model, usage: { inputTokens: 320, outputTokens: 14 } };
          }
          if (callNum === 3) {
            return {
              text: "",
              toolCalls: [{ id: "q2", name: "add_item", arguments: { item: "Wood-Fired Margherita Pizza", size: "Small" } }],
              model: o.model,
              usage: { inputTokens: 300, outputTokens: 20 },
            };
          }
          if (callNum === 4) {
            return {
              text: "",
              toolCalls: [{ id: "q3", name: "add_item", arguments: { item: "Cane Sugar Cola" } }],
              model: o.model,
              usage: { inputTokens: 300, outputTokens: 16 },
            };
          }
          if (callNum === 5) {
            return {
              text: "",
              toolCalls: [{ id: "q4", name: "change_item", arguments: { match_item: "Margherita", note: "well done" } }],
              model: o.model,
              usage: { inputTokens: 300, outputTokens: 18 },
            };
          }
          if (callNum === 6) {
            return {
              text: "",
              toolCalls: [{ id: "q5", name: "set_pickup_time", arguments: { local_time: "12:00 PM" } }],
              model: o.model,
              usage: { inputTokens: 250, outputTokens: 16 },
            };
          }
          return {
            text: "",
            toolCalls: [{ id: "q6", name: "set_name", arguments: { first_name: "Mahmudul" } }],
            model: o.model,
            usage: { inputTokens: 250, outputTokens: 16 },
          };
        },
      },
    });

    h.say("What pizzas do you have?");
    await h.core.flushPendingTurns();
    h.say("Small margherita pizza please.");
    await h.core.flushPendingTurns();
    h.say("Add a cola too.");
    await h.core.flushPendingTurns();
    h.say("Make the pizza well done.");
    await h.core.flushPendingTurns();
    h.say("12 PM.");
    await h.core.flushPendingTurns();
    h.say("Mahmudul.");
    await h.core.flushPendingTurns();

    // Inspect the last turn ("Mahmudul.") prompt & history:
    const checkoutTurnMsgs = capturedMessagesPerCall[capturedMessagesPerCall.length - 1]!;
    const checkoutSystem = checkoutTurnMsgs.find((m) => m.role === "system")!.content;

    // 1. Pure checkout turn MUST omit irrelevant menu search matches while preserving cart + pickup time!
    expect(checkoutSystem).not.toContain("Relevant menu items");
    expect(checkoutSystem).toContain("CURRENT CART:");
    expect(checkoutSystem).toContain("Wood-Fired Margherita Pizza");
    expect(checkoutSystem).toContain("Cane Sugar Cola");
    expect(checkoutSystem).toContain("pickup=scheduled@2026-12-10T17:00:00.000Z");

    // 2. Bounded history: at most 4 prior user turns + current user turn = <= 5 user messages total
    const userMsgs = checkoutTurnMsgs.filter((m) => m.role === "user");
    expect(userMsgs.length).toBeLessThanOrEqual(5);
    expect(userMsgs.some((m) => m.content === "What pizzas do you have?")).toBe(false);

    // 3. Old tool results from > 2 caller turns ago (e.g. search_menu q1 and add_item q2) are trimmed
    const toolMsgs = checkoutTurnMsgs.filter((m) => m.role === "tool");
    expect(toolMsgs.some((m) => m.toolCallId === "q1")).toBe(false);
    expect(toolMsgs.some((m) => m.toolCallId === "q2")).toBe(false);

    h.store.close();
  });

  it("Fix 4: caps rounds at 3 (last forced to speak), skips follow-up retries after tools, tightens Round 0 retry timeout, aborts unsent filler, and caches filler audio across calls", async () => {
    // Part A: MAX_TOOL_ROUNDS_PER_TURN === 3, Round 2 forced with tools=[], and follow-up timeout skips retrying
    const seenToolCountsByRound: number[] = [];
    const seenTimeouts: number[] = [];
    let attemptIndex = 0;

    const h1 = await createLatencyHarness({
      llmTimeoutMs: 4000,
      llm: {
        name: "rounds-and-retries-llm",
        async respond(_msgs, tools, o) {
          attemptIndex++;
          const timeoutMs = o.timeoutMs ?? 0;
          seenTimeouts.push(timeoutMs);
          seenToolCountsByRound.push(tools.length);

          // Turn 1: attempt 1 times out at 4000 ms -> retry uses tighter <= 2500 ms timeout -> calls search_menu;
          // Round 1 calls search_menu again; Round 2 receives tools=[] and must answer!
          if (attemptIndex === 1) {
            throw new LlmTimeoutError(timeoutMs);
          }
          if (attemptIndex === 2) {
            return {
              text: "",
              toolCalls: [{ id: "t1", name: "search_menu", arguments: { query: "pizza" } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 15 },
            };
          }
          if (attemptIndex === 3) {
            return {
              text: "",
              toolCalls: [{ id: "t2", name: "search_menu", arguments: { query: "wings" } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 15 },
            };
          }
          if (attemptIndex === 4) {
            return {
              text: "We have pizzas and wings.",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 10 },
            };
          }
          // Turn 2: Round 0 calls search_menu; Round 1 times out -> MUST NOT retry (only 1 attempt on Round 1) and speaks tool fallback immediately!
          if (attemptIndex === 5) {
            return {
              text: "",
              toolCalls: [{ id: "t3", name: "search_menu", arguments: { query: "burgers" } }],
              model: o.model,
              usage: { inputTokens: 150, outputTokens: 15 },
            };
          }
          throw new LlmTimeoutError(timeoutMs);
        },
      },
    });

    h1.say("Tell me about pizzas and wings.");
    await h1.core.flushPendingTurns();
    expect(seenTimeouts[0]).toBe(4000);
    expect(seenTimeouts[1]).toBeLessThanOrEqual(2500);
    // Round 2 (attempt 4) MUST have tools=[] so model is forced to speak!
    expect(seenToolCountsByRound[3]).toBe(0);

    const attemptsBeforeTurn2 = attemptIndex;
    h1.say("What burgers do you have?");
    await h1.core.flushPendingTurns();
    // Only 2 attempts total for Turn 2: Round 0 (search_menu) + single Round 1 timeout (NO retry!), then tool fallback speech!
    expect(attemptIndex - attemptsBeforeTurn2).toBe(2);
    expect(h1.spokenCalls[h1.spokenCalls.length - 1]!.text.toLowerCase()).toContain("burger");
    h1.store.close();

    // Part B: Unsent filler TTS is aborted when LLM finishes (never delays the real reply!)
    let fillerAborted = false;
    let fillerSynthesizedCount = 0;
    const sharedFillerCache = new Map<string, Uint8Array>();

    const abortAwareTts: TtsAdapter = {
      name: "abort-aware-tts",
      async speak(text, o) {
        if (text === "One moment.") {
          fillerSynthesizedCount++;
          // Simulate slow filler synthesis (500 ms) that gets aborted when LLM resolves in 35 ms!
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 500);
            o.signal?.addEventListener(
              "abort",
              () => {
                fillerAborted = true;
                clearTimeout(timer);
                resolveWait();
              },
              { once: true }
            );
          });
          if (o.signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
        }
        const audio = new Uint8Array(160).fill(0xbb);
        o.onAudioChunk?.(audio);
        return {
          audio,
          characters: text.length,
          firstAudioMs: 10,
          model: o.model,
          voice: o.voice,
          streamed: true,
        };
      },
    };

    const h2 = await createLatencyHarness({
      tts: abortAwareTts,
      fillerDelayMs: 15,
      fillerAudioCache: sharedFillerCache,
      prewarmFiller: false,
      llm: {
        name: "35ms-llm",
        async respond(_msgs, _tools, o) {
          await new Promise((r) => setTimeout(r, 40));
          return { text: "Sure, we are open until nine thirty.", toolCalls: [], model: o.model, usage: { inputTokens: 120, outputTokens: 10 } };
        },
      },
    });

    const startMs = Date.now();
    h2.say("How late are you open?");
    await h2.core.flushPendingTurns();
    const elapsedMs = Date.now() - startMs;

    expect(fillerSynthesizedCount).toBe(1);
    expect(fillerAborted).toBe(true);
    // Real reply finished immediately without waiting 500 ms for the slow filler!
    expect(elapsedMs).toBeLessThan(250);
    h2.store.close();

    // Part C: Isolate-level fillerAudioCache caches "One moment." across calls
    let cachedFillerTtsCalls = 0;
    const cacheTrackingTts: TtsAdapter = {
      name: "cache-tracking-tts",
      async speak(text, o) {
        if (text === "One moment.") cachedFillerTtsCalls++;
        const audio = new Uint8Array(160).fill(0xcc);
        o.onAudioChunk?.(audio);
        return { audio, characters: text.length, firstAudioMs: 5, model: o.model, voice: o.voice, streamed: true };
      },
    };

    const slowLlm: LlmAdapter = {
      name: "slow-for-filler-llm",
      async respond(_msgs, _tools, o) {
        await new Promise((r) => setTimeout(r, 40));
        return { text: "Thanks for waiting.", toolCalls: [], model: o.model, usage: { inputTokens: 100, outputTokens: 6 } };
      },
    };

    const h3 = await createLatencyHarness({
      tts: cacheTrackingTts,
      fillerDelayMs: 10,
      fillerAudioCache: sharedFillerCache,
      llm: slowLlm,
    });
    h3.say("Hello?");
    await h3.core.flushPendingTurns();
    h3.store.close();

    const h4 = await createLatencyHarness({
      tts: cacheTrackingTts,
      fillerDelayMs: 10,
      fillerAudioCache: sharedFillerCache,
      llm: slowLlm,
    });
    h4.say("Hello again?");
    await h4.core.flushPendingTurns();
    h4.store.close();

    // Synthesized only ONCE across both calls thanks to isolate-level fillerAudioCache!
    expect(cachedFillerTtsCalls).toBe(1);
    expect(sharedFillerCache.size).toBe(1);
  });
});
