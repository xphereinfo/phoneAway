/**
 * Natural spoken formatting for phone TTS (Sections 4, 8.3, 9, D8).
 * Prices come from deterministic code and are formatted the way people speak them
 * ("twelve ninety-nine", not "dollar sign twelve point nine nine").
 */

const ONES = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];

const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function twoDigitToWords(n: number): string {
  if (n < 20) return ONES[n] ?? String(n);
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o === 0 ? TENS[t]! : `${TENS[t]}-${ONES[o]}`;
}

function intToWords(n: number): string {
  if (n < 100) return twoDigitToWords(n);
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rem = n % 100;
    return rem === 0
      ? `${ONES[hundreds]} hundred`
      : `${ONES[hundreds]} hundred ${twoDigitToWords(rem)}`;
  }
  const thousands = Math.floor(n / 1000);
  const rem = n % 1000;
  return rem === 0
    ? `${intToWords(thousands)} thousand`
    : `${intToWords(thousands)} thousand ${intToWords(rem)}`;
}

/**
 * Formats an integer-cent price into natural spoken English:
 * - 1299 -> "twelve ninety-nine"
 * - 1200 -> "twelve dollars"
 * - 100  -> "one dollar"
 * - 850  -> "eight fifty"
 * - 505  -> "five oh five"
 * - 75   -> "seventy-five cents"
 * - 0    -> "free"
 */
export function formatPriceSpoken(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new Error(`Price must be a non-negative integer in cents, got ${cents}`);
  }
  if (cents === 0) return "free";

  const dollars = Math.floor(cents / 100);
  const remCents = cents % 100;

  if (dollars === 0) {
    return `${twoDigitToWords(remCents)} ${remCents === 1 ? "cent" : "cents"}`;
  }

  const dollarWords = intToWords(dollars);
  if (remCents === 0) {
    return `${dollarWords} ${dollars === 1 ? "dollar" : "dollars"}`;
  }
  if (remCents < 10) {
    return `${dollarWords} oh ${ONES[remCents]}`;
  }
  return `${dollarWords} ${twoDigitToWords(remCents)}`;
}

/**
 * Builds the greeting spoken immediately at call start (Section 7 Step 5, Section 9, Section 15, D8).
 * Always includes:
 * 1. Recording notice before any conversation (all-party consent).
 * 2. Brief disclosure that the caller is speaking with an automated assistant (D8).
 */
export function buildGreetingText(restaurantName: string): string {
  return `Thanks for calling ${restaurantName}. This call may be recorded, and you're speaking with our automated assistant. How can I help you today?`;
}

/**
 * Proposed Tap Away standard phone allergen line (Section 9, Table 14, MN-6).
 */
export const ALLERGY_POLICY_LINE =
  "I can read you what the restaurant lists for this item, but I can't guarantee it is free of any allergen. If you have an allergy, I can add a note to your order, and the restaurant can confirm with you.";

/**
 * Pre-rendered graceful fallback lines (Section 8.2 & Section 10).
 */
export const CACHED_LINES = {
  filler: "One moment.",
  silencePrompt: "Are you still there?",
  silenceGoodbye: "I'll let you go. Call back any time.",
  quotaFallback: "Sorry, I'm having trouble on my side. Let me get someone for you.",
  quotaFallbackNoTransfer:
    "Sorry, I'm having trouble on my side right now. Please try calling back in a few minutes.",
  unknownNumber: "Sorry, this number is not currently configured for a restaurant. Goodbye.",
  transferring: "Let me get someone from the restaurant for you right now.",
} as const;

/**
 * Normalizes reply text before sending to Deepgram Aura-2 TTS so it sounds natural
 * rather than robotic/literal (strips markdown/bullets, expands `$12.99` to spoken prices,
 * turns `&` into `and`, replaces stiff semicolons/parentheses with natural commas).
 */
export function prepareTextForTts(text: string): string {
  let out = text.trim();
  if (!out) return "";

  // Strip stray markdown formatting and list bullets if emitted by the LLM
  out = out
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "");

  // Convert any literal dollar amounts ($12.99 or $12) to natural spoken words
  out = out.replace(/\$(\d+)(?:\.(\d{1,2}))?/g, (_match, dollarsStr: string, centsStr?: string) => {
    const dollars = Number(dollarsStr);
    const cents = centsStr ? Number(centsStr.padEnd(2, "0")) : 0;
    const totalCents = dollars * 100 + cents;
    if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > 100_000_00) {
      return _match;
    }
    return formatPriceSpoken(totalCents);
  });

  // Replace awkward symbols with natural spoken punctuation/words for Aura-2 prosody
  out = out
    .replace(/\s*&\s*/g, " and ")
    .replace(/(\d+)\s*"/g, "$1 inch")
    .replace(/;\s*/g, ", ")
    .replace(/\(\s*note:\s*([^)]+)\)/gi, ", with note: $1")
    .replace(/\s*\(([^)]+)\)/g, ", $1")
    .replace(/\s*—\s*/g, ", ")
    .replace(/\s+/g, " ")
    .replace(/\s+([,?!.])/g, "$1")
    .trim();

  return out;
}
