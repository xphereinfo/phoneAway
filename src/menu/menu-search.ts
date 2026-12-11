import type { Restaurant } from "../types/domain.js";
import type { MenuItem, MenuSnapshotV1 } from "../types/menu.js";
import { checkOpeningHours } from "./hours.js";
import { ALLERGY_POLICY_LINE, formatPriceSpoken } from "./spoken-format.js";

export interface MenuSearchMatch {
  item: MenuItem;
  categoryName: string;
  score: number;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "do",
  "you",
  "youre",
  "have",
  "what",
  "whats",
  "is",
  "are",
  "am",
  "was",
  "were",
  "be",
  "been",
  "how",
  "hows",
  "much",
  "for",
  "of",
  "on",
  "in",
  "with",
  "to",
  "get",
  "can",
  "cant",
  "i",
  "im",
  "id",
  "ive",
  "we",
  "they",
  "it",
  "its",
  "this",
  "that",
  "thats",
  "my",
  "please",
  "tell",
  "me",
  "about",
  "your",
  "menu",
  "price",
  "cost",
  "any",
  "some",
  "so",
  "very",
  "really",
  "just",
  "too",
  "hi",
  "hey",
  "hello",
  "thanks",
  "thank",
  "good",
  "great",
  "nice",
  "fine",
  "well",
  "pretty",
  "today",
  "there",
  "here",
  "not",
  "no",
  "yes",
  "dont",
]);

/**
 * Normalizes common spoken menu synonyms and frequent telephony STT confusions so
 * "barbecue burger", "spooky barbecue burger", and "mushroom switch burger" resolve cleanly
 * across both `searchMenu` and `resolveMenuItem` (Fix 2d & 2g).
 */
export function normalizeMenuQuerySynonyms(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\b(?:barbeque|barbecue|bar-b-q|bar\s+b\s+q)\b/gi, "bbq")
    .replace(/\bsmokey\b/gi, "smoky")
    .replace(/\bspooky(?=\s+(?:bbq|burger|chicken|bacon|pizza|wings|sauce))/gi, "smoky")
    .replace(/\b(mushroom\s+)switch\b/gi, "$1swiss")
    .replace(/\bswitch(?=\s+(?:burger|cheese|melt|patty))/gi, "swiss")
    .replace(/\bchickn\b/gi, "chicken")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips explicit negative exclusions like ", not a cheeseburger" so search scoring focuses on
 * what the caller actually wants ("barbecue burger") instead of what they rejected (Fix 2c & 2d).
 */
function stripNegatedMenuClauses(text: string): string {
  const stripped = text
    .replace(/(?:,\s*|\s+)not\s+(?:a|an|the)\s+[a-z0-9\s'-]{2,35}/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || text;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

/**
 * Deterministic menu search (Section 8.2 & 9):
 * Finds only the menu items relevant to the caller's utterance so the LLM prompt stays compact.
 */
export function searchMenu(
  menu: MenuSnapshotV1,
  query: string,
  limit = 8
): MenuSearchMatch[] {
  const normalizedQuery = stripNegatedMenuClauses(normalizeMenuQuerySynonyms(query));
  if (!normalizedQuery) return [];

  const categoryById = new Map(menu.categories.map((c) => [c.id, c.name]));
  const queryTokens = tokenize(normalizedQuery);
  const meaningfulTokens = queryTokens.filter((t) => t.length >= 3);

  const matches: MenuSearchMatch[] = [];

  for (const item of menu.items) {
    const categoryName = categoryById.get(item.categoryId) ?? "";
    const nameLower = normalizeMenuQuerySynonyms(item.name);
    const descLower = normalizeMenuQuerySynonyms(item.description);
    const catLower = categoryName.toLowerCase();
    const nicknamesLower = item.spokenNicknames.map((n) => normalizeMenuQuerySynonyms(n));
    const dietaryLower = item.dietaryTags.map((t) => t.toLowerCase());

    let score = 0;

    // Exact or substring match on item name or spoken nickname
    if (nameLower === normalizedQuery || nicknamesLower.includes(normalizedQuery)) {
      score += 100;
    } else if (
      normalizedQuery.includes(nameLower) ||
      nicknamesLower.some((nick) => nick.length >= 4 && normalizedQuery.includes(nick))
    ) {
      score += 75;
    } else if (
      nameLower.includes(normalizedQuery) ||
      nicknamesLower.some((nick) => nick.includes(normalizedQuery))
    ) {
      score += 60;
    }

    // Category match (e.g. "what burgers do you have?", "barbecue burger")
    if (
      catLower &&
      meaningfulTokens.some((t) => {
        const singular = t.endsWith("s") && t.length > 3 ? t.slice(0, -1) : t;
        return (
          catLower.includes(t) ||
          catLower.includes(singular) ||
          t.includes(catLower.split(" ")[0]!)
        );
      })
    ) {
      score += 35;
    }

    // Token-level overlap across name, nicknames, dietary tags, and description
    for (const token of meaningfulTokens) {
      const singular = token.endsWith("s") && token.length > 3 ? token.slice(0, -1) : token;
      if (nameLower.includes(token) || nameLower.includes(singular)) {
        score += 20;
      } else if (nicknamesLower.some((n) => n.includes(token) || n.includes(singular))) {
        score += 18;
      } else if (dietaryLower.some((d) => d.includes(token) || d.includes(singular))) {
        score += 15;
      } else if (descLower.includes(token) || descLower.includes(singular)) {
        score += 8;
      }
    }

    if (score > 0) {
      matches.push({ item, categoryName, score });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return matches.slice(0, limit);
}

/**
 * Extracts Flux keyterms spread across ALL menu categories within `maxKeyterms` (default 50, I-11):
 * Pass 1 selects item names round-robin across every category (available items first) so later
 * categories like Pizzas, Entrees, Sides, and Drinks are covered alongside Starters/Burgers.
 * Pass 2 fills any remaining slots with spoken nicknames round-robin across items.
 */
export function extractFluxKeyterms(menu: MenuSnapshotV1, maxKeyterms = 50): string[] {
  if (maxKeyterms <= 0) return [];
  const seen = new Set<string>();
  const keyterms: string[] = [];

  const pushUnique = (phrase: string): boolean => {
    const trimmed = phrase.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return false;
    seen.add(key);
    keyterms.push(trimmed);
    return keyterms.length >= maxKeyterms;
  };

  // Group items by category sortOrder, prioritizing available items within each category
  const sortedCategories = menu.categories.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  const buckets: MenuItem[][] = [];
  const knownCategoryIds = new Set<string>();

  for (const cat of sortedCategories) {
    knownCategoryIds.add(cat.id);
    const items = menu.items.filter((i) => i.categoryId === cat.id);
    if (items.length > 0) {
      const available = items.filter((i) => i.available && !i.is86);
      const unavailable = items.filter((i) => !i.available || i.is86);
      buckets.push([...available, ...unavailable]);
    }
  }
  const uncategorized = menu.items.filter((i) => !knownCategoryIds.has(i.categoryId));
  if (uncategorized.length > 0) {
    buckets.push(uncategorized);
  }

  // Pass 1: Item names round-robin across all categories
  const maxBucketLen = buckets.reduce((max, b) => Math.max(max, b.length), 0);
  for (let idx = 0; idx < maxBucketLen; idx++) {
    for (const bucket of buckets) {
      const item = bucket[idx];
      if (!item) continue;
      if (pushUnique(item.name)) return keyterms;
    }
  }

  // Pass 2: Spoken nicknames round-robin across items (when slots remain under maxKeyterms)
  const allItemsRoundRobin: MenuItem[] = [];
  for (let idx = 0; idx < maxBucketLen; idx++) {
    for (const bucket of buckets) {
      const item = bucket[idx];
      if (item) allItemsRoundRobin.push(item);
    }
  }
  const maxNicks = allItemsRoundRobin.reduce((max, it) => Math.max(max, it.spokenNicknames.length), 0);
  for (let nIdx = 0; nIdx < maxNicks; nIdx++) {
    for (const item of allItemsRoundRobin) {
      const nick = item.spokenNicknames[nIdx];
      if (!nick) continue;
      if (pushUnique(nick)) return keyterms;
    }
  }

  return keyterms;
}

/**
 * Formats a single menu item with deterministic spoken prices and required choices for compact LLM context.
 */
export function formatMenuItemForPrompt(
  item: MenuItem,
  categoryName: string,
  modifierGroupsById?: ReadonlyMap<string, MenuSnapshotV1["modifierGroups"][number]>,
  options: { compact?: boolean; includeAllergens?: boolean } = {}
): string {
  const statusTag = !item.available || item.is86 ? " [UNAVAILABLE / 86 TODAY]" : "";
  let priceDesc: string;

  if (item.sizes && item.sizes.length > 0) {
    priceDesc = item.sizes
      .map((s) => {
        const s86 = !s.available || s.is86 ? " (unavailable)" : "";
        return `${s.name}: ${formatPriceSpoken(s.priceCents)}${s86}`;
      })
      .join(", ");
  } else if (item.priceCents !== undefined) {
    priceDesc = formatPriceSpoken(item.priceCents);
  } else {
    priceDesc = "price unavailable";
  }

  let requiredChoices = "";
  if (modifierGroupsById && item.modifierGroupIds.length > 0) {
    const reqParts: string[] = [];
    for (const gid of item.modifierGroupIds) {
      const grp = modifierGroupsById.get(gid);
      if (!grp || grp.min <= 0) continue;
      const optNames = grp.options
        .filter((o) => o.available && !o.is86)
        .map((o) => o.name)
        .join(", ");
      if (optNames) {
        reqParts.push(`${grp.name}: ${optNames}`);
      }
    }
    if (reqParts.length > 0) {
      requiredChoices = ` | Required: ${reqParts.join("; ")}`;
    }
  }

  if (options.compact && !options.includeAllergens) {
    return `- ${item.name} (${categoryName})${statusTag} — ${priceDesc}${requiredChoices}`;
  }

  const tags = item.dietaryTags.length > 0 ? ` | Dietary: ${item.dietaryTags.join(", ")}` : "";
  const allergen = item.allergenText ? ` | Allergens: ${item.allergenText}` : "";
  return `- ${item.name} (${categoryName})${statusTag} — ${priceDesc}. ${item.description}${requiredChoices}${tags}${allergen}`;
}

export interface BuildMenuQaPromptOptions {
  /** Extra menu item IDs (cart items, pending item, recently discussed items) to keep in context. */
  extraItemIds?: string[];
  /** When false, skip running searchMenu for this utterance (e.g. short checkout turns like "Yes" or "12 PM"). */
  includeSearchMatches?: boolean;
  /** Cap searchMenu matches included in prompt (default 6). */
  maxSearchMatches?: number;
  /** Compact formatting omits long item descriptions when not answering a menu/allergen question. */
  compactContext?: boolean;
}

const ALLERGY_OR_DIETARY_QUERY_REGEX =
  /\b(allerg|peanut|tree\s*nut|nut|gluten|dairy|milk|egg|soy|wheat|shellfish|vegan|vegetarian|halal|kosher|ingredient|contain|in\s+it)\b/i;

/**
 * Builds the compact system prompt for answering menu/hours questions and guiding the full
 * pickup ordering flow (Sections 8.2, 8.3, 9, D7).
 */
export function buildMenuQaSystemPrompt(
  restaurant: Pick<Restaurant, "name" | "timezone" | "prepMinutes" | "hours" | "holidayHours">,
  menu: MenuSnapshotV1,
  callerUtterance: string,
  nowUtc: Date = new Date(),
  options: BuildMenuQaPromptOptions = {}
): { systemPrompt: string; matchedItems: MenuSearchMatch[] } {
  const hours = checkOpeningHours(
    restaurant.hours,
    restaurant.holidayHours,
    restaurant.timezone,
    nowUtc
  );

  const includeSearch = options.includeSearchMatches ?? true;
  const maxMatches = options.maxSearchMatches ?? 6;
  const matchedItems = includeSearch ? searchMenu(menu, callerUtterance, maxMatches) : [];
  const categoryById = new Map(menu.categories.map((c) => [c.id, c.name]));
  const modifierGroupsById = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  const itemById = new Map(menu.items.map((i) => [i.id, i]));
  const asksAllergyOrDietary = ALLERGY_OR_DIETARY_QUERY_REGEX.test(callerUtterance);

  const contextItems: MenuSearchMatch[] = [];
  const seenIds = new Set<string>();
  const addMatch = (m: MenuSearchMatch) => {
    if (seenIds.has(m.item.id)) return;
    seenIds.add(m.item.id);
    contextItems.push(m);
  };

  // Keep in-cart, pending, and previously discussed items in context first so follow-up
  // replies like "make it medium" stay anchored to the right dish.
  for (const extraId of options.extraItemIds ?? []) {
    const item = itemById.get(extraId);
    if (!item) continue;
    addMatch({
      item,
      categoryName: categoryById.get(item.categoryId) ?? "",
      score: 100,
    });
  }
  for (const m of matchedItems) {
    addMatch(m);
  }

  const categoryList = menu.categories
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((c) => c.name)
    .join(", ");

  const matchedBlock =
    contextItems.length > 0
      ? contextItems
          .map((m) =>
            formatMenuItemForPrompt(m.item, m.categoryName, modifierGroupsById, {
              compact: Boolean(options.compactContext),
              includeAllergens: asksAllergyOrDietary,
            })
          )
          .join("\n")
      : "(No menu lookup needed for this turn; use search_menu if caller asks about menu items.)";

  const openLine = hours.acceptsImmediatePickup
    ? `Open now (${hours.spokenTodayHours}, prep ~${restaurant.prepMinutes} min).`
    : `Closed now (today: ${hours.spokenTodayHours}); offer a scheduled pickup during open hours.`;

  const systemPrompt = [
    `Friendly counter staff for ${restaurant.name}. Keep a warm, natural tone all call ("Sure thing", "You got it"), varied 1–2 sentence replies with contractions; no JSON, markdown, reasoning, or placeholders.`,
    `Small talk: reply warmly in 1 sentence to greetings, "how are you", weather, compliments, or jokes, reciprocate, then ease into ordering; never invent weather/events/names or call tools.`,
    `Hours: ${openLine} Categories: ${categoryList}.`,
    `Ordering steps: (1) Ask what they'd like (don't offer menu unprompted; no unmentioned items; for a broad category like "burger", list options and ask); (2) add items and ask missing required choices — never guess cook temp, side, or note; save "extra sauce"/"no onions" via change_item(note); (3) set_name only if spoken; (4) set_pickup_time; (5) read_back once name is known; (6) confirm_order only after yes; (7) after confirm, warm goodbye on "no, thank you" (no order number unless asked); never end_call on unconfirmed draft unless they cancel.`,
    `Rules: Use only MENU CONTEXT items/prices (spoken as written, no math). Never claim tool success unless ok:true. Offer alternatives for [UNAVAILABLE / 86 TODAY]. Pay at pickup. Allergies: read listed text + "${ALLERGY_POLICY_LINE}"`,
    `MENU CONTEXT (v${menu.version}):`,
    matchedBlock,
  ].join("\n");

  return { systemPrompt, matchedItems };
}
