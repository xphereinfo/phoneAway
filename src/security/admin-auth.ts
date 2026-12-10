import { constantTimeEqual } from "./stream-token.js";

export const ADMIN_SESSION_COOKIE_NAME = "phoneaway_admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours

const SESSION_HMAC_DOMAIN = "phoneaway-admin-session:";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array {
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function signSessionPayload(adminToken: string, payload: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(adminToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${SESSION_HMAC_DOMAIN}${payload}`)
  );
  return new Uint8Array(mac);
}

/**
 * Constant-time string comparison over UTF-8 bytes. Never logs either operand.
 */
export function constantTimeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  return constantTimeEqual(enc.encode(a), enc.encode(b));
}

/**
 * Extracts `<token>` from `Authorization: Bearer <token>`, or null if absent/malformed.
 */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx < 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

/**
 * Mints an HMAC-SHA256 signed session cookie value valid for 12 hours.
 */
export async function mintAdminSessionCookieValue(
  adminToken: string,
  nowMs = Date.now()
): Promise<string> {
  const expMs = nowMs + ADMIN_SESSION_TTL_SECONDS * 1000;
  const nonce = crypto.randomUUID();
  const payload = `${expMs}.${nonce}`;
  const sig = await signSessionPayload(adminToken, payload);
  return `${payload}.${toBase64Url(sig)}`;
}

/**
 * Formats the `Set-Cookie` header with HttpOnly, Secure, SameSite=Strict, and 12h Max-Age.
 * Path=/ allows the signed session cookie to cover both `/tickets` and `/phoneAwayTranscriptLog`
 * (API routes like `/admin/benchmark` explicitly pass `allowCookie: false`).
 */
export function buildAdminSessionSetCookieHeader(cookieValue: string): string {
  return `${ADMIN_SESSION_COOKIE_NAME}=${cookieValue}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${ADMIN_SESSION_TTL_SECONDS}`;
}

/**
 * Verifies the signed `phoneaway_admin_session` cookie using constant-time HMAC comparison
 * and 12-hour expiry enforcement.
 */
export async function verifyAdminSessionCookie(
  cookieHeader: string | null,
  adminToken: string,
  nowMs = Date.now()
): Promise<boolean> {
  if (!adminToken) return false;
  const raw = parseCookieValue(cookieHeader, ADMIN_SESSION_COOKIE_NAME);
  if (!raw) return false;

  const parts = raw.split(".");
  if (parts.length !== 3) return false;

  const [expStr, nonce, sigStr] = parts as [string, string, string];
  if (!/^\d+$/.test(expStr) || !nonce || !sigStr) return false;

  const expMs = Number(expStr);
  if (!Number.isSafeInteger(expMs) || nowMs > expMs) return false;

  let providedSig: Uint8Array;
  try {
    providedSig = fromBase64Url(sigStr);
  } catch {
    return false;
  }

  const expectedSig = await signSessionPayload(adminToken, `${expStr}.${nonce}`);
  return constantTimeEqual(providedSig, expectedSig);
}

/**
 * Verifies admin authentication against the Worker secret `ADMIN_TOKEN` (fail-closed).
 * - Accepts `Authorization: Bearer <token>` (constant-time compare).
 * - Optionally accepts the signed 12h `phoneaway_admin_session` cookie (for `/tickets` browser flow).
 * - Never logs the secret or credentials.
 */
export async function verifyAdminAuth(
  request: Request,
  adminToken: string | undefined,
  options: { allowCookie?: boolean; nowMs?: number } = {}
): Promise<{ ok: true; method: "bearer" | "cookie" } | { ok: false }> {
  if (!adminToken) {
    return { ok: false };
  }

  const bearer = extractBearerToken(request);
  if (bearer !== null && constantTimeEqualStrings(bearer, adminToken)) {
    return { ok: true, method: "bearer" };
  }

  if (options.allowCookie) {
    const validCookie = await verifyAdminSessionCookie(
      request.headers.get("Cookie"),
      adminToken,
      options.nowMs ?? Date.now()
    );
    if (validCookie) {
      return { ok: true, method: "cookie" };
    }
  }

  return { ok: false };
}

/**
 * Prevents open redirects after `/tickets/login` by allowing only relative `/tickets`
 * or `/phoneAwayTranscriptLog` paths.
 */
export function sanitizeTicketsRedirect(next: string | null | undefined): string {
  if (!next) return "/tickets";
  const trimmed = next.trim();
  if (
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    trimmed.includes("\r") ||
    trimmed.includes("\n")
  ) {
    return "/tickets";
  }
  const isTicketsPath =
    trimmed === "/tickets" ||
    trimmed.startsWith("/tickets/") ||
    trimmed.startsWith("/tickets?");
  const isTranscriptLogPath =
    trimmed === "/phoneAwayTranscriptLog" ||
    trimmed.startsWith("/phoneAwayTranscriptLog/") ||
    trimmed.startsWith("/phoneAwayTranscriptLog?");
  const isLoginPath =
    trimmed === "/tickets/login" ||
    trimmed.startsWith("/tickets/login?") ||
    trimmed.startsWith("/tickets/login/");
  if ((isTicketsPath || isTranscriptLogPath) && !isLoginPath) {
    return trimmed;
  }
  return "/tickets";
}
