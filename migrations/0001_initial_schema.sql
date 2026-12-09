-- phoneAway initial D1 (SQLite) schema migration
-- Source of truth: docs/phoneAway_Architecture_v0.1.txt, Section 13 (Data model)
-- Rules:
--   - Every table carries restaurant_id (multi-tenant isolation from day one, R9 / Section 6.3).
--   - Money is stored in integer cents (never floating point).
--   - IDs are random UUIDs (TEXT).
--   - Timestamps are UTC ISO-8601 strings (TEXT).
--   - Expand-and-contract migrations: add-only first.

PRAGMA foreign_keys = ON;

-- 1. restaurant: One row per restaurant location. Tap Away IDs are NULL in test.
CREATE TABLE IF NOT EXISTS restaurant (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('test', 'active', 'paused', 'offboarded')),
  timezone TEXT NOT NULL,
  tax_rate_bps INTEGER NOT NULL CHECK (tax_rate_bps >= 0 AND tax_rate_bps <= 10000),
  prep_minutes INTEGER NOT NULL CHECK (prep_minutes >= 0),
  hours TEXT NOT NULL,          -- JSON weekly opening hours schedule
  holiday_hours TEXT,           -- JSON holiday overrides (nullable)
  transfer_e164 TEXT,           -- Nullable until transfer number is supplied (D5)
  max_order_cents INTEGER NOT NULL CHECK (max_order_cents > 0),
  tapaway_tenant_id TEXT,       -- NULL in test
  tapaway_location_id TEXT,     -- NULL in test
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

-- 2. phone_number: Maps called E.164 number to exactly one restaurant location.
CREATE TABLE IF NOT EXISTS phone_number (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  e164 TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('twilio', 'telnyx', 'sip')),
  provider_sid TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('test', 'forwarded', 'ported', 'native')),
  published_e164 TEXT,          -- Number customers dial, if forwarded
  active_from TEXT NOT NULL,    -- UTC ISO-8601
  active_to TEXT,               -- NULL while active; UTC ISO-8601 when retired
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

-- Unique on e164 among active rows (Section 13)
CREATE UNIQUE INDEX IF NOT EXISTS idx_phone_number_e164_active
  ON phone_number(e164)
  WHERE active_to IS NULL;

CREATE INDEX IF NOT EXISTS idx_phone_number_restaurant
  ON phone_number(restaurant_id);

-- 3. menu_snapshot: Index and audit trail for versioned menu.v1 snapshots stored in R2 and KV.
CREATE TABLE IF NOT EXISTS menu_snapshot (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  schema TEXT NOT NULL DEFAULT 'menu.v1' CHECK (schema = 'menu.v1'),
  source TEXT NOT NULL CHECK (source IN ('manual', 'pdf', 'photo', 'tapaway')),
  checksum TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  item_count INTEGER NOT NULL CHECK (item_count >= 0),
  validated_by TEXT NOT NULL,
  published_at TEXT NOT NULL,   -- UTC ISO-8601
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_snapshot_restaurant_version
  ON menu_snapshot(restaurant_id, version);

CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_snapshot_restaurant_active
  ON menu_snapshot(restaurant_id)
  WHERE is_active = 1;

-- 4. call: One row per inbound call. Reproducible model & config versions for evaluation.
CREATE TABLE IF NOT EXISTS call (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  phone_number_id TEXT NOT NULL REFERENCES phone_number(id),
  provider TEXT NOT NULL DEFAULT 'twilio',
  provider_call_id TEXT NOT NULL,
  from_hash TEXT NOT NULL,
  from_masked TEXT NOT NULL,
  forwarded_from_masked TEXT,
  started_at TEXT NOT NULL,     -- UTC ISO-8601
  answered_at TEXT,             -- UTC ISO-8601
  ended_at TEXT,                -- UTC ISO-8601
  duration_s INTEGER CHECK (duration_s IS NULL OR duration_s >= 0),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('order', 'question', 'transfer', 'abandoned', 'error', 'closed')),
  transfer_reason TEXT,
  menu_snapshot_id TEXT REFERENCES menu_snapshot(id),
  stt_model TEXT NOT NULL,
  llm_model TEXT NOT NULL,
  tts_model TEXT NOT NULL,
  voice TEXT NOT NULL,
  config_version TEXT NOT NULL,
  latency_p50_ms INTEGER CHECK (latency_p50_ms IS NULL OR latency_p50_ms >= 0),
  latency_p95_ms INTEGER CHECK (latency_p95_ms IS NULL OR latency_p95_ms >= 0),
  barge_ins INTEGER NOT NULL DEFAULT 0 CHECK (barge_ins >= 0),
  false_barge_ins INTEGER NOT NULL DEFAULT 0 CHECK (false_barge_ins >= 0),
  neurons_used INTEGER NOT NULL DEFAULT 0 CHECK (neurons_used >= 0),
  est_cost_microusd INTEGER NOT NULL DEFAULT 0 CHECK (est_cost_microusd >= 0),
  recording_r2_key TEXT,
  retention_until TEXT,         -- UTC ISO-8601 (30 days default per D12; extended only with consent)
  eval_consent INTEGER NOT NULL DEFAULT 0 CHECK (eval_consent IN (0, 1)),
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_call_restaurant_started
  ON call(restaurant_id, started_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_call_provider_call_id
  ON call(provider_call_id);

-- 5. call_turn: Transcript rows, one per caller or agent turn. Card digits redacted before insert.
CREATE TABLE IF NOT EXISTS call_turn (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES call(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  speaker TEXT NOT NULL CHECK (speaker IN ('caller', 'agent')),
  text_redacted TEXT NOT NULL,
  started_ms INTEGER NOT NULL CHECK (started_ms >= 0),
  ended_ms INTEGER CHECK (ended_ms IS NULL OR ended_ms >= started_ms),
  eot_confidence REAL CHECK (eot_confidence IS NULL OR (eot_confidence >= 0.0 AND eot_confidence <= 1.0)),
  eager_used INTEGER NOT NULL DEFAULT 0 CHECK (eager_used IN (0, 1)),
  interrupted INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
  heard_until_ms INTEGER CHECK (heard_until_ms IS NULL OR heard_until_ms >= 0),
  response_latency_ms INTEGER CHECK (response_latency_ms IS NULL OR response_latency_ms >= 0),
  tool_calls TEXT,              -- JSON array of tool calls (nullable)
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_call_turn_call_seq
  ON call_turn(call_id, seq);

CREATE INDEX IF NOT EXISTS idx_call_turn_restaurant
  ON call_turn(restaurant_id);

-- 6. "order": Food order record mirroring Tap Away fields where they overlap.
-- Quoted identifier matches Section 13 table name `order`.
CREATE TABLE IF NOT EXISTS "order" (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  call_id TEXT NOT NULL REFERENCES call(id),
  order_number INTEGER NOT NULL CHECK (order_number >= 1),
  status TEXT NOT NULL CHECK (status IN ('draft', 'confirmed', 'cancelled', 'submitted', 'failed')),
  idempotency_key TEXT NOT NULL,
  customer_first_name TEXT,
  callback_hash TEXT,
  pickup_at TEXT,               -- UTC ISO-8601
  is_scheduled INTEGER NOT NULL DEFAULT 0 CHECK (is_scheduled IN (0, 1)),
  subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  payment TEXT NOT NULL DEFAULT 'pay_at_pickup' CHECK (payment = 'pay_at_pickup'),
  menu_snapshot_id TEXT NOT NULL REFERENCES menu_snapshot(id),
  readback_confirmed_at TEXT,   -- UTC ISO-8601
  external_ref TEXT,            -- Tap Away order ID later
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_order_restaurant_created
  ON "order"(restaurant_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_order_idempotency_key
  ON "order"(idempotency_key);

-- 7. order_item: Item names and prices copied at order time.
CREATE TABLE IF NOT EXISTS order_item (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES "order"(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  item_ref TEXT NOT NULL,
  name_copy TEXT NOT NULL,
  size_copy TEXT,
  qty INTEGER NOT NULL CHECK (qty >= 1),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  note TEXT,
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_order_item_order
  ON order_item(order_id);

CREATE INDEX IF NOT EXISTS idx_order_item_restaurant
  ON order_item(restaurant_id);

-- 8. order_item_modifier: Modifier names and prices copied at order time.
CREATE TABLE IF NOT EXISTS order_item_modifier (
  id TEXT PRIMARY KEY,
  order_item_id TEXT NOT NULL REFERENCES order_item(id),
  order_id TEXT NOT NULL REFERENCES "order"(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  modifier_ref TEXT NOT NULL,
  name_copy TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_order_item_modifier_item
  ON order_item_modifier(order_item_id);

CREATE INDEX IF NOT EXISTS idx_order_item_modifier_restaurant
  ON order_item_modifier(restaurant_id);

-- 9. evaluation: Listener scores from Section 16 market-readiness evaluation.
CREATE TABLE IF NOT EXISTS evaluation (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES call(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  rater TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  voice_score REAL NOT NULL CHECK (voice_score >= 1.0 AND voice_score <= 5.0),
  timing_score REAL NOT NULL CHECK (timing_score >= 1.0 AND timing_score <= 5.0),
  interruptions_score REAL NOT NULL CHECK (interruptions_score >= 1.0 AND interruptions_score <= 5.0),
  phrasing_score REAL NOT NULL CHECK (phrasing_score >= 1.0 AND phrasing_score <= 5.0),
  happy_to_order_again INTEGER CHECK (happy_to_order_again IS NULL OR happy_to_order_again IN (0, 1)),
  order_correct INTEGER NOT NULL CHECK (order_correct IN (0, 1)),
  errors TEXT,                  -- JSON array of errors (nullable)
  notes TEXT,
  rated_at TEXT NOT NULL,       -- UTC ISO-8601
  created_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_evaluation_call
  ON evaluation(call_id);

CREATE INDEX IF NOT EXISTS idx_evaluation_restaurant
  ON evaluation(restaurant_id);

-- 10. usage_daily: Feeds cost cliff triggers (Section 14.4) and later usage.v1.
CREATE TABLE IF NOT EXISTS usage_daily (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  date TEXT NOT NULL,           -- YYYY-MM-DD (UTC)
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  minutes REAL NOT NULL DEFAULT 0.0 CHECK (minutes >= 0.0),
  stt_minutes REAL NOT NULL DEFAULT 0.0 CHECK (stt_minutes >= 0.0),
  tts_chars INTEGER NOT NULL DEFAULT 0 CHECK (tts_chars >= 0),
  llm_in_tokens INTEGER NOT NULL DEFAULT 0 CHECK (llm_in_tokens >= 0),
  llm_out_tokens INTEGER NOT NULL DEFAULT 0 CHECK (llm_out_tokens >= 0),
  neurons INTEGER NOT NULL DEFAULT 0 CHECK (neurons >= 0),
  twilio_minutes REAL NOT NULL DEFAULT 0.0 CHECK (twilio_minutes >= 0.0),
  est_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (est_cost_cents >= 0),
  updated_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_daily_restaurant_date
  ON usage_daily(restaurant_id, date);

-- 11. outbox: Transactional outbox for at-least-once delivery to Tap Away later (Section 6.4).
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,          -- Event UUID (used for receiver deduplication)
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  type TEXT NOT NULL,           -- e.g. call.completed.v1, usage.v1
  payload TEXT NOT NULL,        -- JSON event payload
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL,-- UTC ISO-8601
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'delivered', 'failed')),
  created_at TEXT NOT NULL,     -- UTC ISO-8601
  updated_at TEXT NOT NULL      -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_outbox_status_next_attempt
  ON outbox(status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_outbox_restaurant
  ON outbox(restaurant_id);

-- 12. audit_log: Audit trail for admin and operational actions.
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  who TEXT NOT NULL,
  what TEXT NOT NULL,
  detail TEXT,                  -- JSON detail (nullable)
  occurred_at TEXT NOT NULL     -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_audit_log_restaurant_occurred
  ON audit_log(restaurant_id, occurred_at);
