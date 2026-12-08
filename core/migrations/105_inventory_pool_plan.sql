-- 105_inventory_pool_plan.sql
-- Issue #599: the Texas pool gets the same Restock / Order tubs / Current Qty editing as
-- Austin. Append-only like 103 — a correction is a new row; the latest per key is current.

-- Upcoming HQ delivery dates the operator registered or removed (cadence fills the rest).
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.inventory_pool_schedule` (
  pool STRING NOT NULL,
  delivery_date DATE NOT NULL,
  status STRING NOT NULL,            -- planned | removed
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);

-- Manual Order tubs on an estimated HQ delivery; tubs NULL clears the pin.
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.inventory_pool_pins` (
  pool STRING NOT NULL,
  delivery_date DATE NOT NULL,
  item STRING NOT NULL,
  tubs FLOAT64,
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);

-- Pool Current Qty override (Houston + Austin); lasts until the next closing in either store.
-- qty NULL clears it.
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.inventory_pool_qty_overrides` (
  pool STRING NOT NULL,
  item STRING NOT NULL,
  qty FLOAT64,
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);
