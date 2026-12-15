import type {
  ItemSelectionInput,
  ItemValidationResult,
  OrderingEngineAdapter,
} from "../adapters/ordering-engine.js";
import { allowsFuzzyTokenMatch, normalizeMenuQuerySynonyms, searchMenu } from "../menu/menu-search.js";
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
  resolvedItem?: { id: string; name: string };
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

function joinSpokenList(items: string[], conjunction: "or" | "and" = "or"): string {
  const clean = items.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0]!;
  if (clean.length === 2) return `${clean[0]} ${conjunction} ${clean[1]}`;
  return `${clean.slice(0, -1).join(", ")}, ${conjunction} ${clean[clean.length - 1]}`;
}

function formatMissingModifierQuestion(
  itemName: string,
  group: ModifierGroup,
  optionNames: string[]
): string {
  const spokenOpts = joinSpokenList(
    optionNames.map((o) => o.toLowerCase()),
    "or"
  );
  const groupLower = group.name.trim().toLowerCase();
  if (groupLower.includes("cook temp")) {
    return `How would you like the ${itemName} cooked: ${spokenOpts}?`;
  }
  if (groupLower.includes("side")) {
    return `What side would you like with the ${itemName}: ${spokenOpts}?`;
  }
  if (groupLower.includes("dressing")) {
    return `What dressing would you like with the ${itemName}: ${spokenOpts}?`;
  }
  if (groupLower.includes("sauce")) {
    return `Which sauce would you like on the ${itemName}: ${spokenOpts}?`;
  }
  if (groupLower.includes("bread")) {
    return `What bread would you like for the ${itemName}: ${spokenOpts}?`;
  }
  if (groupLower.includes("spice")) {
    return `What spice level would you like for the ${itemName}: ${spokenOpts}?`;
  }
  if (group.min > 1) {
    return `Which ${group.min} ${groupLower} options would you like for the ${itemName}: ${spokenOpts}?`;
  }
  return `What ${groupLower} would you like for the ${itemName}: ${spokenOpts}?`;
}

function norm(s: string): string {
  return normalizeMenuQuerySynonyms(s)
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function singularizeWord(w: string): string {
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("es") && w.length > 4 && /(?:ch|sh|x|z|s)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function singularizePhrase(s: string): string {
  return norm(s)
    .split(" ")
    .filter(Boolean)
    .map(singularizeWord)
    .join(" ");
}

const GENERIC_CATEGORY_ALIASES: Record<string, string[]> = {
  burger: ["burgers"],
  burgers: ["burgers"],
  hamburger: ["burgers"],
  hamburgers: ["burgers"],
  pizza: ["pizzas"],
  pizzas: ["pizzas"],
  salad: ["salads"],
  salads: ["salads"],
  sandwich: ["sandwiches"],
  sandwiches: ["sandwiches"],
  wrap: ["wraps", "sandwiches"],
  wraps: ["wraps", "sandwiches"],
  starter: ["starters"],
  starters: ["starters"],
  appetizer: ["starters", "appetizers"],
  appetizers: ["starters", "appetizers"],
  entree: ["entrees"],
  entrees: ["entrees"],
  side: ["sides"],
  sides: ["sides"],
  drink: ["drinks", "beverages"],
  drinks: ["drinks", "beverages"],
  beverage: ["drinks", "beverages"],
  beverages: ["drinks", "beverages"],
  dessert: ["desserts"],
  desserts: ["desserts"],
};

function findGenericCategoryCandidates(menu: MenuSnapshotV1, qNorm: string): MenuItem[] {
  const bare = qNorm.replace(/^(?:a|an|the|one|some|any)\s+/, "").trim();
  if (!bare || bare.includes(" ")) return [];
  const aliasTargets = GENERIC_CATEGORY_ALIASES[bare];
  const bareSingular = singularizeWord(bare);

  const matchingCategoryIds = new Set<string>();
  for (const cat of menu.categories) {
    const catNorm = norm(cat.name);
    const catWords = catNorm.split(" ").filter(Boolean);
    const matchesAlias = aliasTargets?.some((a) => catNorm.includes(a)) ?? false;
    const matchesName =
      catNorm === bare ||
      catWords.some((cw) => cw === bare || singularizeWord(cw) === bareSingular);
    if (matchesAlias || matchesName) {
      matchingCategoryIds.add(cat.id);
    }
  }
  if (matchingCategoryIds.size === 0) return [];

  const available = menu.items.filter(
    (i) => matchingCategoryIds.has(i.categoryId) && i.available && !i.is86
  );
  return available.length >= 2 ? available : [];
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
 * 2. Generic category noun check (e.g. "burger" when multiple burgers exist -> ambiguous, never pick silently)
 * 3. Exact normalized name or spoken nickname match
 * 4. Close fuzzy match (searchMenu + Levenshtein check for typos like "margarita")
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

  // 2. Generic category word matching >= 2 available items (Fix 2b: "I want to order a burger" must
  //    ask which burger instead of silently picking Cedar Classic Cheeseburger via its "burger" nickname).
  const categoryCandidates = findGenericCategoryCandidates(menu, qNorm);
  if (categoryCandidates.length >= 2) {
    return { kind: "ambiguous", candidates: categoryCandidates };
  }

  // 3. Exact normalized name or spoken nickname
  const exactMatches = menu.items.filter(
    (i) => norm(i.name) === qNorm || i.spokenNicknames.some((nick) => norm(nick) === qNorm)
  );
  if (exactMatches.length === 1) {
    return { kind: "matched", item: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return { kind: "ambiguous", candidates: exactMatches };
  }

  // 4. Token/substring match via searchMenu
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

  // 5. Fuzzy edit-distance match on item name tokens or nicknames (handles "margarita" -> "margherita")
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
        if (allowsFuzzyTokenMatch(qNorm, phrase)) {
          const fullDist = editDistance(qNorm, phrase);
          if (fullDist <= fullLimit && fullDist < bestDist) bestDist = fullDist;
        }

        for (const qt of qTokens) {
          if (!allowsFuzzyTokenMatch(qt, phrase)) continue;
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

const KITCHEN_NOTE_PHRASE_REGEX =
  /^(extra|more|light|less|easy|heavy|double|no|without|hold(\s+the)?|skip(\s+the)?|drop(\s+the)?|forget(\s+the)?|scratch(\s+the)?|leave\s+off(\s+the)?|add\s+extra|add\s+more|lots?\s+of)\s+[a-z][a-z\s'-]{1,40}$|\b(on\s+the\s+side|well\s+done|extra\s+crispy|crispy|cut\s+in\s+half|sliced|no\s+ice|light\s+ice|allergy|allergic)\b/i;

/**
 * Recognizes kitchen/preparation requests like "extra sauce", "more sauce", "no onions",
 * "light mayo", or "sauce on the side" that should be saved as a kitchen note on the item
 * rather than rejected as a missing paid modifier option (Fix 2).
 */
export function isKitchenNotePhrase(phrase: string): boolean {
  const cleaned = phrase.trim();
  if (!cleaned || cleaned.length > 60) return false;
  return KITCHEN_NOTE_PHRASE_REGEX.test(cleaned);
}

export function mergeKitchenNotes(
  existingNote: string | null | undefined,
  additions: string[]
): string | null {
  const parts: string[] = [];
  const seen = new Set<string>();
  const addPart = (raw: string | null | undefined) => {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(trimmed);
  };
  if (existingNote) {
    for (const piece of existingNote.split(/\s*,\s*/)) {
      addPart(piece);
    }
  }
  for (const add of additions) {
    addPart(add);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

export function resolveOptionInGroup(
  group: ModifierGroup,
  optionQuery: string
): ModifierOption | null {
  const trimmed = optionQuery.trim();
  if (!trimmed) return null;
  const byId = group.options.find((o) => o.id === trimmed);
  if (byId) return byId;

  const q = norm(trimmed);
  if (!q) return null;
  const exact = group.options.find(
    (o) => norm(o.name) === q || (o.spokenNicknames ?? []).some((n) => norm(n) === q)
  );
  if (exact) return exact;

  const qSing = singularizePhrase(trimmed);
  const exactSing = group.options.find(
    (o) =>
      singularizePhrase(o.name) === qSing ||
      (o.spokenNicknames ?? []).some((n) => singularizePhrase(n) === qSing)
  );
  if (exactSing) return exactSing;

  const partial = group.options.filter(
    (o) =>
      norm(o.name).includes(q) ||
      q.includes(norm(o.name)) ||
      singularizePhrase(o.name).includes(qSing) ||
      qSing.includes(singularizePhrase(o.name)) ||
      (o.spokenNicknames ?? []).some(
        (n) =>
          norm(n).includes(q) ||
          q.includes(norm(n)) ||
          singularizePhrase(n).includes(qSing) ||
          qSing.includes(singularizePhrase(n))
      )
  );
  if (partial.length === 1) return partial[0]!;

  // Multi-word overlap fallback (e.g. "Beer-Battered Onion Rings" -> "Crispy Onion Rings")
  const qWords = new Set(qSing.split(" ").filter((w) => w.length >= 3));
  if (qWords.size >= 2) {
    const scored = group.options
      .map((o) => {
        const optWords = singularizePhrase(o.name)
          .split(" ")
          .filter((w) => w.length >= 3);
        const hits = optWords.filter((w) => qWords.has(w)).length;
        return { opt: o, hits };
      })
      .filter((entry) => entry.hits >= 2)
      .sort((a, b) => b.hits - a.hits);
    if (scored.length === 1 || (scored.length > 1 && scored[0]!.hits > scored[1]!.hits)) {
      return scored[0]!.opt;
    }
  }

  return null;
}

function findClosestModifierOption(
  groups: ModifierGroup[],
  optionQuery: string
): { group: ModifierGroup; option: ModifierOption } | null {
  const qTokens = singularizePhrase(optionQuery)
    .split(" ")
    .filter((w) => w.length >= 3 && !["with", "the", "and", "for", "side"].includes(w));
  if (qTokens.length === 0) return null;

  let best: { group: ModifierGroup; option: ModifierOption; score: number } | null = null;
  for (const group of groups) {
    for (const opt of group.options) {
      if (!opt.available || opt.is86) continue;
      const optTokens = new Set(singularizePhrase(opt.name).split(" ").filter((w) => w.length >= 3));
      const overlap = qTokens.filter((t) => optTokens.has(t)).length;
      if (overlap > 0 && (!best || overlap > best.score)) {
        best = { group, option: opt, score: overlap };
      }
    }
  }
  return best ? { group: best.group, option: best.option } : null;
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
        message: `I didn't see ${input.itemQuery} on the menu. We have ${joinSpokenList(resolved.suggestedCategories, "and")}.`,
      };
    }
    if (resolved.kind === "ambiguous") {
      const names = resolved.candidates.map((c) => c.name);
      const message =
        names.length > 4
          ? `Sure! A few favorites are the ${joinSpokenList(names.slice(0, 4), "or")} — which one sounds good, or want to hear the rest?`
          : names.length >= 3
            ? `Sure! We have the ${joinSpokenList(names, "or")} — which one sounds good?`
            : `Did you mean ${joinSpokenList(names, "or")}?`;
      return {
        ok: false,
        code: "ITEM_AMBIGUOUS",
        message,
        candidates: resolved.candidates.map((c) => ({ id: c.id, name: c.name })),
      };
    }

    const item = resolved.item;
    const resolvedItemRef = { id: item.id, name: item.name };

    // 86 / availability check (Section 9, S5)
    if (!item.available || item.is86) {
      const alternatives = sameCategoryAlternatives(menu, item, 3);
      const altNames = joinSpokenList(alternatives.map((a) => a.name), "or");
      return {
        ok: false,
        code: "UNAVAILABLE_86",
        resolvedItem: resolvedItemRef,
        message: altNames
          ? `Sorry, we're out of the ${item.name} today. Instead we have ${altNames}.`
          : `Sorry, we're out of the ${item.name} today.`,
        alternatives,
      };
    }

    // Size validation (Section 9)
    let sizeId: string | null = null;
    let sizeCopy: string | null = null;
    let unitPriceCents: number;
    let sizeAsModifierCandidate: string | null = null;

    if (item.sizes && item.sizes.length > 0) {
      const availableSizes = item.sizes.filter((s) => s.available && !s.is86);
      if (!input.sizeQuery) {
        return {
          ok: false,
          code: "SIZE_REQUIRED",
          resolvedItem: resolvedItemRef,
          message: `What size would you like for the ${item.name}? We have ${joinSpokenList(availableSizes.map((s) => `${s.name} for ${formatPriceSpoken(s.priceCents)}`), "and")}.`,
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
          resolvedItem: resolvedItemRef,
          message: `We don't have ${input.sizeQuery} for the ${item.name} — available sizes are ${joinSpokenList(availableSizes.map((s) => s.name), "or")}.`,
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
          resolvedItem: resolvedItemRef,
          message: `Sorry, we're out of the ${matchedSize.name} size of the ${item.name} today.`,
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
      if (input.sizeQuery && input.sizeQuery.trim().length > 0) {
        sizeAsModifierCandidate = input.sizeQuery.trim();
      }
    } else {
      return {
        ok: false,
        code: "UNAVAILABLE_86",
        resolvedItem: resolvedItemRef,
        message: `Sorry, the ${item.name} isn't available right now.`,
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

    const effectiveModifiers = [...(input.modifiers ?? [])];
    // If the model put a modifier value like "medium" into `size` for an item that has no sizes
    // (e.g. a burger with Cook Temperature), resolve it as a modifier when it matches an allowed group.
    if (sizeAsModifierCandidate) {
      const matchesAllowedModifier = allowedGroups.some(
        (g) => resolveOptionInGroup(g, sizeAsModifierCandidate!) !== null
      );
      if (matchesAllowedModifier) {
        effectiveModifiers.push({ optionQuery: sizeAsModifierCandidate });
      }
    }

    const demotedKitchenNotes: string[] = [];

    for (const reqMod of effectiveModifiers) {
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
        if (item.allowNotes && isKitchenNotePhrase(reqMod.optionQuery)) {
          demotedKitchenNotes.push(reqMod.optionQuery.trim().toLowerCase());
          continue;
        }
        const closest = findClosestModifierOption(allowedGroups, reqMod.optionQuery);
        const suggestion = closest
          ? `We don't have ${reqMod.optionQuery}, but we do have ${closest.option.name}${
              closest.group.name.toLowerCase().includes("side") ? " as a side" : ""
            } — would you like that instead?`
          : `We don't have ${reqMod.optionQuery} as an option for the ${item.name}.`;
        return {
          ok: false,
          code: "MODIFIER_INVALID",
          resolvedItem: resolvedItemRef,
          message: suggestion,
        };
      }
      if (!matchedOpt.available || matchedOpt.is86) {
        return {
          ok: false,
          code: "MODIFIER_UNAVAILABLE",
          resolvedItem: resolvedItemRef,
          message: `Sorry, we're out of ${matchedOpt.name} today.`,
        };
      }

      const groupSel = selectionsByGroup.get(matchedGroup.id)!;
      if (!groupSel.some((existing) => existing.modifierOptionId === matchedOpt!.id)) {
        groupSel.push({
          modifierGroupId: matchedGroup.id,
          modifierOptionId: matchedOpt.id,
          nameCopy: matchedOpt.name,
          priceCents: matchedOpt.priceCents,
        });
      }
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
          resolvedItem: resolvedItemRef,
          message: formatMissingModifierQuestion(
            item.name,
            group,
            availableOpts.map((o) => o.name)
          ),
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
          resolvedItem: resolvedItemRef,
          message: `You can pick up to ${group.max} ${group.max === 1 ? "option" : "options"} for ${group.name.toLowerCase()}.`,
        };
      }
    }

    // Kitchen note validation (includes any unmatched kitchen-note phrases demoted from modifiers)
    const mergedNote = mergeKitchenNotes(input.note, demotedKitchenNotes);
    const cleanNote = mergedNote ? mergedNote.slice(0, 200) : null;
    if (cleanNote && !item.allowNotes) {
      return {
        ok: false,
        code: "NOTES_NOT_ALLOWED",
        resolvedItem: resolvedItemRef,
        message: `We can't add custom notes to the ${item.name}.`,
      };
    }

    const modifiers = allowedGroups.flatMap((g) => selectionsByGroup.get(g.id)!);
    const modDesc =
      modifiers.length > 0 ? ` with ${joinSpokenList(modifiers.map((m) => m.nameCopy), "and")}` : "";
    const noteDesc = cleanNote ? `, and I noted ${cleanNote} for the kitchen` : "";
    const qtyPrefix = qty === 1 ? "a" : `${qty}`;

    return {
      ok: true,
      resolvedItem: resolvedItemRef,
      message: `Got it, I added ${qtyPrefix} ${sizeCopy ? `${sizeCopy} ` : ""}${item.name}${modDesc}${noteDesc}.`,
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
