-- Atomic per-restaurant daily kitchen/draft order counters.
-- Expand-and-contract: add-only table + unique index. Existing order rows stay valid.
-- last_order_number is incremented with INSERT ... ON CONFLICT DO UPDATE ... RETURNING
-- so concurrent confirms cannot allocate the same number. The business_date key is the
-- restaurant's local calendar date, not UTC.

CREATE TABLE IF NOT EXISTS daily_order_counter (
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  business_date TEXT NOT NULL, -- YYYY-MM-DD in restaurant local time
  purpose TEXT NOT NULL CHECK (purpose IN ('confirmed', 'draft')),
  last_order_number INTEGER NOT NULL CHECK (last_order_number >= 0),
  PRIMARY KEY (restaurant_id, business_date, purpose)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_order_counter_restaurant_date_purpose
  ON daily_order_counter(restaurant_id, business_date, purpose);
