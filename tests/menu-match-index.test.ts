import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMenuMatchIndex,
  getMenuMatchIndex,
  isBlockedPhoneticPair,
  metaphoneToken,
  rankMenuQuery,
} from "../src/menu/menu-match-index.js";
import { searchMenu } from "../src/menu/menu-search.js";
import { resolveMenuItem } from "../src/ordering/order-engine.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

async function loadMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

describe("menu-generated phonetic index", () => {
  it("builds aliases from the menu once and keeps smash apart from mashed", async () => {
    const menu = await loadMenu();
    const first = getMenuMatchIndex(menu);
    const second = getMenuMatchIndex(menu);
    expect(second).toBe(first);
    expect(first.entries).toHaveLength(menu.items.length);
    expect(buildMenuMatchIndex(menu).restaurantId).toBe(menu.restaurantId);

    const smokehouse = first.entries.find((entry) => entry.item.name === "Smokehouse BBQ Bacon Burger");
    expect(smokehouse?.aliases.some((alias) => alias.includes("barbecue"))).toBe(true);
    expect(metaphoneToken("bbq")).toBe(metaphoneToken("barbecue"));
    expect(metaphoneToken("smash")[0]).not.toBe(metaphoneToken("mashed")[0]);
    expect(isBlockedPhoneticPair("smashed", "mashed")).toBe(true);
    expect(isBlockedPhoneticPair("smash", "smashed")).toBe(false);
  });

  it("resolves spoken variants and asks when scores are close", async () => {
    const menu = await loadMenu();

    const barbecue = resolveMenuItem(menu, "barbecue burger");
    expect(barbecue.kind).toBe("matched");
    if (barbecue.kind === "matched") expect(barbecue.item.name).toBe("Smokehouse BBQ Bacon Burger");

    const slash = resolveMenuItem(menu, "double slash burger");
    expect(slash.kind).toBe("matched");
    if (slash.kind === "matched") expect(slash.item.name).toBe("Double Smash Burger");

    const melt = resolveMenuItem(menu, "three cheese soda melt");
    expect(melt.kind).toBe("matched");
    if (melt.kind === "matched") expect(melt.item.name).toBe("Three-Cheese Sourdough Melt");

    const burger = resolveMenuItem(menu, "I want a burger");
    expect(burger.kind).toBe("ambiguous");
    if (burger.kind === "ambiguous") {
      expect(burger.candidates.length).toBeGreaterThanOrEqual(2);
      expect(burger.candidates.every((item) => /burger/i.test(item.name))).toBe(true);
    }

    const buffalo = resolveMenuItem(menu, "classy buffalo");
    expect(buffalo.kind).toBe("ambiguous");
    if (buffalo.kind === "ambiguous") {
      expect(buffalo.candidates.some((item) => item.name.includes("Buffalo"))).toBe(true);
    }

    const smashed = searchMenu(menu, "smashed burger", 6);
    expect(smashed[0]?.item.name).toBe("Double Smash Burger");
    expect(smashed.map((hit) => hit.item.name)).not.toContain("Roasted Garlic Mashed Potatoes");

    const ranked = rankMenuQuery(menu, "mashed potatoes");
    expect(ranked[0]?.item.name).toBe("Roasted Garlic Mashed Potatoes");
    expect(ranked.map((hit) => hit.item.name)).not.toContain("Double Smash Burger");
  });
});
