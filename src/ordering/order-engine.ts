import type {
  ItemSelectionInput,
  ItemValidationResult,
  OrderingEngineAdapter,
} from "../adapters/ordering-engine.js";
import { searchMenu } from "../menu/menu-search.js";
import { formatPriceSpoken } from "../menu/spoken-format.js";
import type {
  Cart,
  CartItem,
  CartItemModifier,
  ConfirmedOrder,
  OrderQuote,
} from "../types/domain.js";
import type { MenuItem, MenuItemSize, MenuSnapshotV1, ModifierGroup, ModifierOption } from "../types/menu.js";

export interface OrderEngineConfig {
  /** Confirm quantities strictly greater than this threshold (Section 9, default 5). */
  largeQuantityConfirmThreshold: number;
  /** Maximum total item count per order before transferring to staff (Section 9). */
  maxOrderItemCount: number;
}

export const DEFAULT_ORDER_ENGINE_CONFIG: OrderEngineConfig = {
  largeQuantityConfirmThreshold: 5,
  maxOrderItemCount: 25,
};

export type ResolveItemResult =
  | { kind: "matched"; item: MenuItem }
  | { kind: "ambiguous"; candidates: MenuItem[] }
  | { kind: "not_found"; suggestedCategories: string[] };

export interface AddOrChangeItemInput {
  /** Exact itemId OR natural spoken item name / nickname. */
  itemQuery: string;
  sizeQuery?: string | null;
  qty?: number;
  confirmedLargeQty?: boolean;
  /** Option IDs or spoken names for modifiers. */
  modifiers?: Array<{ groupId?: string; optionQuery: string }>;
  /** When true, fills missing required modifier groups with their menu defaults if defined. */
  useDefaultsForRequired?: boolean;
  note?: string | null;
}

export interface AddOrChangeItemOutcome {
  ok: boolean;
  code?:
    | "ITEM_NOT_FOUND"
    | "ITEM_AMBIGUOUS"
    | "UNAVAILABLE_86"
    | "SIZE_REQUIRED"
    | "SIZE_INVALID"
    | "MISSING_REQUIRED_MODIFIER"
    | "MODIFIER_MAX_EXCEEDED"
    | "MODIFIER_INVALID"
    | "MODIFIER_UNAVAILABLE"
    | "NOTES_NOT_ALLOWED"
    | "INVALID_QUANTITY"
    | "CONFIRM_LARGE_QUANTITY"
    | "ORDER_LIMIT_EXCEEDED"
    | "LINE_NOT_FOUND";
  message: string;
  item?: CartItem;
  alternatives?: Array<{ id: string; name: string; spokenPrice: string }>;
  candidates?: Array<{ id: string; name: string }>;
  availableSizes?: Array<{ id: string; name: string; spokenPrice: string }>;
  missingGroup?: {
    id: string;
    name: string;
    min: number;
    max: number;
    defaultNames: string[];
    options: Array<{ id: string; name: string; spokenPrice: string }>;
  };
}

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ");
}

/**
 * Simple Levenshtein edit distance for handling slight misspellings ("margarita" -> "margherita").
 */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]!;
  }
  return prev[n]!;
}

/**
 * Deterministic menu item resolver:
 * 1. Exact ID match
 * 2. Exact normalized name or spoken nickname match
 * 3. Close fuzzy match (searchMenu + Levenshtein check for typos like "margarita")
 * Never invents an item; returns ambiguity if two items tie closely.
 */
export function resolveMenuItem(menu: MenuSnapshotV1, query: string): ResolveItemResult {
  const trimmed = query.trim();
  if (!trimmed) {
    return {
      kind: "not_found",
      suggestedCategories: menu.categories.map((c) => c.name),
    };
  }

  // 1. Exact ID
  const byId = menu.items.find((i) => i.id === trimmed);
  if (byId) return { kind: "matched", item: byId };

  const qNorm = norm(trimmed);

  // 2. Exact normalized name or spoken nickname
  const exactMatches = menu.items.filter(
    (i) => norm(i.name) === qNorm || i.spokenNicknames.some((nick) => norm(nick) === qNorm)
  );
  if (exactMatches.length === 1) {
    return { kind: "matched", item: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return { kind: "ambiguous", candidates: exactMatches };
  }

  // 3. Token/substring match via searchMenu
  const searchMatches = searchMenu(menu, trimmed, 5);
  if (searchMatches.length > 0 && searchMatches[0]!.score >= 35) {
    const top = searchMatches[0]!;
    const runnerUp = searchMatches[1];
    // Ambiguous if second candidate is within 5 points of top and neither is a strong name match
    if (runnerUp && runnerUp.score >= top.score - 5 && top.score < 70) {
      return { kind: "ambiguous", candidates: [top.item, runnerUp.item] };
    }
    return { kind: "matched", item: top.item };
  }

  // 4. Fuzzy edit-distance match on item name tokens or nicknames (handles "margarita" -> "margherita")
  const fuzzyHits: Array<{ item: MenuItem; dist: number }> = [];
  const qTokens = qNorm.split(" ").filter((t) => t.length >= 5);
  for (const item of menu.items) {
    const targetPhrases = [
      norm(item.name),
      ...item.spokenNicknames.map(norm),
      ...norm(item.name)
        .split(" ")
        .filter((t) => t.length >= 5),
    ];
    let bestDist = Infinity;
    for (const phrase of targetPhrases) {
      const fullMaxLen = Math.max(qNorm.length, phrase.length);
      const fullLimit = fullMaxLen >= 7 ? 2 : fullMaxLen >= 5 ? 1 : 0;
      const fullDist = editDistance(qNorm, phrase);
      if (fullDist <= fullLimit && fullDist < bestDist) bestDist = fullDist;

      for (const qt of qTokens) {
        const tokMaxLen = Math.max(qt.length, phrase.length);
        const tokLimit = tokMaxLen >= 7 ? 2 : tokMaxLen >= 5 ? 1 : 0;
        const tokDist = editDistance(qt, phrase);
        if (tokDist <= tokLimit && tokDist < bestDist) bestDist = tokDist;
      }
    }
    if (bestDist <= 2) {
      fuzzyHits.push({ item, dist: bestDist });
    }
  }

  fuzzyHits.sort((a, b) => a.dist - b.dist);
  if (fuzzyHits.length === 1) {
    return { kind: "matched", item: fuzzyHits[0]!.item };
  }
  if (fuzzyHits.length > 1) {
    if (fuzzyHits[0]!.dist < fuzzyHits[1]!.dist) {
      return { kind: "matched", item: fuzzyHits[0]!.item };
    }
    return {
      kind: "ambiguous",
      candidates: fuzzyHits.slice(0, 3).map((h) => h.item),
    };
  }

  return {
    kind: "not_found",
    suggestedCategories: menu.categories.map((c) => c.name),
  };
}

function resolveSize(item: MenuItem, sizeQuery: string): MenuItemSize | null {
  if (!item.sizes || item.sizes.length === 0) return null;
  const q = norm(sizeQuery);
  const byId = item.sizes.find((s) => s.id === sizeQuery.trim());
  if (byId) return byId;

  const exact = item.sizes.find((s) => norm(s.name) === q);
  if (exact) return exact;

  // Allow natural shortcuts: "small" -> "Small 10 inch", "12" -> "12 Piece", "large" -> "Large 16 inch"
  const partial = item.sizes.filter(
    (s) => norm(s.name).includes(q) || q.includes(norm(s.name).split(" ")[0]!)
  );
  return partial.length === 1 ? partial[0]! : null;
}

function resolveOptionInGroup(group: ModifierGroup, optionQuery: string): ModifierOption | null {
  const trimmed = optionQuery.trim();
  const byId = group.options.find((o) => o.id === trimmed);
  if (byId) return byId;

  const q = norm(trimmed);
  const exact = group.options.find(
    (o) => norm(o.name) === q || (o.spokenNicknames ?? []).some((n) => norm(n) === q)
  );
  if (exact) return exact;

  const partial = group.options.filter(
    (o) =>
      norm(o.name).includes(q) ||
      q.includes(norm(o.name)) ||
      (o.spokenNicknames ?? []).some((n) => norm(n).includes(q) || q.includes(norm(n)))
  );
  return partial.length === 1 ? partial[0]! : null;
}

function spokenPriceOfItem(item: MenuItem): string {
  if (item.priceCents !== undefined) return formatPriceSpoken(item.priceCents);
  if (item.sizes && item.sizes.length > 0) {
    const minCents = Math.min(...item.sizes.map((s) => s.priceCents));
    return `starting at ${formatPriceSpoken(minCents)}`;
  }
  return "price unavailable";
}

function sameCategoryAlternatives(
  menu: MenuSnapshotV1,
  excludedItem: MenuItem,
  limit = 3
): Array<{ id: string; name: string; spokenPrice: string }> {
  return menu.items
    .filter(
      (i) => i.categoryId === excludedItem.categoryId && i.id !== excludedItem.id && i.available && !i.is86
    )
    .slice(0, limit)
    .map((i) => ({ id: i.id, name: i.name, spokenPrice: spokenPriceOfItem(i) }));
}

/**
 * Local deterministic ordering engine (Section 6.1, 9, PA-006).
 * Performs 100% of item/size/modifier validation, 86 checks, cart edits, and integer-cent
 * pricing/tax arithmetic in ordinary TypeScript code.
 */
export class DeterministicOrderEngine implements OrderingEngineAdapter {
  readonly name = "local-deterministic-order-engine";

  constructor(private readonly config: OrderEngineConfig = DEFAULT_ORDER_ENGINE_CONFIG) {}

  /**
   * Computes exact integer-cent subtotal, tax, total, and item count for a cart.
   * Never uses floating-point dollar arithmetic.
   */
  quote(cart: Cart, _menu: MenuSnapshotV1, taxRateBps: number): OrderQuote {
    let subtotalCents = 0;
    let itemCount = 0;

    for (const line of cart.items) {
      const modifiersUnitCents = line.modifiers.reduce((sum, m) => sum + m.priceCents, 0);
      subtotalCents += (line.unitPriceCents + modifiersUnitCents) * line.qty;
      itemCount += line.qty;
    }

    const taxCents = Math.round((subtotalCents * taxRateBps) / 10_000);
    const totalCents = subtotalCents + taxCents;

    return {
      subtotalCents,
      taxCents,
      totalCents,
      itemCount,
    };
  }

  /**
   * Interface-level validation of a structured item selection by IDs.
   */
  validate(selection: ItemSelectionInput, menu: MenuSnapshotV1): ItemValidationResult {
    const errors: string[] = [];
    const item = menu.items.find((i) => i.id === selection.itemId);
    if (!item) {
      return { valid: false, errors: [`Item "${selection.itemId}" is not on the menu.`] };
    }
    if (!item.available || item.is86) {
      return { valid: false, errors: [`${item.name} is currently unavailable today.`] };
    }
    if (!Number.isInteger(selection.qty) || selection.qty < 1) {
      errors.push("Quantity must be a positive whole number.");
    }

    let unitPriceCents = 0;
    if (item.sizes && item.sizes.length > 0) {
      if (!selection.sizeId) {
        errors.push(`A size is required for ${item.name}.`);
      } else {
        const size = item.sizes.find((s) => s.id === selection.sizeId);
        if (!size) {
          errors.push(`Size "${selection.sizeId}" is not valid for ${item.name}.`);
        } else if (!size.available || size.is86) {
          errors.push(`Size ${size.name} for ${item.name} is unavailable today.`);
        } else {
          unitPriceCents = size.priceCents;
        }
      }
    } else if (item.priceCents !== undefined) {
      unitPriceCents = item.priceCents;
    }

    const groupsById = new Map(menu.modifierGroups.map((g) => [g.id, g]));
    const countsByGroup = new Map<string, number>();
    let modifiersTotalCents = 0;

    for (const sel of selection.selectedModifiers) {
      if (!item.modifierGroupIds.includes(sel.groupId)) {
        errors.push(`Modifier group "${sel.groupId}" is not allowed for ${item.name}.`);
        continue;
      }
      const group = groupsById.get(sel.groupId);
      const opt = group?.options.find((o) => o.id === sel.optionId);
      if (!group || !opt) {
        errors.push(`Modifier "${sel.optionId}" is not valid for ${item.name}.`);
        continue;
      }
      if (!opt.available || opt.is86) {
        errors.push(`Modifier "${opt.name}" is unavailable today.`);
        continue;
      }
      countsByGroup.set(sel.groupId, (countsByGroup.get(sel.groupId) ?? 0) + 1);
      modifiersTotalCents += opt.priceCents;
    }

    for (const groupId of item.modifierGroupIds) {
      const group = groupsById.get(groupId);
      if (!group) continue;
      const count = countsByGroup.get(groupId) ?? 0;
      if (count < group.min) {
        errors.push(`${group.name} requires at least ${group.min} selection(s).`);
      }
      if (count > group.max) {
        errors.push(`You can pick up to ${group.max} for ${group.name}.`);
      }
    }

    if (selection.note && !item.allowNotes) {
      errors.push(`${item.name} does not allow custom kitchen notes.`);
    }

    return {
      valid: errors.length === 0,
      errors,
      unitPriceCents: errors.length === 0 ? unitPriceCents : undefined,
      modifiersTotalCents: errors.length === 0 ? modifiersTotalCents : undefined,
    };
  }

  /**
   * Builds a validated `CartItem` from natural tool arguments (item name/id, size, modifiers, qty, note).
   * Enforces every Section 9 rule deterministically.
   */
  buildValidatedCartItem(
    input: AddOrChangeItemInput,
    menu: MenuSnapshotV1,
    existingLineId?: string
  ): AddOrChangeItemOutcome {
    const qty = input.qty ?? 1;
    if (!Number.isInteger(qty) || qty < 1) {
      return {
        ok: false,
        code: "INVALID_QUANTITY",
        message: "Quantity must be a whole number of at least 1.",
      };
    }

    if (qty > this.config.largeQuantityConfirmThreshold && !input.confirmedLargeQty) {
      return {
        ok: false,
        code: "CONFIRM_LARGE_QUANTITY",
        message: `Just to double-check, did you want ${qty} of "${input.itemQuery}"? Please confirm that quantity before I add it.`,
      };
    }

    const resolved = resolveMenuItem(menu, input.itemQuery);
    if (resolved.kind === "not_found") {
      return {
        ok: false,
        code: "ITEM_NOT_FOUND",
        message: `We don't have "${input.itemQuery}" on the menu. Our categories are: ${resolved.suggestedCategories.join(", ")}.`,
      };
    }
    if (resolved.kind === "ambiguous") {
      return {
        ok: false,
        code: "ITEM_AMBIGUOUS",
        message: `Did you mean ${resolved.candidates.map((c) => c.name).join(" or ")}?`,
        candidates: resolved.candidates.map((c) => ({ id: c.id, name: c.name })),
      };
    }

    const item = resolved.item;

    // 86 / availability check (Section 9, S5)
    if (!item.available || item.is86) {
      const alternatives = sameCategoryAlternatives(menu, item, 3);
      const altNames = alternatives.map((a) => a.name).join(", ");
      return {
        ok: false,
        code: "UNAVAILABLE_86",
        message: altNames
          ? `Sorry, ${item.name} is not available today. From the same section we have ${altNames}.`
          : `Sorry, ${item.name} is not available today.`,
        alternatives,
      };
    }

    // Size validation (Section 9)
    let sizeId: string | null = null;
    let sizeCopy: string | null = null;
    let unitPriceCents: number;

    if (item.sizes && item.sizes.length > 0) {
      const availableSizes = item.sizes.filter((s) => s.available && !s.is86);
      if (!input.sizeQuery) {
        return {
          ok: false,
          code: "SIZE_REQUIRED",
          message: `What size would you like for ${item.name}? Options are ${availableSizes.map((s) => `${s.name} (${formatPriceSpoken(s.priceCents)})`).join(", ")}.`,
          availableSizes: availableSizes.map((s) => ({
            id: s.id,
            name: s.name,
            spokenPrice: formatPriceSpoken(s.priceCents),
          })),
        };
      }

      const matchedSize = resolveSize(item, input.sizeQuery);
      if (!matchedSize) {
        return {
          ok: false,
          code: "SIZE_INVALID",
          message: `"${input.sizeQuery}" isn't a size for ${item.name}. Available sizes are ${availableSizes.map((s) => s.name).join(", ")}.`,
          availableSizes: availableSizes.map((s) => ({
            id: s.id,
            name: s.name,
            spokenPrice: formatPriceSpoken(s.priceCents),
          })),
        };
      }
      if (!matchedSize.available || matchedSize.is86) {
        return {
          ok: false,
          code: "UNAVAILABLE_86",
          message: `Sorry, the ${matchedSize.name} size of ${item.name} is unavailable today.`,
          availableSizes: availableSizes.map((s) => ({
            id: s.id,
            name: s.name,
            spokenPrice: formatPriceSpoken(s.priceCents),
          })),
        };
      }

      sizeId = matchedSize.id;
      sizeCopy = matchedSize.name;
      unitPriceCents = matchedSize.priceCents;
    } else if (item.priceCents !== undefined) {
      unitPriceCents = item.priceCents;
    } else {
      return {
        ok: false,
        code: "UNAVAILABLE_86",
        message: `Sorry, ${item.name} is currently unavailable.`,
      };
    }

    // Modifier resolution & rule enforcement (min, max, defaults, pricing, availability)
    const groupsById = new Map(menu.modifierGroups.map((g) => [g.id, g]));
    const allowedGroups = item.modifierGroupIds
      .map((gid) => groupsById.get(gid))
      .filter((g): g is ModifierGroup => Boolean(g));

    const selectionsByGroup = new Map<string, CartItemModifier[]>();
    for (const g of allowedGroups) {
      selectionsByGroup.set(g.id, []);
    }

    for (const reqMod of input.modifiers ?? []) {
      let matchedGroup: ModifierGroup | undefined;
      let matchedOpt: ModifierOption | null = null;

      if (reqMod.groupId) {
        matchedGroup = allowedGroups.find((g) => g.id === reqMod.groupId);
        if (matchedGroup) {
          matchedOpt = resolveOptionInGroup(matchedGroup, reqMod.optionQuery);
        }
      } else {
        for (const g of allowedGroups) {
          const opt = resolveOptionInGroup(g, reqMod.optionQuery);
          if (opt) {
            matchedGroup = g;
            matchedOpt = opt;
            break;
          }
        }
      }

      if (!matchedGroup || !matchedOpt) {
        return {
          ok: false,
          code: "MODIFIER_INVALID",
          message: `"${reqMod.optionQuery}" is not a listed modifier for ${item.name}.`,
        };
      }
      if (!matchedOpt.available || matchedOpt.is86) {
        return {
          ok: false,
          code: "MODIFIER_UNAVAILABLE",
          message: `Sorry, ${matchedOpt.name} is not available today.`,
        };
      }

      selectionsByGroup.get(matchedGroup.id)!.push({
        modifierGroupId: matchedGroup.id,
        modifierOptionId: matchedOpt.id,
        nameCopy: matchedOpt.name,
        priceCents: matchedOpt.priceCents,
      });
    }

    // Validate min / max on every modifier group for this item
    for (const group of allowedGroups) {
      const selected = selectionsByGroup.get(group.id)!;

      if (selected.length < group.min) {
        if (input.useDefaultsForRequired && group.defaultOptionIds.length >= group.min) {
          for (const defId of group.defaultOptionIds) {
            const defOpt = group.options.find((o) => o.id === defId && o.available && !o.is86);
            if (defOpt && !selected.some((s) => s.modifierOptionId === defOpt.id)) {
              selected.push({
                modifierGroupId: group.id,
                modifierOptionId: defOpt.id,
                nameCopy: defOpt.name,
                priceCents: defOpt.priceCents,
              });
            }
          }
        }
      }

      if (selected.length < group.min) {
        const availableOpts = group.options.filter((o) => o.available && !o.is86);
        const defaultNames = group.defaultOptionIds
          .map((id) => group.options.find((o) => o.id === id)?.name)
          .filter((n): n is string => Boolean(n));
        return {
          ok: false,
          code: "MISSING_REQUIRED_MODIFIER",
          message: `For ${item.name}, please choose ${group.min === 1 ? "a" : `at least ${group.min}`} ${group.name}: ${availableOpts.map((o) => o.name).join(", ")}.`,
          missingGroup: {
            id: group.id,
            name: group.name,
            min: group.min,
            max: group.max,
            defaultNames,
            options: availableOpts.map((o) => ({
              id: o.id,
              name: o.name,
              spokenPrice: formatPriceSpoken(o.priceCents),
            })),
          },
        };
      }

      if (selected.length > group.max) {
        return {
          ok: false,
          code: "MODIFIER_MAX_EXCEEDED",
          message: `You can pick up to ${group.max} ${group.max === 1 ? "option" : "options"} for ${group.name}.`,
        };
      }
    }

    // Kitchen note validation
    const cleanNote = input.note ? input.note.trim().slice(0, 200) : null;
    if (cleanNote && !item.allowNotes) {
      return {
        ok: false,
        code: "NOTES_NOT_ALLOWED",
        message: `${item.name} doesn't support custom kitchen notes.`,
      };
    }

    const modifiers = allowedGroups.flatMap((g) => selectionsByGroup.get(g.id)!);

    return {
      ok: true,
      message: `Validated ${qty} x ${sizeCopy ? `${sizeCopy} ` : ""}${item.name}.`,
      item: {
        lineId: existingLineId ?? crypto.randomUUID(),
        itemRef: item.id,
        nameCopy: item.name,
        sizeId,
        sizeCopy,
        qty,
        unitPriceCents,
        modifiers,
        note: cleanNote,
      },
    };
  }

  /**
   * Checks whether a cart exceeds the restaurant's max order value or item count limit (Section 9, S16).
   */
  checkOrderLimits(
    cart: Cart,
    menu: MenuSnapshotV1,
    taxRateBps: number,
    maxOrderCents: number
  ): { ok: true; quote: OrderQuote } | { ok: false; quote: OrderQuote; message: string } {
    const quote = this.quote(cart, menu, taxRateBps);
    if (quote.totalCents > maxOrderCents) {
      return {
        ok: false,
        quote,
        message: `That order total (${formatPriceSpoken(quote.totalCents)}) is above our phone order limit of ${formatPriceSpoken(maxOrderCents)}, so I'll need to transfer you to staff to handle it.`,
      };
    }
    if (quote.itemCount > this.config.maxOrderItemCount) {
      return {
        ok: false,
        quote,
        message: `That order has ${quote.itemCount} items, which is above our phone limit of ${this.config.maxOrderItemCount}. Let me transfer you to staff.`,
      };
    }
    return { ok: true, quote };
  }

  /**
   * Satisfies `OrderingEngineAdapter.place` for standalone calls; persisted order creation
   * in Phase 2 runs through `OrderToolExecutor` + `CallStore.confirmOrderIdempotent`.
   */
  async place(cart: Cart, callId: string, idempotencyKey: string): Promise<ConfirmedOrder> {
    const now = new Date().toISOString();
    const subtotalCents = cart.items.reduce(
      (sum, line) =>
        sum +
        (line.unitPriceCents + line.modifiers.reduce((ms, m) => ms + m.priceCents, 0)) * line.qty,
      0
    );
    return {
      id: crypto.randomUUID(),
      restaurantId: cart.restaurantId,
      callId,
      orderNumber: 1,
      status: "confirmed",
      idempotencyKey,
      customerFirstName: cart.customerFirstName ?? "Guest",
      callbackHash: null,
      pickupAt: cart.pickupAt ?? now,
      isScheduled: cart.isScheduled,
      subtotalCents,
      taxCents: 0,
      totalCents: subtotalCents,
      payment: "pay_at_pickup",
      menuSnapshotId: cart.menuSnapshotId,
      readbackConfirmedAt: now,
      externalRef: null,
      items: cart.items,
      createdAt: now,
    };
  }
}
