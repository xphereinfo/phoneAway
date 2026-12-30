import type { ActiveMenuSnapshot } from "./menu-source.js";
import type {
  PhoneNumberMapping,
  PickerGroup,
  Restaurant,
} from "../types/domain.js";

/**
 * Swappable restaurant + menu catalog (Section 6.2 / 11).
 * File/KV/D1-backed today. A Tap Away DB/API implementation can replace this
 * later without changing call routing or CallSession logic. Every read is
 * keyed by restaurant_id so it can map to Tap Away tenant/location IDs.
 */
export interface DirectInboundRoute {
  routingMode: "direct";
  phoneNumber: PhoneNumberMapping;
  restaurant: Restaurant;
  pickerGroup: null;
}

export interface PickerInboundRoute {
  routingMode: "picker";
  phoneNumber: PhoneNumberMapping;
  restaurant: null;
  pickerGroup: PickerGroup;
}

export type InboundRoute = DirectInboundRoute | PickerInboundRoute;

export interface CatalogSource {
  readonly name: string;
  lookupInboundRoute(e164: string): Promise<InboundRoute | null>;
  getRestaurant(restaurantId: string): Promise<Restaurant | null>;
  getActiveMenu(restaurantId: string): Promise<ActiveMenuSnapshot | null>;
}
