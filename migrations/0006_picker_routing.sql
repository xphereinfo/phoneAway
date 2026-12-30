-- Per-number inbound routing: direct restaurant vs picker group.
-- Expand-and-contract: add-only columns and tables. Existing phone_number rows
-- default to routing_mode = 'direct' and keep mapping To -> one restaurant.
-- Picker options are data rows keyed by restaurant_id so a new restaurant is a
-- menu file + restaurant/seed row + picker_option row.

ALTER TABLE phone_number ADD COLUMN routing_mode TEXT NOT NULL DEFAULT 'direct';
ALTER TABLE phone_number ADD COLUMN picker_group_id TEXT;

CREATE TABLE IF NOT EXISTS picker_group (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS picker_option (
  id TEXT PRIMARY KEY,
  picker_group_id TEXT NOT NULL REFERENCES picker_group(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  digit TEXT NOT NULL,
  spoken_name TEXT NOT NULL,
  aliases TEXT NOT NULL, -- JSON array of spoken aliases
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_picker_option_group_digit
  ON picker_option(picker_group_id, digit);

CREATE UNIQUE INDEX IF NOT EXISTS idx_picker_option_group_restaurant
  ON picker_option(picker_group_id, restaurant_id);

CREATE INDEX IF NOT EXISTS idx_picker_option_restaurant
  ON picker_option(restaurant_id);

CREATE INDEX IF NOT EXISTS idx_phone_number_picker_group
  ON phone_number(picker_group_id);
