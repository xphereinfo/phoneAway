import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import { OrderToolExecutor } from "../src/ordering/tools.js";
import {
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_TTL_SECONDS,
  sanitizeTicketsRedirect,
} from "../src/security/admin-auth.js";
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
    sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
    mon: [],
    tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
    sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  },
  holidayHours: null,
  transferE164: null,
  maxOrderCents: 25000,
  tapawayTenantId: null,
  tapawayLocationId: null,
  createdAt: "2026-12-09T12:00:00Z",
};

async function createStoreWithOrder() {
  const menu = JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = "44444444-4444-4444-8444-444444444444";
  const nowIso = "2026-12-09T18:00:00.000Z";

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_AUTH",
    mode: "test",
    publishedE164: null,
    activeFrom: nowIso,
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId: "CA_TICKETS_AUTH",
    fromHash: "hash_auth",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: nowIso,
    answeredAt: nowIso,
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "benchmark-pending",
    ttsModel: "@cf/deepgram/aura-2-en",
    voice: "asteria",
    configVersion: "v0.1-staging",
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

  const executor = new OrderToolExecutor({
    callId,
    restaurant: TEST_RESTAURANT,
    menuSnapshotId: snapshotId,
    menu,
    engine: new DeterministicOrderEngine(),
    store,
    orderSink: new TicketOrderSinkAdapter(store),
    callbackHash: "hash_auth",
    nowMs: () => Date.parse(nowIso),
  });
  await executor.execute({ id: "t1", name: "add_item", arguments: { item: "margherita pizza", size: "small" } });
  await executor.execute({ id: "t2", name: "set_name", arguments: { first_name: "Maya" } });
  await executor.execute({ id: "t3", name: "set_pickup_time", arguments: { mode: "asap" } });
  await executor.execute({ id: "t4", name: "read_back", arguments: {} });
  await executor.execute({ id: "t5", name: "confirm_order", arguments: { caller_confirmed: true } });

  return { store, order: executor.getConfirmedOrder()! };
}

describe("Tickets authentication (/tickets, /tickets/:id, /tickets/login)", () => {
  it("returns 401 on /tickets and /tickets/:id when ADMIN_TOKEN is unset, missing, or wrong", async () => {
    const { store, order } = await createStoreWithOrder();
    const secretToken = "super-secret-tickets-admin-token-999";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const listUrl = `https://phoneaway-staging.example.workers.dev/tickets?restaurantId=${TEST_RESTAURANT.id}`;
    const detailUrl = `https://phoneaway-staging.example.workers.dev/tickets/${order.id}?restaurantId=${TEST_RESTAURANT.id}`;

    // 1. ADMIN_TOKEN unset -> fail-closed 401
    const unsetDeps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: "stream-secret",
      callerHashSalt: "caller-salt",
      forwardToCallSession: async () => new Response("ok"),
    };
    expect((await handleWorkerFetch(new Request(listUrl), unsetDeps)).status).toBe(401);
    expect(
      (
        await handleWorkerFetch(
          new Request(detailUrl, { headers: { Authorization: `Bearer ${secretToken}` } }),
          unsetDeps
        )
      ).status
    ).toBe(401);

    // 2. ADMIN_TOKEN set, but request has no credentials -> 401
    const configuredDeps = { ...unsetDeps, adminToken: secretToken };
    const noAuthList = await handleWorkerFetch(new Request(listUrl), configuredDeps);
    expect(noAuthList.status).toBe(401);
    expect(noAuthList.headers.get("WWW-Authenticate")).toContain("Bearer");

    const noAuthDetail = await handleWorkerFetch(new Request(detailUrl), configuredDeps);
    expect(noAuthDetail.status).toBe(401);

    // 3. Wrong Bearer token -> 401
    const wrongBearer = await handleWorkerFetch(
      new Request(listUrl, { headers: { Authorization: "Bearer wrong-token-value" } }),
      configuredDeps
    );
    expect(wrongBearer.status).toBe(401);

    // 4. Correct Bearer token -> 200 on both list and detail
    const okList = await handleWorkerFetch(
      new Request(listUrl, { headers: { Authorization: `Bearer ${secretToken}` } }),
      configuredDeps
    );
    expect(okList.status).toBe(200);
    expect(okList.headers.get("Cache-Control")).toBe("no-store");
    expect(await okList.text()).toContain("Cedar &amp; Spice Kitchen");

    const okDetail = await handleWorkerFetch(
      new Request(detailUrl, { headers: { Authorization: `Bearer ${secretToken}` } }),
      configuredDeps
    );
    expect(okDetail.status).toBe(200);
    expect(await okDetail.text()).toContain("Wood-Fired Margherita Pizza");

    // Ensure ADMIN_TOKEN was never logged anywhere
    const allLogs = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(allLogs).not.toContain(secretToken);

    logSpy.mockRestore();
    store.close();
  });

  it("supports browser login at /tickets/login with 12h HttpOnly Secure SameSite=Strict HMAC cookie", async () => {
    const { store, order } = await createStoreWithOrder();
    const secretToken = "browser-login-admin-token-42";
    let clockMs = Date.parse("2026-12-09T18:00:00.000Z");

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

    // GET /tickets/login renders the login form
    const formRes = await handleWorkerFetch(
      new Request(
        `https://phoneaway-staging.example.workers.dev/tickets/login?next=${encodeURIComponent(`/tickets?restaurantId=${TEST_RESTAURANT.id}`)}`
      ),
      deps
    );
    expect(formRes.status).toBe(200);
    const formHtml = await formRes.text();
    expect(formHtml).toContain('<form method="POST" action="/tickets/login">');
    expect(formHtml).toContain('name="token"');

    // POST /tickets/login with wrong token -> 401 and NO Set-Cookie
    const badLogin = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/tickets/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "wrong-token" }).toString(),
      }),
      deps
    );
    expect(badLogin.status).toBe(401);
    expect(badLogin.headers.get("Set-Cookie")).toBeNull();

    // POST /tickets/login with valid token -> 303 redirect + signed HttpOnly Secure SameSite=Strict 12h cookie
    const targetNext = `/tickets?restaurantId=${TEST_RESTAURANT.id}`;
    const okLogin = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/tickets/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: secretToken, next: targetNext }).toString(),
      }),
      deps
    );
    expect(okLogin.status).toBe(303);
    expect(okLogin.headers.get("Location")).toBe(targetNext);

    const setCookie = okLogin.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${ADMIN_SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/tickets");
    expect(setCookie).toContain(`Max-Age=${ADMIN_SESSION_TTL_SECONDS}`);
    expect(setCookie).not.toContain(secretToken);

    const cookiePair = setCookie.split(";")[0]!;

    // Valid signed cookie grants access to /tickets and /tickets/:orderId
    const listWithCookie = await handleWorkerFetch(
      new Request(`https://phoneaway-staging.example.workers.dev${targetNext}`, {
        headers: { Cookie: cookiePair },
      }),
      deps
    );
    expect(listWithCookie.status).toBe(200);

    const detailWithCookie = await handleWorkerFetch(
      new Request(
        `https://phoneaway-staging.example.workers.dev/tickets/${order.id}?restaurantId=${TEST_RESTAURANT.id}`,
        { headers: { Cookie: cookiePair } }
      ),
      deps
    );
    expect(detailWithCookie.status).toBe(200);

    // Tampered cookie signature -> 401
    const tamperedCookie = `${cookiePair.slice(0, -4)}AAAA`;
    const tamperedRes = await handleWorkerFetch(
      new Request(`https://phoneaway-staging.example.workers.dev${targetNext}`, {
        headers: { Cookie: tamperedCookie },
      }),
      deps
    );
    expect(tamperedRes.status).toBe(401);

    // Malformed cookie -> 401
    const malformedRes = await handleWorkerFetch(
      new Request(`https://phoneaway-staging.example.workers.dev${targetNext}`, {
        headers: { Cookie: `${ADMIN_SESSION_COOKIE_NAME}=not-a-valid-token` },
      }),
      deps
    );
    expect(malformedRes.status).toBe(401);

    // Still valid right before 12h expiry
    clockMs += ADMIN_SESSION_TTL_SECONDS * 1000 - 1000;
    const beforeExpiry = await handleWorkerFetch(
      new Request(`https://phoneaway-staging.example.workers.dev${targetNext}`, {
        headers: { Cookie: cookiePair },
      }),
      deps
    );
    expect(beforeExpiry.status).toBe(200);

    // Expired after 12h -> 401
    clockMs += 2000;
    const afterExpiry = await handleWorkerFetch(
      new Request(`https://phoneaway-staging.example.workers.dev${targetNext}`, {
        headers: { Cookie: cookiePair },
      }),
      deps
    );
    expect(afterExpiry.status).toBe(401);

    store.close();
  });

  it("blocks open redirects in sanitizeTicketsRedirect", () => {
    expect(sanitizeTicketsRedirect("/tickets")).toBe("/tickets");
    expect(sanitizeTicketsRedirect("/tickets?restaurantId=123")).toBe("/tickets?restaurantId=123");
    expect(sanitizeTicketsRedirect("/tickets/abc?restaurantId=123")).toBe("/tickets/abc?restaurantId=123");
    expect(sanitizeTicketsRedirect("https://evil.example/phish")).toBe("/tickets");
    expect(sanitizeTicketsRedirect("//evil.example/phish")).toBe("/tickets");
    expect(sanitizeTicketsRedirect("/ticketsfoo")).toBe("/tickets");
    expect(sanitizeTicketsRedirect("/tickets/login")).toBe("/tickets");
    expect(sanitizeTicketsRedirect("/tickets/login?next=/tickets")).toBe("/tickets");
  });
});
