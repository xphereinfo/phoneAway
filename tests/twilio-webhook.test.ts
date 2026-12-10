import { describe, expect, it } from "vitest";
import {
  computeTwilioSignature,
  TwilioTelephonyAdapter,
} from "../src/adapters/twilio-telephony.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { Restaurant } from "../src/types/domain.js";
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

const TEST_AUTH_TOKEN = "test-webhook-auth-token";
const TEST_STREAM_SECRET = "test-stream-signing-secret";

async function signedTwilioPost(
  url: string,
  params: Record<string, string>,
  authToken = TEST_AUTH_TOKEN
): Promise<Request> {
  const sig = await computeTwilioSignature(url, params, authToken);
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Twilio-Signature": sig,
    },
    body: new URLSearchParams(params).toString(),
  });
}

describe("Edge Worker Twilio webhooks, budget guard, and stream routing (Phase 1)", () => {
  it("authenticates voice webhook, identifies restaurant by To, and returns Media Stream TwiML", async () => {
    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_SIMULATED",
      mode: "test",
      publishedE164: null,
      activeFrom: "2026-12-09T12:00:00Z",
      activeTo: null,
    });

    const telephony = new TwilioTelephonyAdapter();
    const config = parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000" });
    const now = Date.parse("2026-12-09T18:00:00Z");

    let forwardedCallSid = "";
    let forwardedHeaders: Headers | null = null;

    const routerDeps = {
      telephony,
      store,
      config,
      twilioAuthToken: TEST_AUTH_TOKEN,
      streamTokenSecret: TEST_STREAM_SECRET,
      callerHashSalt: "unit-salt",
      nowMs: () => now,
      forwardToCallSession: async (callSid: string, req: Request) => {
        forwardedCallSid = callSid;
        forwardedHeaders = req.headers;
        return new Response("forwarded-to-do", { status: 200 });
      },
    };

    // 1. Health check
    const healthRes = await handleWorkerFetch(
      new Request("https://phoneaway.example.workers.dev/health"),
      routerDeps
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ service: "phoneAway", status: "ok" });

    // 2. Reject invalid signature
    const badSigReq = await signedTwilioPost(
      "https://phoneaway.example.workers.dev/webhooks/twilio/voice",
      { CallSid: "CA_BAD", To: "+14105550100", From: "+14105550199" },
      "wrong-secret"
    );
    const badSigRes = await handleWorkerFetch(badSigReq, routerDeps);
    expect(badSigRes.status).toBe(403);

    // 3. Reject unknown called number politely (never fall back to a default restaurant)
    const unknownReq = await signedTwilioPost(
      "https://phoneaway.example.workers.dev/webhooks/twilio/voice",
      { CallSid: "CA_UNKNOWN", To: "+19995550000", From: "+14105550199" }
    );
    const unknownRes = await handleWorkerFetch(unknownReq, routerDeps);
    expect(unknownRes.status).toBe(200);
    const unknownXml = await unknownRes.text();
    expect(unknownXml).toContain("<Hangup/>");
    expect(unknownXml).not.toContain("<Stream");

    // 4. Valid inbound call -> TwiML <Connect><Stream url="wss://.../call/CA_001"> with <Parameter name="t"/> (NO query string!)
    const voiceParams = {
      CallSid: "CA_001",
      To: "+14105550100",
      From: "+14105550199",
    };
    const voiceReq = await signedTwilioPost(
      "https://phoneaway.example.workers.dev/webhooks/twilio/voice",
      voiceParams
    );
    const voiceRes = await handleWorkerFetch(voiceReq, routerDeps);
    expect(voiceRes.status).toBe(200);
    const twiml = await voiceRes.text();
    expect(twiml).toContain("<Connect action=\"https://phoneaway.example.workers.dev/webhooks/twilio/action\">");
    expect(twiml).toContain('<Stream url="wss://phoneaway.example.workers.dev/call/CA_001">');
    expect(twiml).not.toContain("?t=");

    const streamUrlMatch = twiml.match(/<Stream url="([^"]+)"/);
    expect(streamUrlMatch).not.toBeNull();
    const rawStreamUrl = streamUrlMatch![1]!;
    expect(rawStreamUrl).not.toContain("?");

    const tokenParamMatch = twiml.match(/<Parameter name="t" value="([^"]+)"\/>/);
    expect(tokenParamMatch).not.toBeNull();
    const tokenParamValue = tokenParamMatch![1]!;
    // Twilio Parameter limit: name + value must be under 500 characters
    expect("t".length + tokenParamValue.length).toBeLessThan(500);
    expect(twiml).toContain('<Parameter name="callId" value="');
    expect(twiml).toContain(`<Parameter name="restaurantId" value="${TEST_RESTAURANT.id}"/>`);

    // 5. Idempotency on Twilio webhook retry with same CallSid
    const retryReq = await signedTwilioPost(
      "https://phoneaway.example.workers.dev/webhooks/twilio/voice",
      voiceParams
    );
    const retryRes = await handleWorkerFetch(retryReq, routerDeps);
    expect(retryRes.status).toBe(200);
    const callCount = (
      store.db.prepare("SELECT COUNT(*) AS cnt FROM call WHERE provider_call_id = 'CA_001'").get() as {
        cnt: number;
      }
    ).cnt;
    expect(callCount).toBe(1);

    // 6. Upgrade GET /call/CA_001 WITHOUT any query string succeeds and forwards to CallSession DO
    const streamHttpUrl = rawStreamUrl.replace(/^wss:/, "https:");
    const wsRes = await handleWorkerFetch(new Request(streamHttpUrl), routerDeps);
    expect(wsRes.status).toBe(200);
    expect(forwardedCallSid).toBe("CA_001");
    expect(forwardedHeaders!.get("X-PhoneAway-Call-Id")).toBeTruthy();
    expect(forwardedHeaders!.get("X-PhoneAway-Provider-Call-Id")).toBe("CA_001");
    expect(forwardedHeaders!.get("X-PhoneAway-Restaurant-Id")).toBe(TEST_RESTAURANT.id);

    // 7. Reject unknown CallSid with 404
    const unknownSidRes = await handleWorkerFetch(
      new Request("https://phoneaway.example.workers.dev/call/CA_UNKNOWN_SID"),
      routerDeps
    );
    expect(unknownSidRes.status).toBe(404);

    // 8. Terminal status callback finalizes an unfinalized dropped call row
    const statusReq = await signedTwilioPost(
      "https://phoneaway.example.workers.dev/webhooks/twilio/status",
      { CallSid: "CA_001", CallStatus: "completed" }
    );
    const statusRes = await handleWorkerFetch(statusReq, routerDeps);
    expect(statusRes.status).toBe(204);
    const finalizedRow = await store.getCallByProviderId("CA_001");
    expect(finalizedRow?.endedAt).not.toBeNull();
    expect(finalizedRow?.outcome).toBe("error");

    store.close();
  });

  it("triggers Step 3 daily neuron budget guard before starting Workers AI (Section 10 & 14.4)", async () => {
    const store = await SqliteCallStore.create();
    store.seedRestaurant(TEST_RESTAURANT, {
      id: "22222222-2222-4222-8222-222222222222",
      restaurantId: TEST_RESTAURANT.id,
      e164: "+14105550100",
      provider: "twilio",
      providerSid: "PN_SIMULATED",
      mode: "test",
      publishedE164: null,
      activeFrom: "2026-12-09T12:00:00Z",
      activeTo: null,
    });

    // Seed daily neurons at 8,000 (80% free allowance threshold)
    store.db
      .prepare(
        `INSERT INTO usage_daily (id, restaurant_id, date, calls, neurons, updated_at)
         VALUES (?, ?, '2026-12-09', 4, 8000, '2026-12-09T17:00:00Z')`
      )
      .run(crypto.randomUUID(), TEST_RESTAURANT.id);

    const req = await signedTwilioPost(
      "https://phoneaway.example.workers.dev/webhooks/twilio/voice",
      { CallSid: "CA_OVER_BUDGET", To: "+14105550100", From: "+14105550199" }
    );

    const res = await handleWorkerFetch(req, {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000" }),
      twilioAuthToken: TEST_AUTH_TOKEN,
      streamTokenSecret: TEST_STREAM_SECRET,
      callerHashSalt: "unit-salt",
      nowMs: () => Date.parse("2026-12-09T18:00:00Z"),
      forwardToCallSession: async () => new Response("should not happen", { status: 500 }),
    });

    const xml = await res.text();
    expect(xml).toContain("<Dial>+14105550999</Dial>");
    expect(xml).not.toContain("<Stream");

    store.close();
  });
});
