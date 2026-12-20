import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TicketOrderSinkAdapter } from "../src/adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import { ORDER_TOOL_DEFINITIONS, OrderToolExecutor } from "../src/ordering/tools.js";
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
  transferE164: "+14105550999",
  maxOrderCents: 25000,
  tapawayTenantId: null,
  tapawayLocationId: null,
  createdAt: "2026-12-09T12:00:00Z",
};

describe("OrderToolExecutor, idempotent confirm, and reviewer ticket view (Phase 2)", () => {
  it("exposes all 11 Section 7 Step 7 tools plus recent-order lookup", () => {
    const names = ORDER_TOOL_DEFINITIONS.map((t) => t.name);
    expect(names).toEqual([
      "search_menu",
      "add_item",
      "change_item",
      "remove_item",
      "get_cart",
      "set_name",
      "set_pickup_time",
      "read_back",
      "confirm_order",
      "transfer",
      "end_call",
      "lookup_recent_orders",
    ]);
  });

  it("enforces read-back before confirm, idempotent confirm_order, and renders reviewer HTML/JSON ticket views", async () => {
    const menu = JSON.parse(
      await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
    ) as MenuSnapshotV1;
    const checksum = await computeMenuChecksum(menu);
    const snapshotId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444444";
    const nowIso = "2026-12-09T18:00:00.000Z"; // Wed 1:00 PM EST (open)

    const store = await SqliteCallStore.create();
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
    store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);
    await store.upsertCallStart({
      id: callId,
      restaurantId: TEST_RESTAURANT.id,
      phoneNumberId: "22222222-2222-4222-8222-222222222222",
      provider: "twilio",
      providerCallId: "CA_TOOL_TEST",
      fromHash: "hash_1",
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
      callbackHash: "hash_1",
      nowMs: () => Date.parse(nowIso),
    });

    // Add item, set name, try confirm BEFORE read_back -> rejected
    const addRes = await executor.execute({
      id: "t1",
      name: "add_item",
      arguments: { item: "margherita pizza", size: "small", note: "light basil" },
    });
    expect(addRes.ok).toBe(true);

    await executor.execute({ id: "t2", name: "set_name", arguments: { first_name: "Maya" } });
    await executor.execute({ id: "t3", name: "set_pickup_time", arguments: { mode: "asap" } });

    const prematureConfirm = await executor.execute({
      id: "t4",
      name: "confirm_order",
      arguments: { caller_confirmed: true },
    });
    expect(prematureConfirm.ok).toBe(false);
    expect(prematureConfirm.data["code"]).toBe("READBACK_REQUIRED");

    // Read-back generates exact spoken script
    const rb1 = await executor.execute({ id: "t5", name: "read_back", arguments: {} });
    expect(rb1.ok).toBe(true);
    expect(rb1.mandatorySpokenText).toContain("twelve ninety-nine");
    expect(rb1.mandatorySpokenText).toContain("thirteen seventy-seven");

    // Edit cart (change size to medium) -> invalidates prior read-back!
    const ch = await executor.execute({
      id: "t6",
      name: "change_item",
      arguments: { match_item: "margherita", size: "medium" },
    });
    expect(ch.ok).toBe(true);

    const staleConfirm = await executor.execute({
      id: "t7",
      name: "confirm_order",
      arguments: { caller_confirmed: true },
    });
    expect(staleConfirm.ok).toBe(false);
    expect(staleConfirm.data["code"]).toBe("READBACK_REQUIRED");

    // Fresh read-back + confirm
    const rb2 = await executor.execute({ id: "t8", name: "read_back", arguments: {} });
    expect(rb2.ok).toBe(true);
    expect(rb2.mandatorySpokenText).toContain("sixteen ninety-nine");

    const conf1 = await executor.execute({
      id: "t9",
      name: "confirm_order",
      arguments: { caller_confirmed: true },
    });
    expect(conf1.ok).toBe(true);
    const confirmedOrder = executor.getConfirmedOrder()!;
    expect(confirmedOrder.status).toBe("submitted");
    expect(confirmedOrder.subtotalCents).toBe(1699);
    expect(confirmedOrder.taxCents).toBe(102); // round(1699 * 600 / 10000) = 102
    expect(confirmedOrder.totalCents).toBe(1801);
    expect(confirmedOrder.externalRef).toMatch(/^TICKET-/);

    // Idempotency: second confirm_order returns existing order, zero duplicates in DB
    const conf2 = await executor.execute({
      id: "t10",
      name: "confirm_order",
      arguments: { caller_confirmed: true },
    });
    expect(conf2.ok).toBe(true);
    expect(conf2.data["alreadyConfirmed"]).toBe(true);

    const orderCount = (
      store.db.prepare(`SELECT COUNT(*) AS cnt FROM "order" WHERE call_id = ?`).get(callId) as {
        cnt: number;
      }
    ).cnt;
    expect(orderCount).toBe(1);

    // Reviewer ticket view routes (HTML + JSON + pagination + tenant isolation)
    const testAdminToken = "test-admin-token-for-tickets";
    const authHeaders = { Authorization: `Bearer ${testAdminToken}` };
    const routerDeps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: "test-secret",
      callerHashSalt: "test-salt",
      adminToken: testAdminToken,
      forwardToCallSession: async () => new Response("ok"),
    };

    const htmlRes = await handleWorkerFetch(
      new Request(
        `https://phoneaway.example.workers.dev/tickets/${confirmedOrder.id}?restaurantId=${TEST_RESTAURANT.id}`,
        { headers: authHeaders }
      ),
      routerDeps
    );
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Cedar &amp; Spice Kitchen");
    expect(html).toContain("Wood-Fired Margherita Pizza (Medium 14 inch)");
    expect(html).toContain("$18.01");
    expect(html).toContain("PAY AT PICKUP");
    expect(html).toContain("light basil");

    const listRes = await handleWorkerFetch(
      new Request(
        `https://phoneaway.example.workers.dev/tickets?restaurantId=${TEST_RESTAURANT.id}&limit=10&offset=0`,
        { headers: { ...authHeaders, Accept: "application/json" } }
      ),
      routerDeps
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { orders: unknown[] };
    expect(listJson.orders.length).toBe(1);

    // Cross-tenant isolation: querying with wrong restaurantId returns 404
    const wrongTenant = await handleWorkerFetch(
      new Request(
        `https://phoneaway.example.workers.dev/tickets/${confirmedOrder.id}?restaurantId=99999999-9999-4999-8999-999999999999`,
        { headers: authHeaders }
      ),
      routerDeps
    );
    expect(wrongTenant.status).toBe(404);

    store.close();
  });
});
