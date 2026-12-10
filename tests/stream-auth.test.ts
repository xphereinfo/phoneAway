import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import {
  computeTwilioSignature,
  TwilioTelephonyAdapter,
} from "../src/adapters/twilio-telephony.js";
import { bytesToBase64 } from "../src/audio/mulaw.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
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

const STREAM_SECRET = "stream-auth-test-secret-01";
const TWILIO_AUTH_TOKEN = "stream-auth-twilio-token";

class SpyFluxSession implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  public readonly audioChunks: Uint8Array[] = [];
  sendAudio(pcm: Uint8Array): void {
    this.audioChunks.push(new Uint8Array(pcm));
  }
  onEvent(l: SttEventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  getAudioSeconds(): number {
    return 0;
  }
  async close(): Promise<void> {}
}

async function createAuthFixture(opts: {
  providerCallId?: string;
  nowMs?: number;
  usedTokenNonces?: Set<string>;
  claimStreamForCall?: () => boolean;
  startTimeoutMs?: number;
} = {}) {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = opts.providerCallId ?? `CA_AUTH_${callId.slice(0, 8)}`;
  let clockMs = opts.nowMs ?? Date.parse("2026-12-10T06:52:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_AUTH",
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
    menuSnapshotId: null,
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

  const makeCore = (shared?: {
    usedTokenNonces?: Set<string>;
    claimStreamForCall?: () => boolean;
  }) => {
    let sttOpenCount = 0;
    let ttsSpeakCount = 0;
    let menuFetchCount = 0;
    let closeEvent: { code?: number; reason?: string } | null = null;
    let onFinalizedCount = 0;
    const fluxSession = new SpyFluxSession();

    const core = new CallSessionCore(
      { callId, providerCallId, restaurant: TEST_RESTAURANT },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: {
          name: "spy-flux",
          async open() {
            sttOpenCount++;
            return fluxSession;
          },
        },
        llm: {
          name: "spy-llm",
          async respond() {
            return {
              text: "Hello",
              toolCalls: [],
              model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
              usage: { inputTokens: 100, outputTokens: 10 },
            };
          },
        },
        tts: {
          name: "spy-tts",
          async speak(text, o) {
            ttsSpeakCount++;
            return {
              audio: new Uint8Array(160).fill(0xff),
              characters: text.length,
              firstAudioMs: 40,
              model: o.model,
              voice: o.voice,
            };
          },
        },
        menuSource: {
          name: "spy-menu",
          async activeSnapshot() {
            menuFetchCount++;
            return { snapshotId, checksum, menu };
          },
        },
        store,
        config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
        streamTokenSecret: STREAM_SECRET,
        usedTokenNonces: shared?.usedTokenNonces ?? opts.usedTokenNonces,
        claimStreamForCall: shared?.claimStreamForCall ?? opts.claimStreamForCall,
        startTimeoutMs: opts.startTimeoutMs,
        onFinalized: () => {
          onFinalizedCount++;
        },
        nowMs: () => clockMs,
      }
    );

    core.attachSocket({
      send: () => {},
      close: (code, reason) => {
        closeEvent = { code, reason };
      },
    });

    return {
      core,
      fluxSession,
      getSttOpenCount: () => sttOpenCount,
      getTtsSpeakCount: () => ttsSpeakCount,
      getMenuFetchCount: () => menuFetchCount,
      getCloseEvent: () => closeEvent,
      getOnFinalizedCount: () => onFinalizedCount,
    };
  };

  return {
    store,
    callId,
    providerCallId,
    menu,
    checksum,
    snapshotId,
    getClockMs: () => clockMs,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
    makeCore,
  };
}

describe("Twilio Media Streams <Parameter name='t'/> authentication in CallSessionCore", () => {
  it("end-to-end: TwiML omits query string, passes <Parameter name='t'/> (<500 chars), upgrades /call/:callSid without query, and authenticates on start", async () => {
    const f = await createAuthFixture({ providerCallId: "CA_E2E_TOKEN" });
    const telephony = new TwilioTelephonyAdapter();
    const voiceUrl = "https://phoneaway-staging.example.workers.dev/webhooks/twilio/voice";
    const voiceParams = { CallSid: "CA_E2E_TOKEN", To: "+14105550100", From: "+14105550199" };
    const sig = await computeTwilioSignature(voiceUrl, voiceParams, TWILIO_AUTH_TOKEN);

    let forwardedReq: Request | null = null;
    const routerDeps = {
      telephony,
      store: f.store,
      config: parseRuntimeConfig({ LLM_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
      twilioAuthToken: TWILIO_AUTH_TOKEN,
      streamTokenSecret: STREAM_SECRET,
      callerHashSalt: "salt",
      nowMs: () => f.getClockMs(),
      forwardToCallSession: async (_callSid: string, req: Request) => {
        forwardedReq = req;
        return new Response("upgraded", { status: 200 });
      },
    };

    const voiceRes = await handleWorkerFetch(
      new Request(voiceUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Twilio-Signature": sig,
        },
        body: new URLSearchParams(voiceParams).toString(),
      }),
      routerDeps
    );
    expect(voiceRes.status).toBe(200);
    const twiml = await voiceRes.text();

    // 1. Stream url has NO query string
    const urlMatch = twiml.match(/<Stream url="([^"]+)"/);
    expect(urlMatch).not.toBeNull();
    expect(urlMatch![1]).toBe("wss://phoneaway-staging.example.workers.dev/call/CA_E2E_TOKEN");
    expect(urlMatch![1]).not.toContain("?");

    // 2. Token is delivered in <Parameter name="t" value="..."/> under Twilio's 500-char limit
    const tokenMatch = twiml.match(/<Parameter name="t" value="([^"]+)"\/>/);
    expect(tokenMatch).not.toBeNull();
    const token = tokenMatch![1]!;
    expect("t".length + token.length).toBeLessThan(500);

    // 3. GET /call/CA_E2E_TOKEN upgrades without any query string
    const upgradeRes = await handleWorkerFetch(
      new Request(urlMatch![1]!.replace(/^wss:/, "https:")),
      routerDeps
    );
    expect(upgradeRes.status).toBe(200);
    expect(forwardedReq).not.toBeNull();
    expect(forwardedReq!.headers.get("X-PhoneAway-Provider-Call-Id")).toBe("CA_E2E_TOKEN");

    // 4. Media sent before `start` is ignored; valid `start` with customParameters.t authenticates and starts call
    const session = f.makeCore();
    await session.core.handleRawStreamMessage(
      JSON.stringify({
        event: "media",
        streamSid: "MZ_E2E",
        media: { track: "inbound", payload: bytesToBase64(new Uint8Array(160).fill(0x7f)) },
      })
    );
    expect(session.getSttOpenCount()).toBe(0);

    await session.core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_E2E",
        start: {
          streamSid: "MZ_E2E",
          callSid: "CA_E2E_TOKEN",
          customParameters: {
            callId: f.callId,
            restaurantId: TEST_RESTAURANT.id,
            t: token,
          },
        },
      })
    );

    expect(session.core.isStreamAuthenticated()).toBe(true);
    expect(session.getCloseEvent()).toBeNull();
    expect(session.getMenuFetchCount()).toBe(1);
    expect(session.getSttOpenCount()).toBe(1);
    expect(session.getTtsSpeakCount()).toBe(1);

    f.store.close();
  });

  it("rejects missing, invalid, expired, wrong-CallSid, and wrong-restaurant tokens, closing stream and finalizing the call row", async () => {
    const cases: Array<{
      label: string;
      expectedReason: string;
      makeToken: (f: Awaited<ReturnType<typeof createAuthFixture>>) => Promise<string | undefined>;
      advanceBeforeStartMs?: number;
    }> = [
      {
        label: "missing token",
        expectedReason: "missing_stream_token",
        makeToken: async () => undefined,
      },
      {
        label: "invalid signature",
        expectedReason: "signature_mismatch",
        makeToken: async (f) => {
          const valid = await mintStreamToken(f.providerCallId, TEST_RESTAURANT.id, STREAM_SECRET, 60, f.getClockMs());
          return `${valid.slice(0, -4)}AAAA`;
        },
      },
      {
        label: "expired token",
        expectedReason: "token_expired",
        makeToken: async (f) =>
          mintStreamToken(f.providerCallId, TEST_RESTAURANT.id, STREAM_SECRET, 60, f.getClockMs()),
        advanceBeforeStartMs: 61_000,
      },
      {
        label: "wrong CallSid",
        expectedReason: "call_sid_mismatch",
        makeToken: async (f) =>
          mintStreamToken("CA_DIFFERENT_CALL", TEST_RESTAURANT.id, STREAM_SECRET, 60, f.getClockMs()),
      },
      {
        label: "wrong restaurant",
        expectedReason: "restaurant_mismatch",
        makeToken: async (f) =>
          mintStreamToken(
            f.providerCallId,
            "99999999-9999-4999-8999-999999999999",
            STREAM_SECRET,
            60,
            f.getClockMs()
          ),
      },
    ];

    for (const c of cases) {
      const f = await createAuthFixture();
      const token = await c.makeToken(f);
      if (c.advanceBeforeStartMs) {
        f.advanceMs(c.advanceBeforeStartMs);
      }

      const session = f.makeCore();
      await session.core.handleRawStreamMessage(
        JSON.stringify({
          event: "start",
          streamSid: "MZ_BAD",
          start: {
            streamSid: "MZ_BAD",
            callSid: f.providerCallId,
            customParameters: token ? { t: token } : {},
          },
        })
      );

      expect(session.core.isStreamAuthenticated(), c.label).toBe(false);
      expect(session.core.isFinalized(), c.label).toBe(true);
      expect(session.getSttOpenCount(), c.label).toBe(0);
      expect(session.getTtsSpeakCount(), c.label).toBe(0);
      expect(session.getMenuFetchCount(), c.label).toBe(0);
      expect(session.getCloseEvent(), c.label).toEqual({ code: 4001, reason: c.expectedReason });
      expect(session.getOnFinalizedCount(), c.label).toBe(1);

      const callRow = await f.store.getCallByProviderId(f.providerCallId);
      expect(callRow?.endedAt, c.label).not.toBeNull();
      expect(callRow?.outcome, c.label).toBe("error");

      f.store.close();
    }
  });

  it("enforces single-use token nonce and one-stream-per-call at start without clobbering a completed call", async () => {
    const f = await createAuthFixture();
    const sharedNonces = new Set<string>();
    let claimed = false;
    const claimStreamForCall = () => {
      if (claimed) return false;
      claimed = true;
      return true;
    };

    const token1 = await mintStreamToken(f.providerCallId, TEST_RESTAURANT.id, STREAM_SECRET, 60, f.getClockMs());

    // 1. First stream succeeds and finishes normally
    const s1 = f.makeCore({ usedTokenNonces: sharedNonces, claimStreamForCall });
    await s1.core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_1",
        start: { streamSid: "MZ_1", callSid: f.providerCallId, customParameters: { t: token1 } },
      })
    );
    expect(s1.core.isStreamAuthenticated()).toBe(true);
    expect(s1.getSttOpenCount()).toBe(1);
    await s1.core.handleRawStreamMessage(
      JSON.stringify({ event: "stop", streamSid: "MZ_1", stop: { callSid: f.providerCallId } })
    );
    const afterFirst = await f.store.getCallByProviderId(f.providerCallId);
    expect(afterFirst?.endedAt).not.toBeNull();
    expect(afterFirst?.outcome).toBe("question");

    // 2. Replaying token1 on a second stream is rejected at start and does NOT overwrite completed outcome
    const s2 = f.makeCore({ usedTokenNonces: sharedNonces, claimStreamForCall });
    await s2.core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_REPLAY",
        start: { streamSid: "MZ_REPLAY", callSid: f.providerCallId, customParameters: { t: token1 } },
      })
    );
    expect(s2.core.isStreamAuthenticated()).toBe(false);
    expect(s2.getSttOpenCount()).toBe(0);
    expect(s2.getTtsSpeakCount()).toBe(0);
    expect(s2.getCloseEvent()).toEqual({ code: 4001, reason: "token_replayed" });

    // 3. Even a fresh valid token2 for the same call is rejected by one-stream-per-call
    const token2 = await mintStreamToken(f.providerCallId, TEST_RESTAURANT.id, STREAM_SECRET, 60, f.getClockMs());
    const s3 = f.makeCore({ usedTokenNonces: sharedNonces, claimStreamForCall });
    await s3.core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_SECOND",
        start: { streamSid: "MZ_SECOND", callSid: f.providerCallId, customParameters: { t: token2 } },
      })
    );
    expect(s3.core.isStreamAuthenticated()).toBe(false);
    expect(s3.getSttOpenCount()).toBe(0);
    expect(s3.getCloseEvent()).toEqual({ code: 4009, reason: "stream_already_started" });

    // Original finalized outcome preserved
    const afterReplays = await f.store.getCallByProviderId(f.providerCallId);
    expect(afterReplays?.outcome).toBe("question");

    f.store.close();
  });

  it("finalizes an unfinalized call row when a replayed nonce is rejected or when no start message arrives before timeout", async () => {
    // 1. Replayed nonce against an unfinalized call row finalizes the call row
    const fReplay = await createAuthFixture();
    const token = await mintStreamToken(
      fReplay.providerCallId,
      TEST_RESTAURANT.id,
      STREAM_SECRET,
      60,
      fReplay.getClockMs()
    );
    // Pre-mark the token's nonce as already used
    const decoded = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as {
      nonce: string;
    };
    const sReplay = fReplay.makeCore({ usedTokenNonces: new Set([decoded.nonce]) });
    await sReplay.core.handleRawStreamMessage(
      JSON.stringify({
        event: "start",
        streamSid: "MZ_R",
        start: { streamSid: "MZ_R", callSid: fReplay.providerCallId, customParameters: { t: token } },
      })
    );
    expect(sReplay.getCloseEvent()).toEqual({ code: 4001, reason: "token_replayed" });
    const replayRow = await fReplay.store.getCallByProviderId(fReplay.providerCallId);
    expect(replayRow?.endedAt).not.toBeNull();
    expect(replayRow?.outcome).toBe("error");
    fReplay.store.close();

    // 2. No start message arrives within startTimeoutMs -> closes stream and finalizes call row
    const fTimeout = await createAuthFixture({ startTimeoutMs: 5000 });
    const sTimeout = fTimeout.makeCore();

    fTimeout.advanceMs(4000);
    expect(await sTimeout.core.checkStartTimeout()).toBe(false);
    expect(sTimeout.getCloseEvent()).toBeNull();

    fTimeout.advanceMs(1000);
    expect(await sTimeout.core.checkStartTimeout()).toBe(true);
    expect(sTimeout.getSttOpenCount()).toBe(0);
    expect(sTimeout.getTtsSpeakCount()).toBe(0);
    expect(sTimeout.getCloseEvent()).toEqual({ code: 4008, reason: "start_timeout" });

    const timeoutRow = await fTimeout.store.getCallByProviderId(fTimeout.providerCallId);
    expect(timeoutRow?.endedAt).not.toBeNull();
    expect(timeoutRow?.outcome).toBe("error");
    fTimeout.store.close();
  });
});
