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
- [x] **Dec 10 live test call fixes — tool deduplication, spoken tool errors, ordering flow & draft guard, mark-drain close, order memory, and natural voice (`src/adapters/workers-ai-llm.ts`, `src/ordering/order-engine.ts`, `src/ordering/tools.ts`, `src/menu/menu-search.ts`, `src/durable-objects/call-session-core.ts`, `src/durable-objects/call-session.ts`, `src/adapters/aura-tts.ts`, `src/audio/mulaw.ts`, `src/voice/sentence-splitter.ts`, `src/menu/spoken-format.ts`, `src/ordering/readback.ts`, `wrangler.jsonc`):**
  - **Fix 1 (single tool-call parsing):** `WorkersAiLlmAdapter` reads tool calls from only one response shape (`choices[0].message.tool_calls` before `output`, falling back to top-level `raw.tool_calls` only when absent), deduplicates by `(name, args)` preserving provider IDs, and flattens multi-tool history into single-tool-call pairs so Llama 3.3 never returns 400 `"This model only supports single tool-calls at once!"`.
  - **Fix 2 (spoken tool errors):** Every failing tool returns plain-spoken `message` and `error` strings (missing name, closed hours/opening time, missing modifier choices), and `buildToolFallbackSpeech` speaks `data.message` / `data.error` instead of falling back to `"Got it. What else can I help you with?"`.
  - **Fix 3 (ordering flow & draft hang-up guard):** Added explicit ordering steps to `buildMenuQaSystemPrompt`, live checkout-state guidance (`getCheckoutState`), broadened post-readback affirmative fast-path (`isAffirmativeReadbackReply`), tool-batch boundaries for `read_back`/`confirm_order`, and a hard code guard refusing `end_call` while an unconfirmed draft with items exists unless the caller clearly asks to cancel or hang up.
  - **Fix 4 (let goodbye/transfer finish):** `end_call`, `transfer`, `silence_timeout`, and `abuse` wait for Twilio's matching `:end` `mark` event (with ~3 s fallback timeout via `closeMarkGraceMs: 3000` in `CallSession` DO) before closing the WebSocket; caller barge-in cancels a pending `end_call`.
  - **Fix 5 (keep order in memory & coerce string tool args):** Keeps full cart, pending item awaiting a choice (`PendingItemSelection`), recently discussed menu items (with required modifier options), and tool results in conversation history across turns; normalizes string tool args (`"null"`, `"false"`, `"1"`); removes silent `use_defaults` so missing required choices are always asked.
  - **Fix 6 (natural free-tier voice & silence watchdog fix):** Switched default `TTS_VOICE` from `"asteria"` to Aura-2 `"helena"` (configurable via `TTS_VOICE`), synthesizes each full reply/read-back in one Aura-2 request (`groupSentencesForTts(text, 1200)`), adds isolate-level greeting audio caching (`ISOLATE_GREETING_AUDIO_CACHE`, zero KV/R2 writes), rewrites robotic templates with anti-repetition, and fixes false `"Are you still there?"` by tracking `activePlaybackMarkName` (ignoring stale earlier `filler:...:end` marks), `isCallerSpeaking` (on `turnStart`/`interim`/`eagerEnd`/`turnResumed`), and `isSilencePromptInFlight`.
  - Covered by `tests/confirmation-and-voice.test.ts` (6 tests) and `tests/dec10-call-fixes.test.ts` (6 tests).
- [x] **Confirmation-loop fixes after `248b7c0` (`src/adapters/workers-ai-llm.ts`, `src/menu/hours.ts`, `src/ordering/tools.ts`, `src/menu/menu-search.ts`, `src/durable-objects/call-session-core.ts`):**
  - **Placeholder normalization (`"none"`, `"n/a"`, `"null"`):** `normalizeScalarArg` converts `"none"` / `"n/a"` / `"na"` / `"nil"` to `null` (and `modifiers: "none"` -> `[]`), and tool handlers defensively ignore placeholder strings in optional fields (`pickup_at_utc`, `local_date`, `new_item`, `note`, etc.).
  - **Spoken pickup times & `pickup_at_utc` fallback:** Added `parseLocalTimeTo24Hour` and `extractSpokenPickupTime` (`"12:00 PM"`, `"12 PM"`, `"12pm"`, `"noon"`, `"12:30 p.m."`, `"twelve pm"`), and updated `validateScheduledPickupTime` to fall back to `localTime` whenever `pickupAtUtc` is missing or invalid.
  - **Placeholder name rejection:** `set_name` rejects `"none"`, `"null"`, `"unknown"`, `"n/a"`, etc. with `NAME_REQUIRED` and `"What name should I put the order under?"`.
  - **Tool truthfulness & note-only `change_item`:** `change_item` with only a note and placeholder `new_item` updates the existing cart item cleanly; failed tool messages explicitly instruct the model not to claim success, backed by a deterministic post-tool truthfulness guard in `CallSessionCore`.
  - **Confirmation-loop breaker:** Refused `end_call` and failed `confirm_order` ask only for the exact missing detail (`getMissingCheckoutDetailPrompt`); repeated spoken pickup times auto-retry `set_pickup_time`, ready drafts auto-trigger `read_back`, and two consecutive identical confirmation failures shift the question directly to the single missing detail.
  - Covered by `tests/confirmation-loop-fixes.test.ts` (6 tests, including full replay of call `4aa60b8c`).
- [x] **Latency reduction fixes after `7630578` (`src/adapters/tts.ts`, `src/adapters/aura-tts.ts`, `src/voice/sentence-splitter.ts`, `src/menu/menu-search.ts`, `src/durable-objects/call-session-core.ts`, `src/durable-objects/call-session.ts`):**
  - **Fix 1 (start playing audio sooner):** `AuraTtsAdapter` streams incoming `ReadableStream<Uint8Array>` / `Response.body` chunks via `onAudioChunk` (stripping any WAV header on the fly, recording `firstAudioMs` on first audio byte, and canceling the stream immediately on barge-in) while `CallSessionCore` frames and forwards exact 160-byte mu-law frames to Twilio as chunks arrive. For non-streaming backends, falls back to 2-part first-sentence pipelining (`splitFirstSentenceAndRest`) while keeping `TTS_VOICE="helena"` and a single `:end` mark.
  - **Fix 2 (skip extra LLM round after self-contained tools):** Added `tryBuildDirectToolReply` to speak clear tool confirmations, missing-choice/error prompts, and checkout prompts (`add_item`, `change_item`, `remove_item`, `set_name`, `set_pickup_time`, `read_back`, `confirm_order`, refused `end_call`) directly in 1 LLM round instead of calling Round 2 just to rephrase (while preserving Round 2 for `search_menu`, `get_cart`, menu/price/allergy questions, partial multi-item failures, and accepted `end_call` goodbyes).
  - **Fix 3 (smaller prompt & bounded history):** Trimmed history to 4 caller turns (`MAX_HISTORY_USER_TURNS=4`) and kept tool-call/result pairs only for the last 2 turns (`MAX_HISTORY_TOOL_TURNS=2`), tightened `compactToolResultForHistory`, skipped unrelated `searchMenu` matches on pure checkout turns (`isPureCheckoutUtterance`), and used compact menu lines during ordering while preserving full cart, name, and pickup time.
  - **Fix 4 (fewer wasted rounds, faster retries, non-blocking filler):** Lowered `MAX_TOOL_ROUNDS_PER_TURN` from `4` to `3` (Round 2 forced with `tools=[]`), skipped retrying timed-out follow-up rounds when tools already ran (falling back immediately to tool speech), tightened Round 0 retry timeout (`<= 2500 ms`, `100` max tokens), raised default filler delay to `2500 ms`, aborted any un-sent `"One moment."` filler request as soon as the LLM resolves, and added isolate-level `ISOLATE_FILLER_AUDIO_CACHE`.
  - Covered by `tests/latency-fixes.test.ts` (5 tests).
- [x] **Natural conversation flow & turn-taking fixes after `8b61cd9` (`src/durable-objects/call-session-core.ts`, `src/ordering/order-engine.ts`, `src/ordering/tools.ts`, `src/adapters/tool-call-parser.ts`, `src/adapters/stt.ts`, `src/adapters/flux-stt.ts`, `src/menu/menu-search.ts`, `src/storage/call-store.ts`):**
  - **Call `388375cb` conversation flow (Fixes 1–5):** Direct natural pickup opener without offering to read the menu unprompted plus an unmentioned-item guard blocking hallucinated `add_item` calls; kitchen/prep notes (`"extra sauce"`, `"more sauce"`, `"no onions"`) demoted cleanly into item notes instead of failing `MODIFIER_INVALID`; strict `isValidCustomerFirstName` rejecting meta/reasoning strings so `read_back` never runs before a real name, paired with `sanitizeSpokenReply` meta-text/truncation guards before TTS; 0-LLM-round fast-path for short cut-off fragments (`"Can you"`, `"I want to"`); warm post-confirmation closing responses (`"That sounds good"`, `"Thanks"`, `"No, thanks, bye"`) without repeating `"Order number N is already confirmed"`.
  - **Turn-taking & STT fixes (Fixes 6–11 / I-01..I-11):** `I-02` cancels pending replies on `turnStart` even while generating before audio plays (keeping cart); `I-01` lowers default filler delay to `1000 ms` and pre-warms cached `"One moment."` at call start; `I-03` suppresses short passive backchannels (`"mm-hm"`, `"uh-huh"`, `"yeah"`) while speaking and not waiting for an answer while preserving `"yeah"`/`"yes"` on read-back or yes/no questions; `I-04` records only the plausibly heard prefix in history on barge-in and persists `heard_until_ms` (`markCallTurnInterrupted`); `I-10` stops using Flux `end_of_turn_confidence` for noisy-line repeat/transfer; `I-11` spreads `extractFluxKeyterms` round-robin across all menu categories (item names first, then nicknames) within the 50 limit.
  - Covered by `tests/conversation-flow-fixes.test.ts` (11 tests).
- [x] **Staging seed & deployment guide (`seeds/staging-seed.sql`, `scripts/seed-staging.ts`, [`docs/DEPLOY.md`](./DEPLOY.md)):**
  - Seeds test restaurant `Cedar & Spice Kitchen` and 70-item `menu.v1` v1 snapshot; leaves `transfer_e164` `NULL` and omits any `phone_number` row (no secrets or phone numbers in repo).
- [x] **Verification passing:**
  - `npm run check`: strict TypeScript clean, 70-item menu valid, **27 test files, 122 tests passed**.
  - `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`: bundles cleanly with real `DB`/`KV`/`AI`/`CALL_SESSION` bindings, no `R2`, `LLM_MODEL="@cf/meta/llama-3.3-70b-instruct-fp8-fast"`, `LLM_TIMEOUT_MS="4000"`, and `TTS_VOICE="helena"`.

## Remaining External Steps / Blockers (Not Done Here)

1. **Staging deploy (Alfred):** This environment does not deploy or touch Cloudflare directly. Alfred deploys `phoneaway-staging` from `main` using [`docs/DEPLOY.md`](./DEPLOY.md).
2. **Twilio upgraded account & local number (D2) and test transfer number (D5):** Pending Mahmudul supplying the real numbers before wiring Twilio webhooks and running live phone exit checks (Phases 0, 1, and 2).
3. **R2 enablement on XphereInfo account:** R2 is not enabled yet; audio recording and R2 TTS audio caching stay off until R2 is enabled and the binding is re-added to `wrangler.jsonc`.

## What Is Next (Stopped for Review & Alfred's Deploy — Do Not Start Phase 3 Yet)

1. Alfred deploys `phoneaway-staging` from `main` (free Cloudflare allowance) and runs `npm run smoke:staging`.
2. Once Mahmudul provides the Twilio number (D2) and transfer number (D5), wire Twilio to `phoneaway-staging` and run the first live phone call and Phase 0/1/2 exit checks before starting Phase 3 tuning.
