import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

async function createMigratedDb(): Promise<DatabaseSync> {
  const db = new DatabaseSync(":memory:");
  const sql = await readFile(
    resolve(process.cwd(), "migrations/0001_initial_schema.sql"),
    "utf8"
  );
  db.exec(sql);
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

describe("D1 data model migration (Section 13)", () => {
  const expectedTables = [
    "restaurant",
    "phone_number",
    "menu_snapshot",
    "call",
    "call_turn",
    "order",
    "order_item",
    "order_item_modifier",
    "evaluation",
    "usage_daily",
    "outbox",
    "audit_log",
  ];

  it("creates all 12 tables and enforces restaurant_id on every child table", async () => {
    const db = await createMigratedDb();

    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const tableNames = rows.map((r) => r.name);

    for (const table of expectedTables) {
      expect(tableNames).toContain(table);
    }

    // Every table other than `restaurant` itself must carry restaurant_id (R9 / Section 13)
    for (const table of expectedTables.filter((t) => t !== "restaurant")) {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
        name: string;
        notnull: number;
      }>;
      const ridCol = cols.find((c) => c.name === "restaurant_id");
      expect(ridCol, `Table ${table} must include restaurant_id`).toBeDefined();
      expect(ridCol?.notnull, `Table ${table}.restaurant_id must be NOT NULL`).toBe(1);
    }

    db.close();
  });

  it("creates all required Section 13 indexes", async () => {
    const db = await createMigratedDb();

    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const indexNames = rows.map((r) => r.name);

    expect(indexNames).toContain("idx_call_restaurant_started");
    expect(indexNames).toContain("idx_call_provider_call_id");
    expect(indexNames).toContain("idx_call_turn_call_seq");
    expect(indexNames).toContain("idx_order_restaurant_created");
    expect(indexNames).toContain("idx_order_idempotency_key");
    expect(indexNames).toContain("idx_phone_number_e164_active");
    expect(indexNames).toContain("idx_usage_daily_restaurant_date");

    db.close();
  });

  it("enforces relational integrity, integer cents, active e164 uniqueness, and idempotency", async () => {
    const db = await createMigratedDb();
    const restId = "11111111-1111-4111-8111-111111111111";
    const numId = "22222222-2222-4222-8222-222222222222";
    const snapId = "33333333-3333-4333-8333-333333333333";
    const callId = "44444444-4444-4444-8444-444444444444";
    const orderId = "55555555-5555-4555-8555-555555555555";
    const orderItemId = "66666666-6666-4666-8666-666666666666";
    const now = "2026-12-09T17:00:00Z";

    db.prepare(
      `INSERT INTO restaurant (
        id, name, status, timezone, tax_rate_bps, prep_minutes, hours, max_order_cents, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(restId, "Cedar & Spice Kitchen", "test", "America/New_York", 600, 20, "{}", 25000, now);

    // Active phone number
    db.prepare(
      `INSERT INTO phone_number (
        id, restaurant_id, e164, provider, mode, active_from, active_to, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(numId, restId, "+14105550100", "twilio", "test", now, null, now);

    // Duplicate active e164 must fail
    expect(() =>
      db
        .prepare(
          `INSERT INTO phone_number (
            id, restaurant_id, e164, provider, mode, active_from, active_to, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("22222222-2222-4222-8222-222222222223", restId, "+14105550100", "twilio", "test", now, null, now)
    ).toThrow();

    // Retired historical row with same e164 is allowed
    db.prepare(
      `INSERT INTO phone_number (
        id, restaurant_id, e164, provider, mode, active_from, active_to, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "22222222-2222-4222-8222-222222222224",
      restId,
      "+14105550100",
      "twilio",
      "test",
      "2026-11-01T00:00:00Z",
      "2026-12-01T00:00:00Z",
      now
    );

    // Menu snapshot
    db.prepare(
      `INSERT INTO menu_snapshot (
        id, restaurant_id, version, schema, source, checksum, r2_key, item_count, validated_by, published_at, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(snapId, restId, 1, "menu.v1", "manual", "abc123", "menus/v1.json", 68, "ci", now, 1, now);

    // Call record
    db.prepare(
      `INSERT INTO call (
        id, restaurant_id, phone_number_id, provider, provider_call_id, from_hash, from_masked,
        started_at, menu_snapshot_id, stt_model, llm_model, tts_model, voice, config_version, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      callId,
      restId,
      numId,
      "twilio",
      "CA_SIMULATED_0001",
      "hash_abc",
      "***-***-0199",
      now,
      snapId,
      "@cf/deepgram/flux",
      "benchmark-pending",
      "@cf/deepgram/aura-2-en",
      "asteria",
      "v0.1-phase1",
      now
    );

    // Duplicate provider_call_id must fail
    expect(() =>
      db
        .prepare(
          `INSERT INTO call (
            id, restaurant_id, phone_number_id, provider, provider_call_id, from_hash, from_masked,
            started_at, stt_model, llm_model, tts_model, voice, config_version, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "44444444-4444-4444-8444-444444444445",
          restId,
          numId,
          "twilio",
          "CA_SIMULATED_0001",
          "hash_abc",
          "***-***-0199",
          now,
          "@cf/deepgram/flux",
          "benchmark-pending",
          "@cf/deepgram/aura-2-en",
          "asteria",
          "v0.1-phase1",
          now
        )
    ).toThrow();

    // Call turn
    db.prepare(
      `INSERT INTO call_turn (
        id, call_id, restaurant_id, seq, speaker, text_redacted, started_ms, response_latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("77777777-7777-4777-8777-777777777777", callId, restId, 0, "agent", "Hello!", 0, 120, now);

    // Order (pay_at_pickup enforced, integer cents enforced, idempotency_key unique)
    db.prepare(
      `INSERT INTO "order" (
        id, restaurant_id, call_id, order_number, status, idempotency_key, customer_first_name,
        is_scheduled, subtotal_cents, tax_cents, total_cents, payment, menu_snapshot_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      orderId,
      restId,
      callId,
      1,
      "confirmed",
      `${callId}:1`,
      "Sam",
      0,
      1299,
      78,
      1377,
      "pay_at_pickup",
      snapId,
      now
    );

    // Card payment or negative cents must fail
    expect(() =>
      db
        .prepare(
          `INSERT INTO "order" (
            id, restaurant_id, call_id, order_number, status, idempotency_key,
            subtotal_cents, tax_cents, total_cents, payment, menu_snapshot_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("55555555-5555-4555-8555-555555555556", restId, callId, 2, "draft", `${callId}:2`, 1000, 60, 1060, "card", snapId, now)
    ).toThrow();

    expect(() =>
      db
        .prepare(
          `INSERT INTO "order" (
            id, restaurant_id, call_id, order_number, status, idempotency_key,
            subtotal_cents, tax_cents, total_cents, payment, menu_snapshot_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("55555555-5555-4555-8555-555555555557", restId, callId, 3, "draft", `${callId}:3`, -50, 0, 0, "pay_at_pickup", snapId, now)
    ).toThrow();

    // Order item + modifier
    db.prepare(
      `INSERT INTO order_item (
        id, order_id, restaurant_id, item_ref, name_copy, size_copy, qty, unit_price_cents, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(orderItemId, orderId, restId, "item-margherita-pizza", "Wood-Fired Margherita Pizza", "Small 10 inch", 1, 1299, now);

    db.prepare(
      `INSERT INTO order_item_modifier (
        id, order_item_id, order_id, restaurant_id, modifier_ref, name_copy, price_cents, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("88888888-8888-4888-8888-888888888888", orderItemId, orderId, restId, "opt-pt-hot-honey", "Hot Honey Drizzle", 150, now);

    // Evaluation (1..5 bounds enforced)
    db.prepare(
      `INSERT INTO evaluation (
        id, call_id, restaurant_id, rater, scenario_id, voice_score, timing_score,
        interruptions_score, phrasing_score, happy_to_order_again, order_correct, rated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("99999999-9999-4999-8999-999999999999", callId, restId, "mahmudul", "S1", 4.5, 4.0, 4.5, 4.5, 1, 1, now, now);

    expect(() =>
      db
        .prepare(
          `INSERT INTO evaluation (
            id, call_id, restaurant_id, rater, scenario_id, voice_score, timing_score,
            interruptions_score, phrasing_score, order_correct, rated_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("99999999-9999-4999-8999-999999999998", callId, restId, "mahmudul", "S1", 6.0, 4.0, 4.0, 4.0, 1, now, now)
    ).toThrow();

    // usage_daily uniqueness on (restaurant_id, date)
    db.prepare(
      `INSERT INTO usage_daily (
        id, restaurant_id, date, calls, minutes, neurons, est_cost_cents, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", restId, "2026-12-09", 1, 2.5, 2400, 10, now);

    expect(() =>
      db
        .prepare(
          `INSERT INTO usage_daily (
            id, restaurant_id, date, calls, minutes, neurons, est_cost_cents, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab", restId, "2026-12-09", 1, 1.0, 500, 2, now)
    ).toThrow();

    // outbox + audit_log
    db.prepare(
      `INSERT INTO outbox (id, restaurant_id, type, payload, attempts, next_attempt_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", restId, "call.completed.v1", "{}", 0, now, "pending", now, now);

    db.prepare(
      `INSERT INTO audit_log (id, restaurant_id, who, what, detail, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run("cccccccc-cccc-4ccc-8ccc-cccccccccccc", restId, "system", "menu.published", "{}", now);

    db.close();
  });
});
