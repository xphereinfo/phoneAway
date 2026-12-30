import type { CallStore } from "../storage/call-store.js";
import type { CatalogSource, InboundRoute } from "./catalog-source.js";
import type { ActiveMenuSnapshot, MenuSourceAdapter } from "./menu-source.js";

/**
 * Catalog wrapper used when a richer D1 catalog is not injected (unit tests).
 * Direct number lookup stays on CallStore; picker routes require a store that
 * implements lookupInboundRoute.
 */
export class StoreCatalogSource implements CatalogSource {
  readonly name = "store-catalog-source";

  constructor(
    private readonly store: CallStore,
    private readonly menuSource?: MenuSourceAdapter
  ) {}

  async lookupInboundRoute(e164: string): Promise<InboundRoute | null> {
    if (this.store.lookupInboundRoute) {
      return this.store.lookupInboundRoute(e164);
    }
    const lookup = await this.store.lookupRestaurantByNumber(e164);
    if (!lookup) return null;
    return {
      routingMode: "direct",
      phoneNumber: lookup.phoneNumber,
      restaurant: lookup.restaurant,
      pickerGroup: null,
    };
  }

  async getRestaurant(restaurantId: string) {
    return this.store.getRestaurantById(restaurantId);
  }

  async getActiveMenu(restaurantId: string): Promise<ActiveMenuSnapshot | null> {
    if (!this.menuSource) return null;
    return this.menuSource.activeSnapshot(restaurantId);
  }
}
