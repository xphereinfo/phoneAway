/**
 * Privacy, redaction, and retention helpers (Sections 9, 13, 15, D12).
 * - Caller phone numbers stored only as SHA-256 hash + masked last-4 form.
 * - Card-like digit runs (13 to 19 digits, even separated by spaces/dashes) removed before storage.
 * - Default recording & transcript retention is 30 days (D12).
 */

/**
 * Masks an E.164 or formatted phone number to reveal only the last 4 digits.
 */
export function maskPhoneNumber(phone: string | null | undefined): string {
  if (!phone) return "unknown";
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "***";
  const last4 = digits.slice(-4);
  return `***-***-${last4}`;
}

/**
 * Computes a salted SHA-256 hex hash of a phone number scoped to a restaurant (R9/R10).
 */
export async function hashPhoneNumber(
  e164: string,
  restaurantId: string,
  salt: string
): Promise<string> {
  const normalized = e164.replace(/[^\d+]/g, "");
  const payload = `${salt}:${restaurantId}:${normalized}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Detects and redacts payment-card-like digit runs (13 to 19 digits, optionally separated
 * by spaces or hyphens) so card numbers never enter transcripts or logs (Section 9 & 15).
 */
const CARD_LIKE_RUN_REGEX = /\b\d(?:[ -]?\d){12,18}\b/g;

export function containsCardLikeDigits(text: string): boolean {
  CARD_LIKE_RUN_REGEX.lastIndex = 0;
  return CARD_LIKE_RUN_REGEX.test(text);
}

export function redactCardNumbers(text: string): string {
  return text.replace(CARD_LIKE_RUN_REGEX, "[REDACTED_CARD]");
}

/**
 * Computes the UTC ISO-8601 retention expiry timestamp (`days` from `now`, default 30 per D12).
 */
export function computeRetentionUntil(now: Date = new Date(), retentionDays = 30): string {
  const expiry = new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000);
  return expiry.toISOString();
}
