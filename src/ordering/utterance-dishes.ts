import {
  callerExplicitlyNamedItem,
  speechTokens,
  stemToken,
} from "../menu/menu-search.js";
import type { MenuItem, MenuSnapshotV1 } from "../types/menu.js";
import { resolveMenuItem } from "./order-engine.js";

export interface ExplicitDishMention {
  item: MenuItem;
  clauseText: string;
  sizeQuery?: string;
}

const SPOKEN_NUMBERS: Record<string, string> = {
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  eight: "8",
  ten: "10",
  twelve: "12",
  fourteen: "14",
  sixteen: "16",
};

const FOOD_HEAD_HINTS = new Set([
  "pizza",
  "burger",
  "cheeseburger",
  "wing",
  "salad",
  "sandwich",
  "melt",
  "wrap",
  "pasta",
  "taco",
  "soup",
  "fries",
  "dessert",
  "drink",
  "beverage",
  "soda",
  "coke",
  "cola",
  "lemonade",
  "tea",
  "water",
  "seltzer",
  "beer",
  "cake",
  "pie",
]);

const MODIFICATION_CLAUSE =
  /\b(?:no|not|without|hold|skip|extra|light|easy|heavy|don'?t|do not|instead of|adjustment|adjust)\b/i;

function clauseSizeQuery(clause: string, item?: MenuItem): string | undefined {
  if (item && (!item.sizes || item.sizes.length === 0)) {
    return undefined;
  }
  const sizeWord = clause.match(/\b(cup|bowl|small|medium|large|regular|half|full)\b/i);
  if (sizeWord) return sizeWord[1];

  const itemHasNumericSize =
    !item || item.sizes?.some((s) => /\d/.test(s.name)) === true;
  if (itemHasNumericSize) {
    const digit = clause.match(/\b(\d{1,2})\b/);
    if (digit) return digit[1];
    for (const token of speechTokens(clause)) {
      const mapped = SPOKEN_NUMBERS[token];
      if (mapped) return mapped;
    }
  }
  return undefined;
}

function looksLikeFoodClause(clause: string): boolean {
  return speechTokens(clause).some((t) => FOOD_HEAD_HINTS.has(stemToken(t)) || FOOD_HEAD_HINTS.has(t));
}

/**
 * Dishes the caller actually named in one utterance. A modification like "no cheese"
 * is not a second burger, and a generic "pizza" stays unresolved instead of guessing.
 */
export function extractExplicitDishes(
  text: string,
  menu: MenuSnapshotV1
): { dishes: ExplicitDishMention[]; unresolvedClauses: string[] } {
  const cleaned = text.trim();
  if (!cleaned) return { dishes: [], unresolvedClauses: [] };

  const rawClauses = cleaned
    .split(/(?:[.;!?]+|,\s*(?:and|plus|also)\b|,|\band\b|\bplus\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);

  const dishes: ExplicitDishMention[] = [];
  const unresolvedClauses: string[] = [];
  const seen = new Set<string>();

  for (const rawClause of rawClauses) {
    const withoutNeg = rawClause
      .replace(
        /\b(?:no|without|hold(?:\s+the)?|skip(?:\s+the)?|don'?t\s+want(?:\s+(?:this|that|it|the|a|an))?|not\s+(?:this|that|a|the))\s+[a-z][a-z\s]{0,24}/gi,
        " "
      )
      .trim();
    if (!withoutNeg) continue;

    const query = withoutNeg
      .replace(
        /^(?:and|also|plus|oh|well|actually|instead|then|too|as\s+well|please|can\s+i\s+(?:get|have|order|add)|could\s+i\s+(?:get|have|order|add)|may\s+i\s+(?:get|have|order|add)|i'?ll\s+(?:have|take|get|do)|i\s+(?:want|would\s+like|'d\s+like)(?:\s+to\s+(?:order|get|have|add))?|give\s+me|let\s+me\s+(?:get|have)|let'?s\s+(?:do|get|add)|make\s+(?:it|that)|add|get\s+me|some|the|a|an)\s+/gi,
        ""
      )
      .replace(/^(?:and|also|plus|add|some|the|a|an|one|two|three|four|\d+)\s+/gi, "")
      .replace(/^(?:cup|bowl)\s+of\s+/gi, "")
      .replace(/\b(?:too|as\s+well|please|instead)\b[.!?\s]*$/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (query.length < 3) continue;

    if (MODIFICATION_CLAUSE.test(rawClause) && !looksLikeFoodClause(query)) {
      continue;
    }

    const resolved = resolveMenuItem(menu, query);
    let item: MenuItem | null = null;
    if (resolved.kind === "matched") {
      item = resolved.item;
    } else if (resolved.kind === "ambiguous") {
      const named = resolved.candidates.filter(
        (c) => callerExplicitlyNamedItem(query, c) || callerExplicitlyNamedItem(rawClause, c)
      );
      if (named.length === 1) item = named[0]!;
    }
    if (!item) {
      if (looksLikeFoodClause(query) || looksLikeFoodClause(rawClause)) unresolvedClauses.push(rawClause);
      continue;
    }
    if (!item.available || item.is86) continue;
    if (!callerExplicitlyNamedItem(query, item) && !callerExplicitlyNamedItem(rawClause, item)) {
      if (looksLikeFoodClause(query)) unresolvedClauses.push(rawClause);
      continue;
    }
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    dishes.push({
      item,
      clauseText: rawClause,
      sizeQuery: clauseSizeQuery(rawClause, item),
    });
  }

  return { dishes, unresolvedClauses };
}
