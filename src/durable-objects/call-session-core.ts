import type { LlmAdapter, LlmMessage, LlmResponse, LlmToolCall } from "../adapters/llm.js";
import type { CatalogSource } from "../adapters/catalog-source.js";
import type { ActiveMenuSnapshot, MenuSourceAdapter } from "../adapters/menu-source.js";
import type { OrderSinkAdapter } from "../adapters/order-sink.js";
import type { SttAdapter, SttEvent, SttSession } from "../adapters/stt.js";
import type { StreamSocketWriter, TelephonyAdapter, TelephonyStreamEvent } from "../adapters/telephony.js";
import { TicketOrderSinkAdapter } from "../adapters/ticket-order-sink.js";
import {
  extractToolCallsFromText,
  sanitizeSpokenReply,
  UNPARSEABLE_TOOL_FALLBACK_SPEECH,
} from "../adapters/tool-call-parser.js";
import type { TtsAdapter, TtsResult } from "../adapters/tts.js";
import { LlmTimeoutError, WorkersAiQuotaError } from "../adapters/workers-ai-llm.js";
import {
  chunkMulawFrames,
  mulawDurationSeconds,
  mulawToFluxPcmBytes,
} from "../audio/mulaw.js";
import { AudioRingBuffer } from "../audio/ring-buffer.js";
import { extractSpokenPickupTime } from "../menu/hours.js";
import { classifyUnmentionedItemSttMatch } from "../menu/menu-match-index.js";
import {
  buildMenuQaSystemPrompt,
  callerExplicitlyNamedItem,
  detectBroadCategoryListQuestion,
  buildFluxKeyterms,
  isNonDistinctiveItemWord,
  normalizeMenuQuerySynonyms,
  packSizeCaveat,
  searchMenu,
} from "../menu/menu-search.js";
import { buildGreetingText, CACHED_LINES } from "../menu/spoken-format.js";
import {
  DeterministicOrderEngine,
  isKitchenNotePhrase,
  modifierOptionsFittingSpeech,
  resolveMenuItem,
  resolveOptionInGroup,
} from "../ordering/order-engine.js";
import {
  extractSpokenCustomerName,
  isExplicitCancelOrHangup,
  ORDER_TOOL_DEFINITIONS,
  OrderToolExecutor,
  type PendingItemSelection,
} from "../ordering/tools.js";
import { speakItemPhrase } from "../ordering/spoken-order.js";
import { extractExplicitDishes } from "../ordering/utterance-dishes.js";
import {
  computeRetentionUntil,
  containsCardLikeDigits,
  redactCardNumbers,
} from "../security/privacy.js";
import { verifyStreamToken } from "../security/stream-token.js";
import type { CallStore } from "../storage/call-store.js";
import {
  CallMetricsCollector,
  logStructured,
  type CallMetricsSummary,
} from "../telemetry/metrics.js";
import type { CallOutcome, Cart, CartItem, ConfirmedOrder, Restaurant } from "../types/domain.js";
import { ttsCacheFingerprint, type RuntimeConfig } from "../types/env.js";
import type { MenuItem, MenuSnapshotV1 } from "../types/menu.js";
import {
  groupSentencesForTts,
  splitFirstSentenceAndRest,
} from "../voice/sentence-splitter.js";

export interface CallSessionDeps {
  telephony: TelephonyAdapter;
  stt: SttAdapter;
  llm: LlmAdapter;
  tts: TtsAdapter;
  menuSource: MenuSourceAdapter;
  catalog?: CatalogSource;
  store: CallStore;
  config: RuntimeConfig;
  /** Worker secret STREAM_TOKEN_SECRET used to verify `start.customParameters.t` (fail-closed). */
  streamTokenSecret: string;
  /** Shared single-use token nonce set owned by the CallSession Durable Object. */
  usedTokenNonces?: Set<string>;
  /** Enforces one authenticated stream per call across the Durable Object lifecycle. */
  claimStreamForCall?: () => boolean;
  /** Deadline in ms for an authenticated Twilio `start` message after WebSocket attach (default 5000). */
  startTimeoutMs?: number;
  /** Delay in ms before playing a short filler ("One moment.") on slow replies (default 1000). */
  fillerDelayMs?: number;
  /** Pre-synthesizes "One moment." in the background at call start (defaults to true when fillerAudioCache is provided). */
  prewarmFiller?: boolean;
  /** Extra safety buffer (ms) beyond audio duration when waiting for Twilio's final `mark` before socket close. */
  closeMarkGraceMs?: number;
  /** Optional isolate-level in-memory cache for synthesized greeting audio (works even without R2). */
  greetingAudioCache?: Map<string, Uint8Array>;
  /** Optional isolate-level in-memory cache for short filler audio ("One moment."). */
  fillerAudioCache?: Map<string, Uint8Array>;
  /** Optional hint to force 2-part first-sentence pipelining when TTS cannot stream. */
  preferFirstSentencePipelining?: boolean;
  /** Optional hook invoked once finalize completes so the DO can clear timers and release activeCore. */
  onFinalized?: () => void;
  orderEngine?: DeterministicOrderEngine;
  orderSink?: OrderSinkAdapter;
  nowMs?: () => number;
}

export interface CallSessionContext {
  callId: string;
  providerCallId: string;
  restaurant: Restaurant;
  callbackHash?: string | null;
}

const HUMAN_TRANSFER_REGEX =
  /\b(talk to a person|speak to a person|speak with someone|human|representative|real person|manager|staff|someone there)\b/i;

const SEVERE_ALLERGY_REGEX =
  /\b(anaphylactic|anaphylaxis|epipen|epi-pen|severe\s+\w*\s*allerg|life[- ]threatening|deadly\s+\w*\s*allerg|guarantee\s+(it'?s|it is)\s+(completely\s+)?(nut|peanut|gluten|shellfish|dairy|allergen)[- ]free)\b/i;

const NEGATION_OR_CORRECTION_REGEX =
  /\b(no|nope|nah|not|wait|actually|change|remove|cancel|add|also|instead|wrong|but|except|hold|what|how|when|where|why|make it|switch)\b/i;

const AFFIRMATIVE_CONFIRM_REGEX =
  /\b(yes|yeah|yep|yup|correct|right|sounds good|sounds right|sounds great|looks good|perfect|all good|go ahead|confirm|place the order|place it|sure|okay|ok|uh-huh|uh huh|mm-hmm|mm hmm|that'?s it)\b/i;

/**
 * Matches natural short caller confirmations after read-back ("Yes", "Yes, that's right, thank you",
 * "Perfect, go ahead", "Sounds great", etc.) while rejecting any utterance with corrections,
 * negations, additions, or questions.
 */
export function isAffirmativeReadbackReply(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 10) return false;
  if (NEGATION_OR_CORRECTION_REGEX.test(cleaned)) return false;
  return AFFIRMATIVE_CONFIRM_REGEX.test(cleaned);
}

const ABUSE_REGEX =
  /\b(fuck you|f\*\*\* you|go to hell|stupid bot|shut the fuck up|idiot bitch)\b/i;

const FALSE_CONFIRM_CLAIM_REGEX =
  /\b(your order is confirmed|order has been confirmed|order is placed|order has been placed|you'?re all set|order number \d+)\b/i;

const FALSE_PICKUP_CLAIM_REGEX =
  /\b(pickup (is|has been) set|scheduled (it )?for|set (your )?pickup (time )?(for|to)|i have pickup set|got pickup for)\b/i;

const FALSE_NAME_CLAIM_REGEX =
  /\b(order under none|got your name|have (the|your) order under|put (it|the order) under)\b/i;

const FALSE_CHANGE_CLAIM_REGEX =
  /\b(i'?ve added the note|added the note|added that note|i'?ve updated|updated your|got that noted|noted that)\b/i;

const GENERIC_CONFIRM_QUESTION_REGEX =
  /\b(would you like (me )?to confirm|confirm your order|go ahead and (place|confirm)|ready to confirm|shall i confirm)\b/i;

const ERROR_ACKNOWLEDGMENT_REGEX =
  /\b(sorry|couldn'?t|could not|didn'?t|did not|unable|failed|wasn'?t able|not saved|not confirmed|isn'?t confirmed|missing)\b/i;

const CALLER_MENU_QUESTION_REGEX =
  /\b(how much|what (kind|types|sizes|else|do you have|are your|is in|comes with|options|flavors|sides|drinks|desserts|pizzas|burgers|salads|wings|sandwiches)|do you have|any (vegan|vegetarian|gluten|dairy|nut|spicy)|allerg|ingredient|calories|price|cost|menu|recommend)\b/i;

const PICKUP_ORDER_INTENT_REGEX =
  /\b(make|place|start|do)\s+(an?\s+)?(pickup\s+)?order(\s+for\s+pickup)?\b|\border\s+for\s+pickup\b|\bi'?d\s+like\s+to\s+order\b|\bi\s+want\s+to\s+order\b|\bready\s+to\s+order\b/i;

const KNOW_WHAT_I_WANT_REGEX =
  /\b(i\s+(think\s+i\s+)?know\s+what\s+i\s+want|i\s+already\s+know|no\s+need\s+to\s+read)\b/i;

const ORDER_NUMBER_QUESTION_REGEX =
  /\b(order\s*number|confirmation\s*number|what\s+(is|was)\s+(my|the)\s+number|number\s+again)\b/i;

const POST_CONFIRM_CLOSING_GOODBYE_REGEX =
  /\b(goodbye|bye(\s+now)?|have\s+a\s+(good|great|nice)\s+(day|one|evening|night)|that'?s\s+(all|it|everything)|nothing\s+else|no[\s.,!]+(thanks|thank\s+you|i'?m\s+(good|all\s+set)|that'?s\s+(all|it|everything)|nothing)|nope[\s.,!]+(thanks|thank\s+you|i'?m\s+good)|take\s+care)\b|^\s*(no|nope|nah|nothing)[.!?\s]*$/i;

const POST_CONFIRM_CLOSING_ACK_REGEX =
  /\b(that\s+sounds\s+(good|great|perfect)|sounds\s+(good|great|perfect)|thank\s+you|thanks|awesome|perfect|great|appreciate\s+it|wonderful|all\s+good|cool|okay|ok)\b/i;

const YES_NO_QUESTION_REGEX =
  /\b(does\s+that|do\s+you|would\s+you|did\s+you|is\s+that|are\s+you|can\s+i|should\s+i|want\s+(me\s+to|to|one|any|some)|anything\s+else|sound\s+(right|good)|all\s+set|still\s+there|go\s+ahead|confirm|ready\s+to)\b/i;

const PENDING_UNAMBIGUOUS_REJECTION_REGEX =
  /\b(i\s+don'?t\s+want\s+(this|that|it)(?:\s+one)?|don'?t\s+want\s+(this|that|it)(?:\s+one)?|cancel\s+(that|it|this|that\s+one|this\s+one|everything|all)|forget\s+(that|it|this|that\s+one|this\s+one|everything|all)|scratch\s+(that|it|this|that\s+one|this\s+one|everything|all)|skip\s+(that|it|this|that\s+one|this\s+one|everything|all)|drop\s+(that|it|this|that\s+one|this\s+one|everything|all)|never\s*mind\s+(that|it|this|that\s+one|this\s+one|everything|all)|never\s*mind(?=\s*(?:[.,!?]|$|\bi\b|\bcan\b|\blet\b|\bgive\b))|no,?\s+i\s+want)\b/i;

const PENDING_OBJECT_REJECTION_REGEX =
  /\b(?:i\s+don'?t\s+want|don'?t\s+want|never\s*mind|cancel|forget|scratch|skip|drop|not)\s+(?:the|this|that|a|an|my)\s+([a-z][a-z\s'-]{1,35})/gi;

const PENDING_SWAP_REGEX =
  /\b(instead|make\s+(?:it|that)\s+(?:a|an|the)\b|(?:switch|change|swap)\s+(?:it|that|the\s+[a-z]+)\s+(?:to|for)\b|actually,?\s+(?:i\s+want|i'?ll\s+(?:have|take|do|get)|give\s+me|let'?s\s+do|make\s+(?:it|that)|can\s+i\s+(?:get|have|do))\b|rather\s+have\b|something\s+else)\b/i;

const ASKING_PENDING_OPTIONS_REGEX =
  /\b(what\s+(are|do\s+you\s+have|options?|sides?|dressings?|sauces?|temps?|temperatures?|sizes?)|which\s+(ones?|options?|sides?)|option(s)?\s+(on|for)\s+the\s+side|side\s+options?|one\s+of\s+the\s+option|what\s+comes\s+with|list\s+the\s+(options|sides))\b/i;

const SMALL_TALK_ORDERING_BLOCKLIST_REGEX =
  /\b(order|menu|pickup|pick\s*up|burger|cheeseburger|pizza|salad|fries|fry|wings|sandwich|wrap|pasta|drink|dessert|side|soup|steak|chicken|cheese|sauce|bacon|mushroom|onion|slaw|add|remove|change|cancel|confirm|hours|open|close|price|cost|allerg|ingredient|my\s+name\s+is|under\s+[a-z])\b/i;

const SMALL_TALK_WEATHER_REGEX =
  /\b(weather|rain(ing|y)?|snow(ing|y)?|freezing|sunny|storm|windy|chilly|humid|nice\s+day\s+out|beautiful\s+day|crazy\s+out\s+there|outside\s+today)\b/i;

const SMALL_TALK_TEMPERATURE_REGEX = /\b(cold|hot|warm)\b/i;
const SMALL_TALK_WEATHER_CONTEXT_REGEX =
  /\b(weather|outside|out\s+there|today|tonight|rain|snow|sunny|storm|wind|humid|freezing|chilly|degree|degrees)\b/i;

const SMALL_TALK_HOW_ARE_YOU_REGEX =
  /\b(how\s+(are\s+you|is\s+it\s+going|are\s+things|have\s+you\s+been|is\s+your\s+day)|how'?s\s+(it\s+going|your\s+day|everything|life|the\s+day)|what'?s\s+up|how\s+ya\s+doing|you\s+doing\s+okay)\b/i;

const SMALL_TALK_GREETING_ONLY_REGEX =
  /^(?:hi|hello|hey|hi\s+there|hey\s+there|hello\s+there|good\s+(?:morning|afternoon|evening)|howdy|greetings|yo)(?:\s+there)?[.!?\s]*$/i;

const SMALL_TALK_RECIPROCATION_REGEX =
  /^(?:i'?m\s+)?(?:doing\s+)?(?:pretty\s+|really\s+|very\s+|so\s+)?(?:good|great|well|fine|awesome|fantastic|alright|not\s+bad|hanging\s+in\s+there|can'?t\s+complain|busy|tired|hungry)(?:,?\s*(?:thanks|thank\s+you|too|as\s+well|myself))?[.!?\s]*$/i;

const SMALL_TALK_COMPLIMENT_REGEX =
  /\b(you'?re\s+(so\s+|really\s+|very\s+)?(nice|sweet|friendly|helpful|awesome|great|funny|polite|kind)|love\s+your\s+voice|you\s+sound\s+(nice|friendly|great|cheerful))\b/i;

const SMALL_TALK_JOKE_REGEX =
  /\b(tell\s+me\s+(?:a|another|one\s+more)\s+joke|got\s+(?:a|another)\s+joke|know\s+any\s+jokes|make\s+me\s+laugh)\b/i;

export type SmallTalkKind =
  | "greeting"
  | "how_are_you"
  | "weather"
  | "reciprocation"
  | "compliment"
  | "joke";

/**
 * Classifies pure small-talk utterances so they can be answered warmly in 1 short sentence
 * with zero tool calls and zero LLM latency (Section 1 + Fix 2a).
 * Never matches utterances that also mention food, menu items, ordering, or pickup times.
 */
export function classifySmallTalk(
  text: string,
  options: { allowReciprocation?: boolean } = {}
): SmallTalkKind | null {
  const cleaned = text.trim();
  if (!cleaned) return null;
  if (SMALL_TALK_ORDERING_BLOCKLIST_REGEX.test(cleaned)) return null;
  if (extractSpokenPickupTime(cleaned) !== null) return null;

  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 16) return null;

  if (SMALL_TALK_JOKE_REGEX.test(cleaned)) return "joke";
  if (
    SMALL_TALK_WEATHER_REGEX.test(cleaned) ||
    (SMALL_TALK_TEMPERATURE_REGEX.test(cleaned) && SMALL_TALK_WEATHER_CONTEXT_REGEX.test(cleaned))
  ) {
    return "weather";
  }
  if (SMALL_TALK_HOW_ARE_YOU_REGEX.test(cleaned)) return "how_are_you";
  if (SMALL_TALK_COMPLIMENT_REGEX.test(cleaned)) return "compliment";
  if (SMALL_TALK_GREETING_ONLY_REGEX.test(cleaned)) return "greeting";
  if (options.allowReciprocation && SMALL_TALK_RECIPROCATION_REGEX.test(cleaned)) {
    return "reciprocation";
  }
  return null;
}

/**
 * Detects a friendly greeting or "how's it going?" prefix at the start of an utterance that
 * ALSO places an order (e.g. "Hi, how's it going? Can I get a smash burger?"), so we can
 * acknowledge it warmly before confirming or asking the item's required choice.
 */
export function extractLeadingSmallTalkPrefix(text: string): "how_are_you" | "greeting" | null {
  const cleaned = text.trim();
  if (!cleaned) return null;
  if (
    /^(?:(?:hi|hello|hey|good\s+(?:morning|afternoon|evening))[\s,!.]*)?(?:how\s+(?:are\s+you|is\s+it\s+going|is\s+your\s+day)|how'?s\s+(?:it\s+going|your\s+day))\b/i.test(
      cleaned
    )
  ) {
    return "how_are_you";
  }
  if (/^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening))[\s,!.]+.{3,}/i.test(cleaned)) {
    return "greeting";
  }
  return null;
}

const GENERIC_ORDER_FILLER_WORDS = new Set([
  "hi",
  "hello",
  "hey",
  "there",
  "good",
  "morning",
  "afternoon",
  "evening",
  "how",
  "hows",
  "are",
  "you",
  "is",
  "it",
  "going",
  "i",
  "id",
  "we",
  "want",
  "would",
  "like",
  "to",
  "order",
  "get",
  "have",
  "can",
  "could",
  "may",
  "please",
  "just",
  "a",
  "an",
  "the",
  "one",
  "some",
  "small",
  "medium",
  "large",
  "regular",
  "any",
  "for",
  "pickup",
  "today",
  "me",
  "myself",
  "grab",
  "try",
]);

/**
 * Fix 2b: Detects generic single-category order requests like "I want to order a burger."
 * where the caller named only a broad category matching >= 2 available items.
 */
function extractGenericCategoryOrderCandidates(
  text: string,
  menu: MenuSnapshotV1
): { categoryWord: string; candidates: Array<{ id: string; name: string }> } | null {
  const tokens = normalizeMenuQuerySynonyms(text)
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !GENERIC_ORDER_FILLER_WORDS.has(w));
  if (tokens.length !== 1) return null;
  const word = tokens[0]!;
  const resolved = resolveMenuItem(menu, word);
  if (resolved.kind !== "ambiguous" || resolved.candidates.length < 2) return null;
  return {
    categoryWord: word,
    candidates: resolved.candidates.map((c) => ({ id: c.id, name: c.name })),
  };
}

/**
 * Fix 2e & Follow-up 5: Detects when the assistant's previous message offered a menu category
 * (e.g. "Can I interest you in one of our other burgers?") and returns ALL available items in that
 * category so replies either list all of them or honestly introduce "A few favorites are ...".
 */
function detectOfferedCategoryInAssistantReply(
  assistantReply: string,
  menu: MenuSnapshotV1
): { categoryId: string; categoryName: string; items: Array<{ id: string; name: string }> } | null {
  const trimmed = assistantReply.trim();
  if (!trimmed) return null;
  if (
    !/\b(interest\s+you\s+in|one\s+of\s+our\s+(?:other\s+)?|other\s+(?:burgers?|pizzas?|salads?|sandwiches?|wraps?|sides?|drinks?|desserts?|starters?|entrees?)|like\s+to\s+(?:hear|see|try)\s+(?:our|some|the)|list\s+(?:our|the))\b/i.test(
      trimmed
    )
  ) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  for (const cat of menu.categories) {
    const catLower = cat.name.toLowerCase();
    const catWords = catLower.split(/\s+&\s+|\s+/).filter((w) => w.length >= 4);
    const matched = catWords.some((cw) => {
      const singular = cw.endsWith("s") && cw.length > 4 ? cw.slice(0, -1) : cw;
      return new RegExp(`\\b(${cw}|${singular}s?)\\b`, "i").test(lower);
    });
    if (!matched) continue;
    const available = menu.items
      .filter((i) => i.categoryId === cat.id && i.available && !i.is86)
      .map((i) => ({ id: i.id, name: i.name }));
    if (available.length >= 2) {
      return { categoryId: cat.id, categoryName: cat.name, items: available };
    }
  }
  return null;
}

const OFFER_ACCEPTANCE_REGEX =
  /\b(yes|yeah|yep|yup|sure|okay|ok|please|that\s+one|i'?ll\s+(take|try|get|do|have)\s+(that|it|one)|let'?s\s+(try|do)\s+(that|it)|sounds\s+(good|great|delicious|awesome)|go\s+ahead)\b/i;

const OFFER_REJECTION_REGEX =
  /\b(no|nope|nah|not\s+that|don'?t\s+want|something\s+else|instead|never\s*mind|cancel)\b/i;

function isAffirmativeOfferAcceptance(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (OFFER_REJECTION_REGEX.test(cleaned)) return false;
  return isAffirmativeReadbackReply(cleaned) || OFFER_ACCEPTANCE_REGEX.test(cleaned);
}

const GENERIC_CATEGORY_ONLY_WORDS = new Set([
  "burger",
  "burgers",
  "hamburger",
  "hamburgers",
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
  "with",
  "and",
  "the",
  "one",
  "house",
  "classic",
]);

function joinNaturalOrList(names: string[]): string {
  const clean = names.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0]!;
  if (clean.length === 2) return `${clean[0]} or ${clean[1]}`;
  return `${clean.slice(0, -1).join(", ")}, or ${clean[clean.length - 1]}`;
}

function joinNaturalAndList(names: string[]): string {
  const clean = names.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0]!;
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(", ")}, and ${clean[clean.length - 1]}`;
}

function lcFirst(s: string): string {
  const trimmed = s.trim();
  if (!trimmed) return "";
  return trimmed[0]!.toLowerCase() + trimmed.slice(1);
}

function formatSpokenCartLine(line: {
  qty?: number;
  nameCopy?: string;
  sizeCopy?: string | null;
  modifiers?: Array<{ nameCopy: string }>;
  note?: string | null;
}): string {
  return speakItemPhrase(line, "a");
}

const CALLER_HOLD_REQUEST_REGEX =
  /^(?:(?:one|a)\s+moment|hold on|hang on|just a (?:sec|second|moment|minute)|give me a (?:sec|second|moment|minute)|wait a (?:sec|second|moment))(?:\s+please)?[.!?\s]*$/i;

/**
 * The caller may still be finishing the sentence. Wait briefly before answering.
 * A finished sentence starts the reply immediately.
 */
export function utteranceMayContinue(text: string): boolean {
  if (isNameIntroFragment(text)) return true;
  const cleaned = text
    .trim()
    .replace(/[.!?,]+$/g, "")
    .replace(/\s+/g, " ");
  if (!cleaned) return false;
  if (/^(?:uh+|um+|er+|hmm+)$/i.test(cleaned)) return true;
  return /\b(?:the|a|an|and|with|to|for|my|i'm|i\s+am|it's|its|uh+|um+)\s*$/i.test(cleaned);
}

/** The caller asked us to wait. Do not advance checkout. */
export function isCallerHoldRequest(text: string): boolean {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (!cleaned) return false;
  return CALLER_HOLD_REQUEST_REGEX.test(cleaned);
}

const UNHEARD_REPLAY_FILLER =
  /^(?:uh+|um+|hmm+|er+|hello|hi|hey|wait|sorry|what|huh|ok|okay)$/i;

/**
 * A reply that never played should be said again when the interruption was only a fragment.
 * A real answer, including a name, is handled on its own.
 */
export function shouldReplayUnheardReply(text: string): boolean {
  if (isCallerHoldRequest(text)) return false;
  const cleaned = text
    .trim()
    .replace(/[.!?,]+$/g, "")
    .replace(/\s+/g, " ");
  if (!cleaned) return false;
  const words = cleaned.split(" ");
  if (words.length > 2) return false;
  if (words.length === 1) return UNHEARD_REPLAY_FILLER.test(words[0]!) || isLoneHello(text);
  return /^(?:oh|uh|um|hey|hi|hello)\b/i.test(cleaned);
}

const CATEGORY_FOOD_HEAD_NOUNS = new Set([
  "burger",
  "burgers",
  "cheeseburger",
  "cheeseburgers",
  "pizza",
  "pizzas",
  "salad",
  "salads",
  "soup",
  "soups",
  "sandwich",
  "sandwiches",
  "wrap",
  "wraps",
  "pasta",
  "steak",
  "wings",
  "wing",
  "fries",
  "side",
  "sides",
  "drink",
  "drinks",
  "dessert",
  "desserts",
]);

function singularizeWordSimple(w: string): string {
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/**
 * Returns true ONLY when `objectPhrase` (from e.g. "skip the <object>" or "drop the <object>")
 * refers to the pending item itself (its full name, a clear short form/head noun like "burger"
 * or "cheeseburger", its nicknames, or "that"/"it"/"that one"), NOT a topping or ingredient
 * such as "onions", "pickles", or "cheese".
 */
function doesObjectReferToPendingItem(
  objectPhrase: string,
  pending: PendingItemSelection,
  menu?: MenuSnapshotV1
): boolean {
  const cleaned = normalizeMenuQuerySynonyms(objectPhrase)
    .replace(/\b(?:please|instead|too|now|though|anymore|i\s+want.*|give\s+me.*|make\s+it.*|and\s+.*)$/i, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;

  const pronounOrAll = new Set([
    "that",
    "it",
    "this",
    "that one",
    "this one",
    "all",
    "everything",
    "order",
    "whole thing",
    "item",
  ]);
  if (pronounOrAll.has(cleaned)) return true;

  const validTargets = new Set<string>();
  const addTarget = (raw: string) => {
    const norm = normalizeMenuQuerySynonyms(raw)
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!norm) return;
    validTargets.add(norm);
    const words = norm.split(" ").filter(Boolean);
    validTargets.add(words.map(singularizeWordSimple).join(" "));
  };

  const fullNorm = normalizeMenuQuerySynonyms(pending.itemName)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  addTarget(fullNorm);

  const nameWords = fullNorm.split(" ").filter(Boolean);
  const headNoun = nameWords[nameWords.length - 1];
  if (headNoun) {
    addTarget(headNoun);
    if (headNoun === "cheeseburger" || headNoun === "cheeseburgers") {
      addTarget("burger");
      addTarget("burgers");
    }
    if (headNoun === "cheesesteak") {
      addTarget("sandwich");
    }
  }
  if (nameWords.length >= 2) {
    addTarget(nameWords.slice(-2).join(" "));
  }

  const pendingItem = menu?.items.find((i) => i.id === pending.itemId);
  if (pendingItem) {
    for (const nick of pendingItem.spokenNicknames) {
      addTarget(nick);
    }
    const cat = menu?.categories.find((c) => c.id === pendingItem.categoryId);
    if (cat) {
      const catWords = normalizeMenuQuerySynonyms(cat.name)
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => CATEGORY_FOOD_HEAD_NOUNS.has(w));
      for (const cw of catWords) {
        addTarget(cw);
      }
    }
  }

  const cleanedSing = cleaned
    .split(" ")
    .filter(Boolean)
    .map(singularizeWordSimple)
    .join(" ");
  if (validTargets.has(cleaned) || validTargets.has(cleanedSing)) {
    return true;
  }

  // Also accept 2+ word phrases ending in the item's head noun (e.g. "classic burger", "bbq burger")
  const objWords = cleaned.split(" ").filter(Boolean);
  const objLast = objWords[objWords.length - 1];
  if (objWords.length <= 4 && objLast) {
    const objLastSing = singularizeWordSimple(objLast);
    if (
      headNoun &&
      (objLastSing === singularizeWordSimple(headNoun) ||
        ((headNoun === "cheeseburger" || headNoun === "cheeseburgers") && objLastSing === "burger"))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether `text` explicitly rejects the active `pending` item (e.g. "skip the burger",
 * "forget that", "cancel that", "never mind the burger", "I don't want the burger"), while
 * returning false for ingredient/topping modifications like "skip the onions" or "drop the pickles".
 */
function isExplicitPendingRejection(
  text: string,
  pending: PendingItemSelection,
  menu?: MenuSnapshotV1
): boolean {
  if (PENDING_UNAMBIGUOUS_REJECTION_REGEX.test(text)) {
    return true;
  }
  PENDING_OBJECT_REJECTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PENDING_OBJECT_REJECTION_REGEX.exec(text)) !== null) {
    const rawObj = (match[1] ?? "").trim();
    // Stop object phrase at clause/sentence boundaries
    const trimmedObj = rawObj.split(/\b(?:and|but|instead|please|i\s+want|i'?ll|give\s+me|make\s+it)\b|[.,;!?]/i)[0]?.trim() ?? "";
    if (trimmedObj && doesObjectReferToPendingItem(trimmedObj, pending, menu)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts ingredient/topping modification notes targeting the pending item (e.g. "skip the onions"
 * -> "no onions", "drop the pickles" -> "no pickles", "no cheese" -> "no cheese"), ignoring
 * phrases that refer to the pending item itself or to a required modifier option (e.g. "no fries").
 */
function extractPendingModificationNotes(
  text: string,
  pending: PendingItemSelection,
  menu?: MenuSnapshotV1
): string[] {
  const pendingItem = menu?.items.find((i) => i.id === pending.itemId);
  const groupsById = new Map((menu?.modifierGroups ?? []).map((g) => [g.id, g]));
  const requiredOptionExactNames = new Set<string>();
  if (pendingItem) {
    for (const gid of pendingItem.modifierGroupIds) {
      const g = groupsById.get(gid);
      if (!g || g.min <= 0) continue;
      for (const opt of g.options) {
        const optNorm = normalizeMenuQuerySynonyms(opt.name);
        requiredOptionExactNames.add(optNorm);
        const words = optNorm.split(" ").filter(Boolean);
        if (words.length >= 2) {
          requiredOptionExactNames.add(words.slice(-2).join(" "));
        }
        for (const nick of opt.spokenNicknames ?? []) {
          requiredOptionExactNames.add(normalizeMenuQuerySynonyms(nick));
        }
      }
    }
  }

  const notes: string[] = [];
  const seen = new Set<string>();

  const pushNote = (normalizedNote: string, target: string) => {
    const cleanTarget = target
      .replace(/\s+(?:on|for|with)\s+(?:the\s+|that\s+|my\s+)?(?:burger|cheeseburger|sandwich|wrap|pizza|salad|it|that)\b.*$/i, "")
      .replace(/\s+(?:please|thanks|thank\s+you)\b.*$/i, "")
      .replace(/[^a-z0-9\s'-]/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleanTarget.length < 2 || cleanTarget.split(" ").length > 3) return;
    if (doesObjectReferToPendingItem(cleanTarget, pending, menu)) return;
    const cleanTargetNorm = normalizeMenuQuerySynonyms(cleanTarget);
    if (requiredOptionExactNames.has(cleanTargetNorm)) return;
    if (/^(?:thanks|thank\s+you|problem|worries|need|more|else|other)$/i.test(cleanTarget)) return;

    const finalNote = `${normalizedNote} ${cleanTarget.toLowerCase()}`.trim();
    if (!seen.has(finalNote)) {
      seen.add(finalNote);
      notes.push(finalNote);
    }
  };

  // Negation / removal notes: "skip the onions", "drop the pickles", "no cheese", "hold the mayo", "without tomatoes"
  const removeRegex =
    /\b(?:skip|drop|forget|scratch|hold|leave\s+off|omit|remove|no|without)\s+(?:the\s+)?([a-z][a-z\s'-]{1,28})/gi;
  let m: RegExpExecArray | null;
  while ((m = removeRegex.exec(text)) !== null) {
    const rawTarget = (m[1] ?? "").split(/\b(?:and|but|also|plus|please)\b|[.,;!?]/i)[0]?.trim() ?? "";
    if (rawTarget) {
      pushNote("no", rawTarget);
    }
  }

  // Prep / quantity notes: "extra sauce", "light mayo", "easy pickles"
  const prepRegex = /\b(extra|light|easy|heavy)\s+(?:the\s+)?([a-z][a-z\s'-]{1,24})/gi;
  while ((m = prepRegex.exec(text)) !== null) {
    const qualifier = (m[1] ?? "").toLowerCase();
    const rawTarget = (m[2] ?? "").split(/\b(?:and|but|also|plus|please)\b|[.,;!?]/i)[0]?.trim() ?? "";
    if (qualifier && rawTarget) {
      pushNote(qualifier, rawTarget);
    }
  }

  return notes;
}

/**
 * Extracts any different menu dish(es) named in a caller utterance while a pending item is active
 * (e.g. "Medium, and the wings." -> [{ item: Crispy Chicken Wings, clauseText: "the wings" }]),
 * stripping matched pending choices and negated phrases so burger modifiers/notes never leak.
 */
function extractOtherDishesFromUtterance(
  text: string,
  menu: MenuSnapshotV1,
  pendingItemId: string,
  matchedChoiceTexts: string[] = []
): Array<{ item: MenuItem; clauseText: string }> {
  const cleaned = text.trim();
  if (!cleaned) return [];

  const pendingItem = menu.items.find((i) => i.id === pendingItemId);
  const groupsById = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  const pendingGroups: Array<(typeof menu.modifierGroups)[number]> = [];
  const pendingOptionNames = new Set<string>();
  if (pendingItem) {
    for (const gid of pendingItem.modifierGroupIds) {
      const grp = groupsById.get(gid);
      if (!grp) continue;
      pendingGroups.push(grp);
      for (const opt of grp.options) {
        const optNorm = normalizeMenuQuerySynonyms(opt.name);
        pendingOptionNames.add(optNorm);
        const optWords = optNorm.split(" ").filter(Boolean);
        if (optWords.length >= 2) {
          pendingOptionNames.add(optWords.slice(-2).join(" "));
        }
        for (const nick of opt.spokenNicknames ?? []) {
          pendingOptionNames.add(normalizeMenuQuerySynonyms(nick));
        }
      }
    }
  }

  // Split into clauses around punctuation and additive conjunctions so each dish gets an isolated speech window
  const rawClauses = cleaned
    .split(/(?:[.;!?]+|,\s*(?:and|plus|also)\b|,|\band\b|\bplus\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);

  const choiceNorms = matchedChoiceTexts
    .map((c) => normalizeMenuQuerySynonyms(c))
    .filter((c) => c.length >= 3);

  const results: Array<{ item: MenuItem; clauseText: string }> = [];
  const seenIds = new Set<string>();

  for (const rawClause of rawClauses) {
    // Strip negated phrases ("no onions", "don't want fries", "not a cheeseburger")
    const withoutNeg = rawClause
      .replace(
        /\b(?:no|without|hold(?:\s+the)?|skip(?:\s+the)?|don'?t\s+want(?:\s+(?:this|that|it|the|a|an))?|not\s+(?:this|that|a|the))\s+[a-z][a-z\s]{0,24}/gi,
        " "
      )
      .trim();
    if (!withoutNeg) continue;

    // Strip any pending choice words from this clause (e.g. "medium" in "medium and the wings")
    let candidate = withoutNeg;
    for (const cn of choiceNorms) {
      const escaped = cn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      candidate = candidate.replace(new RegExp(`\\b${escaped}\\b`, "gi"), " ");
    }

    // Strip leading conversational / ordering filler
    const query = candidate
      .replace(
        /^(?:and|also|plus|oh|well|actually|instead|then|too|as\s+well|please|can\s+i\s+(?:get|have|order|add)|could\s+i\s+(?:get|have|order|add)|i'?ll\s+(?:have|take|get|do)|i\s+(?:want|would\s+like|'d\s+like)(?:\s+to\s+(?:order|get|have|add))?|give\s+me|let\s+me\s+(?:get|have)|let'?s\s+(?:do|get|add)|make\s+(?:it|that)|switch\s+(?:it|that)\s+to|add|get\s+me|some|the|a|an)\s+/gi,
        ""
      )
      .replace(
        /^(?:and|also|plus|add|some|the|a|an|one|two|three|four|\d+)\s+/gi,
        ""
      )
      .replace(/\b(?:too|as\s+well|please|instead)\b[.!?\s]*$/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    if (query.length < 3) continue;
    const queryNorm = normalizeMenuQuerySynonyms(query);
    if (!queryNorm || GENERIC_CATEGORY_ONLY_WORDS.has(queryNorm)) continue;
    if (pendingOptionNames.has(queryNorm)) continue;
    // Never misclassify a choice belonging to the pending item's modifier groups (e.g. "onion rings" -> Crispy Onion Rings)
    if (pendingGroups.some((grp) => Boolean(resolveOptionInGroup(grp, query)))) continue;

    // Try direct deterministic resolution first
    const resolved = resolveMenuItem(menu, query);
    let matchedItem: MenuItem | null = null;
    if (resolved.kind === "matched") {
      matchedItem = resolved.item;
    } else if (resolved.kind !== "ambiguous") {
      // Fallback to high-confidence searchMenu only when query contains a distinctive non-generic token
      const hits = searchMenu(menu, query, 2);
      const top = hits[0];
      const second = hits[1];
      if (top && top.score >= 55 && (!second || top.score - second.score >= 15)) {
        const topNameNorm = normalizeMenuQuerySynonyms(top.item.name);
        const qWords = queryNorm.split(" ").filter((w) => w.length >= 3 && !GENERIC_CATEGORY_ONLY_WORDS.has(w));
        const hasDistinctiveHit = qWords.some((w) => {
          const sing = w.endsWith("s") && w.length > 3 ? w.slice(0, -1) : w;
          return topNameNorm.includes(sing) || top.item.spokenNicknames.some((n) => normalizeMenuQuerySynonyms(n).includes(sing));
        });
        if (hasDistinctiveHit) {
          matchedItem = top.item;
        }
      }
    }

    if (
      matchedItem &&
      matchedItem.available &&
      !matchedItem.is86 &&
      matchedItem.id !== pendingItemId &&
      !seenIds.has(matchedItem.id) &&
      (callerExplicitlyNamedItem(query, matchedItem) || callerExplicitlyNamedItem(rawClause, matchedItem))
    ) {
      seenIds.add(matchedItem.id);
      results.push({ item: matchedItem, clauseText: rawClause });
    }
  }

  return results;
}

const SHORT_CUTOFF_FRAGMENT_PATTERNS: RegExp[] = [
  /^(can|could|would|will|do|did|does|may|might|should)\s+(you|i|we|they)$/i,
  /^(can|could|would|may)\s+(i|you)\s+(get|have|order|add|do|make|change|remove|ask|put)$/i,
  /^(i|we)\s+(want|would\s+like|need|am|was|have)(\s+to)?$/i,
  /^(i'?d\s+like)(\s+to)?$/i,
  /^(what|how)\s+(about|is|are|do|does)$/i,
  /^(let\s+me|give\s+me|tell\s+me|show\s+me)$/i,
  /^(um+|uh+|er+|hmm+)$/i,
];

/**
 * Matches obviously cut-off incomplete caller fragments like "Can you", "Could you",
 * "I want to", or "Let me" so we can prompt naturally right away without burning LLM rounds (Fix 4).
 * Never matches real names, menu items, sizes, times, "Yes", "No", "Okay", "Nothing", or "Goodbye".
 */
const LONE_HELLO_REGEX =
  /^(?:hi|hello|hey|hi\s+there|hey\s+there|hello\s+there|good\s+(?:morning|afternoon|evening))[.!?\s]*$/i;

/** A bare greeting with no order content. "Hello?" during the opening is one of these. */
export function isLoneHello(text: string): boolean {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (!cleaned) return false;
  return LONE_HELLO_REGEX.test(cleaned);
}

const NAME_INTRO_FRAGMENT_REGEX =
  /^(?:i'?m|i\s+am|my|my\s+name(?:\s+is)?|it'?s|it\s+is|this\s+is|the\s+name(?:\s+is)?|call\s+me|under|for)$/i;

/** "I'm" / "My" / "It's" with the actual name still to come. */
export function isNameIntroFragment(text: string): boolean {
  const cleaned = text
    .trim()
    .replace(/[.!?,;:\s]+$/g, "")
    .replace(/\s+/g, " ");
  if (!cleaned) return false;
  return NAME_INTRO_FRAGMENT_REGEX.test(cleaned);
}

const POST_CONFIRM_DONE_REGEX =
  /\b(that'?ll\s+be\s+all|that\s+will\s+be\s+all|that\s+was\s+(?:it|all)|that\s+is\s+all|that'?s\s+(?:all|it|everything)|nothing\s+else|no\s+more|i'?m\s+(?:good|done|all\s+set)|we'?re\s+(?:good|done|all\s+set))\b|^\s*(no|nope|nah|nothing)[.!?\s]*(?:thanks|thank\s+you)?[.!?\s]*$/i;

const POST_CONFIRM_FOLLOW_UP_REGEX =
  /\b(what|which|order\s*number|change|add|actually|can\s+you|could\s+you|wait|name|also)\b/i;

export function isPostConfirmDone(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (/\?/.test(cleaned)) return false;
  if (POST_CONFIRM_FOLLOW_UP_REGEX.test(cleaned) && !POST_CONFIRM_CLOSING_GOODBYE_REGEX.test(cleaned)) {
    return false;
  }
  if (POST_CONFIRM_CLOSING_GOODBYE_REGEX.test(cleaned)) return true;
  return POST_CONFIRM_DONE_REGEX.test(cleaned);
}

const GREETING_ECHO_REGEX =
  /\b(thanks\s+for\s+calling|this\s+call\s+may\s+be\s+recorded|automated\s+assistant|how\s+can\s+i\s+help\s+you(\s+today)?)\b/i;

export function isLikelyGreetingEcho(text: string): boolean {
  return GREETING_ECHO_REGEX.test(text.trim());
}

export function isLikelyAgentEcho(callerText: string, agentText: string): boolean {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const caller = normalize(callerText);
  const agent = normalize(agentText);
  const words = caller.split(" ").filter(Boolean);
  // Short answers like "Sea salt fries" often appear in the agent's own prompt and must not be dropped.
  if (!caller || !agent || words.length < 5 || caller.length < 24) return false;
  return agent.includes(caller);
}

/**
 * Barge-in gating tuned after Dec 19, 2026 staging calls:
 * - echoGuardMs: ignore empty/short StartOfTurn events in the first 300 ms of TTS
 * - minWordsDuringEchoGuard: require 2+ words (or a clear interrupt word) during the guard
 * - interrupt words: wait/stop/hold/no/actually/sorry still cut in immediately
 */
export const BARGE_IN_ECHO_GUARD_MS = 300;
export const BARGE_IN_MIN_WORDS_DURING_ECHO_GUARD = 2;
const BARGE_IN_INTERRUPT_WORD_REGEX = /^(wait|stop|hold(?:\s+on)?|no|nope|actually|sorry|excuse\s+me)$/i;

export function shouldAcceptBargeIn(options: {
  playbackElapsedMs: number;
  text?: string;
}): boolean {
  const text = (options.text ?? "").trim();
  const words = text ? text.split(/\s+/).filter(Boolean) : [];
  if (options.playbackElapsedMs >= BARGE_IN_ECHO_GUARD_MS) {
    if (!text) return true;
    if (isBackchannelUtterance(text)) return false;
    return true;
  }
  if (!text) return false;
  if (isBackchannelUtterance(text)) return false;
  if (BARGE_IN_INTERRUPT_WORD_REGEX.test(text.replace(/[.!?,]+$/g, ""))) return true;
  return words.length >= BARGE_IN_MIN_WORDS_DURING_ECHO_GUARD;
}

const RECENT_ORDER_REFERENCE_REGEX =
  /\b(i\s+(just\s+)?ordered|a\s+few\s+moments?\s+ago|calling\s+(back|again)|my\s+(previous|last|recent)\s+order|already\s+(ordered|placed)|i\s+called\s+(earlier|before)|from\s+(a\s+)?(few\s+)?(minutes?|moments?)\s+ago)\b/i;

export function isShortCutoffFragment(text: string): boolean {
  const cleaned = text
    .trim()
    .replace(/[.!?,;:\s]+$/g, "")
    .replace(/\s+/g, " ");
  if (!cleaned) return false;
  const words = cleaned.split(" ");
  if (words.length > 3) return false;
  return SHORT_CUTOFF_FRAGMENT_PATTERNS.some((re) => re.test(cleaned));
}

const BACKCHANNEL_REGEX =
  /^(mm[- ]?hm+|mhm+|uh[- ]?huh|yeah|yep|yup|right|gotcha|i\s+see|aha|uh)$/i;

/**
 * Matches short passive listener backchannels ("mm-hm", "uh-huh", "yeah", etc.) that should NOT
 * trigger barge-in or a new LLM turn while the agent is speaking and not waiting for an answer (I-03).
 */
export function isBackchannelUtterance(text: string): boolean {
  const cleaned = text
    .trim()
    .replace(/[.!?,;:\s]+$/g, "")
    .replace(/\s+/g, " ");
  if (!cleaned) return false;
  return BACKCHANNEL_REGEX.test(cleaned);
}

/**
 * Estimates the prefix of `fullText` that the caller plausibly heard before barge-in at `heardMs`
 * out of `totalDurationMs`, snapping cleanly to a word boundary (I-04).
 */
export function estimateHeardText(
  fullText: string,
  heardMs: number,
  totalDurationMs: number
): string {
  const trimmed = fullText.trim();
  if (!trimmed || heardMs <= 0) return "";
  if (totalDurationMs <= 0 || heardMs >= totalDurationMs) return trimmed;

  const fraction = Math.max(0, Math.min(1, heardMs / totalDurationMs));
  const targetChars = Math.max(1, Math.floor(trimmed.length * fraction));
  if (targetChars >= trimmed.length) return trimmed;

  // Snap to the nearest word boundary at or before targetChars (keep at least the first word if >=150ms heard)
  let cut = trimmed.lastIndexOf(" ", targetChars);
  if (cut <= 0) {
    if (heardMs < 150) return "";
    const firstSpace = trimmed.indexOf(" ");
    cut = firstSpace > 0 ? firstSpace : targetChars;
  }
  const prefix = trimmed.slice(0, cut).replace(/[,;:\s]+$/, "");
  return prefix ? `${prefix}...` : "";
}

const ORDER_SUMMARY_QUESTION_REGEX =
  /\b(what(?:'s| is)\s+(?:my|in\s+my|on\s+my)\s+(?:order|cart)|read\s+(?:back\s+)?my\s+(?:order|cart)|what\s+(?:do\s+i\s+have|have\s+i\s+ordered|did\s+i\s+order)(?:\s+so\s+far)?|can\s+you\s+(?:read|tell|repeat)\s+(?:me\s+)?(?:my|the)\s+order)\b/i;

const DRESSING_UPDATE_PHRASE_REGEX =
  /\b((?:creamy(?:\s+caesar)?|caesar|ranch|balsamic|italian|blue\s+cheese|thousand\s+island|honey\s+mustard|oil\s+and\s+vinegar|lemon\s+herb|house|side)\s+dressing|dressing\s+on\s+the\s+side)\b/i;

const POLITE_ORDER_REQUEST_PREFIX_REGEX =
  /\b(can\s+i\s+(?:get|have|order|add)|could\s+i\s+(?:get|have|order|add)|may\s+i\s+(?:get|have|order|add)|i'?ll\s+(?:have|take|get|do)|i\s+(?:want|would\s+like|'d\s+like)|give\s+me|let\s+me\s+(?:get|have)|also\s+(?:get|add|have)|add\s+(?:a|an|one|the))\b/i;

function isInformationalMenuQuestion(text: string): boolean {
  if (
    /\b(does|do\s+you\s+(?:have|serve|carry|offer|sell)|is\s+there|are\s+there|how\s+much|what\s+(?:kind|kinds|types?|options?|is|are|comes?)|which\s+ones?|can\s+you\s+tell|tell\s+me\s+about)\b/i.test(
      text
    )
  ) {
    return true;
  }
  if (/\?/.test(text) && !POLITE_ORDER_REQUEST_PREFIX_REGEX.test(text)) {
    return true;
  }
  return false;
}

const DIRECT_SPEAK_TOOLS = new Set([
  "add_item",
  "change_item",
  "remove_item",
  "get_cart",
  "set_name",
  "set_pickup_time",
  "read_back",
  "confirm_order",
  "lookup_recent_orders",
]);

const MAX_TOOL_ROUNDS_PER_TURN = 3;
const MAX_FLUX_RECONNECT_ATTEMPTS = 2;
const DEFAULT_START_TIMEOUT_MS = 5000;
const DEFAULT_FILLER_DELAY_MS = 1000;
const DEFAULT_CLOSE_MARK_GRACE_MS = 250;
const LLM_RETRY_TIMEOUT_CAP_MS = 2200;
const LLM_SECOND_RETRY_TIMEOUT_CAP_MS = 1800;
const MAX_CALLER_SPEAKING_GUARD_MS = 15_000;
const MAX_DISCUSSED_MENU_ITEMS = 4;
const MAX_HISTORY_USER_TURNS = 4;
const MAX_HISTORY_TOOL_TURNS = 2;
const ESTIMATED_SPEECH_CHARS_PER_SEC = 15;
const LLM_SINGLE_TURN_FALLBACK_SPEECH =
  "Sorry, I had a quick hiccup there. Could you say that one more time?";

interface TurnLatencyBreakdown {
  llmRounds: number;
  llmAttempts: number;
  llmTotalMs: number;
  toolTotalMs: number;
  fillerPlayed: boolean;
}

interface SpokenPlaybackInfo {
  turnId: string | null;
  lastMarkName: string | null;
  totalAudioBytes: number;
  interrupted: boolean;
  heardUntilMs: number | null;
  heardText: string;
}

interface ActiveAgentPlayback {
  turnId: string;
  turnSeq: number;
  historyIndex: number;
  fullText: string;
  playbackStartMs: number;
  totalAudioDurationMs: number;
  bargeInAtMs: number | null;
}

interface PendingCloseDrain {
  markName: string;
  cancelOnBargeIn: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (shouldClose: boolean) => void;
}

/**
 * Pure, testable core for the per-call `CallSession` Durable Object (Phase 1 + Phase 2).
 * Orchestrates:
 * - Twilio Media Streams (`start`, `media`, `mark`, `stop`) with `customParameters.t` token verification
 * - 8 kHz mu-law <-> linear16 PCM conversion + 2 s audio ring buffer for Flux reconnect replay
 * - Pre-rendered/cached greeting with recording notice + automated-assistant line (D8)
 * - Deterministic order engine & all 11 order tools (PA-006, Section 7 & 9)
 * - Read-back with code-computed prices, fast-path confirmation, and idempotent confirm
 * - All Section 10 failure cases (silence, barge-in, noisy line, severe allergy, human transfer,
 *   dropped call draft saving, LLM timeout/fallback retry, TTS retry, Flux reconnect, quota, abuse)
 */
export class CallSessionCore {
  private socket: StreamSocketWriter | null = null;
  private streamSid: string | null = null;
  private activeMenu: ActiveMenuSnapshot | null = null;
  private sttSession: SttSession | null = null;
  private unsubscribeStt: (() => void) | null = null;
  private sttDisconnectHandledFor: SttSession | null = null;
  private orderTools: OrderToolExecutor | null = null;

  private readonly metrics: CallMetricsCollector;
  private readonly history: LlmMessage[] = [];
  private readonly discussedItemIds: string[] = [];
  private readonly recentCallerUtterances: string[] = [];
  private greetingAudioSent = false;
  private greetingPlaybackActive = false;
  private greetingEndedAtMs = 0;
  private pendingBargeInStartedAtMs: number | null = null;
  private readonly earlyCallerTurns: Array<{
    text: string;
    confidence: number;
    timestampMs: number;
    transcriptConfidence?: number;
  }> = [];
  private static readonly NAME_FRAGMENT_HOLD_MS = 1400;
  /** Short pause after the caller stops, so a trailing word can still arrive before we talk. */
  private static readonly REPLY_START_HOLD_MS = 420;
  private replyHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private replyHoldParts: Array<{
    text: string;
    confidence: number;
    timestampMs: number;
    transcriptConfidence?: number;
    startedWhileSpeaking?: boolean;
    suppressedBackchannel?: boolean;
  }> = [];
  private unheardReplyText: string | null = null;
  private pendingCallerTurnWrite: Promise<void> | null = null;
  private callerHoldUntilMs = 0;
  private readonly nowMs: () => number;
  private readonly audioRingBuffer: AudioRingBuffer;
  private readonly recordedInboundMulaw: Uint8Array[] = [];
  private readonly usedTokenNonces: Set<string>;
  private readonly startTimeoutMs: number;
  private readonly fillerDelayMs: number;
  private readonly prewarmFiller: boolean;
  private readonly closeMarkGraceMs: number;

  private startedAtMs = 0;
  private lastActivityMs = 0;
  private silencePromptCount = 0;
  private turnSeq = 0;
  private isSpeaking = false;
  private activePlaybackMarkName: string | null = null;
  private activeAgentPlayback: ActiveAgentPlayback | null = null;
  private callerTurnStartedWhileAgentSpeaking = false;
  private bargeInSuppressedForBackchannel = false;
  private isCallerSpeaking = false;
  private callerSpeechLastEventMs = 0;
  private isSilencePromptInFlight = false;
  private isGreetingInProgress = false;
  private activeTurnCount = 0;
  private streamAuthenticated = false;
  private startHandling = false;
  private currentTurnAbort: AbortController | null = null;
  private pendingTurnPromise: Promise<void> = Promise.resolve();
  private outcome: CallOutcome = "question";
  private transferReason: string | null = null;
  private finalized = false;
  private lastMarkName: string | null = null;
  private cachedFillerAudio: Uint8Array | null = null;
  private fillerPrewarmPromise: Promise<void> | null = null;
  private ttsSupportsStreaming = true;
  private pendingCloseDrain: PendingCloseDrain | null = null;
  private lastSpokenReply = "";
  private fallbackRotation = 0;
  private lastConfirmFailureCode: string | null = null;
  private consecutiveConfirmFailureCount = 0;
  private smallTalkTurns = 0;
  private pendingCategoryMoreItems: {
    categoryName: string;
    items: Array<{ id: string; name: string }>;
  } | null = null;

  private consecutiveLowConfidence = 0;
  private consecutiveLlmFailureTurns = 0;
  private abuseWarnings = 0;
  private fluxReconnectAttempts = 0;
  private fluxKeyterms: string[] = [];

  constructor(
    private readonly ctx: CallSessionContext,
    private readonly deps: CallSessionDeps
  ) {
    this.metrics = new CallMetricsCollector(deps.config.ttsModel);
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.usedTokenNonces = deps.usedTokenNonces ?? new Set<string>();
    this.startTimeoutMs = Math.max(100, deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
    this.fillerDelayMs = Math.max(0, deps.fillerDelayMs ?? DEFAULT_FILLER_DELAY_MS);
    this.prewarmFiller = deps.prewarmFiller ?? Boolean(deps.fillerAudioCache);
    this.closeMarkGraceMs = Math.max(0, deps.closeMarkGraceMs ?? DEFAULT_CLOSE_MARK_GRACE_MS);
    // 2 seconds of linear16 PCM at configured sample rate (2 bytes/sample)
    this.audioRingBuffer = new AudioRingBuffer(deps.config.sttSampleRate * 2 * 2);
    let rotation = 0;
    for (let i = 0; i < ctx.callId.length; i++) {
      rotation = (Math.imul(rotation, 33) + ctx.callId.charCodeAt(i)) >>> 0;
    }
    this.fallbackRotation = rotation;
  }

  /**
   * Attaches the telephony WebSocket. Enforces at most one active stream per call (Section 10).
   */
  attachSocket(socket: StreamSocketWriter): boolean {
    if (this.socket !== null) {
      return false;
    }
    this.socket = socket;
    this.startedAtMs = this.nowMs();
    this.lastActivityMs = this.startedAtMs;
    return true;
  }

  isFinalized(): boolean {
    return this.finalized;
  }

  isStreamAuthenticated(): boolean {
    return this.streamAuthenticated;
  }

  getLastMarkName(): string | null {
    return this.lastMarkName;
  }

  getOutcome(): CallOutcome {
    return this.outcome;
  }

  getTransferReason(): string | null {
    return this.transferReason;
  }

  getConfirmedOrder(): ConfirmedOrder | null {
    return this.orderTools?.getConfirmedOrder() ?? null;
  }

  getOrderTools(): OrderToolExecutor | null {
    return this.orderTools;
  }

  /**
   * Enforces a short deadline (default 5 s) for an authenticated Twilio `start` message
   * to arrive after WebSocket attachment. Closes and finalizes stalled streams.
   */
  async checkStartTimeout(): Promise<boolean> {
    if (this.finalized || this.streamAuthenticated || this.startHandling || this.socket === null) {
      return false;
    }
    const elapsedMs = this.nowMs() - this.startedAtMs;
    if (elapsedMs < this.startTimeoutMs) {
      return false;
    }

    this.outcome = "error";
    logStructured("warn", "stream.start_timeout", {
      restaurantId: this.ctx.restaurant.id,
      callId: this.ctx.callId,
      provider_call_id: this.ctx.providerCallId,
      elapsed_ms: elapsedMs,
    });
    this.socket.close(4008, "start_timeout");
    await this.finalize("start_timeout");
    return true;
  }

  /**
   * Processes an inbound raw text message from the telephony WebSocket.
   */
  async handleRawStreamMessage(raw: string): Promise<void> {
    if (this.finalized) return;

    const evt = this.deps.telephony.parseStreamMessage(raw);
    if (!evt) return;

    switch (evt.type) {
      case "connected":
        logStructured("info", "stream.connected", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
        });
        break;

      case "start":
        if (this.streamAuthenticated || this.startHandling) {
          return;
        }
        this.startHandling = true;
        await this.handleStreamStart(evt);
        break;

      case "media":
        if (!this.streamAuthenticated) return;
        if (evt.track === "inbound" && evt.mulawPayload.byteLength > 0) {
          this.onInboundMulawAudio(evt.mulawPayload);
        }
        break;

      case "mark":
        if (!this.streamAuthenticated) return;
        this.lastMarkName = evt.name;
        // Only clear `isSpeaking` when Twilio finishes the LATEST queued playback mark
        // (prevents an earlier `filler:...:end` mark from prematurely starting the silence clock
        // while the real assistant reply is still playing).
        if (
          this.activePlaybackMarkName === evt.name ||
          (this.activePlaybackMarkName === null && evt.name.endsWith(":end"))
        ) {
          this.isSpeaking = false;
          this.activePlaybackMarkName = null;
          this.activeAgentPlayback = null;
          this.lastActivityMs = this.nowMs();
        }
        if (evt.name.startsWith("greeting:")) {
          this.greetingPlaybackActive = false;
          this.greetingEndedAtMs = this.nowMs();
        }
        if (this.pendingCloseDrain && this.pendingCloseDrain.markName === evt.name) {
          this.resolvePendingCloseDrain(true);
        }
        break;

      case "stop":
        await this.finalize("stream_stop");
        break;

      case "dtmf":
        break;
    }
  }

  private async rejectUnauthenticatedStart(reason: string, closeCode = 4001): Promise<void> {
    this.outcome = "error";
    logStructured("warn", "stream.auth_rejected", {
      restaurantId: this.ctx.restaurant.id,
      callId: this.ctx.callId,
      provider_call_id: this.ctx.providerCallId,
      reason,
    });
    this.socket?.close(closeCode, reason);
    await this.finalize(`auth_rejected:${reason}`);
  }

  /**
   * Verifies the signed single-use stream token carried in `start.customParameters.t`
   * (signature, CallSid match, expiry, restaurant match, single-use nonce, and one-stream-per-call)
   * before opening Flux or playing the greeting.
   */
  private async handleStreamStart(
    evt: Extract<TelephonyStreamEvent, { type: "start" }>
  ): Promise<void> {
    const token = evt.customParameters["t"] ?? "";
    if (!token) {
      await this.rejectUnauthenticatedStart("missing_stream_token", 4001);
      return;
    }
    if (!this.deps.streamTokenSecret) {
      await this.rejectUnauthenticatedStart("missing_stream_secret", 4001);
      return;
    }

    const verification = await verifyStreamToken(
      token,
      this.ctx.providerCallId,
      this.deps.streamTokenSecret,
      this.nowMs()
    );
    if (!verification.valid) {
      await this.rejectUnauthenticatedStart(verification.reason, 4001);
      return;
    }

    if (verification.payload.restaurantId !== this.ctx.restaurant.id) {
      await this.rejectUnauthenticatedStart("restaurant_mismatch", 4001);
      return;
    }

    if (evt.callSid && evt.callSid !== this.ctx.providerCallId) {
      await this.rejectUnauthenticatedStart("call_sid_mismatch", 4001);
      return;
    }

    if (!verification.payload.nonce || this.usedTokenNonces.has(verification.payload.nonce)) {
      await this.rejectUnauthenticatedStart("token_replayed", 4001);
      return;
    }

    if (this.deps.claimStreamForCall && !this.deps.claimStreamForCall()) {
      await this.rejectUnauthenticatedStart("stream_already_started", 4009);
      return;
    }

    this.usedTokenNonces.add(verification.payload.nonce);
    this.streamAuthenticated = true;
    this.streamSid = evt.streamSid;
    await this.onStreamStart();
  }

  /**
   * Step 5: Load active menu snapshot, initialize deterministic OrderToolExecutor,
   * open Flux STT session with menu keyterms, and play greeting (D8) concurrently
   * so cold-start greeting audio is not blocked behind menu load + Flux WebSocket open.
   */
  private async onStreamStart(): Promise<void> {
    const { restaurant, callId } = this.ctx;
    this.isGreetingInProgress = true;
    try {
      const greetingPromise = this.playGreeting();
      const menuAndFluxPromise = (async () => {
        this.activeMenu = this.deps.catalog
          ? await this.deps.catalog.getActiveMenu(restaurant.id)
          : await this.deps.menuSource.activeSnapshot(restaurant.id);
        this.fluxKeyterms = this.activeMenu ? buildFluxKeyterms(this.activeMenu.menu) : [];

        if (this.activeMenu) {
          this.orderTools = new OrderToolExecutor({
            callId,
            restaurant,
            menuSnapshotId: this.activeMenu.snapshotId,
            menu: this.activeMenu.menu,
            engine: this.deps.orderEngine ?? new DeterministicOrderEngine(),
            store: this.deps.store,
            orderSink: this.deps.orderSink ?? new TicketOrderSinkAdapter(this.deps.store),
            callbackHash: this.ctx.callbackHash ?? null,
            nowMs: this.nowMs,
          });
          await this.orderTools.loadRecentCallerOrders();
        }

        await this.openFluxSession();
      })();

      await Promise.all([greetingPromise, menuAndFluxPromise]);

      // I-01: Pre-synthesize and cache "One moment." in the background (non-blocking) so the very
      // first slow-reply filler plays instantly at ~1000 ms without waiting on TTS.
      if (this.prewarmFiller && !this.finalized) {
        this.fillerPrewarmPromise = this.prewarmFillerAudio();
      }
    } finally {
      this.isGreetingInProgress = false;
      this.lastActivityMs = this.nowMs();
    }
  }

  private async openFluxSession(replayBuffer = false): Promise<boolean> {
    try {
      const session = await this.deps.stt.open({
        model: this.deps.config.sttModel,
        sampleRate: this.deps.config.sttSampleRate,
        encoding: "linear16",
        eotThreshold: this.deps.config.fluxEotThreshold,
        eagerEotThreshold: this.deps.config.fluxEagerEotThreshold,
        eotTimeoutMs: this.deps.config.fluxEotTimeoutMs,
        keyterms: this.fluxKeyterms,
      });

      this.sttSession = session;
      this.sttDisconnectHandledFor = null;
      this.unsubscribeStt = session.onEvent((event) => {
        this.onSttEvent(event, session);
      });

      if (replayBuffer) {
        const buffered = this.audioRingBuffer.snapshot();
        if (buffered.byteLength > 0) {
          session.sendAudio(buffered);
        }
      }
      return true;
    } catch (err) {
      logStructured("error", "stt.open_failed", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async tryRescuePendingAnswer(
    callerText: string,
    callerSeq: number
  ): Promise<Awaited<ReturnType<OrderToolExecutor["execute"]>> | null> {
    if (!this.orderTools || !this.activeMenu) return null;
    const pending = this.orderTools.getPendingItemSelection();
    const choices = pending ? this.orderTools.matchPendingMissingChoices(callerText) : null;
    if (pending && choices) {
      return this.orderTools.applyChoicesToPending(
        {
          size: choices.size?.name,
          modifiers: choices.modifiers.map((m) => ({
            groupId: m.group.id,
            optionQuery: m.option.id,
          })),
        },
        callerText,
        `rescue-pending-${callerSeq}`
      );
    }
    const reply = this.lastSpokenReply.toLowerCase();
    const mentioned = this.activeMenu.menu.items.filter((i) => reply.includes(i.name.toLowerCase()));
    if (mentioned.length !== 1) return null;
    const item = mentioned[0]!;
    const groups = new Map(this.activeMenu.menu.modifierGroups.map((g) => [g.id, g]));
    for (const gid of item.modifierGroupIds) {
      const group = groups.get(gid);
      if (!group || group.min <= 0) continue;
      const option = resolveOptionInGroup(group, callerText);
      if (!option) continue;
      return this.orderTools.execute(
        {
          id: `rescue-offer-${callerSeq}`,
          name: "add_item",
          arguments: { item: item.id, modifiers: [option.name] },
        },
        {
          turnId: callerSeq,
          callerText,
          recentCallerText: this.recentCallerUtterances.join(" "),
        }
      );
    }
    return null;
  }

  private clauseChoosesModifierOf(itemId: string, clause: string): boolean {
    if (!this.activeMenu) return false;
    const item = this.activeMenu.menu.items.find((i) => i.id === itemId);
    if (!item) return false;
    const groups = new Map(this.activeMenu.menu.modifierGroups.map((g) => [g.id, g]));
    return item.modifierGroupIds.some((gid) => {
      const group = groups.get(gid);
      if (!group) return false;
      if (resolveOptionInGroup(group, clause)) return true;
      return modifierOptionsFittingSpeech(group, clause, this.activeMenu?.menu).length > 0;
    });
  }

  private async tryRescueCartItemModifierOrNote(
    callerText: string,
    callerSeq: number
  ): Promise<Awaited<ReturnType<OrderToolExecutor["execute"]>> | null> {
    if (!this.orderTools || !this.activeMenu) return null;
    const cart = this.orderTools.getCart();
    if (cart.items.length === 0) return null;

    const groupsById = new Map(this.activeMenu.menu.modifierGroups.map((g) => [g.id, g]));
    // Prefer the most recently added cart item (or a salad item for dressing/protein updates)
    const orderedLines = [...cart.items].reverse();

    // 1. Check if caller named an exact modifier option (e.g. "grilled chicken" -> Grilled Chicken Breast
    //    or "creamy dressing" -> Creamy Caesar on a salad with mg-dressing) for an item in the cart.
    for (const line of orderedLines) {
      const menuItem = this.activeMenu.menu.items.find((i) => i.id === line.itemRef);
      if (!menuItem) continue;
      for (const gid of menuItem.modifierGroupIds) {
        const group = groupsById.get(gid);
        if (!group) continue;
        const fits = modifierOptionsFittingSpeech(group, callerText, this.activeMenu.menu);
        if (fits.length !== 1) continue;
        const spoken = fits[0]!;
        const alreadySelected = line.modifiers.some((m) => m.modifierOptionId === spoken.id);
        if (alreadySelected) continue;
        return this.orderTools.execute(
          {
            id: `rescue-mod-${callerSeq}`,
            name: "change_item",
            arguments: { line_id: line.lineId, modifiers: [spoken.name] },
          },
          {
            turnId: callerSeq,
            callerText,
            recentCallerText: this.recentCallerUtterances.join(" "),
          }
        );
      }
    }

    // 2. Check if caller requested a dressing update (e.g. "creamy dressing" on Classic Romaine Caesar,
    //    which has allowNotes: true and no dressing modifier group) and save it as a kitchen note.
    const dressingMatch = DRESSING_UPDATE_PHRASE_REGEX.exec(callerText);
    if (dressingMatch?.[1] && isKitchenNotePhrase(dressingMatch[1])) {
      const dressingPhrase = dressingMatch[1].trim().toLowerCase();
      const targetLine =
        orderedLines.find((line) => {
          const item = this.activeMenu!.menu.items.find((i) => i.id === line.itemRef);
          return Boolean(item?.allowNotes && /salad|caesar/i.test(item.name));
        }) ??
        orderedLines.find((line) => {
          const item = this.activeMenu!.menu.items.find((i) => i.id === line.itemRef);
          return Boolean(item?.allowNotes);
        });
      if (targetLine && !(targetLine.note ?? "").toLowerCase().includes(dressingPhrase)) {
        return this.orderTools.execute(
          {
            id: `rescue-dressing-${callerSeq}`,
            name: "change_item",
            arguments: { line_id: targetLine.lineId, note: dressingPhrase },
          },
          {
            turnId: callerSeq,
            callerText,
            recentCallerText: this.recentCallerUtterances.join(" "),
          }
        );
      }
    }

    return null;
  }

  private isAwaitingSpokenName(): boolean {
    if (this.orderTools?.getCart().customerFirstName) return false;
    return /\b(name should i put|name can i put|name for the order|spell your first name|what'?s your first name)\b/i.test(
      this.lastSpokenReply
    );
  }

  private extractNameCandidate(text: string): string | null {
    return extractSpokenCustomerName(text);
  }

  private async handleNameCaptureTurn(
    text: string,
    callerSeq: number
  ): Promise<{ line: string; toolLog?: Array<Record<string, unknown>> }> {
    if (!this.orderTools) {
      return { line: "What name should I put the order under?" };
    }
    const candidate = this.extractNameCandidate(text);
    const res = await this.orderTools.execute(
      { id: `name-${callerSeq}`, name: "set_name", arguments: { first_name: candidate ?? "" } },
      {
        turnId: callerSeq,
        callerText: text,
        recentCallerText: this.recentCallerUtterances.join(" "),
        askedForName: true,
      }
    );
    const toolLog: Array<Record<string, unknown>> = [
      {
        name: "set_name",
        arguments: { first_name: candidate },
        ok: res.ok,
        data: res.data,
      },
    ];
    if (!res.ok) {
      return { line: String(res.data["message"] ?? this.orderTools.peekNameQuestion()), toolLog };
    }
    const name = String(res.data["customerFirstName"] ?? candidate);
    const state = this.orderTools.getCheckoutState(this.nowMs());
    if (state === "needs_pickup_time") {
      const missing = this.orderTools.getMissingCheckoutDetailPrompt(this.nowMs());
      return { line: `Got it, ${name}. ${missing.message}`, toolLog };
    }
    if (state === "needs_readback" || state === "awaiting_confirmation") {
      const rb = await this.orderTools.execute(
        { id: `name-rb-${callerSeq}`, name: "read_back", arguments: {} },
        { turnId: callerSeq, callerText: text }
      );
      toolLog.push({ name: "read_back", arguments: {}, ok: rb.ok, data: rb.data });
      if (rb.ok && rb.mandatorySpokenText) return { line: rb.mandatorySpokenText, toolLog };
      if (!rb.ok && typeof rb.data["message"] === "string") return { line: rb.data["message"], toolLog };
    }
    return { line: `Got it, I have the order under ${name}.`, toolLog };
  }

  private shouldHoldNameFragment(text: string): boolean {
    return this.isAwaitingSpokenName() && isNameIntroFragment(text);
  }

  private queueCallerUtterance(part: {
    text: string;
    confidence: number;
    timestampMs: number;
    transcriptConfidence?: number;
    startedWhileSpeaking?: boolean;
    suppressedBackchannel?: boolean;
  }): void {
    this.callerHoldUntilMs = 0;
    this.replyHoldParts.push(part);
    this.armReplyHold();
  }

  private armReplyHold(): void {
    if (this.replyHoldTimer) clearTimeout(this.replyHoldTimer);
    const combined = this.replyHoldParts
      .map((part) => part.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const delay = this.shouldHoldNameFragment(combined)
      ? CallSessionCore.NAME_FRAGMENT_HOLD_MS
      : utteranceMayContinue(combined)
        ? CallSessionCore.REPLY_START_HOLD_MS
        : 0;
    this.replyHoldTimer = setTimeout(() => {
      this.replyHoldTimer = null;
      this.flushReplyHold();
    }, delay);
  }

  private flushReplyHold(): void {
    if (this.replyHoldTimer) {
      clearTimeout(this.replyHoldTimer);
      this.replyHoldTimer = null;
    }
    const parts = this.replyHoldParts.splice(0);
    if (parts.length === 0 || this.finalized) return;
    const text = parts
      .map((part) => part.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return;
    const startedWhileSpeaking = parts.some((part) => part.startedWhileSpeaking);
    const suppressedBackchannel = parts.some((part) => part.suppressedBackchannel);
    const backchannelsOnly =
      parts.length > 0 && parts.every((part) => isBackchannelUtterance(part.text));
    if (
      (isBackchannelUtterance(text) || backchannelsOnly) &&
      (this.isSpeaking || startedWhileSpeaking || suppressedBackchannel) &&
      !this.isAwaitingYesNoOrConfirmation()
    ) {
      logStructured("info", "call.backchannel_ignored", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        text,
      });
      return;
    }
    const confidence = Math.min(...parts.map((part) => part.confidence));
    const transcriptConfidence = [...parts].reverse().find((part) => part.transcriptConfidence !== undefined)
      ?.transcriptConfidence;
    const timestampMs = parts[parts.length - 1]!.timestampMs;
    this.activeTurnCount++;
    this.pendingTurnPromise = this.pendingTurnPromise
      .then(() => this.handleCallerTurn(text, confidence, timestampMs, transcriptConfidence))
      .catch((err) => {
        logStructured("error", "turn.unhandled_error", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
        this.lastActivityMs = this.nowMs();
      });
  }

  private flushEarlyCallerTurns(): void {
    const queued = this.earlyCallerTurns.splice(0);
    for (const turn of queued) {
      if (isLoneHello(turn.text)) continue;
      this.pendingTurnPromise = this.pendingTurnPromise
        .then(() =>
          this.handleCallerTurn(turn.text, turn.confidence, turn.timestampMs, turn.transcriptConfidence)
        )
        .catch((err) => {
          logStructured("error", "turn.unhandled_error", {
            restaurantId: this.ctx.restaurant.id,
            callId: this.ctx.callId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }

  private async playGreeting(): Promise<void> {
    const greetingText = buildGreetingText(this.ctx.restaurant.name);
    const cacheKey = `${this.ctx.restaurant.id}:greeting:${ttsCacheFingerprint(this.deps.config)}:v1`;
    const startedMs = this.nowMs() - this.startedAtMs;

    let audio: Uint8Array | null = this.deps.greetingAudioCache?.get(cacheKey) ?? null;
    if (!audio) {
      audio = await this.deps.store.getCachedGreetingAudio(cacheKey);
      if (audio && this.deps.greetingAudioCache) {
        if (this.deps.greetingAudioCache.size >= 32) {
          const oldest = this.deps.greetingAudioCache.keys().next().value;
          if (oldest) this.deps.greetingAudioCache.delete(oldest);
        }
        this.deps.greetingAudioCache.set(cacheKey, audio);
      }
    }
    if (!audio) {
      try {
        const synthesized = await this.deps.tts.speak(greetingText, {
          model: this.deps.config.ttsModel,
          voice: this.deps.config.ttsVoice,
          format: "mulaw",
          rate: 8000,
        });
        audio = synthesized.audio;
        this.recordTtsUsage(synthesized);
        if (audio.byteLength > 0 && !synthesized.fallbackUsed) {
          if (this.deps.greetingAudioCache) {
            if (this.deps.greetingAudioCache.size >= 32) {
              const oldest = this.deps.greetingAudioCache.keys().next().value;
              if (oldest) this.deps.greetingAudioCache.delete(oldest);
            }
            this.deps.greetingAudioCache.set(cacheKey, audio);
          }
          await this.deps.store.putCachedGreetingAudio(cacheKey, audio);
        }
      } catch (err) {
        logStructured("error", "tts.greeting_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          error: err instanceof Error ? err.message : String(err),
        });
        this.greetingAudioSent = true;
        this.flushEarlyCallerTurns();
        return;
      }
    }

    const seq = this.turnSeq++;
    const greetingTurnId = crypto.randomUUID();
    const playbackStartMs = this.nowMs();
    const audioDurationMs = Math.max(
      Math.round(mulawDurationSeconds(audio.byteLength) * 1000),
      Math.round((greetingText.length / ESTIMATED_SPEECH_CHARS_PER_SEC) * 1000)
    );
    this.sendMulawAudio(audio, `greeting:${seq}:end`);
    this.greetingAudioSent = true;
    this.greetingPlaybackActive = true;

    await this.deps.store.recordCallTurn({
      id: greetingTurnId,
      callId: this.ctx.callId,
      restaurantId: this.ctx.restaurant.id,
      seq,
      speaker: "agent",
      textRedacted: greetingText,
      startedMs: Math.max(0, startedMs),
      endedMs: Math.max(0, this.nowMs() - this.startedAtMs),
      eotConfidence: null,
      eagerUsed: false,
      interrupted: false,
      heardUntilMs: null,
      responseLatencyMs: Math.max(0, this.nowMs() - this.startedAtMs),
      toolCalls: null,
      createdAt: new Date(this.nowMs()).toISOString(),
    });

    this.history.push({ role: "assistant", content: greetingText });
    this.lastSpokenReply = greetingText;
    this.activeAgentPlayback = {
      turnId: greetingTurnId,
      turnSeq: seq,
      historyIndex: this.history.length - 1,
      fullText: greetingText,
      playbackStartMs,
      totalAudioDurationMs: audioDurationMs,
      bargeInAtMs: null,
    };
    this.flushEarlyCallerTurns();
  }

  /**
   * Step 6: Convert inbound 8 kHz mu-law to linear16 PCM, buffer last 2 s for reconnect replay,
   * and forward to Flux.
   */
  private onInboundMulawAudio(mulawPayload: Uint8Array): void {
    this.metrics.addSttAudioSeconds(mulawDurationSeconds(mulawPayload.byteLength));
    if (this.deps.store.isRecordingEnabled()) {
      this.recordedInboundMulaw.push(new Uint8Array(mulawPayload));
    }
    const pcmBytes = mulawToFluxPcmBytes(mulawPayload, this.deps.config.sttSampleRate);
    this.audioRingBuffer.push(pcmBytes);
    if (this.sttSession) {
      this.sttSession.sendAudio(pcmBytes);
    }
  }

  /**
   * True when a read-back confirmation or a yes/no question is pending so short affirmations like
   * "yeah" / "yes" / "uh-huh" are NEVER suppressed as passive backchannels (I-03).
   */
  private isAwaitingYesNoOrConfirmation(): boolean {
    if (this.orderTools?.isAwaitingReadbackConfirmation()) {
      return true;
    }
    const recentAgentText = (this.activeAgentPlayback?.fullText || this.lastSpokenReply).trim();
    if (!recentAgentText) return false;
    // Check the trailing sentence of the assistant's prompt for a yes/no question
    const sentences = recentAgentText.split(/(?<=[.!?])\s+/).filter(Boolean);
    const tail = sentences[sentences.length - 1] ?? recentAgentText;
    if (!tail.endsWith("?")) return false;
    return YES_NO_QUESTION_REGEX.test(tail);
  }

  /**
   * I-04: When barge-in interrupts a reply whose audio was already queued to Twilio,
   * estimates how much of the reply the caller plausibly heard, updates conversation history
   * to only that prefix, and updates `interrupted=1, heard_until_ms` in D1.
   */
  private applyPlaybackBargeInTruncation(bargeInAtMs: number): void {
    const active = this.activeAgentPlayback;
    if (!active) return;
    active.bargeInAtMs = bargeInAtMs;
    if (active.historyIndex >= 0 && active.historyIndex < this.history.length) {
      const heardMs = Math.max(
        0,
        Math.min(active.totalAudioDurationMs, Math.round(bargeInAtMs - active.playbackStartMs))
      );
      const heardText = estimateHeardText(active.fullText, heardMs, active.totalAudioDurationMs);
      this.history[active.historyIndex] = {
        role: "assistant",
        content: heardText,
      };
      this.lastSpokenReply = heardText;
      if (this.deps.store.markCallTurnInterrupted) {
        void this.deps.store
          .markCallTurnInterrupted(active.turnId, this.ctx.restaurant.id, heardMs)
          .catch(() => {});
      }
      this.activeAgentPlayback = null;
    }
  }

  private playbackElapsedMs(nowMs: number): number {
    const started = this.activeAgentPlayback?.playbackStartMs;
    if (!started) return this.isSpeaking ? BARGE_IN_ECHO_GUARD_MS : 0;
    return Math.max(0, nowMs - started);
  }

  private commitBargeIn(nowMs: number): void {
    this.pendingBargeInStartedAtMs = null;
    const wasSpeaking = this.isSpeaking;
    const wasGenerating = Boolean(this.currentTurnAbort && !this.currentTurnAbort.signal.aborted);
    if (this.pendingCloseDrain?.cancelOnBargeIn) {
      this.resolvePendingCloseDrain(false);
    }
    if (wasSpeaking && this.socket && this.streamSid) {
      this.deps.telephony.clearAudio(this.socket, this.streamSid);
      this.isSpeaking = false;
      this.activePlaybackMarkName = null;
      this.applyPlaybackBargeInTruncation(nowMs);
    }
    if (wasGenerating) {
      this.currentTurnAbort?.abort();
    }
    if (wasSpeaking || wasGenerating) {
      this.metrics.recordBargeIn(!wasSpeaking);
      logStructured("info", "call.barge_in", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        phase: wasSpeaking ? "speaking" : "generating",
      });
    }
  }

  /**
   * Handles Flux STT events including barge-in (`turnStart`), live speech updates (`interim`,
   * `eagerEnd`, `turnResumed`), completed turns (`turnEnd`), and mid-call disconnects (`close`/`error`).
   */
  private onSttEvent(event: SttEvent, session: SttSession): void {
    if (session !== this.sttSession) return;
    if (event.type === "interim" || event.type === "eagerEnd" || event.type === "turnResumed") {
      const now = this.nowMs();
      this.isCallerSpeaking = true;
      this.callerSpeechLastEventMs = now;
      this.lastActivityMs = now;
      this.silencePromptCount = 0;
      if (
        event.type === "interim" &&
        this.isSpeaking &&
        this.pendingBargeInStartedAtMs !== null &&
        event.text &&
        shouldAcceptBargeIn({
          playbackElapsedMs: this.playbackElapsedMs(now),
          text: event.text,
        })
      ) {
        this.commitBargeIn(now);
      }
      return;
    }

    if (event.type === "turnStart") {
      const now = this.nowMs();
      this.isCallerSpeaking = true;
      this.callerSpeechLastEventMs = now;
      this.lastActivityMs = now;
      this.silencePromptCount = 0;

      // I-03: Ignore short passive backchannels ("mm-hm", "uh-huh", "yeah") while the agent is
      // speaking and NOT awaiting a confirmation or yes/no answer — do NOT trigger barge-in.
      if (
        this.isSpeaking &&
        event.text &&
        isBackchannelUtterance(event.text) &&
        !this.isAwaitingYesNoOrConfirmation()
      ) {
        this.callerTurnStartedWhileAgentSpeaking = true;
        this.bargeInSuppressedForBackchannel = true;
        return;
      }

      this.callerTurnStartedWhileAgentSpeaking = this.isSpeaking;
      this.bargeInSuppressedForBackchannel = false;

      if (this.isSpeaking || Boolean(this.currentTurnAbort && !this.currentTurnAbort.signal.aborted)) {
        const playbackElapsedMs = this.playbackElapsedMs(now);
        if (
          this.isSpeaking &&
          !shouldAcceptBargeIn({ playbackElapsedMs, text: event.text })
        ) {
          this.pendingBargeInStartedAtMs = now;
          logStructured("info", "call.barge_in_deferred", {
            restaurantId: this.ctx.restaurant.id,
            callId: this.ctx.callId,
            playback_elapsed_ms: playbackElapsedMs,
            echo_guard_ms: BARGE_IN_ECHO_GUARD_MS,
            text: event.text ?? "",
          });
          return;
        }
      }

      // A "Hello?" while the disclosure is still going out must not clear it or jump ahead of it.
      if (
        event.text &&
        isLoneHello(event.text) &&
        ((this.greetingPlaybackActive && this.recentCallerUtterances.length === 0) ||
          !this.greetingAudioSent)
      ) {
        return;
      }

      if (this.pendingCloseDrain?.cancelOnBargeIn) {
        this.resolvePendingCloseDrain(false);
      }

      const wasSpeaking = this.isSpeaking;
      const wasGenerating = Boolean(this.currentTurnAbort && !this.currentTurnAbort.signal.aborted);

      if (this.replyHoldTimer && !wasSpeaking && !wasGenerating) {
        clearTimeout(this.replyHoldTimer);
        this.replyHoldTimer = null;
        return;
      }

      if (wasSpeaking || wasGenerating) {
        // Step 9 & I-02: Cancel active playback OR pending generation before audio starts playing,
        // keeping the cart completely intact.
        if (wasSpeaking && this.socket && this.streamSid) {
          this.deps.telephony.clearAudio(this.socket, this.streamSid);
          this.isSpeaking = false;
          this.activePlaybackMarkName = null;
          this.applyPlaybackBargeInTruncation(now);
        }
        if (wasGenerating) {
          this.currentTurnAbort?.abort();
        }
        this.metrics.recordBargeIn(!wasSpeaking);

        logStructured("info", "call.barge_in", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          phase: wasSpeaking ? "speaking" : "generating",
        });
      }
      return;
    }

    if (event.type === "turnEnd") {
      const now = this.nowMs();
      this.isCallerSpeaking = false;
      this.lastActivityMs = now;
      this.silencePromptCount = 0;
      const startedWhileSpeaking = this.callerTurnStartedWhileAgentSpeaking;
      const suppressedBackchannel = this.bargeInSuppressedForBackchannel;
      this.callerTurnStartedWhileAgentSpeaking = false;
      this.bargeInSuppressedForBackchannel = false;
      if (this.pendingBargeInStartedAtMs !== null && this.isSpeaking) {
        const elapsed = Math.max(0, now - this.pendingBargeInStartedAtMs);
        if (
          elapsed >= BARGE_IN_ECHO_GUARD_MS &&
          shouldAcceptBargeIn({
            playbackElapsedMs: this.playbackElapsedMs(now),
            text: event.text,
          })
        ) {
          this.commitBargeIn(now);
        } else {
          this.metrics.recordBargeIn(true);
          logStructured("info", "call.false_barge_in", {
            restaurantId: this.ctx.restaurant.id,
            callId: this.ctx.callId,
            reason: "echo_or_short_noise",
            text: event.text,
          });
        }
      }
      this.pendingBargeInStartedAtMs = null;

      let text = event.text.trim();
      if (!text) return;

      if (!this.greetingAudioSent) {
        this.earlyCallerTurns.push({
          text,
          confidence: event.confidence,
          timestampMs: event.timestampMs,
          transcriptConfidence: event.transcriptConfidence,
        });
        return;
      }
      if (
        this.greetingPlaybackActive &&
        isLoneHello(text) &&
        this.recentCallerUtterances.length === 0
      ) {
        return;
      }
      if (isLikelyGreetingEcho(text) || isLikelyAgentEcho(text, this.lastSpokenReply)) {
        logStructured("info", "call.echo_ignored", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          text,
        });
        return;
      }
      this.queueCallerUtterance({
        text,
        confidence: event.confidence,
        timestampMs: event.timestampMs,
        transcriptConfidence: event.transcriptConfidence,
        startedWhileSpeaking,
        suppressedBackchannel,
      });
      return;
    }

    if (event.type === "close" || event.type === "error") {
      this.isCallerSpeaking = false;
      if (this.finalized) return;
      if (this.sttDisconnectHandledFor === session) return;
      this.sttDisconnectHandledFor = session;

      logStructured("warn", "stt.disconnected_mid_call", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        event_type: event.type,
        attempt: this.fluxReconnectAttempts + 1,
      });

      this.pendingTurnPromise = this.pendingTurnPromise
        .then(() => this.handleFluxDisconnect())
        .catch((err) => {
          logStructured("error", "stt.disconnect_handler_error", {
            restaurantId: this.ctx.restaurant.id,
            callId: this.ctx.callId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }

  /**
   * Section 10: Reopen Flux mid-call and replay last 1–2 s of buffered audio;
   * if it fails twice, apologize and transfer.
   */
  private async handleFluxDisconnect(): Promise<void> {
    if (this.finalized) return;

    const previousSession = this.sttSession;
    if (this.unsubscribeStt) {
      this.unsubscribeStt();
      this.unsubscribeStt = null;
    }
    this.sttSession = null;
    if (previousSession) {
      try {
        await previousSession.close();
      } catch {
        // Best-effort close before opening the replacement session.
      }
    }

    if (this.fluxReconnectAttempts < MAX_FLUX_RECONNECT_ATTEMPTS) {
      this.fluxReconnectAttempts++;
      const reopened = await this.openFluxSession(true);
      if (reopened) {
        logStructured("info", "stt.reconnected", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          attempt: this.fluxReconnectAttempts,
          replayed_bytes: this.audioRingBuffer.getByteLength(),
        });
        return;
      }
    }

    // Failed twice -> apologize and transfer
    await this.initiateTransfer(
      "stt_disconnect",
      "Sorry, I'm having trouble hearing you on this line. Let me get someone from the restaurant to help.",
      this.nowMs()
    );
  }

  /**
   * Section 10: Silence watchdog. Never fires while greeting, caller is actively speaking,
   * an LLM/tool turn is in progress, a silence prompt is already synthesizing, or while
   * assistant audio is playing on Twilio. Silence clock starts only after the assistant
   * finishes playing its reply (matching Twilio `:end` mark):
   * - After `silencePromptMs` (default 6 s): "Are you still there?" once
   * - After another `silenceHangupMs` (default 8 s): "I'll let you go. Call back any time." and hang up
   */
  async checkSilenceTimeout(): Promise<"none" | "prompted" | "hung_up"> {
    const now = this.nowMs();
    const callerActivelySpeaking =
      this.isCallerSpeaking && now - this.callerSpeechLastEventMs < MAX_CALLER_SPEAKING_GUARD_MS;

    if (
      this.finalized ||
      !this.streamAuthenticated ||
      this.isGreetingInProgress ||
      this.activeTurnCount > 0 ||
      this.isSpeaking ||
      callerActivelySpeaking ||
      this.isSilencePromptInFlight ||
      now < this.callerHoldUntilMs ||
      this.replyHoldTimer !== null
    ) {
      return "none";
    }

    const elapsedMs = now - this.lastActivityMs;
    if (this.silencePromptCount === 0 && elapsedMs >= this.deps.config.silencePromptMs) {
      this.isSilencePromptInFlight = true;
      this.silencePromptCount = 1;
      this.lastActivityMs = now;
      const abortController = new AbortController();
      this.currentTurnAbort = abortController;
      try {
        await this.speakAgentReply(
          CACHED_LINES.silencePrompt,
          now,
          now,
          abortController.signal
        );
      } finally {
        if (this.currentTurnAbort === abortController) this.currentTurnAbort = null;
        this.isSilencePromptInFlight = false;
      }
      return "prompted";
    }

    if (this.silencePromptCount >= 1 && elapsedMs >= this.deps.config.silenceHangupMs) {
      this.isSilencePromptInFlight = true;
      const abortController = new AbortController();
      this.currentTurnAbort = abortController;
      try {
        const playback = await this.speakAgentReply(
          CACHED_LINES.silenceGoodbye,
          now,
          now,
          abortController.signal
        );
        if (playback.interrupted || abortController.signal.aborted) {
          this.silencePromptCount = 0;
          this.lastActivityMs = this.nowMs();
          return "none";
        }
        if (!this.orderTools?.getConfirmedOrder()) {
          this.outcome = "abandoned";
        }
        const closed = await this.closeSocketAfterAudioDrains("silence_timeout", playback, {
          cancelOnBargeIn: true,
        });
        if (!closed) {
          this.silencePromptCount = 0;
          this.lastActivityMs = this.nowMs();
          return "none";
        }
        await this.finalize("silence_timeout");
      } finally {
        if (this.currentTurnAbort === abortController) this.currentTurnAbort = null;
        this.isSilencePromptInFlight = false;
      }
      return "hung_up";
    }

    return "none";
  }

  async flushPendingTurns(): Promise<void> {
    this.flushReplyHold();
    await this.pendingTurnPromise;
  }

  private resolvePendingCloseDrain(shouldClose: boolean): void {
    const pending = this.pendingCloseDrain;
    if (!pending) return;
    this.pendingCloseDrain = null;
    clearTimeout(pending.timer);
    pending.resolve(shouldClose);
  }

  /**
   * Waits for Twilio Media Streams to finish playing outbound audio (signaled by echoing the
   * final `:end` `mark`, with a fallback timeout around `closeMarkGraceMs` / ~3 s in production)
   * before closing the WebSocket so goodbyes and transfer announcements are never cut off.
   */
  private async closeSocketAfterAudioDrains(
    reason: string,
    playback: SpokenPlaybackInfo,
    options: { cancelOnBargeIn?: boolean } = {}
  ): Promise<boolean> {
    if (this.finalized || !this.socket) return false;
    const cancelOnBargeIn = options.cancelOnBargeIn ?? false;
    if (playback.interrupted && cancelOnBargeIn) return false;

    if (
      playback.lastMarkName &&
      playback.totalAudioBytes > 0 &&
      this.lastMarkName !== playback.lastMarkName
    ) {
      const audioDurationMs = Math.ceil(mulawDurationSeconds(playback.totalAudioBytes) * 1000);
      const waitMs = Math.max(
        this.closeMarkGraceMs,
        audioDurationMs + Math.min(this.closeMarkGraceMs, 1500)
      );

      const shouldClose = await new Promise<boolean>((resolve) => {
        // Clear any stale drain waiter before installing the new one
        this.resolvePendingCloseDrain(false);
        const timer = setTimeout(() => {
          this.resolvePendingCloseDrain(true);
        }, waitMs);
        this.pendingCloseDrain = {
          markName: playback.lastMarkName!,
          cancelOnBargeIn,
          timer,
          resolve,
        };
      });

      if (!shouldClose || this.finalized) {
        return false;
      }
    }

    this.socket?.close(1000, reason);
    return true;
  }

  private async initiateTransfer(
    reason: string,
    spokenLine: string,
    callerEotMs: number
  ): Promise<void> {
    this.outcome = "transfer";
    this.transferReason = reason;
    const playback = await this.speakAgentReply(
      spokenLine,
      callerEotMs,
      this.nowMs(),
      new AbortController().signal
    );
    await this.closeSocketAfterAudioDrains("transfer", playback, { cancelOnBargeIn: false });
  }

  /**
   * Step 7 & 8: Handles a completed caller utterance with policy guards, order tool loop,
   * fast-path read-back confirmation, LLM retry/fallback, and TTS playback.
   */
  private async handleCallerTurn(
    rawText: string,
    confidence: number,
    callerEotMs: number,
    transcriptConfidence?: number
  ): Promise<void> {
    if (this.finalized) return;

    const abortController = new AbortController();
    this.currentTurnAbort = abortController;
    try {
      await this.runCallerTurn(
        rawText,
        confidence,
        callerEotMs,
        transcriptConfidence,
        abortController
      );
    } finally {
      if (this.pendingCallerTurnWrite) {
        const pendingWrite = this.pendingCallerTurnWrite;
        this.pendingCallerTurnWrite = null;
        await pendingWrite;
      }
      if (this.currentTurnAbort === abortController) {
        this.currentTurnAbort = null;
      }
    }
  }

  private async flushPendingCallerTurnWrite(): Promise<void> {
    if (this.pendingCallerTurnWrite) {
      const pendingWrite = this.pendingCallerTurnWrite;
      this.pendingCallerTurnWrite = null;
      await pendingWrite;
    }
  }

  private hasStrongMenuItemMatch(text: string): boolean {
    if (!this.activeMenu) return false;
    const matches = searchMenu(this.activeMenu.menu, text, 1);
    return matches.length > 0 && matches[0]!.score >= 35;
  }

  /**
   * Fix 1, 2f, 2l & Follow-up 3: Prevents hallucinated `add_item` calls (including picking an
   * item the assistant merely listed among multiple options). Returns true ONLY when:
   * - the requested item matches a pending item's missing modifier/side option (Fix 2l),
   * - the item is already in the cart or currently pending,
   * - the assistant offered ONLY this single item in its last reply and the caller affirmed it
   *   ("yes", "that one", "let's try that") (Fix 2f), OR
   * - the caller named it or referenced a distinctive word of it (e.g. "the BBQ one"), OR
   * - the utterance is a unique high-confidence STT near-miss of the requested item.
   */
  private evaluateAddItemMention(
    args: Record<string, unknown>,
    currentCallerText: string
  ): { allowed: boolean; suggestionName?: string; suggestionId?: string } {
    if (!this.activeMenu) return { allowed: true };
    const rawItem = typeof args["item"] === "string" ? args["item"].trim() : "";
    if (!rawItem) return { allowed: true };

    // Fix 2l: Allow a side/modifier choice (e.g. "Crispy Onion Rings") when a pending item is awaiting it
    if (this.orderTools?.matchPendingMissingOption(rawItem)) {
      return { allowed: true };
    }

    const resolved = resolveMenuItem(this.activeMenu.menu, rawItem);
    if (resolved.kind !== "matched") return { allowed: true }; // let normal ITEM_NOT_FOUND / ITEM_AMBIGUOUS handle it
    const item = resolved.item;

    // 1. Already in cart, currently pending choice, or in the queued-items list
    const cart = this.orderTools?.getCart();
    if (cart?.items.some((l) => l.itemRef === item.id)) return { allowed: true };
    if (this.orderTools?.getPendingItemSelection()?.itemId === item.id) return { allowed: true };
    if (this.orderTools?.isItemQueued(item.id)) return { allowed: true };

    // 2. Fix 2f & Follow-up 3: If the assistant offered a SINGLE item in its last reply and the
    //    caller affirmed it ("yes", "sure", "that one"), allow it. Merely listing multiple items
    //    never makes an item chosen on its own.
    const lastReplyNorm = normalizeMenuQuerySynonyms(this.lastSpokenReply);
    if (lastReplyNorm && isAffirmativeOfferAcceptance(currentCallerText)) {
      const itemsInLastReply = this.activeMenu.menu.items.filter((m) => {
        const mName = normalizeMenuQuerySynonyms(m.name);
        return mName.length >= 4 && lastReplyNorm.includes(mName);
      });
      if (itemsInLastReply.length === 1 && itemsInLastReply[0]!.id === item.id) {
        return { allowed: true };
      }
    }

    // 3. Check caller utterances for explicit item name, non-generic nickname, or distinctive token
    //    (e.g. "the BBQ one", "Double Smash", "margherita pizza", "wings")
    const combinedCallerText = normalizeMenuQuerySynonyms(this.recentCallerUtterances.join(" "));
    if (!combinedCallerText.trim()) return { allowed: false };

    const itemNameNorm = normalizeMenuQuerySynonyms(item.name);
    const rawNorm = normalizeMenuQuerySynonyms(rawItem);
    if (callerExplicitlyNamedItem(combinedCallerText, item) || callerExplicitlyNamedItem(currentCallerText, item)) {
      return { allowed: true };
    }
    if (combinedCallerText.includes(itemNameNorm)) {
      return { allowed: true };
    }
    if (
      rawNorm.length >= 4 &&
      !GENERIC_CATEGORY_ONLY_WORDS.has(rawNorm) &&
      !isNonDistinctiveItemWord(rawNorm) &&
      combinedCallerText.includes(rawNorm)
    ) {
      return { allowed: true };
    }
    if (
      item.spokenNicknames.some((nick) => {
        const nNorm = normalizeMenuQuerySynonyms(nick);
        if (nNorm.length < 3) return false;
        const nTokens = nNorm.split(" ").filter(Boolean);
        if (nTokens.every((t) => GENERIC_CATEGORY_ONLY_WORDS.has(t) || isNonDistinctiveItemWord(t))) {
          return false;
        }
        return combinedCallerText.includes(nNorm);
      })
    ) {
      return { allowed: true };
    }

    const callerWords = new Set(
      combinedCallerText
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3)
        .flatMap((w) => (w.endsWith("s") && w.length > 3 ? [w, w.slice(0, -1)] : [w]))
    );
    const distinctiveTokens = itemNameNorm
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !GENERIC_CATEGORY_ONLY_WORDS.has(w) && !isNonDistinctiveItemWord(w))
      .map((w) => (w.endsWith("s") && w.length > 3 ? w.slice(0, -1) : w));
    if (distinctiveTokens.some((tok) => callerWords.has(tok))) {
      return { allowed: true };
    }

    // 4. Close STT mishearing: strong token overlap plus a near-miss token
    //    ("double slice burger" vs the requested item) can uniquely identify the dish.
    const sttUtterance = [currentCallerText, combinedCallerText].filter(Boolean).join(" ");
    const sttMatch = classifyUnmentionedItemSttMatch(
      this.activeMenu.menu,
      sttUtterance,
      item,
      this.discussedItemIds
    );
    if (sttMatch.accept) {
      return { allowed: true };
    }
    if (sttMatch.suggestion) {
      return {
        allowed: false,
        suggestionName: sttMatch.suggestion.name,
        suggestionId: sttMatch.suggestion.id,
      };
    }

    return { allowed: false };
  }

  private formatCategoryListReply(
    categoryName: string,
    allItems: Array<{ id: string; name: string }>,
    prefix = ""
  ): string {
    if (allItems.length <= 4) {
      this.pendingCategoryMoreItems = null;
      this.rememberDiscussedItemIds(allItems.map((i) => i.id));
      return `${prefix}Sure thing! For ${categoryName.toLowerCase()}, we have the ${joinNaturalOrList(allItems.map((i) => i.name))} — which one sounds good?`;
    }
    const shown = allItems.slice(0, 4);
    const rest = allItems.slice(4);
    this.pendingCategoryMoreItems = { categoryName, items: rest };
    this.rememberDiscussedItemIds(shown.map((i) => i.id));
    return `${prefix}Sure thing! A few favorites for ${categoryName.toLowerCase()} are the ${joinNaturalOrList(shown.map((i) => i.name))} — which one sounds good, or want to hear the rest?`;
  }

  private buildSmallTalkReply(kind: SmallTalkKind, isPostConfirm: boolean): string {
    if (isPostConfirm) {
      switch (kind) {
        case "how_are_you":
          return this.pickVariedLine([
            "I'm doing great, thanks for asking! Enjoy your meal, and let me know if you need anything else.",
            "Doing wonderfully, thanks! Anything else I can help you with today?",
          ]);
        case "weather":
          return "Hope it's treating you well! Let me know if there's anything else I can help with.";
        case "compliment":
          return "Aww, thank you so much! Let me know if there's anything else I can help with.";
        case "joke":
          return this.pickVariedLine([
            "Why did the burger go to the gym? To get better buns! Let me know if you need anything else.",
            "What do you call a fake noodle? An impasta! Anything else I can help you with today?",
            "Why don't eggs tell jokes? They'd crack each other up! Let me know if there's anything else I can help with.",
          ]);
        case "greeting":
        case "reciprocation":
          return "Hey there! Is there anything else I can help with for your order?";
      }
    }

    const turnIndex = this.smallTalkTurns;
    switch (kind) {
      case "greeting":
        return this.pickVariedLine([
          "Hi there! What can I get started for you?",
          "Hey there! I'm right here — what can I get started for you today?",
          "Hello! What can I get for you today?",
        ]);
        case "how_are_you":
        if (turnIndex === 0) {
          return this.pickVariedLine([
            "I'm doing great, thanks for asking! How about you?",
            "Doing great today, thanks for asking! How's your day going?",
            "I'm good, thanks for asking! How are you doing?",
            "Pretty good, thanks! How's your day going?",
          ]);
        }
        return this.pickVariedLine([
          "Doing well, thanks! Whenever you're ready, what can I get started for you?",
          "I'm doing great! What can I get started for your order today?",
        ]);
      case "weather":
        if (turnIndex === 0) {
          return "Hope it's treating you well! What can I get started for you today?";
        }
        return "Hope it's treating you well! Whenever you're ready, what can I get started for you?";
      case "reciprocation":
        if (turnIndex <= 1) {
          return this.pickVariedLine([
            "Glad to hear it! What can I get started for you?",
            "Awesome to hear! What sounds good to you today?",
          ]);
        }
        return "So glad to hear it! Whenever you're ready, what can I get started for your order?";
      case "compliment":
        return this.pickVariedLine([
          "Aww, thanks so much! What can I get started for you?",
          "That's so kind of you to say! What can I get started for you today?",
        ]);
      case "joke":
        return this.pickVariedLine([
          "Why did the burger go to the gym? To get better buns! What can I get started for you?",
          "What do you call a fake noodle? An impasta! What sounds good to you today?",
          "Why don't eggs tell jokes? They'd crack each other up! What can I get started for you?",
        ]);
    }
  }

  private buildLeadingSmallTalkPrefix(text: string): string {
    const prefixKind = extractLeadingSmallTalkPrefix(text);
    if (prefixKind === "how_are_you") {
      return this.pickVariedLine([
        "Doing great, thanks for asking! ",
        "I'm doing great, thanks! ",
      ]);
    }
    if (prefixKind === "greeting") {
      return this.pickVariedLine(["Hi there! ", "Hey there! "]);
    }
    return "";
  }

  private async runCallerTurn(
    rawText: string,
    confidence: number,
    callerEotMs: number,
    transcriptConfidence: number | undefined,
    abortController: AbortController
  ): Promise<void> {
    const hasCardDigits = containsCardLikeDigits(rawText);
    const redactedText = redactCardNumbers(rawText);
    const callerSeq = this.turnSeq++;
    const now = this.nowMs();

    this.recentCallerUtterances.push(redactedText);
    while (this.recentCallerUtterances.length > 6) {
      this.recentCallerUtterances.shift();
    }

    const turnStartedMs = Math.max(0, callerEotMs - this.startedAtMs);
    const turnEndedMs = Math.max(turnStartedMs, now - this.startedAtMs);

    // Issue 6 (latency): start persisting the caller turn in D1 concurrently instead of blocking
    // fast-paths and LLM startup on a D1 write RTT; flushed before agent turn persistence.
    const priorWrite = this.pendingCallerTurnWrite;
    const callerTurnRecord = {
      id: crypto.randomUUID(),
      callId: this.ctx.callId,
      restaurantId: this.ctx.restaurant.id,
      seq: callerSeq,
      speaker: "caller" as const,
      textRedacted: redactedText,
      startedMs: turnStartedMs,
      endedMs: turnEndedMs,
      eotConfidence: confidence,
      eagerUsed: false,
      interrupted: false,
      heardUntilMs: null,
      responseLatencyMs: null,
      toolCalls: null,
      createdAt: new Date(now).toISOString(),
    };
    this.pendingCallerTurnWrite = (async () => {
      if (priorWrite) await priorWrite;
      try {
        await this.deps.store.recordCallTurn(callerTurnRecord);
      } catch (err) {
        logStructured("warn", "store.caller_turn_write_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          seq: callerSeq,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    const recordAndSpeakSimpleReply = async (
      line: string,
      toolCalls?: Array<Record<string, unknown>>
    ): Promise<SpokenPlaybackInfo> => {
      const playback = await this.speakAgentReply(
        line,
        callerEotMs,
        now,
        abortController.signal,
        toolCalls
      );
      if (!playback.interrupted || playback.heardText.length > 0) {
        this.history.push({ role: "user", content: redactedText });
        const spokenForHistory = playback.interrupted ? playback.heardText : line;
        this.history.push({ role: "assistant", content: spokenForHistory });
        this.lastSpokenReply = spokenForHistory;
        if (this.activeAgentPlayback && this.activeAgentPlayback.turnId === playback.turnId) {
          this.activeAgentPlayback.historyIndex = this.history.length - 1;
        }
      }
      return playback;
    };

    if (isCallerHoldRequest(redactedText)) {
      this.callerHoldUntilMs = this.nowMs() + 20_000;
      const line = this.pickVariedLine([
        "Sure, take your time.",
        "No rush, I'll be right here.",
        "Of course, just let me know when you're ready.",
      ]);
      await recordAndSpeakSimpleReply(line);
      return;
    }
    if (this.unheardReplyText && shouldReplayUnheardReply(redactedText)) {
      const replay = this.unheardReplyText;
      this.unheardReplyText = null;
      await recordAndSpeakSimpleReply(replay);
      return;
    }
    this.unheardReplyText = null;

    // Policy fast-path 1: Card number spoken (Section 9 & 10, S14)
    if (hasCardDigits) {
      const refusal =
        "Please don't share your card number over the phone. All orders are pay at pickup, so I haven't saved those digits. How else can I help?";
      await this.speakAgentReply(refusal, callerEotMs, now, abortController.signal);
      return;
    }

    // Policy fast-path 2: Caller asks for a human / manager (Section 9 & 10, S8)
    if (HUMAN_TRANSFER_REGEX.test(redactedText)) {
      await this.initiateTransfer(
        "caller_requested_human",
        CACHED_LINES.transferring,
        callerEotMs
      );
      return;
    }

    // Policy fast-path 3: Severe allergy / anaphylaxis / safety guarantee (Section 9, S7)
    if (SEVERE_ALLERGY_REGEX.test(redactedText)) {
      await this.initiateTransfer(
        "severe_allergy",
        "Because this is a severe allergy, I want to make sure you speak directly with our restaurant staff so they can confirm everything safely. Let me transfer you right now.",
        callerEotMs
      );
      return;
    }

    // Policy fast-path 4: Prank or abuse (Section 10: one polite warning, then end call)
    if (ABUSE_REGEX.test(redactedText)) {
      this.abuseWarnings++;
      if (this.abuseWarnings === 1) {
        await this.speakAgentReply(
          "I'm here to help with menu questions and pickup orders, so please keep it polite. How can I help with your order?",
          callerEotMs,
          now,
          abortController.signal
        );
        return;
      }
      this.outcome = "abandoned";
      const abusePlayback = await this.speakAgentReply(
        "I'm going to end this call now. Feel free to call back when you're ready to order. Goodbye.",
        callerEotMs,
        now,
        abortController.signal
      );
      await this.closeSocketAfterAudioDrains("abuse", abusePlayback, { cancelOnBargeIn: false });
      return;
    }

    // Policy fast-path 5 (I-10): Noisy line / low recognition quality ONLY — never use Flux
    // `end_of_turn_confidence`, which drops naturally when a caller pauses or hits eot_timeout_ms.
    if (
      transcriptConfidence !== undefined &&
      transcriptConfidence < this.deps.config.lowConfidenceThreshold
    ) {
      this.consecutiveLowConfidence++;
      if (this.consecutiveLowConfidence >= 2) {
        await this.initiateTransfer(
          "repeated_misunderstanding",
          "I'm still having trouble hearing you clearly on this line. Let me get someone from the restaurant to take care of you.",
          callerEotMs
        );
        return;
      }
      await this.speakAgentReply(
        "Sorry, it's a little noisy on the line. Could you repeat that one more time?",
        callerEotMs,
        now,
        abortController.signal
      );
      return;
    }
    this.consecutiveLowConfidence = 0;

    // Conversation fast-path A (Fix 4): Short cut-off fragment like "Can you", "I want to", "Let me"
    // gets a quick natural prompt with zero LLM rounds.
    if (isShortCutoffFragment(redactedText)) {
      const prompt = this.pickVariedLine([
        "Sorry, I didn't catch that. Go ahead.",
        "Go ahead, I'm listening.",
        "Sorry, you cut out there. Go ahead.",
      ]);
      await recordAndSpeakSimpleReply(prompt);
      return;
    }

    // Fast-path in code (Section 8.2): Clear affirmative right after read-back confirms without an LLM round-trip!
    if (
      this.orderTools &&
      this.orderTools.isAwaitingReadbackConfirmation() &&
      isAffirmativeReadbackReply(redactedText)
    ) {
      this.smallTalkTurns = 0;
      try {
        const confirmRes = await this.orderTools.execute(
          {
            id: "fast-confirm",
            name: "confirm_order",
            arguments: { caller_confirmed: true },
          },
          { turnId: callerSeq }
        );
        if (confirmRes.ok) {
          this.outcome = "order";
          const line =
            confirmRes.mandatorySpokenText ??
            String(confirmRes.data["message"] ?? "Your order is confirmed.");
          await recordAndSpeakSimpleReply(line, [
            { name: "confirm_order", arguments: { caller_confirmed: true }, ok: true },
          ]);
          return;
        }
      } catch (err) {
        logStructured("error", "tool.execution_error", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          tool: "confirm_order",
          path: "fast_path",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Conversation fast-path B (Fix 5, 2i & Section 1 post-confirm small talk):
    // After an order is confirmed, answer small talk warmly, treat "No. Thank you." as a goodbye
    // and end the call, and handle "That sounds good" / "Thanks" without repeating the order number.
    if (this.orderTools?.getConfirmedOrder() && ORDER_NUMBER_QUESTION_REGEX.test(redactedText)) {
      const orderNumber = this.orderTools.getConfirmedOrder()!.orderNumber;
      await recordAndSpeakSimpleReply(`Your order number is ${orderNumber}.`);
      return;
    }

    if (
      this.orderTools?.getConfirmedOrder() &&
      !ORDER_NUMBER_QUESTION_REGEX.test(redactedText) &&
      !CALLER_MENU_QUESTION_REGEX.test(redactedText) &&
      !this.hasStrongMenuItemMatch(redactedText)
    ) {
      const postConfirmSmallTalk = classifySmallTalk(redactedText, { allowReciprocation: false });
      if (postConfirmSmallTalk) {
        const reply = this.buildSmallTalkReply(postConfirmSmallTalk, true);
        this.smallTalkTurns++;
        await recordAndSpeakSimpleReply(reply);
        return;
      }
      const words = redactedText.split(/\s+/).filter(Boolean);
      if (
        isPostConfirmDone(redactedText) &&
        words.length <= 14 &&
        !this.isCallerSpeaking &&
        !isLikelyAgentEcho(redactedText, this.lastSpokenReply)
      ) {
        const goodbye = this.pickVariedLine([
          `Thanks so much for calling ${this.ctx.restaurant.name}! Have a great day.`,
          `You're all set — thanks for calling ${this.ctx.restaurant.name}, and have a great day!`,
        ]);
        const playback = await recordAndSpeakSimpleReply(goodbye);
        await this.closeSocketAfterAudioDrains("end_call", playback, { cancelOnBargeIn: true });
        return;
      }
      if (POST_CONFIRM_CLOSING_ACK_REGEX.test(redactedText) && words.length <= 8) {
        const ack = this.pickVariedLine([
          "Glad to hear it! Anything else I can help with?",
          "You're welcome! Anything else I can help with?",
          "Sounds great — anything else I can help with?",
        ]);
        await recordAndSpeakSimpleReply(ack);
        return;
      }
    }

    // Conversation fast-path S (Section 1 & Fix 2a): Pure small talk (greetings, "how are you",
    // weather, compliments, jokes, or reply to "How about you?") answered warmly in 1 short sentence
    // with zero tool calls and zero LLM latency (bypassed if recovering from an LLM outage).
    const askedHowAboutYou =
      this.smallTalkTurns > 0 || /\b(how\s+about\s+you|how'?s\s+your\s+day)\b/i.test(this.lastSpokenReply);
    const askedForNameNow = /\bname\b/i.test(this.lastSpokenReply);
    const pendingForSmallTalk = this.orderTools?.getPendingItemSelection();
    const cartActiveForSmallTalk =
      Boolean(pendingForSmallTalk) ||
      (this.orderTools?.getCart().items.length ?? 0) > 0 ||
      (this.orderTools?.getQueuedItemRequests().length ?? 0) > 0;
    if (
      this.consecutiveLlmFailureTurns === 0 &&
      !this.orderTools?.isAwaitingReadbackConfirmation() &&
      !askedForNameNow &&
      !CALLER_MENU_QUESTION_REGEX.test(redactedText) &&
      !this.hasStrongMenuItemMatch(redactedText)
    ) {
      const smallTalkKind = classifySmallTalk(redactedText, {
        allowReciprocation: askedHowAboutYou,
      });
      const inGreetingWindow =
        this.greetingPlaybackActive ||
        (this.greetingEndedAtMs > 0 && this.nowMs() - this.greetingEndedAtMs < 2000);
      if (
        inGreetingWindow &&
        (isLikelyGreetingEcho(redactedText) ||
          (smallTalkKind === "how_are_you" && !SMALL_TALK_HOW_ARE_YOU_REGEX.test(redactedText)))
      ) {
        const reply = this.buildSmallTalkReply("greeting", false);
        this.smallTalkTurns++;
        await recordAndSpeakSimpleReply(reply);
        return;
      } else if (smallTalkKind && !(smallTalkKind === "weather" && cartActiveForSmallTalk)) {
        const pendingNow = this.orderTools?.getPendingItemSelection();
        const midOrder =
          Boolean(pendingNow) ||
          (this.orderTools?.getCart().items.length ?? 0) > 0 ||
          (this.orderTools?.getQueuedItemRequests().length ?? 0) > 0;
        if (smallTalkKind === "greeting" && midOrder) {
          const nudge = pendingNow
            ? `I'm right here. ${pendingNow.missingReason}`
            : "I'm right here. What else can I get for you?";
          await recordAndSpeakSimpleReply(nudge);
          return;
        }
        const reply = this.buildSmallTalkReply(smallTalkKind, false);
        this.smallTalkTurns++;
        await recordAndSpeakSimpleReply(reply);
        return;
      }
    }

    // Any non-small-talk turn resets the consecutive small-talk counter.
    this.smallTalkTurns = 0;

    // Issue 2 & Issue 6 (0-LLM fast-path): "What's my order?" always gets a read-back of the
    // current cart (including any pending or queued item), with any open required choice question
    // following AFTER the read-back.
    if (
      this.orderTools &&
      RECENT_ORDER_REFERENCE_REGEX.test(redactedText) &&
      !this.orderTools.getConfirmedOrder()
    ) {
      await this.orderTools.loadRecentCallerOrders();
      const lookup = await this.orderTools.execute(
        { id: `recent-${callerSeq}`, name: "lookup_recent_orders", arguments: {} },
        { turnId: callerSeq, callerText: redactedText }
      );
      await recordAndSpeakSimpleReply(
        lookup.mandatorySpokenText ?? String(lookup.data["message"] ?? ""),
        [{ name: "lookup_recent_orders", arguments: {}, ok: lookup.ok, data: lookup.data }]
      );
      return;
    }

    if (
      this.orderTools &&
      ORDER_SUMMARY_QUESTION_REGEX.test(redactedText) &&
      !ORDER_NUMBER_QUESTION_REGEX.test(redactedText)
    ) {
      const summary = this.orderTools.buildCurrentOrderSummary();
      await recordAndSpeakSimpleReply(summary, [
        { name: "get_cart", arguments: {}, ok: true, data: { spokenSummary: summary } },
      ]);
      return;
    }

    // Follow-up 5: If we previously offered "want to hear the rest?" for a category and the caller
    // says yes / "hear the rest", list the remaining available items in that category.
    if (
      this.pendingCategoryMoreItems &&
      !this.orderTools?.isAwaitingReadbackConfirmation() &&
      !this.orderTools?.getConfirmedOrder() &&
      !this.orderTools?.getPendingItemSelection() &&
      (isAffirmativeOfferAcceptance(redactedText) ||
        /\b(hear\s+the\s+rest|the\s+rest|what\s+else|more)\b/i.test(redactedText))
    ) {
      const more = this.pendingCategoryMoreItems;
      this.pendingCategoryMoreItems = null;
      this.rememberDiscussedItemIds(more.items.map((i) => i.id));
      const restReply = `The rest of our ${more.categoryName.toLowerCase()} are the ${joinNaturalOrList(more.items.map((i) => i.name))} — do any of those sound good?`;
      await recordAndSpeakSimpleReply(restReply);
      return;
    }
    this.pendingCategoryMoreItems = null;

    // Pending-item preservation (Fix 2c, Follow-up 2, and Dec 11 pending-queue brief):
    // NEVER drop a pending item (cook temperature, side, size, sauce, dressing, etc.) unless the
    // caller explicitly rejects it ("never mind the burger", "cancel that", "I don't want the burger")
    // or clearly asks to swap it ("actually, make it the BBQ burger instead").
    const activePending = this.orderTools?.getPendingItemSelection();
    let pendingClearedByRejectionOrSwap = false;
    let recordedPendingNoteText: string | null = null;
    if (activePending && this.orderTools) {
      const matchedChoices = this.orderTools.matchPendingMissingChoices(redactedText);
      const matchesPendingChoice = Boolean(matchedChoices);
      const otherDishes = this.activeMenu
        ? extractOtherDishesFromUtterance(
            redactedText,
            this.activeMenu.menu,
            activePending.itemId,
            matchedChoices?.matchedTexts ?? []
          )
        : [];
      const isExplicitRejection =
        isExplicitPendingRejection(redactedText, activePending, this.activeMenu?.menu) &&
        (!matchesPendingChoice || otherDishes.length > 0);
      const isSwap =
        PENDING_SWAP_REGEX.test(redactedText) &&
        (otherDishes.length > 0 || !matchesPendingChoice);

      if (isExplicitRejection || isSwap) {
        const droppedName = activePending.itemName;
        this.orderTools.clearPendingItemSelection();
        pendingClearedByRejectionOrSwap = true;
        if (isExplicitRejection && /\b(all|everything)\b/i.test(redactedText)) {
          this.orderTools.clearQueuedItemRequests();
        }

        // Pure rejection with no replacement dish named (e.g. "Never mind the burger", "Cancel that"):
        // promote any queued dish immediately or confirm the drop warmly with 0 LLM rounds.
        const hasGenericReplacement =
          this.activeMenu !== null &&
          extractGenericCategoryOrderCandidates(redactedText, this.activeMenu.menu) !== null;
        if (isExplicitRejection && !isSwap && otherDishes.length === 0 && !hasGenericReplacement) {
          const drained = this.orderTools.drainQueuedItems(`reject-${callerSeq}`);
          let dropReply: string;
          if (drained.addedItems.length > 0 && drained.nextPending) {
            const addedStr = joinNaturalAndList(
              drained.addedItems.map((i) => formatSpokenCartLine(i))
            );
            dropReply = `No problem, I took the ${droppedName} off and added ${addedStr}. Now for the ${drained.nextPending.itemName} — ${lcFirst(drained.nextPending.missingReason)}`;
          } else if (drained.nextPending) {
            dropReply = `No problem, I'll leave off the ${droppedName}. Now for the ${drained.nextPending.itemName} — ${lcFirst(drained.nextPending.missingReason)}`;
          } else if (drained.addedItems.length > 0) {
            const addedStr = joinNaturalAndList(
              drained.addedItems.map((i) => formatSpokenCartLine(i))
            );
            dropReply = `No problem, I dropped the ${droppedName} and added ${addedStr}. Anything else for you?`;
          } else {
            dropReply = this.pickVariedLine([
              `No problem, I'll leave off the ${droppedName}. What else can I get started for you?`,
              `Got it, I dropped the ${droppedName}. What else sounds good?`,
              `Sure thing, took the ${droppedName} off. What would you like instead?`,
            ]);
          }
          await recordAndSpeakSimpleReply(dropReply);
          return;
        }
      } else if (otherDishes.length === 0) {
        // Ingredient/topping note on the pending item (e.g. "skip the onions", "drop the pickles",
        // "no cheese", or "Medium, skip the onions"): keep the pending item and record the note.
        const modNotes = extractPendingModificationNotes(
          redactedText,
          activePending,
          this.activeMenu?.menu
        );
        if (modNotes.length > 0) {
          for (const notePhrase of modNotes) {
            this.orderTools.addNoteToPendingItem(notePhrase, redactedText);
          }
          recordedPendingNoteText = modNotes.join(", ");
        }
      }
    }

    // Fix 2k: When a pending item is awaiting a required choice (e.g. Choice of Side on a burger)
    // and the caller asks for the options ("Could you add one of the option on the sides"),
    // list ONLY the pending item's options briefly instead of standalone Sides.
    const currentPending = this.orderTools?.getPendingItemSelection();
    if (
      currentPending &&
      currentPending.missingOptions &&
      currentPending.missingOptions.length > 0 &&
      ASKING_PENDING_OPTIONS_REGEX.test(redactedText) &&
      !this.orderTools?.matchPendingMissingOption(redactedText)
    ) {
      const grpLower = (currentPending.missingGroupName ?? "options").toLowerCase();
      const label = grpLower.includes("side")
        ? "side"
        : grpLower.includes("cook temp")
          ? "cook temperature"
          : grpLower;
      const optionsReply = `For the ${label} with the ${currentPending.itemName}, we have ${joinNaturalOrList(currentPending.missingOptions)}. Which one sounds good?`;
      await recordAndSpeakSimpleReply(optionsReply);
      return;
    }

    // Fix 2e & Follow-up 5: If the assistant just offered a menu category (e.g. "Can I interest you
    // in one of our other burgers?") and the caller replies affirmatively ("Yes. Please."), list
    // all available items if <= 4, or say "A few favorites are ..." and offer the rest.
    if (
      this.activeMenu &&
      !this.orderTools?.isAwaitingReadbackConfirmation() &&
      !this.orderTools?.getConfirmedOrder() &&
      !this.orderTools?.getPendingItemSelection() &&
      isAffirmativeReadbackReply(redactedText)
    ) {
      const offered = detectOfferedCategoryInAssistantReply(
        this.lastSpokenReply,
        this.activeMenu.menu
      );
      if (offered) {
        const listReply = this.formatCategoryListReply(offered.categoryName, offered.items);
        await recordAndSpeakSimpleReply(listReply);
        return;
      }
    }

    // Fix 2b & Follow-up 5: Generic single-category order request (e.g. "I want to order a burger.")
    // must ask which option the caller wants instead of silently picking one, without implying a
    // partial list is complete.
    if (
      this.activeMenu &&
      !this.orderTools?.getPendingItemSelection() &&
      !CALLER_MENU_QUESTION_REGEX.test(redactedText)
    ) {
      const genericCategory = extractGenericCategoryOrderCandidates(
        redactedText,
        this.activeMenu.menu
      );
      if (genericCategory) {
        const prefix = this.buildLeadingSmallTalkPrefix(redactedText);
        const firstItemCatId = this.activeMenu.menu.items.find(
          (i) => i.id === genericCategory.candidates[0]?.id
        )?.categoryId;
        const catName =
          this.activeMenu.menu.categories.find((c) => c.id === firstItemCatId)?.name ??
          genericCategory.categoryWord;
        const prompt = this.formatCategoryListReply(catName, genericCategory.candidates, prefix);
        await recordAndSpeakSimpleReply(prompt);
        return;
      }
    }

    // Conversation fast-path C (Fix 1): When the caller says they want to place a pickup order or
    // says they know what they want (without naming a menu item yet), ask what they'd like to order —
    // never offer to read the menu unprompted and never invent an unmentioned item.
    if (
      this.orderTools &&
      this.orderTools.getCart().items.length === 0 &&
      !this.orderTools.getPendingItemSelection() &&
      !CALLER_MENU_QUESTION_REGEX.test(redactedText) &&
      !this.hasStrongMenuItemMatch(redactedText) &&
      (PICKUP_ORDER_INTENT_REGEX.test(redactedText) || KNOW_WHAT_I_WANT_REGEX.test(redactedText))
    ) {
      const prefix = this.buildLeadingSmallTalkPrefix(redactedText);
      const opener = this.pickVariedLine([
        "Sure thing, what would you like to order?",
        "Go right ahead, what can I get started for you?",
        "Of course, what would you like to order today?",
      ]);
      await recordAndSpeakSimpleReply(`${prefix}${opener}`);
      return;
    }

    // Caller is done adding. Ask only for the missing checkout detail instead of another menu list.
    if (
      this.orderTools &&
      !this.orderTools.getConfirmedOrder() &&
      !this.orderTools.getPendingItemSelection() &&
      this.orderTools.getQueuedItemRequests().length === 0 &&
      /\b(that'?ll be all|that will be all|that'?s (?:all|everything|it)|that is all|that was everything|nothing else|i'?m done|that would be all|that completes|that would complete)\b/i.test(
        redactedText
      )
    ) {
      const state = this.orderTools.getCheckoutState(this.nowMs());
      if (state === "needs_name") {
        await recordAndSpeakSimpleReply(this.orderTools.askForName());
        return;
      }
      if (state === "needs_pickup_time") {
        await recordAndSpeakSimpleReply(this.orderTools.getMissingCheckoutDetailPrompt(this.nowMs()).message);
        return;
      }
      if (state === "needs_readback") {
        const rb = await this.orderTools.execute(
          { id: `done-rb-${callerSeq}`, name: "read_back", arguments: {} },
          { turnId: callerSeq, callerText: redactedText, recentCallerText: this.recentCallerUtterances.join(" ") }
        );
        const line = rb.mandatorySpokenText ?? String(rb.data["message"] ?? "");
        if (line) {
          await recordAndSpeakSimpleReply(line, [{ name: "read_back", ok: rb.ok, data: rb.data }]);
          return;
        }
      }
    }

    // Name capture: never answer a fragment or a bad guess with a menu list.
    const nameCaptureBypass =
      CALLER_MENU_QUESTION_REGEX.test(redactedText) ||
      /\b(add|remove|change|switch|total|price|cost|how\s+much)\b/i.test(redactedText) ||
      this.hasStrongMenuItemMatch(redactedText);
    if (
      this.orderTools &&
      this.isAwaitingSpokenName() &&
      !isExplicitCancelOrHangup(redactedText) &&
      !HUMAN_TRANSFER_REGEX.test(redactedText) &&
      !nameCaptureBypass
    ) {
      const nameReply = await this.handleNameCaptureTurn(redactedText, callerSeq);
      await recordAndSpeakSimpleReply(nameReply.line, nameReply.toolLog);
      return;
    }

    // Broad category questions are answered from the menu in code, so the caller hears every item
    // without a second model round and without items from another category.
    if (this.activeMenu && !this.orderTools?.getPendingItemSelection()) {
      const listed = detectBroadCategoryListQuestion(this.activeMenu.menu, redactedText);
      if (listed) {
        const names = listed.items.map((i) => i.name);
        this.rememberDiscussedItemIds(listed.items.map((i) => i.id));
        const listReply =
          names.length <= 10
            ? `Sure thing! For ${listed.categoryName.toLowerCase()}, we have the ${joinNaturalOrList(names)}. Which one sounds good?`
            : `Sure thing! For ${listed.categoryName.toLowerCase()}, we have the ${joinNaturalOrList(names.slice(0, 8))}, and ${names.length - 8} more. Which one sounds good?`;
        await recordAndSpeakSimpleReply(listReply);
        return;
      }
    }

    // A pack size we don't sell has to be described as the item we actually have.
    if (this.activeMenu && /\b(?:two|2)\s*-?\s*lit(?:er|re)s?\b/i.test(redactedText)) {
      const hits = searchMenu(this.activeMenu.menu, redactedText, 3);
      const top = hits[0];
      if (top) {
        const caveat = packSizeCaveat(redactedText, top.item);
        if (caveat) {
          const offer = `We don't have that size. We do have a ${top.item.name}. ${caveat} Would you like that?`;
          await recordAndSpeakSimpleReply(offer);
          return;
        }
      }
    }

    // Standard LLM turn with deterministic tool-calling loop (Section 7 Step 7)
    const llmStartMs = this.nowMs();
    const executedToolLog: Array<Record<string, unknown>> = [];
    let finalReplyText = "";
    let controlAction: { type: "transfer" | "end_call"; reason: string } | undefined;
    let confirmedInThisTurn = false;
    let sawReadbackRequired = false;
    let sawConfirmOrEndRefusal = false;
    const fillerAbortController = new AbortController();
    abortController.signal.addEventListener(
      "abort",
      () => fillerAbortController.abort(),
      { once: true }
    );
    const fillerState: { played: boolean; sentToTwilio: boolean; pending: Promise<void> | null } = {
      played: false,
      sentToTwilio: false,
      pending: null,
    };
    const breakdown: TurnLatencyBreakdown = {
      llmRounds: 0,
      llmAttempts: 0,
      llmTotalMs: 0,
      toolTotalMs: 0,
      fillerPlayed: false,
    };
    let turnResolved = false;

    const triggerFillerOnce = () => {
      if (fillerState.played || turnResolved || abortController.signal.aborted) return;
      fillerState.played = true;
      breakdown.fillerPlayed = true;
      fillerState.pending = this.playFillerPhrase(fillerAbortController.signal, () => {
        fillerState.sentToTwilio = true;
      });
    };

    const fillerTimer =
      this.fillerDelayMs > 0
        ? setTimeout(() => {
            triggerFillerOnce();
          }, this.fillerDelayMs)
        : null;

    let lastRoundIndex = 0;

    try {
      this.orderTools?.beginCallerTurn(callerSeq);
      const messages = this.buildTurnMessages(redactedText, llmStartMs);
      const tools = this.orderTools ? ORDER_TOOL_DEFINITIONS : [];
      const allowedToolNames = new Set(tools.map((t) => t.name));

      for (let round = 0; round < MAX_TOOL_ROUNDS_PER_TURN; round++) {
        lastRoundIndex = round;
        // On the final round after tools already executed, omit tools so the model must speak a concise reply.
        const roundTools =
          round === MAX_TOOL_ROUNDS_PER_TURN - 1 && executedToolLog.length > 0 ? [] : tools;

        const roundStartMs = this.nowMs();
        const llmRes = await this.callLlmWithRetryAndFallback(
          messages,
          roundTools,
          abortController.signal,
          round,
          triggerFillerOnce,
          breakdown,
          executedToolLog.length > 0
        );
        breakdown.llmRounds++;
        breakdown.llmTotalMs += Math.max(0, this.nowMs() - roundStartMs);
        this.consecutiveLlmFailureTurns = 0;

        this.metrics.addLlmUsage(
          llmRes.usage.inputTokens,
          llmRes.usage.outputTokens,
          llmRes.usage.estimatedNeurons
        );

        // Belt-and-suspenders: if the model wrote a tool call as JSON text instead of a
        // structured tool call, parse it into real tool calls and execute them.
        let effectiveToolCalls = llmRes.toolCalls;
        let effectiveText = llmRes.text;

        if (effectiveToolCalls.length === 0 && effectiveText.trim().length > 0 && tools.length > 0) {
          const extracted = extractToolCallsFromText(effectiveText, allowedToolNames);
          if (extracted.toolCalls.length > 0) {
            effectiveToolCalls = extracted.toolCalls;
            effectiveText = extracted.remainingText;
            logStructured("info", "llm.recovered_text_tool_calls", {
              restaurantId: this.ctx.restaurant.id,
              callId: this.ctx.callId,
              round,
              tool_names: effectiveToolCalls.map((t) => t.name),
            });
          } else if (extracted.hadUnparseableToolJson) {
            logStructured("warn", "llm.unparseable_tool_json", {
              restaurantId: this.ctx.restaurant.id,
              callId: this.ctx.callId,
              round,
            });
            finalReplyText = UNPARSEABLE_TOOL_FALLBACK_SPEECH;
            break;
          }
        }

        if (effectiveToolCalls.length === 0 || !this.orderTools) {
          // Issues 1, 3 & 4: On Round 0, if the model answered in plain text without calling a tool,
          // deterministically rescue (a) an answered pending required choice (e.g. "Bowl" / "Sea salt fries"),
          // (b) a cart modifier or dressing update (e.g. "creamy dressing" / "grilled chicken"), or
          // (c) an explicitly requested beverage (e.g. "Diet Coke") so it is never silently dropped.
          if (
            round === 0 &&
            this.orderTools &&
            this.activeMenu &&
            !this.orderTools.getConfirmedOrder() &&
            !CALLER_MENU_QUESTION_REGEX.test(redactedText) &&
            !isInformationalMenuQuestion(redactedText) &&
            !/\b(remove|cancel|take\s+off|drop|forget|never\s*mind|don'?t\s+want|no\s+thanks|no\s+thank\s+you)\b/i.test(
              redactedText
            )
          ) {
            const rescuedResults: Array<Awaited<ReturnType<OrderToolExecutor["execute"]>>> = [];
            const pendingNow = !pendingClearedByRejectionOrSwap
              ? this.orderTools.getPendingItemSelection()
              : null;
            if (pendingNow && this.orderTools.matchPendingMissingChoices(redactedText)) {
              const rescuedPending = await this.tryRescuePendingAnswer(redactedText, callerSeq);
              if (rescuedPending) {
                rescuedResults.push(rescuedPending);
              }
            }
            if (rescuedResults.length === 0 && this.orderTools.getCart().items.length > 0) {
              const rescuedMod = await this.tryRescueCartItemModifierOrNote(redactedText, callerSeq);
              if (rescuedMod) {
                rescuedResults.push(rescuedMod);
              }
            }
            if (rescuedResults.length === 0) {
              const { dishes } = extractExplicitDishes(redactedText, this.activeMenu.menu);
              const drinkDishes = dishes.filter((d) => {
                const catName =
                  this.activeMenu!.menu.categories
                    .find((c) => c.id === d.item.categoryId)
                    ?.name.toLowerCase() ?? "";
                const isBeverage =
                  d.item.categoryId.toLowerCase().includes("drink") ||
                  d.item.categoryId.toLowerCase().includes("beverage") ||
                  catName.includes("drink") ||
                  catName.includes("beverage");
                return (
                  isBeverage &&
                  !/brownie|cheesecake|tiramisu|pie|cake/i.test(d.item.name) &&
                  !this.orderTools!.getCart().items.some((l) => l.itemRef === d.item.id) &&
                  this.orderTools!.getPendingItemSelection()?.itemId !== d.item.id &&
                  !this.orderTools!.isItemQueued(d.item.id)
                );
              });
              for (const drink of drinkDishes) {
                const addedDrink = await this.orderTools.execute(
                  {
                    id: `rescue-drink-${callerSeq}-${drink.item.id}`,
                    name: "add_item",
                    arguments: { item: drink.item.id, size: drink.sizeQuery },
                  },
                  {
                    turnId: callerSeq,
                    callerText: drink.clauseText,
                    recentCallerText: this.recentCallerUtterances.join(" "),
                  }
                );
                rescuedResults.push(addedDrink);
              }
            }

            if (rescuedResults.length > 0) {
              for (const r of rescuedResults) {
                this.rememberDiscussedItemsFromToolResult(r.data);
                executedToolLog.push({
                  id: r.toolCallId,
                  name: r.name,
                  arguments: {},
                  ok: r.ok,
                  data: r.data,
                });
              }
              const rescuedReply = await this.tryBuildDirectToolReply(
                rescuedResults,
                redactedText,
                callerSeq,
                executedToolLog,
                this.nowMs(),
                recordedPendingNoteText
              );
              if (rescuedReply) {
                finalReplyText = rescuedReply;
                break;
              }
            }
          }

          if (recordedPendingNoteText && this.orderTools) {
            const stillPending = this.orderTools.getPendingItemSelection();
            if (stillPending && stillPending.missingReason && !effectiveText.includes("?")) {
              const trimmed = effectiveText.trim();
              finalReplyText = trimmed
                ? `${trimmed} ${stillPending.missingReason}`
                : this.pickVariedLine([
                    `Got it, ${recordedPendingNoteText} — ${lcFirst(stillPending.missingReason)}`,
                    `Sure thing, ${recordedPendingNoteText}! ${stillPending.missingReason}`,
                  ]);
              break;
            }
          }
          finalReplyText = effectiveText;
          break;
        }

        // Execute every tool call deterministically through OrderToolExecutor
        let mandatorySpeech: string | undefined;
        let allCallsDeduplicated = true;
        const roundResults: Array<Awaited<ReturnType<OrderToolExecutor["execute"]>>> = [];

        const toolStartMs = this.nowMs();
        const pendingBeforeRound =
          round === 0 && !pendingClearedByRejectionOrSwap
            ? this.orderTools.getPendingItemSelection()
            : null;
        const matchedPendingChoicesInTurn = pendingBeforeRound
          ? this.orderTools.matchPendingMissingChoices(redactedText)
          : null;
        const otherDishesInTurn =
          pendingBeforeRound && this.activeMenu
            ? extractOtherDishesFromUtterance(
                redactedText,
                this.activeMenu.menu,
                pendingBeforeRound.itemId,
                matchedPendingChoicesInTurn?.matchedTexts ?? []
              )
            : [];

        // Single-utterance answer + new dish (e.g. "Medium, and the wings" or "Onion rings, and the wings"):
        // If the LLM jumped straight to adding the new dish without applying the pending choice first,
        // apply the caller's pending choice right away before handling the new dish.
        if (pendingBeforeRound && matchedPendingChoicesInTurn) {
          const llmTargetsPending = effectiveToolCalls.some((tc) => {
            if (tc.name !== "add_item") return false;
            const rawItem = typeof tc.arguments?.["item"] === "string" ? tc.arguments["item"] : "";
            if (!rawItem) return false;
            if (this.orderTools?.matchPendingMissingOption(rawItem)) return true;
            if (this.activeMenu) {
              const res = resolveMenuItem(this.activeMenu.menu, rawItem);
              return res.kind === "matched" && res.item.id === pendingBeforeRound.itemId;
            }
            return false;
          });
          if (!llmTargetsPending && effectiveToolCalls.some((tc) => tc.name === "add_item")) {
            const pendingApplyResult = this.orderTools.applyChoicesToPending(
              {
                size: matchedPendingChoicesInTurn.size?.name,
                modifiers: matchedPendingChoicesInTurn.modifiers.map((m) => ({
                  groupId: m.group.id,
                  optionQuery: m.option.id,
                })),
              },
              redactedText,
              `auto-pending-${callerSeq}`
            );
            if (pendingApplyResult) {
              roundResults.push(pendingApplyResult);
              allCallsDeduplicated = false;
              executedToolLog.push({
                id: pendingApplyResult.toolCallId,
                name: pendingApplyResult.name,
                arguments: { item: pendingBeforeRound.itemId },
                ok: pendingApplyResult.ok,
                data: pendingApplyResult.data,
              });
            }
          }
        }

        const handledItemIdsInRound = new Set<string>();
        for (const tc of effectiveToolCalls) {
          // Never allow a piggybacked `end_call` in the same turn as a confirmed order
          if (tc.name === "end_call" && confirmedInThisTurn) {
            continue;
          }

          let result: Awaited<ReturnType<OrderToolExecutor["execute"]>>;
          const mention =
            tc.name === "add_item"
              ? this.evaluateAddItemMention(tc.arguments ?? {}, redactedText)
              : { allowed: true };
          if (tc.name === "add_item" && !mention.allowed) {
            const rescued =
              (await this.tryRescuePendingAnswer(redactedText, callerSeq)) ??
              (await this.tryRescueCartItemModifierOrNote(redactedText, callerSeq));
            if (rescued) {
              result = rescued;
            } else {
              const pendingNow = this.orderTools.getPendingItemSelection();
              const suggestion = mention.suggestionName?.trim();
              const msg = suggestion
                ? `Did you mean the ${suggestion}?`
                : pendingNow?.missingReason
                  ? pendingNow.missingReason
                  : "What would you like to order?";
              result = {
                toolCallId: tc.id,
                name: tc.name,
                ok: false,
                data: {
                  code: "UNMENTIONED_ITEM",
                  message: msg,
                  error: msg,
                  ...(suggestion
                    ? {
                        suggestedItem: suggestion,
                        suggestedItemId: mention.suggestionId,
                      }
                    : {}),
                },
              };
            }
          } else {
            // Isolate callerText for a different dish in a multi-clause answer+dish utterance
            // (e.g. "Medium, and the wings" -> wings gets "the wings" so "Medium" never leaks!)
            let effectiveCallerText = redactedText;
            if (
              tc.name === "add_item" &&
              matchedPendingChoicesInTurn &&
              otherDishesInTurn.length > 0 &&
              this.activeMenu
            ) {
              const rawItem = typeof tc.arguments?.["item"] === "string" ? tc.arguments["item"] : "";
              const resolvedTc = rawItem ? resolveMenuItem(this.activeMenu.menu, rawItem) : null;
              if (resolvedTc?.kind === "matched") {
                const matchedOther = otherDishesInTurn.find((d) => d.item.id === resolvedTc.item.id);
                if (matchedOther) {
                  effectiveCallerText = matchedOther.clauseText;
                }
              }
            }
            try {
              result = await this.orderTools.execute(tc, {
                turnId: callerSeq,
                callerText: effectiveCallerText,
                recentCallerText: this.recentCallerUtterances.join(" "),
                askedForName: /\bname\b/i.test(this.lastSpokenReply),
              });
            } catch (toolErr) {
              const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
              logStructured("error", "tool.execution_error", {
                restaurantId: this.ctx.restaurant.id,
                callId: this.ctx.callId,
                tool: tc.name,
                round,
                error: errMsg,
              });
              result = {
                toolCallId: tc.id,
                name: tc.name,
                ok: false,
                data: {
                  code: "TOOL_EXECUTION_ERROR",
                  message: "Sorry, something went wrong saving that change. Could you try once more?",
                  error: "Sorry, something went wrong saving that change. Could you try once more?",
                },
              };
            }
          }

          roundResults.push(result);
          this.rememberDiscussedItemsFromToolResult(result.data);
          if (result.name === "add_item") {
            const qId = typeof result.data["queuedItemId"] === "string" ? result.data["queuedItemId"] : null;
            const addedLine = result.data["addedLine"] as { itemRef?: string } | undefined;
            const resolvedItem = result.data["resolvedItem"] as { id?: string } | undefined;
            if (qId) handledItemIdsInRound.add(qId);
            if (addedLine?.itemRef) handledItemIdsInRound.add(addedLine.itemRef);
            if (resolvedItem?.id) handledItemIdsInRound.add(resolvedItem.id);
          }

          if (!result.data["deduplicated"]) {
            allCallsDeduplicated = false;
          }
          executedToolLog.push({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
            ok: result.ok,
            data: result.data,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
            ...(tc.geminiFunctionCallPart
              ? { geminiFunctionCallPart: tc.geminiFunctionCallPart }
              : {}),
          });

          if (result.name === "confirm_order" && result.ok) {
            this.outcome = "order";
            confirmedInThisTurn = true;
            this.lastConfirmFailureCode = null;
            this.consecutiveConfirmFailureCount = 0;
            if (controlAction?.type === "end_call") {
              controlAction = undefined;
            }
            if (result.data["alreadyConfirmed"] === true && isPostConfirmDone(redactedText)) {
              mandatorySpeech = `Thanks so much for calling ${this.ctx.restaurant.name}! Have a great day.`;
              controlAction = { type: "end_call", reason: "caller_done_after_confirm" };
            }
          }
          if (
            result.ok &&
            (result.name === "set_name" ||
              result.name === "set_pickup_time" ||
              result.name === "read_back")
          ) {
            this.lastConfirmFailureCode = null;
            this.consecutiveConfirmFailureCount = 0;
          }
          if (result.name === "confirm_order" && !result.ok) {
            sawConfirmOrEndRefusal = true;
            if (result.data["code"] === "READBACK_REQUIRED") {
              sawReadbackRequired = true;
            }
          }
          if (
            result.name === "end_call" &&
            !result.ok &&
            result.data["code"] === "ORDER_NOT_CONFIRMED"
          ) {
            sawConfirmOrEndRefusal = true;
          }
          if (result.mandatorySpokenText) {
            mandatorySpeech = result.mandatorySpokenText;
          }
          if (result.controlAction) {
            if (!(result.controlAction.type === "end_call" && confirmedInThisTurn)) {
              controlAction = result.controlAction;
            }
          }

          // Append each tool call as a single-tool-call assistant + tool pair so Workers AI
          // models that enforce single tool calls per assistant turn never return 400.
          messages.push({
            role: "assistant",
            content: "",
            toolCalls: [tc],
          });
          messages.push({
            role: "tool",
            toolCallId: tc.id,
            content: JSON.stringify(
              result.ok
                ? { ok: true, ...result.data }
                : {
                    ok: false,
                    failed: true,
                    instruction:
                      "Tool FAILED. Do NOT claim this succeeded or was confirmed; tell the caller what failed or ask ONLY for the missing detail.",
                    ...result.data,
                  }
            ),
          });

          // Stop executing further tools in this batch once read_back or confirm_order
          // produces authoritative speech (prevents [read_back, confirm_order] or [confirm_order, end_call]).
          if (
            (result.name === "read_back" || result.name === "confirm_order") &&
            result.ok &&
            result.mandatorySpokenText
          ) {
            break;
          }
        }

        // Single-utterance answer + new dish (Llama 3.3 single-tool-call support):
        // If the caller answered the pending item AND named another dish in the same sentence
        // (e.g. "Medium, and the wings"), and the LLM only emitted the pending-item tool call,
        // automatically queue (or add/start) the additional dish(es) using their isolated clause text.
        if (
          round === 0 &&
          pendingBeforeRound &&
          otherDishesInTurn.length > 0 &&
          !mandatorySpeech &&
          !controlAction
        ) {
          for (const other of otherDishesInTurn) {
            if (handledItemIdsInRound.has(other.item.id)) continue;
            const autoAddRes = await this.orderTools.execute(
              {
                id: `auto-dish-${callerSeq}-${other.item.id}`,
                name: "add_item",
                arguments: { item: other.item.id },
              },
              {
                turnId: callerSeq,
                callerText: matchedPendingChoicesInTurn ? other.clauseText : redactedText,
                recentCallerText: this.recentCallerUtterances.join(" "),
              }
            );
            roundResults.push(autoAddRes);
            handledItemIdsInRound.add(other.item.id);
            allCallsDeduplicated = false;
            executedToolLog.push({
              id: autoAddRes.toolCallId,
              name: autoAddRes.name,
              arguments: { item: other.item.id },
              ok: autoAddRes.ok,
              data: autoAddRes.data,
            });
          }
        }

        // A sentence that names two dishes ("a large pizza and twelve wings", "a cheeseburger and
        // a Diet Coke?") must not stop after the first one the model added — while a single-clause
        // phrase ("Caesar's classic cheeseburger") must NEVER be split into two different items.
        const spokenClauses = redactedText
          .split(/(?:[.;!?]+|,\s*(?:and|plus|also)\b|,|\band\b|\bplus\b)/i)
          .map((c) => c.trim())
          .filter(Boolean);
        if (
          round === 0 &&
          this.activeMenu &&
          !mandatorySpeech &&
          !controlAction &&
          !CALLER_MENU_QUESTION_REGEX.test(redactedText) &&
          !isInformationalMenuQuestion(redactedText) &&
          !(spokenClauses.length <= 1 && handledItemIdsInRound.size >= 1)
        ) {
          const { dishes } = extractExplicitDishes(redactedText, this.activeMenu.menu);
          for (const dish of dishes) {
            if (handledItemIdsInRound.has(dish.item.id)) continue;
            if (this.orderTools.getCart().items.some((l) => l.itemRef === dish.item.id)) continue;
            if (this.orderTools.getPendingItemSelection()?.itemId === dish.item.id) continue;
            if (this.orderTools.isItemQueued(dish.item.id)) continue;
            const anchorIds = [
              ...handledItemIdsInRound,
              ...this.orderTools.getCart().items.map((line) => line.itemRef),
              this.orderTools.getPendingItemSelection()?.itemId ?? "",
            ];
            if (anchorIds.some((id) => id && this.clauseChoosesModifierOf(id, dish.clauseText))) {
              continue;
            }
            const autoDish = await this.orderTools.execute(
              {
                id: `auto-named-${callerSeq}-${dish.item.id}`,
                name: "add_item",
                arguments: { item: dish.item.id, size: dish.sizeQuery },
              },
              {
                turnId: callerSeq,
                callerText: dish.clauseText,
                recentCallerText: this.recentCallerUtterances.join(" "),
              }
            );
            roundResults.push(autoDish);
            handledItemIdsInRound.add(dish.item.id);
            allCallsDeduplicated = false;
            executedToolLog.push({
              id: autoDish.toolCallId,
              name: autoDish.name,
              arguments: { item: dish.item.id, size: dish.sizeQuery },
              ok: autoDish.ok,
              data: autoDish.data,
            });
          }
        }
        breakdown.toolTotalMs += Math.max(0, this.nowMs() - toolStartMs);

        // If code produced an authoritative spoken script (read-back or confirmation), speak it verbatim
        if (mandatorySpeech) {
          finalReplyText = mandatorySpeech;
          break;
        }
        // If a tool requested immediate transfer (e.g. order limit exceeded or transfer tool), stop looping
        if (controlAction?.type === "transfer") {
          const lastToolMsg = executedToolLog[executedToolLog.length - 1]?.data as
            | Record<string, unknown>
            | undefined;
          finalReplyText =
            typeof lastToolMsg?.["message"] === "string"
              ? lastToolMsg["message"]
              : CACHED_LINES.transferring;
          break;
        }

        // Skip the extra LLM round when self-contained ordering tools already have a clear,
        // natural spoken reply or question (saves ~2.5–6 s per ordering turn).
        const directReply = await this.tryBuildDirectToolReply(
          roundResults,
          redactedText,
          callerSeq,
          executedToolLog,
          this.nowMs(),
          recordedPendingNoteText
        );
        if (directReply) {
          finalReplyText = directReply;
          break;
        }

        // If the model repeated only already-executed tools in this round, nudge it to speak now.
        if (allCallsDeduplicated) {
          messages.push({
            role: "system",
            content:
              "All requested tools already ran in this turn. Reply directly to the caller in 1 to 2 short spoken sentences without calling any tools.",
          });
        }
      }

      // If the caller repeated/stated a pickup time in this turn and pickupAt is still unset
      // (for example after an earlier set_pickup_time failed), retry saving it deterministically.
      if (
        this.orderTools &&
        this.orderTools.getCart().items.length > 0 &&
        !this.orderTools.getCart().pickupAt &&
        !this.orderTools.getConfirmedOrder()
      ) {
        const spokenTime = extractSpokenPickupTime(redactedText);
        if (spokenTime) {
          const autoPickup = await this.orderTools.execute(
            {
              id: "auto-pickup-time",
              name: "set_pickup_time",
              arguments: { mode: "scheduled", local_time: spokenTime },
            },
            { turnId: callerSeq, callerText: redactedText }
          );
          executedToolLog.push({
            id: "auto-pickup-time",
            name: "set_pickup_time",
            arguments: { mode: "scheduled", local_time: spokenTime },
            ok: autoPickup.ok,
            data: autoPickup.data,
          });
          if (autoPickup.ok) {
            this.lastConfirmFailureCode = null;
            this.consecutiveConfirmFailureCount = 0;
            const nextState = this.orderTools.getCheckoutState(this.nowMs());
            if (nextState === "needs_name") {
              finalReplyText = `${String(autoPickup.data["message"] ?? "Got your pickup time.")} ${this.orderTools.peekNameQuestion()}`;
            } else if (nextState === "needs_readback") {
              sawReadbackRequired = true;
            }
          }
        }
      }

      // Deterministic safety net: if confirmation/end_call failed because read_back hasn't run yet
      // (or pickup just saved and everything else is ready), trigger read_back directly so the caller
      // hears exact totals and can confirm with "Yes".
      if (
        (sawReadbackRequired || sawConfirmOrEndRefusal) &&
        this.orderTools &&
        !this.orderTools.getConfirmedOrder() &&
        !this.orderTools.isAwaitingReadbackConfirmation() &&
        this.orderTools.getCheckoutState(this.nowMs()) === "needs_readback"
      ) {
        const autoRb = await this.orderTools.execute(
          { id: "auto-readback", name: "read_back", arguments: {} },
          { turnId: callerSeq, callerText: redactedText }
        );
        if (autoRb.ok && autoRb.mandatorySpokenText) {
          executedToolLog.push({
            id: "auto-readback",
            name: "read_back",
            arguments: {},
            ok: true,
            data: autoRb.data,
          });
          this.lastConfirmFailureCode = null;
          this.consecutiveConfirmFailureCount = 0;
          finalReplyText = autoRb.mandatorySpokenText;
        }
      }

      if (!finalReplyText.trim() && executedToolLog.length > 0) {
        finalReplyText = this.buildToolFallbackSpeech(executedToolLog);
      }

      // Post-tool truthfulness & confirmation-loop guard: never claim a failed tool succeeded,
      // and never repeat a generic confirmation prompt while a specific detail is missing.
      if (this.orderTools && finalReplyText.trim()) {
        finalReplyText = this.enforceTruthfulReplyAndBreakLoop(
          finalReplyText,
          executedToolLog,
          confirmedInThisTurn,
          sawConfirmOrEndRefusal,
          this.nowMs()
        );
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        turnResolved = true;
        if (fillerTimer !== null) clearTimeout(fillerTimer);
        fillerAbortController.abort();
        return;
      }

      if (err instanceof WorkersAiQuotaError) {
        this.outcome = this.ctx.restaurant.transferE164 ? "transfer" : "error";
        this.transferReason = "workers_ai_quota_exhausted";
        finalReplyText = this.ctx.restaurant.transferE164
          ? CACHED_LINES.quotaFallback
          : CACHED_LINES.quotaFallbackNoTransfer;
        controlAction = this.ctx.restaurant.transferE164
          ? { type: "transfer", reason: "workers_ai_quota_exhausted" }
          : { type: "end_call", reason: "workers_ai_quota_exhausted" };
      } else {
        this.consecutiveLlmFailureTurns++;
        const errName = err instanceof Error ? err.name : typeof err;
        const errMsg = err instanceof Error ? err.message : String(err);
        logStructured("error", "llm.all_retries_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          model: this.deps.config.llmModel,
          round: lastRoundIndex,
          timeout_ms: this.deps.config.llmTimeoutMs,
          is_timeout: err instanceof LlmTimeoutError,
          error_name: errName,
          error: errMsg,
          consecutive_llm_failures: this.consecutiveLlmFailureTurns,
          tools_executed_this_turn: executedToolLog.length,
        });

        // If tools already succeeded earlier in this turn before a follow-up LLM round failed,
        // speak a concise confirmation from the tool result instead of dropping the call.
        if (executedToolLog.length > 0) {
          finalReplyText = this.buildToolFallbackSpeech(executedToolLog);
        } else if (this.consecutiveLlmFailureTurns < 2) {
          // Do not terminate/transfer on a single failed LLM turn — recover with a short spoken prompt.
          finalReplyText = LLM_SINGLE_TURN_FALLBACK_SPEECH;
        } else {
          turnResolved = true;
          if (fillerTimer !== null) clearTimeout(fillerTimer);
          fillerAbortController.abort();
          await this.initiateTransfer(
            "llm_failure",
            "Sorry, I'm having trouble on my side right now. Let me transfer you to someone at the restaurant.",
            callerEotMs
          );
          return;
        }
      }
    } finally {
      turnResolved = true;
      if (fillerTimer !== null) {
        clearTimeout(fillerTimer);
      }
    }

    if (abortController.signal.aborted) return;

    // Never let an un-sent filler TTS request delay the real reply: abort it immediately!
    if (!fillerState.sentToTwilio) {
      fillerAbortController.abort();
    }

    // Final hard guard (Fix 3): never allow raw tool-call JSON, leaked internal reasoning/meta text
    // ("caller's first name, which is unknown at this point, so we'l"), or truncated words to be spoken.
    let contextualFallback = UNPARSEABLE_TOOL_FALLBACK_SPEECH;
    if (this.orderTools && this.orderTools.getCart().items.length > 0 && !this.orderTools.getConfirmedOrder()) {
      const state = this.orderTools.getCheckoutState(this.nowMs());
      const pendingNow = this.orderTools.getPendingItemSelection();
      if (pendingNow?.missingReason) {
        contextualFallback = pendingNow.missingReason;
      } else if (state === "needs_name") {
        contextualFallback = this.orderTools.getMissingCheckoutDetailPrompt(this.nowMs()).message;
      } else if (state === "needs_pickup_time") {
        contextualFallback = this.orderTools.getMissingCheckoutDetailPrompt(this.nowMs()).message;
      }
    }
    const sanitized = sanitizeSpokenReply(finalReplyText, undefined, contextualFallback);
    if (sanitized.wasFallback) {
      logStructured("warn", "llm.blocked_json_speech_at_guard", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        reason: sanitized.reason ?? "tool_json",
      });
    }
    finalReplyText = sanitized.text;
    if (!finalReplyText) return;

    if (controlAction?.type === "transfer") {
      this.outcome = "transfer";
      this.transferReason = controlAction.reason;
    }

    const playback = await this.speakAgentReply(
      finalReplyText,
      callerEotMs,
      llmStartMs,
      abortController.signal,
      executedToolLog.length > 0 ? executedToolLog : undefined,
      breakdown
    );

    // I-02 & I-04: Always record the caller turn + executed tools, and record only the plausibly
    // heard portion of the assistant reply (omit completely if cancelled before audio started).
    this.history.push({ role: "user", content: redactedText });
    for (const entry of executedToolLog) {
      const tcId = String(entry["id"] ?? crypto.randomUUID());
      const tcName = String(entry["name"] ?? "");
      const tcArgs =
        entry["arguments"] && typeof entry["arguments"] === "object"
          ? (entry["arguments"] as Record<string, unknown>)
          : {};
      if (tcName) {
        const toolCall: LlmToolCall = { id: tcId, name: tcName, arguments: tcArgs };
        if (typeof entry["thoughtSignature"] === "string") {
          toolCall.thoughtSignature = entry["thoughtSignature"];
        }
        if (entry["geminiFunctionCallPart"] && typeof entry["geminiFunctionCallPart"] === "object") {
          toolCall.geminiFunctionCallPart = entry["geminiFunctionCallPart"] as Record<string, unknown>;
        }
        this.history.push({
          role: "assistant",
          content: "",
          toolCalls: [toolCall],
        });
        this.history.push({
          role: "tool",
          toolCallId: tcId,
          content: this.compactToolResultForHistory(
            Boolean(entry["ok"]),
            (entry["data"] ?? {}) as Record<string, unknown>
          ),
        });
      }
    }
    if (!playback.interrupted || playback.heardText.length > 0) {
      const spokenForHistory = playback.interrupted ? playback.heardText : finalReplyText;
      this.history.push({ role: "assistant", content: spokenForHistory });
      this.lastSpokenReply = spokenForHistory;
      if (this.activeAgentPlayback && this.activeAgentPlayback.turnId === playback.turnId) {
        this.activeAgentPlayback.historyIndex = this.history.length - 1;
      }
    }

    if (controlAction?.type === "transfer") {
      await this.closeSocketAfterAudioDrains("transfer", playback, { cancelOnBargeIn: false });
    } else if (
      controlAction?.type === "end_call" &&
      (!confirmedInThisTurn || controlAction.reason === "caller_done_after_confirm")
    ) {
      await this.closeSocketAfterAudioDrains("end_call", playback, { cancelOnBargeIn: true });
    }
  }

  private rememberDiscussedItemIds(ids: string[]): void {
    for (const rawId of ids) {
      const id = rawId.trim();
      if (!id) continue;
      const existingIdx = this.discussedItemIds.indexOf(id);
      if (existingIdx >= 0) {
        this.discussedItemIds.splice(existingIdx, 1);
      }
      this.discussedItemIds.push(id);
    }
    while (this.discussedItemIds.length > MAX_DISCUSSED_MENU_ITEMS) {
      this.discussedItemIds.shift();
    }
  }

  private rememberDiscussedItemsFromToolResult(data: Record<string, unknown>): void {
    const ids: string[] = [];
    const pushIfId = (val: unknown) => {
      if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        if (typeof obj["id"] === "string") ids.push(obj["id"]);
        if (typeof obj["itemRef"] === "string") ids.push(obj["itemRef"]);
      }
    };
    pushIfId(data["resolvedItem"]);
    pushIfId(data["addedLine"]);
    pushIfId(data["updatedLine"]);
    for (const listKey of ["matches", "alternatives", "candidates"]) {
      if (Array.isArray(data[listKey])) {
        for (const item of data[listKey] as unknown[]) {
          pushIfId(item);
        }
      }
    }
    if (ids.length > 0) {
      this.rememberDiscussedItemIds(ids);
    }
  }

  private compactToolResultForHistory(ok: boolean, data: Record<string, unknown>): string {
    const compact: Record<string, unknown> = { ok };
    if (typeof data["code"] === "string") compact["code"] = data["code"];
    if (!ok) {
      const reason =
        typeof data["message"] === "string"
          ? data["message"]
          : typeof data["error"] === "string"
            ? data["error"]
            : "";
      if (reason) compact["error"] = reason.slice(0, 140);
    }
    if (data["resolvedItem"] && typeof data["resolvedItem"] === "object") {
      compact["resolvedItem"] = data["resolvedItem"];
    }
    if (data["addedLine"] && typeof data["addedLine"] === "object") {
      const line = data["addedLine"] as Record<string, unknown>;
      compact["added"] = `${line["qty"] ?? 1}x ${line["nameCopy"] ?? ""}`;
    }
    if (data["missingGroup"] && typeof data["missingGroup"] === "object") {
      const mg = data["missingGroup"] as Record<string, unknown>;
      const opts = Array.isArray(mg["options"])
        ? (mg["options"] as Array<Record<string, unknown>>).slice(0, 5).map((o) => o["name"]).filter(Boolean)
        : [];
      compact["missingGroup"] = { name: mg["name"], options: opts };
    }
    if (typeof data["spokenPickupTime"] === "string") {
      compact["pickup"] = data["spokenPickupTime"];
    }
    if (typeof data["customerFirstName"] === "string") {
      compact["name"] = data["customerFirstName"];
    }
    if (Array.isArray(data["matches"])) {
      compact["matches"] = (data["matches"] as Array<Record<string, unknown>>)
        .slice(0, 3)
        .map((m) => m["name"])
        .filter(Boolean);
    }
    return JSON.stringify(compact);
  }

  /**
   * Keeps at most the last `MAX_HISTORY_USER_TURNS` (4) caller turns; preserves tool-call/result
   * pairs only for the latest `MAX_HISTORY_TOOL_TURNS` (2) caller turns and trims older tool
   * payloads so prompts stay small and fast.
   */
  private sliceRecentHistory(): LlmMessage[] {
    if (this.history.length === 0) return [];
    const userIndices: number[] = [];
    for (let i = 0; i < this.history.length; i++) {
      if (this.history[i]!.role === "user") {
        userIndices.push(i);
      }
    }
    const startIdx =
      userIndices.length <= MAX_HISTORY_USER_TURNS
        ? 0
        : userIndices[userIndices.length - MAX_HISTORY_USER_TURNS]!;
    const toolCutoffIdx =
      userIndices.length <= MAX_HISTORY_TOOL_TURNS
        ? startIdx
        : userIndices[userIndices.length - MAX_HISTORY_TOOL_TURNS]!;

    const sliced: LlmMessage[] = [];
    for (let i = startIdx; i < this.history.length; i++) {
      const msg = this.history[i]!;
      if (i < toolCutoffIdx) {
        // Older turns: drop verbose tool-call/result pairs, keep only spoken user/assistant text.
        if (msg.role === "tool") continue;
        if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) continue;
      }
      sliced.push(msg);
    }
    return sliced;
  }

  private pickVariedLine(candidates: string[]): string {
    const start = this.fallbackRotation++ % candidates.length;
    for (let offset = 0; offset < candidates.length; offset++) {
      const candidate = candidates[(start + offset) % candidates.length]!;
      if (candidate !== this.lastSpokenReply) {
        return candidate;
      }
    }
    return candidates[0]!;
  }

  /**
   * Fix 2 (Skip extra LLM round after tools): when every tool in the round is a self-contained
   * ordering/validation tool with a clear natural spoken message or question (and the caller did
   * not also ask a menu/price/allergen question), returns the spoken reply directly so we save
   * an entire 2.5–6 s follow-up LLM round.
   */
  private async tryBuildDirectToolReply(
    roundResults: Array<Awaited<ReturnType<OrderToolExecutor["execute"]>>>,
    callerText: string,
    callerSeq: number,
    executedToolLog: Array<Record<string, unknown>>,
    nowMs: number,
    recordedPendingNoteText: string | null = null
  ): Promise<string | null> {
    if (!this.orderTools || roundResults.length === 0) return null;
    if (CALLER_MENU_QUESTION_REGEX.test(callerText)) return null;

    // Only direct-speak when every tool in this batch is self-contained (keep LLM for search_menu
    // and accepted end_call goodbyes).
    const allSelfContained = roundResults.every(
      (r) =>
        DIRECT_SPEAK_TOOLS.has(r.name) ||
        (r.name === "end_call" && !r.ok && r.data["code"] === "ORDER_NOT_CONFIRMED") ||
        (r.name === "transfer" && !r.ok && r.data["code"] === "FIX_ORDER_FIRST")
    );
    if (!allSelfContained) return null;

    // Do not short-circuit if every call was a pure duplicate no-op (e.g. model repeating add_item)
    // unless a real failure occurred.
    const anyFailed = roundResults.some((r) => !r.ok);
    const anyNonDedup = roundResults.some((r) => !r.data["deduplicated"]);
    if (!anyFailed && !anyNonDedup) return null;

    // 0. Pending-item queue handling: warm, varied, short replies when a different dish is queued
    // while a pending item still awaits a choice, OR when the pending item just completed and the
    // next dish needs a choice (e.g. "Medium, and the wings" or "Onion rings, and the wings").
    const leadingPrefix = this.buildLeadingSmallTalkPrefix(callerText);
    const queuedResults = roundResults.filter(
      (r) => r.ok && r.name === "add_item" && r.data["queued"] === true
    );
    const completedAddResults = roundResults.filter(
      (r) => r.ok && r.name === "add_item" && !r.data["deduplicated"] && Boolean(r.data["addedLine"])
    );
    const missingChoiceFails = roundResults.filter(
      (r) =>
        !r.ok &&
        r.name === "add_item" &&
        (r.data["code"] === "MISSING_REQUIRED_MODIFIER" || r.data["code"] === "SIZE_REQUIRED")
    );
    const otherFails = roundResults.filter(
      (r) =>
        !r.ok &&
        !(
          r.name === "add_item" &&
          (r.data["code"] === "MISSING_REQUIRED_MODIFIER" || r.data["code"] === "SIZE_REQUIRED")
        )
    );

    if (queuedResults.length > 0 && otherFails.length === 0) {
      const stillPending = this.orderTools.getPendingItemSelection();
      if (stillPending && stillPending.missingReason) {
        const queuedNames = queuedResults
          .map((r) => (typeof r.data["queuedItemName"] === "string" ? r.data["queuedItemName"].trim() : ""))
          .filter(Boolean);
        const uniqueQueued = [...new Set(queuedNames)];
        const queuedLabel = joinNaturalAndList(uniqueQueued.map((n) => `the ${n}`));
        const lcPending = lcFirst(stillPending.missingReason);
        if (missingChoiceFails.length > 0) {
          // Caller answered one choice AND named a new dish (e.g. "Medium, and the wings" on a burger that still needs a side)
          return `${leadingPrefix}${this.pickVariedLine([
            `Got it, and I'll add ${queuedLabel} too! Quick thing first, ${lcPending}`,
            `Sure thing, I've got ${queuedLabel} lined up too! First though, ${lcPending}`,
            `You got it, I'll grab ${queuedLabel} as well! Before that, ${lcPending}`,
          ])}`;
        }
        return `${leadingPrefix}${this.pickVariedLine([
          `Sure, I'll add ${queuedLabel} too! Quick thing first, ${lcPending}`,
          `You got it, I've got ${queuedLabel} lined up next! First though, ${lcPending}`,
          `Happy to add ${queuedLabel} as well! Before that, ${lcPending}`,
        ])}`;
      }
    }

    // Completed pending item + new item starting its required choice in the same turn (e.g. "Onion rings, and the wings")
    if (completedAddResults.length > 0 && missingChoiceFails.length > 0 && otherFails.length === 0) {
      const allCompletedLines: CartItem[] = [];
      for (const r of completedAddResults) {
        if (r.data["addedLine"]) allCompletedLines.push(r.data["addedLine"] as CartItem);
        if (Array.isArray(r.data["drainedAddedItems"])) {
          allCompletedLines.push(...(r.data["drainedAddedItems"] as CartItem[]));
        }
      }
      const stillPending = this.orderTools.getPendingItemSelection();
      if (allCompletedLines.length > 0 && stillPending && stillPending.missingReason) {
        const ack = this.pickVariedLine(["Got it, I added", "Sure thing, I added", "You got it, I added"]);
        const summary = joinNaturalAndList(allCompletedLines.map((l) => formatSpokenCartLine(l)));
        const lcNext = lcFirst(stillPending.missingReason);
        return `${leadingPrefix}${this.pickVariedLine([
          `${ack} ${summary}. Now for the ${stillPending.itemName} — ${lcNext}`,
          `${ack} ${summary}. Next up, for the ${stillPending.itemName}: ${lcNext}`,
        ])}`;
      }
    }

    // 1. If any tool failed, handle partial add_item batches via LLM and direct-speak standalone failures.
    if (anyFailed) {
      const hasAddedItemInBatch = roundResults.some(
        (r) => r.ok && r.name === "add_item" && !r.data["deduplicated"]
      );
      const hasFailedAddItemInBatch = roundResults.some((r) => !r.ok && r.name === "add_item");
      // Mixed multi-item request where some items succeeded and another wasn't found (e.g. S4):
      // let the LLM acknowledge both and finish any remaining checkout tools in the caller's turn.
      if (hasAddedItemInBatch && hasFailedAddItemInBatch) {
        return null;
      }

      const firstFail = roundResults.find((r) => !r.ok)!;
      // If confirm_order failed READBACK_REQUIRED and everything else is ready, run read_back now!
      if (
        firstFail.name === "confirm_order" &&
        firstFail.data["code"] === "READBACK_REQUIRED" &&
        this.orderTools.getCheckoutState(nowMs) === "needs_readback"
      ) {
        const autoRb = await this.orderTools.execute(
          { id: "auto-readback", name: "read_back", arguments: {} },
          { turnId: callerSeq, callerText }
        );
        if (autoRb.ok && autoRb.mandatorySpokenText) {
          executedToolLog.push({
            id: "auto-readback",
            name: "read_back",
            arguments: {},
            ok: true,
            data: autoRb.data,
          });
          this.lastConfirmFailureCode = null;
          this.consecutiveConfirmFailureCount = 0;
          return autoRb.mandatorySpokenText;
        }
      }

      const rawMsg =
        typeof firstFail.data["message"] === "string" && firstFail.data["message"].trim()
          ? firstFail.data["message"].trim()
          : typeof firstFail.data["error"] === "string" && firstFail.data["error"].trim()
            ? firstFail.data["error"].trim()
            : "";
      if (rawMsg) {
        const prefix =
          firstFail.name === "add_item" &&
          (firstFail.data["code"] === "MISSING_REQUIRED_MODIFIER" ||
            firstFail.data["code"] === "SIZE_REQUIRED" ||
            firstFail.data["code"] === "ITEM_AMBIGUOUS")
            ? this.buildLeadingSmallTalkPrefix(callerText)
            : "";
        if (
          recordedPendingNoteText &&
          firstFail.name === "add_item" &&
          (firstFail.data["code"] === "MISSING_REQUIRED_MODIFIER" ||
            firstFail.data["code"] === "SIZE_REQUIRED")
        ) {
          return `${prefix}${this.pickVariedLine([
            `Got it, ${recordedPendingNoteText} — ${lcFirst(rawMsg)}`,
            `Sure thing, ${recordedPendingNoteText}! ${rawMsg}`,
            `You got it, ${recordedPendingNoteText} — ${lcFirst(rawMsg)}`,
          ])}`;
        }
        if (firstFail.name === "set_pickup_time" && !/[?!]$/.test(rawMsg)) {
          return `${rawMsg} What time works for you?`;
        }
        return `${prefix}${rawMsg}`;
      }
      return this.orderTools.getMissingCheckoutDetailPrompt(nowMs).message;
    }

    // 2. All tools in the batch succeeded!
    const nonDedupResults = roundResults.filter((r) => !r.data["deduplicated"]);
    const hasSetName = nonDedupResults.some((r) => r.name === "set_name");
    const hasSetPickup = nonDedupResults.some((r) => r.name === "set_pickup_time");
    const hasCartMutation = nonDedupResults.some(
      (r) => r.name === "add_item" || r.name === "change_item" || r.name === "remove_item"
    );
    const cart = this.orderTools.getCart();

    // When a checkout-detail-only turn (set_name / set_pickup_time without adding new items)
    // completes the order details, deliver read_back or ask for the remaining detail right away.
    if (
      (hasSetName || hasSetPickup) &&
      !hasCartMutation &&
      cart.items.length > 0 &&
      !this.orderTools.getConfirmedOrder()
    ) {
      const state = this.orderTools.getCheckoutState(nowMs);
      if (state === "needs_readback") {
        // Items + name + pickup time are all ready -> deliver exact read-back right away (0 extra LLM rounds)!
        const autoRb = await this.orderTools.execute(
          { id: "auto-readback", name: "read_back", arguments: {} },
          { turnId: callerSeq, callerText }
        );
        if (autoRb.ok && autoRb.mandatorySpokenText) {
          executedToolLog.push({
            id: "auto-readback",
            name: "read_back",
            arguments: {},
            ok: true,
            data: autoRb.data,
          });
          return autoRb.mandatorySpokenText;
        }
      }
      if (hasSetPickup && state === "needs_name") {
        const pickupRes = nonDedupResults.find((r) => r.name === "set_pickup_time")!;
        const spokenPickup =
          typeof pickupRes.data["spokenPickupTime"] === "string"
            ? `Got it, pickup is set for ${pickupRes.data["spokenPickupTime"]}.`
            : "Got your pickup time.";
        return `${spokenPickup} ${this.orderTools.peekNameQuestion()}`;
      }
      if (hasSetName && state === "needs_pickup_time") {
        const missing = this.orderTools.getMissingCheckoutDetailPrompt(nowMs);
        return `Got it, ${cart.customerFirstName}. ${missing.message}`;
      }
    }

    // Collect all newly added lines (including any queued items that auto-drained into the cart!)
    const addedLines: Array<{
      qty?: number;
      nameCopy?: string;
      sizeCopy?: string | null;
      modifiers?: Array<{ nameCopy: string }>;
    }> = [];
    let drainedNextPending = false;
    for (const r of nonDedupResults) {
      if (r.name === "add_item" && r.data["addedLine"]) {
        addedLines.push(
          r.data["addedLine"] as {
            qty?: number;
            nameCopy?: string;
            sizeCopy?: string | null;
            modifiers?: Array<{ nameCopy: string }>;
          }
        );
      }
      if (r.name === "add_item" && Array.isArray(r.data["drainedAddedItems"])) {
        addedLines.push(
          ...(r.data["drainedAddedItems"] as Array<{
            qty?: number;
            nameCopy?: string;
            sizeCopy?: string | null;
            modifiers?: Array<{ nameCopy: string }>;
          }>)
        );
      }
      if (r.name === "add_item" && r.data["nextPending"]) {
        drainedNextPending = true;
      }
    }

    const stillPendingAfterAdds = this.orderTools.getPendingItemSelection();

    if (addedLines.length > 1) {
      const summary = joinNaturalAndList(addedLines.map((line) => formatSpokenCartLine(line)));
      const ack = this.pickVariedLine(["Got it, I added", "You got it, I added", "Sure thing, I added"]);
      if (stillPendingAfterAdds && stillPendingAfterAdds.missingReason) {
        const lcNext = lcFirst(stillPendingAfterAdds.missingReason);
        return `${leadingPrefix}${ack} ${summary}. Now for the ${stillPendingAfterAdds.itemName} — ${lcNext}`;
      }
      const followUp = this.pickVariedLine([
        "Anything else for you?",
        "Can I grab you anything else?",
        "What else sounds good?",
      ]);
      return `${leadingPrefix}${ack} ${summary}. ${followUp}`;
    }

    // Prefer the primary non-deduplicated cart-mutation message if add_item + set_name ran together.
    const primary =
      (hasCartMutation
        ? [...nonDedupResults]
            .reverse()
            .find((r) => r.name === "add_item" || r.name === "change_item" || r.name === "remove_item")
        : nonDedupResults[nonDedupResults.length - 1]) ?? nonDedupResults[nonDedupResults.length - 1];
    if (!primary) return null;

    let msg = typeof primary.data["message"] === "string" ? primary.data["message"].trim() : "";
    if (!msg) return null;
    if (primary.name === "add_item" && msg.startsWith("Got it, I added ")) {
      const rest = msg.slice("Got it, I added ".length);
      const opener = this.pickVariedLine([
        "Got it, I added ",
        "Sure thing, I added ",
        "You got it, I've got ",
      ]);
      msg = `${opener}${rest}`;
    }
    if (/[?!]$/.test(msg)) return `${leadingPrefix}${msg}`;

    if (stillPendingAfterAdds && stillPendingAfterAdds.missingReason) {
      if (drainedNextPending) {
        const lcNext = lcFirst(stillPendingAfterAdds.missingReason);
        return `${leadingPrefix}${this.pickVariedLine([
          `${msg} Now for the ${stillPendingAfterAdds.itemName} — ${lcNext}`,
          `${msg} Next up, for the ${stillPendingAfterAdds.itemName}: ${lcNext}`,
        ])}`;
      }
      return `${leadingPrefix}${msg} ${stillPendingAfterAdds.missingReason}`;
    }

    const followUp = this.pickVariedLine([
      "Anything else for you?",
      "Can I get you anything else?",
      "What else can I grab for you?",
      "Anything else you'd like to add?",
    ]);
    return `${leadingPrefix}${msg} ${followUp}`;
  }

  /**
   * Enforces tool truthfulness (Fix 4) and breaks confirmation loops (Fix 5):
   * - Never lets the assistant claim an order is confirmed, or that a pickup time, name, or
   *   item note/change succeeded when the underlying tool failed and state wasn't saved.
   * - After a failed confirm_order or refused end_call, asks ONLY for the exact missing detail
   *   (name, pickup time, or yes to read-back) rather than repeating "Would you like to confirm?".
   * - If the same confirmation failure repeats twice in a row, changes the question to focus
   *   explicitly on the single missing detail.
   */
  private enforceTruthfulReplyAndBreakLoop(
    replyText: string,
    executedToolLog: Array<Record<string, unknown>>,
    confirmedInThisTurn: boolean,
    sawConfirmOrEndRefusal: boolean,
    nowMs: number
  ): string {
    if (!this.orderTools) return replyText;
    const cart = this.orderTools.getCart();
    const isConfirmed = Boolean(this.orderTools.getConfirmedOrder());

    const latestOf = (toolName: string): Record<string, unknown> | undefined => {
      for (let i = executedToolLog.length - 1; i >= 0; i--) {
        if (executedToolLog[i]!["name"] === toolName) return executedToolLog[i]!;
      }
      return undefined;
    };
    const msgOf = (entry?: Record<string, unknown>): string => {
      const data = (entry?.["data"] ?? {}) as Record<string, unknown>;
      if (typeof data["message"] === "string" && data["message"].trim()) return data["message"].trim();
      if (typeof data["error"] === "string" && data["error"].trim()) return data["error"].trim();
      return "";
    };

    // 1. Never claim confirmation when the order is still unconfirmed
    if (!isConfirmed && cart.items.length > 0 && FALSE_CONFIRM_CLAIM_REGEX.test(replyText)) {
      const missing = this.orderTools.getMissingCheckoutDetailPrompt(nowMs);
      return missing.code === "NAME_REQUIRED"
        ? "Before I can confirm your order, what name should I put it under?"
        : missing.code === "SCHEDULED_TIME_REQUIRED"
          ? `Before I can confirm your order, ${missing.message}`
          : missing.message;
    }

    // 2. Never claim pickup time was set when set_pickup_time failed and pickupAt is still empty
    const lastPickup = latestOf("set_pickup_time");
    if (lastPickup && !lastPickup["ok"] && !cart.pickupAt) {
      if (FALSE_PICKUP_CLAIM_REGEX.test(replyText) || !ERROR_ACKNOWLEDGMENT_REGEX.test(replyText)) {
        const errMsg = msgOf(lastPickup);
        if (errMsg && (FALSE_PICKUP_CLAIM_REGEX.test(replyText) || !/\b(time|pick\s*up|open)\b/i.test(replyText))) {
          return errMsg;
        }
      }
    }

    // 3. Never claim name was saved (e.g. "under none") when set_name failed and name is still empty
    const lastName = latestOf("set_name");
    if (lastName && !lastName["ok"] && !cart.customerFirstName) {
      if (FALSE_NAME_CLAIM_REGEX.test(replyText) || !/\bname\b/i.test(replyText)) {
        return this.orderTools?.peekNameQuestion() ?? "What name should I put the order under?";
      }
    }

    // 4. Never claim a note/item change succeeded when change_item failed
    const lastChange = latestOf("change_item");
    if (lastChange && !lastChange["ok"]) {
      if (FALSE_CHANGE_CLAIM_REGEX.test(replyText) && !ERROR_ACKNOWLEDGMENT_REGEX.test(replyText)) {
        return msgOf(lastChange) || "Sorry, I couldn't save that change. Which item should I update?";
      }
    }

    // 5. Confirmation-loop breaker: after a failed confirm_order or refused end_call,
    //    ask ONLY for the exact missing detail, and change phrasing if the same failure repeats.
    if (sawConfirmOrEndRefusal && !confirmedInThisTurn && !isConfirmed && cart.items.length > 0) {
      const missing = this.orderTools.getMissingCheckoutDetailPrompt(nowMs);
      if (this.lastConfirmFailureCode === missing.code) {
        this.consecutiveConfirmFailureCount++;
      } else {
        this.lastConfirmFailureCode = missing.code;
        this.consecutiveConfirmFailureCount = 1;
      }

      if (missing.code === "NAME_REQUIRED") {
        const hasGenericConfirm = GENERIC_CONFIRM_QUESTION_REGEX.test(replyText);
        const asksForName = /\bname\b/i.test(replyText);
        if (this.consecutiveConfirmFailureCount >= 2) {
          return "I still need your first name before I can confirm your order. What's your first name?";
        }
        if (hasGenericConfirm || !asksForName) {
          return "Before I can confirm your order, what name should I put it under?";
        }
      } else if (missing.code === "SCHEDULED_TIME_REQUIRED") {
        const hasGenericConfirm = GENERIC_CONFIRM_QUESTION_REGEX.test(replyText);
        const asksForTime = /\b(time|pick\s*up)\b/i.test(replyText);
        if (this.consecutiveConfirmFailureCount >= 2) {
          return `I still need a pickup time before I can confirm your order. ${missing.message}`;
        }
        if (hasGenericConfirm || !asksForTime) {
          return `Before I can confirm your order, ${missing.message}`;
        }
      }
    }

    return replyText;
  }

  private buildToolFallbackSpeech(executedToolLog: Array<Record<string, unknown>>): string {
    const last = executedToolLog[executedToolLog.length - 1];
    const lastOk = Boolean(last?.["ok"]);
    const data = (last?.["data"] ?? {}) as Record<string, unknown>;
    const rawMsg =
      typeof data["message"] === "string" && data["message"].trim()
        ? data["message"].trim()
        : typeof data["error"] === "string" && data["error"].trim()
          ? data["error"].trim()
          : "";

    // Never swallow a failed tool error into a generic "Got it..." line.
    if (!lastOk) {
      if (rawMsg) return rawMsg;
      const code = String(data["code"] ?? "");
      if (code === "NAME_REQUIRED") {
        return this.orderTools?.peekNameQuestion() ?? "What name should I put the order under?";
      }
      if (code === "SCHEDULED_TIME_REQUIRED") {
        return "We're closed right now. What time during our open hours would you like to pick up?";
      }
      if (code === "ORDER_NOT_CONFIRMED") {
        return "Your order isn't confirmed yet — would you like me to go ahead and place it?";
      }
      return "Sorry, I missed a detail there. Could you repeat that for me?";
    }

    if (last?.["name"] === "search_menu" && Array.isArray(data["matches"])) {
      const names = (data["matches"] as Array<Record<string, unknown>>)
        .slice(0, 3)
        .map((m) => String(m["name"] ?? ""))
        .filter(Boolean);
      if (names.length > 0) {
        const listStr =
          names.length === 1
            ? names[0]!
            : names.length === 2
              ? `${names[0]} and ${names[1]}`
              : `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
        return this.pickVariedLine([
          `We have ${listStr}. Do any of those sound good?`,
          `We've got ${listStr} — would you like to try one of those?`,
          `For that we have ${listStr}. Which one catches your eye?`,
        ]);
      }
    }

    if (last?.["name"] === "set_pickup_time" && typeof data["spokenPickupTime"] === "string") {
      return `Great, I have pickup set for ${data["spokenPickupTime"]}. ${this.pickVariedLine([
        "Anything else I can add?",
        "Does that look good to read back?",
      ])}`;
    }

    if (rawMsg) {
      if (/[?!]$/.test(rawMsg)) {
        return rawMsg;
      }
      const followUp = this.pickVariedLine([
        "Anything else for you?",
        "Can I get you anything else?",
        "What else would you like to add?",
      ]);
      return `${rawMsg} ${followUp}`;
    }

    return this.pickVariedLine([
      "All set there. Anything else I can get you?",
      "Got that down. What else can I add?",
      "Sounds good. Anything else for your order?",
    ]);
  }

  /**
   * Section 10 & Fix 4 (fewer wasted retries):
   * - On a follow-up round after tools already executed (`hasExecutedTools`), do NOT burn another
   *   4 s retrying on timeout — throw immediately so `handleCallerTurn` speaks the tool result directly.
   * - On Round 0, retry once on timeout/error using a tighter timeout cap (`<= 2500 ms`) and
   *   smaller `maxTokens: 100` so a retry never adds a full extra 4 s wait.
   */
  private async callLlmWithRetryAndFallback(
    messages: LlmMessage[],
    tools: typeof ORDER_TOOL_DEFINITIONS,
    signal: AbortSignal,
    round: number,
    onTriggerFiller: () => void,
    breakdown: TurnLatencyBreakdown,
    hasExecutedTools = false
  ): Promise<LlmResponse> {
    const modelsToTry = hasExecutedTools ? [this.deps.config.llmModel] : [this.deps.config.llmModel, this.deps.config.llmModel];
    if (!hasExecutedTools && this.deps.config.llmFallbackModel) {
      modelsToTry.push(this.deps.config.llmFallbackModel);
    } else if (!hasExecutedTools) {
      // One more quiet try before we ask the caller to repeat. A configured fallback
      // model already is that extra try, so we don't add another one in front of it.
      modelsToTry.push(this.deps.config.llmModel);
    }

    let lastError: unknown;

    for (let attempt = 0; attempt < modelsToTry.length; attempt++) {
      const model = modelsToTry[attempt]!;
      const retryCap =
        attempt === 1 ? LLM_RETRY_TIMEOUT_CAP_MS : LLM_SECOND_RETRY_TIMEOUT_CAP_MS;
      const attemptTimeoutMs =
        attempt > 0
          ? Math.min(this.deps.config.llmTimeoutMs, retryCap)
          : this.deps.config.llmTimeoutMs;
      const attemptMaxTokens = attempt === 0 ? 140 : attempt === 1 ? 100 : 90;

      breakdown.llmAttempts++;
      try {
        return await this.deps.llm.respond(messages, tools, {
          model,
          temperature: 0.2,
          maxTokens: attemptMaxTokens,
          timeoutMs: attemptTimeoutMs,
          signal,
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
        });
      } catch (err) {
        if (signal.aborted || err instanceof WorkersAiQuotaError) {
          throw err;
        }
        lastError = err;
        logStructured("warn", "llm.attempt_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          round,
          attempt: attempt + 1,
          model,
          timeout_ms: attemptTimeoutMs,
          is_timeout: err instanceof LlmTimeoutError,
          error_name: err instanceof Error ? err.name : typeof err,
          error: err instanceof Error ? err.message : String(err),
        });

        // Fire filler non-blocking so retry starts immediately instead of waiting on TTS
        if (attempt < modelsToTry.length - 1) {
          onTriggerFiller();
        }
      }
    }

    throw lastError;
  }

  private getFillerCacheKey(): string {
    return `filler:${ttsCacheFingerprint(this.deps.config)}:v1`;
  }

  private recordTtsUsage(result: TtsResult): void {
    const provider = result.provider === "cartesia" && !result.fallbackUsed ? "cartesia" : "workers-ai";
    this.metrics.addTtsChars(result.characters, provider);
  }

  private async prewarmFillerAudio(): Promise<void> {
    const fillerKey = this.getFillerCacheKey();
    const existing = this.cachedFillerAudio ?? this.deps.fillerAudioCache?.get(fillerKey) ?? null;
    if (existing) {
      this.cachedFillerAudio = existing;
      return;
    }
    try {
      const ttsRes = await this.deps.tts.speak(CACHED_LINES.filler, {
        model: this.deps.config.ttsModel,
        voice: this.deps.config.ttsVoice,
        format: "mulaw",
        rate: 8000,
      });
      this.recordTtsUsage(ttsRes);
      if (ttsRes.audio.byteLength > 0) {
        this.cachedFillerAudio = ttsRes.audio;
        if (!ttsRes.fallbackUsed && this.deps.fillerAudioCache) {
          if (this.deps.fillerAudioCache.size >= 16) {
            const oldest = this.deps.fillerAudioCache.keys().next().value;
            if (oldest) this.deps.fillerAudioCache.delete(oldest);
          }
          this.deps.fillerAudioCache.set(fillerKey, ttsRes.audio);
        }
      }
    } catch {
      // Best-effort prewarm; playFillerPhrase can still synthesize on demand
    }
  }

  private async playFillerPhrase(signal: AbortSignal, onSent?: () => void): Promise<void> {
    if (signal.aborted) return;
    const fillerKey = this.getFillerCacheKey();
    try {
      let audio = this.cachedFillerAudio ?? this.deps.fillerAudioCache?.get(fillerKey) ?? null;
      if (!audio && this.fillerPrewarmPromise) {
        await Promise.race([
          this.fillerPrewarmPromise,
          new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        if (signal.aborted) return;
        audio = this.cachedFillerAudio ?? this.deps.fillerAudioCache?.get(fillerKey) ?? null;
      }
      if (!audio) {
        const ttsRes = await this.deps.tts.speak(CACHED_LINES.filler, {
          model: this.deps.config.ttsModel,
          voice: this.deps.config.ttsVoice,
          format: "mulaw",
          rate: 8000,
          signal,
        });
        this.recordTtsUsage(ttsRes);
        audio = ttsRes.audio;
        if (audio.byteLength > 0) {
          this.cachedFillerAudio = audio;
          if (!ttsRes.fallbackUsed && this.deps.fillerAudioCache) {
            if (this.deps.fillerAudioCache.size >= 16) {
              const oldest = this.deps.fillerAudioCache.keys().next().value;
              if (oldest) this.deps.fillerAudioCache.delete(oldest);
            }
            this.deps.fillerAudioCache.set(fillerKey, audio);
          }
        }
      }
      if (signal.aborted || !audio || audio.byteLength === 0) return;
      onSent?.();
      this.sendMulawAudio(audio, `filler:${this.turnSeq}:end`);
    } catch {
      // Best-effort filler
    }
  }

  private formatCompactCartSummary(cart: Cart): string {
    const parts: string[] = [];
    if (cart.items.length === 0) {
      parts.push("items=none");
    } else {
      const itemsDesc = cart.items
        .map((it) => {
          const size = it.sizeCopy ? ` (${it.sizeCopy})` : "";
          const mods =
            it.modifiers.length > 0
              ? ` [${it.modifiers.map((m) => m.nameCopy).join(", ")}]`
              : "";
          const note = it.note ? ` note="${it.note}"` : "";
          return `${it.qty}x ${it.nameCopy}${size}${mods}${note}`;
        })
        .join("; ");
      parts.push(`items=${itemsDesc}`);
    }
    if (cart.customerFirstName) parts.push(`name=${cart.customerFirstName}`);
    if (cart.pickupAt) {
      parts.push(`pickup=${cart.isScheduled ? "scheduled" : "asap"}@${cart.pickupAt}`);
    }
    return parts.join(" | ");
  }

  private formatCheckoutGuidance(nowMs: number): string {
    if (!this.orderTools) return "";
    const state = this.orderTools.getCheckoutState(nowMs);
    const confirmed = this.orderTools.getConfirmedOrder();
    switch (state) {
      case "confirmed":
        return `CHECKOUT STATE: confirmed (Order #${confirmed?.orderNumber ?? ""}). If the caller asks for the order number, say that number only. If they change the name or add/remove items, call set_name / add_item / change_item so the submitted order is updated; never claim an edit succeeded unless the tool returns ok. Do NOT call confirm_order again unless a tool just changed the submitted order. On "no thanks", "that'll be all", or "that was it", say one goodbye and call end_call. Do not goodbye while they are still asking a follow-up.`;
      case "awaiting_confirmation":
        return "CHECKOUT STATE: awaiting_confirmation (read_back already delivered). If the caller confirms, call confirm_order(caller_confirmed=true) right away and do NOT call end_call. If they want a change, update the cart first.";
      case "needs_readback":
        return "CHECKOUT STATE: ready_for_readback (items, name, and pickup time are ready). When the caller is done adding items, call read_back — never recite totals yourself and never call confirm_order before read_back.";
      case "needs_name":
        return "CHECKOUT STATE: needs_name. When the caller is done adding items, ask for their first name and call set_name, then call read_back.";
      case "needs_pickup_time":
        return "CHECKOUT STATE: needs_pickup_time (restaurant is closed for immediate pickup). Ask for a scheduled pickup time during opening hours and call set_pickup_time, then call read_back.";
      default:
        return "CHECKOUT STATE: empty. Use search_menu and add_item when the caller asks about or orders items.";
    }
  }

  private isPureCheckoutUtterance(text: string): boolean {
    const cleaned = text.trim();
    if (!cleaned) return false;
    if (CALLER_MENU_QUESTION_REGEX.test(cleaned)) return false;
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length > 8) return false;
    return (
      isAffirmativeReadbackReply(cleaned) ||
      extractSpokenPickupTime(cleaned) !== null ||
      /^(my name is|it'?s|this is|nothing|that'?s all|that'?s it|no thanks|no,?\s*that'?s|nope|goodbye|bye|cancel)/i.test(
        cleaned
      ) ||
      words.length <= 2
    );
  }

  private buildTurnMessages(redactedText: string, nowMs: number): LlmMessage[] {
    const recentHistory = this.sliceRecentHistory();
    const messages: LlmMessage[] = [];

    if (this.activeMenu) {
      const extraIds: string[] = [];
      const pending = this.orderTools?.getPendingItemSelection();
      const cart = this.orderTools?.getCart();
      const hasCartItems = Boolean(cart && cart.items.length > 0);
      const isCheckoutTurn = hasCartItems && !pending && this.isPureCheckoutUtterance(redactedText);

      if (pending) {
        extraIds.push(pending.itemId);
      }
      if (cart) {
        for (const item of cart.items) {
          extraIds.push(item.itemRef);
        }
      }
      if (!isCheckoutTurn) {
        for (const discussedId of this.discussedItemIds) {
          extraIds.push(discussedId);
        }
      }

      const awaitingPendingSide = Boolean(
        pending &&
          pending.missingGroupName?.toLowerCase().includes("side") &&
          !isExplicitPendingRejection(redactedText, pending, this.activeMenu.menu)
      );
      const asksOnlySideChoice =
        awaitingPendingSide && Boolean(this.orderTools?.matchPendingMissingOption(redactedText));

      const { systemPrompt, matchedItems } = buildMenuQaSystemPrompt(
        this.ctx.restaurant,
        this.activeMenu.menu,
        redactedText,
        new Date(nowMs),
        {
          extraItemIds: extraIds,
          includeSearchMatches: !isCheckoutTurn && !asksOnlySideChoice,
          maxSearchMatches: hasCartItems || pending ? 4 : 6,
          compactContext: hasCartItems || Boolean(pending),
        }
      );
      this.rememberDiscussedItemIds(matchedItems.map((m) => m.item.id));

      const queuedItems = this.orderTools?.getQueuedItemRequests() ?? [];
      const pendingLine = pending
        ? `\nPENDING ITEM AWAITING CHOICE: ${pending.itemName} (id=${pending.itemId}${
            pending.sizeSoFar ? `, size=${pending.sizeSoFar}` : ""
          }${
            pending.modifiersSoFar.length > 0
              ? `, choices_so_far=[${pending.modifiersSoFar.join(", ")}]`
              : ""
          }${
            pending.missingGroupName
              ? `, missing=${pending.missingGroupName}: ${(pending.missingOptions ?? []).join(", ")}`
              : ""
          }).${
            queuedItems.length > 0
              ? ` QUEUED NEXT AFTER THIS ITEM: ${queuedItems.map((q) => q.itemName).join(", ")}.`
              : ""
          } When the caller answers with a choice like "medium" or "onion rings", call add_item for "${pending.itemName}" with their chosen modifiers. If the caller names another dish (like "I'll have the wings"), call add_item for that dish so it is queued while keeping "${pending.itemName}" — NEVER drop "${pending.itemName}" unless the caller explicitly rejects or swaps it.`
        : "";

      const recentOrders = this.orderTools?.getRecentCallerOrders() ?? [];
      const recentOrderLine =
        recentOrders.length > 0
          ? `\nRECENT SUBMITTED ORDERS FROM THIS CALLER (last 60 min): ${recentOrders
              .map(
                (order) =>
                  `#${order.orderNumber} status=${order.status} name=${order.customerFirstName} items=${order.items
                    .map((item) => `${item.qty}x ${item.nameCopy}`)
                    .join(", ")}`
              )
              .join(" | ")}. If the caller says they already ordered, call lookup_recent_orders and NEVER say the order is still sitting in the cart or silently add a duplicate.`
          : this.ctx.callbackHash
            ? `\nRECENT SUBMITTED ORDERS FROM THIS CALLER (last 60 min): none found. If they say they already ordered, call lookup_recent_orders and honestly say no recent order was found.`
            : "";

      const cartSummary = this.orderTools
        ? `\nCURRENT CART: ${this.formatCompactCartSummary(this.orderTools.getCart())}${pendingLine}${recentOrderLine}\n${this.formatCheckoutGuidance(nowMs)}\nUse the provided tools for cart changes, pickup times, read-backs, and confirmation. Never compute totals or tax yourself, never claim an order is confirmed without confirm_order succeeding, and never output raw JSON as text.`
        : "";
      messages.push({ role: "system", content: systemPrompt + cartSummary });
    } else {
      messages.push({
        role: "system",
        content: `You are the phone assistant for ${this.ctx.restaurant.name}. The menu is temporarily unavailable; apologize briefly in one sentence and offer to transfer to staff.`,
      });
    }

    messages.push(...recentHistory, { role: "user", content: redactedText });
    return messages;
  }

  private async synthesizeSentenceWithRetry(
    sentence: string,
    signal: AbortSignal,
    onAudioChunk?: (chunk: Uint8Array) => void
  ): Promise<{ result: TtsResult | null; interrupted: boolean; streamedToCallback: boolean }> {
    for (let ttsAttempt = 0; ttsAttempt < 2; ttsAttempt++) {
      if (signal.aborted) {
        return { result: null, interrupted: true, streamedToCallback: false };
      }
      let emittedToCallback = false;
      try {
        const synthesized = await this.deps.tts.speak(sentence, {
          model: this.deps.config.ttsModel,
          voice: this.deps.config.ttsVoice,
          format: "mulaw",
          rate: 8000,
          signal,
          onAudioChunk: onAudioChunk
            ? (chunk) => {
                if (signal.aborted || chunk.byteLength === 0) return;
                emittedToCallback = true;
                onAudioChunk(chunk);
              }
            : undefined,
        });
        return {
          result: synthesized,
          interrupted: false,
          streamedToCallback: emittedToCallback,
        };
      } catch (err) {
        if (signal.aborted) {
          return { result: null, interrupted: true, streamedToCallback: emittedToCallback };
        }
        logStructured("warn", "tts.attempt_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          attempt: ttsAttempt + 1,
          error: err instanceof Error ? err.message : String(err),
        });
        // If partial audio was already sent to Twilio before failing, do not retry mid-sentence
        if (emittedToCallback) {
          return { result: null, interrupted: false, streamedToCallback: true };
        }
      }
    }
    return { result: null, interrupted: false, streamedToCallback: false };
  }

  /**
   * Streams outbound TTS audio to Twilio as soon as the first audio bytes arrive (`onAudioChunk`
   * -> immediate 160-byte / 20 ms mu-law frames) instead of waiting for the full reply to finish
   * downloading. If the TTS backend cannot stream incrementally, falls back to 2-part pipelining
   * (`[firstSentence, restOfReply]`) so the first sentence starts playing immediately while the
   * rest synthesizes in parallel. Keeps barge-in abort working at every chunk boundary.
   */
  private async speakAgentReply(
    replyText: string,
    callerEotMs: number,
    llmStartMs: number,
    signal: AbortSignal,
    toolCalls?: Array<Record<string, unknown>>,
    breakdown?: TurnLatencyBreakdown
  ): Promise<SpokenPlaybackInfo> {
    const useTwoPartPipelining =
      !this.ttsSupportsStreaming || Boolean(this.deps.preferFirstSentencePipelining);
    const chunks = useTwoPartPipelining
      ? splitFirstSentenceAndRest(replyText, 140)
      : groupSentencesForTts(replyText, 1200);

    if (chunks.length === 0) {
      return {
        turnId: null,
        lastMarkName: null,
        totalAudioBytes: 0,
        interrupted: false,
        heardUntilMs: null,
        heardText: "",
      };
    }

    const agentSeq = this.turnSeq++;
    const agentTurnId = crypto.randomUUID();
    const turnStartedMs = Math.max(0, this.nowMs() - this.startedAtMs);
    const estimatedFullDurationMs = Math.max(
      200,
      Math.round((replyText.length / ESTIMATED_SPEECH_CHARS_PER_SEC) * 1000)
    );
    let firstAudioSentMs: number | null = null;
    let firstTtsMs: number | null = null;
    let interrupted = false;
    let lastSentMarkName: string | null = null;
    let totalAudioBytes = 0;

    const ttsStartMs = this.nowMs();
    let residual = new Uint8Array(0);

    const recordFirstAudioIfNeeded = () => {
      if (firstAudioSentMs === null) {
        firstAudioSentMs = this.nowMs();
        firstTtsMs = Math.max(0, firstAudioSentMs - ttsStartMs);
        this.activeAgentPlayback = {
          turnId: agentTurnId,
          turnSeq: agentSeq,
          historyIndex: -1,
          fullText: replyText,
          playbackStartMs: firstAudioSentMs,
          totalAudioDurationMs: estimatedFullDurationMs,
          bargeInAtMs: null,
        };
      }
    };

    const pushStreamBytes = (incoming: Uint8Array) => {
      if (signal.aborted || incoming.byteLength === 0) return;
      totalAudioBytes += incoming.byteLength;
      if (!this.socket || !this.streamSid) {
        recordFirstAudioIfNeeded();
        return;
      }

      const combined = new Uint8Array(residual.byteLength + incoming.byteLength);
      if (residual.byteLength > 0) combined.set(residual, 0);
      combined.set(incoming, residual.byteLength);

      let offset = 0;
      while (offset + 160 <= combined.byteLength) {
        if (signal.aborted) return;
        this.isSpeaking = true;
        recordFirstAudioIfNeeded();
        this.deps.telephony.sendAudio(
          this.socket,
          this.streamSid,
          combined.subarray(offset, offset + 160)
        );
        offset += 160;
      }
      residual = offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0);
    };

    const flushStreamWithMark = (markName: string) => {
      if (signal.aborted) return;
      if (residual.byteLength > 0) {
        const padded = new Uint8Array(160).fill(0xff);
        padded.set(residual, 0);
        residual = new Uint8Array(0);
        if (this.socket && this.streamSid) {
          this.isSpeaking = true;
          recordFirstAudioIfNeeded();
          this.deps.telephony.sendAudio(this.socket, this.streamSid, padded);
        } else {
          recordFirstAudioIfNeeded();
        }
      }
      if (this.socket && this.streamSid) {
        this.isSpeaking = true;
        this.activePlaybackMarkName = markName;
        this.deps.telephony.mark(this.socket, this.streamSid, markName);
      }
      if (this.activeAgentPlayback && this.activeAgentPlayback.turnId === agentTurnId) {
        this.activeAgentPlayback.totalAudioDurationMs = Math.max(
          estimatedFullDurationMs,
          Math.round(mulawDurationSeconds(totalAudioBytes) * 1000)
        );
      }
      lastSentMarkName = markName;
    };

    // Kick off chunk 0 with live streaming straight to Twilio; if there is a 2nd chunk, kick it off
    // concurrently in the background (without interleaving frames into Twilio while chunk 0 streams).
    const synthesisPromises = chunks.map((chunk, idx) =>
      this.synthesizeSentenceWithRetry(chunk, signal, idx === 0 ? pushStreamBytes : undefined)
    );

    for (let i = 0; i < chunks.length; i++) {
      if (signal.aborted) {
        interrupted = true;
        break;
      }

      const isLast = i === chunks.length - 1;
      const markName = `turn:${agentSeq}:s${i}${isLast ? ":end" : ""}`;
      const outcome = await synthesisPromises[i]!;

      if (outcome.interrupted || signal.aborted) {
        interrupted = true;
        break;
      }
      if (!outcome.result) {
        this.outcome = "transfer";
        this.transferReason = "tts_failure";
        this.socket?.close(1000, "tts_failure");
        break;
      }

      // If the TTS backend returned a non-streaming slow blob (>1.5s), switch subsequent long
      // replies on this call to 2-part first-sentence pipelining automatically.
      if (outcome.result.streamed === false && outcome.result.firstAudioMs >= 1500) {
        this.ttsSupportsStreaming = false;
      }

      this.recordTtsUsage(outcome.result);

      // Forward buffered audio when this chunk wasn't already streamed incrementally via onAudioChunk
      if (!outcome.streamedToCallback && outcome.result.audio.byteLength > 0) {
        pushStreamBytes(outcome.result.audio);
      }
      if (isLast) {
        flushStreamWithMark(markName);
      }
    }

    const totalAudioDurationMs = Math.max(
      estimatedFullDurationMs,
      Math.round(mulawDurationSeconds(totalAudioBytes) * 1000)
    );
    let heardUntilMs: number | null = null;
    let heardText = replyText;

    if (interrupted) {
      if (firstAudioSentMs !== null) {
        const bargeInAt =
          this.activeAgentPlayback?.turnId === agentTurnId && this.activeAgentPlayback.bargeInAtMs !== null
            ? this.activeAgentPlayback.bargeInAtMs
            : this.nowMs();
        heardUntilMs = Math.max(0, Math.min(totalAudioDurationMs, Math.round(bargeInAt - firstAudioSentMs)));
        heardText = estimateHeardText(replyText, heardUntilMs, totalAudioDurationMs);
      } else {
        heardUntilMs = 0;
        heardText = "";
        this.unheardReplyText = replyText;
      }
      if (this.activeAgentPlayback?.turnId === agentTurnId) {
        this.activeAgentPlayback = null;
      }
    }

    const responseLatencyMs =
      firstAudioSentMs !== null ? Math.max(0, firstAudioSentMs - callerEotMs) : null;

    if (responseLatencyMs !== null && firstAudioSentMs !== null) {
      this.metrics.recordTurnLatency({
        turnSeq: agentSeq,
        callerEotMs,
        llmStartMs,
        firstAudioSentMs,
        responseLatencyMs,
      });

      logStructured("info", "turn.completed", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        turn_seq: agentSeq,
        response_latency_ms: responseLatencyMs,
        llm_rounds: breakdown?.llmRounds ?? 0,
        llm_attempts: breakdown?.llmAttempts ?? 0,
        llm_total_ms: breakdown?.llmTotalMs ?? 0,
        tool_total_ms: breakdown?.toolTotalMs ?? 0,
        tts_first_audio_ms: firstTtsMs,
        filler_played: breakdown?.fillerPlayed ?? false,
        interrupted,
        heard_until_ms: heardUntilMs,
      });
    }

    await this.flushPendingCallerTurnWrite();
    await this.deps.store.recordCallTurn({
      id: agentTurnId,
      callId: this.ctx.callId,
      restaurantId: this.ctx.restaurant.id,
      seq: agentSeq,
      speaker: "agent",
      textRedacted: redactCardNumbers(replyText),
      startedMs: turnStartedMs,
      endedMs: Math.max(turnStartedMs, this.nowMs() - this.startedAtMs),
      eotConfidence: null,
      eagerUsed: false,
      interrupted,
      heardUntilMs,
      responseLatencyMs,
      toolCalls: toolCalls ?? null,
      createdAt: new Date(this.nowMs()).toISOString(),
    });

    return {
      turnId: agentTurnId,
      lastMarkName: lastSentMarkName,
      totalAudioBytes,
      interrupted,
      heardUntilMs,
      heardText,
    };
  }

  private sendMulawAudio(audio: Uint8Array, markName: string): void {
    if (!this.socket || !this.streamSid) return;
    this.isSpeaking = true;
    this.activePlaybackMarkName = markName;

    const frames = chunkMulawFrames(audio, 160, true); // exact 20 ms frames padded with mu-law silence
    for (const frame of frames) {
      this.deps.telephony.sendAudio(this.socket, this.streamSid, frame);
    }
    this.deps.telephony.mark(this.socket, this.streamSid, markName);
  }

  /**
   * Step 13: Clean up STT session, save unconfirmed draft if call dropped mid-order (Section 10),
   * summarize latency & neurons, and persist to D1.
   */
  async finalize(reason: string): Promise<CallMetricsSummary> {
    if (this.finalized) {
      const dur = Math.max(0, Math.round((this.nowMs() - this.startedAtMs) / 1000));
      return this.metrics.summarize(dur);
    }

    this.finalized = true;
    this.resolvePendingCloseDrain(false);
    this.currentTurnAbort?.abort();
    await this.pendingTurnPromise.catch(() => {});

    if (this.unsubscribeStt) {
      this.unsubscribeStt();
      this.unsubscribeStt = null;
    }
    if (this.sttSession) {
      await this.sttSession.close();
      this.sttSession = null;
    }

    // Section 10 Dropped call rule: keep draft for review, NEVER send; confirmed order stands
    if (this.orderTools) {
      if (this.orderTools.getConfirmedOrder()) {
        this.outcome = "order";
      } else if (this.orderTools.getCart().items.length > 0) {
        await this.orderTools.saveDraftIfUnconfirmed();
        if (this.outcome === "question") {
          this.outcome = "abandoned";
        }
      }
    }

    if (!this.streamAuthenticated && this.outcome === "question") {
      this.outcome = "error";
    }

    const endedAtMs = this.nowMs();
    const durationS = Math.max(0, Math.round((endedAtMs - this.startedAtMs) / 1000));
    const endedAt = new Date(endedAtMs).toISOString();
    const utcDate = endedAt.slice(0, 10);
    const retentionUntil = computeRetentionUntil(
      new Date(endedAtMs),
      this.deps.config.retentionDays
    );
    const summary = this.metrics.summarize(durationS);

    let recordingR2Key: string | null = null;
    if (this.deps.store.isRecordingEnabled() && this.recordedInboundMulaw.length > 0) {
      const totalLen = this.recordedInboundMulaw.reduce((s, c) => s + c.byteLength, 0);
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const chunk of this.recordedInboundMulaw) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const key = `${this.ctx.restaurant.id}/recordings/${this.ctx.callId}.mulaw`;
      recordingR2Key = await this.deps.store.saveCallRecording(key, merged);
    }

    // Do not overwrite an already-finalized valid call row if a later unauthenticated/replayed socket is rejected
    let shouldPersistFinalization = true;
    if (!this.streamAuthenticated) {
      const existing = await this.deps.store.getCallByProviderId(this.ctx.providerCallId);
      if (existing?.endedAt) {
        shouldPersistFinalization = false;
      }
    }

    if (shouldPersistFinalization) {
      await this.deps.store.finalizeCall(this.ctx.callId, this.ctx.restaurant.id, utcDate, {
        endedAt,
        durationS,
        outcome: this.outcome,
        transferReason: this.transferReason,
        menuSnapshotId: this.activeMenu?.snapshotId ?? null,
        recordingR2Key,
        retentionUntil,
        metrics: summary,
      });
    }

    logStructured("info", "call.finalized", {
      restaurantId: this.ctx.restaurant.id,
      callId: this.ctx.callId,
      reason,
      outcome: this.outcome,
      transfer_reason: this.transferReason,
      recording_enabled: this.deps.store.isRecordingEnabled(),
      recording_r2_key: recordingR2Key,
      duration_s: durationS,
      latency_p50_ms: summary.latencyP50Ms,
      latency_p95_ms: summary.latencyP95Ms,
      neurons_used: summary.totalNeurons,
      tts_chars: summary.ttsChars,
      cartesia_tts_chars: summary.cartesiaTtsChars,
      tts_neurons: summary.ttsNeurons,
      cartesia_est_cost_microusd: summary.cartesiaEstCostMicrousd,
      est_cost_microusd: summary.estCostMicrousd,
    });

    this.deps.onFinalized?.();
    return summary;
  }
}
