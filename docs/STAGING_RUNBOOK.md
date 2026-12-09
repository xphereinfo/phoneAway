# phoneAway Staging Wiring Runbook

Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt)

Constraints enforced throughout:
- **Existing XphereInfo Cloudflare account** (D3, PA-011) — never create a second Cloudflare account.
- **Free Cloudflare allowance only** (D1, PA-009) — do not enable Workers Paid during development.
- **Staging only** (Section 18.1) — never deploy to production from `main`, and never touch Tap Away Workers, databases, or domains.
- **No secrets in git** (Section 15) — set all secrets via `wrangler secret put` or GitHub Actions staging secrets.

---

## 1. Authenticate to the Existing XphereInfo Cloudflare Account

Create a scoped Cloudflare API token on the existing XphereInfo account with permissions limited to:
- Workers Scripts: Edit
- Workers KV Storage: Edit
- D1: Edit
- Workers R2 Storage: Edit
- Workers AI: Read/Run
- Account Settings: Read

Export locally (never commit):
```bash
export CLOUDFLARE_ACCOUNT_ID="<xphereinfo-account-id>"
export CLOUDFLARE_API_TOKEN="<scoped-staging-token>"
```

## 2. Provision Staging D1, KV, and R2 (Idempotent)

```bash
npm run provision:staging
```

Copy the printed `database_id` (for `phoneaway-staging-db`) and `id` (for `phoneaway-staging-kv`) into `wrangler.jsonc`, replacing the `0000...` placeholders. Commit that non-secret ID update to `main`.

## 3. Apply D1 Migrations & Set Staging Secrets

```bash
npx wrangler d1 migrations apply phoneaway-staging-db --remote

# Generate random 32-byte hex values locally and pipe into wrangler secret put:
npx wrangler secret put STREAM_TOKEN_SECRET
npx wrangler secret put CALLER_HASH_SALT

# Set once Mahmudul upgrades Twilio (D2):
npx wrangler secret put TWILIO_AUTH_TOKEN
```

## 4. Seed the Test Restaurant and 70-Item `menu.v1` Snapshot

Before Twilio / transfer number are supplied (menu + restaurant only):
```bash
npm run seed:staging
```

Once Mahmudul supplies the upgraded Twilio test number (D2) and test transfer number (D5):
```bash
npm run seed:staging -- \
  --twilio-number "+1XXXXXXXXXX" \
  --transfer-e164 "+1YYYYYYYYYY"
```

## 5. Run the Week 1 Workers AI LLM Benchmark (PA-004)

```bash
npm run benchmark:llm
```

Review the measured latency, Q&A accuracy, and tool-calling results against the free daily 10,000-neuron budget, then update `LLM_MODEL` (and optional `LLM_FALLBACK_MODEL`) in `wrangler.jsonc`.

## 6. Deploy Staging & Smoke Test

```bash
npx wrangler deploy
npm run smoke:staging -- https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev
```

Optionally enable automatic staging deploys on pushes to `main` (`.github/workflows/deploy-staging.yml`) by adding GitHub repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and repository variable `STAGING_DEPLOY_ENABLED=true`.

## 7. Protect `/tickets` with Cloudflare Access (Section 15)

Create a Cloudflare Access application covering `https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/tickets*` (email OTP or Google MFA for Mahmudul/reviewers), and set `"REQUIRE_CLOUDFLARE_ACCESS": "true"` in `wrangler.jsonc`.

## 8. Wire Twilio Webhook (Once Mahmudul Supplies the Upgraded Number)

In Twilio Console for the test local number:
- Voice Webhook (`A call comes in`, HTTP POST): `https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/webhooks/twilio/voice`
- Call Status Changes (HTTP POST): `https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/webhooks/twilio/status`
