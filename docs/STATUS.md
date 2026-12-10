# phoneAway Status

Last updated: 2026-12-10
Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026)

## Done — Phases 0, 1, and 2 (Reviewed & Accepted)

- [x] **Phase 0:** TypeScript Worker + `CallSession` Durable Object, all 7 adapter boundaries (`src/adapters/`), `docs/` architecture + decision log (`D1`–`D12`, 5 high-impact items, `PA-001`–`PA-011`), Section 13 D1 SQLite migrations (`migrations/0001_initial_schema.sql`), 70-item `menu.v1` snapshot + validator, and CI `gitleaks` secret scanner.
- [x] **Phase 1:** Edge Worker Twilio webhooks (`X-Twilio-Signature`, strict `To` restaurant lookup, Step 3 daily neuron budget guard, single-use 60 s stream tokens), 8 kHz mu-law <-> 16-bit PCM conversion, Flux STT, Aura-2/Aura-1 TTS, config-driven Workers AI LLM, D8 greeting, menu Q&A, latency & neuron telemetry, 30-day retention (D12).
- [x] **Phase 2:** Deterministic order engine (`src/ordering/order-engine.ts`), D7 scheduled pickup orders when closed (`src/menu/hours.ts`), code-generated read-back (`src/ordering/readback.ts`), all 11 order tools (`src/ordering/tools.ts`), idempotent confirmation & `TicketOrderSinkAdapter`, paginated multi-tenant reviewer ticket views (`/tickets`, `/tickets/:orderId`), Section 10 failure cases, and simulated Scenarios **S1–S8** accuracy suite.

## Done — Staging Wiring & Pre-First-Call Fixes Ready for Alfred's Deploy

- [x] **Real staging D1 and KV bindings configured in `wrangler.jsonc`:**
  - Worker: `phoneaway-staging`
  - D1 (`DB`): `phoneaway-staging-db` (`09c113f1-d6d2-47aa-870b-3d0f98a2038d`)
  - KV (`KV`): `phoneaway-staging` (`2cd2e54a293747bcada6d6bfd2a1381c`)
  - Free-tier config preserved (`DAILY_NEURON_BUDGET="8000"`).
- [x] **R2 optional (no cache, recording off when missing):**
  - `r2_buckets` removed from `wrangler.jsonc`; `Env.R2` is optional.
  - Every `env.R2` touchpoint (`D1KvCallStore` TTS greeting audio cache & call audio recordings, `KvD1MenuSourceAdapter` R2 fallback) skips cleanly when absent (no TTS audio cache writes, recording off, `/health` reports `"recordingEnabled": false`).
  - Covered by `tests/no-r2.test.ts` (including full simulated call with no R2 and R2-enabled recording check).
- [x] **`/tickets` protected with `ADMIN_TOKEN` + `/tickets/login`:**
  - `/tickets` and `/tickets/:orderId` require `ADMIN_TOKEN` (`Authorization: Bearer <token>` or 12-hour `HttpOnly; Secure; SameSite=Strict` HMAC-signed cookie from `/tickets/login`); fail-closed `401` otherwise (constant-time compare, never logged).
  - Covered by `tests/tickets-auth.test.ts`.
- [x] **Admin benchmark route (`POST /admin/benchmark`):**
  - Same `ADMIN_TOKEN` Bearer check (`401` otherwise), runs menu Q&A + `add_item` tool-call check through `env.AI` (default models: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/openai/gpt-oss-20b`), enforces `DAILY_NEURON_BUDGET` (`429` when over).
  - Covered by `tests/admin-benchmark.test.ts` with mocked `AI` binding.
- [x] **PA-004 benchmark winner selected & configured (`wrangler.jsonc`, `docs/DECISION_LOG.md`):**
  - `LLM_MODEL` set to `"@cf/meta/llama-3.3-70b-instruct-fp8-fast"` (staging benchmark winner: 5/5 menu Q&A, tool call passed twice; approved by Mahmudul).
- [x] **Live-call LLM timeout raised & configurable (`LLM_TIMEOUT_MS=4000`):**
  - Added `LLM_TIMEOUT_MS` config var (default `4000 ms`, up from `1500 ms` to accommodate measured ~2.2 s Llama tool-call and menu Q&A replies).
  - Preserves existing `"One moment."` filler + single retry (and optional fallback model) when exceeded.
  - Covered by `tests/failure-cases.test.ts`.
- [x] **Duplicate `add_item` guard (`src/ordering/tools.ts`, `src/durable-objects/call-session-core.ts`):**
  - Deduplicates identical `add_item` calls (same item, size, modifiers, quantity, note) within the same caller turn or matching `idempotency_key`, returning the current cart without adding a duplicate.
  - Allows genuine repeat requests for the same item in later caller turns.
  - Covered by `tests/add-item-dedup.test.ts`.
- [x] **Twilio Media Streams `<Parameter name="t"/>` stream auth fix (`src/worker-router.ts`, `src/durable-objects/call-session.ts`, `src/durable-objects/call-session-core.ts`):**
  - Removed query string from `<Stream url>` (Twilio strips query params) and passed the signed single-use token via `<Parameter name="t" value="..."/>` (<500 chars) alongside `callId` and `restaurantId`.
  - `GET /call/:callSid` accepts the WebSocket upgrade without a query token (still rejecting unknown CallSids with `404`), and `CallSessionCore` verifies `start.customParameters.t` (signature, CallSid, expiry, restaurant, single-use nonce, one-stream-per-call) plus a 5 s `start` timeout before opening Flux or playing the greeting.
  - Rejected, timed-out, or pre-stream dropped calls always finalize the D1 `call` row (`ended_at` set, `outcome="error"`), with terminal `/webhooks/twilio/status` fallback finalization.
  - Covered by `tests/stream-auth.test.ts` and updated `tests/twilio-webhook.test.ts`.
- [x] **Post-stream live-call fixes (`src/adapters/tool-call-parser.ts`, `src/adapters/workers-ai-llm.ts`, `src/ordering/tools.ts`, `src/durable-objects/call-session-core.ts`):**
  - **Never speak tool-call JSON:** Fixed `WorkersAiLlmAdapter` to serialize assistant `tool_calls` in conversation history and added `extractToolCallsFromText` + `sanitizeSpokenReply` to detect, execute, or safely fall back from JSON tool calls emitted as text (including code fences and truncated JSON).
  - **Silence watchdog:** Pauses during greeting synthesis/playback and active caller turns (`isGreetingInProgress`, `activeTurnCount > 0`, `isSpeaking`); silence timer starts only after the assistant finishes speaking.
  - **Latency & ~2 s filler:** Parallelized greeting TTS with menu load + Flux open, added proactive ~2 s filler (`"One moment."`, cached per call, non-blocking on retries), pipelined multi-sentence TTS, compacted cart prompt, lowered `maxTokens` to `150`, forced spoken final round, and added per-turn latency breakdown logs (`llm_rounds`, `llm_attempts`, `llm_total_ms`, `tool_total_ms`, `tts_first_audio_ms`, `filler_played`).
  - **All-tool duplicate guard:** Extended per-turn deduplication in `OrderToolExecutor` to every tool (`search_menu`, `set_pickup_time`, `get_cart`, `remove_item`, etc.), reusing the first result within a turn and resetting on the next caller turn.
  - **`llm_failure` resilience:** Rich structured error logging (`error_name`, `is_timeout`, `round`, `consecutive_llm_failures`); single failed turn recovers with a short spoken fallback (or tool summary) instead of immediately transferring/dropping the call; transfers only after 2 consecutive failed turns.
  - Covered by `tests/tool-call-parser.test.ts`, `tests/live-call-fixes.test.ts`, and expanded `tests/add-item-dedup.test.ts`.
- [x] **Staging transcript review log (`GET /phoneAwayTranscriptLog`, `src/transcript-log/`, `migrations/0002_transcript_review_notes.sql`):**
  - Private monochrome, mobile-friendly review UI (page title `phoneAwayTranscriptLog`) protected with the same `ADMIN_TOKEN` + 12-hour signed cookie from `/tickets/login` (cookie `Path=/`; signed-out browser visitors redirect to `/tickets/login?next=...` and return after signing in).
  - Read-only over existing `call` and `call_turn` tables (live call path, Twilio webhooks, and Durable Object untouched).
  - Paginated newest-first call list (all outcomes including `transfer` and `error`) showing `America/New_York` start time, duration, outcome, transfer reason, turn count, short summaries of "Acted differently" and "Place to improve", and a link to open each call.
  - Call detail renders the full transcript in turn order (speaker `caller`/`assistant`, text, time into call, response latency, and stored tool calls) with per-turn "Acted differently" (auto-flagged for assistant JSON/`{` text, `"Are you still there?"`, repeated tool call in one turn, or `transfer` with `llm_failure`; editable) and "Place to improve" notes saved to the new `call_turn_review` D1 table keyed by `(call_id, turn_id)` without modifying `call` or `call_turn`.
  - Covered by `tests/transcript-log.test.ts` and updated `tests/tickets-auth.test.ts`.
- [x] **Order confirmation, hang-up at confirmation, and synthetic voice fixes (`src/ordering/tools.ts`, `src/durable-objects/call-session-core.ts`, `src/durable-objects/call-session.ts`, `src/adapters/aura-tts.ts`, `src/audio/mulaw.ts`, `src/voice/sentence-splitter.ts`, `src/menu/spoken-format.ts`, `src/ordering/readback.ts`, `src/menu/menu-search.ts`, `wrangler.jsonc`):**
  - **Order confirmation:** Broadened post-readback affirmative fast-path (`isAffirmativeReadbackReply`) to accept natural confirmations while rejecting corrections/negations/questions; injected live checkout-state guidance (`getCheckoutState`) into LLM prompts; enforced tool-batch boundaries so `read_back`/`confirm_order` stop the batch (preventing premature `[read_back, confirm_order]` or piggybacked `[confirm_order, end_call]`); accepted `"true"`/omitted `caller_confirmed` while awaiting read-back confirmation; checked `READBACK_REQUIRED` before `pickupAt` with a deterministic auto-`read_back` safety net; retried `orderSink.submit` if a previously saved idempotent order was not yet `"submitted"`; isolated tool execution errors from `llm_failure`.
  - **No hang-up at confirmation / clean audio drain:** Confirmation script now ends with `"Is there anything else I can help you with?"` and suppresses any piggybacked `end_call` in the same turn. All post-speech closes (`end_call`, `transfer`, `silence_timeout`, `abuse`) wait for Twilio's matching `:end` `mark` event (with audio-duration + `1500 ms` grace fallback) instead of closing the WebSocket immediately while audio is still buffered, and caller barge-in cancels a pending `end_call` hang-up.
  - **Natural free-tier voice (`@cf/deepgram/aura-2-en`):** Switched default `TTS_VOICE` from Aura-1 `"asteria"` to Aura-2 conversational `"helena"`; grouped short replies (`groupSentencesForTts`, `<=220` chars) into one Aura-2 synthesis call to eliminate inter-sentence pitch resets and leading-silence seams; added `prepareTextForTts` normalization (`&` -> `and`, `$` prices, quotes/inches, semicolons/markdown/parentheticals), defensive RIFF/WAVE header stripping (`stripWavHeader`), and 160-byte (`20 ms`) `0xff` silence padding on the final mu-law frame sent to Twilio.
  - Covered by `tests/confirmation-and-voice.test.ts` (6 tests).
- [x] **Staging seed & deployment guide (`seeds/staging-seed.sql`, `scripts/seed-staging.ts`, [`docs/DEPLOY.md`](./DEPLOY.md)):**
  - Seeds test restaurant `Cedar & Spice Kitchen` and 70-item `menu.v1` v1 snapshot; leaves `transfer_e164` `NULL` and omits any `phone_number` row (no secrets or phone numbers in repo).
- [x] **Verification passing:**
  - `npm run check`: strict TypeScript clean, 70-item menu valid, **23 test files, 94 tests passed**.
  - `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`: bundles cleanly with real `DB`/`KV`/`AI`/`CALL_SESSION` bindings, no `R2`, `LLM_MODEL="@cf/meta/llama-3.3-70b-instruct-fp8-fast"`, `LLM_TIMEOUT_MS="4000"`, and `TTS_VOICE="helena"`.

## Remaining External Steps / Blockers (Not Done Here)

1. **Staging deploy (Alfred):** This environment does not deploy or touch Cloudflare directly. Alfred deploys `phoneaway-staging` from `main` using [`docs/DEPLOY.md`](./DEPLOY.md).
2. **Twilio upgraded account & local number (D2) and test transfer number (D5):** Pending Mahmudul supplying the real numbers before wiring Twilio webhooks and running live phone exit checks (Phases 0, 1, and 2).
3. **R2 enablement on XphereInfo account:** R2 is not enabled yet; audio recording and R2 TTS audio caching stay off until R2 is enabled and the binding is re-added to `wrangler.jsonc`.

## What Is Next (Stopped for Review & Alfred's Deploy — Do Not Start Phase 3 Yet)

1. Alfred deploys `phoneaway-staging` from `main` (free Cloudflare allowance) and runs `npm run smoke:staging`.
2. Once Mahmudul provides the Twilio number (D2) and transfer number (D5), wire Twilio to `phoneaway-staging` and run the first live phone call and Phase 0/1/2 exit checks before starting Phase 3 tuning.
