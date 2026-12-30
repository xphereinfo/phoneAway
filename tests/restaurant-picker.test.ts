import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildPickerPrompt,
  matchPickerInput,
} from "../src/picker/restaurant-picker.js";
import type { PickerGroup } from "../src/types/domain.js";
import type { RestaurantCatalogConfig } from "../src/menu/restaurant-config.js";

async function loadPickerGroup(): Promise<PickerGroup> {
  const raw = await readFile(resolve(process.cwd(), "data/restaurants.json"), "utf8");
  const catalog = JSON.parse(raw) as RestaurantCatalogConfig;
  const group = catalog.pickerGroups[0]!;
  return {
    id: group.id,
    name: group.name,
    options: group.options.map((option, index) => {
      const restaurant = catalog.restaurants.find((r) => r.restaurantId === option.restaurantId)!;
      return {
        id: `opt-${option.digit}`,
        pickerGroupId: group.id,
        restaurantId: restaurant.restaurantId,
        digit: option.digit,
        spokenName: restaurant.spokenName,
        aliases: restaurant.aliases,
        sortOrder: index + 1,
      };
    }),
  };
}

describe("restaurant picker matching and prompt", () => {
  it("builds picker options from config rather than hard-coded restaurant names", async () => {
    const group = await loadPickerGroup();
    const prompt = buildPickerPrompt(group);
    expect(prompt).toContain("Press 1 for Cedar Spice Kitchen");
    expect(prompt).toContain("2 for Kabab Hut");
    expect(prompt).toContain("or 3 for Desi Wok");

    const extra: PickerGroup = {
      ...group,
      options: [
        ...group.options,
        {
          id: "opt-4",
          pickerGroupId: group.id,
          restaurantId: "99999999-9999-4999-8999-999999999999",
          digit: "4",
          spokenName: "Harbor Grill",
          aliases: ["harbor grill"],
          sortOrder: 4,
        },
      ],
    };
    expect(buildPickerPrompt(extra)).toContain("4 for Harbor Grill");
  });

  it("accepts DTMF digits, spoken numbers, and restaurant names", async () => {
    const group = await loadPickerGroup();
    expect(matchPickerInput(group, "2", null)).toMatchObject({
      kind: "matched",
      option: { restaurantId: "33333333-3333-4333-8333-333333333333" },
    });
    expect(matchPickerInput(group, null, "two")).toMatchObject({
      kind: "matched",
      option: { digit: "2" },
    });
    expect(matchPickerInput(group, null, "Kabab Hut")).toMatchObject({
      kind: "matched",
      option: { digit: "2" },
    });
    expect(matchPickerInput(group, null, "Desi Wok")).toMatchObject({
      kind: "matched",
      option: { digit: "3" },
    });
    expect(matchPickerInput(group, "9", null)).toEqual({ kind: "invalid" });
    expect(matchPickerInput(group, null, null)).toEqual({ kind: "empty" });
  });
});
