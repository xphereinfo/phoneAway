import type { DatabaseSync } from "node:sqlite";
import type { CallStore } from "../storage/call-store.js";
import type {
  PhoneNumberMapping,
  PickerGroup,
  PickerOption,
  Restaurant,
  WeeklyHours,
} from "../types/domain.js";
import type { CatalogSource, InboundRoute } from "./catalog-source.js";
import type { ActiveMenuSnapshot, MenuSourceAdapter } from "./menu-source.js";

function parseAliases(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapRestaurant(row: Record<string, unknown>): Restaurant {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    status: row["status"] as Restaurant["status"],
    timezone: String(row["timezone"]),
    taxRateBps: Number(row["tax_rate_bps"]),
    prepMinutes: Number(row["prep_minutes"]),
    hours: JSON.parse(String(row["hours"])) as WeeklyHours,
    holidayHours: row["holiday_hours"]
      ? (JSON.parse(String(row["holiday_hours"])) as Restaurant["holidayHours"])
      : null,
    transferE164: (row["transfer_e164"] as string | null) ?? null,
    maxOrderCents: Number(row["max_order_cents"]),
    tapawayTenantId: (row["tapaway_tenant_id"] as string | null) ?? null,
    tapawayLocationId: (row["tapaway_location_id"] as string | null) ?? null,
    createdAt: String(row["created_at"]),
  };
}

/** SQLite catalog used by unit tests against the real migrations. */
export class SqliteCatalogSource implements CatalogSource {
  readonly name = "sqlite-catalog-source";

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: CallStore,
    private readonly menuSource?: MenuSourceAdapter
  ) {}

  async lookupInboundRoute(e164: string): Promise<InboundRoute | null> {
    const phone = this.db
      .prepare(
        `SELECT * FROM phone_number WHERE e164 = ? AND active_to IS NULL LIMIT 1`
      )
      .get(e164) as Record<string, unknown> | undefined;
    if (!phone) return null;

    const phoneNumber: PhoneNumberMapping = {
      id: String(phone["id"]),
      restaurantId: String(phone["restaurant_id"]),
      e164: String(phone["e164"]),
      provider: phone["provider"] as PhoneNumberMapping["provider"],
      providerSid: (phone["provider_sid"] as string | null) ?? null,
      mode: phone["mode"] as PhoneNumberMapping["mode"],
      publishedE164: (phone["published_e164"] as string | null) ?? null,
      activeFrom: String(phone["active_from"]),
      activeTo: (phone["active_to"] as string | null) ?? null,
      routingMode: phone["routing_mode"] === "picker" ? "picker" : "direct",
      pickerGroupId: (phone["picker_group_id"] as string | null) ?? null,
    };

    if (phoneNumber.routingMode === "picker" && phoneNumber.pickerGroupId) {
      const pickerGroup = this.loadPickerGroup(phoneNumber.pickerGroupId);
      if (!pickerGroup || pickerGroup.options.length === 0) return null;
      return { routingMode: "picker", phoneNumber, restaurant: null, pickerGroup };
    }

    const restaurant = await this.getRestaurant(phoneNumber.restaurantId);
    if (!restaurant) return null;
    return { routingMode: "direct", phoneNumber, restaurant, pickerGroup: null };
  }

  async getRestaurant(restaurantId: string): Promise<Restaurant | null> {
    const row = this.db
      .prepare(`SELECT * FROM restaurant WHERE id = ? LIMIT 1`)
      .get(restaurantId) as Record<string, unknown> | undefined;
    return row ? mapRestaurant(row) : this.store.getRestaurantById(restaurantId);
  }

  async getActiveMenu(restaurantId: string): Promise<ActiveMenuSnapshot | null> {
    if (!this.menuSource) return null;
    return this.menuSource.activeSnapshot(restaurantId);
  }

  private loadPickerGroup(pickerGroupId: string): PickerGroup | null {
    const group = this.db
      .prepare(`SELECT id, name FROM picker_group WHERE id = ? LIMIT 1`)
      .get(pickerGroupId) as { id: string; name: string } | undefined;
    if (!group) return null;

    const rows = this.db
      .prepare(
        `SELECT o.id, o.picker_group_id, o.restaurant_id, o.digit, o.spoken_name,
                o.aliases, o.sort_order, r.status AS restaurant_status
         FROM picker_option o
         INNER JOIN restaurant r ON r.id = o.restaurant_id
         WHERE o.picker_group_id = ?
         ORDER BY o.sort_order ASC, o.digit ASC`
      )
      .all(pickerGroupId) as Array<Record<string, unknown>>;

    const options: PickerOption[] = rows
      .filter((row) => row["restaurant_status"] !== "paused" && row["restaurant_status"] !== "offboarded")
      .map((row) => ({
        id: String(row["id"]),
        pickerGroupId: String(row["picker_group_id"]),
        restaurantId: String(row["restaurant_id"]),
        digit: String(row["digit"]),
        spokenName: String(row["spoken_name"]),
        aliases: parseAliases(row["aliases"]),
        sortOrder: Number(row["sort_order"]),
      }));

    return { id: group.id, name: group.name, options };
  }
}
