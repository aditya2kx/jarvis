-- 103_inventory_pool.sql
-- Texas frozen-tub pool (Issue #599): HQ ships frozen tubs to the Houston walk-in for
-- both stores; Houston → Austin runs (Austin's inventory_restock_orders) move them on.
-- Both tables are append-only — a correction is a new row, and the latest row per key
-- is current. The console reads them from the default dataset whatever store is open.

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.inventory_pool_deliveries` (
  pool STRING NOT NULL,              -- texas
  delivery_date DATE NOT NULL,
  item STRING NOT NULL,              -- base, as in inventory_closing_daily.item
  austin_tubs FLOAT64 NOT NULL,      -- invoiced to Austin
  houston_tubs FLOAT64 NOT NULL,     -- invoiced to Houston
  unit_price_cents INT64,            -- HQ price per tub
  note STRING,
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.inventory_pool_settings` (
  pool STRING NOT NULL,
  key STRING NOT NULL,               -- reorder_days_of_cover | hq_lead_days | order_target_days
  value STRING NOT NULL,
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);
