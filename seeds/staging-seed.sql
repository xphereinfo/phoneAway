-- phoneAway staging D1 seed (run after migrations/0001_initial_schema.sql)
-- Source menu: data/menus/test-restaurant-menu.v1.json (70 items, menu.v1, v1)
--
-- IMPORTANT (D2, D5):
--   - `restaurant.transfer_e164` is intentionally NULL (empty) until Mahmudul provides a test transfer number.
--   - No `phone_number` row is inserted here; do not invent a Twilio number. Add it once Mahmudul upgrades
--     Twilio and supplies the real E.164 number (either via `npm run seed:staging -- --twilio-number +1...`
--     or by inserting a row into `phone_number`).
--   - Also load the active menu JSON into KV (`11111111-1111-4111-8111-111111111111:menu:active`) via
--     `npm run seed:staging` so the Worker can serve the menu with R2 disabled.

INSERT INTO restaurant (
  id,
  name,
  status,
  timezone,
  tax_rate_bps,
  prep_minutes,
  hours,
  holiday_hours,
  transfer_e164,
  max_order_cents,
  tapaway_tenant_id,
  tapaway_location_id,
  created_at
) VALUES (
  '11111111-1111-4111-8111-111111111111',
  'Cedar & Spice Kitchen',
  'test',
  'America/New_York',
  600,
  20,
  '{"sun":[{"open":"12:00","close":"20:00","lastOrderCutoffMinutes":20}],"mon":[],"tue":[{"open":"11:00","close":"21:30","lastOrderCutoffMinutes":15}],"wed":[{"open":"11:00","close":"21:30","lastOrderCutoffMinutes":15}],"thu":[{"open":"11:00","close":"21:30","lastOrderCutoffMinutes":15}],"fri":[{"open":"11:00","close":"22:30","lastOrderCutoffMinutes":15}],"sat":[{"open":"11:00","close":"22:30","lastOrderCutoffMinutes":15}]}',
  NULL,
  NULL, -- EMPTY (D5): set transfer_e164 once Mahmudul supplies the test transfer number
  25000,
  NULL,
  NULL,
  '2026-12-09T12:00:00Z'
) ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  timezone = excluded.timezone,
  tax_rate_bps = excluded.tax_rate_bps,
  prep_minutes = excluded.prep_minutes,
  hours = excluded.hours,
  max_order_cents = excluded.max_order_cents;

-- Deactivate any older snapshots for this restaurant while keeping them for audit (Section 11.1)
UPDATE menu_snapshot
SET is_active = 0
WHERE restaurant_id = '11111111-1111-4111-8111-111111111111'
  AND version != 1;

INSERT INTO menu_snapshot (
  id,
  restaurant_id,
  version,
  schema,
  source,
  checksum,
  r2_key,
  item_count,
  validated_by,
  published_at,
  is_active,
  created_at
) VALUES (
  '11111111-1111-4111-8111-000000000001',
  '11111111-1111-4111-8111-111111111111',
  1,
  'menu.v1',
  'manual',
  '7ff9668da198679c9cf74e0b9df593106a62c53ef09ecf0295223f98842693b9',
  'kv:11111111-1111-4111-8111-111111111111:menu:active',
  70,
  'staging-seed-sql',
  '2026-12-09T12:00:00Z',
  1,
  '2026-12-09T12:00:00Z'
) ON CONFLICT(restaurant_id, version) DO UPDATE SET
  checksum = excluded.checksum,
  r2_key = excluded.r2_key,
  item_count = excluded.item_count,
  validated_by = excluded.validated_by,
  published_at = excluded.published_at,
  is_active = 1;

-- EMPTY (D2): Twilio phone number mapping intentionally omitted — do not invent numbers.
-- Once Mahmudul supplies the real Twilio local number, either run:
--   npm run seed:staging -- --twilio-number "+1XXXXXXXXXX" --transfer-e164 "+1YYYYYYYYYY"
-- or execute:
-- INSERT INTO phone_number (id, restaurant_id, e164, provider, provider_sid, mode, published_e164, active_from, active_to, created_at)
-- VALUES ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', '', 'twilio', NULL, 'test', NULL, '2026-12-09T12:00:00Z', NULL, '2026-12-09T12:00:00Z');

INSERT OR IGNORE INTO audit_log (id, restaurant_id, who, what, detail, occurred_at)
VALUES (
  '11111111-1111-4111-8111-audit0000001',
  '11111111-1111-4111-8111-111111111111',
  'staging-seed-sql',
  'menu.seeded',
  '{"version":1,"itemCount":70}',
  '2026-12-09T12:00:00Z'
);
