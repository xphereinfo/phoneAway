# Deploying `phoneaway-staging`

Target account: existing XphereInfo Cloudflare account (D3, PA-011).
Billing rule: **free Cloudflare allowance only** during development (D1, PA-009). Do **not** enable Workers Paid, do **not** create another Cloudflare account, and do **not** touch Tap Away Workers, databases, or domains.

## Provisioned Staging Resources (Already Configured in `wrangler.jsonc`)

- **Worker:** `phoneaway-staging`
- **D1 (`DB`):** `phoneaway-staging-db` (`09c113f1-d6d2-47aa-870b-3d0f98a2038d`)
- **KV (`KV`):** `phoneaway-staging` (`2cd2e54a293747bcada6d6bfd2a1381c`)
- **R2:** Not enabled on this account yet (`r2_buckets` omitted from `wrangler.jsonc`). With no R2 binding, TTS audio caching is skipped (no cache) and call audio recording stays off while transcripts, orders, tickets, and telemetry work normally.
- **LLM:** `LLM_MODEL` is set to `"@cf/meta/llama-3.3-70b-instruct-fp8-fast"` (Week 1 staging benchmark winner, PA-004) with `LLM_TIMEOUT_MS="4000"`.

---

## Step 1 — Install Dependencies & Verify Checks Locally

```bash
npm ci
npm run check
```

Authenticate Wrangler against the existing XphereInfo Cloudflare account (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, or `npx wrangler login`), and verify with:

```bash
npx wrangler whoami
```

---

## Step 2 — Apply D1 Migrations

```bash
npx wrangler d1 migrations apply phoneaway-staging-db --remote
```

This applies `migrations/0001_initial_schema.sql` (all 12 Section 13 tables and indexes) and `migrations/0002_transcript_review_notes.sql` (`call_turn_review` for `/phoneAwayTranscriptLog`).

---

## Step 3 — Run the Staging Seed (D1 + KV, No R2)

The staging seed loads the test restaurant (`Cedar & Spice Kitchen`) and the validated 70-item `menu.v1` snapshot (`data/menus/test-restaurant-menu.v1.json`). It intentionally leaves `restaurant.transfer_e164` as `NULL` and does **not** insert any invented Twilio `phone_number` row (D2, D5).

Recommended (runs both D1 seed and KV active menu load, skipping R2 automatically):

```bash
npm run seed:staging
```

Equivalent D1-only SQL file (if applying D1 separately; note KV key `11111111-1111-4111-8111-111111111111:menu:active` is still required for the Worker to read the menu without R2):

```bash
npx wrangler d1 execute phoneaway-staging-db --remote --file seeds/staging-seed.sql
```

Verify seeded rows in D1:

```bash
npx wrangler d1 execute phoneaway-staging-db --remote \
  --command "SELECT id, name, status, transfer_e164 FROM restaurant; SELECT version, item_count, is_active FROM menu_snapshot;"
```

---

## Step 4 — Set Worker Secrets

Never commit secrets to git or paste them into logs. Generate strong random values locally (for example `openssl rand -hex 32`) and set each secret on `phoneaway-staging`:

```bash
npx wrangler secret put STREAM_TOKEN_SECRET
npx wrangler secret put CALLER_HASH_SALT
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put TWILIO_AUTH_TOKEN
# Optional: only needed when flipping TTS_PROVIDER=cartesia
npx wrangler secret put CARTESIA_API_KEY
```

Notes:
- `STREAM_TOKEN_SECRET`: signs single-use 60 s Media Stream tokens.
- `CALLER_HASH_SALT`: salts per-restaurant SHA-256 caller phone hashes.
- `ADMIN_TOKEN`: protects `/tickets`, `/tickets/:orderId`, and `POST /admin/benchmark` via `Authorization: Bearer <token>` (constant-time compare, `401` otherwise, never logged). For browser review of `/tickets`, sign in at `/tickets/login` to receive a 12-hour `HttpOnly`, `Secure`, `SameSite=Strict` HMAC-signed cookie.
- `TWILIO_AUTH_TOKEN`: verifies `X-Twilio-Signature` on Twilio webhooks. Set once Mahmudul upgrades Twilio (D2); if not yet available, you may omit it until Twilio is connected (note `/webhooks/twilio/voice` will skip signature validation only when `TWILIO_AUTH_TOKEN` is unset, and rejects unknown numbers with `<Hangup/>`).
- `CARTESIA_API_KEY`: optional Cartesia Sonic TTS secret. Leave unset to keep Workers AI Aura-2. To flip staging TTS, set this secret, then set `TTS_PROVIDER=cartesia` (and optionally `TTS_MODEL=sonic-3.6`, `TTS_VOICE=<cartesia-voice-uuid>`, `TTS_FALLBACK_VOICE=luna`). Missing key or Cartesia errors fall back to Aura-2.

---

## Step 5 — Deploy to Staging

```bash
npx wrangler deploy
```

This deploys `phoneaway-staging` only (replacing the placeholder Worker).

Verify the live deployment:

```bash
npm run smoke:staging -- https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev
```

Confirm `GET /health` returns:
- `"service": "phoneAway"`
- `"status": "ok"`
- `"llmModel": "@cf/meta/llama-3.3-70b-instruct-fp8-fast"`
- `"recordingEnabled": false`

Verify `/tickets` protection (must return `401` without auth, `200` with `Authorization: Bearer $ADMIN_TOKEN`):

```bash
# Expected: 401
curl -sS -o /dev/null -w "%{http_code}\n" \
  "https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/tickets?restaurantId=11111111-1111-4111-8111-111111111111"

# Expected: 200
curl -sS -o /dev/null -w "%{http_code}\n" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/tickets?restaurantId=11111111-1111-4111-8111-111111111111"
```

For browser review, open `https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/tickets/login` and sign in with `ADMIN_TOKEN` (sets a 12-hour `HttpOnly; Secure; SameSite=Strict` signed cookie).

---

## Step 6 — Run the Week 1 LLM Benchmark on Staging

Trigger `POST /admin/benchmark` through the Worker's own `AI` binding (no external AI token needed). Defaults to `@cf/meta/llama-3.3-70b-instruct-fp8-fast` and `@cf/openai/gpt-oss-20b`. The daily neuron budget guard (`DAILY_NEURON_BUDGET=8000`) stays active, refuses with `429` when over budget, and records benchmark usage in `usage_daily`.

```bash
curl -sS -X POST "https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/admin/benchmark" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{}' | jq .
```

You can also pass a custom `models` list in the request body:

```bash
curl -sS -X POST "https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/admin/benchmark" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"models":["@cf/meta/llama-3.3-70b-instruct-fp8-fast"]}' | jq .
```

Review the returned JSON per model (`correctAnswers`, `totalQuestions`, `toolCallPass`, `ttftMs`, `totalTimeMs`, `tokens`, `estimatedNeurons`), record the benchmark results in `docs/`, and then set the winning `LLM_MODEL` in `wrangler.jsonc`.

---

## Three-restaurant staging picker

After this change lands, apply the add-only migration, publish all three menus, and map the existing staging Twilio number to the picker group. Do not invent a new phone number.

```bash
npx wrangler d1 migrations apply phoneaway-staging-db --remote
npm run seed:staging -- --all
npm run seed:staging -- --picker --twilio-number "+1XXXXXXXXXX"
```

`--all` writes each restaurant row from `data/restaurants.json` (hours, timezone, prep minutes) and publishes KV keys:

- `11111111-1111-4111-8111-111111111111:menu:active` (Cedar & Spice Kitchen)
- `33333333-3333-4333-8333-333333333333:menu:active` (Kabab Hut)
- `44444444-4444-4444-8444-444444444444:menu:active` (Desi Wok)

`--picker` inserts `picker_group` / `picker_option` rows and sets the existing staging `phone_number` to `routing_mode = 'picker'`. A different number can still be seeded without `--picker` to skip the menu and go straight to one restaurant.

Do not set `transfer_e164` to the restaurants' public phone numbers.

## Later Steps (Not Needed for Initial Staging Deploy)

- **Add Twilio number & transfer number (D2, D5):** Once Mahmudul supplies them, run:
  ```bash
  npm run seed:staging -- --twilio-number "+1XXXXXXXXXX" --transfer-e164 "+1YYYYYYYYYY"
  ```
  and set the Twilio Voice Webhook to `https://phoneaway-staging.<xphereinfo-subdomain>.workers.dev/webhooks/twilio/voice`.
- **Enable R2 call audio recording & TTS cache later:** Once R2 is enabled on the XphereInfo Cloudflare account, create bucket `phoneaway-staging-media`, add `"r2_buckets": [{ "binding": "R2", "bucket_name": "phoneaway-staging-media" }]` back into `wrangler.jsonc`, and redeploy. Recording and R2 TTS audio caching activate automatically (`recordingEnabled: true` on `/health`).
- **Optional additional Cloudflare Access layer on `/tickets` (Section 15):** Create an Access policy for `/tickets*` and flip `"REQUIRE_CLOUDFLARE_ACCESS": "true"` in `wrangler.jsonc` (in addition to `ADMIN_TOKEN`).
