import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteCatalogSource } from "../src/adapters/sqlite-catalog-source.js";
import {
  computeTwilioSignature,
  TwilioTelephonyAdapter,
} from "../src/adapters/twilio-telephony.js";
import type { RestaurantCatalogConfig } from "../src/menu/restaurant-config.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { Restaurant, WeeklyHours } from "../src/types/domain.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

const TEST_AUTH_TOKEN = "test-webhook-auth-token";
const TEST_STREAM_SECRET = "test-stream-signing-secret";
const PICKER_NUMBER = "+14105550100";
const DIRECT_NUMBER = "+14105550111";

async function signedTwilioPost(url: string, params: Record<string, string>): Promise<Request> {
  const sig = await computeTwilioSignature(url, params, TEST_AUTH_TOKEN);
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Twilio-Signature": sig,
    },
    body: new URLSearchParams(params).toString(),
  });
}

function restaurantFromConfig(
  entry: RestaurantCatalogConfig["restaurants"][number],
  taxRateBps: number
): Restaurant {
  return {
    id: entry.restaurantId,
    name: entry.name,
    status: "test",
    timezone: entry.timezone,
    taxRateBps,
    prepMinutes: entry.prepMinutes,
    hours: entry.hours as WeeklyHours,
    holidayHours: null,
    transferE164: null,
    maxOrderCents: entry.maxOrderCents,
    tapawayTenantId: null,
    tapawayLocationId: null,
    createdAt: "2026-12-09T12:00:00Z",
  };
}

async function seedPickerStore(): Promise<{
  store: SqliteCallStore;
  catalog: SqliteCatalogSource;
  config: RestaurantCatalogConfig;
}> {
  const store = await SqliteCallStore.create();
  const raw = await readFile(resolve(process.cwd(), "data/restaurants.json"), "utf8");
  const config = JSON.parse(raw) as RestaurantCatalogConfig;
  const group = config.pickerGroups[0]!;

  for (const entry of config.restaurants) {
    store.seedRestaurant(restaurantFromConfig(entry, 600), {
      id: `pn-${entry.ivrDigit}`,
      restaurantId: entry.restaurantId,
      e164: entry.ivrDigit === "1" ? DIRECT_NUMBER : `+1410555012${entry.ivrDigit}`,
      provider: "twilio",
      providerSid: null,
      mode: "test",
      publishedE164: null,
      activeFrom: "2026-12-09T12:00:00Z",
      activeTo: null,
    });
  }

  store.db
    .prepare(`INSERT INTO picker_group (id, name, created_at) VALUES (?, ?, ?)`)
    .run(group.id, group.name, "2026-12-30T00:00:00Z");

  for (const [index, option] of group.options.entries()) {
    const restaurant = config.restaurants.find((r) => r.restaurantId === option.restaurantId)!;
    store.db
      .prepare(
        `INSERT INTO picker_option (
           id, picker_group_id, restaurant_id, digit, spoken_name, aliases, sort_order, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `opt-${option.digit}`,
        group.id,
        restaurant.restaurantId,
        option.digit,
        restaurant.spokenName,
        JSON.stringify(restaurant.aliases),
        index + 1,
        "2026-12-30T00:00:00Z"
      );
  }

  store.db
    .prepare(
      `INSERT INTO phone_number (
         id, restaurant_id, e164, provider, provider_sid, mode, published_e164,
         active_from, active_to, created_at, routing_mode, picker_group_id
       ) VALUES (?, ?, ?, 'twilio', NULL, 'test', NULL, ?, NULL, ?, 'picker', ?)`
    )
    .run(
      "pn-picker",
      config.restaurants[0]!.restaurantId,
      PICKER_NUMBER,
      "2026-12-09T12:00:00Z",
      "2026-12-09T12:00:00Z",
      group.id
    );

  return {
    store,
    catalog: new SqliteCatalogSource(store.db, store),
    config,
  };
}

function routerDeps(store: SqliteCallStore, catalog: SqliteCatalogSource, menuLoads: string[]) {
  return {
    telephony: new TwilioTelephonyAdapter(),
    store,
    catalog: {
      name: catalog.name,
      lookupInboundRoute: (e164: string) => catalog.lookupInboundRoute(e164),
      getRestaurant: (id: string) => catalog.getRestaurant(id),
      getActiveMenu: async (id: string) => {
        menuLoads.push(id);
        return catalog.getActiveMenu(id);
      },
    },
    config: parseRuntimeConfig({ DAILY_NEURON_BUDGET: "8000" }),
    twilioAuthToken: TEST_AUTH_TOKEN,
    streamTokenSecret: TEST_STREAM_SECRET,
    callerHashSalt: "unit-salt",
    nowMs: () => Date.parse("2026-12-09T18:00:00Z"),
    forwardToCallSession: async () => new Response("forwarded", { status: 200 }),
  };
}

describe("inbound restaurant picker webhooks", () => {
  it("plays a Gather picker on the staging number and does not load a menu yet", async () => {
    const { store, catalog } = await seedPickerStore();
    const menuLoads: string[] = [];
    const res = await handleWorkerFetch(
      await signedTwilioPost("https://phoneaway.example.workers.dev/webhooks/twilio/voice", {
        CallSid: "CA_PICKER",
        To: PICKER_NUMBER,
        From: "+14105550199",
      }),
      routerDeps(store, catalog, menuLoads)
    );
    const xml = await res.text();
    expect(xml).toContain("<Gather");
    expect(xml).toContain('input="dtmf speech"');
    expect(xml).toContain('bargeIn="true"');
    expect(xml).toContain("Press 1 for Cedar Spice Kitchen");
    expect(xml).toContain("2 for Kabab Hut");
    expect(xml).toContain("3 for Desi Wok");
    expect(xml).not.toContain("<Stream");
    expect(menuLoads).toEqual([]);
    const calls = store.db.prepare("SELECT COUNT(*) AS cnt FROM call").get() as { cnt: number };
    expect(calls.cnt).toBe(0);
    store.close();
  });

  it("starts the chosen restaurant after DTMF or spoken selection", async () => {
    const { store, catalog } = await seedPickerStore();
    const menuLoads: string[] = [];
    const deps = routerDeps(store, catalog, menuLoads);

    const digitRes = await handleWorkerFetch(
      await signedTwilioPost(
        "https://phoneaway.example.workers.dev/webhooks/twilio/picker?attempt=1&invalid=0",
        {
          CallSid: "CA_DIGIT",
          To: PICKER_NUMBER,
          From: "+14105550199",
          Digits: "2",
        }
      ),
      deps
    );
    const digitXml = await digitRes.text();
    expect(digitXml).toContain("<Stream");
    expect(digitXml).toContain("33333333-3333-4333-8333-333333333333");
    const digitCall = await store.getCallByProviderId("CA_DIGIT");
    expect(digitCall?.restaurantId).toBe("33333333-3333-4333-8333-333333333333");

    const speechRes = await handleWorkerFetch(
      await signedTwilioPost(
        "https://phoneaway.example.workers.dev/webhooks/twilio/picker?attempt=1&invalid=0",
        {
          CallSid: "CA_SPEECH",
          To: PICKER_NUMBER,
          From: "+14105550199",
          SpeechResult: "Kabab Hut",
        }
      ),
      deps
    );
    expect(await speechRes.text()).toContain("33333333-3333-4333-8333-333333333333");
    expect(menuLoads).toEqual([]);
    store.close();
  });

  it("re-prompts on invalid input and repeats once on no input before a fallback", async () => {
    const { store, catalog } = await seedPickerStore();
    const deps = routerDeps(store, catalog, []);

    const invalid = await handleWorkerFetch(
      await signedTwilioPost(
        "https://phoneaway.example.workers.dev/webhooks/twilio/picker?attempt=1&invalid=0",
        {
          CallSid: "CA_BAD",
          To: PICKER_NUMBER,
          From: "+14105550199",
          Digits: "9",
        }
      ),
      deps
    );
    const invalidXml = await invalid.text();
    expect(invalidXml).toContain("<Gather");
    expect(invalidXml).toContain("Sorry, I didn&apos;t catch that.");
    expect(invalidXml).not.toContain("<Hangup/>");

    const firstTimeout = await handleWorkerFetch(
      await signedTwilioPost(
        "https://phoneaway.example.workers.dev/webhooks/twilio/picker?attempt=1&invalid=0",
        {
          CallSid: "CA_TIMEOUT",
          To: PICKER_NUMBER,
          From: "+14105550199",
        }
      ),
      deps
    );
    const firstTimeoutXml = await firstTimeout.text();
    expect(firstTimeoutXml).toContain("<Gather");
    expect(firstTimeoutXml).toContain("I didn&apos;t get a selection.");

    const secondTimeout = await handleWorkerFetch(
      await signedTwilioPost(
        "https://phoneaway.example.workers.dev/webhooks/twilio/picker?attempt=2&invalid=0",
        {
          CallSid: "CA_TIMEOUT",
          To: PICKER_NUMBER,
          From: "+14105550199",
        }
      ),
      deps
    );
    const fallbackXml = await secondTimeout.text();
    expect(fallbackXml).toContain("<Gather");
    expect(fallbackXml).toContain("I still didn&apos;t get a restaurant choice.");
    expect(fallbackXml).toContain("Press 1 for Cedar Spice Kitchen");

    const finalTimeout = await handleWorkerFetch(
      await signedTwilioPost(
        "https://phoneaway.example.workers.dev/webhooks/twilio/picker?attempt=3&invalid=0",
        {
          CallSid: "CA_TIMEOUT",
          To: PICKER_NUMBER,
          From: "+14105550199",
        }
      ),
      deps
    );
    const goodbye = await finalTimeout.text();
    expect(goodbye).toContain("Please call back");
    expect(goodbye).toContain("<Hangup/>");
    store.close();
  });

  it("lets a direct-mapped number skip the picker", async () => {
    const { store, catalog } = await seedPickerStore();
    const res = await handleWorkerFetch(
      await signedTwilioPost("https://phoneaway.example.workers.dev/webhooks/twilio/voice", {
        CallSid: "CA_DIRECT",
        To: DIRECT_NUMBER,
        From: "+14105550199",
      }),
      routerDeps(store, catalog, [])
    );
    const xml = await res.text();
    expect(xml).toContain("<Stream");
    expect(xml).not.toContain("<Gather");
    expect(xml).toContain("11111111-1111-4111-8111-111111111111");
    store.close();
  });
});
