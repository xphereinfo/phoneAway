/**
 * Cloudflare Access guard for admin and reviewer ticket pages (Section 15).
 * When `requireCloudflareAccess` is enabled (staging/production), requests to `/tickets*`
 * must carry the Cloudflare Access identity headers injected by the Access edge proxy
 * (`Cf-Access-Jwt-Assertion` and optionally `Cf-Access-Authenticated-User-Email`), preventing
 * unauthenticated direct access to `*.workers.dev`.
 */

export interface ReviewerAccessCheckResult {
  allowed: boolean;
  email?: string;
  reason?: string;
}

export function verifyReviewerAccess(
  request: Request,
  options: { requireCloudflareAccess: boolean; allowedEmailSuffix?: string }
): ReviewerAccessCheckResult {
  if (!options.requireCloudflareAccess) {
    return { allowed: true };
  }

  const jwtAssertion = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
  const email = request.headers.get("Cf-Access-Authenticated-User-Email")?.trim();

  if (!jwtAssertion) {
    return {
      allowed: false,
      reason: "Cloudflare Access authentication required (missing Cf-Access-Jwt-Assertion).",
    };
  }

  // Basic structural JWT check (3 base64url segments)
  if (jwtAssertion.split(".").length !== 3) {
    return {
      allowed: false,
      reason: "Malformed Cloudflare Access JWT assertion.",
    };
  }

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
