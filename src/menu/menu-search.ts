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
  "have",
  "what",
  "whats",
  "is",
  "are",
  "how",
  "much",
  "for",
  "of",
  "on",
  "in",
  "with",
  "to",
  "get",
  "can",
  "i",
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
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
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
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [];

  const categoryById = new Map(menu.categories.map((c) => [c.id, c.name]));
  const queryTokens = tokenize(normalizedQuery);

  const matches: MenuSearchMatch[] = [];

  for (const item of menu.items) {
    const categoryName = categoryById.get(item.categoryId) ?? "";
    const nameLower = item.name.toLowerCase();
    const descLower = item.description.toLowerCase();
    const catLower = categoryName.toLowerCase();
    const nicknamesLower = item.spokenNicknames.map((n) => n.toLowerCase());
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

    // Category match (e.g. "what pizzas do you have?")
    if (catLower && queryTokens.some((t) => catLower.includes(t) || t.includes(catLower.split(" ")[0]!))) {
      score += 25;
    }

    // Token-level overlap across name, nicknames, dietary tags, and description
    for (const token of queryTokens) {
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
 * Extracts menu item names and spoken nicknames as Flux keyterms (Section 10, 17).
 */
export function extractFluxKeyterms(menu: MenuSnapshotV1, maxKeyterms = 50): string[] {
  const seen = new Set<string>();
  const keyterms: string[] = [];

  for (const item of menu.items) {
    const candidates = [item.name, ...item.spokenNicknames];
    for (const phrase of candidates) {
      const trimmed = phrase.trim();
      const key = trimmed.toLowerCase();
      if (trimmed && !seen.has(key)) {
        seen.add(key);
        keyterms.push(trimmed);
        if (keyterms.length >= maxKeyterms) return keyterms;
      }
    }
  }
  return keyterms;
}

/**
 * Formats a single menu item with deterministic spoken prices for compact LLM context.
 */
export function formatMenuItemForPrompt(item: MenuItem, categoryName: string): string {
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

  const tags = item.dietaryTags.length > 0 ? ` | Dietary: ${item.dietaryTags.join(", ")}` : "";
  const allergen = item.allergenText ? ` | Allergens: ${item.allergenText}` : "";
  return `- ${item.name} (${categoryName})${statusTag} — ${priceDesc}. ${item.description}${tags}${allergen}`;
}

/**
 * Builds the compact Phase 1 system prompt for answering simple menu and hours questions
 * (Sections 8.2, 8.3, 9, D7).
 */
export function buildMenuQaSystemPrompt(
  restaurant: Pick<Restaurant, "name" | "timezone" | "prepMinutes" | "hours" | "holidayHours">,
  menu: MenuSnapshotV1,
  callerUtterance: string,
  nowUtc: Date = new Date()
): { systemPrompt: string; matchedItems: MenuSearchMatch[] } {
  const hours = checkOpeningHours(
    restaurant.hours,
    restaurant.holidayHours,
    restaurant.timezone,
    nowUtc
  );

  const matchedItems = searchMenu(menu, callerUtterance, 6);
  const categoryList = menu.categories
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((c) => c.name)
    .join(", ");

  const matchedBlock =
    matchedItems.length > 0
      ? matchedItems.map((m) => formatMenuItemForPrompt(m.item, m.categoryName)).join("\n")
      : "(No specific item matched this question; mention our categories and ask what they're in the mood for.)";

  const openLine = hours.acceptsImmediatePickup
    ? `Open now for pickup (today's hours: ${hours.spokenTodayHours}, prep time about ${restaurant.prepMinutes} minutes).`
    : `Currently closed for immediate pickup (today's hours: ${hours.spokenTodayHours}). Per restaurant policy, we can take a scheduled pickup order for the next opening window.`;

  const systemPrompt = [
    `You are the warm, concise phone assistant for ${restaurant.name}.`,
    `Sound like a friendly, relaxed counter person on a real phone call — use natural contractions (I've, that's, you'll), commas before names, and short conversational sentences (1 to 2 sentences max). No bullet points, no markdown, no parentheses, no semicolons, no robotic phrasing.`,
    `Hours status: ${openLine}`,
    `Menu categories: ${categoryList}.`,
    `Rules:`,
    `1. Only quote items, descriptions, and spoken prices from the MENU CONTEXT below. Never invent items or prices, and never do arithmetic.`,
    `2. Speak prices naturally as written (for example "twelve ninety-nine").`,
    `3. If an item is marked [UNAVAILABLE / 86 TODAY], say it is unavailable today and suggest a close alternative.`,
    `4. Never collect payment card numbers; all orders are pay at pickup.`,
    `5. If asked about allergies, read only the listed allergen text and include: "${ALLERGY_POLICY_LINE}"`,
    `6. Never output JSON, code blocks, or function syntax in your spoken reply.`,
    `MENU CONTEXT (relevant slice of active snapshot v${menu.version}):`,
    matchedBlock,
  ].join("\n");

  return { systemPrompt, matchedItems };
}
