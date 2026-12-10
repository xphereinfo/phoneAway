import { formatPriceSpoken } from "../menu/spoken-format.js";
import type { Cart, CartItem, OrderQuote, Restaurant } from "../types/domain.js";

export interface ReadbackResult {
  script: string;
  cartFingerprint: string;
  quote: OrderQuote;
}

/**
 * Computes a deterministic fingerprint of the cart contents, customer name, and pickup time.
 * Any cart mutation changes this fingerprint, forcing a fresh read-back before confirmation
 * (Section 7 Step 10 & Section 9: "Any correction leads to a fresh read-back").
 */
export function computeCartFingerprint(cart: Cart): string {
  const canonical = {
    items: cart.items.map((item) => ({
      itemRef: item.itemRef,
      sizeId: item.sizeId,
      qty: item.qty,
      unitPriceCents: item.unitPriceCents,
      modifiers: item.modifiers
        .map((m) => `${m.modifierGroupId}:${m.modifierOptionId}:${m.priceCents}`)
        .sort(),
      note: item.note ?? "",
    })),
    customerFirstName: cart.customerFirstName ?? "",
    pickupAt: cart.pickupAt ?? "",
    isScheduled: cart.isScheduled,
  };
  return JSON.stringify(canonical);
}

function formatLineForReadback(item: CartItem): string {
  const qtyPrefix = item.qty === 1 ? "one" : String(item.qty);
  const sizePart = item.sizeCopy ? `${item.sizeCopy} ` : "";
  const modNames = item.modifiers.map((m) => m.nameCopy);
  const modPart = modNames.length > 0 ? ` with ${modNames.join(", ")}` : "";
  const notePart = item.note ? `, with note ${item.note}` : "";

  const unitWithMods =
    item.unitPriceCents + item.modifiers.reduce((sum, m) => sum + m.priceCents, 0);
  const lineTotalCents = unitWithMods * item.qty;

  return `${qtyPrefix} ${sizePart}${item.nameCopy}${modPart}${notePart} for ${formatPriceSpoken(lineTotalCents)}`;
}

/**
 * Builds the deterministic spoken read-back script strictly from code (PA-006, Section 7 Step 10,
 * Section 8.3, Section 9). The language model only delivers this text and never computes totals.
 */
export function buildReadbackScript(
  cart: Cart,
  quote: OrderQuote,
  restaurant: Pick<Restaurant, "name" | "prepMinutes">,
  spokenPickupTime: string | null
): ReadbackResult {
  const lines = cart.items.map(formatLineForReadback);
  const itemsText =
    lines.length === 1
      ? lines[0]!
      : `${lines.slice(0, -1).join(", ")}, and ${lines[lines.length - 1]!}`;

  const namePart = cart.customerFirstName ? ` for ${cart.customerFirstName}` : "";
  const pickupPart = spokenPickupTime
    ? cart.isScheduled
      ? `, scheduled for pickup ${spokenPickupTime}`
      : `, ready in ${spokenPickupTime}`
    : "";

  const script = [
    `Okay, let me read that back${namePart}.`,
    `That's ${itemsText}.`,
    `Your subtotal is ${formatPriceSpoken(quote.subtotalCents)}, tax is ${formatPriceSpoken(quote.taxCents)}, for a total of ${formatPriceSpoken(quote.totalCents)}, pay at pickup${pickupPart}.`,
    `Does everything sound right?`,
  ].join(" ");

  return {
    script,
    cartFingerprint: computeCartFingerprint(cart),
    quote,
  };
}
