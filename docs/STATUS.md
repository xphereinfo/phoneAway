# phoneAway Status

Last updated: 2026-12-09
Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026)

## Done — Phase 0 (Coding Deliverables)

- [x] TypeScript Cloudflare Worker + `CallSession` Durable Object project initialized in `xphereinfo/phoneAway` (`wrangler.jsonc`, `tsconfig.json`, `package.json`, `vitest.config.ts`) configured strictly for local/staging free-tier development (no Workers Paid, no production deploy, no Tap Away bindings).
- [x] Adapter boundaries defined under `src/adapters/`:
  - `TelephonyAdapter` (`src/adapters/telephony.ts`)
  - `SttAdapter` / `SttSession` (`src/adapters/stt.ts`)
  - `LlmAdapter` (`src/adapters/llm.ts` — model stays config-driven for the Week 1 benchmark)
  - `TtsAdapter` (`src/adapters/tts.ts`)
  - `OrderingEngineAdapter` (`src/adapters/ordering-engine.ts`)
  - `MenuSourceAdapter` (`src/adapters/menu-source.ts`)
  - `OrderSinkAdapter` (`src/adapters/order-sink.ts`)
- [x] `docs/` populated with verbatim approved architecture (`docs/phoneAway_Architecture_v0.1.txt`), decision log copying `D1`–`D12`, the five high-impact items, and ADRs `PA-001`–`PA-011` (`docs/DECISION_LOG.md`), and this status tracker.
- [x] Section 13 D1 SQLite data model implemented in `migrations/0001_initial_schema.sql` (all 12 tables, `restaurant_id` on every table, integer cents for money, UUID IDs, UTC ISO-8601 timestamps, required indexes, active `e164` uniqueness, `pay_at_pickup` constraint).
- [x] Sample 70-item versioned `menu.v1` snapshot (`data/menus/test-restaurant-menu.v1.json`) with 8 categories, 12 modifier groups (min/max/defaults/prices), 22 sized items, 48 items with modifiers, allergen text, spoken nicknames, and 2 intentionally 86'd items, plus `menu.v1` validator (`src/menu/validator.ts`, `scripts/validate-menu.ts`).
- [x] Secret scanner added in CI (`.github/workflows/ci.yml` using open-source `gitleaks` CLI + `.gitleaks.toml`) plus local secret hygiene test (`tests/secret-hygiene.test.ts`). No secrets in repo.

## Done — Phase 1 (First Answered Call in Code)

- [x] Stateless Edge Worker router (`src/worker-router.ts`, `src/index.ts`):
  - `POST /webhooks/twilio/voice`: `X-Twilio-Signature` HMAC-SHA1 verification, strict called-number (`To`) restaurant lookup with polite hangup on unknown/disabled numbers (no default restaurant), Step 3 daily neuron budget guard (`8000` default = 80% of 10k free daily allowance), `CallSid` webhook-retry idempotency, single-use 60 s HMAC-SHA256 stream token bound to `CallSid` + `restaurantId`, and TwiML `<Connect action=...><Stream url=.../></Connect>`.
  - `GET /call/:callSid?t={token}`: stream token verification and WebSocket handoff to the per-call `CallSession` Durable Object.
  - `POST /webhooks/twilio/action` and `POST /webhooks/twilio/status`: transfer (`<Dial>`) vs `<Hangup/>` and status logging.
- [x] 8 kHz G.711 mu-law <-> 16-bit linear PCM table-lookup conversion (`src/audio/mulaw.ts`), optional 8 kHz -> 16 kHz upsampler (Risk K7), base64 helpers, and 20 ms (160-byte) Twilio framing.
- [x] Concrete adapters: `TwilioTelephonyAdapter`, `FluxSttAdapter` (`@cf/deepgram/flux`), `AuraTtsAdapter` (`@cf/deepgram/aura-2-en` direct 8 kHz mu-law, with `@cf/deepgram/aura-1` option), config-driven `WorkersAiLlmAdapter` (`LLM_MODEL=benchmark-pending`), `KvD1MenuSourceAdapter`, and `D1KvCallStore`.
- [x] Greeting with recording notice and brief automated-assistant disclosure (D8), simple menu & hours Q&A, latency (`p50`/`p95`) and neuron telemetry (`src/telemetry/metrics.ts`), 30-day retention (`retention_until`, D12), and Week 1 LLM benchmark harness scaffold (`src/benchmark/llm-benchmark.ts`).

## Done — Phase 2 (A Real Food Order — In Code Only, Simulated Tests Passing)

- [x] **Deterministic order engine (`src/ordering/order-engine.ts`, PA-006):**
  - Item resolution by ID, exact name, spoken nickname, and length-safe typo matching (e.g. `"margarita"` -> Wood-Fired Margherita Pizza) without inventing items.
  - Required sizes, modifier group `min`/`max`/defaults, per-modifier integer-cent pricing, kitchen note enforcement (`allowNotes`), large-quantity confirmation (`qty > 5`), and per-restaurant `maxOrderCents` / `maxOrderItemCount` limits.
  - 86'd / unavailable item rejection with same-category available alternatives.
  - 100% integer-cent arithmetic for line totals, subtotal, tax (`tax_rate_bps`), and grand total — never delegated to the LLM.
- [x] **Opening hours & scheduled orders when closed (`src/menu/hours.ts`, D7):**
  - Timezone-aware opening window checks, holiday overrides, last-order cutoffs, next opening window computation, immediate pickup estimation, and scheduled pickup validation inside upcoming opening hours.
- [x] **Read-back builder & all 11 order tools (`src/ordering/readback.ts`, `src/ordering/tools.ts`):**
  - All 11 Section 7 Step 7 tools (`search_menu`, `add_item`, `change_item`, `remove_item`, `get_cart`, `set_name`, `set_pickup_time`, `read_back`, `confirm_order`, `transfer`, `end_call`).
  - Code-generated read-back with natural spoken prices; any cart/name/pickup edit invalidates the cart fingerprint and requires a fresh read-back before confirmation.
  - Code fast-path confirmation for plain affirmative replies immediately after read-back (Section 8.2).
  - Idempotent `confirm_order` (`${callId}:1`), saving `"order"`, `order_item`, `order_item_modifier` (with `name_copy`, `size_copy`, integer cents, `menu_snapshot_id`, `pay_at_pickup`, `is_scheduled`).
- [x] **Order sink & reviewer ticket view (`src/adapters/ticket-order-sink.ts`, `src/tickets/ticket-view.ts`, PA-008):**
  - `TicketOrderSinkAdapter` implementing `OrderSinkAdapter`, marking orders `submitted` with `TICKET-YYYYMMDD-NNN` external refs and audit log entries.
  - Paginated multi-tenant reviewer routes on the Edge Worker: `GET /tickets?restaurantId=...&limit=...&offset=...` and `GET /tickets/:orderId?restaurantId=...` (HTML printable ticket view with `SCHEDULED PICKUP` / `ASAP PICKUP` badge, modifiers, allergy notes, `PAY AT PICKUP`, and JSON mode).
- [x] **Transfer to human & Section 10 failure cases (`src/durable-objects/call-session-core.ts`, `src/audio/ring-buffer.ts`):**
  - Silence watchdog (6 s -> `"Are you still there?"` once; +8 s -> `"I'll let you go. Call back any time."` and hang up).
  - Barge-in `clear` keeping cart intact; noisy-line low-confidence repeat then transfer after 2 consecutive failures; severe allergy immediate transfer vs mild allergy policy line + note; human transfer request early or late without submitting draft; dropped-call draft saving (`status = 'draft'`, never submitted); LLM timeout/error filler + retry + fallback model + transfer; TTS retry + transfer; Flux mid-call disconnect reconnect with 2 s PCM16 ring-buffer replay + transfer after 2 failures; mid-call Workers AI quota fallback; card-digit redaction + refusal; prank/abuse one-warning then hangup.
- [x] **Simulated accuracy & verification checks passing (NOT live phone exit checks):**
  - `npm run typecheck` — passed (strict TypeScript, zero errors).
  - `npm run validate:menu` — passed (70 items, SHA-256 checksum verified).
  - `npm test` — 13 test files, **54 tests passed**, including simulated Scenarios **S1 through S8** (`tests/scenarios-s1-s8.test.ts`), Section 10 failure cases (`tests/failure-cases.test.ts`), order engine & scheduled hours (`tests/order-engine.test.ts`), and tools/ticket view (`tests/order-tools-and-tickets.test.ts`).
  - `npx wrangler deploy --dry-run --outdir .wrangler/dry-run` — bundles cleanly (158 KiB / 39 KiB gzipped); nothing deployed.

## Unsettled Design Details Noted (Kept Configurable)

These small implementation parameters are not fixed to exact numbers in `phoneAway_Architecture_v0.1.txt` and are kept configurable for review:
1. **`maxOrderItemCount` default (`25`):** Section 9 specifies a per-restaurant maximum order value (`max_order_cents`) and item count limit, without naming a default item count; defaulted to `25` in `src/ordering/order-engine.ts`.
2. **`LOW_CONFIDENCE_THRESHOLD` default (`0.45`):** Section 10 triggers clarifying/transfer behavior on low recognition confidence without naming a numeric floor; defaulted to `0.45` in `src/types/env.ts` (configurable via env var).
3. **Reviewer `/tickets` access protection:** Section 15 puts admin/reviewer pages behind Cloudflare Access; in code `/tickets` enforces strict `restaurantId` scoping and XSS-escaped HTML, with Cloudflare Access applied at the staging/production hostname layer once provisioned.

## Blockers / Deferred External Steps (Waiting on Mahmudul)

1. **Twilio upgraded account and local number (D2):** Not created or upgraded; Mahmudul performs every paid signup himself (with auto-recharge off, using `xphereinfo@gmail.com`). Live phone exit checks for Phases 0, 1, and 2 have **not** been run yet.
2. **Existing XphereInfo Cloudflare staging provisioning (D1, D3):** No Cloudflare account creation, Workers Paid enablement, domain change, or deployment has been done. Staging D1/KV/R2 resource IDs in `wrangler.jsonc` remain placeholders (`0000...`) and secrets (`TWILIO_AUTH_TOKEN`, `STREAM_TOKEN_SECRET`, `CALLER_HASH_SALT`) remain unset.
3. **Transfer phone number (D5):** Mahmudul has not yet supplied the test transfer phone number for the test restaurant row.
4. **Week 1 Workers AI LLM benchmark (PA-004):** `LLM_MODEL` remains `"benchmark-pending"` in `wrangler.jsonc` until live Workers AI benchmarking runs on staging.

## What Is Next (Stopped for Mahmudul's Review — Do Not Start Phase 3 Yet)

1. Mahmudul reviews Phase 2 code and simulated S1–S8 tests in `xphereinfo/phoneAway`.
2. Provision staging D1/KV/R2 bindings and secrets on the existing XphereInfo Cloudflare account (free allowance), seed the test restaurant + `menu.v1` snapshot, and run the Week 1 Workers AI LLM benchmark to choose `LLM_MODEL`.
3. Once Mahmudul provides the upgraded Twilio number and test transfer number, run live phone exit checks for Phases 0, 1, and 2.
4. Only after Phase 2 review and live wiring, proceed to **Phase 3** (naturalness and accuracy tuning: eager end-of-turn, barge-in tuning, voice comparison, prompt tuning, full S1–S16 set, blind listening rounds).
