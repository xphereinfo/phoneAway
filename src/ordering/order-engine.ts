import type {
  ItemSelectionInput,
  ItemValidationResult,
  OrderingEngineAdapter,
} from "../adapters/ordering-engine.js";
import { interpretMenuRank, rankMenuQuery } from "../menu/menu-match-index.js";
import {
  allowsFuzzyTokenMatch,
  callerExplicitlyNamedItem,
  normalizeMenuQuerySynonyms,
  searchMenu,
} from "../menu/menu-search.js";
import { formatPriceSpoken } from "../menu/spoken-format.js";
import { speakOrderDetails } from "./spoken-order.js";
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
    | "MODIFIER_AMBIGUOUS"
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

const SIZE_ONLY_WORDS = new Set(["small", "medium", "large", "regular", "half", "full"]);

/** "a large pizza" is still just "pizza". A named pizza keeps its other words. */
export function stripSizeWords(qNorm: string): string {
  return qNorm
    .replace(/^(?:a|an|the|one|some|any)\s+/, "")
    .split(" ")
    .filter((word) => word && !SIZE_ONLY_WORDS.has(word) && !/^\d+$/.test(word))
    .join(" ")
    .trim();
}

function findGenericCategoryCandidates(menu: MenuSnapshotV1, qNorm: string): MenuItem[] {
  const bare = stripSizeWords(qNorm);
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
  //    "a large pizza" is the same kind of guess: large is a size, not a pizza name.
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

  // 4. Menu-generated alias, edit-distance, and phonetic index (built at menu load).
  const indexed = interpretMenuRank(rankMenuQuery(menu, trimmed));
  if (indexed?.kind === "matched") return { kind: "matched", item: indexed.item };
  if (indexed?.kind === "ambiguous") return { kind: "ambiguous", candidates: indexed.candidates };

  // 5. Token overlap via lexical search when the index is not confident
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

  // 6. Fuzzy edit-distance match on item name tokens or nicknames (handles "margarita" -> "margherita")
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
  /^(extra|more|light|less|easy|heavy|double|no|without|hold(\s+the)?|skip(\s+the)?|drop(\s+the)?|forget(\s+the)?|scratch(\s+the)?|leave\s+off(\s+the)?|add\s+extra|add\s+more|lots?\s+of)\s+[a-z][a-z\s'-]{1,40}$|\b(on\s+the\s+side|well\s+done|extra\s+crispy|crispy|cut\s+in\s+half|sliced|no\s+ice|light\s+ice|allergy|allergic)\b|\b(?:creamy(?:\s+caesar)?|caesar|ranch|balsamic|italian|blue\s+cheese|thousand\s+island|honey\s+mustard|oil\s+and\s+vinegar|lemon\s+herb|house|side)\s+dressing\b|\bdressing\s+on\s+the\s+side\b/i;

/**
 * Recognizes kitchen/preparation requests like "extra sauce", "more sauce", "no onions",
 * "light mayo", "sauce on the side", or "creamy dressing" (when no dressing modifier group exists)
 * that should be saved as a kitchen note on the item rather than rejected as a missing paid option.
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

const OPTION_QUERY_FILLERS = new Set([
  "please",
  "thanks",
  "thank",
  "with",
  "and",
  "the",
  "side",
  "for",
  "just",
  "get",
  "want",
  "like",
  "medium",
  "rare",
  "well",
  "done",
  "confirm",
  "order",
  "burger",
  "smash",
  "double",
  "plus",
  "instead",
  "note",
  "allergy",
  "please",
]);

const WEAK_PREP_ONLY_WORDS = new Set([
  "grilled",
  "seared",
  "herb",
  "crispy",
  "dressing",
  "protein",
  "add",
  "choice",
  "style",
  "classic",
]);

/**
 * A short nickname such as "fries" matches "fries" or "fries please".
 * It does not match "seasoned fries": the extra word is a qualifier neither option owns.
 */
function optionLooseMatch(queryNorm: string, querySing: string, option: ModifierOption): boolean {
  const names = [option.name, ...(option.spokenNicknames ?? [])];
  const allowed = new Set<string>();
  for (const raw of names) {
    for (const word of norm(raw).split(" ")) {
      if (word) allowed.add(word);
    }
  }
  const queryHasNonPrepWord = queryNorm
    .split(" ")
    .some((w) => w.length >= 3 && !WEAK_PREP_ONLY_WORDS.has(w));
  for (const raw of names) {
    const n = norm(raw);
    const nSing = singularizePhrase(raw);
    if (!n) continue;
    if (queryNorm === n || querySing === nSing) return true;
    if (
      queryHasNonPrepWord &&
      ((n.includes(queryNorm) && queryNorm.length >= 4) ||
        (nSing.includes(querySing) && querySing.length >= 4))
    ) {
      return true;
    }
    if (queryNorm.includes(n) || querySing.includes(nSing)) {
      const extras = queryNorm
        .split(" ")
        .filter((word) => word.length >= 4 && !allowed.has(word) && !OPTION_QUERY_FILLERS.has(word));
      if (extras.length === 0) return true;
    }
  }
  return false;
}

const WEAK_MODIFIER_WORDS = new Set([
  "fries",
  "fry",
  "side",
  "sides",
  "rings",
  "ring",
  "salad",
  "sauce",
  "house",
  "crispy",
  "sea",
  "salt",
  "choice",
  "style",
  "classic",
  "grilled",
  "seared",
  "herb",
  "dressing",
  "protein",
  "add",
]);

/**
 * Options in one group that the caller's words could mean.
 * One strong match (sweet potato, onion) is a choice. Two fries and only the word "fries" is a question.
 */
function phraseAppears(speechNorm: string, phrase: string): boolean {
  const normalized = norm(phrase);
  if (!normalized) return false;
  return ` ${speechNorm} `.includes(` ${normalized} `);
}

export function modifierOptionsFittingSpeech(
  group: ModifierGroup,
  speech: string,
  menu?: MenuSnapshotV1
): ModifierOption[] {
  const speechNorm = norm(speech);
  if (!speechNorm) return [];
  const speechWords = new Set(speechNorm.split(" ").filter((word) => word.length >= 3));
  const available = group.options.filter((option) => option.available && !option.is86);

  const phraseHits = available.filter((option) => {
    const phrases = [option.name, ...(option.spokenNicknames ?? [])].filter((phrase) => {
      const words = norm(phrase).split(" ").filter(Boolean);
      if (words.length >= 2) return true;
      return words.length === 1 && !WEAK_MODIFIER_WORDS.has(words[0]!);
    });
    return phrases.some((phrase) => phraseAppears(speechNorm, phrase));
  });
  if (phraseHits.length === 1) return phraseHits;
  // Several options were each named on purpose ("buffalo, honey bbq, and garlic").
  // That is a max-choice problem, not an ambiguous guess.
  if (phraseHits.length > 1) return [];

  const otherItemWords = new Set<string>();
  const otherGroupWords = new Set<string>();
  if (menu) {
    for (const item of menu.items) {
      for (const nickname of item.spokenNicknames) {
        const normalized = norm(nickname);
        if (normalized && !normalized.includes(" ")) otherItemWords.add(normalized);
      }
    }
    for (const other of menu.modifierGroups) {
      if (other.id === group.id) continue;
      for (const option of other.options) {
        for (const word of norm(option.name).split(" ")) {
          if (word.length >= 4) otherGroupWords.add(word);
        }
      }
    }
  }
  const bareNickname = available.filter((option) =>
    (option.spokenNicknames ?? []).some((nickname) => {
      const nick = norm(nickname);
      if (!nick || !phraseAppears(speechNorm, nick)) return false;
      const allowed = new Set(norm(option.name).split(" ").concat(nick.split(" ")));
      const words = speechNorm.split(" ");
      const nickWords = nick.split(" ");
      let windowWords = words;
      for (let i = 0; i <= words.length - nickWords.length; i++) {
        if (nickWords.every((word, offset) => words[i + offset] === word)) {
          windowWords = words.slice(Math.max(0, i - 2), i + nickWords.length + 1);
          break;
        }
      }
      const extras = windowWords.filter(
        (word) =>
          word.length >= 4 &&
          !allowed.has(word) &&
          !OPTION_QUERY_FILLERS.has(word) &&
          !otherItemWords.has(word) &&
          !otherGroupWords.has(word)
      );
      return extras.length === 0;
    })
  );
  if (bareNickname.length === 1) return bareNickname;

  const scored = available
    .map((option) => {
      const words = norm(option.name)
        .split(" ")
        .filter((word) => word.length >= 3);
      const optionWordSet = new Set(words);
      const speechList = speechNorm.split(" ");
      const strong: string[] = [];
      for (let index = 0; index < speechList.length; index++) {
        const word = speechList[index]!;
        if (!optionWordSet.has(word) || WEAK_MODIFIER_WORDS.has(word) || word.length < 4) continue;
        const prev = speechList[index - 1];
        const next = speechList[index + 1];
        const stuckToAnotherPhrase =
          (prev && prev.length >= 3 && !optionWordSet.has(prev) && !OPTION_QUERY_FILLERS.has(prev)) ||
          (next && next.length >= 3 && !optionWordSet.has(next) && !OPTION_QUERY_FILLERS.has(next));
        if (stuckToAnotherPhrase) continue;
        strong.push(word);
      }
      const weak = words.filter((word) => speechWords.has(word) && !WEAK_PREP_ONLY_WORDS.has(word));
      return { option, strong: strong.length, weak: weak.length };
    })
    .filter((entry) => entry.strong > 0 || entry.weak > 0);

  const bestStrong = scored.reduce((max, entry) => Math.max(max, entry.strong), 0);
  if (bestStrong > 0) {
    return scored.filter((entry) => entry.strong === bestStrong).map((entry) => entry.option);
  }
  const weakHits = scored.filter((entry) => entry.weak > 0);
  if (weakHits.length >= 2) return weakHits.map((entry) => entry.option);
  if (weakHits.length === 1) return [weakHits[0]!.option];
  return [];
}

/**
 * The caller's words fit more than one item, and they did not actually name `chosen`.
 * Returns those items so the agent asks instead of keeping the model's guess.
 */
export function unnamedAmbiguousTarget(
  menu: MenuSnapshotV1,
  callerText: string,
  chosen: MenuItem
): MenuItem[] | null {
  if (!callerText.trim()) return null;
  if (callerExplicitlyNamedItem(callerText, chosen)) return null;
  const clauses = callerText
    .split(/(?:[.;!?]+|,\s*(?:and|plus|also)\b|\band\b|\bplus\b)/i)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length >= 3);
  const pieces = clauses.length > 0 ? clauses : [callerText];
  for (const piece of pieces) {
    const focused = stripSizeWords(norm(piece))
      .split(" ")
      .filter(
        (word) =>
          word &&
          !OPTION_QUERY_FILLERS.has(word) &&
          !["i", "id", "wed", "want", "like", "order", "get", "have", "can", "could", "please", "just", "me"].includes(
            word
          )
      )
      .join(" ");
    const resolved = resolveMenuItem(menu, focused || piece);
    if (resolved.kind !== "ambiguous") continue;
    if (!resolved.candidates.some((candidate) => candidate.id === chosen.id)) continue;
    const named = resolved.candidates.filter(
      (candidate) =>
        callerExplicitlyNamedItem(piece, candidate) || callerExplicitlyNamedItem(callerText, candidate)
    );
    if (named.length === 1) continue;
    return resolved.candidates;
  }
  return null;
}

export function resolveOptionInGroup(
  group: ModifierGroup,
  optionQuery: string
): ModifierOption | null {
  if (typeof optionQuery !== "string") return null;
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

  const partial = group.options.filter((o) => optionLooseMatch(q, qSing, o));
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

function rankModifierOverlaps(
  groups: ModifierGroup[],
  optionQuery: string
): Array<{ group: ModifierGroup; option: ModifierOption; score: number }> {
  const qTokens = singularizePhrase(optionQuery)
    .split(" ")
    .filter((w) => w.length >= 3 && !["with", "the", "and", "for", "side", "please"].includes(w));
  if (qTokens.length === 0) return [];

  const ranked: Array<{ group: ModifierGroup; option: ModifierOption; score: number }> = [];
  for (const group of groups) {
    for (const opt of group.options) {
      if (!opt.available || opt.is86) continue;
      const optTokens = new Set(singularizePhrase(opt.name).split(" ").filter((w) => w.length >= 3));
      const overlap = qTokens.filter((t) => optTokens.has(t)).length;
      if (overlap > 0) ranked.push({ group, option: opt, score: overlap });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.option.name.localeCompare(b.option.name));
  return ranked;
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
      if (availableSizes.length === 0) {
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
          availableSizes: [],
        };
      }
      if (qty > this.config.largeQuantityConfirmThreshold && !input.confirmedLargeQty) {
        return {
          ok: false,
          code: "CONFIRM_LARGE_QUANTITY",
          resolvedItem: resolvedItemRef,
          message: `Just to double-check, did you want ${qty} of "${input.itemQuery}"? Please confirm that quantity before I add it.`,
        };
      }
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
      if (qty > this.config.largeQuantityConfirmThreshold && !input.confirmedLargeQty) {
        return {
          ok: false,
          code: "CONFIRM_LARGE_QUANTITY",
          resolvedItem: resolvedItemRef,
          message: `Just to double-check, did you want ${qty} of "${input.itemQuery}"? Please confirm that quantity before I add it.`,
        };
      }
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
        const ranked = rankModifierOverlaps(allowedGroups, reqMod.optionQuery);
        const bestScore = ranked[0]?.score ?? 0;
        const tied = ranked.filter((entry) => entry.score === bestScore && entry.group.id === ranked[0]?.group.id);
        if (tied.length >= 2) {
          const names = tied.map((entry) => entry.option.name);
          return {
            ok: false,
            code: "MODIFIER_AMBIGUOUS",
            resolvedItem: resolvedItemRef,
            message: `Did you mean ${joinSpokenList(names, "or")}?`,
            candidates: names.map((name) => ({ id: name, name })),
          };
        }
        const closest = tied[0];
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
    const detailPhrase = speakOrderDetails(modifiers, cleanNote);
    const qtyPrefix = qty === 1 ? "a" : `${qty}`;

    return {
      ok: true,
      resolvedItem: resolvedItemRef,
      message: `Got it, I added ${qtyPrefix} ${sizeCopy ? `${sizeCopy} ` : ""}${item.name}${
        detailPhrase ? `, ${detailPhrase}` : ""
      }.`,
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
