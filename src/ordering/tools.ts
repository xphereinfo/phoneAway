import type { LlmToolCall, LlmToolDefinition } from "../adapters/llm.js";
import type { OrderSinkAdapter } from "../adapters/order-sink.js";
import {
  isPlaceholderModifierString,
  isPlaceholderToolString,
  normalizeToolArguments,
} from "../adapters/workers-ai-llm.js";
import {
  checkOpeningHours,
  computeImmediatePickupTime,
  formatTimeSpoken,
  getNextOpeningWindows,
  localBusinessDate,
  validateScheduledPickupTime,
} from "../menu/hours.js";
import {
  detectBroadCategoryListQuestion,
  listAvailableItemsInCategory,
  normalizeMenuQuerySynonyms,
  packSizeCaveat,
  searchMenu,
} from "../menu/menu-search.js";
import { formatPriceSpoken } from "../menu/spoken-format.js";
import type { CallStore } from "../storage/call-store.js";
import type { Cart, CartItem, ConfirmedOrder, Restaurant } from "../types/domain.js";
import type { MenuItem, MenuItemSize, MenuSnapshotV1, ModifierGroup } from "../types/menu.js";
import {
  DeterministicOrderEngine,
  isKitchenNotePhrase,
  mergeKitchenNotes,
  modifierOptionsFittingSpeech,
  resolveMenuItem,
  resolveOptionInGroup,
  unnamedAmbiguousTarget,
} from "./order-engine.js";
import { buildReadbackScript, computeCartFingerprint } from "./readback.js";
import { confirmationLine, nameQuestionVariant, speakItemPhrase, speakOrderDetails } from "./spoken-order.js";
import { extractExplicitDishes } from "./utterance-dishes.js";

const INVALID_NAME_PLACEHOLDERS = new Set([
  "",
  "none",
  "null",
  "undefined",
  "unknown",
  "n/a",
  "anonymous",
  "guest",
  "caller",
  "customer",
  "no name",
  "nothing",
  "tbd",
  "pending",
  "missing",
]);

const META_NAME_REGEX =
  /\b(caller|customer|first\s*name|last\s*name|unknown|not\s+(yet\s+)?(known|provided|given|specified)|at\s+this\s+point|which\s+is|so\s+we|placeholder|ask\s+for|need\s+to|unnamed|missing|unavailable)\b|[,;:()[\]{}?!]/i;

const COMMON_NON_NAME_WORDS = new Set([
  "pickup",
  "delivery",
  "takeout",
  "here",
  "there",
  "good",
  "great",
  "fine",
  "well",
  "ready",
  "done",
  "sure",
  "okay",
  "ok",
  "thanks",
  "thank",
  "please",
  "yes",
  "yeah",
  "no",
  "nope",
  "medium",
  "rare",
  "burger",
  "fries",
  "salad",
  "pizza",
  "order",
  "ordering",
  "today",
  "tomorrow",
  "noon",
  "tonight",
  "now",
  "later",
  "soon",
  "all",
  "that",
  "this",
  "the",
  "my",
  "me",
  "you",
  "us",
  "it",
  "just",
  "going",
  "sorry",
  "looking",
  "getting",
  "trying",
  "calling",
  "spelling",
  "saying",
  "hungry",
  "i",
  "im",
  "mild",
  "spicy",
  "hot",
  "hello",
  "hi",
  "hey",
  "yep",
  "onion",
  "rings",
  "cheese",
  "wings",
  "drink",
  "side",
  "name",
]);

/**
 * Validates that a customer first name looks like a real human name and NOT a placeholder,
 * sentence, or leaked LLM reasoning string (e.g. "caller's first name, which is unknown...").
 */
const OBVIOUS_NON_NAMES = new Set([
  "i",
  "im",
  "i'm",
  "my",
  "me",
  "it",
  "its",
  "it's",
  "that",
  "thats",
  "that's",
  "this",
  "the",
  "uh",
  "um",
  "er",
  "hmm",
  "well",
  "sure",
  "please",
  "actually",
  "under",
  "for",
  "put",
  "call",
  "mild",
  "medium",
  "rare",
  "hot",
  "spicy",
  "hello",
  "hi",
  "hey",
  "yes",
  "yeah",
  "yep",
  "go",
  "ahead",
  "no",
  "nope",
  "thanks",
  "thank",
  "okay",
  "ok",
  "cheese",
  "burger",
  "fries",
  "rings",
  "onion",
  "pizza",
  "wings",
  "order",
  "side",
  "drink",
  "name",
  "name's",
  "names",
  "none",
  "unknown",
  "spelling",
  "saying",
  "calling",
]);

export function isValidCustomerFirstName(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 30) return false;
  const lower = trimmed.toLowerCase();
  const lowerNoApos = lower.replace(/'/g, "");
  if (
    INVALID_NAME_PLACEHOLDERS.has(lower) ||
    INVALID_NAME_PLACEHOLDERS.has(lowerNoApos) ||
    OBVIOUS_NON_NAMES.has(lower) ||
    OBVIOUS_NON_NAMES.has(lowerNoApos)
  ) {
    return false;
  }
  if (META_NAME_REGEX.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return false;
  const first = words[0]!.toLowerCase().replace(/[^a-z']/g, "");
  const firstNoApos = first.replace(/'/g, "");
  if (
    !first ||
    firstNoApos.length < 2 ||
    OBVIOUS_NON_NAMES.has(first) ||
    OBVIOUS_NON_NAMES.has(firstNoApos) ||
    COMMON_NON_NAME_WORDS.has(first) ||
    COMMON_NON_NAME_WORDS.has(firstNoApos)
  ) {
    return false;
  }
  if (!/[a-zA-Z]/.test(trimmed)) return false;
  return true;
}

const NAME_INTRO_STRIP_REGEX =
  /^(?:(?:uh+|um+|er+|oh|well|yeah|yes|yep|sure|okay|ok|hi|hey|hello|actually|so)[,\s]+)*(?:(?:my\s+name\s+is|name(?:'s|\s+is)|put\s+(?:it|the\s+order)\s+under(?:\s+the\s+name)?|under(?:\s+the\s+name)?|that(?:'ll| will)\s+be|it'?s\s+for|this\s+is\s+for|for|it'?s|its|this\s+is|i'?m|i\s+am|call\s+me)\s+(?:just\s+)?)+/i;

const NAME_TRAILING_POLITE_REGEX =
  /(?:[,\s]+(?:please|thanks|thank\s+you|here|speaking|for\s+pickup|is\s+my\s+name))+[.!?\s]*$/i;

function titleCaseName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      word.length > 0 ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word
    )
    .join(" ");
}

/**
 * Strips leading conversational fillers / intro phrases ("I'm", "It's", "My name is", "This is",
 * "Under", "For") and trailing polite words ("please", "thanks") from a name candidate.
 */
export function stripNameIntroFillers(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[.!?,]+$/g, "")
    .replace(NAME_INTRO_STRIP_REGEX, "")
    .replace(NAME_TRAILING_POLITE_REGEX, "")
    .replace(/[.!?,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

/**
 * Extracts a clean customer name from spoken caller text ("I'm Alex", "It's Alex", "My name is Alex",
 * "This is Alex", "Alex", "Alex Smith", "A-N-D-R-E-W"), never returning fillers like "I'm" or "It's".
 */
export function extractSpokenCustomerName(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Spelled-letter answers ("So it's p a m n a", "P a n n a. That is pallor.") win over
  // intro-phrase parsing so filler and trailing STT artifacts cannot swallow the name.
  const spelledName = reconstructSpelledCustomerName(trimmed);
  if (spelledName) return spelledName;

  const collapsed = collapseSpelledLetters(trimmed);

  // 1. Explicit intro phrase anywhere in the utterance ("Yeah, I'm Alex", "Put it under Alex Smith")
  const introRegex =
    /\b(?:my\s+name\s+is|name(?:'s|\s+is)|change\s+(?:the\s+)?name\s+to|put\s+(?:it|the\s+order)\s+under(?:\s+the\s+name)?|under(?:\s+the\s+name)?|that(?:'ll| will)\s+be|it'?s\s+for|this\s+is\s+for|it'?s|this\s+is|i'?m|i\s+am|call\s+me|for)\s+(?:just\s+)?([A-Za-z][A-Za-z'-]{1,25}(?:\s+[A-Za-z][A-Za-z'-]{1,25})?)\b/gi;
  for (const source of [collapsed, trimmed]) {
    introRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = introRegex.exec(source)) !== null) {
      const rawTail = (match[1] ?? "")
        .replace(NAME_TRAILING_POLITE_REGEX, "")
        .trim();
      const tokens = rawTail.split(/\s+/).filter(Boolean);
      const validTokens: string[] = [];
      for (const tok of tokens) {
        const cleanTok = tok.replace(/[^A-Za-z'-]/g, "");
        if (!cleanTok || !isValidCustomerFirstName(cleanTok)) break;
        validTokens.push(cleanTok);
      }
      if (validTokens.length > 0) {
        const candidate = titleCaseName(validTokens.slice(0, 2).join(" "));
        if (isValidCustomerFirstName(candidate)) return candidate;
      }
    }
  }

  // 2. Concise direct answer after stripping fillers ("Alex", "Uh, Alex please", "Alex Smith", "A-N-D-R-E-W")
  const stripped = stripNameIntroFillers(collapsed);
  if (!stripped) return null;
  const words = stripped
    .replace(/[^A-Za-z\s'-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 1 && words.length <= 2) {
    const first = words[0]!;
    if (first.toLowerCase() === "may" && /\bmay\s+(i|we|you)\b/i.test(trimmed)) {
      return null;
    }
    if (words.every((w) => isValidCustomerFirstName(w))) {
      const candidate = titleCaseName(words.join(" "));
      if (isValidCustomerFirstName(candidate)) return candidate;
    }
  }
  return null;
}

function nameEditDistance(a: string, b: string): number {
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
 * Isolated single-letter tokens used when a caller spells a name. Apostrophes stay
 * inside contractions ("it's") so the trailing "s" is never treated as a spelled letter.
 */
function speechNameTokens(text: string): string[] {
  const hyphenNormalized = text.replace(
    /\b[A-Za-z](?:\s*[-.]\s*[A-Za-z]){1,}\b/g,
    (match) => match.replace(/[-.\s]/g, " ").replace(/\s+/g, " ").trim()
  );
  return hyphenNormalized.match(/[A-Za-z]+(?:'[A-Za-z]+)*/g) ?? [];
}

/**
 * Reconstructs runs of 3+ isolated letters ("p a m n a", "A-N-D-R-E-W", "n i l o y").
 * Leading fillers ("So it's ...") and trailing STT junk (". That is pallor.") are ignored.
 */
export function extractSpelledLetterSequences(text: string): string[] {
  const words = speechNameTokens(text);
  const sequences: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= 3) sequences.push(run.join("").toLowerCase());
    run = [];
  };
  for (const word of words) {
    if (word.length === 1) run.push(word.toLowerCase());
    else flush();
  }
  flush();
  return sequences;
}

function reconstructSpelledCustomerName(text: string): string | null {
  const sequences = extractSpelledLetterSequences(text);
  if (sequences.length === 0) return null;
  const longest = sequences.reduce((best, seq) => (seq.length > best.length ? seq : best), "");
  if (!longest) return null;
  const candidate = titleCaseName(longest);
  return isValidCustomerFirstName(candidate) ? candidate : null;
}

function spelledNameMatches(targetFirstToken: string, spelled: string): boolean {
  const a = targetFirstToken.toLowerCase().replace(/[^a-z]/g, "");
  const b = spelled.toLowerCase().replace(/[^a-z]/g, "");
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === "may" || b === "may") return false;
  if (Math.min(a.length, b.length) < 3) return false;
  // STT often swaps or drops one spelled letter (m/n, missing vowel).
  return nameEditDistance(a, b) <= 1;
}

/**
 * Collapses spelled-out letter sequences ("A-N-D-R-E-W", "A N D R E W", "A.N.D.R.E.W.")
 * into single words so spelled names match normally.
 */
function collapseSpelledLetters(text: string): string {
  const hyphenCollapsed = text.replace(
    /\b[A-Za-z](?:\s*[-.]\s*[A-Za-z]){1,}\b/g,
    (match) => match.replace(/[-.\s]/g, "")
  );
  return hyphenCollapsed.replace(
    /(?:^|[^A-Za-z'])((?:[A-Za-z]\s+){2,}[A-Za-z])(?![A-Za-z])/g,
    (full, seq: string) => {
      const prefix = full.slice(0, full.length - seq.length);
      return `${prefix}${seq.replace(/\s+/g, "")}`;
    }
  );
}

function firstNameTokenMatches(targetFirstToken: string, spokenToken: string): boolean {
  const a = targetFirstToken.toLowerCase().replace(/[^a-z'-]/g, "");
  const b = spokenToken.toLowerCase().replace(/[^a-z'-]/g, "");
  if (!a || !b) return false;
  if (a === b) return true;
  // Never fuzzy-match "may" (avoids matching "mayo", "day", "say", "way")
  if (a === "may" || b === "may") return false;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen >= 3 && maxLen >= 4) {
    const dist = nameEditDistance(a, b);
    if (dist <= 1) return true;
    if (minLen >= 6 && dist <= 2) return true;
  }
  return false;
}

/**
 * Fix 2h & Follow-up 1: Verifies that a name passed to `set_name` was actually spoken by the caller
 * by matching its first token case-insensitively against the caller's speech. Supports full names
 * ("It's Andrew Smith"), spelled-out letters ("Andrew, A-N-D-R-E-W", "A N D R E W"), and a small
 * edit distance (Sara/Sarah, Jon/John), while rejecting invented names ("May") and "May I get a burger".
 */
export function isNameSupportedByCallerSpeech(
  cleanedName: string,
  callerText: string,
  recentCallerText?: string,
  askedForName?: boolean
): boolean {
  const firstToken = cleanedName
    .trim()
    .split(/\s+/)[0]
    ?.toLowerCase()
    .replace(/[^a-z'-]/g, "") ?? "";
  if (!firstToken || COMMON_NON_NAME_WORDS.has(firstToken)) return false;

  const current = callerText.trim();
  const combined = [callerText, recentCallerText ?? ""].filter(Boolean).join(" ").trim();
  if (!combined) return false;

  const spelledSequences = [
    ...extractSpelledLetterSequences(current),
    ...extractSpelledLetterSequences(combined),
  ];
  if (spelledSequences.some((seq) => spelledNameMatches(firstToken, seq))) {
    return true;
  }

  const collapsedCurrent = collapseSpelledLetters(current);
  const collapsedCombined = collapseSpelledLetters(combined);

  // 1. Explicit name introduction phrase ("It's Andrew Smith", "My name is Sara", "Under Jon", "For Sam")
  const explicitIntroRegex =
    /\b(my\s+name\s+is|name(?:'s|\s+is)|change\s+(?:the\s+)?name\s+to|under(?:\s+the\s+name)?|put\s+(?:it|the\s+order)\s+under|that(?:'ll| will)\s+be|it'?s\s+for|this\s+is\s+for|for|it'?s|this\s+is|i'?m|i\s+am|call\s+me)\s+(?:just\s+)?([a-z][a-z'-]{1,25})\b/gi;
  for (const source of [combined, collapsedCombined]) {
    explicitIntroRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = explicitIntroRegex.exec(source)) !== null) {
      const intro = (match[1] ?? "").toLowerCase();
      const spokenWord = (match[2] ?? "").toLowerCase();
      if (!spokenWord || COMMON_NON_NAME_WORDS.has(spokenWord)) continue;
      if (firstNameTokenMatches(firstToken, spokenWord)) {
        const modalMayRegex = /\bmay\s+(i|we|you)\b/i;
        if (
          firstToken === "may" &&
          modalMayRegex.test(source) &&
          !/^(?:my\s+name\s+is|name(?:'s|\s+is)|under|it'?s|i'?m|i\s+am|call\s+me)/.test(intro)
        ) {
          continue;
        }
        return true;
      }
    }
  }

  // Reject modal verb confusion like "May I get a burger?"
  if (firstToken === "may" && /\bmay\s+(i|we|you)\b/i.test(current)) {
    return false;
  }

  const currentWords = collapsedCurrent
    .replace(/[^a-zA-Z0-9\s'-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const rawWords = current
    .replace(/[^a-zA-Z0-9\s'-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const anyCurrentMatches =
    currentWords.some((w) => firstNameTokenMatches(firstToken, w)) ||
    rawWords.some((w) => firstNameTokenMatches(firstToken, w));
  if (!anyCurrentMatches) {
    return false;
  }

  // 2. If the assistant just asked for the caller's name, accept a concise reply containing the name
  if (askedForName && currentWords.length <= 10) {
    return true;
  }

  // 3. Standalone concise name utterance ("Andrew Smith", "Andrew, A-N-D-R-E-W", "A N D R E W", "Mahmudul")
  if (currentWords.length <= 3) {
    if (firstToken === "may") return false;
    if (
      firstNameTokenMatches(firstToken, currentWords[0]!) ||
      (currentWords.length >= 2 &&
        currentWords.every((w) => firstNameTokenMatches(firstToken, w)))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts a usable first name from caller speech after 2 failed `set_name` attempts so we
 * never trap a caller in a name-confirmation loop (Follow-up 1).
 */
function extractFallbackFirstWordFromSpeech(callerText: string): string | null {
  const trimmed = callerText.trim();
  if (!trimmed) return null;
  if (/^\s*may\s+(i|we|you)\b/i.test(trimmed)) return null;

  const spelledName = reconstructSpelledCustomerName(trimmed);
  if (spelledName) return spelledName;

  const collapsed = collapseSpelledLetters(trimmed);
  const introMatch = collapsed.match(
    /\b(?:my\s+name\s+is|name(?:'s|\s+is)|under(?:\s+the\s+name)?|that(?:'ll| will)\s+be|it'?s\s+for|this\s+is\s+for|for|it'?s|this\s+is|i'?m|i\s+am|call\s+me)\s+(?:just\s+)?([a-z][a-z'-]{1,25})\b/i
  );
  const rawCandidate =
    introMatch?.[1] ??
    collapsed
      .replace(/[^a-zA-Z\s'-]/g, " ")
      .split(/\s+/)
      .find((w) => /[a-zA-Z]/.test(w));

  if (!rawCandidate) return null;
  const cleaned = rawCandidate.replace(/^[^a-zA-Z]+|[^a-zA-Z'-]+$/g, "");
  if (!cleaned || !isValidCustomerFirstName(cleaned)) return null;
  if (cleaned.toLowerCase() === "may" && /\bmay\s+(i|we|you)\b/i.test(trimmed)) return null;
  return cleaned[0]!.toUpperCase() + cleaned.slice(1);
}

const NOTE_STOP_WORDS = new Set([
  "no",
  "not",
  "the",
  "and",
  "for",
  "with",
  "on",
  "in",
  "of",
  "to",
  "a",
  "an",
  "it",
  "please",
  "extra",
  "more",
  "less",
  "light",
  "easy",
  "hold",
  "skip",
  "without",
  "add",
  "side",
  "make",
]);

function normSpeechForMatch(s: string): string {
  return normalizeMenuQuerySynonyms(s)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function singularizeSimple(w: string): string {
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function hasPhraseWordBoundary(haystackNorm: string, needleNorm: string): boolean {
  if (!haystackNorm || !needleNorm) return false;
  return ` ${haystackNorm} `.includes(` ${needleNorm} `);
}

function normalizeSpokenSizeText(s: string): string {
  return normSpeechForMatch(s)
    .replace(/\bsix\b/g, "6")
    .replace(/\btwelve\b/g, "12")
    .replace(/\bten\b/g, "10")
    .replace(/\bfourteen\b/g, "14")
    .replace(/\bsixteen\b/g, "16")
    .replace(/\bpcs\b|\bpieces\b|\bpc\b/g, "piece");
}

function matchSizeInSpeech(
  query: string,
  sizes: MenuItemSize[]
): { size: MenuItemSize; matchedText: string } | null {
  if (!query.trim() || sizes.length === 0) return null;
  const norm = normalizeSpokenSizeText(query);
  if (!norm) return null;

  // Check longest/most-specific size labels first
  const candidates = [...sizes].sort((a, b) => b.name.length - a.name.length);
  for (const sz of candidates) {
    const fullNorm = normalizeSpokenSizeText(sz.name);
    if (hasPhraseWordBoundary(norm, fullNorm)) {
      return { size: sz, matchedText: fullNorm };
    }
    const idNorm = normalizeSpokenSizeText(sz.id);
    if (idNorm.length >= 3 && hasPhraseWordBoundary(norm, idNorm)) {
      return { size: sz, matchedText: idNorm };
    }
    // Check primary descriptor word (e.g. "small", "medium", "large", "regular", "half", "full", "6 piece", "12 piece")
    const words = fullNorm.split(" ").filter(Boolean);
    if (words.length >= 2 && /^\d+$/.test(words[0]!) && words[1] === "piece") {
      const numPiece = `${words[0]} piece`;
      if (hasPhraseWordBoundary(norm, numPiece)) {
        return { size: sz, matchedText: numPiece };
      }
      // Bare number like "6" or "12" when utterance is short
      if (norm === words[0] || norm === `${words[0]} wings`) {
        return { size: sz, matchedText: words[0]! };
      }
    }
    const firstWord = words[0];
    if (
      firstWord &&
      ["small", "medium", "large", "regular", "half", "full", "cup", "bowl"].includes(firstWord) &&
      hasPhraseWordBoundary(norm, firstWord)
    ) {
      return { size: sz, matchedText: firstWord };
    }
  }
  return null;
}

/**
 * Fix 2g: Returns true when a modifier query (e.g. "Medium Rare" or "Sea Salt Fries")
 * actually has lexical evidence in the caller's speech (or was already recorded on the pending item),
 * preventing the model from hallucinating cook temperatures or sides the caller never stated.
 */
function isModifierMentionedInSpeech(
  optionQuery: string,
  speechPool: string,
  allowedGroups: ModifierGroup[]
): boolean {
  const speechNorm = normSpeechForMatch(speechPool);
  if (!speechNorm) return false;
  const speechWords = new Set(speechNorm.split(" ").map(singularizeSimple));

  const qNorm = normSpeechForMatch(optionQuery);
  if (!qNorm) return false;
  if (speechNorm.includes(qNorm)) return true;

  // Resolve to canonical menu option if possible to inspect group type & nicknames
  let matchedGroup: ModifierGroup | undefined;
  let matchedOpt: ModifierGroup["options"][number] | null = null;
  for (const g of allowedGroups) {
    const opt = resolveOptionInGroup(g, optionQuery);
    if (opt) {
      matchedGroup = g;
      matchedOpt = opt;
      break;
    }
  }

  // Kitchen note phrases passed in modifiers (e.g. "extra sauce", "no onions") -> check content words
  if (!matchedGroup || !matchedOpt) {
    const contentWords = qNorm
      .split(" ")
      .map(singularizeSimple)
      .filter((w) => w.length >= 3 && !NOTE_STOP_WORDS.has(w));
    return contentWords.length > 0 && contentWords.some((w) => speechWords.has(w));
  }

  const optNorm = normSpeechForMatch(matchedOpt.name);
  if (speechNorm.includes(optNorm)) return true;
  if ((matchedOpt.spokenNicknames ?? []).some((nick) => speechNorm.includes(normSpeechForMatch(nick)))) {
    return true;
  }

  const groupLower = matchedGroup.name.toLowerCase();
  const optWords = optNorm
    .split(" ")
    .map(singularizeSimple)
    .filter((w) => w.length >= 3);

  // Cook temperature requires ALL words of the chosen temperature ("medium rare" needs both "medium" and "rare")
  if (groupLower.includes("cook temp")) {
    return optWords.length > 0 && optWords.every((w) => speechWords.has(w));
  }

  // For toppings, breads, cheeses, sides, sauces, dressings, allow any distinctive option word
  // (e.g. "cheddar" -> "Aged Sharp Cheddar", "sourdough" -> "Toasted Sourdough", "bacon" -> "Applewood Smoked Bacon")
  const genericModifierWords = new Set([
    "side",
    "house",
    "crispy",
    "sea",
    "salt",
    "apple",
    "cider",
    "warm",
    "fresh",
    "classic",
    "aged",
    "sharp",
    "smoked",
    "toasted",
    "extra",
    "style",
    "choice",
    "with",
    "and",
    "the",
  ]);
  const distinctive = optWords.filter((w) => !genericModifierWords.has(w));
  const checkWords = distinctive.length > 0 ? distinctive : optWords;
  return checkWords.length > 0 && checkWords.some((w) => speechWords.has(w));
}

/**
 * Fix 2g: Returns true when a kitchen note (e.g. "no onions", "extra sauce") has at least one
 * content word present in the caller's speech, blocking hallucinated notes the caller never said.
 */
function recentNoteTargetsItem(
  note: string,
  recentText: string,
  item: MenuItem | undefined,
  menu: import("../types/menu.js").MenuSnapshotV1
): boolean {
  if (!item || !recentText.trim() || !isNoteMentionedInSpeech(note, recentText)) return false;
  const parts = recentText.split(/(?<=[.!?])\s+/);
  for (const part of parts) {
    if (!isNoteMentionedInSpeech(note, part)) continue;
    const { dishes } = extractExplicitDishes(part, menu);
    if (dishes.length === 0) return true;
    if (dishes.some((d) => d.item.id === item.id)) return true;
    return false;
  }
  return false;
}

function isNoteMentionedInSpeech(note: string, speechPool: string): boolean {
  const speechNorm = normSpeechForMatch(speechPool);
  if (!speechNorm) return false;
  const speechWords = new Set(speechNorm.split(" ").map(singularizeSimple));
  const noteNorm = normSpeechForMatch(note);
  if (!noteNorm) return false;
  if (speechNorm.includes(noteNorm)) return true;
  const contentWords = noteNorm
    .split(" ")
    .map(singularizeSimple)
    .filter((w) => w.length >= 3 && !NOTE_STOP_WORDS.has(w));
  if (contentWords.length === 0) return true;
  return contentWords.some((w) => speechWords.has(w) || speechNorm.includes(w));
}

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || isPlaceholderToolString(trimmed)) return undefined;
  return trimmed;
}

const EXPLICIT_CANCEL_OR_HANGUP_REGEX =
  /\b(cancel(\s+(the|my|this))?\s*(order|everything|it)?|never\s*mind|forget\s+(it|the\s+order)|don'?t\s+want(\s+to\s+order)?|no\s+longer\s+want|hang\s+up|end\s+the\s+call|goodbye|bye\s+now|have\s+to\s+go|gotta\s+go)\b/i;

/**
 * True only when the caller explicitly asks to cancel their unconfirmed order or hang up.
 * Phrases like "Nothing.", "That's all.", or "No thanks." return false because they mean
 * the caller is done adding items and ready to confirm checkout.
 */
export function isExplicitCancelOrHangup(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return EXPLICIT_CANCEL_OR_HANGUP_REGEX.test(cleaned);
}

export interface PendingItemSelection {
  itemId: string;
  itemName: string;
  missingReason: string;
  missingGroupName?: string;
  missingOptions?: string[];
  sizeSoFar?: string;
  modifiersSoFar: string[];
  qty: number;
  note: string | null;
  /** Caller utterances spoken for this item since it was started (Follow-up 4). */
  itemSpeechWindow?: string[];
}

export interface QueuedItemRequest {
  itemId: string;
  itemName: string;
  itemQuery: string;
  sizeQuery?: string;
  qty: number;
  modifiers: Array<{ groupId?: string; optionQuery: string }>;
  note?: string;
  /** Isolated caller speech from the turn/clause when this item was requested (prevents stray modifiers/notes). */
  callerText: string;
  /** Turn ID when queued so same-turn duplicate tool calls don't double-queue. */
  queuedTurnId?: string | number;
}

function computeAddItemSignature(item: CartItem): string {
  const sortedMods = [...item.modifiers]
    .map((m) => `${m.modifierGroupId}:${m.modifierOptionId}`)
    .sort()
    .join(",");
  const normNote = (item.note ?? "").trim().toLowerCase();
  return `${item.itemRef}|${item.sizeId ?? ""}|${item.qty}|${sortedMods}|${normNote}`;
}

function canonicalizeArgValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.trim().toLowerCase();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeArgValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeArgValue(v);
      }
    }
    return out;
  }
  return value;
}

function computeToolCallCacheKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(canonicalizeArgValue(args))}`;
}

/**
 * The 11 order-capture tools specified in Section 7, Table 12, Step 7:
 * search_menu, add_item, change_item, remove_item, get_cart, set_name,
 * set_pickup_time, read_back, confirm_order, transfer, end_call.
 */
export const ORDER_TOOL_DEFINITIONS: LlmToolDefinition[] = [
  {
    name: "search_menu",
    description: "Search the active menu snapshot for items, sizes, prices, allergens, or availability.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Item name, nickname, ingredient, or category." },
      },
      required: ["query"],
    },
  },
  {
    name: "add_item",
    description:
      "Validate and add an item (with size, modifiers, quantity, and note) to the cart. If a required choice is missing, ask the caller and call add_item again with the same item and their chosen modifiers.",
    parameters: {
      type: "object",
      properties: {
        item: { type: "string", description: "Menu item ID, name, or spoken nickname." },
        size: { type: "string", description: "Size name or ID when the item has sizes." },
        qty: { type: "integer", minimum: 1, description: "Quantity (default 1)." },
        confirmed_large_qty: {
          type: "boolean",
          description: "True only after the caller explicitly confirmed a quantity > 5.",
        },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Modifier option names or IDs (cook temperature, side, dressing, extras, etc.).",
        },
        note: { type: "string", description: "Short kitchen or allergy note if allowed by menu." },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key to prevent duplicate additions of the same request.",
        },
      },
      required: ["item"],
    },
  },
  {
    name: "change_item",
    description: "Modify an existing item in the cart (size, quantity, modifiers, swap item, or kitchen note).",
    parameters: {
      type: "object",
      properties: {
        line_id: { type: "string", description: "Cart line ID to update." },
        match_item: { type: "string", description: "Existing item name in cart if line_id is omitted." },
        new_item: { type: "string", description: "Replacement item name if swapping items." },
        size: { type: "string", description: "Updated size name or ID." },
        qty: { type: "integer", minimum: 1, description: "Updated quantity." },
        confirmed_large_qty: { type: "boolean" },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Full updated list of modifier option names/IDs.",
        },
        note: { type: "string", description: "Updated kitchen or allergy note." },
      },
    },
  },
  {
    name: "remove_item",
    description: "Remove an item line from the cart (or reduce its quantity).",
    parameters: {
      type: "object",
      properties: {
        line_id: { type: "string", description: "Cart line ID to remove." },
        match_item: { type: "string", description: "Item name in cart if line_id is omitted." },
        qty_to_remove: { type: "integer", minimum: 1, description: "Optional partial quantity to remove." },
      },
    },
  },
  {
    name: "get_cart",
    description: "Inspect the current cart items and code-computed subtotal, tax, and total.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "set_name",
    description: "Record the caller's first name for the pickup ticket.",
    parameters: {
      type: "object",
      properties: {
        first_name: { type: "string", description: "Caller's first name." },
      },
      required: ["first_name"],
    },
  },
  {
    name: "set_pickup_time",
    description:
      "Set either immediate pickup (when open) or a scheduled pickup time inside opening hours (D7).",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["asap", "scheduled"] },
        local_date: { type: "string", description: "YYYY-MM-DD in restaurant local timezone." },
        local_time: { type: "string", description: "HH:MM (24-hour) in restaurant local timezone." },
        pickup_at_utc: { type: "string", description: "Optional UTC ISO-8601 timestamp." },
      },
    },
  },
  {
    name: "read_back",
    description:
      "Generate the authoritative code-computed read-back script with exact item prices, subtotal, tax, total, name, and pickup time.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "confirm_order",
    description:
      "Idempotently confirm and submit the order after read_back has been delivered and the caller said yes. Do not call end_call in the same turn.",
    parameters: {
      type: "object",
      properties: {
        caller_confirmed: {
          type: "boolean",
          description: "Must be true after caller confirms the read-back.",
        },
      },
      required: ["caller_confirmed"],
    },
  },
  {
    name: "transfer",
    description: "Transfer the caller immediately to restaurant staff.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short transfer reason code." },
      },
      required: ["reason"],
    },
  },
  {
    name: "end_call",
    description:
      "Politely end the call ONLY after the order is confirmed (or cart is empty) and the caller says goodbye, or if the caller explicitly asks to cancel/hang up. Never call end_call while an unconfirmed draft order has items.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
    },
  },
  {
    name: "lookup_recent_orders",
    description:
      "Look up submitted orders from this caller's phone number in the last 60 minutes. Use when the caller says they already ordered, are calling back, or asks about a recent order. Never invent cart status.",
    parameters: { type: "object", properties: {} },
  },
];

export const RECENT_ORDER_LOOKBACK_MS = 60 * 60 * 1000;

export interface ToolExecutionResult {
  toolCallId: string;
  name: string;
  ok: boolean;
  data: Record<string, unknown>;
  /** Exact spoken script that MUST be spoken verbatim (e.g. code-generated read-back). */
  mandatorySpokenText?: string;
  /** Signal to CallSessionCore to initiate transfer or hangup after speaking. */
  controlAction?: { type: "transfer"; reason: string } | { type: "end_call"; reason: string };
}

export interface OrderToolExecutorDeps {
  callId: string;
  restaurant: Restaurant;
  menuSnapshotId: string;
  menu: MenuSnapshotV1;
  engine: DeterministicOrderEngine;
  store: CallStore;
  orderSink: OrderSinkAdapter;
  callbackHash: string | null;
  nowMs?: () => number;
}

/**
 * Deterministic tool executor for a single call session (PA-006, Section 7 & 9).
 * Owns the call's `Cart`, enforces read-back before confirmation, guarantees idempotent
 * `confirm_order`, and saves unconfirmed drafts on dropped calls without submitting them.
 */
export class OrderToolExecutor {
  private readonly cart: Cart;
  private readonly nowMs: () => number;
  private spokenPickupTime: string | null = null;
  private lastReadbackFingerprint: string | null = null;
  private confirmedOrder: ConfirmedOrder | null = null;
  private confirmedOrderSequence = 1;
  private recentCallerOrders: ConfirmedOrder[] = [];
  private pendingItemSelection: PendingItemSelection | null = null;
  private queuedItemRequests: QueuedItemRequest[] = [];
  private pendingChangeSpeechWindow: { lineId: string; utterances: string[] } | null = null;
  private failedNameAttempts = 0;
  private namePromptShift = 0;
  private readonly callerUtteranceLog: string[] = [];
  private currentTurnId: string | number = 0;
  private readonly turnAddedSignatures = new Map<string, string>();
  private readonly turnToolResults = new Map<string, ToolExecutionResult>();
  private readonly seenAddIdempotencyKeys = new Map<string, string>();

  constructor(private readonly deps: OrderToolExecutorDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.cart = {
      restaurantId: deps.restaurant.id,
      menuSnapshotId: deps.menuSnapshotId,
      items: [],
      customerFirstName: null,
      pickupAt: null,
      isScheduled: false,
    };
  }

  /**
   * Advances the active caller turn for same-turn duplicate tool-call protection.
   * Callers genuinely repeating a request in a later turn are never blocked.
   */
  beginCallerTurn(turnId: string | number): void {
    if (this.currentTurnId !== turnId) {
      this.currentTurnId = turnId;
      this.turnAddedSignatures.clear();
      this.turnToolResults.clear();
    }
  }

  noteCallerUtterance(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.callerUtteranceLog[this.callerUtteranceLog.length - 1] === trimmed) return;
    this.callerUtteranceLog.push(trimmed);
    while (this.callerUtteranceLog.length > 12) this.callerUtteranceLog.shift();
  }

  /**
   * A dish the caller named that never made it into the cart, the pending item, or the queue.
   * Used to stop a read-back that would quietly drop it.
   */
  private readonly missedDishNames = new Map<string, string>();

  private syncMissedDishes(callerText: string): void {
    for (const line of this.cart.items) this.missedDishNames.delete(line.itemRef);
    if (this.pendingItemSelection) this.missedDishNames.delete(this.pendingItemSelection.itemId);
    for (const queued of this.queuedItemRequests) this.missedDishNames.delete(queued.itemId);

    const { dishes, unresolvedClauses } = extractExplicitDishes(callerText, this.deps.menu);
    if (dishes.length + unresolvedClauses.length < 2) return;
    const groups = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));
    for (const dish of dishes) {
      if (/\b(swap|instead|remove|without|change|drop|make that|make it)\b/i.test(dish.clauseText)) {
        this.missedDishNames.delete(dish.item.id);
        continue;
      }
      const covered =
        this.cart.items.some((line) => line.itemRef === dish.item.id) ||
        this.pendingItemSelection?.itemId === dish.item.id ||
        this.queuedItemRequests.some((q) => q.itemId === dish.item.id);
      const isModifier = [...this.cart.items.map((l) => l.itemRef), this.pendingItemSelection?.itemId ?? ""].some(
        (itemId) => {
          const item = this.deps.menu.items.find((i) => i.id === itemId);
          if (!item) return false;
          return item.modifierGroupIds.some((gid) => {
            const group = groups.get(gid);
            return Boolean(group && resolveOptionInGroup(group, dish.clauseText));
          });
        }
      );
      const siblingIsModified = dishes.some((other) => {
        if (other.item.id === dish.item.id) return false;
        const item = this.deps.menu.items.find((i) => i.id === other.item.id);
        if (!item) return false;
        return item.modifierGroupIds.some((gid) => {
          const group = groups.get(gid);
          return Boolean(group && resolveOptionInGroup(group, dish.clauseText));
        });
      });
      const sharesClauseWithCoveredDish = dishes.some(
        (other) =>
          other.item.id !== dish.item.id &&
          other.clauseText === dish.clauseText &&
          (this.cart.items.some((line) => line.itemRef === other.item.id) ||
            this.pendingItemSelection?.itemId === other.item.id)
      );
      if (covered || isModifier || sharesClauseWithCoveredDish || siblingIsModified) {
        this.missedDishNames.delete(dish.item.id);
      }
      else this.missedDishNames.set(dish.item.id, dish.item.name);
    }
  }

  findUnfulfilledDishMention(): { itemName: string } | null {
    for (const line of this.cart.items) this.missedDishNames.delete(line.itemRef);
    const first = this.missedDishNames.entries().next();
    if (first.done) return null;
    return { itemName: first.value[1] };
  }

  private namePrompt(): string {
    return nameQuestionVariant(this.deps.callId, this.namePromptShift, this.failedNameAttempts);
  }

  /** The name question for this call, without moving to the next wording. */
  peekNameQuestion(): string {
    return this.namePrompt();
  }

  /** Spoken name question. Each ask moves to the next wording; the facts stay the same. */
  askForName(): string {
    const line = this.namePrompt();
    if (this.failedNameAttempts < 2) this.namePromptShift++;
    return line;
  }

  private invalidateCartReadCaches(): void {
    for (const key of this.turnToolResults.keys()) {
      if (key.startsWith("get_cart:") || key.startsWith("read_back:")) {
        this.turnToolResults.delete(key);
      }
    }
  }

  getCart(): Cart {
    return this.cart;
  }

  getConfirmedOrder(): ConfirmedOrder | null {
    return this.confirmedOrder;
  }

  getRecentCallerOrders(): ConfirmedOrder[] {
    return this.recentCallerOrders;
  }

  async loadRecentCallerOrders(): Promise<ConfirmedOrder[]> {
    const hash = this.deps.callbackHash;
    if (!hash) {
      this.recentCallerOrders = [];
      return [];
    }
    const sinceIso = new Date(this.nowMs() - RECENT_ORDER_LOOKBACK_MS).toISOString();
    try {
      this.recentCallerOrders = await this.deps.store.findRecentSubmittedOrdersByCallerHash(
        this.deps.restaurant.id,
        hash,
        sinceIso,
        5
      );
    } catch {
      this.recentCallerOrders = [];
    }
    return this.recentCallerOrders;
  }

  formatRecentCallerOrdersSpeech(): string {
    if (this.recentCallerOrders.length === 0) {
      return "I don't see a recent order from this number in the last hour. Would you like to place a new order?";
    }
    const latest = this.recentCallerOrders[0]!;
    const items = latest.items
      .map((item) => {
        const size = item.sizeCopy ? `${item.sizeCopy} ` : "";
        const note = item.note ? ` with ${item.note}` : "";
        return `${item.qty} ${size}${item.nameCopy}${note}`.replace(/\s+/g, " ").trim();
      })
      .join(", ");
    const name = latest.customerFirstName ? ` under ${latest.customerFirstName}` : "";
    return `I found order number ${latest.orderNumber}${name}: ${items || "no items listed"}. That order is already submitted. Did you want to change something, or place a new order?`;
  }

  getPendingItemSelection(): PendingItemSelection | null {
    return this.pendingItemSelection;
  }

  clearPendingItemSelection(): void {
    this.pendingItemSelection = null;
  }

  /**
   * Records a kitchen/ingredient modification note (e.g. "no onions", "no pickles", "no cheese")
   * on the currently pending item without dropping it, and appends the utterance to its speech window.
   */
  addNoteToPendingItem(noteText: string, callerText: string): PendingItemSelection | null {
    if (!this.pendingItemSelection) return null;
    const merged = mergeKitchenNotes(this.pendingItemSelection.note, [noteText]);
    const priorWindow = this.pendingItemSelection.itemSpeechWindow ?? [];
    const nextWindow =
      callerText && priorWindow[priorWindow.length - 1] !== callerText
        ? [...priorWindow, callerText]
        : [...priorWindow];
    this.pendingItemSelection = {
      ...this.pendingItemSelection,
      note: merged,
      itemSpeechWindow: nextWindow,
    };
    return this.pendingItemSelection;
  }

  getQueuedItemRequests(): QueuedItemRequest[] {
    return [...this.queuedItemRequests];
  }

  isItemQueued(itemId: string): boolean {
    return this.queuedItemRequests.some((q) => q.itemId === itemId);
  }

  clearQueuedItemRequests(): void {
    this.queuedItemRequests = [];
  }

  enqueueItemRequest(req: QueuedItemRequest): { queued: boolean; deduplicated: boolean } {
    const existingSameTurn = this.queuedItemRequests.find(
      (q) =>
        q.itemId === req.itemId &&
        q.queuedTurnId !== undefined &&
        q.queuedTurnId === req.queuedTurnId
    );
    if (existingSameTurn) {
      return { queued: true, deduplicated: true };
    }
    this.queuedItemRequests.push({
      ...req,
      modifiers: req.modifiers.map((m) => ({ ...m })),
      queuedTurnId: req.queuedTurnId ?? this.currentTurnId,
    });
    return { queued: true, deduplicated: false };
  }

  /**
   * Matches a required size for the active pending item (e.g. "6 piece", "12 piece", "small", "large").
   */
  matchPendingMissingSize(query: string): {
    pending: PendingItemSelection;
    size: MenuItemSize;
    matchedText: string;
  } | null {
    const pending = this.pendingItemSelection;
    if (!pending || !query.trim() || pending.sizeSoFar) return null;
    const pendingItem = this.deps.menu.items.find((i) => i.id === pending.itemId);
    if (!pendingItem?.sizes || pendingItem.sizes.length === 0) return null;
    const m = matchSizeInSpeech(query, pendingItem.sizes);
    if (!m) return null;
    return { pending, size: m.size, matchedText: m.matchedText };
  }

  /**
   * Matches ALL required choices (size and/or required modifier groups such as Cook Temperature,
   * Choice of Side, Wing Sauce, Salad Dressing) that appear in a single caller utterance
   * (e.g. "medium, and the wings" or "12 piece buffalo, and mozzarella sticks").
   */
  matchPendingMissingChoices(query: string): {
    pending: PendingItemSelection;
    size?: MenuItemSize;
    modifiers: Array<{ group: ModifierGroup; option: ModifierGroup["options"][number] }>;
    matchedTexts: string[];
  } | null {
    const pending = this.pendingItemSelection;
    if (!pending || !query.trim()) return null;
    const pendingItem = this.deps.menu.items.find((i) => i.id === pending.itemId);
    if (!pendingItem) return null;

    const matchedTexts: string[] = [];
    let matchedSize: MenuItemSize | undefined;
    if (!pending.sizeSoFar && pendingItem.sizes && pendingItem.sizes.length > 0) {
      const sz = matchSizeInSpeech(query, pendingItem.sizes);
      if (sz) {
        matchedSize = sz.size;
        matchedTexts.push(sz.matchedText);
      }
    }

    const groupsById = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));
    const candidateGroups: ModifierGroup[] = [];
    for (const gid of pendingItem.modifierGroupIds) {
      const grp = groupsById.get(gid);
      if (!grp || grp.min <= 0) continue;
      if (pending.missingGroupName && grp.name === pending.missingGroupName) {
        candidateGroups.unshift(grp);
      } else {
        candidateGroups.push(grp);
      }
    }

    const positiveOnly = normSpeechForMatch(
      query.replace(
        /\b(?:no|without|hold(?:\s+the)?|skip(?:\s+the)?|don'?t\s+want(?:\s+the)?)\s+[a-z][a-z\s]{1,22}/gi,
        " "
      )
    );
    const positiveSing = positiveOnly
      .split(" ")
      .filter(Boolean)
      .map(singularizeSimple)
      .join(" ");

    const matchedModifiers: Array<{
      group: ModifierGroup;
      option: ModifierGroup["options"][number];
    }> = [];

    for (const grp of candidateGroups) {
      // Skip groups already satisfied in modifiersSoFar
      const alreadyHasGroup = pending.modifiersSoFar.some((m) => Boolean(resolveOptionInGroup(grp, m)));
      if (alreadyHasGroup) continue;

      const direct = resolveOptionInGroup(grp, query);
      if (direct && direct.available && !direct.is86) {
        matchedModifiers.push({ group: grp, option: direct });
        matchedTexts.push(normSpeechForMatch(direct.name));
        continue;
      }

      if (!positiveOnly) continue;
      const availableOpts = grp.options
        .filter((o) => o.available && !o.is86)
        .sort((a, b) => b.name.length - a.name.length);
      let foundInGroup: { option: ModifierGroup["options"][number]; phrase: string } | null = null;
      for (const opt of availableOpts) {
        const phrases = [opt.name, ...(opt.spokenNicknames ?? [])];
        for (const phrase of phrases) {
          const pNorm = normSpeechForMatch(phrase);
          const pSing = pNorm
            .split(" ")
            .filter(Boolean)
            .map(singularizeSimple)
            .join(" ");
          if (
            pSing.length >= 4 &&
            (hasPhraseWordBoundary(positiveOnly, pNorm) ||
              hasPhraseWordBoundary(positiveSing, pSing))
          ) {
            foundInGroup = { option: opt, phrase: pNorm };
            break;
          }
        }
        if (foundInGroup) break;
        const optWords = normSpeechForMatch(opt.name)
          .split(" ")
          .filter(Boolean)
          .map(singularizeSimple);
        if (optWords.length >= 2) {
          const tailTwo = optWords.slice(-2).join(" ");
          if (tailTwo.length >= 6 && hasPhraseWordBoundary(positiveSing, tailTwo)) {
            foundInGroup = { option: opt, phrase: tailTwo };
            break;
          }
        }
      }
      if (foundInGroup) {
        matchedModifiers.push({ group: grp, option: foundInGroup.option });
        matchedTexts.push(foundInGroup.phrase);
      }
    }

    if (!matchedSize && matchedModifiers.length === 0) return null;
    return {
      pending,
      size: matchedSize,
      modifiers: matchedModifiers,
      matchedTexts,
    };
  }

  /**
   * Applies matched choice(s) directly to the currently pending item (used when the caller answers
   * a pending choice and names another dish in the same sentence, e.g. "medium, and the wings").
   */
  applyChoicesToPending(
    choices: {
      size?: string;
      modifiers: Array<{ groupId?: string; optionQuery: string }>;
    },
    callerText: string,
    toolCallId: string
  ): ToolExecutionResult | null {
    const pending = this.pendingItemSelection;
    if (!pending) return null;
    return this.handleAddItem(
      toolCallId,
      {
        item: pending.itemId,
        size: choices.size ?? pending.sizeSoFar,
        qty: pending.qty,
        modifiers: [
          ...pending.modifiersSoFar.map((optionQuery) => ({ optionQuery })),
          ...choices.modifiers,
        ],
        note: pending.note ?? undefined,
      },
      { callerText }
    );
  }

  /**
   * Automatically processes queued item requests in FIFO order once no pending item is blocking.
   * Adds complete queued items straight to the cart and pauses on the first queued item that has
   * its own required choice(s) (which becomes the new `pendingItemSelection`).
   */
  drainQueuedItems(toolCallIdPrefix: string): {
    addedItems: CartItem[];
    nextPending: PendingItemSelection | null;
    failedMessages: string[];
  } {
    const addedItems: CartItem[] = [];
    const failedMessages: string[] = [];
    let idx = 0;
    while (!this.pendingItemSelection && this.queuedItemRequests.length > 0) {
      const next = this.queuedItemRequests.shift()!;
      idx++;
      const res = this.handleAddItem(
        `${toolCallIdPrefix}-q-${idx}`,
        {
          item: next.itemId,
          size: next.sizeQuery,
          qty: next.qty,
          modifiers: next.modifiers,
          note: next.note,
        },
        { callerText: next.callerText }
      );
      if (res.ok && res.data["addedLine"]) {
        addedItems.push(res.data["addedLine"] as CartItem);
      } else if (this.pendingItemSelection) {
        break;
      } else if (!res.ok) {
        const msg = typeof res.data["message"] === "string" ? res.data["message"] : "";
        if (msg) failedMessages.push(msg);
      }
    }
    return {
      addedItems,
      nextPending: this.pendingItemSelection,
      failedMessages,
    };
  }

  /**
   * Fix 2l & Follow-up 2: Returns the matching option from the pending item's missing modifier
   * group if `query` refers to one of those pending choices (standalone like "Crispy Onion Rings"
   * or inside a longer utterance like "onion rings and a lemonade"), while ignoring negated
   * phrases like "no onions on the burger".
   */
  matchPendingMissingOption(query: string): {
    pending: PendingItemSelection;
    group: ModifierGroup;
    option: ModifierGroup["options"][number];
  } | null {
    const pending = this.pendingItemSelection;
    if (!pending || !query.trim()) return null;
    const pendingItem = this.deps.menu.items.find((i) => i.id === pending.itemId);
    if (!pendingItem) return null;
    const groupsById = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));

    // Check the explicitly missing group first, then any required group on the pending item
    const candidateGroups: ModifierGroup[] = [];
    for (const gid of pendingItem.modifierGroupIds) {
      const grp = groupsById.get(gid);
      if (!grp || grp.min <= 0) continue;
      if (pending.missingGroupName && grp.name === pending.missingGroupName) {
        candidateGroups.unshift(grp);
      } else {
        candidateGroups.push(grp);
      }
    }

    for (const grp of candidateGroups) {
      const opt = resolveOptionInGroup(grp, query);
      if (opt && opt.available && !opt.is86) {
        return { pending, group: grp, option: opt };
      }
    }

    // Longer multi-clause utterance fallback (e.g. "I'll get onion rings and a lemonade"):
    // strip negated clauses like "no onions" / "don't want sea salt fries" first, then check
    // longest option names / nicknames first using word boundaries.
    const positiveOnly = normSpeechForMatch(
      query.replace(
        /\b(?:no|without|hold(?:\s+the)?|skip(?:\s+the)?|don'?t\s+want(?:\s+the)?)\s+[a-z][a-z\s]{1,22}/gi,
        " "
      )
    );
    if (!positiveOnly) return null;
    const positiveSing = positiveOnly
      .split(" ")
      .filter(Boolean)
      .map(singularizeSimple)
      .join(" ");

    for (const grp of candidateGroups) {
      const availableOpts = grp.options
        .filter((o) => o.available && !o.is86)
        .sort((a, b) => b.name.length - a.name.length);
      for (const opt of availableOpts) {
        const phrases = [opt.name, ...(opt.spokenNicknames ?? [])];
        for (const phrase of phrases) {
          const pNorm = normSpeechForMatch(phrase);
          const pSing = pNorm
            .split(" ")
            .filter(Boolean)
            .map(singularizeSimple)
            .join(" ");
          if (
            pSing.length >= 4 &&
            (hasPhraseWordBoundary(positiveOnly, pNorm) ||
              hasPhraseWordBoundary(positiveSing, pSing))
          ) {
            return { pending, group: grp, option: opt };
          }
        }
        // Two-word tail match (e.g. "onion ring" -> "Crispy Onion Rings", "side salad" -> "House Side Salad")
        const optWords = normSpeechForMatch(opt.name)
          .split(" ")
          .filter(Boolean)
          .map(singularizeSimple);
        if (optWords.length >= 2) {
          const tailTwo = optWords.slice(-2).join(" ");
          if (tailTwo.length >= 6 && hasPhraseWordBoundary(positiveSing, tailTwo)) {
            return { pending, group: grp, option: opt };
          }
        }
      }
    }
    return null;
  }

  private formatNextOpenPrompt(nowUtc: Date): string {
    const next = getNextOpeningWindows(
      this.deps.restaurant.hours,
      this.deps.restaurant.holidayHours,
      this.deps.restaurant.timezone,
      nowUtc,
      7
    );
    const first = next[0];
    if (!first) {
      return "We're closed right now. What time during our open hours would you like to pick up?";
    }
    const openTime = formatTimeSpoken(first.open);
    const openPhrase = first.dayLabel === "today" ? `at ${openTime}` : `${first.dayLabel} at ${openTime}`;
    return `We're closed right now, and we open ${openPhrase}. What time would you like to pick up?`;
  }

  isAwaitingReadbackConfirmation(): boolean {
    if (!this.lastReadbackFingerprint || this.cart.items.length === 0 || this.confirmedOrder) {
      return false;
    }
    return this.lastReadbackFingerprint === computeCartFingerprint(this.cart);
  }

  getCheckoutState(nowMs?: number):
    | "empty"
    | "needs_name"
    | "needs_pickup_time"
    | "needs_readback"
    | "awaiting_confirmation"
    | "confirmed" {
    if (this.confirmedOrder) return "confirmed";
    if (this.cart.items.length === 0) return "empty";
    if (this.isAwaitingReadbackConfirmation()) return "awaiting_confirmation";
    if (!this.cart.customerFirstName) return "needs_name";
    if (!this.cart.pickupAt) {
      const hours = checkOpeningHours(
        this.deps.restaurant.hours,
        this.deps.restaurant.holidayHours,
        this.deps.restaurant.timezone,
        new Date(nowMs ?? this.nowMs())
      );
      if (!hours.acceptsImmediatePickup) return "needs_pickup_time";
    }
    return "needs_readback";
  }

  /**
   * Returns the exact single missing checkout detail and focused spoken question so the
   * assistant never loops on a generic "Would you like to confirm?" when name/pickup/read-back is missing.
   */
  getMissingCheckoutDetailPrompt(nowMs?: number): { code: string; message: string } {
    const state = this.getCheckoutState(nowMs);
    switch (state) {
      case "empty":
        return {
          code: "EMPTY_CART",
          message: "I don't have any items on your order yet. What can I get started for you?",
        };
      case "needs_name":
        return {
          code: "NAME_REQUIRED",
          message: this.namePrompt(),
        };
      case "needs_pickup_time":
        return {
          code: "SCHEDULED_TIME_REQUIRED",
          message: this.formatNextOpenPrompt(new Date(nowMs ?? this.nowMs())),
        };
      case "needs_readback":
        return {
          code: "READBACK_REQUIRED",
          message: "Let me read your order back first so we can make sure everything sounds right.",
        };
      case "awaiting_confirmation":
        return {
          code: "CONFIRMATION_REQUIRED",
          message: "Does everything I read back sound right to go ahead and place the order?",
        };
      case "confirmed":
        return {
          code: "ALREADY_CONFIRMED",
          message: `Order number ${this.confirmedOrder?.orderNumber ?? ""} is already confirmed.`,
        };
    }
  }

  private parseCallerConfirmed(args: Record<string, unknown>): boolean {
    const raw =
      args["caller_confirmed"] !== undefined ? args["caller_confirmed"] : args["confirmed"];
    if (raw === false) return false;
    if (raw === true) return true;
    if (typeof raw === "string") {
      const norm = raw.trim().toLowerCase();
      if (norm === "false" || norm === "no" || norm === "0") return false;
      if (norm === "true" || norm === "yes" || norm === "1") return true;
    }
    // If the model called confirm_order({}) with omitted argument right after read_back,
    // treat as confirmed rather than looping on CONFIRMATION_REQUIRED.
    if ((raw === undefined || raw === null) && this.isAwaitingReadbackConfirmation()) {
      return true;
    }
    return false;
  }

  private invalidateReadback(): void {
    this.lastReadbackFingerprint = null;
  }

  private findCartLineIndex(lineId?: string, matchItem?: string): number {
    if (lineId) {
      const idx = this.cart.items.findIndex((l) => l.lineId === lineId);
      if (idx >= 0) return idx;
    }
    if (matchItem) {
      const q = matchItem.trim().toLowerCase();
      const idx = this.cart.items.findIndex(
        (l) =>
          l.nameCopy.toLowerCase().includes(q) ||
          q.includes(l.nameCopy.toLowerCase()) ||
          l.itemRef === matchItem.trim()
      );
      if (idx >= 0) return idx;
    }
    return -1;
  }

  async execute(
    call: LlmToolCall,
    context?: {
      turnId?: string | number;
      callerText?: string;
      recentCallerText?: string;
      askedForName?: boolean;
    }
  ): Promise<ToolExecutionResult> {
    if (context?.turnId !== undefined) {
      this.beginCallerTurn(context.turnId);
    }
    if (context?.callerText) {
      this.noteCallerUtterance(context.callerText);
    }

    // Always normalize stringified primitives ("null", "false", "1") into real types or null.
    const args = normalizeToolArguments(call.arguments ?? {});

    // Per-turn duplicate guard for every tool (add_item has its own canonical-item &
    // idempotency_key guard; confirm_order has its own DB-backed idempotency guard;
    // end_call depends on live cart/confirmation state).
    const useGeneralTurnCache =
      call.name !== "add_item" && call.name !== "confirm_order" && call.name !== "end_call";
    const cacheKey = useGeneralTurnCache ? computeToolCallCacheKey(call.name, args) : null;
    if (cacheKey && this.turnToolResults.has(cacheKey)) {
      const cached = this.turnToolResults.get(cacheKey)!;
      return {
        ...cached,
        toolCallId: call.id,
        data: {
          ...cached.data,
          deduplicated: true,
          duplicateReason: "duplicate_tool_in_turn",
        },
      };
    }

    let result: ToolExecutionResult;
    switch (call.name) {
      case "search_menu":
        result = this.handleSearchMenu(call.id, typeof args["query"] === "string" ? args["query"] : "");
        break;
      case "add_item":
        result = this.handleAddItem(call.id, args, context);
        break;
      case "change_item":
        result = this.handleChangeItem(call.id, args, context);
        break;
      case "remove_item":
        result = this.handleRemoveItem(call.id, args);
        break;
      case "get_cart":
        result = this.handleGetCart(call.id);
        break;
      case "set_name":
        result = this.handleSetName(
          call.id,
          typeof args["first_name"] === "string" ? args["first_name"] : "",
          context
        );
        break;
      case "set_pickup_time":
        result = this.handleSetPickupTime(call.id, args);
        break;
      case "read_back":
        result = this.handleReadBack(call.id);
        break;
      case "confirm_order":
        result = await this.handleConfirmOrder(call.id, this.parseCallerConfirmed(args));
        break;
      case "transfer":
        result = this.handleTransfer(call.id, args, context);
        break;
      case "end_call":
        result = this.handleEndCall(call.id, args, context?.callerText);
        break;
      case "lookup_recent_orders":
        result = await this.handleLookupRecentOrders(call.id);
        break;
      default:
        return {
          toolCallId: call.id,
          name: call.name,
          ok: false,
          data: {
            error: `Unknown tool "${call.name}".`,
            message: "Sorry, could you say that again?",
          },
        };
    }

    const mutatedCart =
      result.ok &&
      !result.data["deduplicated"] &&
      (call.name === "add_item" ||
        call.name === "change_item" ||
        call.name === "remove_item" ||
        call.name === "set_name" ||
        call.name === "set_pickup_time");

    if (mutatedCart) {
      this.invalidateCartReadCaches();
      if (this.confirmedOrder) {
        const persisted = await this.persistConfirmedOrderEdits(call.id, call.name);
        if (!persisted.ok) {
          result = persisted;
        } else if (persisted.data["order"]) {
          result = {
            ...result,
            data: {
              ...result.data,
              persistedToSubmittedOrder: true,
              orderNumber: this.confirmedOrder.orderNumber,
              message:
                typeof result.data["message"] === "string"
                  ? `${result.data["message"]} I updated order number ${this.confirmedOrder.orderNumber}.`
                  : `I updated order number ${this.confirmedOrder.orderNumber}.`,
            },
          };
        }
      }
    }

    if (cacheKey) {
      this.turnToolResults.set(cacheKey, result);
    }

    if (context?.callerText) this.syncMissedDishes(context.callerText);
    return result;
  }

  private handleSearchMenu(toolCallId: string, query: string): ToolExecutionResult {
    const categoryList =
      detectBroadCategoryListQuestion(this.deps.menu, query) ??
      listAvailableItemsInCategory(this.deps.menu, query.trim());
    const ranked = categoryList
      ? categoryList.items.map((item) => ({
          item,
          categoryName: categoryList.categoryName,
          score: 100,
        }))
      : searchMenu(this.deps.menu, query, 12);
    const matches = ranked.map((m) => ({
      id: m.item.id,
      name: m.item.name,
      category: m.categoryName,
      available: m.item.available && !m.item.is86,
      is86: m.item.is86,
      sizes: m.item.sizes?.map((s) => ({
        id: s.id,
        name: s.name,
        spokenPrice: formatPriceSpoken(s.priceCents),
        available: s.available && !s.is86,
      })),
      spokenPrice:
        m.item.priceCents !== undefined ? formatPriceSpoken(m.item.priceCents) : undefined,
      allergenText: m.item.allergenText,
      dietaryTags: m.item.dietaryTags,
    }));

    return {
      toolCallId,
      name: "search_menu",
      ok: true,
      data: {
        query,
        matches,
        categories: this.deps.menu.categories.map((c) => c.name),
        listedAllInCategory: Boolean(categoryList),
        substitutionCaveat: ranked[0] ? packSizeCaveat(query, ranked[0].item) : null,
      },
    };
  }

  private buildDeduplicatedAddResponse(
    toolCallId: string,
    reason: "duplicate_in_turn" | "duplicate_idempotency_key",
    existingLine?: CartItem
  ): ToolExecutionResult {
    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    return {
      toolCallId,
      name: "add_item",
      ok: true,
      data: {
        deduplicated: true,
        duplicateReason: reason,
        message: `I already have the ${existingLine?.nameCopy ?? "item"} on your order.`,
        existingLine: existingLine ?? null,
        cart: {
          items: this.cart.items,
          customerFirstName: this.cart.customerFirstName,
          pickupAt: this.cart.pickupAt,
          isScheduled: this.cart.isScheduled,
          spokenPickupTime: this.spokenPickupTime,
        },
        items: this.cart.items,
        quote,
        spokenSubtotal: formatPriceSpoken(quote.subtotalCents),
        spokenTax: formatPriceSpoken(quote.taxCents),
        spokenTotal: formatPriceSpoken(quote.totalCents),
      },
    };
  }

  private handleAddItem(
    toolCallId: string,
    args: Record<string, unknown>,
    context?: { callerText?: string; recentCallerText?: string }
  ): ToolExecutionResult {
    const idempotencyKey =
      typeof args["idempotency_key"] === "string" && args["idempotency_key"].trim().length > 0
        ? args["idempotency_key"].trim()
        : null;

    if (idempotencyKey && this.seenAddIdempotencyKeys.has(idempotencyKey)) {
      const priorLineId = this.seenAddIdempotencyKeys.get(idempotencyKey);
      const existingLine = priorLineId
        ? this.cart.items.find((l) => l.lineId === priorLineId)
        : undefined;
      return this.buildDeduplicatedAddResponse(
        toolCallId,
        "duplicate_idempotency_key",
        existingLine
      );
    }

    let rawMods: Array<{ groupId?: string; optionQuery: string }> = Array.isArray(args["modifiers"])
      ? (args["modifiers"] as unknown[])
          .map((m) =>
            typeof m === "string"
              ? { optionQuery: m }
              : {
                  groupId:
                    typeof (m as Record<string, unknown>)["groupId"] === "string"
                      ? String((m as Record<string, unknown>)["groupId"])
                      : undefined,
                  optionQuery: String(
                    (m as Record<string, unknown>)["optionQuery"] ??
                      (m as Record<string, unknown>)["option"] ??
                      ""
                  ),
                }
          )
          .filter((m) => m.optionQuery.trim().length > 0)
      : [];

    let itemQuery = cleanOptionalString(args["item"]) ?? "";
    let sizeQuery = cleanOptionalString(args["size"]);
    let qty = typeof args["qty"] === "number" ? args["qty"] : 1;
    let note = cleanOptionalString(args["note"]);

    // Fix 2l: When a pending item is awaiting a required side/modifier choice and the model calls
    // add_item with that side/choice as the `item` (e.g. add_item("Crispy Onion Rings") while a
    // Double Smash Burger is awaiting Choice of Side), apply it to the pending item instead.
    let appliedToPending = false;
    if (this.pendingItemSelection && itemQuery) {
      const resolvedDirect = resolveMenuItem(this.deps.menu, itemQuery);
      const isPendingItemItself =
        resolvedDirect.kind === "matched" &&
        resolvedDirect.item.id === this.pendingItemSelection.itemId;
      if (!isPendingItemItself) {
        const pendingMatch = this.matchPendingMissingOption(itemQuery);
        if (pendingMatch) {
          appliedToPending = true;
          itemQuery = pendingMatch.pending.itemId;
          sizeQuery = sizeQuery ?? pendingMatch.pending.sizeSoFar;
          qty = pendingMatch.pending.qty;
          note = mergeKitchenNotes(pendingMatch.pending.note, note ? [note] : []) ?? undefined;
          rawMods = [
            ...pendingMatch.pending.modifiersSoFar.map((optionQuery) => ({ optionQuery })),
            ...rawMods,
            { groupId: pendingMatch.group.id, optionQuery: pendingMatch.option.id },
          ];
        }
      }
    }

    const resolvedForFilter = resolveMenuItem(this.deps.menu, itemQuery);
    const targetMenuItem: MenuItem | undefined =
      resolvedForFilter.kind === "matched" ? resolvedForFilter.item : undefined;
    const isContinuingPending = Boolean(
      this.pendingItemSelection && targetMenuItem?.id === this.pendingItemSelection.itemId
    );
    const isDifferentDishWhilePending = Boolean(
      this.pendingItemSelection &&
        targetMenuItem &&
        targetMenuItem.id !== this.pendingItemSelection.itemId &&
        targetMenuItem.available &&
        !targetMenuItem.is86 &&
        !appliedToPending
    );

    // Fix 2g & Follow-up 4: Never let the model hallucinate a cook temperature, side, size, or kitchen
    // note that the caller never said, and narrow the speech window strictly to the current item's
    // turns (since it was started), NOT the last 6 caller utterances from earlier items.
    if (context?.callerText !== undefined && !appliedToPending) {
      const speechPool = isContinuingPending
        ? [...(this.pendingItemSelection?.itemSpeechWindow ?? []), context.callerText]
            .filter(Boolean)
            .join(" ")
        : context.callerText;

      const groupsById = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));
      const allowedGroups = targetMenuItem
        ? targetMenuItem.modifierGroupIds
            .map((gid) => groupsById.get(gid))
            .filter((g): g is ModifierGroup => Boolean(g))
        : [];
      const pendingModsLower = new Set(
        isContinuingPending
          ? this.pendingItemSelection!.modifiersSoFar.map((m) => m.trim().toLowerCase())
          : []
      );
      const pendingNoteLower = isContinuingPending
        ? (this.pendingItemSelection!.note ?? "").trim().toLowerCase()
        : "";
      const pendingSizeLower = isContinuingPending
        ? (this.pendingItemSelection!.sizeSoFar ?? "").trim().toLowerCase()
        : "";

      if (
        isDifferentDishWhilePending &&
        sizeQuery &&
        sizeQuery.trim().toLowerCase() !== pendingSizeLower &&
        targetMenuItem?.sizes &&
        targetMenuItem.sizes.length > 0 &&
        !matchSizeInSpeech(speechPool, targetMenuItem.sizes)
      ) {
        sizeQuery = undefined;
      }
      if (rawMods.length > 0 && allowedGroups.length > 0) {
        const kept: typeof rawMods = [];
        for (const m of rawMods) {
          const low = m.optionQuery.trim().toLowerCase();
          if (pendingModsLower.has(low) || isModifierMentionedInSpeech(m.optionQuery, speechPool, allowedGroups)) {
            kept.push(m);
            continue;
          }
          // The caller asked for this earlier (for example "extra cheese" before the item
          // was in the cart). Keep it only when that earlier sentence was about this item,
          // not a note that belonged to a different dish.
          const recent = context?.recentCallerText ?? "";
          if (
            isKitchenNotePhrase(m.optionQuery) &&
            recentNoteTargetsItem(m.optionQuery, recent, targetMenuItem, this.deps.menu)
          ) {
            note = mergeKitchenNotes(note, [m.optionQuery]) ?? undefined;
          }
        }
        rawMods = kept;
      }
      const recent = context?.recentCallerText ?? "";
      const keptFromEarlierSentence =
        Boolean(note) &&
        Boolean(targetMenuItem) &&
        recentNoteTargetsItem(note!, recent, targetMenuItem, this.deps.menu);
      if (
        note &&
        note.trim().toLowerCase() !== pendingNoteLower &&
        !isNoteMentionedInSpeech(note, speechPool) &&
        !keptFromEarlierSentence
      ) {
        note = undefined;
      }

      // Preserve previously recorded size, modifiers & note when continuing the same pending item
      if (isContinuingPending && this.pendingItemSelection) {
        sizeQuery = sizeQuery ?? this.pendingItemSelection.sizeSoFar;
        const currentLower = new Set(rawMods.map((m) => m.optionQuery.trim().toLowerCase()));
        for (const prevMod of this.pendingItemSelection.modifiersSoFar) {
          if (!currentLower.has(prevMod.trim().toLowerCase())) {
            rawMods.unshift({ optionQuery: prevMod });
          }
        }
        note = mergeKitchenNotes(this.pendingItemSelection.note, note ? [note] : []) ?? undefined;
      }
    } else if (isContinuingPending && this.pendingItemSelection) {
      sizeQuery = sizeQuery ?? this.pendingItemSelection.sizeSoFar;
    }

    // Pending-item queue: when another item is currently waiting on a required choice (cook temp,
    // side, size, sauce, etc.), NEVER drop or overwrite the pending item. Queue the new dish to be
    // added automatically as soon as the pending item is finished (preserving immediate add only for
    // complete explicitly-additive drinks like "Also add a large lemonade").
    if (isDifferentDishWhilePending && this.pendingItemSelection && targetMenuItem) {
      const targetCatName =
        this.deps.menu.categories.find((c) => c.id === targetMenuItem.categoryId)?.name.toLowerCase() ??
        "";
      const isDrinkItem =
        targetMenuItem.categoryId.toLowerCase().includes("drink") ||
        targetMenuItem.categoryId.toLowerCase().includes("beverage") ||
        targetCatName.includes("drink") ||
        targetCatName.includes("beverage");
      const isCompleteAdditiveDrink =
        isDrinkItem &&
        Boolean(context?.callerText && /\b(also|add|plus)\b/i.test(context.callerText)) &&
        this.deps.engine.buildValidatedCartItem(
          {
            itemQuery,
            sizeQuery,
            qty,
            confirmedLargeQty: args["confirmed_large_qty"] === true,
            modifiers: rawMods,
            useDefaultsForRequired: false,
            note,
          },
          this.deps.menu
        ).ok;

      if (!isCompleteAdditiveDrink) {
        const enqueueRes = this.enqueueItemRequest({
          itemId: targetMenuItem.id,
          itemName: targetMenuItem.name,
          itemQuery: targetMenuItem.id,
          sizeQuery,
          qty,
          modifiers: rawMods,
          note,
          callerText: context?.callerText ?? targetMenuItem.name,
          queuedTurnId: this.currentTurnId,
        });
        const pending = this.pendingItemSelection;
        const lcPendingReason =
          pending.missingReason.length > 0
            ? pending.missingReason[0]!.toLowerCase() + pending.missingReason.slice(1)
            : pending.missingReason;
        return {
          toolCallId,
          name: "add_item",
          ok: true,
          data: {
            queued: true,
            deduplicated: enqueueRes.deduplicated,
            queuedItemId: targetMenuItem.id,
            queuedItemName: targetMenuItem.name,
            pendingItemId: pending.itemId,
            pendingItemName: pending.itemName,
            pendingMissingReason: pending.missingReason,
            message: `Sure, I'll add the ${targetMenuItem.name} too! Quick thing first, ${lcPendingReason}`,
          },
        };
      }
    }

    if (context?.callerText && targetMenuItem && !isContinuingPending && !appliedToPending) {
      const competitors = unnamedAmbiguousTarget(this.deps.menu, context.callerText, targetMenuItem);
      if (competitors && competitors.length >= 2) {
        const names = competitors.map((candidate) => candidate.name);
        const shown = names.slice(0, 4);
        const message =
          names.length > 4
            ? `Sure! A few favorites are the ${shown.join(", ")} — which one sounds good, or want to hear the rest?`
            : `Did you mean ${shown.length === 2 ? `${shown[0]} or ${shown[1]}` : `${shown.slice(0, -1).join(", ")}, or ${shown[shown.length - 1]}`}?`;
        return {
          toolCallId,
          name: "add_item",
          ok: false,
          data: {
            code: "ITEM_AMBIGUOUS",
            message,
            error: message,
            candidates: competitors.slice(0, 8).map((candidate) => ({ id: candidate.id, name: candidate.name })),
          },
        };
      }
    }

    if (context?.callerText && targetMenuItem) {
      // If continuing a pending item and the model omitted the size the caller just answered
      // (e.g. "Bowl" for Roasted Tomato Basil Soup), apply the spoken size so we never re-ask.
      if (
        isContinuingPending &&
        !sizeQuery &&
        targetMenuItem.sizes &&
        targetMenuItem.sizes.length > 0
      ) {
        const spokenSize = matchSizeInSpeech(context.callerText, targetMenuItem.sizes);
        if (spokenSize) {
          sizeQuery = spokenSize.size.name;
        }
      }

      const groupsByIdForAmbiguity = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));
      const choiceGroups = targetMenuItem.modifierGroupIds
        .map((gid) => groupsByIdForAmbiguity.get(gid))
        .filter((g): g is ModifierGroup => Boolean(g));
      for (const group of choiceGroups) {
        const fits = modifierOptionsFittingSpeech(group, context.callerText, this.deps.menu);
        if (fits.length === 1) {
          const spoken = fits[0]!;
          const speechNorm = context.callerText.toLowerCase();
          let groupAlreadyHasChoice = false;
          rawMods = rawMods.map((mod) => {
            const resolved = resolveOptionInGroup(group, mod.optionQuery);
            if (!resolved) {
              // If the model passed a mismatched option (e.g. "Grilled Top Sirloin" when caller
              // said "grilled chicken") that belongs to NO group on this item, replace it with
              // the exact spoken option.
              const belongsAnywhere = choiceGroups.some((g) => Boolean(resolveOptionInGroup(g, mod.optionQuery)));
              if (!belongsAnywhere && !isKitchenNotePhrase(mod.optionQuery)) {
                groupAlreadyHasChoice = true;
                return { groupId: group.id, optionQuery: spoken.id };
              }
              return mod;
            }
            groupAlreadyHasChoice = true;
            if (resolved.id === spoken.id) return mod;
            const callerNamedModelChoice =
              speechNorm.includes(resolved.name.toLowerCase()) ||
              (resolved.spokenNicknames ?? []).some((nickname) =>
                nickname.length >= 3 && speechNorm.includes(nickname.toLowerCase())
              );
            if (callerNamedModelChoice) return mod;
            return { groupId: group.id, optionQuery: spoken.id };
          });
          // If the caller explicitly answered a pending required choice or named a protein/modifier
          // for this item and the model omitted it from `modifiers`, include it directly.
          if (!groupAlreadyHasChoice && (isContinuingPending || group.min > 0 || /protein|dressing/i.test(group.name))) {
            rawMods.push({ groupId: group.id, optionQuery: spoken.id });
          }
          continue;
        }
        if (fits.length < 2) continue;
        const pickedIndex = rawMods.findIndex((mod) => {
          const resolved = resolveOptionInGroup(group, mod.optionQuery);
          return Boolean(resolved && fits.some((option) => option.id === resolved.id));
        });
        if (pickedIndex < 0) continue;
        const keptMods = rawMods.filter((_, index) => index !== pickedIndex);
        const fitNames = fits.map((option) => option.name);
        const message = `Did you mean ${
          fitNames.length === 2
            ? `${fitNames[0]} or ${fitNames[1]}`
            : `${fitNames.slice(0, -1).join(", ")}, or ${fitNames[fitNames.length - 1]}`
        }?`;
        const priorWindow = this.pendingItemSelection?.itemId === targetMenuItem.id
          ? (this.pendingItemSelection.itemSpeechWindow ?? [])
          : [];
        this.pendingItemSelection = {
          itemId: targetMenuItem.id,
          itemName: targetMenuItem.name,
          missingReason: message,
          missingGroupName: group.name,
          missingOptions: fitNames,
          sizeSoFar: sizeQuery,
          modifiersSoFar: keptMods.map((mod) => mod.optionQuery),
          qty,
          note: note ?? null,
          itemSpeechWindow: context.callerText ? [...priorWindow, context.callerText] : priorWindow,
        };
        return {
          toolCallId,
          name: "add_item",
          ok: false,
          data: {
            code: "MODIFIER_AMBIGUOUS",
            message,
            error: message,
            candidates: fits.map((option) => ({ id: option.id, name: option.name })),
          },
        };
      }
    }

    // Never silently fill missing required choices with menu defaults; always ask the caller.
    const outcome = this.deps.engine.buildValidatedCartItem(
      {
        itemQuery,
        sizeQuery,
        qty,
        confirmedLargeQty: args["confirmed_large_qty"] === true,
        modifiers: rawMods,
        useDefaultsForRequired: false,
        note,
      },
      this.deps.menu
    );

    if (!outcome.ok || !outcome.item) {
      if (
        outcome.resolvedItem &&
        (outcome.code === "MISSING_REQUIRED_MODIFIER" || outcome.code === "SIZE_REQUIRED") &&
        (!this.pendingItemSelection || this.pendingItemSelection.itemId === outcome.resolvedItem.id)
      ) {
        const samePending = this.pendingItemSelection?.itemId === outcome.resolvedItem.id;
        const priorWindow = samePending ? (this.pendingItemSelection?.itemSpeechWindow ?? []) : [];
        const nextWindow =
          context?.callerText && priorWindow[priorWindow.length - 1] !== context.callerText
            ? [...priorWindow, context.callerText]
            : [...priorWindow];
        this.pendingItemSelection = {
          itemId: outcome.resolvedItem.id,
          itemName: outcome.resolvedItem.name,
          missingReason: outcome.message,
          missingGroupName: outcome.missingGroup?.name,
          missingOptions:
            outcome.missingGroup?.options.map((o) => o.name) ??
            outcome.availableSizes?.map((s) => s.name),
          sizeSoFar: sizeQuery ?? (samePending ? this.pendingItemSelection?.sizeSoFar : undefined),
          modifiersSoFar: rawMods.map((m) => m.optionQuery),
          qty,
          note: note ?? null,
          itemSpeechWindow: nextWindow,
        };
      }
      return {
        toolCallId,
        name: "add_item",
        ok: false,
        data: {
          code: outcome.code,
          message: outcome.message,
          error: outcome.message,
          resolvedItem: outcome.resolvedItem,
          alternatives: outcome.alternatives,
          candidates: outcome.candidates,
          availableSizes: outcome.availableSizes,
          missingGroup: outcome.missingGroup,
        },
      };
    }

    // Same-turn duplicate add_item guard: if an earlier tool call in this caller turn
    // already added the exact same item/size/modifiers/quantity/note (and it is still in
    // the cart), return the current cart without adding a duplicate.
    const signature = computeAddItemSignature(outcome.item);
    const priorLineId = this.turnAddedSignatures.get(signature);
    if (priorLineId) {
      const existingLine = this.cart.items.find((l) => l.lineId === priorLineId);
      if (existingLine) {
        if (idempotencyKey) {
          this.seenAddIdempotencyKeys.set(idempotencyKey, existingLine.lineId);
        }
        return this.buildDeduplicatedAddResponse(toolCallId, "duplicate_in_turn", existingLine);
      }
    }

    // Cross-turn accidental duplicate guard: when the model re-calls add_item on a later turn
    // for an identical item already in the cart without the caller asking for another/more/qty,
    // return the existing cart line instead of duplicating the item in read-back & total.
    if (
      context?.callerText !== undefined &&
      !/\b(another|one\s+more|second|additional|extra|more|again|two|2|three|3|four|4)\b/i.test(
        context.callerText
      )
    ) {
      const existingCartLine = this.cart.items.find(
        (l) => computeAddItemSignature(l) === signature
      );
      if (existingCartLine) {
        if (idempotencyKey) {
          this.seenAddIdempotencyKeys.set(idempotencyKey, existingCartLine.lineId);
        }
        return this.buildDeduplicatedAddResponse(toolCallId, "duplicate_in_turn", existingCartLine);
      }
    }

    // Tentatively push and enforce per-restaurant order size limits (Section 9)
    this.cart.items.push(outcome.item);
    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );

    if (!limitCheck.ok) {
      this.cart.items.pop();
      return {
        toolCallId,
        name: "add_item",
        ok: false,
        data: {
          code: "ORDER_LIMIT_EXCEEDED",
          message: limitCheck.message,
          error: limitCheck.message,
          requiresTransfer: true,
        },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    this.turnAddedSignatures.set(signature, outcome.item.lineId);
    if (idempotencyKey) {
      this.seenAddIdempotencyKeys.set(idempotencyKey, outcome.item.lineId);
    }

    // Only clear pendingItemSelection when the pending item itself was completed; once it finishes,
    // automatically drain any queued dishes in FIFO order.
    let drainedAddedItems: CartItem[] = [];
    let nextPendingAfterDrain: PendingItemSelection | null = null;
    let finalQuote = limitCheck.quote;
    if (this.pendingItemSelection && outcome.item.itemRef === this.pendingItemSelection.itemId) {
      this.pendingItemSelection = null;
      if (this.queuedItemRequests.length > 0) {
        const drained = this.drainQueuedItems(toolCallId);
        drainedAddedItems = drained.addedItems;
        nextPendingAfterDrain = drained.nextPending;
        if (drainedAddedItems.length > 0) {
          finalQuote = this.deps.engine.checkOrderLimits(
            this.cart,
            this.deps.menu,
            this.deps.restaurant.taxRateBps,
            this.deps.restaurant.maxOrderCents
          ).quote;
        }
      }
    }
    this.invalidateReadback();
    return {
      toolCallId,
      name: "add_item",
      ok: true,
      data: {
        message: outcome.message,
        addedLine: outcome.item,
        drainedAddedItems: drainedAddedItems.length > 0 ? drainedAddedItems : undefined,
        nextPending: nextPendingAfterDrain ?? undefined,
        quote: finalQuote,
        spokenSubtotal: formatPriceSpoken(finalQuote.subtotalCents),
      },
    };
  }

  private handleChangeItem(
    toolCallId: string,
    args: Record<string, unknown>,
    context?: { callerText?: string; recentCallerText?: string }
  ): ToolExecutionResult {
    const lineIdArg = cleanOptionalString(args["line_id"]);
    const matchItemArg = cleanOptionalString(args["match_item"]);
    let idx = this.findCartLineIndex(lineIdArg, matchItemArg);
    if (idx < 0 && !lineIdArg && !matchItemArg && this.cart.items.length === 1) {
      idx = 0;
    }

    if (idx < 0) {
      const msg = "I didn't see that item on your order yet. Which item did you want to change?";
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: "LINE_NOT_FOUND",
          message: msg,
          error: msg,
        },
      };
    }

    const existing = this.cart.items[idx]!;
    const newItemArg = cleanOptionalString(args["new_item"]);
    const isSwappingItem = Boolean(newItemArg);
    const itemQuery = newItemArg ?? existing.itemRef;

    const sizeArg = cleanOptionalString(args["size"]);
    const sizeQuery =
      sizeArg !== undefined
        ? sizeArg
        : isSwappingItem
          ? undefined
          : (existing.sizeId ?? existing.sizeCopy ?? undefined);

    const qty = typeof args["qty"] === "number" ? args["qty"] : existing.qty;

    let rawExplicitModifiers = Array.isArray(args["modifiers"])
      ? (args["modifiers"] as unknown[])
          .map((m) => (typeof m === "string" ? m : String(m ?? "")).trim())
          .filter((m) => m.length > 0 && !isPlaceholderModifierString(m))
      : [];

    // Check if the model put kitchen/prep note requests (e.g. ["Extra Sauce"], ["no onions"]) into
    // `modifiers` when none of them match a real modifier option on this item. Preserve existing
    // required modifiers and save those phrases onto the item note instead (Fix 2).
    const existingMenuItem = !isSwappingItem
      ? this.deps.menu.items.find((i) => i.id === existing.itemRef)
      : undefined;
    const resolvedTarget = isSwappingItem
      ? resolveMenuItem(this.deps.menu, itemQuery)
      : undefined;
    const targetMenuItem =
      resolvedTarget?.kind === "matched" ? resolvedTarget.item : existingMenuItem;
    const groupsById = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));
    const existingAllowedGroups: ModifierGroup[] = existingMenuItem
      ? existingMenuItem.modifierGroupIds
          .map((gid) => groupsById.get(gid))
          .filter((g): g is ModifierGroup => Boolean(g))
      : [];
    const targetAllowedGroups: ModifierGroup[] = targetMenuItem
      ? targetMenuItem.modifierGroupIds
          .map((gid) => groupsById.get(gid))
          .filter((g): g is ModifierGroup => Boolean(g))
      : [];
    const allowedOptionNamesLower = new Set<string>();
    for (const g of existingAllowedGroups) {
      for (const o of g.options) {
        allowedOptionNamesLower.add(o.name.trim().toLowerCase());
        allowedOptionNamesLower.add(o.id.trim().toLowerCase());
      }
    }

    // Follow-up 4: Apply the same guessed-modifier and note stripping to change_item using a
    // narrowed speech window limited to this item's change turn(s), not the last 6 caller turns.
    const priorChangeUtterances =
      this.pendingChangeSpeechWindow?.lineId === existing.lineId
        ? this.pendingChangeSpeechWindow.utterances
        : [];
    const changeSpeechPool =
      context?.callerText !== undefined
        ? [...priorChangeUtterances, context.callerText].filter(Boolean).join(" ")
        : undefined;

    let cleanedNote = cleanOptionalString(args["note"]);
    if (changeSpeechPool !== undefined) {
      const existingModKeysLower = new Set(
        !isSwappingItem
          ? existing.modifiers.flatMap((m) => [
              m.nameCopy.trim().toLowerCase(),
              m.modifierOptionId.trim().toLowerCase(),
            ])
          : []
      );
      if (rawExplicitModifiers.length > 0 && targetAllowedGroups.length > 0) {
        rawExplicitModifiers = rawExplicitModifiers.filter((m) => {
          const low = m.trim().toLowerCase();
          if (existingModKeysLower.has(low)) return true;
          // Preserve unmatched kitchen note phrases only if spoken, and let unmatched invalid
          // side queries (e.g. "baked potato") through if actually spoken so closest-option
          // suggestion still fires.
          return (
            isModifierMentionedInSpeech(m, changeSpeechPool, targetAllowedGroups) ||
            isNoteMentionedInSpeech(m, changeSpeechPool)
          );
        });
      }
      if (
        cleanedNote &&
        cleanedNote.trim().toLowerCase() !== (existing.note ?? "").trim().toLowerCase() &&
        !isNoteMentionedInSpeech(cleanedNote, changeSpeechPool)
      ) {
        cleanedNote = undefined;
      }
    }

    // Issue 3: Match modifiers/proteins/dressings to the exact option the caller named in
    // change_item (never substitute a different protein; clarify if ambiguous).
    if (context?.callerText && targetAllowedGroups.length > 0) {
      const speechNorm = context.callerText.toLowerCase();
      for (const group of targetAllowedGroups) {
        const fits = modifierOptionsFittingSpeech(group, context.callerText, this.deps.menu);
        if (fits.length === 1) {
          const spoken = fits[0]!;
          let groupMatchedInExplicit = false;
          rawExplicitModifiers = rawExplicitModifiers.map((mod) => {
            const resolved = resolveOptionInGroup(group, mod);
            if (!resolved) return mod;
            groupMatchedInExplicit = true;
            if (resolved.id === spoken.id) return mod;
            const callerNamedModelChoice =
              speechNorm.includes(resolved.name.toLowerCase()) ||
              (resolved.spokenNicknames ?? []).some(
                (nickname) => nickname.length >= 3 && speechNorm.includes(nickname.toLowerCase())
              );
            return callerNamedModelChoice ? mod : spoken.name;
          });
          if (
            !groupMatchedInExplicit &&
            !isSwappingItem &&
            (/protein|dressing/i.test(group.name) ||
              (Array.isArray(args["modifiers"]) && (args["modifiers"] as unknown[]).length > 0))
          ) {
            rawExplicitModifiers.push(spoken.name);
          }
          continue;
        }
        if (fits.length >= 2) {
          const pickedIndex = rawExplicitModifiers.findIndex((mod) => {
            const resolved = resolveOptionInGroup(group, mod);
            return Boolean(resolved && fits.some((option) => option.id === resolved.id));
          });
          if (pickedIndex >= 0) {
            const fitNames = fits.map((option) => option.name);
            const message = `Did you mean ${
              fitNames.length === 2
                ? `${fitNames[0]} or ${fitNames[1]}`
                : `${fitNames.slice(0, -1).join(", ")}, or ${fitNames[fitNames.length - 1]}`
            }?`;
            return {
              toolCallId,
              name: "change_item",
              ok: false,
              data: {
                code: "MODIFIER_AMBIGUOUS",
                message,
                error: message,
                candidates: fits.map((option) => ({ id: option.id, name: option.name })),
              },
            };
          }
        }
      }
    }

    const notePhrasesFromModifiers: string[] = [];
    const realModifierQueries: string[] = [];
    for (const m of rawExplicitModifiers) {
      const normM = m.toLowerCase();
      const matchesAllowedGroupOption =
        allowedOptionNamesLower.has(normM) ||
        existingAllowedGroups.some((g) => Boolean(resolveOptionInGroup(g, m)));
      if (
        !isSwappingItem &&
        existingMenuItem?.allowNotes &&
        !matchesAllowedGroupOption &&
        isKitchenNotePhrase(m)
      ) {
        notePhrasesFromModifiers.push(m.toLowerCase());
      } else {
        realModifierQueries.push(m);
      }
    }

    const hasExplicitModifiers = realModifierQueries.length > 0;
    let modifiers: Array<{ groupId?: string; optionQuery: string }>;
    if (hasExplicitModifiers) {
      if (!isSwappingItem && existingAllowedGroups.length > 0) {
        // Preserve modifiers from untouched groups (e.g. switching a burger's side keeps its Cook Temperature)
        const replacedGroupIds = new Set<string>();
        for (const q of realModifierQueries) {
          for (const g of existingAllowedGroups) {
            if (resolveOptionInGroup(g, q)) {
              replacedGroupIds.add(g.id);
              break;
            }
          }
        }
        const preserved = existing.modifiers
          .filter((m) => !replacedGroupIds.has(m.modifierGroupId))
          .map((m) => ({
            groupId: m.modifierGroupId,
            optionQuery: m.modifierOptionId,
          }));
        modifiers = [
          ...preserved,
          ...realModifierQueries.map((optionQuery) => ({ optionQuery })),
        ];
      } else {
        modifiers = realModifierQueries.map((optionQuery) => ({ optionQuery }));
      }
    } else if (isSwappingItem) {
      modifiers = [];
    } else {
      modifiers = existing.modifiers.map((m) => ({
        groupId: m.modifierGroupId,
        optionQuery: m.modifierOptionId,
      }));
    }

    const note =
      notePhrasesFromModifiers.length > 0
        ? mergeKitchenNotes(cleanedNote ?? existing.note, notePhrasesFromModifiers)
        : cleanedNote !== undefined
          ? cleanedNote
          : existing.note;

    const outcome = this.deps.engine.buildValidatedCartItem(
      {
        itemQuery,
        sizeQuery,
        qty,
        confirmedLargeQty: args["confirmed_large_qty"] === true,
        modifiers,
        useDefaultsForRequired: false,
        note,
      },
      this.deps.menu,
      existing.lineId
    );

    if (!outcome.ok || !outcome.item) {
      if (
        context?.callerText &&
        (outcome.code === "MISSING_REQUIRED_MODIFIER" || outcome.code === "SIZE_REQUIRED")
      ) {
        const nextUtterances =
          priorChangeUtterances[priorChangeUtterances.length - 1] !== context.callerText
            ? [...priorChangeUtterances, context.callerText]
            : [...priorChangeUtterances];
        this.pendingChangeSpeechWindow = {
          lineId: existing.lineId,
          utterances: nextUtterances,
        };
      }
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: outcome.code,
          message: outcome.message,
          error: outcome.message,
          resolvedItem: outcome.resolvedItem,
          alternatives: outcome.alternatives,
          availableSizes: outcome.availableSizes,
          missingGroup: outcome.missingGroup,
        },
      };
    }

    const previous = this.cart.items[idx]!;
    this.cart.items[idx] = outcome.item;

    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );
    if (!limitCheck.ok) {
      this.cart.items[idx] = previous;
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: "ORDER_LIMIT_EXCEEDED",
          message: limitCheck.message,
          error: limitCheck.message,
          requiresTransfer: true,
        },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    if (this.pendingChangeSpeechWindow?.lineId === existing.lineId) {
      this.pendingChangeSpeechWindow = null;
    }
    this.invalidateReadback();
    const noteOnlyUpdate =
      !isSwappingItem &&
      sizeArg === undefined &&
      !hasExplicitModifiers &&
      qty === previous.qty &&
      (cleanedNote !== undefined || notePhrasesFromModifiers.length > 0);
    const addedNoteText =
      notePhrasesFromModifiers.length > 0
        ? notePhrasesFromModifiers.join(", ")
        : (cleanedNote ?? outcome.item.note ?? "");

    // Fix 2j: Explicitly confirm side / modifier switches by name instead of a bare
    // "Updated to a Double Smash Burger."
    const prevModIds = new Set(previous.modifiers.map((m) => m.modifierOptionId));
    const newlySelectedMods = outcome.item.modifiers.filter(
      (m) => !prevModIds.has(m.modifierOptionId)
    );
    const sideModChanged = newlySelectedMods.find((m) => {
      const grp = groupsById.get(m.modifierGroupId);
      return grp?.name.toLowerCase().includes("side") ?? false;
    });

    let message: string;
    if (noteOnlyUpdate) {
      message = `Sure, I'll note ${addedNoteText} on the ${outcome.item.nameCopy}.`;
    } else if (!isSwappingItem && sideModChanged && newlySelectedMods.length === 1) {
      message = `Sure thing, I'll switch the side to a ${sideModChanged.nameCopy} on your ${outcome.item.nameCopy}.`;
    } else if (!isSwappingItem && hasExplicitModifiers && outcome.item.modifiers.length > 0) {
      const modNames = (newlySelectedMods.length > 0 ? newlySelectedMods : outcome.item.modifiers)
        .map((m) => m.nameCopy)
        .join(" and ");
      message = `Sure thing, I updated your ${outcome.item.nameCopy} with ${modNames}.`;
    } else {
      const detailPhrase = speakOrderDetails(outcome.item.modifiers, outcome.item.note);
      message = `Updated to ${outcome.item.qty === 1 ? "a" : outcome.item.qty} ${
        outcome.item.sizeCopy ? `${outcome.item.sizeCopy} ` : ""
      }${outcome.item.nameCopy}${detailPhrase ? `, ${detailPhrase}` : ""}.`;
    }
    if (outcome.item.note) {
      const noteSpoken = speakOrderDetails([], outcome.item.note);
      if (noteSpoken && !message.toLowerCase().includes(noteSpoken.toLowerCase())) {
        message = `${message.replace(/\.+$/, "")}, ${noteSpoken}.`;
      }
    }

    return {
      toolCallId,
      name: "change_item",
      ok: true,
      data: {
        message,
        updatedLine: outcome.item,
        quote: limitCheck.quote,
        spokenSubtotal: formatPriceSpoken(limitCheck.quote.subtotalCents),
      },
    };
  }

  private handleRemoveItem(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const idx = this.findCartLineIndex(
      cleanOptionalString(args["line_id"]),
      cleanOptionalString(args["match_item"])
    );

    if (idx < 0) {
      const msg = "I didn't see that item on your order.";
      return {
        toolCallId,
        name: "remove_item",
        ok: false,
        data: {
          code: "LINE_NOT_FOUND",
          message: msg,
          error: msg,
        },
      };
    }

    const existing = this.cart.items[idx]!;
    const qtyToRemove =
      typeof args["qty_to_remove"] === "number" ? args["qty_to_remove"] : existing.qty;

    if (!Number.isInteger(qtyToRemove) || qtyToRemove < 1) {
      const msg = "Quantity to remove must be a whole number of at least 1.";
      return {
        toolCallId,
        name: "remove_item",
        ok: false,
        data: {
          code: "INVALID_QUANTITY",
          message: msg,
          error: msg,
        },
      };
    }

    if (qtyToRemove >= existing.qty) {
      this.cart.items.splice(idx, 1);
    } else {
      existing.qty -= qtyToRemove;
    }

    this.invalidateReadback();
    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );

    return {
      toolCallId,
      name: "remove_item",
      ok: true,
      data: {
        message: `Removed ${existing.nameCopy} from your cart.`,
        quote,
        spokenSubtotal: formatPriceSpoken(quote.subtotalCents),
      },
    };
  }

  /**
   * Builds a spoken read-back of the caller's current order (completed cart items + any pending
   * item still awaiting a required choice + any queued items). When a required choice is open,
   * the question follows AFTER reading back what is on the order (Issue 2).
   */
  buildCurrentOrderSummary(): string {
    const parts: string[] = [];
    for (const item of this.cart.items) {
      parts.push(speakItemPhrase(item, "one"));
    }

    const pending = this.pendingItemSelection;
    const queued = this.queuedItemRequests;

    if (parts.length === 0 && !pending && queued.length === 0) {
      return "You don't have anything on your order yet. What can I get started for you?";
    }

    const joinList = (entries: string[]): string => {
      if (entries.length <= 1) return entries[0] ?? "";
      if (entries.length === 2) return `${entries[0]} and ${entries[1]}`;
      return `${entries.slice(0, -1).join(", ")}, and ${entries[entries.length - 1]}`;
    };

    const summaryChunks: string[] = [];
    if (parts.length > 0) {
      const quote = this.deps.engine.quote(
        this.cart,
        this.deps.menu,
        this.deps.restaurant.taxRateBps
      );
      summaryChunks.push(
        `Right now on your order you have ${joinList(parts)}, with a subtotal of ${formatPriceSpoken(quote.subtotalCents)}.`
      );
    }
    if (pending) {
      const pendingDesc = pending.sizeSoFar
        ? `${pending.sizeSoFar} ${pending.itemName}`
        : pending.itemName;
      summaryChunks.push(
        parts.length > 0
          ? `We're also finishing up a ${pendingDesc}.`
          : `Right now we're working on a ${pendingDesc}.`
      );
    }
    if (queued.length > 0) {
      const qNames = queued.map((q) => q.itemName);
      summaryChunks.push(`I also have ${joinList(qNames)} lined up next.`);
    }

    if (pending && pending.missingReason) {
      summaryChunks.push(pending.missingReason);
    } else if (this.confirmedOrder) {
      summaryChunks.push("Your order is already confirmed. Anything else I can help with?");
    } else {
      summaryChunks.push("Would you like to add or change anything?");
    }

    return summaryChunks.join(" ");
  }

  private handleGetCart(toolCallId: string): ToolExecutionResult {
    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    const spokenSummary = this.buildCurrentOrderSummary();
    return {
      toolCallId,
      name: "get_cart",
      ok: true,
      data: {
        items: this.cart.items,
        customerFirstName: this.cart.customerFirstName,
        pickupAt: this.cart.pickupAt,
        isScheduled: this.cart.isScheduled,
        spokenPickupTime: this.spokenPickupTime,
        quote,
        spokenSubtotal: formatPriceSpoken(quote.subtotalCents),
        spokenTax: formatPriceSpoken(quote.taxCents),
        spokenTotal: formatPriceSpoken(quote.totalCents),
        spokenSummary,
        message: spokenSummary,
      },
    };
  }

  private handleTransfer(
    toolCallId: string,
    args: Record<string, unknown>,
    context?: { callerText?: string; recentCallerText?: string }
  ): ToolExecutionResult {
    const reason = cleanOptionalString(args["reason"]) ?? "requested";
    const systemTransferReasons = new Set([
      "order_limit_exceeded",
      "severe_allergy",
      "repeated_misunderstanding",
      "llm_failure",
      "stt_failure",
      "tts_failure",
      "caller_requested_human",
    ]);
    const callerText = context?.callerText;
    const callerAskedForHumanOrAllergy =
      callerText === undefined ||
      /\b(talk to a person|speak to a person|speak with someone|human|representative|real person|manager|staff|someone there|transfer me|put me through)\b/i.test(
        callerText
      ) ||
      /\b(anaphylactic|anaphylaxis|epipen|epi-pen|severe\s+\w*\s*allerg|life[- ]threatening)\b/i.test(
        callerText
      );

    // Issue 1: When the caller says the order is wrong (e.g. "You got it completely wrong."),
    // stay on the call and fix the order with them instead of transferring right away.
    if (!systemTransferReasons.has(reason) && !callerAskedForHumanOrAllergy) {
      const msg =
        "Sorry about that — let's fix your order right now. What should I take off or change?";
      return {
        toolCallId,
        name: "transfer",
        ok: false,
        data: {
          code: "FIX_ORDER_FIRST",
          message: msg,
          error:
            "Do not transfer when the caller says the order is wrong; help fix their order first.",
        },
      };
    }

    return {
      toolCallId,
      name: "transfer",
      ok: true,
      data: {
        transferring: true,
        reason,
      },
      controlAction: {
        type: "transfer",
        reason,
      },
    };
  }

  private handleEndCall(
    toolCallId: string,
    args: Record<string, unknown>,
    callerText?: string
  ): ToolExecutionResult {
    const reason = cleanOptionalString(args["reason"]) ?? "completed";
    const callerExplicitlyCancelledOrHungUp = isExplicitCancelOrHangup(callerText ?? "");

    // Never allow end_call while an unconfirmed draft order with items exists,
    // unless the caller clearly asked to cancel or hang up. Ask ONLY for what is missing.
    if (this.cart.items.length > 0 && !this.confirmedOrder && !callerExplicitlyCancelledOrHungUp) {
      const missing = this.getMissingCheckoutDetailPrompt(this.nowMs());
      const msg =
        missing.code === "NAME_REQUIRED"
          ? "Your order isn't confirmed yet — what name should I put it under?"
          : missing.code === "SCHEDULED_TIME_REQUIRED"
            ? `Your order isn't confirmed yet. ${missing.message}`
            : missing.code === "READBACK_REQUIRED"
              ? "Your order isn't confirmed yet — let me read it back so we can confirm it."
              : missing.message;

      return {
        toolCallId,
        name: "end_call",
        ok: false,
        data: {
          code: "ORDER_NOT_CONFIRMED",
          missingCode: missing.code,
          message: msg,
          error: msg,
        },
      };
    }

    return {
      toolCallId,
      name: "end_call",
      ok: true,
      data: { ending: true, reason },
      controlAction: { type: "end_call", reason },
    };
  }

  private handleSetName(
    toolCallId: string,
    firstName: string,
    context?: { callerText?: string; recentCallerText?: string; askedForName?: boolean }
  ): ToolExecutionResult {
    // Issue 5: Strip intro fillers ("I'm Alex" -> "Alex", "It's Alex" -> "Alex", "My name is Alex" -> "Alex")
    // and never store a filler like "I'm" as the customer's name. If the model passed a filler
    // while the caller actually stated a clear name, recover the spoken name directly.
    let cleaned = stripNameIntroFillers(firstName);
    if (!isValidCustomerFirstName(cleaned) && context?.callerText) {
      const recovered = extractSpokenCustomerName(context.callerText);
      if (recovered && isValidCustomerFirstName(recovered)) {
        cleaned = recovered;
      }
    }
    const saveAcceptedName = (acceptedName: string): ToolExecutionResult => {
      this.failedNameAttempts = 0;
      this.cart.customerFirstName = acceptedName;
      this.invalidateReadback();
      return {
        toolCallId,
        name: "set_name",
        ok: true,
        data: {
          customerFirstName: acceptedName,
          message: `Got it, I have the order under ${acceptedName}.`,
        },
      };
    };

    const tryFallbackAfterTwoFailures = (): ToolExecutionResult | null => {
      if (this.failedNameAttempts < 2 || context?.callerText === undefined) return null;
      const words = context.callerText.trim().split(/\s+/).filter(Boolean);
      const canFallback = Boolean(context.askedForName) || words.length <= 4;
      if (!canFallback) return null;
      const fallback = extractFallbackFirstWordFromSpeech(context.callerText);
      if (!fallback) return null;
      return saveAcceptedName(fallback);
    };

    if (!isValidCustomerFirstName(cleaned)) {
      if (context?.callerText !== undefined && context.askedForName) {
        const fb = tryFallbackAfterTwoFailures();
        if (fb) return fb;
        this.failedNameAttempts++;
      }
      const msg = this.askForName();
      return {
        toolCallId,
        name: "set_name",
        ok: false,
        data: { code: "NAME_REQUIRED", message: msg, error: msg },
      };
    }

    if (
      context?.callerText !== undefined &&
      !isNameSupportedByCallerSpeech(
        cleaned,
        context.callerText,
        context.recentCallerText,
        context.askedForName
      )
    ) {
      const isModalMay =
        cleaned.toLowerCase() === "may" && /\bmay\s+(i|we|you)\b/i.test(context.callerText);
      if (!isModalMay) {
        const fb = tryFallbackAfterTwoFailures();
        if (fb) return fb;
        this.failedNameAttempts++;
      }
      const msg = this.askForName();
      return {
        toolCallId,
        name: "set_name",
        ok: false,
        data: { code: "NAME_REQUIRED", message: msg, error: msg },
      };
    }

    return saveAcceptedName(cleaned);
  }

  private handleSetPickupTime(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const nowUtc = new Date(this.nowMs());
    const mode = cleanOptionalString(args["mode"]);
    const localTime = cleanOptionalString(args["local_time"]);
    const localDate = cleanOptionalString(args["local_date"]);
    const pickupAtUtc = cleanOptionalString(args["pickup_at_utc"]);

    const isScheduledRequest =
      mode === "scheduled" || Boolean(localTime || localDate || pickupAtUtc);

    const res = isScheduledRequest
      ? validateScheduledPickupTime(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          this.deps.restaurant.prepMinutes,
          { pickupAtUtc, localDate, localTime },
          nowUtc
        )
      : computeImmediatePickupTime(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          this.deps.restaurant.prepMinutes,
          nowUtc
        );

    if (!res.valid || !res.pickupAtUtc) {
      const msg = res.error ?? this.formatNextOpenPrompt(nowUtc);
      return {
        toolCallId,
        name: "set_pickup_time",
        ok: false,
        data: {
          code: "INVALID_PICKUP_TIME",
          message: msg,
          error: msg,
          isScheduled: true,
          nextOpeningSpoken: res.nextOpeningSpoken,
        },
      };
    }

    this.cart.pickupAt = res.pickupAtUtc;
    this.cart.isScheduled = res.isScheduled;
    this.spokenPickupTime = res.spokenPickupTime ?? null;
    this.invalidateReadback();

    return {
      toolCallId,
      name: "set_pickup_time",
      ok: true,
      data: {
        pickupAtUtc: res.pickupAtUtc,
        isScheduled: res.isScheduled,
        spokenPickupTime: res.spokenPickupTime,
        message: res.spokenPickupTime
          ? `Great, I have pickup set for ${res.spokenPickupTime}.`
          : "Great, I have your pickup time set.",
      },
    };
  }

  private handleReadBack(toolCallId: string): ToolExecutionResult {
    if (this.cart.items.length === 0) {
      const msg = "I don't have anything on your order yet. What can I get started for you?";
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { code: "EMPTY_CART", message: msg, error: msg },
      };
    }

    if (this.pendingItemSelection) {
      const msg = this.pendingItemSelection.missingReason;
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { code: "PENDING_CHOICE", message: msg, error: msg },
      };
    }

    if (this.queuedItemRequests.length > 0) {
      const name = this.queuedItemRequests[0]!.itemName;
      const msg = `Before I read that back, I still need to add the ${name} you asked for.`;
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { code: "MISSING_MENTIONED_DISH", message: msg, error: msg, itemName: name },
      };
    }

    const missingDish = this.findUnfulfilledDishMention();
    if (missingDish) {
      const msg = `Before I read that back, I still need to add the ${missingDish.itemName} you asked for. Want me to add that?`;
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: {
          code: "MISSING_MENTIONED_DISH",
          message: msg,
          error: msg,
          itemName: missingDish.itemName,
        },
      };
    }

    // If pickup time isn't set yet, auto-resolve immediate pickup if open, or require scheduled time if closed (D7)
    if (!this.cart.pickupAt) {
      const nowUtc = new Date(this.nowMs());
      const hours = checkOpeningHours(
        this.deps.restaurant.hours,
        this.deps.restaurant.holidayHours,
        this.deps.restaurant.timezone,
        nowUtc
      );
      if (hours.acceptsImmediatePickup) {
        const imm = computeImmediatePickupTime(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          this.deps.restaurant.prepMinutes,
          nowUtc
        );
        if (imm.valid && imm.pickupAtUtc) {
          this.cart.pickupAt = imm.pickupAtUtc;
          this.cart.isScheduled = false;
          this.spokenPickupTime = imm.spokenPickupTime ?? null;
        }
      } else {
        const msg = this.formatNextOpenPrompt(nowUtc);
        return {
          toolCallId,
          name: "read_back",
          ok: false,
          data: {
            code: "SCHEDULED_TIME_REQUIRED",
            message: msg,
            error: msg,
          },
        };
      }
    }

    if (!isValidCustomerFirstName(this.cart.customerFirstName)) {
      this.cart.customerFirstName = null;
      const msg = this.namePrompt();
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: {
          code: "NAME_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );
    if (!limitCheck.ok) {
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { code: "ORDER_LIMIT_EXCEEDED", message: limitCheck.message, error: limitCheck.message },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    const rb = buildReadbackScript(
      this.cart,
      limitCheck.quote,
      this.deps.restaurant,
      this.spokenPickupTime,
      this.deps.callId
    );
    this.lastReadbackFingerprint = rb.cartFingerprint;

    return {
      toolCallId,
      name: "read_back",
      ok: true,
      data: {
        script: rb.script,
        quote: rb.quote,
      },
      mandatorySpokenText: rb.script,
    };
  }

  private async handleConfirmOrder(
    toolCallId: string,
    callerConfirmed: boolean
  ): Promise<ToolExecutionResult> {
    // Idempotency: if already confirmed for this call, return existing order without duplicating (Section 10)
    if (this.confirmedOrder) {
      if (this.confirmedOrderDiffersFromCart()) {
        const persisted = await this.persistConfirmedOrderEdits(toolCallId, "confirm_order");
        if (!persisted.ok) return persisted;
        return {
          toolCallId,
          name: "confirm_order",
          ok: true,
          data: {
            alreadyConfirmed: true,
            updated: true,
            order: this.confirmedOrder,
            message: `I updated order number ${this.confirmedOrder.orderNumber}.`,
            alreadyConfirmedNoReask: true,
          },
        };
      }
      return {
        toolCallId,
        name: "confirm_order",
        ok: true,
        data: {
          alreadyConfirmed: true,
          order: this.confirmedOrder,
          message: "You're all set.",
          alreadyConfirmedNoReask: true,
        },
      };
    }

    if (!callerConfirmed) {
      const msg = "Just want to make sure — would you like me to go ahead and place that order?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "CONFIRMATION_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    if (this.cart.items.length === 0) {
      const msg = "I don't have any items on your order yet. What can I get started for you?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "INCOMPLETE_ORDER",
          message: msg,
          error: msg,
        },
      };
    }

    if (!this.cart.customerFirstName) {
      const msg = this.namePrompt();
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "NAME_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    if (!this.cart.pickupAt) {
      const nowUtc = new Date(this.nowMs());
      const hours = checkOpeningHours(
        this.deps.restaurant.hours,
        this.deps.restaurant.holidayHours,
        this.deps.restaurant.timezone,
        nowUtc
      );
      if (!hours.acceptsImmediatePickup) {
        const msg = this.formatNextOpenPrompt(nowUtc);
        return {
          toolCallId,
          name: "confirm_order",
          ok: false,
          data: {
            code: "SCHEDULED_TIME_REQUIRED",
            message: msg,
            error: msg,
          },
        };
      }
    }

    // Must have read back the exact current cart state (Section 9). Check before pickupAt
    // when open because read_back auto-resolves immediate ASAP pickup.
    const currentFp = computeCartFingerprint(this.cart);
    if (this.lastReadbackFingerprint !== currentFp) {
      const msg = "Let me read your order back first so we can make sure everything sounds right.";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "READBACK_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    if (!this.cart.pickupAt) {
      const msg = "What time would you like to pick that up?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "INCOMPLETE_ORDER",
          message: msg,
          error: msg,
        },
      };
    }

    // Re-check 86 availability and order limits right before confirming (Section 11.2)
    for (const line of this.cart.items) {
      const check = this.deps.engine.validate(
        {
          itemId: line.itemRef,
          sizeId: line.sizeId,
          qty: line.qty,
          selectedModifiers: line.modifiers.map((m) => ({
            groupId: m.modifierGroupId,
            optionId: m.modifierOptionId,
          })),
          note: line.note,
        },
        this.deps.menu
      );
      if (!check.valid) {
        return {
          toolCallId,
          name: "confirm_order",
          ok: false,
          data: { code: "ITEM_NO_LONGER_VALID", errors: check.errors },
        };
      }
    }

    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );
    if (!limitCheck.ok) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: { code: "ORDER_LIMIT_EXCEEDED", error: limitCheck.message },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const businessDate = localBusinessDate(new Date(this.nowMs()), this.deps.restaurant.timezone);
    const orderNumber = await this.deps.store.getNextDailyOrderNumber(
      this.deps.restaurant.id,
      businessDate
    );
    const idempotencyKey = `${this.deps.callId}:${this.confirmedOrderSequence}`;

    const candidate: ConfirmedOrder = {
      id: crypto.randomUUID(),
      restaurantId: this.deps.restaurant.id,
      callId: this.deps.callId,
      orderNumber,
      status: "confirmed",
      idempotencyKey,
      customerFirstName: this.cart.customerFirstName,
      callbackHash: this.deps.callbackHash,
      pickupAt: this.cart.pickupAt,
      isScheduled: this.cart.isScheduled,
      subtotalCents: limitCheck.quote.subtotalCents,
      taxCents: limitCheck.quote.taxCents,
      totalCents: limitCheck.quote.totalCents,
      payment: "pay_at_pickup",
      menuSnapshotId: this.deps.menuSnapshotId,
      readbackConfirmedAt: nowIso,
      externalRef: null,
      items: structuredClone(this.cart.items),
      createdAt: nowIso,
    };

    const { order: saved, created } = await this.deps.store.saveOrderIdempotent(candidate);
    if (created || saved.status !== "submitted") {
      const submission = await this.deps.orderSink.submit(saved);
      saved.status = "submitted";
      saved.externalRef = submission.externalRef;
    }

    this.confirmedOrder = this.rehydrateConfirmedOrder(saved);

    const pickupPhrase = this.spokenPickupTime
      ? saved.isScheduled
        ? `scheduled for ${this.spokenPickupTime}`
        : `ready in ${this.spokenPickupTime}`
      : "ready at your pickup time";

    return {
      toolCallId,
      name: "confirm_order",
      ok: true,
      data: {
        order: saved,
        externalRef: saved.externalRef,
        message: `You're all set, ${saved.customerFirstName}! Order number ${saved.orderNumber} is confirmed, ${pickupPhrase}, and you'll pay at pickup.`,
      },
      mandatorySpokenText: confirmationLine({
        customerFirstName: saved.customerFirstName,
        orderNumber: saved.orderNumber,
        pickupPhrase,
        totalSpoken: formatPriceSpoken(saved.totalCents),
        seed: this.deps.callId,
      }),
    };
  }

  /**
   * Saves an unconfirmed non-empty cart as a `draft` order on dropped/abandoned calls
   * so reviewers can inspect it, WITHOUT submitting it to the order sink (Section 10).
   */
  async saveDraftIfUnconfirmed(): Promise<ConfirmedOrder | null> {
    if (this.confirmedOrder || this.cart.items.length === 0) return null;

    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    const nowIso = new Date(this.nowMs()).toISOString();
    const businessDate = localBusinessDate(new Date(this.nowMs()), this.deps.restaurant.timezone);
    const orderNumber = await this.deps.store.getNextDailyOrderNumber(
      this.deps.restaurant.id,
      businessDate,
      "draft"
    );

    const draft: ConfirmedOrder = {
      id: crypto.randomUUID(),
      restaurantId: this.deps.restaurant.id,
      callId: this.deps.callId,
      orderNumber,
      status: "draft",
      idempotencyKey: `${this.deps.callId}:draft`,
      customerFirstName: this.cart.customerFirstName ?? "",
      callbackHash: this.deps.callbackHash,
      pickupAt: this.cart.pickupAt ?? "",
      isScheduled: this.cart.isScheduled,
      subtotalCents: quote.subtotalCents,
      taxCents: quote.taxCents,
      totalCents: quote.totalCents,
      payment: "pay_at_pickup",
      menuSnapshotId: this.deps.menuSnapshotId,
      readbackConfirmedAt: "",
      externalRef: null,
      items: structuredClone(this.cart.items),
      createdAt: nowIso,
    };

    const { order } = await this.deps.store.saveOrderIdempotent(draft);
    return order;
  }

  private confirmedOrderDiffersFromCart(): boolean {
    if (!this.confirmedOrder) return false;
    if ((this.cart.customerFirstName ?? "") !== this.confirmedOrder.customerFirstName) return true;
    if ((this.cart.pickupAt ?? "") !== this.confirmedOrder.pickupAt) return true;
    if (this.cart.items.length !== this.confirmedOrder.items.length) return true;
    const signature = (items: CartItem[]) =>
      items
        .map((item) =>
          [
            item.itemRef,
            item.sizeCopy ?? "",
            item.qty,
            item.note ?? "",
            item.modifiers.map((m) => m.modifierOptionId).sort().join(","),
          ].join("|")
        )
        .sort()
        .join(";");
    return signature(this.cart.items) !== signature(this.confirmedOrder.items);
  }

  private restoreCartFromConfirmedOrder(): void {
    if (!this.confirmedOrder) return;
    this.confirmedOrder = this.rehydrateConfirmedOrder(this.confirmedOrder);
    this.cart.items = structuredClone(this.confirmedOrder.items);
    this.cart.customerFirstName = this.confirmedOrder.customerFirstName || null;
    this.cart.pickupAt = this.confirmedOrder.pickupAt || null;
    this.cart.isScheduled = this.confirmedOrder.isScheduled;
  }

  /**
   * Reloaded orders lose `modifierGroupId` / `sizeId` because those columns are not persisted.
   * Restore them from the active menu snapshot so later single-select edits can replace in place.
   */
  private rehydrateCartItemsFromMenu(items: CartItem[]): CartItem[] {
    return items.map((item) => {
      const menuItem = this.deps.menu.items.find((candidate) => candidate.id === item.itemRef);
      if (!menuItem) return item;
      const sizeId =
        item.sizeId ??
        (item.sizeCopy
          ? (menuItem.sizes?.find((size) => size.name === item.sizeCopy)?.id ?? null)
          : null);
      const groups = menuItem.modifierGroupIds
        .map((groupId) => this.deps.menu.modifierGroups.find((group) => group.id === groupId))
        .filter((group): group is ModifierGroup => Boolean(group));
      const modifiers = item.modifiers.map((modifier) => {
        if (modifier.modifierGroupId) return modifier;
        const group = groups.find((candidate) =>
          candidate.options.some((option) => option.id === modifier.modifierOptionId)
        );
        return group ? { ...modifier, modifierGroupId: group.id } : modifier;
      });
      return { ...item, sizeId, modifiers };
    });
  }

  private rehydrateConfirmedOrder(order: ConfirmedOrder): ConfirmedOrder {
    return { ...order, items: this.rehydrateCartItemsFromMenu(order.items) };
  }

  private async persistConfirmedOrderEdits(
    toolCallId: string,
    toolName: string
  ): Promise<ToolExecutionResult> {
    if (!this.confirmedOrder) {
      return {
        toolCallId,
        name: toolName,
        ok: false,
        data: {
          code: "NO_CONFIRMED_ORDER",
          message: "I couldn't find a submitted order to update.",
          error: "I couldn't find a submitted order to update.",
        },
      };
    }

    if (this.confirmedOrder.status !== "submitted" && this.confirmedOrder.status !== "confirmed") {
      const msg = `Order number ${this.confirmedOrder.orderNumber} is already sent to the kitchen and cannot be modified.`;
      this.restoreCartFromConfirmedOrder();
      return {
        toolCallId,
        name: toolName,
        ok: false,
        data: { code: "ORDER_LOCKED", message: msg, error: msg },
      };
    }

    if (this.cart.items.length === 0) {
      this.restoreCartFromConfirmedOrder();
      const msg = `I can't save an empty order. Order number ${this.confirmedOrder.orderNumber} still has the previous items. You can cancel the order or I can transfer you to the restaurant.`;
      return {
        toolCallId,
        name: toolName,
        ok: false,
        data: { code: "EMPTY_ORDER_UPDATE", message: msg, error: msg },
      };
    }

    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    const candidate: ConfirmedOrder = {
      ...this.confirmedOrder,
      customerFirstName: this.cart.customerFirstName ?? this.confirmedOrder.customerFirstName,
      pickupAt: this.cart.pickupAt ?? this.confirmedOrder.pickupAt,
      isScheduled: this.cart.isScheduled,
      subtotalCents: quote.subtotalCents,
      taxCents: quote.taxCents,
      totalCents: quote.totalCents,
      items: structuredClone(this.cart.items),
    };

    try {
      const saved = await this.deps.store.updateSubmittedOrder(candidate);
      this.confirmedOrder = this.rehydrateConfirmedOrder(saved);
      this.cart.items = structuredClone(this.confirmedOrder.items);
      this.cart.customerFirstName = saved.customerFirstName || null;
      this.cart.pickupAt = saved.pickupAt || null;
      this.cart.isScheduled = saved.isScheduled;
      return {
        toolCallId,
        name: toolName,
        ok: true,
        data: {
          order: saved,
          orderNumber: saved.orderNumber,
          persistedToSubmittedOrder: true,
          message: `I updated order number ${saved.orderNumber}.`,
        },
      };
    } catch {
      this.restoreCartFromConfirmedOrder();
      const msg = `I couldn't save that change to order number ${this.confirmedOrder.orderNumber}. The kitchen still has the previous version.`;
      return {
        toolCallId,
        name: toolName,
        ok: false,
        data: { code: "ORDER_UPDATE_FAILED", message: msg, error: msg },
      };
    }
  }

  private async handleLookupRecentOrders(toolCallId: string): Promise<ToolExecutionResult> {
    await this.loadRecentCallerOrders();
    const speech = this.formatRecentCallerOrdersSpeech();
    return {
      toolCallId,
      name: "lookup_recent_orders",
      ok: true,
      data: {
        found: this.recentCallerOrders.length > 0,
        orders: this.recentCallerOrders.map((order) => ({
          orderNumber: order.orderNumber,
          status: order.status,
          customerFirstName: order.customerFirstName,
          items: order.items.map((item) => ({
            name: item.nameCopy,
            size: item.sizeCopy,
            qty: item.qty,
            note: item.note,
          })),
        })),
        message: speech,
      },
      mandatorySpokenText: speech,
    };
  }
}
