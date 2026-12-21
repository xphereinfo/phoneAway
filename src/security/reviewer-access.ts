/**
 * Cloudflare Access guard for admin and reviewer ticket pages (Section 15).
 * When `requireCloudflareAccess` is enabled (staging/production), requests to `/tickets*`
 * must carry a cryptographically verified `Cf-Access-Jwt-Assertion` whose `aud` claim
 * matches the configured Access application audience.
 */

export interface ReviewerAccessCheckResult {
  allowed: boolean;
  email?: string;
  reason?: string;
}

export interface AccessJwtVerifyResult {
  ok: boolean;
  email?: string;
  reason?: string;
}

export interface AccessJwk {
  kid?: string;
  kty?: string;
  alg?: string;
  n?: string;
  e?: string;
}

export type AccessJwtVerifier = (
  jwt: string,
  options: { aud: string; jwks: AccessJwk[] }
) => Promise<AccessJwtVerifyResult>;

export interface ReviewerAccessOptions {
  requireCloudflareAccess: boolean;
  allowedEmailSuffix?: string;
  accessAud?: string;
  accessCertsUrl?: string;
  /** Offline/unit-test hook. Production uses JWKS + Web Crypto verification. */
  verifyJwt?: AccessJwtVerifier;
  fetchJwks?: (certsUrl: string) => Promise<AccessJwk[]>;
}

const jwksCache = new Map<string, { fetchedAtMs: number; keys: AccessJwk[] }>();
const JWKS_CACHE_MS = 60 * 60 * 1000;

function decodeBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const json = new TextDecoder().decode(decodeBase64Url(segment));
    const parsed = JSON.parse(json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function audienceMatches(claim: unknown, expected: string): boolean {
  if (typeof claim === "string") return claim === expected;
  if (Array.isArray(claim)) return claim.some((value) => value === expected);
  return false;
}

async function defaultFetchJwks(certsUrl: string): Promise<AccessJwk[]> {
  const cached = jwksCache.get(certsUrl);
  if (cached && Date.now() - cached.fetchedAtMs < JWKS_CACHE_MS) return cached.keys;
  const response = await fetch(certsUrl);
  if (!response.ok) {
    throw new Error(`Cloudflare Access JWKS HTTP ${response.status}`);
  }
  const body = (await response.json()) as { keys?: AccessJwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(certsUrl, { fetchedAtMs: Date.now(), keys });
  return keys;
}

/** Verifies an RS256 Cloudflare Access JWT against JWKS, expiry, and audience. */
export async function verifyCloudflareAccessJwt(
  jwt: string,
  options: { aud: string; jwks: AccessJwk[] }
): Promise<AccessJwtVerifyResult> {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, reason: "Malformed Cloudflare Access JWT assertion." };
  }

  const header = decodeJsonSegment(parts[0]);
  const payload = decodeJsonSegment(parts[1]);
  if (!header || !payload) {
    return { ok: false, reason: "Malformed Cloudflare Access JWT assertion." };
  }
  if (header["alg"] !== "RS256") {
    return { ok: false, reason: "Cloudflare Access JWT must use RS256." };
  }

  const kid = typeof header["kid"] === "string" ? header["kid"] : undefined;
  const jwk = options.jwks.find((key) => (kid ? key.kid === kid : true) && key.n && key.e);
  if (!jwk?.n || !jwk.e) {
    return { ok: false, reason: "Cloudflare Access JWT signing key was not found." };
  }

  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = decodeBase64Url(parts[2]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed);
  if (!valid) {
    return { ok: false, reason: "Cloudflare Access JWT signature is invalid." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload["exp"] === "number" && payload["exp"] <= nowSec) {
    return { ok: false, reason: "Cloudflare Access JWT has expired." };
  }
  if (typeof payload["nbf"] === "number" && payload["nbf"] > nowSec + 60) {
    return { ok: false, reason: "Cloudflare Access JWT is not yet valid." };
  }
  if (!audienceMatches(payload["aud"], options.aud)) {
    return { ok: false, reason: "Cloudflare Access JWT audience mismatch." };
  }

  const email = typeof payload["email"] === "string" ? payload["email"] : undefined;
  return { ok: true, email };
}

export async function verifyReviewerAccess(
  request: Request,
  options: ReviewerAccessOptions
): Promise<ReviewerAccessCheckResult> {
  if (!options.requireCloudflareAccess) {
    return { allowed: true };
  }

  const jwtAssertion = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
  const headerEmail = request.headers.get("Cf-Access-Authenticated-User-Email")?.trim();

  if (!jwtAssertion) {
    return {
      allowed: false,
      reason: "Cloudflare Access authentication required (missing Cf-Access-Jwt-Assertion).",
    };
  }

  if (jwtAssertion.split(".").length !== 3) {
    return {
      allowed: false,
      reason: "Malformed Cloudflare Access JWT assertion.",
    };
  }

  const aud = options.accessAud?.trim();
  if (!aud) {
    return {
      allowed: false,
      reason: "Cloudflare Access audience is not configured.",
    };
  }

  let verified: AccessJwtVerifyResult;
  try {
    if (options.verifyJwt) {
      verified = await options.verifyJwt(jwtAssertion, { aud, jwks: [] });
    } else {
      const certsUrl = options.accessCertsUrl?.trim();
      if (!certsUrl) {
        return {
          allowed: false,
          reason: "Cloudflare Access JWKS URL is not configured.",
        };
      }
      const jwks = await (options.fetchJwks ?? defaultFetchJwks)(certsUrl);
      verified = await verifyCloudflareAccessJwt(jwtAssertion, { aud, jwks });
    }
  } catch {
    return {
      allowed: false,
      reason: "Cloudflare Access JWT verification failed.",
    };
  }

  if (!verified.ok) {
    return {
      allowed: false,
      reason: verified.reason ?? "Cloudflare Access JWT verification failed.",
    };
  }

  const email = verified.email || headerEmail;
  if (options.allowedEmailSuffix && email) {
    if (!email.toLowerCase().endsWith(options.allowedEmailSuffix.toLowerCase())) {
      return {
        allowed: false,
        reason: "Authenticated user is not permitted to access reviewer tickets.",
      };
    }
  }

  return { allowed: true, email: email || undefined };
}
