import {
  allowsFuzzyTokenMatch,
  normalizeMenuQuerySynonyms,
  speechTokens,
  stemToken,
} from "./menu-search.js";
import type { MenuItem, MenuSnapshotV1 } from "../types/menu.js";

/**
 * Menu-generated matcher. Aliases, tokens, edit-distance limits, and phonetic codes
 * are built from the restaurant's own menu JSON (names, nicknames, categories) the
 * first time that snapshot is used. Nothing here is a per-restaurant phrase list.
 */

const FILLER_TOKENS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "on",
  "in",
  "with",
  "to",
  "for",
  "do",
  "you",
  "your",
  "have",
  "has",
  "get",
  "got",
  "can",
  "could",
  "would",
  "like",
  "want",
  "wanna",
  "need",
  "please",
  "just",
  "some",
  "any",
  "i",
  "id",
  "im",
  "we",
  "ill",
  "lets",
  "me",
  "my",
  "it",
  "its",
  "this",
  "that",
  "order",
  "pickup",
  "simple",
  "normal",
  "guys",
  "today",
  "hello",
  "hi",
  "hey",
  "thanks",
  "thank",
  "yes",
  "yeah",
  "yep",
  "yup",
  "ok",
  "okay",
  "bye",
  "goodbye",
  "nope",
  "nah",
  "uh",
  "um",
  "hmm",
  "not",
  "dont",
  "without",
  "could",
  "would",
  "put",
  "how",
  "much",
  "what",
  "whats",
  "is",
  "are",
  "there",
  "here",
]);

const GENERIC_STEMS = new Set([
  "burger",
  "pizza",
  "salad",
  "sandwich",
  "wrap",
  "starter",
  "appetizer",
  "entree",
  "side",
  "drink",
  "beverage",
  "dessert",
]);

const ABBREVIATION_ALTS: Record<string, readonly string[]> = {
  bbq: ["barbecue", "barbeque"],
  barbecue: ["bbq", "barbeque"],
  barbeque: ["bbq", "barbecue"],
};

export interface RankedMenuHit {
  item: MenuItem;
  categoryName: string;
  score: number;
  /** True when the whole query is one generated alias (name, nickname, or abbreviation). */
  exact: boolean;
  matchedTokens: number;
}

interface IndexEntry {
  item: MenuItem;
  categoryName: string;
  aliases: string[][];
  /** Stems from the item name itself. */
  nameTokens: string[];
  /** Stems that appear only in a spoken nickname, not the name. */
  nicknameTokens: string[];
  categoryTokens: string[];
}

export interface MenuMatchIndex {
  restaurantId: string;
  version: number;
  entries: IndexEntry[];
}

const INDEX_CACHE = new WeakMap<MenuSnapshotV1, MenuMatchIndex>();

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
    const aChar = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = aChar === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]!;
  }
  return prev[n]!;
}

/**
 * Compact metaphone. The first consonant is kept, so "smash" (SMX) does not
 * collide with "mashed" (MXT). Abbreviations like BBQ collapse to one code.
 */
export function metaphoneToken(raw: string): string {
  let s = raw.toLowerCase().replace(/[^a-z]/g, "");
  if (!s) return "";
  if (s === "bbq" || s === "barbecue" || s === "barbeque") return "BBQ";
  s = s.replace(/^kn/, "n").replace(/^wr/, "r").replace(/^ps/, "s").replace(/ph/g, "f");
  let out = "";
  const vowels = new Set(["a", "e", "i", "o", "u", "y"]);
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const next = s[i + 1] ?? "";
    let code = "";
    if (c === "c") {
      code = next === "h" || next === "i" || next === "e" ? "X" : "K";
      if (next === "h") i++;
    } else if (c === "g" && next === "h") {
      i++;
      code = "";
    } else if (c === "s" && next === "h") {
      code = "X";
      i++;
    } else if (c === "t" && next === "h") {
      code = "0";
      i++;
    } else if (vowels.has(c)) {
      code = out.length === 0 ? "A" : "";
    } else if (c === "d") code = "T";
    else if (c === "k" || c === "q" || c === "g") code = "K";
    else if (c === "z") code = "S";
    else if (c === "v" || c === "w") code = "F";
    else if (c === "x") code = "KS";
    else if ("bfhjlmnrpst".includes(c)) code = c.toUpperCase();
    if (!code || out.endsWith(code)) continue;
    out += code;
  }
  return out.slice(0, 8);
}

/** smash/mash and a leading-s insertion are different words, not STT slips. */
export function isBlockedPhoneticPair(a: string, b: string): boolean {
  const left = stemToken(a);
  const right = stemToken(b);
  if (!left || !right || left === right) return false;
  if (
    (left === "smash" && right === "mash") ||
    (left === "mash" && right === "smash")
  ) {
    return true;
  }
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return longer === `s${shorter}` && shorter.length >= 3;
}

function editLimit(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen >= 7) return 2;
  if (maxLen >= 5) return 1;
  return 0;
}

function tokenNear(queryToken: string, itemToken: string): "stem" | "edit" | "phonetic" | null {
  if (!queryToken || !itemToken) return null;
  if (isBlockedPhoneticPair(queryToken, itemToken)) return null;
  if (queryToken === itemToken) return "stem";
  const dist = editDistance(queryToken, itemToken);
  const limit = editLimit(queryToken, itemToken);
  const sameFirst3 =
    queryToken.length >= 3 &&
    itemToken.length >= 3 &&
    queryToken.slice(0, 3) === itemToken.slice(0, 3);
  const oneCharSlip =
    dist === 1 &&
    queryToken.length >= 5 &&
    itemToken.length >= 5 &&
    queryToken[0] === itemToken[0];
  if (
    dist > 0 &&
    dist <= limit &&
    (sameFirst3 || oneCharSlip || allowsFuzzyTokenMatch(queryToken, itemToken))
  ) {
    return "edit";
  }
  const queryCode = metaphoneToken(queryToken);
  const itemCode = metaphoneToken(itemToken);
  if (!queryCode || !itemCode || queryCode[0] !== itemCode[0]) return null;
  // Phonetic slips still have to be nearby as written. "hello" is not "house".
  if (editDistance(queryToken, itemToken) > 2) return null;
  if (queryCode === itemCode && queryToken.length >= 4 && itemToken.length >= 4) return "phonetic";
  if (
    editDistance(queryCode, itemCode) === 1 &&
    queryToken.length >= 5 &&
    itemToken.length >= 5 &&
    queryToken[0] === itemToken[0]
  ) {
    return "phonetic";
  }
  return null;
}

function stemList(phrase: string): string[] {
  const stems: string[] = [];
  const seen = new Set<string>();
  for (const token of speechTokens(normalizeMenuQuerySynonyms(phrase))) {
    const stem = stemToken(token);
    if (stem.length < 2 || FILLER_TOKENS.has(stem) || seen.has(stem)) continue;
    seen.add(stem);
    stems.push(stem);
  }
  return stems;
}

function expandAbbreviationPhrases(stems: string[]): string[][] {
  let variants: string[][] = [stems];
  for (let i = 0; i < stems.length; i++) {
    const alts = ABBREVIATION_ALTS[stems[i]!];
    if (!alts) continue;
    const next: string[][] = [];
    for (const variant of variants) {
      next.push(variant);
      for (const alt of alts) {
        const stemmedAlt = stemToken(alt);
        if (!stemmedAlt || stemmedAlt === variant[i]) continue;
        const copy = variant.slice();
        copy[i] = stemmedAlt;
        next.push(copy);
      }
    }
    variants = next;
  }
  const unique = new Map<string, string[]>();
  for (const variant of variants) {
    unique.set(variant.join(" "), variant);
  }
  return [...unique.values()];
}

function singularVariant(stems: string[]): string[] {
  return stems.map((stem) => {
    if (stem.endsWith("ies") && stem.length > 4) return `${stem.slice(0, -3)}y`;
    if (stem.endsWith("es") && stem.length > 4) return stem.slice(0, -2);
    if (stem.endsWith("s") && !stem.endsWith("ss") && stem.length > 3) return stem.slice(0, -1);
    return stem;
  });
}

function aliasKey(tokens: string[]): string {
  return tokens.join(" ");
}

function buildAliases(phrases: string[]): string[][] {
  const unique = new Map<string, string[]>();
  const add = (tokens: string[]) => {
    const cleaned = tokens.filter((token) => token.length >= 2 && !FILLER_TOKENS.has(token));
    if (cleaned.length === 0) return;
    unique.set(aliasKey(cleaned), cleaned);
  };
  for (const phrase of phrases) {
    const stems = stemList(phrase);
    if (stems.length === 0) continue;
    for (const variant of expandAbbreviationPhrases(stems)) {
      add(variant);
      add(singularVariant(variant));
    }
  }
  return [...unique.values()];
}

function stripNegatedClauses(text: string): string {
  const stripped = text
    .replace(/(?:,\s*|\s+)not\s+(?:a|an|the)\s+[a-z0-9\s'-]{2,40}/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || text;
}

function queryStems(query: string): string[] {
  return stemList(stripNegatedClauses(query));
}

function hasConsecutive(query: string[], alias: string[]): boolean {
  if (alias.length === 0 || alias.length > query.length) return false;
  for (let i = 0; i + alias.length <= query.length; i++) {
    let ok = true;
    for (let j = 0; j < alias.length; j++) {
      if (query[i + j] !== alias[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function weight(kind: "stem" | "edit" | "phonetic", stem: string): number {
  const generic = GENERIC_STEMS.has(stem);
  if (kind === "stem") return generic ? 14 : 28;
  if (kind === "edit") return generic ? 10 : 20;
  return generic ? 8 : 18;
}

/**
 * Builds the alias / token / phonetic index for one menu snapshot.
 * Called at menu load and memoized on the snapshot object.
 */
export function buildMenuMatchIndex(menu: MenuSnapshotV1): MenuMatchIndex {
  const categoryById = new Map(menu.categories.map((category) => [category.id, category.name]));
  const entries: IndexEntry[] = menu.items.map((item) => {
    const phrases = [item.name, ...item.spokenNicknames];
    const nameTokens = stemList(item.name);
    const nicknameTokens = stemList(item.spokenNicknames.join(" ")).filter(
      (token) => !nameTokens.includes(token)
    );
    const categoryName = categoryById.get(item.categoryId) ?? "";
    return {
      item,
      categoryName,
      aliases: buildAliases(phrases),
      nameTokens,
      nicknameTokens,
      categoryTokens: stemList(categoryName),
    };
  });
  return {
    restaurantId: menu.restaurantId,
    version: menu.version,
    entries,
  };
}

/** Memoized index. Safe to call on every lookup; the snapshot is the cache key. */
export function getMenuMatchIndex(menu: MenuSnapshotV1): MenuMatchIndex {
  const cached = INDEX_CACHE.get(menu);
  if (cached) return cached;
  const built = buildMenuMatchIndex(menu);
  INDEX_CACHE.set(menu, built);
  return built;
}

/** Build the index as soon as a snapshot is loaded. */
export function warmMenuMatchIndex(menu: MenuSnapshotV1): MenuMatchIndex {
  return getMenuMatchIndex(menu);
}

/**
 * Rank menu items for a spoken query.
 * Close scores stay in the list so the caller can be asked which item they meant.
 * "smash" never scores "mashed".
 */
export function rankMenuQuery(menu: MenuSnapshotV1, query: string): RankedMenuHit[] {
  const stems = queryStems(query);
  if (stems.length === 0) return [];
  const index = getMenuMatchIndex(menu);
  const hits: RankedMenuHit[] = [];

  for (const entry of index.entries) {
    const genericOnly = stems.every((stem) => GENERIC_STEMS.has(stem));
    // A bare category word ("burger", "pizza") is not an exact nickname hit.
    // Cedar Classic's "burger" nickname must not swallow "I want a burger".
    const exact =
      !genericOnly &&
      entry.aliases.some((alias) => alias.length === stems.length && alias.every((token, i) => token === stems[i]));
    const multiAlias = entry.aliases.some((alias) => alias.length >= 2 && hasConsecutive(stems, alias));
    let score = exact ? 100 : multiAlias ? 64 : 0;
    let matched = 0;
    const matchedStems: string[] = [];

    for (const queryToken of stems) {
      let best = 0;
      for (const itemToken of entry.nameTokens) {
        const kind = tokenNear(queryToken, itemToken);
        if (!kind) continue;
        best = Math.max(best, weight(kind, queryToken));
      }
      // A nickname-only hit ("buffalo" inside "buffalo wings") stays below a real name hit.
      if (best === 0) {
        for (const itemToken of entry.nicknameTokens) {
          const kind = tokenNear(queryToken, itemToken);
          if (!kind) continue;
          best = Math.max(best, Math.max(8, weight(kind, queryToken) - 12));
        }
      }
      if (best === 0) {
        for (const categoryToken of entry.categoryTokens) {
          if (queryToken === categoryToken) best = 12;
        }
      }
      if (best > 0) {
        matched++;
        matchedStems.push(queryToken);
      }
      score += best;
    }

    // "cheese on my burger" must not become mac and cheese just because it contains "cheese".
    const queryHeads = stems.filter((stem) => GENERIC_STEMS.has(stem));
    if (queryHeads.some((head) => !matchedStems.includes(head))) {
      score = Math.min(score, 24);
    }

    if (matched === 0 && !exact) continue;
    const coverage = matched / stems.length;
    score += Math.round(coverage * 18);
    if (!exact && !multiAlias && stems.length >= 3 && matched <= 1) {
      score = Math.min(score, 32);
    }
    if (score <= 0) continue;
    hits.push({
      item: entry.item,
      categoryName: entry.categoryName,
      score,
      exact,
      matchedTokens: matched,
    });
  }

  hits.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return hits;
}

const AMBIGUITY_DELTA = 8;
const MIN_MATCH_SCORE = 32;

/**
 * Turns a ranked list into a single item or a close-score ambiguity.
 * Returns null when the index is not confident, so lexical search can still run.
 */
export function interpretMenuRank(
  ranked: RankedMenuHit[]
): { kind: "matched"; item: MenuItem } | { kind: "ambiguous"; candidates: MenuItem[] } | null {
  const top = ranked[0];
  if (!top || top.score < MIN_MATCH_SCORE) return null;
  if (top.exact) return { kind: "matched", item: top.item };
  const close = ranked.filter((hit) => hit.score >= MIN_MATCH_SCORE && hit.score >= top.score - AMBIGUITY_DELTA);
  if (close.length >= 2) {
    const seen = new Set<string>();
    const candidates: MenuItem[] = [];
    for (const hit of close) {
      if (seen.has(hit.item.id)) continue;
      seen.add(hit.item.id);
      candidates.push(hit.item);
      if (candidates.length >= 4) break;
    }
    return { kind: "ambiguous", candidates };
  }
  return { kind: "matched", item: top.item };
}

function contentTokensForStt(text: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const token of speechTokens(normalizeMenuQuerySynonyms(text))) {
    const stem = stemToken(token);
    if (stem.length < 2 || FILLER_TOKENS.has(stem) || seen.has(stem)) continue;
    seen.add(stem);
    tokens.push(stem);
  }
  return tokens;
}

/**
 * STT substitutions are looser than menu-search typos. "slice"/"smash" share an onset
 * and length even when edit distance is high; smash/mash stays blocked.
 */
export function sttTokensAreClose(rawA: string, rawB: string): boolean {
  const a = stemToken(rawA);
  const b = stemToken(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (isBlockedPhoneticPair(a, b)) return false;
  const dist = editDistance(a, b);
  const maxLen = Math.max(a.length, b.length);
  const minLen = Math.min(a.length, b.length);
  if (minLen <= 3) return dist <= 1 && minLen >= 3 && a[0] === b[0];
  if (dist <= 1) return true;
  if (dist <= 2 && maxLen >= 5) return true;
  const codeA = metaphoneToken(a);
  const codeB = metaphoneToken(b);
  if (codeA && codeB && codeA[0] === codeB[0] && dist <= 3) {
    if (codeA === codeB || editDistance(codeA, codeB) <= 1) return true;
  }
  return false;
}

/**
 * Broader STT slip used only after the rest of the dish name already overlaps.
 * "slice"/"smash" share onset and length; "still"/"smash" must not match alone.
 */
function sttTokensAreLooseSlip(rawA: string, rawB: string): boolean {
  const a = stemToken(rawA);
  const b = stemToken(rawB);
  if (!a || !b || a === b) return a === b && Boolean(a);
  if (isBlockedPhoneticPair(a, b)) return false;
  if (sttTokensAreClose(a, b)) return true;
  const dist = editDistance(a, b);
  const maxLen = Math.max(a.length, b.length);
  return a[0] === b[0] && Math.abs(a.length - b.length) <= 1 && maxLen >= 4 && dist <= Math.ceil(maxLen * 0.8);
}

export interface SttItemMatch {
  item: MenuItem;
  score: number;
  exactMatches: number;
  closeMatches: number;
  itemTokenCount: number;
  coverage: number;
  highConfidence: boolean;
}

function alignItemTokens(
  itemTokens: string[],
  utterTokens: string[]
): { exactMatches: number; closeMatches: number; unmatched: string[] } {
  const used = new Set<number>();
  let exactMatches = 0;
  const pending: string[] = [];
  for (const itemToken of itemTokens) {
    const exactIdx = utterTokens.findIndex((utter, idx) => !used.has(idx) && utter === itemToken);
    if (exactIdx >= 0) {
      used.add(exactIdx);
      exactMatches++;
    } else {
      pending.push(itemToken);
    }
  }
  let closeMatches = 0;
  const unmatched: string[] = [];
  const allowLooseSlip = exactMatches >= 1;
  for (const itemToken of pending) {
    const closeIdx = utterTokens.findIndex(
      (utter, idx) =>
        !used.has(idx) &&
        (sttTokensAreClose(itemToken, utter) || (allowLooseSlip && sttTokensAreLooseSlip(itemToken, utter)))
    );
    if (closeIdx >= 0) {
      used.add(closeIdx);
      closeMatches++;
    } else {
      unmatched.push(itemToken);
    }
  }
  return { exactMatches, closeMatches, unmatched };
}

function scorePhraseAgainstUtterance(
  phrase: string,
  utterTokens: string[],
  preferred: boolean
): Omit<SttItemMatch, "item"> | null {
  const itemTokens = contentTokensForStt(phrase);
  if (itemTokens.length === 0) return null;
  const aligned = alignItemTokens(itemTokens, utterTokens);
  const accounted = aligned.exactMatches + aligned.closeMatches;
  if (accounted === 0) return null;
  const coverage = accounted / itemTokens.length;
  const distinctiveMatched = itemTokens.some((token) => {
    if (GENERIC_STEMS.has(token) || token.length < 4) return false;
    return utterTokens.some(
      (utter) => utter === token || sttTokensAreClose(token, utter) || sttTokensAreLooseSlip(token, utter)
    );
  });
  const highConfidence =
    itemTokens.length >= 2 &&
    aligned.unmatched.length === 0 &&
    aligned.exactMatches >= 1 &&
    accounted >= 2 &&
    distinctiveMatched;
  const score =
    aligned.exactMatches * 30 +
    aligned.closeMatches * 18 +
    Math.round(coverage * 20) +
    (highConfidence ? 25 : 0) +
    (preferred ? 6 : 0);
  return {
    score,
    exactMatches: aligned.exactMatches,
    closeMatches: aligned.closeMatches,
    itemTokenCount: itemTokens.length,
    coverage,
    highConfidence,
  };
}

function scoreItemAgainstUtterance(
  item: MenuItem,
  utterTokens: string[],
  preferred: boolean
): SttItemMatch | null {
  // Auto-accept uses the full item name so a short nickname ("swiss burger") cannot
  // impersonate a different dish after a loose STT token slip.
  const nameScore = scorePhraseAgainstUtterance(item.name, utterTokens, preferred);
  let best = nameScore;
  for (const nick of item.spokenNicknames) {
    const nickScore = scorePhraseAgainstUtterance(nick, utterTokens, preferred);
    if (!nickScore) continue;
    if (!best || nickScore.score > best.score) {
      best = {
        ...nickScore,
        highConfidence: Boolean(nameScore?.highConfidence),
      };
    }
  }
  if (!best) return null;
  return {
    item,
    ...best,
    highConfidence: Boolean(nameScore?.highConfidence),
  };
}

function isSuggestableSttMatch(match: SttItemMatch): boolean {
  if (match.highConfidence) return true;
  if (match.exactMatches + match.closeMatches < 2) return false;
  if (match.coverage < 2 / 3) return false;
  return match.closeMatches >= 1 || match.exactMatches >= 2;
}

/**
 * Ranks menu items against a caller utterance using token overlap plus STT-tolerant
 * token closeness. Used by the UNMENTIONED_ITEM guard; never keyed to a restaurant.
 */
export function findSttCloseMenuMatches(
  menu: MenuSnapshotV1,
  utterance: string,
  preferredItemIds: readonly string[] = []
): SttItemMatch[] {
  const utterTokens = contentTokensForStt(utterance);
  if (utterTokens.length === 0) return [];
  const preferred = new Set(preferredItemIds);
  const hits: SttItemMatch[] = [];
  for (const item of menu.items) {
    if (!item.available || item.is86) continue;
    const scored = scoreItemAgainstUtterance(item, utterTokens, preferred.has(item.id));
    if (scored) hits.push(scored);
  }
  hits.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return hits;
}

export function classifyUnmentionedItemSttMatch(
  menu: MenuSnapshotV1,
  utterance: string,
  requestedItem: MenuItem,
  preferredItemIds: readonly string[] = []
): { accept: boolean; suggestion: MenuItem | null } {
  const hits = findSttCloseMenuMatches(menu, utterance, preferredItemIds);
  const high = hits.filter((hit) => hit.highConfidence);
  const requestedHigh = high.find((hit) => hit.item.id === requestedItem.id);
  if (requestedHigh && high.length === 1) {
    return { accept: true, suggestion: requestedItem };
  }
  const suggestable = hits.filter(isSuggestableSttMatch);
  const suggestion =
    suggestable.find((hit) => hit.item.id === requestedItem.id)?.item ??
    suggestable[0]?.item ??
    null;
  return { accept: false, suggestion };
}
