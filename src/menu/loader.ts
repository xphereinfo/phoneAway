import type { ActiveMenuSnapshot } from "../adapters/menu-source.js";
import type { PhoneNumberMapping, Restaurant, WeeklyHours } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";
import { computeMenuChecksum, validateMenuSnapshot } from "./validator.js";

export const DEFAULT_TEST_RESTAURANT_HOURS: WeeklyHours = {
  sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
  mon: [],
  tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
  fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
};

export interface SeedStagingOptions {
  menu: unknown;
  validatedBy: string;
  timezone?: string;
  prepMinutes?: number;
  maxOrderCents?: number;
  hours?: WeeklyHours;
  restaurantName?: string;
  transferE164?: string | null;
  twilioNumberE164?: string | null;
  twilioNumberSid?: string | null;
  snapshotId?: string;
  phoneNumberId?: string;
  nowIso?: string;
}

export interface StagingSeedPlan {
  restaurant: Restaurant;
  phoneNumber: PhoneNumberMapping | null;
  snapshotId: string;
  checksum: string;
  r2Key: string;
  kvMenuKey: string;
  kvMenuValue: ActiveMenuSnapshot;
  kvNumberKey: string | null;
  kvNumberValue: { restaurant: Restaurant; phoneNumber: PhoneNumberMapping } | null;
  d1Sql: string;
  itemCount: number;
}

const E164_REGEX = /^\+[1-9]\d{6,14}$/;

function sqlLiteral(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Validates a `menu.v1` snapshot and builds an idempotent, audit-preserving staging seed plan
 * for D1, R2, and KV (Section 11.1: old menu snapshot versions stay for audit).
 */
export async function buildStagingSeedPlan(options: SeedStagingOptions): Promise<StagingSeedPlan> {
  const validation = validateMenuSnapshot(options.menu, { minItems: 50, maxItems: 100 });
  if (!validation.valid) {
    throw new Error(`Menu validation failed:\n- ${validation.errors.join("\n- ")}`);
  }

  const menu = options.menu as MenuSnapshotV1;

  if (options.transferE164 && !E164_REGEX.test(options.transferE164)) {
    throw new Error(`Invalid transferE164 (must be E.164 like +14105550199): ${options.transferE164}`);
  }
  if (options.twilioNumberE164 && !E164_REGEX.test(options.twilioNumberE164)) {
    throw new Error(
      `Invalid twilioNumberE164 (must be E.164 like +14105550100): ${options.twilioNumberE164}`
    );
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = options.snapshotId ?? `${menu.restaurantId.slice(0, 24)}00000000${String(menu.version).padStart(4, "0")}`;
  const r2Key = `${menu.restaurantId}/menus/v${menu.version}.json`;

  const restaurant: Restaurant = {
    id: menu.restaurantId,
    name: options.restaurantName ?? menu.restaurantName,
    status: "test",
    timezone: options.timezone ?? "America/New_York",
    taxRateBps: menu.taxRateBps,
    prepMinutes: options.prepMinutes ?? 20,
    hours: options.hours ?? DEFAULT_TEST_RESTAURANT_HOURS,
    holidayHours: null,
    transferE164: options.transferE164 ?? null,
    maxOrderCents: options.maxOrderCents ?? 25000,
    tapawayTenantId: null,
    tapawayLocationId: null,
    createdAt: nowIso,
  };

  const phoneNumber: PhoneNumberMapping | null = options.twilioNumberE164
    ? {
        id: options.phoneNumberId ?? "22222222-2222-4222-8222-222222222222",
        restaurantId: restaurant.id,
        e164: options.twilioNumberE164,
        provider: "twilio",
        providerSid: options.twilioNumberSid ?? null,
        mode: "test",
        publishedE164: null,
        activeFrom: nowIso,
        activeTo: null,
      }
    : null;

  const statements: string[] = [
    `-- phoneAway staging seed generated ${nowIso}`,
    `INSERT INTO restaurant (`,
    `  id, name, status, timezone, tax_rate_bps, prep_minutes, hours, holiday_hours,`,
    `  transfer_e164, max_order_cents, tapaway_tenant_id, tapaway_location_id, created_at`,
    `) VALUES (`,
    `  ${sqlLiteral(restaurant.id)}, ${sqlLiteral(restaurant.name)}, ${sqlLiteral(restaurant.status)},`,
    `  ${sqlLiteral(restaurant.timezone)}, ${sqlLiteral(restaurant.taxRateBps)}, ${sqlLiteral(restaurant.prepMinutes)},`,
    `  ${sqlLiteral(JSON.stringify(restaurant.hours))}, NULL, ${sqlLiteral(restaurant.transferE164)},`,
    `  ${sqlLiteral(restaurant.maxOrderCents)}, NULL, NULL, ${sqlLiteral(restaurant.createdAt)}`,
    `) ON CONFLICT(id) DO UPDATE SET`,
    `  name = excluded.name,`,
    `  timezone = excluded.timezone,`,
    `  tax_rate_bps = excluded.tax_rate_bps,`,
    `  prep_minutes = excluded.prep_minutes,`,
    `  hours = excluded.hours,`,
    `  transfer_e164 = COALESCE(excluded.transfer_e164, restaurant.transfer_e164),`,
    `  max_order_cents = excluded.max_order_cents;`,
    ``,
    `-- Deactivate prior active menu snapshots while keeping old versions for audit (Section 11.1)`,
    `UPDATE menu_snapshot SET is_active = 0 WHERE restaurant_id = ${sqlLiteral(restaurant.id)} AND version != ${sqlLiteral(menu.version)};`,
    ``,
    `INSERT INTO menu_snapshot (`,
    `  id, restaurant_id, version, schema, source, checksum, r2_key,`,
    `  item_count, validated_by, published_at, is_active, created_at`,
    `) VALUES (`,
    `  ${sqlLiteral(snapshotId)}, ${sqlLiteral(restaurant.id)}, ${sqlLiteral(menu.version)}, 'menu.v1', 'manual',`,
    `  ${sqlLiteral(checksum)}, ${sqlLiteral(r2Key)}, ${sqlLiteral(menu.items.length)},`,
    `  ${sqlLiteral(options.validatedBy)}, ${sqlLiteral(menu.publishedAt)}, 1, ${sqlLiteral(nowIso)}`,
    `) ON CONFLICT(restaurant_id, version) DO UPDATE SET`,
    `  checksum = excluded.checksum,`,
    `  r2_key = excluded.r2_key,`,
    `  item_count = excluded.item_count,`,
    `  validated_by = excluded.validated_by,`,
    `  published_at = excluded.published_at,`,
    `  is_active = 1;`,
  ];

  if (phoneNumber) {
    statements.push(
      ``,
      `INSERT INTO phone_number (`,
      `  id, restaurant_id, e164, provider, provider_sid, mode, published_e164, active_from, active_to, created_at`,
      `) VALUES (`,
      `  ${sqlLiteral(phoneNumber.id)}, ${sqlLiteral(phoneNumber.restaurantId)}, ${sqlLiteral(phoneNumber.e164)},`,
      `  'twilio', ${sqlLiteral(phoneNumber.providerSid)}, 'test', NULL,`,
      `  ${sqlLiteral(phoneNumber.activeFrom)}, NULL, ${sqlLiteral(nowIso)}`,
      `) ON CONFLICT(id) DO UPDATE SET`,
      `  e164 = excluded.e164,`,
      `  provider_sid = COALESCE(excluded.provider_sid, phone_number.provider_sid),`,
      `  active_to = NULL;`
    );
  }

  statements.push(
    ``,
    `INSERT OR IGNORE INTO audit_log (id, restaurant_id, who, what, detail, occurred_at)`,
    `VALUES (`,
    `  ${sqlLiteral(crypto.randomUUID())}, ${sqlLiteral(restaurant.id)}, ${sqlLiteral(options.validatedBy)},`,
    `  'menu.seeded', ${sqlLiteral(JSON.stringify({ version: menu.version, checksum, itemCount: menu.items.length }))},`,
    `  ${sqlLiteral(nowIso)}`,
    `);`
  );

  const kvMenuValue: ActiveMenuSnapshot = {
    snapshotId,
    checksum,
    menu,
  };

  return {
    restaurant,
    phoneNumber,
    snapshotId,
    checksum,
    r2Key,
    kvMenuKey: `${restaurant.id}:menu:active`,
    kvMenuValue,
    kvNumberKey: phoneNumber ? `num:${phoneNumber.e164}` : null,
    kvNumberValue: phoneNumber ? { restaurant, phoneNumber } : null,
    d1Sql: statements.join("\n"),
    itemCount: menu.items.length,
  };
}
