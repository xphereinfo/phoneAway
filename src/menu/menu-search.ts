import type { Restaurant } from "../types/domain.js";
import type { MenuItem, MenuSnapshotV1 } from "../types/menu.js";
import { checkOpeningHours } from "./hours.js";
import { rankMenuQuery } from "./menu-match-index.js";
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
    .replace(/\bcaesar'?s?(?=\s+(?:classic\s+)?(?:cheese)?burger|\s+supreme|\s+plank|\s+spice)/gi, "cedar")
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

const GENERIC_CATEGORY_WORDS = new Set([
  "burger",
  "burgers",
  "hamburger",
  "pizza",
  "pizzas",
  "salad",
  "salads",
  "sandwich",
  "sandwiches",
  "wrap",
  "wraps",
  "starter",
  "starters",
  "appetizer",
  "appetizers",
  "entree",
  "entrees",
  "side",
  "sides",
  "drink",
  "drinks",
  "beverage",
  "beverages",
  "dessert",
  "desserts",
]);

const CATEGORY_QUESTION_FILLER = new Set([
  ...STOP_WORDS,
  "kind",
  "kinds",
  "type",
  "types",
  "option",
  "options",
  "different",
  "guys",
  "like",
  "menu",
  "your",
  "our",
  "there",
  "got",
  "anything",
  "something",
  "list",
  "tell",
  "show",
  "else",
]);

/**
 * Light stem so "smashed" matches "smash" and "wings" matches "wing",
 * while "smashed" does not match "mashed" / "mash".
 */
export function stemToken(word: string): string {
  let w = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) return w.slice(0, -1);
  return w;
}

export function speechTokens(text: string): string[] {
  return normalizeMenuQuerySynonyms(text)
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Whole-word phrase match with stemming. "mash" does not match inside "smashed". */
export function phraseMatchesText(phrase: string, text: string): boolean {
  const phraseTokens = speechTokens(phrase)
    .map(stemToken)
    .filter((t) => t.length >= 2);
  if (phraseTokens.length === 0) return false;
  const textTokens = speechTokens(text).map(stemToken);
  for (let i = 0; i + phraseTokens.length <= textTokens.length; i++) {
    let ok = true;
    for (let j = 0; j < phraseTokens.length; j++) {
      if (textTokens[i + j] !== phraseTokens[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function isGenericOnlyPhrase(phrase: string): boolean {
  const tokens = speechTokens(phrase);
  return tokens.length > 0 && tokens.every((t) => GENERIC_CATEGORY_WORDS.has(t) || GENERIC_CATEGORY_WORDS.has(stemToken(t)));
}

/**
 * Fuzzy typos ("margarita" -> "margherita") are allowed. Stem changes like smash/mash are not.
 */
export function allowsFuzzyTokenMatch(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (!left || !right) return false;
  if (stemToken(left) === stemToken(right)) return true;
  if (left.length >= 3 && right.length >= 3 && left.slice(0, 3) === right.slice(0, 3)) return true;
  return false;
}

/**
 * Shared culinary descriptors, containers, and broad protein/category words that appear across
 * many unrelated dishes and must NEVER prove on their own that a caller named a specific item
 * (e.g. "grilled" in "grilled chicken" must not match "10 oz Grilled Top Sirloin", "classic" in
 * "classic cheeseburger" must not match "Classic Romaine Caesar", and "bowl"/"soup" must not
 * match unrelated bowls/soups).
 */
const SHARED_NON_DISTINCTIVE_ITEM_WORDS = new Set([
  "classic",
  "grill",
  "grilled",
  "crispy",
  "fresh",
  "warm",
  "house",
  "roast",
  "roasted",
  "smoky",
  "smok",
  "spic",
  "spiced",
  "spicy",
  "herb",
  "sear",
  "seared",
  "toast",
  "toasted",
  "cheese",
  "creamy",
  "garden",
  "honey",
  "garlic",
  "lemon",
  "sugar",
  "cane",
  "sweet",
  "doubl",
  "double",
  "slic",
  "sliced",
  "black",
  "white",
  "bread",
  "breaded",
  "season",
  "seasoned",
  "craft",
  "plain",
  "bake",
  "baked",
  "fried",
  "buttermilk",
  "three",
  "style",
  "cedar",
  "top",
  "half",
  "full",
  "hand",
  "small",
  "medium",
  "large",
  "regular",
  "soup",
  "soups",
  "bowl",
  "bowls",
  "cup",
  "cups",
  "plate",
  "platter",
  "pasta",
  "rice",
  "chicken",
  "fries",
  "fry",
  "sauce",
  "dressing",
]);

export function isNonDistinctiveItemWord(word: string): boolean {
  const lower = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!lower) return true;
  const stemmed = stemToken(lower);
  return (
    GENERIC_CATEGORY_WORDS.has(lower) ||
    GENERIC_CATEGORY_WORDS.has(stemmed) ||
    SHARED_NON_DISTINCTIVE_ITEM_WORDS.has(lower) ||
    SHARED_NON_DISTINCTIVE_ITEM_WORDS.has(stemmed)
  );
}

export function callerExplicitlyNamedItem(
  text: string,
  item: Pick<MenuItem, "name" | "spokenNicknames">
): boolean {
  if (phraseMatchesText(item.name, text)) return true;
  for (const nick of item.spokenNicknames) {
    if (isGenericOnlyPhrase(nick)) continue;
    if (phraseMatchesText(nick, text)) return true;
  }
  const textStems = new Set(speechTokens(text).map(stemToken));
  const distinctive = speechTokens(item.name)
    .map(stemToken)
    .filter((t) => t.length >= 4 && !isNonDistinctiveItemWord(t));
  return distinctive.some((t) => textStems.has(t));
}

export function listAvailableItemsInCategory(
  menu: MenuSnapshotV1,
  categoryWord: string
): { categoryId: string; categoryName: string; items: MenuItem[] } | null {
  const stem = stemToken(categoryWord);
  if (!stem || stem.length < 3) return null;
  const cats = menu.categories.filter((c) => {
    const words = c.name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    return words.some((w) => stemToken(w) === stem);
  });
  if (cats.length !== 1) return null;
  const cat = cats[0]!;
  const items = menu.items.filter((i) => i.categoryId === cat.id && i.available && !i.is86);
  if (items.length === 0) return null;
  return { categoryId: cat.id, categoryName: cat.name, items };
}

/**
 * "What burgers do you have?" / "do you guys have different burgers" — a whole category,
 * not a named dish and not "do you have an elk burger?".
 */
export function detectBroadCategoryListQuestion(
  menu: MenuSnapshotV1,
  text: string
): { categoryId: string; categoryName: string; items: MenuItem[] } | null {
  if (!/\b(what|which|kinds?|options|do you have|tell me|list|different)\b/i.test(text)) return null;
  if (/\b(how much|price|cost|allerg|ingredient|calories)\b/i.test(text)) return null;
  const tokens = speechTokens(text).filter((t) => !CATEGORY_QUESTION_FILLER.has(t) && !CATEGORY_QUESTION_FILLER.has(stemToken(t)));
  const categoryHits = tokens
    .map((t) => ({ token: t, listed: listAvailableItemsInCategory(menu, t) }))
    .filter((h) => h.listed);
  if (categoryHits.length !== 1) return null;
  const extra = tokens.filter((t) => stemToken(t) !== stemToken(categoryHits[0]!.token));
  if (extra.length > 0) return null;
  return categoryHits[0]!.listed;
}

/**
 * When a caller asks for a pack size the menu item doesn't come in, describe the real item.
 */
export function packSizeCaveat(query: string, item: MenuItem): string | null {
  if (!/\b(?:two|2)\s*-?\s*lit(?:er|re)s?\b/i.test(query)) return null;
  const sizes = item.sizes ?? [];
  const hasTwoLiter = sizes.some((s) => /\blit(?:er|re)/i.test(s.name) && /\b(?:2|two)\b/i.test(s.name));
  if (hasTwoLiter) return null;
  return `${item.name} is a single bottle, not a two-liter.`;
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
  const indexed = rankMenuQuery(menu, query);
  if (indexed.length > 0 && indexed[0]!.score >= 32) {
    return indexed.slice(0, limit).map((hit) => ({
      item: hit.item,
      categoryName: hit.categoryName,
      score: hit.score,
    }));
  }
  return searchMenuLexical(menu, query, limit);
}

function searchMenuLexical(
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

    // Exact or whole-word (stemmed) match. Substring checks are intentionally not used:
    // "mash" must not score inside "smashed", and "cheese" must not score inside "cheeseburger".
    if (nameLower === normalizedQuery || nicknamesLower.includes(normalizedQuery)) {
      score += 100;
    } else if (phraseMatchesText(item.name, normalizedQuery)) {
      score += 95;
    } else if (
      nicknamesLower.some((nick) => !isGenericOnlyPhrase(nick) && phraseMatchesText(nick, normalizedQuery))
    ) {
      score += 95;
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

    // Token-level overlap on stems, never raw substrings ("smash" != "mashed").
    const nameStems = new Set(speechTokens(nameLower).map(stemToken));
    const nickStems = new Set(nicknamesLower.flatMap((n) => speechTokens(n).map(stemToken)));
    const descStems = new Set(speechTokens(descLower).map(stemToken));
    const dietStems = new Set(dietaryLower.flatMap((d) => speechTokens(d).map(stemToken)));
    for (const token of meaningfulTokens) {
      const stem = stemToken(token);
      if (nameStems.has(stem)) {
        score += 20;
      } else if (nickStems.has(stem)) {
        score += 18;
      } else if (dietStems.has(stem)) {
        score += 15;
      } else if (descStems.has(stem)) {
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
 * First names that showed up misheard on the staging line, plus a short set of common ones.
 * Appended after menu names so a binding that keeps only the first 50 still boosts the menu.
 * Workers AI Flux already accepts `keyterm` on the session open (no secret or wrangler change).
 */
export const COMMON_FIRST_NAME_KEYTERMS = [
  "Muhammad",
  "Ali",
  "Rehab",
  "Sam",
  "Indy",
  "James",
  "Maria",
  "Sarah",
  "David",
  "Michael",
  "Jennifer",
  "Chris",
  "Alex",
  "Omar",
  "Sofia",
  "Ahmed",
  "Fatima",
  "Wei",
  "Jose",
  "Olivia",
];

export function buildFluxKeyterms(menu: MenuSnapshotV1, maxMenu = 50, maxTotal = 70): string[] {
  const keyterms = extractFluxKeyterms(menu, maxMenu);
  const seen = new Set(keyterms.map((term) => term.toLowerCase()));
  for (const name of COMMON_FIRST_NAME_KEYTERMS) {
    if (keyterms.length >= maxTotal) break;
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    keyterms.push(name);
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
    `Ordering steps: (1) Ask what they'd like; list a whole category fully or say there are more; never add an item they didn't name. (2) Ask missing choices; never guess cook temp or side; save "extra cheese"/"no onions" as a note and say so. (3) set_name only if spoken. (4) set_pickup_time. (5) read_back once the name is known and every requested dish is in the cart. (6) confirm_order once, only after yes. (7) After confirm, one goodbye and end_call on "no thanks" or "that's all"; do not ask "anything else" again. Never end_call on an unconfirmed draft unless they cancel.`,
    `Tools: Named dish to order → call add_item (one per dish; skip search_menu). Use search_menu to browse, for menu/price questions, or vague asks like "I want a burger" or "what pizzas do you have?". Name given → call set_name in that turn.`,
    `Rules: Use only MENU CONTEXT items/prices (spoken as written, no math). Never claim tool success unless ok:true. Offer alternatives for [UNAVAILABLE / 86 TODAY]. Pay at pickup. Allergies: read listed text + "${ALLERGY_POLICY_LINE}"`,
    `MENU CONTEXT (v${menu.version}):`,
    matchedBlock,
  ].join("\n");

  return { systemPrompt, matchedItems };
}
