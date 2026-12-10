-- phoneAway D1 (SQLite) migration: per-turn transcript review notes for /phoneAwayTranscriptLog
-- Rules:
--   - Expand-and-contract: add-only migration; never modifies `call` or `call_turn`.
--   - Keyed by (call_id, turn_id) with restaurant_id for multi-tenant isolation (R9 / Section 6.3).
--   - Timestamps are UTC ISO-8601 strings (TEXT).

CREATE TABLE IF NOT EXISTS call_turn_review (
  call_id TEXT NOT NULL REFERENCES call(id),
  turn_id TEXT NOT NULL REFERENCES call_turn(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  acted_differently TEXT,
  place_to_improve TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (call_id, turn_id)
);

CREATE INDEX IF NOT EXISTS idx_call_turn_review_call
  ON call_turn_review(call_id);

CREATE INDEX IF NOT EXISTS idx_call_turn_review_restaurant
  ON call_turn_review(restaurant_id);
