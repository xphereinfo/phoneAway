import type { CallStore } from "../storage/call-store.js";
import type {
  PhoneNumberMapping,
  PickerGroup,
  PickerOption,
  Restaurant,
} from "../types/domain.js";
import type { CatalogSource, InboundRoute } from "./catalog-source.js";
import type { ActiveMenuSnapshot, MenuSourceAdapter } from "./menu-source.js";

interface PhoneRouteRow {
  pn_id: string;
  pn_restaurant_id: string;
  pn_e164: string;
  pn_provider: PhoneNumberMapping["provider"];
  pn_provider_sid: string | null;
  pn_mode: PhoneNumberMapping["mode"];
  pn_published_e164: string | null;
  pn_active_from: string;
  pn_active_to: string | null;
  pn_routing_mode: string | null;
  pn_picker_group_id: string | null;
}

function parseAliases(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * D1 + KV catalog. Restaurant rows stay keyed by restaurant_id; menus stay at
 * `{restaurantId}:menu:active`. Swap this class for a Tap Away-backed source later.
 */
export class D1KvCatalogSource implements CatalogSource {
  readonly name = "d1-kv-catalog-source";

  constructor(
    private readonly db: D1Database,
    private readonly kv: KVNamespace,
    private readonly store: CallStore,
    private readonly menuSource: MenuSourceAdapter
  ) {}

  async lookupInboundRoute(e164: string): Promise<InboundRoute | null> {
    if (!e164) return null;

    const cacheKey = `route:${e164}`;
    const cached = await this.kv.get(cacheKey, "json");
    if (cached && typeof cached === "object" && "routingMode" in cached) {
      return cached as InboundRoute;
    }

    const phone = await this.db
      .prepare(
        `SELECT
           id AS pn_id, restaurant_id AS pn_restaurant_id, e164 AS pn_e164,
           provider AS pn_provider, provider_sid AS pn_provider_sid, mode AS pn_mode,
           published_e164 AS pn_published_e164, active_from AS pn_active_from,
           active_to AS pn_active_to, routing_mode AS pn_routing_mode,
           picker_group_id AS pn_picker_group_id
         FROM phone_number
         WHERE e164 = ? AND active_to IS NULL
         LIMIT 1`
      )
      .bind(e164)
      .first<PhoneRouteRow>();

    if (!phone) return null;

    const phoneNumber: PhoneNumberMapping = {
      id: phone.pn_id,
      restaurantId: phone.pn_restaurant_id,
      e164: phone.pn_e164,
      provider: phone.pn_provider,
      providerSid: phone.pn_provider_sid,
      mode: phone.pn_mode,
      publishedE164: phone.pn_published_e164,
      activeFrom: phone.pn_active_from,
      activeTo: phone.pn_active_to,
      routingMode: phone.pn_routing_mode === "picker" ? "picker" : "direct",
      pickerGroupId: phone.pn_picker_group_id,
    };

    let route: InboundRoute | null = null;
    if (phoneNumber.routingMode === "picker" && phoneNumber.pickerGroupId) {
      const pickerGroup = await this.loadPickerGroup(phoneNumber.pickerGroupId);
      if (pickerGroup && pickerGroup.options.length > 0) {
        route = {
          routingMode: "picker",
          phoneNumber,
          restaurant: null,
          pickerGroup,
        };
      }
    } else {
      const restaurant = await this.getRestaurant(phone.pn_restaurant_id);
      if (restaurant) {
        route = {
          routingMode: "direct",
          phoneNumber,
          restaurant,
          pickerGroup: null,
        };
      }
    }

    if (route) {
      await this.kv.put(cacheKey, JSON.stringify(route), { expirationTtl: 60 });
    }
    return route;
  }

  async getRestaurant(restaurantId: string): Promise<Restaurant | null> {
    return this.store.getRestaurantById(restaurantId);
  }

  async getActiveMenu(restaurantId: string): Promise<ActiveMenuSnapshot | null> {
    return this.menuSource.activeSnapshot(restaurantId);
  }

  private async loadPickerGroup(pickerGroupId: string): Promise<PickerGroup | null> {
    const group = await this.db
      .prepare(`SELECT id, name FROM picker_group WHERE id = ? LIMIT 1`)
      .bind(pickerGroupId)
      .first<{ id: string; name: string }>();
    if (!group) return null;

    const rows = (
      await this.db
        .prepare(
          `SELECT o.id, o.picker_group_id, o.restaurant_id, o.digit, o.spoken_name,
                  o.aliases, o.sort_order, r.status AS restaurant_status
           FROM picker_option o
           INNER JOIN restaurant r ON r.id = o.restaurant_id
           WHERE o.picker_group_id = ?
           ORDER BY o.sort_order ASC, o.digit ASC`
        )
        .bind(pickerGroupId)
        .all<{
          id: string;
          picker_group_id: string;
          restaurant_id: string;
          digit: string;
          spoken_name: string;
          aliases: string;
          sort_order: number;
          restaurant_status: Restaurant["status"];
        }>()
    ).results;

    const options: PickerOption[] = rows
      .filter((row) => row.restaurant_status !== "paused" && row.restaurant_status !== "offboarded")
      .map((row) => ({
        id: row.id,
        pickerGroupId: row.picker_group_id,
        restaurantId: row.restaurant_id,
        digit: row.digit,
        spokenName: row.spoken_name,
        aliases: parseAliases(row.aliases),
        sortOrder: row.sort_order,
      }));

    return { id: group.id, name: group.name, options };
  }
}
