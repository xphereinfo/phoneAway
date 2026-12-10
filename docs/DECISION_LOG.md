# phoneAway Decision Log

Single source of truth: [`docs/phoneAway_Architecture_v0.1.txt`](./phoneAway_Architecture_v0.1.txt) (approved 9 December 2026).

This log records Mahmudul Hoque's twelve decisions (`D1`–`D12`) and five high-impact items copied from Section 21 of the approved architecture, alongside the ADR index from Section 20.

---

## Decisions D1 to D12 (Recorded 9 December 2026 — Section 21.2, Table 30)

| # | Decision | Mahmudul's Answer |
|---|---|---|
| **D1** | Approve Workers Paid ($5/month minimum plus usage) for the shared XphereInfo Cloudflare account. **COST FLAG.** | Approved, only for when we are ready to test the product. Development stays on the free Cloudflare allowance. Mahmudul does the signup himself. |
| **D2** | Approve the Twilio upgrade and initial balance (trial cannot stream audio). **COST FLAG.** | Approved, with auto-recharge off. Mahmudul signs up himself, as with every paid signup. No Twilio account has been created or upgraded. New phoneAway accounts, including Twilio, use `xphereinfo@gmail.com`. |
| **D3** | Separate Cloudflare account for phoneAway, or the existing XphereInfo account? | The existing XphereInfo account, not a separate one. One Workers Paid plan later serves phoneAway and Tap Away; a separate account would mean paying the $5 minimum twice. phoneAway shares quotas, secrets, and billing with Tap Away and the website, and an upgrade applies to the whole account (Section 14.5). |
| **D4** | Which test menu? (Tap Away staging "Test Kitchen" seed menu, a real-looking sample, or another source.) | A real-looking sample menu of 50 to 100 items with sizes and modifier groups. |
| **D5** | Transfer number for the test. | A phone Mahmudul answers himself. No number has been given yet; it is supplied before test calls. |
| **D6** | Who places test calls, and consent to recordings. | Mahmudul places the test calls himself and agrees to be recorded. Replaces the earlier plan of at least three people with different accents. Limitation: accent coverage stays untested until someone else calls, and we flag it before recognition is called passed. |
| **D7** | Closed hours: decline, or take scheduled orders for later? | Take scheduled orders for later. Replaces the earlier plan to decline in the test. |
| **D8** | Should the agent say it is an automated assistant? | Yes, briefly, in the greeting. |
| **D9** | Allow a one-off listening benchmark against a packaged platform's free tier? | Yes, listening only. We do not build on that platform. |
| **D10** | When integration starts, supersede Tap Away ADR-007 with a hybrid (humans in hours, phoneAway after hours or on overflow) or full AI per plan? | Decide after the market-ready judgment, with the Architect. The Architect has not been contacted. |
| **D11** | Pass lines for market readiness (Sections 4 and 16.3). | Approved as written. |
| **D12** | Recording and transcript retention: 30 days? | Yes, 30 days. Evaluation calls are kept longer only with consent. |

---

## Five High-Impact Items (Recorded 9 December 2026 — Section 21.3, Table 31)

| # | Item | Mahmudul's Answer |
|---|---|---|
| **1** | **Voice:** Aura-2 may not sound natural enough. | Try the free fixes first, and ask Mahmudul before any paid voice. |
| **2** | **Turn-taking:** replies may feel slow, or cut callers off. | Keep the plan: tune on real calls, and review with Mahmudul before changing the approach. |
| **3** | **Recognition:** accents, noise, and menu item names. | Free fixes first; review with Mahmudul before a different recogniser; flag the accent gap before recognition is called passed. |
| **4** | **Business case:** cost per call against plan prices. | Measure the real cost per call during the test, and compare it with plan prices once those are set. |
| **5** | **Shared Cloudflare account.** | The existing XphereInfo account, as in D3. |

---

## Architecture Decision Records (ADRs — Section 20)

| ID | Title | Summary |
|---|---|---|
| **PA-001** | Separate private repo and service | Build in `xphereinfo/phoneAway` (private) on the existing XphereInfo Cloudflare account (D3); connect to Tap Away later only via the versioned interface in Section 6.4. |
| **PA-002** | Build our own voice pipeline on Cloudflare (Option A) | Twilio Media Streams, Edge Worker, one Durable Object per call, Flux, benchmarked Workers AI LLM, Aura-2 — each behind an adapter. |
| **PA-003** | Twilio for telephony in the test, behind an adapter | Upgraded Twilio account with one local number (D2); all Twilio specifics isolated inside the telephony adapter. |
| **PA-004** | Flux to listen, Aura-2 to speak, model by benchmark | `@cf/deepgram/flux` + `@cf/deepgram/aura-2-en` (`aura-1` for cheap runs); Week 1 staging benchmark selected `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (see note below). |
| **PA-005** | Number identifies restaurant; menu stored as versioned snapshots | Called number maps to one restaurant location; active `menu.v1` snapshot loaded at call start; version recorded on every order. |
| **PA-006** | Deterministic order engine; the model never prices | Cart, prices, modifiers, tax, hours, 86, and read-back are ordinary code. Model acts only via validated tools. |
| **PA-007** | No payment on the call | Pay at pickup only. Never collect or store card numbers by voice; redact card-like digit runs from transcripts and logs. |
| **PA-008** | Test order sink is a ticket view; later Tap Away order API | Confirmed orders stored in phoneAway for reviewer ticket view; order sink adapter later calls Tap Away `place_order` with `source=phone`. |
| **PA-009** | Workers Paid when ready to test the product | Stay on free Cloudflare allowance during development; upgrade shared account only when ready to test (D1). |
| **PA-010** | Recordings with notice; 30-day retention | Recording notice + brief automated-assistant line in greeting (D8); stereo WAV in R2; 30-day deletion except consented evaluation calls (D12). |
| **PA-011** | Use the existing XphereInfo Cloudflare account | Shared Cloudflare account with Tap Away and website (D3); keep phoneAway usage visible separately; report any quota clash before billing changes. |

---

## PA-004 Benchmark Selection Note (Recorded 9 December 2026)

- **Selected model (`LLM_MODEL`):** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (approved by Mahmudul after staging `POST /admin/benchmark` runs: **5/5** menu Q&A accuracy and tool-call check passed twice).
- **Live-call LLM timeout (`LLM_TIMEOUT_MS`):** Raised from `1500 ms` to configurable `LLM_TIMEOUT_MS=4000` after measured Llama tool-call (~2222 ms) and menu Q&A (up to ~2200 ms) turns, keeping the existing retry-once + `"One moment."` filler behavior when exceeded.
- **Duplicate `add_item` safeguard:** Because Llama emitted duplicate `add_item` tool calls for one request during the benchmark, `OrderToolExecutor` deduplicates identical `add_item` calls within the same caller turn (or matching `idempotency_key`) by returning the current cart without adding a duplicate, while allowing genuine repeat orders in later turns.
