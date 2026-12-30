import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { WeeklyHours } from "../types/domain.js";

export interface RestaurantConfigEntry {
  restaurantId: string;
  name: string;
  spokenName: string;
  ivrDigit: string;
  menuFile: string;
  timezone: string;
  prepMinutes: number;
  maxOrderCents: number;
  hours: WeeklyHours;
  aliases: string[];
}

export interface PickerGroupConfig {
  id: string;
  name: string;
  options: Array<{ digit: string; restaurantId: string }>;
}

export interface RestaurantCatalogConfig {
  restaurants: RestaurantConfigEntry[];
  pickerGroups: PickerGroupConfig[];
}

export async function loadRestaurantCatalogConfig(
  configPath = "data/restaurants.json"
): Promise<RestaurantCatalogConfig> {
  const raw = await readFile(resolve(process.cwd(), configPath), "utf8");
  return JSON.parse(raw) as RestaurantCatalogConfig;
}

export function findRestaurantConfig(
  catalog: RestaurantCatalogConfig,
  restaurantId: string
): RestaurantConfigEntry | undefined {
  return catalog.restaurants.find((entry) => entry.restaurantId === restaurantId);
}

function sqlLiteral(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replace(/'/g, "''")}'`;
}

/** Idempotent picker group + option seed SQL generated from data/restaurants.json. */
export function buildPickerSeedSql(
  catalog: RestaurantCatalogConfig,
  nowIso: string,
  pickerGroupId?: string
): string {
  const groups = pickerGroupId
    ? catalog.pickerGroups.filter((group) => group.id === pickerGroupId)
    : catalog.pickerGroups;
  const statements: string[] = [`-- phoneAway picker seed generated ${nowIso}`];

  for (const group of groups) {
    statements.push(
      `INSERT INTO picker_group (id, name, created_at) VALUES (${sqlLiteral(group.id)}, ${sqlLiteral(group.name)}, ${sqlLiteral(nowIso)})`,
      `ON CONFLICT(id) DO UPDATE SET name = excluded.name;`
    );
    for (const [index, option] of group.options.entries()) {
      const restaurant = findRestaurantConfig(catalog, option.restaurantId);
      if (!restaurant) {
        throw new Error(`Picker option references unknown restaurantId ${option.restaurantId}`);
      }
      const optionId = `${group.id.slice(0, 24)}opt${option.digit.padStart(4, "0")}`;
      statements.push(
        `INSERT INTO picker_option (id, picker_group_id, restaurant_id, digit, spoken_name, aliases, sort_order, created_at)`,
        `VALUES (${sqlLiteral(optionId)}, ${sqlLiteral(group.id)}, ${sqlLiteral(restaurant.restaurantId)}, ${sqlLiteral(option.digit)}, ${sqlLiteral(restaurant.spokenName)}, ${sqlLiteral(JSON.stringify(restaurant.aliases))}, ${sqlLiteral(index + 1)}, ${sqlLiteral(nowIso)})`,
        `ON CONFLICT(id) DO UPDATE SET`,
        `  restaurant_id = excluded.restaurant_id,`,
        `  digit = excluded.digit,`,
        `  spoken_name = excluded.spoken_name,`,
        `  aliases = excluded.aliases,`,
        `  sort_order = excluded.sort_order;`
      );
    }
  }

  return statements.join("\n");
}

export function buildPickerNumberSql(options: {
  phoneNumberId: string;
  anchorRestaurantId: string;
  pickerGroupId: string;
  e164: string;
  providerSid: string | null;
  nowIso: string;
}): string {
  return [
    `UPDATE phone_number`,
    `SET routing_mode = 'picker',`,
    `    picker_group_id = ${sqlLiteral(options.pickerGroupId)},`,
    `    provider_sid = COALESCE(${sqlLiteral(options.providerSid)}, provider_sid),`,
    `    active_to = NULL`,
    `WHERE e164 = ${sqlLiteral(options.e164)} AND active_to IS NULL;`,
    ``,
    `INSERT INTO phone_number (`,
    `  id, restaurant_id, e164, provider, provider_sid, mode, published_e164,`,
    `  active_from, active_to, created_at, routing_mode, picker_group_id`,
    `)`,
    `SELECT`,
    `  ${sqlLiteral(options.phoneNumberId)}, ${sqlLiteral(options.anchorRestaurantId)}, ${sqlLiteral(options.e164)},`,
    `  'twilio', ${sqlLiteral(options.providerSid)}, 'test', NULL,`,
    `  ${sqlLiteral(options.nowIso)}, NULL, ${sqlLiteral(options.nowIso)}, 'picker', ${sqlLiteral(options.pickerGroupId)}`,
    `WHERE NOT EXISTS (`,
    `  SELECT 1 FROM phone_number WHERE e164 = ${sqlLiteral(options.e164)} AND active_to IS NULL`,
    `);`,
  ].join("\n");
}
