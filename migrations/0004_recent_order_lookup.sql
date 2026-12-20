-- Lightweight lookup of recent submitted orders by caller phone hash.
-- Expand-and-contract: add-only indexes; existing rows stay valid.
-- callback_hash already stores the hashed caller number on confirmed orders.
-- Older rows with a NULL callback_hash still resolve through call.from_hash.

CREATE INDEX IF NOT EXISTS idx_order_restaurant_callback_created
  ON "order"(restaurant_id, callback_hash, created_at);

CREATE INDEX IF NOT EXISTS idx_call_restaurant_from_hash
  ON call(restaurant_id, from_hash);
