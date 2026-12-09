# phoneAway Status

Last updated: 2026-12-09
Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026)

## Phase 0 (Setup — Coding Deliverables)

- [x] TypeScript Cloudflare Worker + `CallSession` Durable Object project initialized in `xphereinfo/phoneAway` (`wrangler.jsonc`, `tsconfig.json`, `package.json`) with free-tier local/staging config only.
- [x] Adapter boundaries defined under `src/adapters/`: telephony, STT, LLM (model kept config-driven for Week 1 benchmark), TTS, ordering engine, menu source, and order sink.
- [x] `docs/` created with verbatim approved architecture (`docs/phoneAway_Architecture_v0.1.txt`), decision log copying `D1`–`D12` and the 5 high-impact items (`docs/DECISION_LOG.md`), and this status tracker.
- [x] Section 13 D1 SQLite data model implemented in `migrations/0001_initial_schema.sql` (all 12 tables, `restaurant_id` on every table, money in integer cents, UUID IDs, UTC timestamps, required indexes and constraints).
- [x] Sample 70-item test menu (`data/menus/test-restaurant-menu.v1.json`) with sizes, modifier groups, allergens, spoken nicknames, and 86'd items, plus `menu.v1` validator (`src/menu/validator.ts`, `scripts/validate-menu.ts`).
- [x] Secret scanner added in CI (`.github/workflows/ci.yml` with open-source `gitleaks` + `.gitleaks.toml`) and local secret hygiene test.
- [x] Phase 0 test suite passing (`npm run check`: typecheck, menu validation, data model migration tests, secret hygiene).

## Phase 1 (First Answered Call — In Progress)

- [ ] Twilio webhook handler (signature verification, number-to-restaurant lookup, budget guard, single-use stream token, TwiML `<Connect><Stream>`).
- [ ] `CallSession` Durable Object live voice session orchestrator.
- [ ] 8 kHz mu-law <-> 16-bit linear PCM audio conversion (plus optional 16 kHz upsampling).
- [ ] Deepgram Flux STT adapter (`@cf/deepgram/flux`) and Deepgram Aura-2 TTS adapter (`@cf/deepgram/aura-2-en`, with Aura-1 option).
- [ ] Config-driven Workers AI LLM adapter (model not locked in) + Week 1 benchmark harness scaffold.
- [ ] Greeting with recording notice and brief automated-assistant line (D8), simple menu & hours Q&A, barge-in clear, and latency/neuron logging.
- [ ] Simulated end-to-end call tests.

## Blockers / Deferred External Steps (No Action Taken Without Mahmudul)

1. **Twilio upgraded account and local number (D2):** Not created or upgraded yet. Mahmudul performs every paid signup himself. Required before the Phase 0 / Phase 1 live-call exit checks ("Number rings our Worker" and live phone call answer).
2. **Existing XphereInfo Cloudflare account staging resources (D1, D3):** No Cloudflare deployment, billing change, or account creation has been performed. D1/KV/R2 staging resource IDs in `wrangler.jsonc` remain placeholders (`0000...`) until staging is provisioned on the existing XphereInfo account on the free allowance.
3. **Transfer phone number (D5):** Pending Mahmudul supplying a test transfer number before live test calls.
4. **Week 1 Workers AI LLM benchmark (PA-004):** Live model benchmark requires Cloudflare Workers AI access; LLM model remains configurable (`LLM_MODEL=benchmark-pending`) until measured.
