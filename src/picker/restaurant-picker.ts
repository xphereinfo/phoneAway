import type { PickerGroup, PickerOption } from "../types/domain.js";

const DIGIT_WORDS: Record<string, string> = {
  "0": "0",
  zero: "0",
  oh: "0",
  "1": "1",
  one: "1",
  won: "1",
  "2": "2",
  two: "2",
  too: "2",
  "3": "3",
  three: "3",
  "4": "4",
  four: "4",
  "5": "5",
  five: "5",
  "6": "6",
  six: "6",
  "7": "7",
  seven: "7",
  "8": "8",
  eight: "8",
  "9": "9",
  nine: "9",
};

export type PickerMatch =
  | { kind: "matched"; option: PickerOption }
  | { kind: "invalid" }
  | { kind: "empty" };

function normalizeSpeech(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function optionNeedles(option: PickerOption): string[] {
  const needles = new Set<string>();
  needles.add(normalizeSpeech(option.spokenName));
  needles.add(normalizeSpeech(option.digit));
  for (const alias of option.aliases) {
    const normalized = normalizeSpeech(alias);
    if (normalized) needles.add(normalized);
  }
  return [...needles].filter((n) => n.length > 0);
}

/**
 * Builds the picker prompt from configured options. Adding a restaurant is a
 * data change: the spoken list is never hard-coded.
 */
export function buildPickerPrompt(group: PickerGroup, prefix?: string): string {
  const options = [...group.options].sort((a, b) => a.sortOrder - b.sortOrder);
  if (options.length === 0) {
    return prefix ?? "Sorry, no restaurants are available on this number right now.";
  }

  const parts = options.map((option, index) => {
    const label = `${option.digit} for ${option.spokenName}`;
    if (index === 0) return `Press ${label}`;
    if (index === options.length - 1) return `or ${label}`;
    return label;
  });

  const body = `${parts.join(", ")}. You can also say the number or the restaurant name.`;
  return prefix ? `${prefix} ${body}` : body;
}

export function buildPickerHints(group: PickerGroup): string {
  const hints = new Set<string>();
  for (const option of group.options) {
    hints.add(option.digit);
    hints.add(option.spokenName);
    for (const alias of option.aliases) hints.add(alias);
  }
  for (const word of ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]) {
    if (group.options.some((o) => DIGIT_WORDS[word] === o.digit)) hints.add(word);
  }
  return [...hints].join(", ");
}

export function matchPickerInput(
  group: PickerGroup,
  digits: string | null | undefined,
  speech: string | null | undefined
): PickerMatch {
  const digitInput = (digits ?? "").trim();
  const speechInput = (speech ?? "").trim();
  if (!digitInput && !speechInput) return { kind: "empty" };

  if (digitInput) {
    const digit = digitInput.replace(/\D/g, "").slice(0, 1);
    const byDigit = group.options.find((option) => option.digit === digit);
    if (byDigit) return { kind: "matched", option: byDigit };
    if (!speechInput) return { kind: "invalid" };
  }

  const normalized = normalizeSpeech(speechInput);
  if (!normalized) return { kind: "invalid" };

  const tokens = normalized.split(" ");
  for (const token of tokens) {
    const mapped = DIGIT_WORDS[token];
    if (!mapped) continue;
    const bySpokenDigit = group.options.find((option) => option.digit === mapped);
    if (bySpokenDigit && (tokens.length <= 3 || tokens.includes("press") || tokens.includes("option"))) {
      return { kind: "matched", option: bySpokenDigit };
    }
  }

  if (DIGIT_WORDS[normalized]) {
    const bySpokenDigit = group.options.find((option) => option.digit === DIGIT_WORDS[normalized]);
    if (bySpokenDigit) return { kind: "matched", option: bySpokenDigit };
  }

  let best: { option: PickerOption; length: number } | null = null;
  for (const option of group.options) {
    for (const needle of optionNeedles(option)) {
      if (needle.length < 2) continue;
      if (normalized === needle || normalized.includes(needle)) {
        if (!best || needle.length > best.length) {
          best = { option, length: needle.length };
        }
      }
    }
  }
  if (best) return { kind: "matched", option: best.option };

  return { kind: "invalid" };
}

export function pickerFallbackText(group: PickerGroup, transferAvailable: boolean): string {
  const options = buildPickerPrompt(group);
  if (transferAvailable) {
    return `I still didn't get a restaurant choice. ${options} Or stay on the line and I'll try to connect you.`;
  }
  return `I still didn't get a restaurant choice. ${options} Please call back when you're ready. Goodbye.`;
}
