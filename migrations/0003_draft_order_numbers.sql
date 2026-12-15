-- Abandoned carts must not occupy the daily kitchen sequence.
-- Existing draft rows keep a number (the column is NOT NULL) but move into a
-- placeholder band that confirmed orders never use and the agent never speaks.
UPDATE "order"
SET order_number = 1000000 + order_number
WHERE status = 'draft' AND order_number < 1000000;
