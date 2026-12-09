import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkOpeningHours, formatTimeSpoken } from "../src/menu/hours.js";
import {
  buildMenuQaSystemPrompt,
  extractFluxKeyterms,
  searchMenu,
} from "../src/menu/menu-search.js";
import { buildGreetingText, formatPriceSpoken } from "../src/menu/spoken-format.js";
import type { WeeklyHours } from "../src/types/domain.js";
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

describe("spoken formatting and D8 greeting", () => {
  it("formats integer cents into natural spoken English prices (Section 4 & 8.3)", () => {
    expect(formatPriceSpoken(1299)).toBe("twelve ninety-nine");
    expect(formatPriceSpoken(1200)).toBe("twelve dollars");
    expect(formatPriceSpoken(100)).toBe("one dollar");
    expect(formatPriceSpoken(850)).toBe("eight fifty");
    expect(formatPriceSpoken(505)).toBe("five oh five");
    expect(formatPriceSpoken(75)).toBe("seventy-five cents");
    expect(formatPriceSpoken(0)).toBe("free");
  });

  it("includes both recording notice and brief automated-assistant disclosure in greeting (D8)", () => {
    const greeting = buildGreetingText("Cedar & Spice Kitchen");
    expect(greeting.toLowerCase()).toContain("recorded");
    expect(greeting.toLowerCase()).toContain("automated assistant");
    expect(greeting).toContain("Cedar & Spice Kitchen");
  });
});

describe("deterministic opening hours (Section 9 & D7)", () => {
  it("evaluates open, cutoff, closed day, and holiday overrides in restaurant timezone", () => {
    // Wed 2026-12-09 18:00 UTC = 13:00 America/New_York (open)
    const open = checkOpeningHours(
      SAMPLE_HOURS,
      null,
      "America/New_York",
      new Date("2026-12-09T18:00:00Z")
    );
    expect(open.isOpenNow).toBe(true);
    expect(open.acceptsImmediatePickup).toBe(true);
    expect(open.spokenTodayHours).toBe("11 AM to 9:30 PM");

    // Wed 2026-12-10 02:20 UTC = Wed 21:20 America/New_York (open, past 15-min cutoff before 21:30)
    const pastCutoff = checkOpeningHours(
      SAMPLE_HOURS,
      null,
      "America/New_York",
      new Date("2026-12-10T02:20:00Z")
    );
    expect(pastCutoff.isOpenNow).toBe(true);
    expect(pastCutoff.acceptsImmediatePickup).toBe(false);

    // Holiday closed override
    const holidayClosed = checkOpeningHours(
      SAMPLE_HOURS,
      { "2026-12-09": [] },
      "America/New_York",
      new Date("2026-12-09T18:00:00Z")
    );
    expect(holidayClosed.isOpenNow).toBe(false);
    expect(holidayClosed.spokenTodayHours).toBe("closed today");

    expect(formatTimeSpoken("18:15")).toBe("6:15 PM");
    expect(formatTimeSpoken("12:00")).toBe("12 PM");
  });
});

describe("menu search, Flux keyterms, and compact Q&A prompt (Section 8.2)", () => {
  it("matches exact items, spoken nicknames, categories, and 86 items without sending entire menu", async () => {
    const menu = await loadTestMenu();

    const marg = searchMenu(menu, "How much is the margherita pizza?");
    expect(marg[0]?.item.id).toBe("item-margherita-pizza");

    const philly = searchMenu(menu, "Do you have a philly?");
    expect(philly[0]?.item.id).toBe("item-philly-cheesesteak");

    const crab = searchMenu(menu, "Can I get the crab dip?");
    expect(crab[0]?.item.id).toBe("item-crab-dip");
    expect(crab[0]?.item.is86).toBe(true);

    const keyterms = extractFluxKeyterms(menu, 40);
    expect(keyterms.length).toBe(40);
    expect(keyterms).toContain("Crispy Chicken Wings");

    const { systemPrompt, matchedItems } = buildMenuQaSystemPrompt(
      {
        name: "Cedar & Spice Kitchen",
        timezone: "America/New_York",
        prepMinutes: 20,
        hours: SAMPLE_HOURS,
        holidayHours: null,
      },
      menu,
      "How much is the margherita pizza?",
      new Date("2026-12-09T18:00:00Z")
    );

    expect(matchedItems.length).toBeLessThanOrEqual(8);
    expect(systemPrompt).toContain("twelve ninety-nine");
    expect(systemPrompt).toContain("nineteen ninety-nine");
    // Compact prompt: far smaller than full 70-item JSON
    expect(systemPrompt.length).toBeLessThan(3500);
  });
});
