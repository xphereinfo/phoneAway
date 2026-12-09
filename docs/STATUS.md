# phoneAway Status

Last updated: 2026-12-09
Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026)

## Done — Phases 0, 1, and 2 (Reviewed & Accepted)

- [x] **Phase 0:** TypeScript Worker + `CallSession` Durable Object, all 7 adapter boundaries (`src/adapters/`), `docs/` architecture + decision log (`D1`–`D12`, 5 high-impact items, `PA-001`–`PA-011`), Section 13 D1 SQLite migrations (`migrations/0001_initial_schema.sql`), 70-item `menu.v1` snapshot + validator, and CI `gitleaks` secret scanner.
- [x] **Phase 1:** Edge Worker Twilio webhooks (`X-Twilio-Signature`, strict `To` restaurant lookup, Step 3 daily neuron budget guard, single-use 60 s stream tokens), 8 kHz mu-law <-> 16-bit PCM conversion, Flux STT, Aura-2/Aura-1 TTS, config-driven Workers AI LLM (`LLM_MODEL=benchmark-pending`), D8 greeting, menu Q&A, latency & neuron telemetry, 30-day retention (D12).
- [x] **Phase 2:** Deterministic order engine (`src/ordering/order-engine.ts`), D7 scheduled pickup orders when closed (`src/menu/hours.ts`), code-generated read-back (`src/ordering/readback.ts`), all 11 order tools (`src/ordering/tools.ts`), idempotent confirmation & `TicketOrderSinkAdapter`, paginated multi-tenant reviewer ticket views (`/tickets`, `/tickets/:orderId`), Section 10 failure cases, and simulated Scenarios **S1–S8** accuracy suite.

## Done — Staging Wiring & Staging Fixes Ready for Alfred's Deploy

- [x] **Real staging D1 and KV bindings configured in `wrangler.jsonc`:**
  - Worker: `phoneaway-staging`
  - D1 (`DB`): `phoneaway-staging-db` (`09c113f1-d6d2-47aa-870b-3d0f98a2038d`)
  - KV (`KV`): `phoneaway-staging` (`2cd2e54a293747bcada6d6bfd2a1381c`)
  - Free-tier config preserved; `LLM_MODEL` remains `"benchmark-pending"`.
- [x] **Fix 1 — R2 optional (no cache, recording off when missing):**
  - `r2_buckets` removed from `wrangler.jsonc`; `Env.R2` is optional.
  - Every `env.R2` code path (`D1KvCallStore` TTS greeting audio cache & call audio recordings, `KvD1MenuSourceAdapter` R2 fallback) checks for `R2` and skips cleanly when absent (no TTS audio cache writes, recording off, `/health` reports `"recordingEnabled": false`).
  - Call recording hook in `CallSessionCore` activates automatically once an R2 binding is added later.
  - Covered by `tests/no-r2.test.ts` (including full simulated call with no R2 and R2-enabled recording check).
- [x] **Fix 2 — `/tickets` protected with `ADMIN_TOKEN` + `/tickets/login`:**
  - `/tickets` and `/tickets/:orderId` are never readable without auth (`401` otherwise, fail-closed when `ADMIN_TOKEN` is unset).
  - Accepts `Authorization: Bearer <ADMIN_TOKEN>` via constant-time compare (`src/security/admin-auth.ts`).
  - Browser login form at `GET`/`POST /tickets/login` sets a 12-hour `HttpOnly`, `Secure`, `SameSite=Strict` HMAC-SHA256 signed cookie (signed with `ADMIN_TOKEN`) and neutralizes open redirects.
  - Covered by `tests/tickets-auth.test.ts`.
- [x] **Fix 3 — Admin benchmark route (`POST /admin/benchmark`):**
  - Uses the same `ADMIN_TOKEN` Bearer check (`401` otherwise, constant-time compare, never logged).
  - Runs the existing menu questions + `add_item` tool-call check through the Worker's own `AI` binding (no external token) for the models in the request body (default: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/openai/gpt-oss-20b`).
  - Returns JSON per model: `correctAnswers`, `totalQuestions`, `toolCallPass`, `ttftMs`, `totalTimeMs`, `tokens` (`input`, `output`, `total`), and `estimatedNeurons`.
  - Respects `DAILY_NEURON_BUDGET` guard (`429` when already over, stops mid-run if budget reached, records usage in `usage_daily`).
  - Covered by `tests/admin-benchmark.test.ts` with a mocked `AI` binding (including end-to-end `worker.fetch` with no `R2`).
- [x] **Staging seed & deployment guide (`seeds/staging-seed.sql`, `scripts/seed-staging.ts`, [`docs/DEPLOY.md`](./DEPLOY.md)):**
  - Seeds test restaurant `Cedar & Spice Kitchen` and 70-item `menu.v1` v1 snapshot; leaves `transfer_e164` `NULL` and omits any `phone_number` row.
- [x] **Verification passing:**
  - `npm run check`: strict TypeScript clean, 70-item menu valid, **17 test files, 67 tests passed**.
  - `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`: bundles cleanly with real `DB`/`KV`/`AI`/`CALL_SESSION` bindings and no `R2` binding (nothing deployed here).

## Remaining External Steps / Blockers (Not Done Here)

1. **Staging deploy & benchmark run (Alfred):** This environment does not deploy or touch Cloudflare directly. Alfred will deploy from `main` and execute `POST /admin/benchmark` using [`docs/DEPLOY.md`](./DEPLOY.md).
2. **Choose `LLM_MODEL` from benchmark results (PA-004):** `LLM_MODEL` intentionally stays `"benchmark-pending"` in `wrangler.jsonc` until the live staging benchmark measurements are reviewed.
3. **Twilio upgraded account & local number (D2) and test transfer number (D5):** Pending Mahmudul supplying the real numbers before wiring Twilio webhooks and running live phone exit checks (Phases 0, 1, and 2).
4. **R2 enablement on XphereInfo account:** R2 is not enabled yet; audio recording and R2 TTS audio caching stay off until R2 is enabled and the binding is re-added to `wrangler.jsonc`.

## What Is Next (Stopped for Alfred's Deploy — Do Not Start Phase 3 Yet)

1. Alfred deploys `phoneaway-staging` from `main` (free Cloudflare allowance) and runs `npm run smoke:staging`.
2. Run `POST /admin/benchmark` with `Authorization: Bearer $ADMIN_TOKEN` and pick `LLM_MODEL` from measured results.
3. Once Mahmudul provides the Twilio number (D2) and transfer number (D5), wire Twilio to `phoneaway-staging` and run live phone exit checks for Phases 0, 1, and 2 before starting Phase 3 tuning.
