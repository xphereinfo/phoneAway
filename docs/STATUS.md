# phoneAway Status

Last updated: 2026-12-09
Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026)

## Done — Phases 0, 1, and 2 (Reviewed & Accepted)

- [x] **Phase 0:** TypeScript Worker + `CallSession` Durable Object, all 7 adapter boundaries (`src/adapters/`), `docs/` architecture + decision log (`D1`–`D12`, 5 high-impact items, `PA-001`–`PA-011`), Section 13 D1 SQLite migrations (`migrations/0001_initial_schema.sql`), 70-item `menu.v1` snapshot + validator, and CI `gitleaks` secret scanner.
- [x] **Phase 1:** Edge Worker Twilio webhooks (`X-Twilio-Signature`, strict `To` restaurant lookup, Step 3 daily neuron budget guard, single-use 60 s stream tokens), 8 kHz mu-law <-> 16-bit PCM conversion, Flux STT, Aura-2/Aura-1 TTS, config-driven Workers AI LLM (`LLM_MODEL=benchmark-pending`), D8 greeting, menu Q&A, latency & neuron telemetry, 30-day retention (D12).
- [x] **Phase 2:** Deterministic order engine (`src/ordering/order-engine.ts`), D7 scheduled pickup orders when closed (`src/menu/hours.ts`), code-generated read-back (`src/ordering/readback.ts`), all 11 order tools (`src/ordering/tools.ts`), idempotent confirmation & `TicketOrderSinkAdapter`, paginated multi-tenant reviewer ticket views (`/tickets`, `/tickets/:orderId`), Section 10 failure cases, and simulated Scenarios **S1–S8** accuracy suite.

## Done — Staging Wiring Ready for Alfred's Deploy

- [x] **Real staging D1 and KV bindings configured in `wrangler.jsonc`:**
  - Worker: `phoneaway-staging`
  - D1 (`DB`): `phoneaway-staging-db` (`09c113f1-d6d2-47aa-870b-3d0f98a2038d`)
  - KV (`KV`): `phoneaway-staging` (`2cd2e54a293747bcada6d6bfd2a1381c`)
  - Free-tier config preserved; `LLM_MODEL` remains `"benchmark-pending"`.
- [x] **R2 made optional and removed from `wrangler.jsonc`:**
  - `Env.R2` is optional; `D1KvCallStore` and `KvD1MenuSourceAdapter` operate cleanly with `R2` undefined (greeting audio caches in KV; call audio recording stays off and `/health` reports `"recordingEnabled": false`).
  - Call recording hook in `CallSessionCore` (`saveCallRecording` + `recording_r2_key`) is wired and ready to activate automatically as soon as an R2 binding is added later.
  - Covered by dedicated no-R2 and R2-enabled tests (`tests/no-r2.test.ts`).
- [x] **Staging seed ready for D1 + KV (`seeds/staging-seed.sql`, `scripts/seed-staging.ts`):**
  - Seeds test restaurant `Cedar & Spice Kitchen` and 70-item `menu.v1` v1 snapshot.
  - Leaves `transfer_e164` as `NULL` and omits any `phone_number` row (no invented numbers; ready for D2/D5 values later).
  - `scripts/seed-staging.ts` skips R2 by default (pass `--with-r2` once R2 is enabled).
- [x] **Protected admin Week 1 LLM benchmark route on staging Worker (`POST /admin/benchmark/llm`):**
  - Protected by constant-time check of `X-Admin-Token` against Worker secret `ADMIN_TOKEN` (503 if unset, 401 if missing, 403 if invalid; never logged).
  - Runs the architecture's Section 14.2 candidate Workers AI models (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/openai/gpt-oss-20b`, `@cf/qwen/qwen3-30b-a3b-fp8`) on menu Q&A + `add_item` tool calling, returns JSON measurements, enforces `DAILY_NEURON_BUDGET`, and records usage in `usage_daily`.
  - Covered by `tests/admin-benchmark.test.ts`.
- [x] **Deployment guide written for Alfred:** [`docs/DEPLOY.md`](./DEPLOY.md) documents migrations, seed, all 4 secrets (`TWILIO_AUTH_TOKEN`, `STREAM_TOKEN_SECRET`, `CALLER_HASH_SALT`, `ADMIN_TOKEN`), deploy, smoke test, and running `/admin/benchmark/llm`.
- [x] **Verification passing:**
  - `npm run check`: strict TypeScript clean, 70-item menu valid, **16 test files, 62 tests passed**.
  - `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`: bundles cleanly with real `DB`/`KV`/`AI`/`CALL_SESSION` bindings and no `R2` binding (nothing deployed here).

## Remaining External Steps / Blockers (Not Done Here)

1. **Staging deploy & benchmark run (Alfred):** This environment has no Cloudflare credentials and does not deploy. Alfred will follow [`docs/DEPLOY.md`](./DEPLOY.md) to apply migrations, run the seed, set secrets, deploy `phoneaway-staging`, and execute `POST /admin/benchmark/llm`.
2. **Choose `LLM_MODEL` from benchmark results (PA-004):** `LLM_MODEL` intentionally stays `"benchmark-pending"` in `wrangler.jsonc` until the live staging benchmark measurements are reviewed.
3. **Twilio upgraded account & local number (D2) and test transfer number (D5):** Pending Mahmudul supplying the real numbers before wiring Twilio webhooks and running live phone exit checks (Phases 0, 1, and 2).
4. **R2 enablement on XphereInfo account:** R2 is not enabled yet; audio recording stays off until R2 is enabled and the binding is re-added to `wrangler.jsonc`.

## What Is Next (Stopped for Alfred's Deploy — Do Not Start Phase 3 Yet)

1. Alfred runs [`docs/DEPLOY.md`](./DEPLOY.md) on `phoneaway-staging` (free Cloudflare allowance).
2. Run `POST /admin/benchmark/llm` and pick `LLM_MODEL` from measured results.
3. Once Mahmudul provides the Twilio number (D2) and transfer number (D5), wire Twilio to `phoneaway-staging` and run live phone exit checks for Phases 0, 1, and 2 before starting Phase 3 tuning.
