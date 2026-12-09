/**
 * Single-use, short-lived (~60 s) stream authentication tokens bound to `callSid`
 * and `restaurantId` (Section 7 Step 4 & Section 15).
 */

export interface StreamTokenPayload {
  callSid: string;
  restaurantId: string;
  nonce: string;
  expMs: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function hmacSha256(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Mints a signed stream token valid for `ttlSeconds` (default 60s).
 */
export async function mintStreamToken(
  callSid: string,
  restaurantId: string,
  secret: string,
  ttlSeconds = 60,
  nowMs = Date.now()
): Promise<string> {
  const payload: StreamTokenPayload = {
    callSid,
    restaurantId,
    nonce: crypto.randomUUID(),
    expMs: nowMs + ttlSeconds * 1000,
  };
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSha256(secret, encodedPayload);
  return `${encodedPayload}.${toBase64Url(sig)}`;
}

/**
 * Verifies a stream token's HMAC signature, expiration, and CallSid binding.
 */
export async function verifyStreamToken(
  token: string,
  expectedCallSid: string,
  secret: string,
  nowMs = Date.now()
): Promise<{ valid: true; payload: StreamTokenPayload } | { valid: false; reason: string }> {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "malformed_token" };
  }
  const [encodedPayload, encodedSig] = parts as [string, string];

  let providedSig: Uint8Array;
  try {
    providedSig = fromBase64Url(encodedSig);
  } catch {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  const expectedSig = await hmacSha256(secret, encodedPayload);
  if (!constantTimeEqual(providedSig, expectedSig)) {
    return { valid: false, reason: "signature_mismatch" };
  }

  let payload: StreamTokenPayload;
  try {
    const json = new TextDecoder().decode(fromBase64Url(encodedPayload));
    payload = JSON.parse(json) as StreamTokenPayload;
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }

  if (payload.callSid !== expectedCallSid) {
    return { valid: false, reason: "call_sid_mismatch" };
  }
  if (typeof payload.expMs !== "number" || nowMs > payload.expMs) {
    return { valid: false, reason: "token_expired" };
  }

  return { valid: true, payload };
}
