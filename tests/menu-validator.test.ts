import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computeMenuChecksum, validateMenuSnapshot } from "../src/menu/validator.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  const path = resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json");
  const text = await readFile(path, "utf8");
  return JSON.parse(text) as MenuSnapshotV1;
}

describe("menu.v1 snapshot validation (Phase 0)", () => {
  it("validates the sample test restaurant menu snapshot with 50 to 100 items", async () => {
    const menu = await loadTestMenu();
    const result = validateMenuSnapshot(menu, { minItems: 50, maxItems: 100 });

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.summary.itemCount).toBeGreaterThanOrEqual(50);
    expect(result.summary.itemCount).toBeLessThanOrEqual(100);
    expect(result.summary.itemsWithSizes).toBeGreaterThan(0);
    expect(result.summary.itemsWithModifiers).toBeGreaterThan(0);
    expect(result.summary.unavailableOr86Count).toBeGreaterThan(0);

    const checksum = await computeMenuChecksum(menu);
    expect(checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects missing prices or items with both priceCents and sizes", async () => {
    const menu = await loadTestMenu();
    const brokenMissing = structuredClone(menu);
    delete brokenMissing.items[2]!.priceCents;
    const resMissing = validateMenuSnapshot(brokenMissing);
    expect(resMissing.valid).toBe(false);
    expect(resMissing.errors.some((e) => e.includes("must define either priceCents or sizes"))).toBe(true);

    const brokenBoth = structuredClone(menu);
    brokenBoth.items[0]!.priceCents = 999; // already has sizes
    const resBoth = validateMenuSnapshot(brokenBoth);
    expect(resBoth.valid).toBe(false);
    expect(resBoth.errors.some((e) => e.includes("cannot define both priceCents and sizes"))).toBe(true);
  });

  it("rejects non-integer or negative prices (money must be integer cents)", async () => {
    const menu = await loadTestMenu();
    const floatPrice = structuredClone(menu);
    floatPrice.items[2]!.priceCents = 13.99;
    expect(validateMenuSnapshot(floatPrice).valid).toBe(false);

    const negPrice = structuredClone(menu);
    negPrice.items[2]!.priceCents = -100;
    expect(validateMenuSnapshot(negPrice).valid).toBe(false);
  });

  it("rejects duplicate item names (case-insensitive) and duplicate IDs", async () => {
    const menu = await loadTestMenu();
    const dupName = structuredClone(menu);
    dupName.items[3]!.name = dupName.items[2]!.name.toUpperCase();
    const res = validateMenuSnapshot(dupName);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("Duplicate item name"))).toBe(true);

    const dupId = structuredClone(menu);
    dupId.items[3]!.id = dupId.items[2]!.id;
    const resId = validateMenuSnapshot(dupId);
    expect(resId.valid).toBe(false);
    expect(resId.errors.some((e) => e.includes("Duplicate item id"))).toBe(true);
  });

  it("rejects empty or unsatisfiable required modifier groups", async () => {
    const menu = await loadTestMenu();
    const brokenGroup = structuredClone(menu);
    const reqGroup = brokenGroup.modifierGroups.find((g) => g.min > 0)!;
    for (const opt of reqGroup.options) {
      opt.is86 = true;
    }
    const res = validateMenuSnapshot(brokenGroup);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("Required modifier group"))).toBe(true);
  });

  it("rejects invalid min/max, invalid defaultOptionIds, and dangling references", async () => {
    const menu = await loadTestMenu();
    const broken = structuredClone(menu);
    broken.modifierGroups[0]!.min = 3;
    broken.modifierGroups[0]!.max = 1;
    broken.modifierGroups[0]!.defaultOptionIds = ["nonexistent-opt"];
    broken.items[2]!.categoryId = "cat-does-not-exist";
    broken.items[2]!.modifierGroupIds = ["mg-does-not-exist"];

    const res = validateMenuSnapshot(broken);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("max must be an integer >= min"))).toBe(true);
    expect(res.errors.some((e) => e.includes("defaultOptionId"))).toBe(true);
    expect(res.errors.some((e) => e.includes("unknown categoryId"))).toBe(true);
    expect(res.errors.some((e) => e.includes("unknown modifierGroupId"))).toBe(true);
  });

  it("enforces UTC ISO-8601 publishedAt and menu.v1 schema", async () => {
    const menu = await loadTestMenu();
    const badMeta = structuredClone(menu) as unknown as Record<string, unknown>;
    badMeta.schema = "menu.v2";
    badMeta.publishedAt = "2026-12-09 12:00:00";

    const res = validateMenuSnapshot(badMeta);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("Invalid schema"))).toBe(true);
    expect(res.errors.some((e) => e.includes("publishedAt"))).toBe(true);
  });
});
