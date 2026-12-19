import { describe, expect, it, vi } from "vitest";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import {
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_TTL_SECONDS,
  sanitizeTicketsRedirect,
} from "../src/security/admin-auth.js";
import {
  detectActedDifferentlyForTurn,
  summarizeCallReview,
} from "../src/transcript-log/review-flags.js";
import type { CallRecord, CallTurnRecord, Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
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
  createdAt: "2026-12-09T12:00:00.000Z",
};

const PHONE_ID = "22222222-2222-4222-8222-222222222222";
const BASE_URL = "https://phoneaway-staging.example.workers.dev";

function makeCallRecord(overrides: Partial<CallRecord> & { id: string; providerCallId: string; startedAt: string }): CallRecord {
  return {
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: PHONE_ID,
    provider: "twilio",
    fromHash: "hash_caller",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    answeredAt: overrides.startedAt,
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
    createdAt: overrides.startedAt,
    ...overrides,
  };
}

function makeTurnRecord(
  overrides: Partial<CallTurnRecord> & {
    id: string;
    callId: string;
    seq: number;
    speaker: "caller" | "agent";
    textRedacted: string;
  }
): CallTurnRecord {
  const startedMs = overrides.startedMs ?? overrides.seq * 3000;
  return {
    restaurantId: TEST_RESTAURANT.id,
    startedMs,
    endedMs: overrides.endedMs !== undefined ? overrides.endedMs : startedMs + 1200,
    eotConfidence: null,
    eagerUsed: false,
    interrupted: false,
    heardUntilMs: null,
    responseLatencyMs: overrides.speaker === "agent" ? 950 : null,
    toolCalls: null,
    createdAt: "2026-12-09T18:00:00.000Z",
    ...overrides,
  };
}

async function seedTranscriptFixture() {
  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: PHONE_ID,
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_LOG",
    mode: "test",
    publishedE164: null,
    activeFrom: "2026-12-09T12:00:00.000Z",
    activeTo: null,
  });

  // Call 1 (oldest): completed order call with normal turns + tool call
  const call1 = makeCallRecord({
    id: "call-1-order",
    providerCallId: "CA_CALL_1",
    startedAt: "2026-12-09T18:00:00.000Z", // 1:00:00 PM EST
  });
  await store.upsertCallStart(call1);
  await store.recordCallTurn(
    makeTurnRecord({
      id: "turn-1-0",
      callId: call1.id,
      seq: 0,
      speaker: "agent",
      textRedacted: "Thanks for calling Cedar and Spice Kitchen. How can I help?",
      startedMs: 0,
      responseLatencyMs: 320,
    })
  );
  await store.recordCallTurn(
    makeTurnRecord({
      id: "turn-1-1",
      callId: call1.id,
      seq: 1,
      speaker: "caller",
      textRedacted: "I want a small margherita pizza.",
      startedMs: 4200,
      responseLatencyMs: null,
    })
  );
  await store.recordCallTurn(
    makeTurnRecord({
      id: "turn-1-2",
      callId: call1.id,
      seq: 2,
      speaker: "agent",
      textRedacted: "Got it, one small Margherita pizza. Anything else?",
      startedMs: 6500,
      responseLatencyMs: 1480,
      toolCalls: [
        {
          id: "tc-1",
          name: "add_item",
          arguments: { item: "margherita pizza", size: "small" },
          ok: true,
          data: { itemCount: 1 },
        },
      ],
    })
  );
  await store.finalizeCall(call1.id, TEST_RESTAURANT.id, "2026-12-09", {
    endedAt: "2026-12-09T18:01:25.000Z",
    durationS: 85,
    outcome: "order",
    transferReason: null,
    menuSnapshotId: null,
    retentionUntil: "2027-01-08T18:01:25.000Z",
    metrics: {
      turnCount: 3,
      latencyP50Ms: 900,
      latencyP95Ms: 1480,
      sttMinutes: 1.4,
      ttsChars: 120,
      cartesiaTtsChars: 0,
      llmInputTokens: 300,
      llmOutputTokens: 60,
      bargeIns: 0,
      falseBargeIns: 0,
      sttNeurons: 100,
      ttsNeurons: 50,
      llmNeurons: 200,
      totalNeurons: 350,
      cartesiaEstCostMicrousd: 0,
      estCostMicrousd: 3850,
    },
  });

  // Call 2 (middle): transfer with llm_failure + spoke JSON + "Are you still there?" + repeated tool
  const call2 = makeCallRecord({
    id: "call-2-transfer",
    providerCallId: "CA_CALL_2",
    startedAt: "2026-12-09T19:15:00.000Z", // 2:15:00 PM EST
  });
  await store.upsertCallStart(call2);
  await store.recordCallTurn(
    makeTurnRecord({
      id: "turn-2-0",
      callId: call2.id,
      seq: 0,
      speaker: "caller",
      textRedacted: "Add two garlic knots please.",
      startedMs: 1200,
      responseLatencyMs: null,
    })
  );
  await store.recordCallTurn(
    makeTurnRecord({
      id: "turn-2-1",
      callId: call2.id,
      seq: 1,
      speaker: "agent",
      textRedacted: '{"name":"add_item","arguments":{"item":"garlic knots","qty":2}}',
      startedMs: 4100,
      responseLatencyMs: 2150,
      toolCalls: [
        { id: "tc-a", name: "add_item", arguments: { item: "garlic knots" }, ok: true },
        { id: "tc-b", name: "add_item", arguments: { item: "garlic knots" }, ok: true, data: { deduplicated: true } },
      ],
    })
  );
  await store.recordCallTurn(
    makeTurnRecord({
      id: "turn-2-2",
      callId: call2.id,
      seq: 2,
      speaker: "agent",
      textRedacted: "Are you still there?",
      startedMs: 11200,
      responseLatencyMs: 450,
    })
  );
  await store.finalizeCall(call2.id, TEST_RESTAURANT.id, "2026-12-09", {
    endedAt: "2026-12-09T19:15:40.000Z",
    durationS: 40,
    outcome: "transfer",
    transferReason: "llm_failure",
    menuSnapshotId: null,
    retentionUntil: "2027-01-08T19:15:40.000Z",
    metrics: {
      turnCount: 3,
      latencyP50Ms: 1300,
      latencyP95Ms: 2150,
      sttMinutes: 0.7,
      ttsChars: 90,
      cartesiaTtsChars: 0,
      llmInputTokens: 200,
      llmOutputTokens: 50,
      bargeIns: 0,
      falseBargeIns: 0,
      sttNeurons: 50,
      ttsNeurons: 30,
      llmNeurons: 150,
      totalNeurons: 230,
      cartesiaEstCostMicrousd: 0,
      estCostMicrousd: 2530,
    },
  });

  // Call 3 (newest): error call with 0 turns
  const call3 = makeCallRecord({
    id: "call-3-error",
    providerCallId: "CA_CALL_3",
    startedAt: "2026-12-09T20:30:00.000Z", // 3:30:00 PM EST
  });
  await store.upsertCallStart(call3);
  await store.finalizeCall(call3.id, TEST_RESTAURANT.id, "2026-12-09", {
    endedAt: "2026-12-09T20:30:05.000Z",
    durationS: 5,
    outcome: "error",
    transferReason: null,
    menuSnapshotId: null,
    retentionUntil: "2027-01-08T20:30:05.000Z",
    metrics: {
      turnCount: 0,
      latencyP50Ms: null,
      latencyP95Ms: null,
      sttMinutes: 0,
      ttsChars: 0,
      cartesiaTtsChars: 0,
      llmInputTokens: 0,
      llmOutputTokens: 0,
      bargeIns: 0,
      falseBargeIns: 0,
      sttNeurons: 0,
      ttsNeurons: 0,
      llmNeurons: 0,
      totalNeurons: 0,
      cartesiaEstCostMicrousd: 0,
      estCostMicrousd: 0,
    },
  });

  return { store, call1, call2, call3 };
}

describe("phoneAwayTranscriptLog (/phoneAwayTranscriptLog)", () => {
  it("redirects signed-out visitors to /tickets/login, signs in, and returns to /phoneAwayTranscriptLog", async () => {
    const { store, call2 } = await seedTranscriptFixture();
    const secretToken = "transcript-log-admin-secret-123";
    let clockMs = Date.parse("2026-12-09T21:00:00.000Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const deps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: "stream-secret",
      callerHashSalt: "caller-salt",
      adminToken: secretToken,
      forwardToCallSession: async () => new Response("ok"),
      nowMs: () => clockMs,
    };

    // 1. Signed-out GET /phoneAwayTranscriptLog redirects to /tickets/login?next=...
    const unauthList = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog`),
      deps
    );
    expect(unauthList.status).toBe(302);
    expect(unauthList.headers.get("Location")).toBe(
      `/tickets/login?next=${encodeURIComponent("/phoneAwayTranscriptLog")}`
    );

    // 2. Signed-out GET on call detail redirects back to that call detail after login
    const detailPath = `/phoneAwayTranscriptLog/${call2.id}`;
    const unauthDetail = await handleWorkerFetch(
      new Request(`${BASE_URL}${detailPath}`),
      deps
    );
    expect(unauthDetail.status).toBe(302);
    expect(unauthDetail.headers.get("Location")).toBe(
      `/tickets/login?next=${encodeURIComponent(detailPath)}`
    );

    // 3. Signed-out JSON / Bearer / POST requests return 401
    const unauthJson = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog`, {
        headers: { Accept: "application/json" },
      }),
      deps
    );
    expect(unauthJson.status).toBe(401);

    const wrongBearer = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog`, {
        headers: { Authorization: "Bearer wrong-secret" },
      }),
      deps
    );
    expect(wrongBearer.status).toBe(401);

    const unauthPost = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call2.id}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnId: "turn-2-1", placeToImprove: "should fail" }),
      }),
      deps
    );
    expect(unauthPost.status).toBe(401);

    // 4. Follow redirect to /tickets/login, sign in, receive 12h cookie, come back to detailPath
    const loginPage = await handleWorkerFetch(
      new Request(`${BASE_URL}/tickets/login?next=${encodeURIComponent(detailPath)}`),
      deps
    );
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain(`value="${detailPath}"`);

    const loginPost = await handleWorkerFetch(
      new Request(`${BASE_URL}/tickets/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: secretToken, next: detailPath }).toString(),
      }),
      deps
    );
    expect(loginPost.status).toBe(303);
    expect(loginPost.headers.get("Location")).toBe(detailPath);

    const setCookie = loginPost.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${ADMIN_SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/;");
    expect(setCookie).toContain(`Max-Age=${ADMIN_SESSION_TTL_SECONDS}`);

    const cookiePair = setCookie.split(";")[0]!;

    // 5. Cookie works on both detail and list pages
    const authedDetail = await handleWorkerFetch(
      new Request(`${BASE_URL}${detailPath}`, { headers: { Cookie: cookiePair } }),
      deps
    );
    expect(authedDetail.status).toBe(200);
    expect(authedDetail.headers.get("Cache-Control")).toBe("no-store");
    expect(await authedDetail.text()).toContain("<title>phoneAwayTranscriptLog</title>");

    // 6. Expired cookie redirects back to login
    clockMs += ADMIN_SESSION_TTL_SECONDS * 1000 + 1000;
    const expiredRes = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog`, { headers: { Cookie: cookiePair } }),
      deps
    );
    expect(expiredRes.status).toBe(302);
    expect(expiredRes.headers.get("Location")).toContain("/tickets/login");

    // 7. Open-redirect protection on /phoneAwayTranscriptLog
    expect(sanitizeTicketsRedirect("/phoneAwayTranscriptLog")).toBe("/phoneAwayTranscriptLog");
    expect(sanitizeTicketsRedirect("/phoneAwayTranscriptLog/call-2-transfer")).toBe(
      "/phoneAwayTranscriptLog/call-2-transfer"
    );
    expect(sanitizeTicketsRedirect("/phoneAwayTranscriptLog?limit=10&offset=20")).toBe(
      "/phoneAwayTranscriptLog?limit=10&offset=20"
    );
    expect(sanitizeTicketsRedirect("/phoneAwayTranscriptLogEvil")).toBe("/tickets");
    expect(sanitizeTicketsRedirect("//evil.example/phoneAwayTranscriptLog")).toBe("/tickets");

    const allLogs = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(allLogs).not.toContain(secretToken);

    logSpy.mockRestore();
    store.close();
  });

  it("renders newest-first paginated call list with America/New_York times, all outcomes, and summaries", async () => {
    const { store, call1, call2, call3 } = await seedTranscriptFixture();
    const secretToken = "list-render-secret";
    const deps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: "stream-secret",
      callerHashSalt: "caller-salt",
      adminToken: secretToken,
      forwardToCallSession: async () => new Response("ok"),
    };

    // Page 1 (limit=2, offset=0): should show call3 (error, newest) then call2 (transfer)
    const page1Res = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog?limit=2&offset=0`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    expect(page1Res.status).toBe(200);
    const page1Html = await page1Res.text();

    expect(page1Html).toContain("<title>phoneAwayTranscriptLog</title>");
    // Newest first: call3 appears before call2, and call1 is on page 2
    const idx3 = page1Html.indexOf(`/phoneAwayTranscriptLog/${call3.id}`);
    const idx2 = page1Html.indexOf(`/phoneAwayTranscriptLog/${call2.id}`);
    expect(idx3).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx3);
    expect(page1Html).not.toContain(`/phoneAwayTranscriptLog/${call1.id}`);

    // America/New_York formatted timestamps (UTC 20:30 -> 3:30:00 PM EST, UTC 19:15 -> 2:15:00 PM EST)
    expect(page1Html).toContain("3:30:00 PM EST");
    expect(page1Html).toContain("2:15:00 PM EST");

    // Outcomes, transfer reason, durations, turn counts, auto-flagged summary, and Next link
    expect(page1Html).toContain(">error<");
    expect(page1Html).toContain(">transfer<");
    expect(page1Html).toContain("llm_failure");
    expect(page1Html).toContain("5s");
    expect(page1Html).toContain("40s");
    expect(page1Html).toContain("Showing 1–2 of 3");
    expect(page1Html).toContain("/phoneAwayTranscriptLog?limit=2&offset=2");
    expect(page1Html).toContain("Assistant spoke JSON text");

    // Page 2 (limit=2, offset=2): should show call1 (order) and Previous link
    const page2Res = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog?limit=2&offset=2`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    expect(page2Res.status).toBe(200);
    const page2Html = await page2Res.text();
    expect(page2Html).toContain(`/phoneAwayTranscriptLog/${call1.id}`);
    expect(page2Html).toContain("1:00:00 PM EST");
    expect(page2Html).toContain("1m 25s");
    expect(page2Html).toContain(">order<");
    expect(page2Html).toContain("/phoneAwayTranscriptLog?limit=2&offset=0");

    store.close();
  });

  it("renders full call detail with turns in order, tool calls, and automatic Acted differently flags", async () => {
    const { store, call1, call2 } = await seedTranscriptFixture();
    const secretToken = "detail-render-secret";
    const deps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: "stream-secret",
      callerHashSalt: "caller-salt",
      adminToken: secretToken,
      forwardToCallSession: async () => new Response("ok"),
    };

    // Call 1 detail: normal call -> no auto flags, tool call rendered
    const res1 = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call1.id}`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    expect(html1).toContain("Thanks for calling Cedar and Spice Kitchen. How can I help?");
    expect(html1).toContain("I want a small margherita pizza.");
    expect(html1).toContain("Got it, one small Margherita pizza. Anything else?");
    // Turn order preserved
    expect(html1.indexOf("Thanks for calling")).toBeLessThan(html1.indexOf("small margherita pizza."));
    expect(html1.indexOf("small margherita pizza.")).toBeLessThan(html1.indexOf("Got it, one small"));
    // Speaker labels (caller / assistant), time into call, response latency, tool calls
    expect(html1).toContain(">assistant<");
    expect(html1).toContain(">caller<");
    expect(html1).toContain("0:04.2");
    expect(html1).toContain("1480 ms");
    expect(html1).toContain("<code>add_item</code>");
    expect(html1).toContain("margherita pizza");
    // No auto-flags on clean call
    expect(html1).not.toContain("Auto-flagged");

    // Call 2 detail: all 4 auto-flag rules triggered
    const res2 = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call2.id}`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    expect(html2).toContain("Assistant spoke JSON text");
    expect(html2).toContain("Repeated tool call: add_item (2x)");
    expect(html2).toContain("Said &quot;Are you still there?&quot;");
    expect(html2).toContain("Transfer (llm_failure)");
    expect(html2).toContain("Tool calls (2)");
    expect(html2).toContain("deduplicated");

    store.close();
  });

  it("saves and reloads Place to improve and edited Acted differently without modifying call or call_turn", async () => {
    const { store, call1, call2 } = await seedTranscriptFixture();
    const secretToken = "review-save-secret";
    let clockMs = Date.parse("2026-12-09T22:00:00.000Z");
    const deps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: "stream-secret",
      callerHashSalt: "caller-salt",
      adminToken: secretToken,
      forwardToCallSession: async () => new Response("ok"),
      nowMs: () => clockMs,
    };

    // Snapshot raw `call` and `call_turn` rows before saving any review notes
    const callsBefore = store.db.prepare("SELECT * FROM call ORDER BY id").all();
    const turnsBefore = store.db.prepare("SELECT * FROM call_turn ORDER BY id").all();

    // 1. Save via HTML form POST (browser fallback flow) on call1 turn-1-2
    const formSave = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call1.id}/review`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          turnId: "turn-1-2",
          actedDifferently: "Forgot to confirm crust choice",
          placeToImprove: "Ask about crust before moving on",
        }).toString(),
      }),
      deps
    );
    expect(formSave.status).toBe(303);
    expect(formSave.headers.get("Location")).toBe(
      `/phoneAwayTranscriptLog/${call1.id}#turn-turn-1-2`
    );

    // 2. Reload call1 detail -> saved notes and updated timestamp appear
    const reloaded1 = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call1.id}`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    expect(reloaded1.status).toBe(200);
    const reloaded1Html = await reloaded1.text();
    expect(reloaded1Html).toContain("Forgot to confirm crust choice");
    expect(reloaded1Html).toContain("Ask about crust before moving on");
    expect(reloaded1Html).toContain("Saved Dec 9, 2026, 5:00:00 PM EST");
    expect(reloaded1Html).toContain("Edited");

    // 3. Save via JSON POST on call2 turn-2-2 (update existing auto-flag and add Place to improve)
    clockMs = Date.parse("2026-12-09T22:05:00.000Z");
    const jsonSave = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call2.id}/review`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          turnId: "turn-2-2",
          actedDifferently: "Silence prompt fired while LLM was retrying",
          placeToImprove: "Keep silence watchdog paused across retries",
        }),
      }),
      deps
    );
    expect(jsonSave.status).toBe(200);
    const jsonSaveBody = (await jsonSave.json()) as {
      ok: boolean;
      review: { callId: string; turnId: string; actedDifferently: string; placeToImprove: string; updatedAt: string };
    };
    expect(jsonSaveBody.ok).toBe(true);
    expect(jsonSaveBody.review.actedDifferently).toBe("Silence prompt fired while LLM was retrying");
    expect(jsonSaveBody.review.placeToImprove).toBe("Keep silence watchdog paused across retries");
    expect(jsonSaveBody.review.updatedAt).toBe("2026-12-09T22:05:00.000Z");

    // 4. Clearing an auto-flagged Acted differently to "" persists as blank on reload
    clockMs = Date.parse("2026-12-09T22:06:00.000Z");
    const clearAuto = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call2.id}/review`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          turnId: "turn-2-1",
          actedDifferently: "",
          placeToImprove: "Verified fixed in latest prompt",
        }),
      }),
      deps
    );
    expect(clearAuto.status).toBe(200);

    const reloaded2 = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call2.id}`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    const reloaded2Html = await reloaded2.text();
    expect(reloaded2Html).not.toContain("Assistant spoke JSON text");
    expect(reloaded2Html).toContain("Silence prompt fired while LLM was retrying");
    expect(reloaded2Html).toContain("Keep silence watchdog paused across retries");
    expect(reloaded2Html).toContain("Verified fixed in latest prompt");

    // 5. Call list shows updated summaries for both Acted differently and Place to improve
    const listRes = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog`, {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      deps
    );
    const listHtml = await listRes.text();
    expect(listHtml).toContain("Forgot to confirm crust choice");
    expect(listHtml).toContain("Ask about crust before moving on");
    expect(listHtml).toContain("Silence prompt fired while LLM was retrying");
    expect(listHtml).toContain("2 notes:");

    // 6. Invalid turnId for call returns 404
    const badTurn = await handleWorkerFetch(
      new Request(`${BASE_URL}/phoneAwayTranscriptLog/${call1.id}/review`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ turnId: "turn-2-1", placeToImprove: "wrong call" }),
      }),
      deps
    );
    expect(badTurn.status).toBe(404);

    // 7. Verify `call` and `call_turn` tables were NEVER modified by saving reviews
    const callsAfter = store.db.prepare("SELECT * FROM call ORDER BY id").all();
    const turnsAfter = store.db.prepare("SELECT * FROM call_turn ORDER BY id").all();
    expect(callsAfter).toEqual(callsBefore);
    expect(turnsAfter).toEqual(turnsBefore);

    store.close();
  });

  it("evaluates rule-based Acted differently edge cases cleanly", () => {
    const normalCall = makeCallRecord({
      id: "c-normal",
      providerCallId: "CA_NORM",
      startedAt: "2026-12-09T18:00:00.000Z",
      outcome: "order",
    });

    const callerBraceTurn = makeTurnRecord({
      id: "t-caller",
      callId: normalCall.id,
      seq: 0,
      speaker: "caller",
      textRedacted: "{hello} are you still there?",
    });
    expect(
      detectActedDifferentlyForTurn(callerBraceTurn, {
        call: normalCall,
        turns: [callerBraceTurn],
        turnIndex: 0,
      })
    ).toBe("");

    const distinctToolsTurn = makeTurnRecord({
      id: "t-distinct",
      callId: normalCall.id,
      seq: 1,
      speaker: "agent",
      textRedacted: "Added your pizza and checked hours.",
      toolCalls: [{ name: "search_menu" }, { name: "add_item" }],
    });
    expect(
      detectActedDifferentlyForTurn(distinctToolsTurn, {
        call: normalCall,
        turns: [callerBraceTurn, distinctToolsTurn],
        turnIndex: 1,
      })
    ).toBe("");

    const zeroTurnLlmFailureCall = makeCallRecord({
      id: "c-zero",
      providerCallId: "CA_ZERO",
      startedAt: "2026-12-09T18:00:00.000Z",
      outcome: "transfer",
      transferReason: "llm_failure",
    });
    const summary = summarizeCallReview(zeroTurnLlmFailureCall, [], []);
    expect(summary.actedDifferentlySummary).toBe("Transfer (llm_failure)");
    expect(summary.placeToImproveSummary).toBe("");
  });
});
