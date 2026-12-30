import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveMenuItem } from "../src/ordering/order-engine.js";
import { searchMenu } from "../src/menu/menu-search.js";
import { buildGreetingText } from "../src/menu/spoken-format.js";
import { checkOpeningHours } from "../src/menu/hours.js";
import { DeterministicOrderEngine } from "../src/ordering/order-engine.js";
import { validateMenuSnapshot } from "../src/menu/validator.js";
import { buildStagingSeedPlan } from "../src/menu/loader.js";
import {
  findRestaurantConfig,
  loadRestaurantCatalogConfig,
} from "../src/menu/restaurant-config.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import type { Cart, Restaurant } from "../src/types/domain.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

async function loadMenu(path: string): Promise<MenuSnapshotV1> {
  return JSON.parse(await readFile(resolve(process.cwd(), path), "utf8")) as MenuSnapshotV1;
}

describe("multi-restaurant menu, order, and config isolation", () => {
  it("validates all three menus and allows the same item id in different restaurants", async () => {
    const cedar = await loadMenu("data/menus/test-restaurant-menu.v1.json");
    const kabab = await loadMenu("data/menus/kabab-hut-menu.v1.json");
    const desi = await loadMenu("data/menus/desi-wok-menu.v1.json");

    for (const menu of [cedar, kabab, desi]) {
      const result = validateMenuSnapshot(menu, { minItems: 50, maxItems: 100 });
      expect(result.valid).toBe(true);
    }

    expect(cedar.items.some((item) => item.id === "item-wings")).toBe(true);
    expect(kabab.items.some((item) => item.id === "item-wings")).toBe(true);

    const dup = structuredClone(kabab);
    dup.items[1]!.id = dup.items[0]!.id;
    expect(validateMenuSnapshot(dup).errors.some((e) => e.includes("Duplicate item id"))).toBe(true);
  });

  it("scopes item lookup, fuzzy matching, and suggestions to the picked restaurant", async () => {
    const cedar = await loadMenu("data/menus/test-restaurant-menu.v1.json");
    const kabab = await loadMenu("data/menus/kabab-hut-menu.v1.json");
    const desi = await loadMenu("data/menus/desi-wok-menu.v1.json");

    const kababNaan = resolveMenuItem(kabab, "naan");
    expect(kababNaan.kind === "matched" || kababNaan.kind === "ambiguous").toBe(true);
    if (kababNaan.kind === "matched") {
      expect(kababNaan.item.name.toLowerCase()).toContain("naan");
    }

    const cedarNaan = resolveMenuItem(cedar, "naan");
    expect(cedarNaan.kind).toBe("not_found");
    const desiNaan = resolveMenuItem(desi, "naan");
    expect(desiNaan.kind).toBe("not_found");

    const kababTikka = searchMenu(kabab, "chicken tikka");
    expect(kababTikka.some((hit) => hit.item.name.toLowerCase().includes("tikka"))).toBe(true);
    expect(searchMenu(cedar, "chicken tikka").every((hit) => !hit.item.name.toLowerCase().includes("tikka"))).toBe(true);
    expect(searchMenu(desi, "chicken tikka").every((hit) => !hit.item.name.toLowerCase().includes("tikka"))).toBe(true);

    const cedarWings = resolveMenuItem(cedar, "item-wings");
    const kababWings = resolveMenuItem(kabab, "item-wings");
    expect(cedarWings.kind).toBe("matched");
    expect(kababWings.kind).toBe("matched");
    if (cedarWings.kind === "matched" && kababWings.kind === "matched") {
      expect(cedarWings.item.name).not.toBe(kababWings.item.name);
    }
  });

  it("keys order numbers and recent-caller lookup by restaurant_id", async () => {
    const store = await SqliteCallStore.create();
    const catalog = await loadRestaurantCatalogConfig();
    const cedar = findRestaurantConfig(catalog, "11111111-1111-4111-8111-111111111111")!;
    const kabab = findRestaurantConfig(catalog, "33333333-3333-4333-8333-333333333333")!;

    const cedarRestaurant: Restaurant = {
      id: cedar.restaurantId,
      name: cedar.name,
      status: "test",
      timezone: cedar.timezone,
      taxRateBps: 600,
      prepMinutes: cedar.prepMinutes,
      hours: cedar.hours,
      holidayHours: null,
      transferE164: null,
      maxOrderCents: cedar.maxOrderCents,
      tapawayTenantId: null,
      tapawayLocationId: null,
      createdAt: "2026-12-09T12:00:00Z",
    };
    const kababRestaurant: Restaurant = {
      ...cedarRestaurant,
      id: kabab.restaurantId,
      name: kabab.name,
      prepMinutes: kabab.prepMinutes,
      hours: kabab.hours,
    };

    store.seedRestaurant(cedarRestaurant, {
      id: "pn-cedar",
      restaurantId: cedarRestaurant.id,
      e164: "+14105550111",
      provider: "twilio",
      providerSid: null,
      mode: "test",
      publishedE164: null,
      activeFrom: "2026-12-09T12:00:00Z",
      activeTo: null,
    });
    store.seedRestaurant(kababRestaurant, {
      id: "pn-kabab",
      restaurantId: kababRestaurant.id,
      e164: "+14105550112",
      provider: "twilio",
      providerSid: null,
      mode: "test",
      publishedE164: null,
      activeFrom: "2026-12-09T12:00:00Z",
      activeTo: null,
    });
    store.seedMenuSnapshot("snap-cedar", cedarRestaurant.id, 1, "a".repeat(64), 70, "2026-12-09T12:00:00Z");
    store.seedMenuSnapshot("snap-kabab", kababRestaurant.id, 1, "b".repeat(64), 92, "2026-12-09T12:00:00Z");

    const cedarFirst = await store.getNextDailyOrderNumber(cedarRestaurant.id, "2026-12-09");
    const cedarSecond = await store.getNextDailyOrderNumber(cedarRestaurant.id, "2026-12-09");
    const kababFirst = await store.getNextDailyOrderNumber(kababRestaurant.id, "2026-12-09");
    expect(cedarFirst).toBe(1);
    expect(cedarSecond).toBe(2);
    expect(kababFirst).toBe(1);

    const callerHash = "same-caller-hash";
    await store.upsertCallStart({
      id: "call-cedar",
      restaurantId: cedarRestaurant.id,
      phoneNumberId: "pn-cedar",
      provider: "twilio",
      providerCallId: "CA_CEDAR_ORDER",
      fromHash: callerHash,
      fromMasked: "+1***0199",
      forwardedFromMasked: null,
      startedAt: "2026-12-09T18:00:00Z",
      answeredAt: "2026-12-09T18:00:00Z",
      endedAt: null,
      durationS: null,
      outcome: null,
      transferReason: null,
      menuSnapshotId: "snap-cedar",
      sttModel: "flux",
      llmModel: "llm",
      ttsModel: "tts",
      voice: "helena",
      configVersion: "v0",
      latencyP50Ms: null,
      latencyP95Ms: null,
      bargeIns: 0,
      falseBargeIns: 0,
      neuronsUsed: 0,
      estCostMicrousd: 0,
      recordingR2Key: null,
      retentionUntil: null,
      evalConsent: false,
      createdAt: "2026-12-09T18:00:00Z",
    });
    await store.upsertCallStart({
      id: "call-kabab",
      restaurantId: kababRestaurant.id,
      phoneNumberId: "pn-kabab",
      provider: "twilio",
      providerCallId: "CA_KABAB_ORDER",
      fromHash: callerHash,
      fromMasked: "+1***0199",
      forwardedFromMasked: null,
      startedAt: "2026-12-09T18:05:00Z",
      answeredAt: "2026-12-09T18:05:00Z",
      endedAt: null,
      durationS: null,
      outcome: null,
      transferReason: null,
      menuSnapshotId: "snap-kabab",
      sttModel: "flux",
      llmModel: "llm",
      ttsModel: "tts",
      voice: "helena",
      configVersion: "v0",
      latencyP50Ms: null,
      latencyP95Ms: null,
      bargeIns: 0,
      falseBargeIns: 0,
      neuronsUsed: 0,
      estCostMicrousd: 0,
      recordingR2Key: null,
      retentionUntil: null,
      evalConsent: false,
      createdAt: "2026-12-09T18:05:00Z",
    });

    await store.saveOrderIdempotent({
      id: "order-cedar",
      restaurantId: cedarRestaurant.id,
      callId: "call-cedar",
      orderNumber: 1,
      status: "submitted",
      idempotencyKey: "idem-cedar",
      customerFirstName: "Alex",
      callbackHash: callerHash,
      pickupAt: "2026-12-09T18:30:00Z",
      isScheduled: false,
      subtotalCents: 1000,
      taxCents: 60,
      totalCents: 1060,
      payment: "pay_at_pickup",
      menuSnapshotId: "snap-cedar",
      readbackConfirmedAt: "2026-12-09T18:10:00Z",
      externalRef: "ticket-cedar",
      items: [],
      createdAt: "2026-12-09T18:10:00Z",
    });

    const cedarRecent = await store.findRecentSubmittedOrdersByCallerHash(
      cedarRestaurant.id,
      callerHash,
      "2026-12-09T00:00:00Z"
    );
    const kababRecent = await store.findRecentSubmittedOrdersByCallerHash(
      kababRestaurant.id,
      callerHash,
      "2026-12-09T00:00:00Z"
    );
    expect(cedarRecent.map((o) => o.id)).toEqual(["order-cedar"]);
    expect(kababRecent).toEqual([]);
    store.close();
  });

  it("uses each restaurant's greeting, hours, tax, and prep from that restaurant's config", async () => {
    const catalog = await loadRestaurantCatalogConfig();
    const kababCfg = findRestaurantConfig(catalog, "33333333-3333-4333-8333-333333333333")!;
    const desiCfg = findRestaurantConfig(catalog, "44444444-4444-4444-8444-444444444444")!;
    const cedarCfg = findRestaurantConfig(catalog, "11111111-1111-4111-8111-111111111111")!;

    expect(buildGreetingText(kababCfg.name)).toContain("Kabab Hut");
    expect(buildGreetingText(kababCfg.name)).toContain("This call may be recorded");
    expect(buildGreetingText(desiCfg.name)).toContain("Desi Wok");
    expect(buildGreetingText(cedarCfg.name)).not.toContain("Kabab Hut");

    const kababOpen = checkOpeningHours(
      kababCfg.hours,
      null,
      kababCfg.timezone,
      new Date("2026-12-30T17:00:00Z") // 12:00 ET Wednesday
    );
    expect(kababOpen.isOpenNow).toBe(true);

    const cedarMonday = checkOpeningHours(
      cedarCfg.hours,
      null,
      cedarCfg.timezone,
      new Date("2026-12-28T17:00:00Z") // Monday
    );
    expect(cedarMonday.isOpenNow).toBe(false);

    const desiLate = checkOpeningHours(
      desiCfg.hours,
      null,
      desiCfg.timezone,
      new Date("2026-12-30T04:30:00Z") // 23:30 ET Tuesday, Desi Wok pickup close 23:59
    );
    expect(desiLate.isOpenNow).toBe(true);

    const kababMenu = await loadMenu(kababCfg.menuFile);
    const desiMenu = await loadMenu(desiCfg.menuFile);
    const engine = new DeterministicOrderEngine();
    const kababCart: Cart = {
      restaurantId: kababCfg.restaurantId,
      menuSnapshotId: "snap-kabab",
      items: [
        {
          lineId: "l1",
          itemRef: kababMenu.items[0]!.id,
          nameCopy: kababMenu.items[0]!.name,
          sizeId: null,
          sizeCopy: null,
          qty: 1,
          unitPriceCents: kababMenu.items[0]!.priceCents ?? kababMenu.items[0]!.sizes?.[0]?.priceCents ?? 0,
          modifiers: [],
          note: null,
        },
      ],
      customerFirstName: "Alex",
      pickupAt: null,
      isScheduled: false,
    };
    const quote600 = engine.quote(kababCart, kababMenu, 600);
    const quote0 = engine.quote(kababCart, kababMenu, 0);
    expect(quote600.taxCents).toBeGreaterThan(quote0.taxCents);
    expect(kababCfg.prepMinutes).toBe(45);
    expect(desiCfg.prepMinutes).toBe(35);
    expect(kababCfg.prepMinutes).not.toBe(cedarCfg.prepMinutes);

    const kababPlan = await buildStagingSeedPlan({
      menu: kababMenu,
      validatedBy: "ci-test",
      timezone: kababCfg.timezone,
      prepMinutes: kababCfg.prepMinutes,
      hours: kababCfg.hours,
      restaurantName: kababCfg.name,
      nowIso: "2026-12-30T00:00:00Z",
    });
    expect(kababPlan.restaurant.hours).toEqual(kababCfg.hours);
    expect(kababPlan.restaurant.prepMinutes).toBe(45);
    expect(JSON.stringify(kababPlan.restaurant.hours)).not.toContain("22:30");
    expect(desiMenu.restaurantId).toBe(desiCfg.restaurantId);
  });
});
