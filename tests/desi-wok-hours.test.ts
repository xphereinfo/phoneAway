import { describe, expect, it } from "vitest";
import { checkOpeningHours } from "../src/menu/hours.js";
import {
  findRestaurantConfig,
  loadRestaurantCatalogConfig,
} from "../src/menu/restaurant-config.js";
import type { WeeklyHours } from "../src/types/domain.js";

const CEDAR_HOURS: WeeklyHours = {
  sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
  mon: [],
  tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
};

const KABAB_HOURS: WeeklyHours = {
  sun: [{ open: "11:00", close: "21:30" }],
  mon: [{ open: "11:00", close: "21:00" }],
  tue: [{ open: "11:00", close: "21:00" }],
  wed: [{ open: "11:00", close: "21:00" }],
  thu: [{ open: "11:00", close: "21:00" }],
  fri: [{ open: "11:00", close: "21:30" }],
  sat: [{ open: "11:00", close: "21:30" }],
};

describe("Desi Wok posted business hours", () => {
  it("stays open through midnight into Saturday/Sunday early morning with no 23:59 gap", async () => {
    const catalog = await loadRestaurantCatalogConfig();
    const desi = findRestaurantConfig(catalog, "44444444-4444-4444-8444-444444444444")!;
    const cedar = findRestaurantConfig(catalog, "11111111-1111-4111-8111-111111111111")!;
    const kabab = findRestaurantConfig(catalog, "33333333-3333-4333-8333-333333333333")!;

    expect(cedar.hours).toEqual(CEDAR_HOURS);
    expect(kabab.hours).toEqual(KABAB_HOURS);

    const openAt = (iso: string) =>
      checkOpeningHours(desi.hours, null, desi.timezone, new Date(iso)).isOpenNow;

    // 2027-01-01 is Friday in America/New_York (EST, UTC-5).
    expect(openAt("2027-01-02T04:59:00Z")).toBe(true); // Friday 23:59 ET
    expect(openAt("2027-01-02T05:30:00Z")).toBe(true); // Saturday 00:30 ET
    expect(openAt("2027-01-02T06:59:00Z")).toBe(true); // Saturday 01:59 ET
    expect(openAt("2027-01-02T07:00:00Z")).toBe(false); // Saturday 02:00 ET
    expect(openAt("2027-01-03T19:00:00Z")).toBe(false); // Sunday 14:00 ET
  });
});
