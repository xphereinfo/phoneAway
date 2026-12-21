import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { buildStagingSeedPlan } from "../src/menu/loader.js";
import { verifyReviewerAccess } from "../src/security/reviewer-access.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  const raw = await readFile(
    resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"),
    "utf8"
  );
  return JSON.parse(raw) as MenuSnapshotV1;
}

describe("Staging wiring: menu loader, D1 seed SQL, and Cloudflare Access guard", () => {
  it("generates idempotent D1 seed SQL that applies cleanly and keeps older menu versions for audit", async () => {
    const menuV1 = await loadTestMenu();
    const planV1 = await buildStagingSeedPlan({
      menu: menuV1,
      validatedBy: "ci-test",
      transferE164: "+14105550999",
      twilioNumberE164: "+14105550100",
      nowIso: "2026-12-09T18:00:00Z",
    });

    expect(planV1.itemCount).toBe(70);
    expect(planV1.kvMenuKey).toBe(`${menuV1.restaurantId}:menu:active`);
    expect(planV1.kvNumberKey).toBe("num:+14105550100");
    expect(planV1.r2Key).toBe(`${menuV1.restaurantId}/menus/v1.json`);

    // Apply real migration + generated seed SQL to SQLite
    const db = new DatabaseSync(":memory:");
    const migrationSql = await readFile(
      resolve(process.cwd(), "migrations/0001_initial_schema.sql"),
      "utf8"
    );
    db.exec(migrationSql);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(planV1.d1Sql);

    // Re-running v1 seed SQL must be idempotent
    db.exec(planV1.d1Sql);

    // Seed v2 snapshot -> v1 stays in DB for audit with is_active=0, v2 has is_active=1
    const menuV2 = structuredClone(menuV1);
    menuV2.version = 2;
    const planV2 = await buildStagingSeedPlan({
      menu: menuV2,
      validatedBy: "ci-test",
      nowIso: "2026-12-10T18:00:00Z",
    });
    db.exec(planV2.d1Sql);

    const snapshots = db
      .prepare(
        `SELECT version, is_active FROM menu_snapshot WHERE restaurant_id = ? ORDER BY version`
      )
      .all(menuV1.restaurantId) as Array<{ version: number; is_active: number }>;

    expect(snapshots).toEqual([
      { version: 1, is_active: 0 },
      { version: 2, is_active: 1 },
    ]);

    const phone = db
      .prepare(`SELECT e164, mode FROM phone_number WHERE restaurant_id = ? AND active_to IS NULL`)
      .get(menuV1.restaurantId) as { e164: string; mode: string };
    expect(phone).toEqual({ e164: "+14105550100", mode: "test" });

    db.close();
  });

  it("rejects invalid E.164 phone numbers in seed options", async () => {
    const menu = await loadTestMenu();
    await expect(
      buildStagingSeedPlan({
        menu,
        validatedBy: "ci-test",
        twilioNumberE164: "410-555-0100",
      })
    ).rejects.toThrow("Invalid twilioNumberE164");
  });

  it("enforces Cloudflare Access headers on /tickets routes when REQUIRE_CLOUDFLARE_ACCESS=true", async () => {
    const noHeader = await verifyReviewerAccess(new Request("https://example.com/tickets"), {
      requireCloudflareAccess: true,
    });
    expect(noHeader.allowed).toBe(false);

    const validJwt = await verifyReviewerAccess(
      new Request("https://example.com/tickets", {
        headers: {
          "Cf-Access-Jwt-Assertion": "hdr.payload.sig",
          "Cf-Access-Authenticated-User-Email": "mahmudul@xphereinfo.com",
        },
      }),
      {
        requireCloudflareAccess: true,
        allowedEmailSuffix: "@xphereinfo.com",
        accessAud: "test-aud",
        verifyJwt: async () => ({ ok: true, email: "mahmudul@xphereinfo.com" }),
      }
    );
    expect(validJwt.allowed).toBe(true);

    // End-to-end router check on /tickets (both ADMIN_TOKEN and optional Cloudflare Access)
    const store = await SqliteCallStore.create();
    const adminToken = "staging-cf-access-test-token";
    const routerDeps = {
      telephony: new TwilioTelephonyAdapter(),
      store,
      config: parseRuntimeConfig({
        REQUIRE_CLOUDFLARE_ACCESS: "true",
        CF_ACCESS_ALLOWED_EMAIL_SUFFIX: "@xphereinfo.com",
        CF_ACCESS_AUD: "test-aud",
      }),
      streamTokenSecret: "test-secret",
      callerHashSalt: "test-salt",
      adminToken,
      verifyAccessJwt: async () => ({
        ok: true,
        email: "stranger@other.com",
      }),
      forwardToCallSession: async () => new Response("ok"),
    };

    const unauth = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/tickets?restaurantId=123"),
      routerDeps
    );
    expect(unauth.status).toBe(401);

    const wrongDomain = await handleWorkerFetch(
      new Request("https://phoneaway-staging.example.workers.dev/tickets?restaurantId=123", {
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Cf-Access-Jwt-Assertion": "hdr.payload.sig",
          "Cf-Access-Authenticated-User-Email": "stranger@other.com",
        },
      }),
      routerDeps
    );
    expect(wrongDomain.status).toBe(401);

    store.close();
  });

  it("applies seeds/staging-seed.sql cleanly after migrations with empty transfer and Twilio numbers", async () => {
    const { computeMenuChecksum } = await import("../src/menu/validator.js");
    const menu = await loadTestMenu();
    const expectedChecksum = await computeMenuChecksum(menu);

    const db = new DatabaseSync(":memory:");
    db.exec(await readFile(resolve(process.cwd(), "migrations/0001_initial_schema.sql"), "utf8"));
    db.exec("PRAGMA foreign_keys = ON;");

    const seedSql = await readFile(resolve(process.cwd(), "seeds/staging-seed.sql"), "utf8");
    db.exec(seedSql);
    // Idempotent when re-run
    db.exec(seedSql);

    const restaurant = db
      .prepare("SELECT id, name, status, transfer_e164 FROM restaurant WHERE id = ?")
      .get(menu.restaurantId) as { id: string; name: string; status: string; transfer_e164: string | null };
    expect(restaurant).toEqual({
      id: menu.restaurantId,
      name: "Cedar & Spice Kitchen",
      status: "test",
      transfer_e164: null,
    });

    // No invented Twilio number!
    const phoneCount = (db.prepare("SELECT COUNT(*) AS cnt FROM phone_number").get() as { cnt: number }).cnt;
    expect(phoneCount).toBe(0);

    const snap = db
      .prepare("SELECT version, item_count, checksum, is_active FROM menu_snapshot WHERE restaurant_id = ?")
      .get(menu.restaurantId) as { version: number; item_count: number; checksum: string; is_active: number };
    expect(snap).toEqual({
      version: 1,
      item_count: 70,
      checksum: expectedChecksum,
      is_active: 1,
    });

    db.close();
  });
});
