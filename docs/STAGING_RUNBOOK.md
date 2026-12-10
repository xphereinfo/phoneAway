# phoneAway Staging Runbook

For the current step-by-step staging deployment guide (migrations, seed, Worker secrets, deploy, `/tickets` auth, and `POST /admin/benchmark`), see [`docs/DEPLOY.md`](./DEPLOY.md).

## Key Constraints (Approved Architecture v0.1)

- **Existing XphereInfo Cloudflare account** (D3, PA-011) — never create a second Cloudflare account.
- **Free Cloudflare allowance only** (D1, PA-009) — do not enable Workers Paid during development.
- **Staging only** (Section 18.1) — never deploy to production from `main`, and never touch Tap Away Workers, databases, or domains.
- **No secrets or real phone numbers in git** (Section 15) — set all secrets via `wrangler secret put` (`STREAM_TOKEN_SECRET`, `CALLER_HASH_SALT`, `ADMIN_TOKEN`, `TWILIO_AUTH_TOKEN`).
- **R2 optional** — R2 is not enabled on this account yet, so `r2_buckets` is omitted from `wrangler.jsonc` (no TTS audio cache, call audio recording off) until R2 is enabled later.
