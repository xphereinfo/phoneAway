import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeImmediatePickupTime,
  getNextOpeningWindows,
  validateScheduledPickupTime,
} from "../src/menu/hours.js";
import {
  DeterministicOrderEngine,
  resolveMenuItem,
} from "../src/ordering/order-engine.js";
import { buildReadbackScript, computeCartFingerprint } from "../src/ordering/readback.js";
import type { Cart, WeeklyHours } from "../src/types/domain.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  const raw = await readFile(
    resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"),
    "utf8"
  );
  return JSON.parse(raw) as MenuSnapshotV1;
}

const SAMPLE_HOURS: WeeklyHours = {
  sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
  mon: [],
  tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
};

describe("DeterministicOrderEngine (Phase 2 — PA-006, Section 9)", () => {
  it("resolves exact items, nicknames, typos, and rejects unknown items without inventing", async () => {
    const menu = await loadTestMenu();

    const byNick = resolveMenuItem(menu, "philly");
    expect(byNick.kind).toBe("matched");
    if (byNick.kind === "matched") {
      expect(byNick.item.id).toBe("item-philly-cheesesteak");
    }

    const byTypo = resolveMenuItem(menu, "margarita");
    expect(byTypo.kind).toBe("matched");
    if (byTypo.kind === "matched") {
      expect(byTypo.item.id).toBe("item-margherita-pizza");
    }

    const notFound = resolveMenuItem(menu, "dragon sushi roll");
    expect(notFound.kind).toBe("not_found");
  });

  it("blocks 86'd items and returns available alternatives from the same category (S5)", async () => {
    const menu = await loadTestMenu();
    const engine = new DeterministicOrderEngine();

    const res = engine.buildValidatedCartItem({ itemQuery: "crab dip" }, menu);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("UNAVAILABLE_86");
    expect(res.alternatives?.length).toBeGreaterThan(0);
    expect(res.alternatives?.every((a) => a.id !== "item-crab-dip")).toBe(true);
  });

  it("enforces required sizes, required modifiers, max modifiers, extra prices, and notes rules", async () => {
    const menu = await loadTestMenu();
    const engine = new DeterministicOrderEngine();

    // Size required for pizzas
    const noSize = engine.buildValidatedCartItem({ itemQuery: "margherita pizza" }, menu);
    expect(noSize.ok).toBe(false);
    expect(noSize.code).toBe("SIZE_REQUIRED");
    expect(noSize.availableSizes?.length).toBe(3);

    // Valid sized pizza with paid extra modifier
    const okPizza = engine.buildValidatedCartItem(
      {
        itemQuery: "margherita pizza",
        sizeQuery: "large",
        modifiers: [{ optionQuery: "hot honey" }],
      },
      menu
    );
    expect(okPizza.ok).toBe(true);
    expect(okPizza.item?.unitPriceCents).toBe(1999);
    expect(okPizza.item?.modifiers[0]?.priceCents).toBe(150);

    // Required modifier missing (wings require Wing Sauce min=1, max=2)
    const missingSauce = engine.buildValidatedCartItem(
      { itemQuery: "crispy chicken wings", sizeQuery: "12 piece" },
      menu
    );
    expect(missingSauce.ok).toBe(false);
    expect(missingSauce.code).toBe("MISSING_REQUIRED_MODIFIER");
    expect(missingSauce.missingGroup?.id).toBe("mg-wing-sauce");

    // Exceeding modifier max (3 sauces > max 2)
    const tooManySauces = engine.buildValidatedCartItem(
      {
        itemQuery: "crispy chicken wings",
        sizeQuery: "12 piece",
        modifiers: [
          { optionQuery: "buffalo" },
          { optionQuery: "honey bbq" },
          { optionQuery: "garlic parmesan" },
        ],
      },
      menu
    );
    expect(tooManySauces.ok).toBe(false);
    expect(tooManySauces.code).toBe("MODIFIER_MAX_EXCEEDED");

    // Notes not allowed on bottled drinks (`allowNotes: false`)
    const badNote = engine.buildValidatedCartItem(
      { itemQuery: "cane sugar cola", note: "extra warm" },
      menu
    );
    expect(badNote.ok).toBe(false);
    expect(badNote.code).toBe("NOTES_NOT_ALLOWED");
  });

  it("requires confirmation for large quantities (> 5) and enforces maxOrderCents", async () => {
    const menu = await loadTestMenu();
    const engine = new DeterministicOrderEngine();

    const unconfirmed = engine.buildValidatedCartItem(
      { itemQuery: "margherita pizza", sizeQuery: "large", qty: 15 },
      menu
    );
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.code).toBe("CONFIRM_LARGE_QUANTITY");

    const confirmed = engine.buildValidatedCartItem(
      { itemQuery: "margherita pizza", sizeQuery: "large", qty: 15, confirmedLargeQty: true },
      menu
    );
    expect(confirmed.ok).toBe(true);

    const cart: Cart = {
      restaurantId: menu.restaurantId,
      menuSnapshotId: "snap-1",
      items: [confirmed.item!],
      customerFirstName: "Sam",
      pickupAt: "2026-12-09T18:20:00Z",
      isScheduled: false,
    };
    const limitCheck = engine.checkOrderLimits(cart, menu, 600, 25000);
    expect(limitCheck.ok).toBe(false);
  });

  it("computes exact integer-cent totals, builds spoken read-back, and invalidates fingerprint on edits", async () => {
    const menu = await loadTestMenu();
    const engine = new DeterministicOrderEngine();

    const pizza = engine.buildValidatedCartItem(
      {
        itemQuery: "margherita pizza",
        sizeQuery: "small",
        modifiers: [{ optionQuery: "hot honey" }],
      },
      menu
    ).item!;
    const cola = engine.buildValidatedCartItem({ itemQuery: "cane sugar cola", qty: 2 }, menu).item!;

    const cart: Cart = {
      restaurantId: menu.restaurantId,
      menuSnapshotId: "snap-1",
      items: [pizza, cola],
      customerFirstName: "Alex",
      pickupAt: "2026-12-09T18:20:00Z",
      isScheduled: false,
    };

    // Pizza 1299 + 150 = 1449; 2 x Cola 349 = 698; Subtotal = 2147; Tax 6% = round(128.82) = 129; Total = 2276
    const quote = engine.quote(cart, menu, 600);
    expect(quote.subtotalCents).toBe(2147);
    expect(quote.taxCents).toBe(129);
    expect(quote.totalCents).toBe(2276);
    expect(quote.itemCount).toBe(3);

    const rb1 = buildReadbackScript(
      cart,
      quote,
      { name: "Cedar & Spice Kitchen", prepMinutes: 20 },
      "about 20 minutes, around 1:20 PM"
    );
    expect(rb1.script).toContain("twenty-one forty-seven");
    expect(rb1.script).toContain("one twenty-nine");
    expect(rb1.script).toContain("twenty-two seventy-six");
    expect(rb1.script).toContain("pay at pickup");

    // Mutate cart -> fingerprint changes, invalidating prior read-back
    const fpBefore = computeCartFingerprint(cart);
    cart.items[1]!.qty = 1;
    const fpAfter = computeCartFingerprint(cart);
    expect(fpAfter).not.toBe(fpBefore);
  });
});

describe("Opening hours and scheduled orders when closed (D7, S6)", () => {
  it("offers next opening window when closed on Monday and validates Tuesday scheduled pickup", () => {
    // Monday 2026-12-07 18:00 UTC = 13:00 America/New_York (closed all day Monday)
    const monNow = new Date("2026-12-07T18:00:00Z");

    const imm = computeImmediatePickupTime(SAMPLE_HOURS, null, "America/New_York", 20, monNow);
    expect(imm.valid).toBe(false);
    expect(imm.isScheduled).toBe(true);
    expect(imm.nextOpeningSpoken).toContain("tomorrow from 11 AM to 9:30 PM");

    const nextWindows = getNextOpeningWindows(SAMPLE_HOURS, null, "America/New_York", monNow, 3);
    expect(nextWindows[0]?.localDate).toBe("2026-12-08");
    expect(nextWindows[0]?.dayOfWeek).toBe("tue");

    // Invalid: Monday at 17:00 (still closed)
    const badMon = validateScheduledPickupTime(
      SAMPLE_HOURS,
      null,
      "America/New_York",
      20,
      { localDate: "2026-12-07", localTime: "17:00" },
      monNow
    );
    expect(badMon.valid).toBe(false);

    // Valid: Tuesday 12:30 PM local -> 17:30 UTC (EST = UTC-5)
    const okTue = validateScheduledPickupTime(
      SAMPLE_HOURS,
      null,
      "America/New_York",
      20,
      { localDate: "2026-12-08", localTime: "12:30" },
      monNow
    );
    expect(okTue.valid).toBe(true);
    expect(okTue.isScheduled).toBe(true);
    expect(okTue.pickupAtUtc).toBe("2026-12-08T17:30:00.000Z");
    expect(okTue.spokenPickupTime).toBe("tomorrow at 12:30 PM");

    // Invalid: Tuesday 21:20 (past 15-min cutoff before 21:30)
    const pastCutoff = validateScheduledPickupTime(
      SAMPLE_HOURS,
      null,
      "America/New_York",
      20,
      { localDate: "2026-12-08", localTime: "21:20" },
      monNow
    );
    expect(pastCutoff.valid).toBe(false);
  });
});
