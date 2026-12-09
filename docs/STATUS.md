# phoneAway Status

Last updated: 2026-12-09
Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026)

## Done — Phase 0 (Coding Deliverables)

- [x] TypeScript Cloudflare Worker + `CallSession` Durable Object project initialized in `xphereinfo/phoneAway` (`wrangler.jsonc`, `tsconfig.json`, `package.json`, `vitest.config.ts`) configured strictly for local/staging free-tier development (no Workers Paid, no production deploy, no Tap Away bindings).
- [x] Adapter boundaries defined under `src/adapters/`: telephony, STT, LLM (config-driven), TTS, ordering engine, menu source, and order sink.
- [x] `docs/` populated with verbatim approved architecture (`docs/phoneAway_Architecture_v0.1.txt`), decision log copying `D1`–`D12`, five high-impact items, and ADRs `PA-001`–`PA-011` (`docs/DECISION_LOG.md`), and this status tracker.
- [x] Section 13 D1 SQLite data model in `migrations/0001_initial_schema.sql` (all 12 tables, `restaurant_id` on every table, integer cents, UUIDs, UTC timestamps, required indexes, active `e164` uniqueness, `pay_at_pickup`).
- [x] Sample 70-item versioned `menu.v1` snapshot (`data/menus/test-restaurant-menu.v1.json`) and validator (`src/menu/validator.ts`, `scripts/validate-menu.ts`).
- [x] Secret scanner in CI (`.github/workflows/ci.yml` with open-source `gitleaks` + `.gitleaks.toml`) and local secret hygiene test.

## Done — Phase 1 (First Answered Call in Code)

- [x] Stateless Edge Worker (`src/worker-router.ts`, `src/index.ts`), Twilio HMAC-SHA1 verification, strict `To` restaurant routing, Step 3 daily neuron budget guard (`8000`), `CallSid` idempotency, single-use 60 s stream token, and `/webhooks/twilio/action` & `/webhooks/twilio/status`.
- [x] 8 kHz G.711 mu-law <-> 16-bit PCM table-lookup conversion (`src/audio/mulaw.ts`), optional 16 kHz upsampler, and 20 ms Twilio framing.
- [x] Concrete adapters: `TwilioTelephonyAdapter`, `FluxSttAdapter` (`@cf/deepgram/flux`), `AuraTtsAdapter` (`@cf/deepgram/aura-2-en` / `aura-1`), config-driven `WorkersAiLlmAdapter` (`LLM_MODEL=benchmark-pending`), `KvD1MenuSourceAdapter`, `D1KvCallStore`.
- [x] D8 greeting (recording notice + automated-assistant disclosure), simple menu & hours Q&A, latency (`p50`/`p95`) & neuron telemetry, 30-day retention (D12).

## Done — Phase 2 (A Real Food Order in Code — Reviewed & Accepted)

- [x] Deterministic order engine (`src/ordering/order-engine.ts`, PA-006): item/nickname/typo matching, sizes, modifier `min`/`max`/defaults & pricing, 86'd alternatives, `allowNotes`, large-qty confirmation (`> 5`), order limits, exact integer-cent subtotal/tax/total.
- [x] Timezone-aware opening hours & D7 scheduled orders when closed (`src/menu/hours.ts`).
- [x] Code-generated read-back (`src/ordering/readback.ts`), all 11 Section 7 Step 7 tools (`src/ordering/tools.ts`), fast-path read-back confirmation, idempotent `confirm_order`, and dropped-call draft preservation.
- [x] `TicketOrderSinkAdapter` (`src/adapters/ticket-order-sink.ts`) and paginated multi-tenant reviewer ticket views (`src/tickets/ticket-view.ts`, `/tickets` and `/tickets/:orderId`).
- [x] Section 10 failure cases (`src/durable-objects/call-session-core.ts`, `src/audio/ring-buffer.ts`) and simulated Scenarios **S1–S8** accuracy suite (`tests/scenarios-s1-s8.test.ts`).

## Done — Staging Wiring (Code, Scripts, Workflow & Local Wrangler Verification)

- [x] **Menu loader & staging seed pipeline (`src/menu/loader.ts`, `scripts/seed-staging.ts`):**
  - Validates `menu.v1` snapshot (50–100 items, integer cents, SHA-256 checksum), generates idempotent audit-preserving D1 SQL (deactivating prior active snapshots while retaining old versions per Section 11.1), uploads versioned JSON to R2 (`{restaurantId}/menus/v{version}.json`), writes KV active menu pointer (`{restaurantId}:menu:active`), and optionally seeds the Twilio number & transfer E.164 when supplied.
  - Verified live against local Wrangler D1/R2/KV: `wrangler d1 migrations apply phoneaway-staging-db --local` (34 commands succeeded) + `npm run seed:local` (seeded `Cedar & Spice Kitchen` + 70-item `menu.v1` v1 in D1, R2, and KV).
- [x] **Idempotent free-tier staging provisioning script (`scripts/provision-staging.ts`):**
  - Checks `wrangler whoami`, creates or reuses only `phoneaway-staging-db` (D1), `phoneaway-staging-kv` (KV), and `phoneaway-staging-media` (R2) on the existing XphereInfo Cloudflare account without touching Tap Away, billing, or domains.
- [x] **Week 1 Workers AI LLM benchmark CLI (`scripts/run-llm-benchmark.ts`):**
  - Measures Phase 1 menu Q&A accuracy, Phase 2 `add_item` tool-calling accuracy, latency, and token usage across candidate Workers AI models via Cloudflare REST API so `LLM_MODEL` is chosen by measurement (PA-004).
- [x] **Cloudflare Access reviewer ticket guard (`src/security/reviewer-access.ts`):**
  - Guards `/tickets` and `/tickets/:orderId` behind `Cf-Access-Jwt-Assertion` (and optional email suffix check) when `REQUIRE_CLOUDFLARE_ACCESS=true` (Section 15).
- [x] **Staging smoke test & staging-only GitHub Actions deploy workflow (`scripts/smoke-staging.ts`, `.github/workflows/deploy-staging.yml`):**
  - Deploys `main` to `phoneaway-staging` only (Section 18.1), refuses to deploy while placeholder `0000...` D1/KV IDs remain, and is gated behind `vars.STAGING_DEPLOY_ENABLED == 'true'` or manual `workflow_dispatch` so CI stays green before staging credentials are attached.
- [x] **Staging runbook (`docs/STAGING_RUNBOOK.md`) & tests (`tests/staging-wiring.test.ts`):**
  - `npm run check`: **14 test files, 57 tests passed**, strict TypeScript clean, 70-item menu valid, secret hygiene clean.

## Blockers — Live Staging Execution & External Steps (Waiting on Credentials / Mahmudul)

1. **Cloudflare staging credentials not present in this VM (D1, D3):** `wrangler whoami` reports not authenticated (`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are unset). Therefore this session cannot yet execute remote `npm run provision:staging`, replace the `0000...` D1/KV IDs in `wrangler.jsonc`, apply remote D1 migrations, set Worker staging secrets (`STREAM_TOKEN_SECRET`, `CALLER_HASH_SALT`), run `npm run seed:staging`, deploy `phoneaway-staging`, or execute `npm run benchmark:llm`. Once scoped Cloudflare staging credentials for the existing XphereInfo account are provided (free allowance only; never enabling Workers Paid), those steps can run directly.
2. **Twilio upgraded account and local number (D2):** Not created or upgraded yet; Mahmudul performs every paid signup himself (auto-recharge off, `xphereinfo@gmail.com`). Required for `TWILIO_AUTH_TOKEN`, `--twilio-number` seeding, Twilio webhook wiring, and all live phone exit checks (Phases 0, 1, and 2).
3. **Transfer phone number (D5):** Pending Mahmudul supplying his test phone number (`--transfer-e164`).
4. **Week 1 Workers AI LLM benchmark (PA-004):** Blocked on item 1 (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`); `LLM_MODEL` remains `"benchmark-pending"` in `wrangler.jsonc`.

## What Is Next (Staging Wiring Completion — Do Not Start Phase 3 Yet)

1. Provide a scoped Cloudflare API token + existing XphereInfo `CLOUDFLARE_ACCOUNT_ID` (free tier, Workers/D1/KV/R2/Workers AI permissions only) — OR run [`docs/STAGING_RUNBOOK.md`](./STAGING_RUNBOOK.md) directly.
2. Provision `phoneaway-staging-db`, `phoneaway-staging-kv`, and `phoneaway-staging-media`, update `wrangler.jsonc` IDs, apply remote D1 migrations, set `STREAM_TOKEN_SECRET` and `CALLER_HASH_SALT`, seed the test restaurant + 70-item menu, run `npm run benchmark:llm` to pick `LLM_MODEL`, deploy `phoneaway-staging`, and verify with `npm run smoke:staging`.
3. Once Mahmudul supplies the upgraded Twilio number (D2) and transfer number (D5), set `TWILIO_AUTH_TOKEN`, re-run `npm run seed:staging -- --twilio-number ... --transfer-e164 ...`, point Twilio's webhook to staging, and run the live phone exit checks for Phases 0, 1, and 2.
