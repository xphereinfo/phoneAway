/**
 * Spoken phrasing for orders. Variants change the wording only.
 * Prices, names, item facts, and modifier meaning stay exactly what was stored.
 */

const COOK_TEMPS = new Set(["medium rare", "medium", "medium well", "well done"]);

const NAME_QUESTIONS = [
  "What name should I put the order under?",
  "Whose name should I put on the order?",
  "What name can I put this order under?",
  "Can I get a name for the order?",
];

const READBACK_OPENERS = [
  (name: string) => `Okay, let me read that back for ${name}.`,
  (name: string) => `Alright, here's what I have for ${name}.`,
  (name: string) => `Let me make sure I've got this right for ${name}.`,
  (name: string) => `So, ${name}, let me run through the order.`,
];

export function phraseVariantIndex(seed: string, count: number): number {
  if (count <= 1) return 0;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (Math.imul(hash, 33) + seed.charCodeAt(i)) >>> 0;
  }
  return hash % count;
}

export function nameQuestionVariant(seed: string, shift: number, failedAttempts: number): string {
  if (failedAttempts >= 2) {
    return "Sorry, I didn't catch that. Could you spell your first name for me?";
  }
  const index = (phraseVariantIndex(seed, NAME_QUESTIONS.length) + shift) % NAME_QUESTIONS.length;
  return NAME_QUESTIONS[index]!;
}

export function readbackOpener(customerFirstName: string | null, seed: string): string {
  if (!customerFirstName) {
    const nameless = [
      "Okay, let me read that back.",
      "Alright, here's what I have.",
      "Let me make sure I've got this right.",
      "Let me run through the order.",
    ];
    return nameless[phraseVariantIndex(seed, nameless.length)]!;
  }
  const index = phraseVariantIndex(`${seed}:readback`, READBACK_OPENERS.length);
  return READBACK_OPENERS[index]!(customerFirstName);
}

export function confirmationLine(input: {
  customerFirstName: string;
  orderNumber: number;
  pickupPhrase: string;
  totalSpoken: string;
  seed: string;
}): string {
  const { customerFirstName, orderNumber, pickupPhrase, totalSpoken } = input;
  const lines = [
    `You're all set, ${customerFirstName}. Your order number is ${orderNumber}, ${pickupPhrase}, and you'll pay ${totalSpoken} at pickup. Is there anything else I can help you with?`,
    `You're all set, ${customerFirstName}. Order number ${orderNumber} is confirmed, ${pickupPhrase}, and you'll pay ${totalSpoken} at pickup. Is there anything else I can help with?`,
    `You're all set, ${customerFirstName}. That's order number ${orderNumber}, ${pickupPhrase}. The total is ${totalSpoken}, pay at pickup. Is there anything else I can get for you?`,
    `You're all set, ${customerFirstName}. I've got order number ${orderNumber} for you, ${pickupPhrase}, and you'll pay ${totalSpoken} at pickup. Is there anything else before you go?`,
  ];
  return lines[phraseVariantIndex(`${input.seed}:confirm`, lines.length)]!;
}

function speakModifierName(name: string): string {
  const lower = name.trim().toLowerCase();
  if (!lower) return "";
  if (COOK_TEMPS.has(lower)) return `cooked ${lower}`;
  if (/^no\s+/.test(lower)) return lower;
  if (/^hold\s+/.test(lower)) return lower.replace(/^hold\s+the\s+/, "no ").replace(/^hold\s+/, "no ");
  return `with ${lower}`;
}

function speakNotePiece(piece: string): string {
  const lower = piece.trim().toLowerCase();
  if (!lower) return "";
  if (/^hold\s+/.test(lower)) return lower.replace(/^hold\s+the\s+/, "no ").replace(/^hold\s+/, "no ");
  if (/^without\s+/.test(lower)) return lower.replace(/^without\s+/, "no ");
  return lower;
}

/**
 * Every modifier and kitchen note, in the order a person at the counter would say them.
 * Cook temperature first, then sides and other options, then notes. Nothing is dropped.
 */
export function speakOrderDetails(
  modifiers: Array<{ nameCopy: string }>,
  note: string | null | undefined
): string {
  const cooked: string[] = [];
  const rest: string[] = [];
  const seen = new Set<string>();
  const push = (bucket: string[], phrase: string) => {
    const key = phrase.toLowerCase();
    if (!phrase || seen.has(key)) return;
    seen.add(key);
    bucket.push(phrase);
  };
  for (const modifier of modifiers) {
    const spoken = speakModifierName(modifier.nameCopy);
    if (spoken.startsWith("cooked ")) push(cooked, spoken);
    else push(rest, spoken);
  }
  if (note) {
    for (const piece of note.split(/\s*,\s*/)) {
      push(rest, speakNotePiece(piece));
    }
  }
  return [...cooked, ...rest].join(", ");
}

export function speakItemPhrase(
  item: {
    qty?: number;
    nameCopy?: string;
    sizeCopy?: string | null;
    modifiers?: Array<{ nameCopy: string }>;
    note?: string | null;
  },
  qtyStyle: "a" | "one" = "a"
): string {
  const qty = item.qty ?? 1;
  const qtyPrefix = qty === 1 ? (qtyStyle === "one" ? "one" : "a") : String(qty);
  const sizePrefix = item.sizeCopy ? `${item.sizeCopy} ` : "";
  const details = speakOrderDetails(item.modifiers ?? [], item.note);
  const detailPart = details ? `, ${details}` : "";
  return `${qtyPrefix} ${sizePrefix}${item.nameCopy ?? ""}${detailPart}`.replace(/\s+/g, " ").trim();
}
