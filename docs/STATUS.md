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
- [x] `CallSession` Durable Object (`src/durable-objects/call-session.ts`, `src/durable-objects/call-session-core.ts`):
  - One Durable Object per call, single stream enforcement, single-use stream token replay check.
  - Pre-rendered/cached greeting containing both the recording notice (all-party consent) and the brief automated-assistant line (D8).
  - Basic barge-in (`turnStart` while speaking sends `clear` to Twilio and aborts active synthesis).
  - Card-number digit redaction before storage + polite pay-at-pickup refusal, and immediate human-transfer fast-path.
- [x] 8 kHz G.711 mu-law <-> 16-bit linear PCM table-lookup conversion (`src/audio/mulaw.ts`), optional 8 kHz -> 16 kHz upsampler (Risk K7), base64 helpers, and 20 ms (160-byte) Twilio framing.
- [x] Concrete Phase 1 adapters:
  - `TwilioTelephonyAdapter` (`src/adapters/twilio-telephony.ts`)
  - `FluxSttAdapter` (`src/adapters/flux-stt.ts` targeting `@cf/deepgram/flux`, `linear16`, menu keyterms, `StartOfTurn`/`EagerEndOfTurn`/`TurnResumed`/`EndOfTurn`)
  - `AuraTtsAdapter` (`src/adapters/aura-tts.ts` targeting `@cf/deepgram/aura-2-en` with `mulaw` 8 kHz direct output, and `@cf/deepgram/aura-1` option for cheap runs)
  - `WorkersAiLlmAdapter` (`src/adapters/workers-ai-llm.ts` — config-driven, refuses `benchmark-pending` rather than locking in a model, surfaces quota errors cleanly)
  - `KvD1MenuSourceAdapter` (`src/adapters/kv-menu-source.ts`) and `D1KvCallStore` (`src/storage/call-store.ts`)
- [x] Simple menu & hours Q&A (`src/menu/menu-search.ts`, `src/menu/hours.ts`, `src/menu/spoken-format.ts`): deterministic menu matching, compact prompt slicing, natural spoken price formatting (`1299` -> `"twelve ninety-nine"`), timezone-aware opening hours, and proposed allergen policy line.
- [x] Week 1 LLM benchmark harness scaffold (`src/benchmark/llm-benchmark.ts`) ready to score candidate Workers AI models once Cloudflare Workers AI access is configured.
- [x] Latency (`response_latency_ms`, `latency_p50_ms`, `latency_p95_ms`), neuron usage (Flux, Aura-2/Aura-1, LLM), micro-USD cost estimation, 30-day retention (`retention_until`, D12), and `usage_daily` persistence (`src/telemetry/metrics.ts`).
- [x] Verification passing:
  - `npm run typecheck` (strict TypeScript, zero errors)
  - `npm run validate:menu` (70 items validated, SHA-256 checksum generated)
  - `npm test` (9 test files, 32 tests passing — including real SQLite Section 13 migration tests and full simulated Phase 1 end-to-end call tests)
  - `npx wrangler deploy --dry-run --outdir .wrangler/dry-run` (Worker + Durable Object bundle builds cleanly at 75.27 KiB / 20.32 KiB gzipped; nothing deployed)

## Blockers / Deferred External Steps (Waiting on Mahmudul)

1. **Twilio upgraded account and local number (D2):** Not created or upgraded; Mahmudul performs every paid signup himself (with auto-recharge off, using `xphereinfo@gmail.com`). Required before the Phase 0 exit check ("Number rings our Worker") and Phase 1 live-call exit check ("A natural-sounding answer to 'What do you have?' with latency measured").
2. **Existing XphereInfo Cloudflare staging provisioning (D1, D3):** No Cloudflare account creation, Workers Paid enablement, domain change, or deployment has been done. Staging D1/KV/R2 resource IDs in `wrangler.jsonc` remain placeholders (`0000...`) and secrets (`TWILIO_AUTH_TOKEN`, `STREAM_TOKEN_SECRET`, `CALLER_HASH_SALT`) are unset until staging is provisioned on the existing XphereInfo account (staying on the free allowance during development).
3. **Transfer phone number (D5):** Mahmudul has not yet supplied the test transfer phone number for the test restaurant row.
4. **Week 1 Workers AI LLM benchmark (PA-004):** Running `src/benchmark/llm-benchmark.ts` against live Workers AI models requires Cloudflare staging access; `LLM_MODEL` intentionally stays `"benchmark-pending"` in `wrangler.jsonc` so no model is locked in prematurely.

## Notes on Brief vs. Architecture Document

- No conflicts found. The verbatim architecture document (`docs/phoneAway_Architecture_v0.1.txt`) marks itself as "Draft for approval" prior to sign-off; Mahmudul approved it on 9 December 2026, and coding proceeded through Phase 0 and Phase 1 with live Twilio/Cloudflare steps deferred as recorded above.

## What Is Next (After Mahmudul's Review)

1. Review Phase 0 and Phase 1 code in `xphereinfo/phoneAway`.
2. Provision staging D1/KV/R2 bindings and secrets on the existing XphereInfo Cloudflare account (free tier), seed the test restaurant + `menu.v1` snapshot, and run the Week 1 Workers AI LLM benchmark to choose `LLM_MODEL`.
3. Once Mahmudul provides the upgraded Twilio number and test transfer number, wire the Twilio webhook to staging and run the live Phase 0 and Phase 1 exit checks.
4. Proceed to **Phase 2** (deterministic order engine, cart/sizes/modifiers/changes/86, scheduled orders for closed hours per D7, read-back with code-computed prices, idempotent confirmation, and reviewer ticket view).
