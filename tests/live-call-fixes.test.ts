import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import type { SttAdapter, SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { UNPARSEABLE_TOOL_FALLBACK_SPEECH } from "../src/adapters/tool-call-parser.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { LlmTimeoutError } from "../src/adapters/workers-ai-llm.js";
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

async function createLiveFixHarness(opts: {
  llm: LlmAdapter;
  stt?: SttAdapter;
  tts?: TtsAdapter;
  fillerDelayMs?: number;
  autoStart?: boolean;
}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_LIVE_${callId.slice(0, 8)}`;
  let clockMs = Date.parse("2026-12-09T18:00:00.000Z"); // Wed 1:00 PM EST

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_LIVE",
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
  const spoken: string[] = [];
  let closedReason: string | null = null;
  const secret = "live-fix-secret";

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: opts.stt ?? { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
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
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      streamTokenSecret: secret,
      fillerDelayMs: opts.fillerDelayMs ?? 2000,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send: () => {},
    close: (_c, r) => {
      closedReason = r ?? "closed";
    },
  });

  const startCall = async () => {
    const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 60, clockMs);
    await core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_LIVE",
        start: { streamSid: "MZ_LIVE", callSid: providerCallId, customParameters: { t: token } },
      })
    );
  };

  if (opts.autoStart !== false) {
    await startCall();
  }

  return {
    core,
    store,
    flux,
    spoken,
    callId,
    providerCallId,
    startCall,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    getClockMs: () => clockMs,
    getClosedReason: () => closedReason,
  };
}

describe("Live-call post-stream fixes (JSON tool recovery, silence watchdog, latency/filler, llm_failure)", () => {
  it("executes tool calls written as literal JSON text (including code fences) and never speaks raw JSON or unparseable JSON", async () => {
    let callIdx = 0;
    const responses: Array<{ text: string; toolCalls?: LlmToolCall[] }> = [
      // Turn 1 round 0: exact search_menu JSON string from 2:11 / 2:16 test calls
      {
        text: '{"type": "function", "function": {"name": "search_menu", "parameters": {"query": "Sandwiches & Wraps"}}}',
      },
      // Turn 1 round 1: normal spoken reply after tool executes
      {
        text: "We have the Caprese panini and the Philly cheesesteak. Would you like to order one?",
      },
      // Turn 2 round 0: fenced add_item JSON text (speaks direct confirmation without needing Round 1)
      {
        text: '```json\n{"type": "function", "function": {"name": "add_item", "parameters": {"item": "Wood-Fired Margherita Pizza", "size": "Small", "qty": 1}}}\n```',
      },
      // Turn 3 round 0: truncated/unparseable tool JSON -> must NOT be spoken!
      {
        text: '{"type": "function", "function": {"name": "set_pickup_time", "parameters": {"mode": "sched',
      },
    ];

    const h = await createLiveFixHarness({
      llm: {
        name: "json-as-text-llm",
        async respond(_msgs, _tools, opts) {
          const r = responses[callIdx++]!;
          return {
            text: r.text,
            toolCalls: r.toolCalls ?? [],
            model: opts.model,
            usage: { inputTokens: 300, outputTokens: 25 },
          };
        },
      },
    });

    // Turn 1
    h.flux.emit({
      type: "turnEnd",
      text: "What sandwiches and wraps do you have?",
      confidence: 0.96,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.spoken.some((s) => s.includes("Caprese panini"))).toBe(true);

    // Turn 2
    h.flux.emit({
      type: "turnEnd",
      text: "Add a small Margherita pizza.",
      confidence: 0.96,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.core.getOrderTools()!.getCart().items.length).toBe(1);
    expect(
      h.spoken.some((s) => {
        const lower = s.toLowerCase();
        return lower.includes("small") && lower.includes("wood-fired margherita pizza");
      })
    ).toBe(true);

    // Turn 3 (unparseable JSON) -> speaks fallback, never raw JSON
    h.flux.emit({
      type: "turnEnd",
      text: "Schedule it for tomorrow at noon.",
      confidence: 0.96,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.spoken.join(" ")).toContain(UNPARSEABLE_TOOL_FALLBACK_SPEECH);

    // Verify NOTHING sent to TTS or saved in call_turn.text_redacted contains raw tool JSON
    for (const line of h.spoken) {
      expect(line).not.toContain('"type"');
      expect(line).not.toContain('"function"');
      expect(line).not.toContain('"parameters"');
    }

    const agentTurns = h.store.db
      .prepare(`SELECT text_redacted, tool_calls FROM call_turn WHERE call_id = ? AND speaker = 'agent' ORDER BY seq`)
      .all(h.callId) as Array<{ text_redacted: string; tool_calls: string | null }>;
    for (const t of agentTurns) {
      expect(t.text_redacted).not.toContain('"type": "function"');
    }
    // Turn 1's agent row recorded the recovered search_menu tool call!
    expect(agentTurns[1]!.tool_calls).toContain("search_menu");
    // Turn 2's agent row recorded the recovered add_item tool call!
    expect(agentTurns[2]!.tool_calls).toContain("add_item");

    h.store.close();
  });

  it("does not fire 'Are you still there?' during greeting synthesis, greeting playback, or while an LLM/tool turn is in progress", async () => {
    let releaseGreetingTts!: () => void;
    let releaseLlm!: () => void;
    let greetingTtsStarted = false;
    let fluxOpenStarted = false;
    let greetingStartedBeforeFluxFinished = false;
    let fluxFinished = false;

    const h = await createLiveFixHarness({
      autoStart: false,
      stt: {
        name: "slow-flux",
        async open() {
          fluxOpenStarted = true;
          await new Promise((r) => setTimeout(r, 15));
          fluxFinished = true;
          return h.flux;
        },
      },
      tts: {
        name: "gated-tts",
        async speak(text, o) {
          h.spoken.push(text);
          if (text.toLowerCase().includes("automated assistant")) {
            greetingTtsStarted = true;
            greetingStartedBeforeFluxFinished = !fluxFinished;
            await new Promise<void>((resolvePromise) => {
              releaseGreetingTts = resolvePromise;
            });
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
      llm: {
        name: "gated-llm",
        async respond(_msgs, _tools, opts) {
          await new Promise<void>((resolvePromise) => {
            releaseLlm = resolvePromise;
          });
          return {
            text: "Sure, we have wood-fired pizzas and burgers.",
            toolCalls: [],
            model: opts.model,
            usage: { inputTokens: 200, outputTokens: 12 },
          };
        },
      },
    });

    // 1. Start call: greeting TTS is in progress -> silence watchdog MUST NOT fire even after 10s
    const startPromise = h.startCall();
    await new Promise((r) => setTimeout(r, 25));
    expect(greetingTtsStarted).toBe(true);
    expect(fluxOpenStarted).toBe(true);
    // Greeting TTS started concurrently with Flux open rather than waiting sequentially
    expect(greetingStartedBeforeFluxFinished).toBe(true);

    h.advanceMs(10_000);
    expect(await h.core.checkSilenceTimeout()).toBe("none");

    releaseGreetingTts();
    await startPromise;

    // 2. Greeting is now playing on Twilio (no :end mark yet) -> silence watchdog MUST NOT fire
    h.advanceMs(10_000);
    expect(await h.core.checkSilenceTimeout()).toBe("none");

    // Mark greeting finished
    await h.core.handleRawStreamMessage(
      JSON.stringify({ event: "mark", streamSid: "MZ_LIVE", mark: { name: "greeting:0:end" } })
    );

    // 3. Caller speaks; LLM turn is in progress -> silence watchdog MUST NOT fire even after 15s
    h.flux.emit({
      type: "turnEnd",
      text: "What food do you have?",
      confidence: 0.96,
      timestampMs: h.getClockMs(),
    });
    await new Promise((r) => setTimeout(r, 10));
    h.advanceMs(15_000);
    expect(await h.core.checkSilenceTimeout()).toBe("none");

    releaseLlm();
    await h.core.flushPendingTurns();

    // 4. Reply audio is playing (no :end mark yet) -> silence watchdog MUST NOT fire
    h.advanceMs(10_000);
    expect(await h.core.checkSilenceTimeout()).toBe("none");

    // 5. Mark reply finished -> silence clock starts NOW!
    await h.core.handleRawStreamMessage(
      JSON.stringify({ event: "mark", streamSid: "MZ_LIVE", mark: { name: "turn:2:s0:end" } })
    );
    h.advanceMs(5_000);
    expect(await h.core.checkSilenceTimeout()).toBe("none");
    h.advanceMs(1_000);
    expect(await h.core.checkSilenceTimeout()).toBe("prompted");
    expect(h.spoken).toContain("Are you still there?");

    h.store.close();
  });

  it("plays a short filler once when a reply takes longer than ~2 s (configurable fillerDelayMs)", async () => {
    const h = await createLiveFixHarness({
      fillerDelayMs: 25,
      llm: {
        name: "slow-success-llm",
        async respond(_msgs, _tools, opts) {
          await new Promise((r) => setTimeout(r, 70));
          return {
            text: "Our Margherita pizza starts at twelve ninety-nine.",
            toolCalls: [],
            model: opts.model,
            usage: { inputTokens: 200, outputTokens: 12 },
          };
        },
      },
    });

    h.flux.emit({
      type: "turnEnd",
      text: "How much is the Margherita pizza?",
      confidence: 0.96,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();

    const fillerCount = h.spoken.filter((s) => s === "One moment.").length;
    expect(fillerCount).toBe(1);
    const fillerIdx = h.spoken.indexOf("One moment.");
    const replyIdx = h.spoken.findIndex((s) => s.includes("twelve ninety-nine"));
    expect(fillerIdx).toBeGreaterThan(-1);
    expect(replyIdx).toBeGreaterThan(fillerIdx);

    h.store.close();
  });

  it("does not end the call with llm_failure transfer on a single failed turn, logs error details, and transfers only after 2 consecutive failed turns", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldFail = true;

    const h = await createLiveFixHarness({
      llm: {
        name: "flaky-llm",
        async respond(_msgs, _tools, opts) {
          if (shouldFail) {
            throw new LlmTimeoutError(4000);
          }
          return {
            text: "We can schedule your pickup for tomorrow at noon.",
            toolCalls: [],
            model: opts.model,
            usage: { inputTokens: 200, outputTokens: 12 },
          };
        },
      },
    });

    // Turn 1 fails all retries -> speaks short fallback, does NOT transfer/close call!
    h.flux.emit({
      type: "turnEnd",
      text: "Yeah. That works for me for future ordering",
      confidence: 0.95,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();

    expect(h.core.getOutcome()).not.toBe("transfer");
    expect(h.getClosedReason()).toBeNull();
    expect(h.spoken.some((s) => s.toLowerCase().includes("hiccup"))).toBe(true);

    // Structured error log includes underlying error details
    const errLogs = errorSpy.mock.calls.flat().map(String).join("\n");
    expect(errLogs).toContain("llm.all_retries_failed");
    expect(errLogs).toContain("LlmTimeoutError");
    expect(errLogs).toContain('"is_timeout":true');

    // Turn 2 succeeds -> resets consecutive failure counter!
    shouldFail = false;
    h.flux.emit({
      type: "turnEnd",
      text: "Yes, tomorrow at noon works.",
      confidence: 0.95,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.spoken.some((s) => s.includes("tomorrow at noon"))).toBe(true);
    expect(h.core.getOutcome()).not.toBe("transfer");

    // Turn 3 & Turn 4: two consecutive failed turns -> transfers with llm_failure
    shouldFail = true;
    h.flux.emit({
      type: "turnEnd",
      text: "Add a pizza.",
      confidence: 0.95,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.core.getOutcome()).not.toBe("transfer");

    h.flux.emit({
      type: "turnEnd",
      text: "Hello?",
      confidence: 0.95,
      timestampMs: h.getClockMs(),
    });
    await h.core.flushPendingTurns();
    expect(h.core.getOutcome()).toBe("transfer");
    expect(h.core.getTransferReason()).toBe("llm_failure");
    expect(h.getClosedReason()).toBe("transfer");

    errorSpy.mockRestore();
    h.store.close();
  });
});
