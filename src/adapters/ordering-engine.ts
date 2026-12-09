import type { Cart, ConfirmedOrder, OrderQuote } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";

/**
 * Deterministic ordering engine adapter boundary (Section 6.2, Table 10 & PA-006).
 * Prices, sizes, modifier rules, taxes, and opening hours are handled strictly by code —
 * the language model must never do arithmetic.
 * Today: local test engine (implemented in Phase 2).
 * Later: Tap Away quote and place_order API.
 */

export interface ItemSelectionInput {
  itemId: string;
  sizeId?: string | null;
  qty: number;
  selectedModifiers: Array<{
    groupId: string;
    optionId: string;
  }>;
  note?: string | null;
}

export interface ItemValidationResult {
  valid: boolean;
  errors: string[];
  unitPriceCents?: number;
  modifiersTotalCents?: number;
}

export interface OrderingEngineAdapter {
  readonly name: string;
  quote(cart: Cart, menu: MenuSnapshotV1, taxRateBps: number): OrderQuote;
  validate(selection: ItemSelectionInput, menu: MenuSnapshotV1): ItemValidationResult;
  place(cart: Cart, callId: string, idempotencyKey: string): Promise<ConfirmedOrder>;
}
