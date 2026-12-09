/**
 * Staging smoke test against a deployed (or local `wrangler dev`) phoneAway Worker URL.
 * Verifies:
 * 1. GET /health returns 200 with service="phoneAway" and status="ok"
 * 2. POST /webhooks/twilio/voice without a valid Twilio signature returns 403 (when TWILIO_AUTH_TOKEN is set)
 *    or polite XML response (never 500 or leaked secrets)
 * 3. GET /tickets without restaurantId returns 400 (or 401 when Cloudflare Access is enforced)
 *
 * Usage:
 *   npm run smoke:staging -- https://phoneaway-staging.<subdomain>.workers.dev
 */

async function main(): Promise<void> {
  const baseUrlArg = process.argv[2] ?? process.env["STAGING_URL"];
  if (!baseUrlArg) {
    console.error("Usage: npm run smoke:staging -- <https://your-staging-worker-url>");
    process.exit(1);
  }

  const baseUrl = baseUrlArg.replace(/\/+$/, "");

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/health`);
  if (healthRes.status !== 200) {
    throw new Error(`/health returned ${healthRes.status}`);
  }
  const health = (await healthRes.json()) as Record<string, unknown>;
  if (health["service"] !== "phoneAway" || health["status"] !== "ok") {
    throw new Error(`Unexpected /health payload: ${JSON.stringify(health)}`);
  }
  console.log("PASS /health:", JSON.stringify(health));

  // 2. Unsigned Twilio webhook check
  const voiceRes = await fetch(`${baseUrl}/webhooks/twilio/voice`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_SMOKE_UNSIGNED&To=%2B10000000000&From=%2B10000000001",
  });
  if (voiceRes.status === 403) {
    console.log("PASS /webhooks/twilio/voice rejected unsigned request with 403.");
  } else if (voiceRes.status === 200) {
    const xml = await voiceRes.text();
    if (!xml.includes("<Hangup/>")) {
      throw new Error(`Unsigned unknown-number voice response did not hang up cleanly: ${xml}`);
    }
    console.log(
      "WARN /webhooks/twilio/voice returned 200 <Hangup/> (TWILIO_AUTH_TOKEN secret not set yet; set before live Twilio calls)."
    );
  } else {
    throw new Error(`Unexpected /webhooks/twilio/voice status ${voiceRes.status}`);
  }

  // 3. Tickets route auth check (must never be readable without auth)
  const ticketsRes = await fetch(`${baseUrl}/tickets`);
  if (ticketsRes.status !== 401) {
    throw new Error(`Unexpected unauthenticated /tickets status ${ticketsRes.status} (expected 401)`);
  }
  console.log("PASS /tickets rejected unauthenticated request with 401.");

  // 4. Admin benchmark route auth check
  const benchRes = await fetch(`${baseUrl}/admin/benchmark`, { method: "POST" });
  if (benchRes.status !== 401) {
    throw new Error(`Unexpected unauthenticated /admin/benchmark status ${benchRes.status} (expected 401)`);
  }
  console.log("PASS POST /admin/benchmark rejected unauthenticated request with 401.");
  console.log("Staging smoke test PASSED.");
}

main().catch((err) => {
  console.error("Staging smoke test FAILED:", err);
  process.exit(1);
});
