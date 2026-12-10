-- 107_cashflow.sql
-- Monthly cash flow forecast on /accounting (Issue #600). Operator estimates, estimate
-- rules and settings are append-only — an edit or delete is a new row, and the latest
-- row per id (or key) is current. One copy for both stores (`store` column); the console
-- reads them from the default dataset whatever store is open, like the pool tables (103).

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.cashflow_estimates` (
  id STRING NOT NULL,
  store STRING NOT NULL,             -- palmetto | houston
  date DATE NOT NULL,                -- day the money moves
  amount_cents INT64 NOT NULL,       -- signed: + money in, − money out
  category_id STRING NOT NULL,       -- plaid_taxonomy_nodes.id
  subcategory_id STRING,
  name STRING NOT NULL,
  note STRING,
  status STRING NOT NULL,            -- active | deleted
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.cashflow_rules` (
  id STRING NOT NULL,
  store STRING NOT NULL,
  name STRING NOT NULL,
  category_id STRING NOT NULL,
  subcategory_id STRING,
  counterparty STRING,               -- bank counterparty this rule stands for (replaces its detected line)
  amount_cents INT64 NOT NULL,       -- signed, per occurrence
  every_months INT64 NOT NULL,       -- 1 = monthly
  day_of_month INT64 NOT NULL,
  start_date DATE,
  end_date DATE,
  enabled BOOL NOT NULL,
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.cashflow_settings` (
  key STRING NOT NULL,               -- hq_split_austin_pct | hq_terms_business_days | dry_goods_every_months | dry_goods_cents_<store> | run_cost_cents | deposit_lag_days
  value STRING NOT NULL,
  recorded_by STRING NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.cashflow_forecast_snapshots` (
  snapshot_date DATE NOT NULL,
  store STRING NOT NULL,             -- palmetto | houston | texas
  month STRING NOT NULL,             -- YYYY-MM
  money_in FLOAT64 NOT NULL,
  money_out FLOAT64 NOT NULL,
  cash_flow FLOAT64 NOT NULL,
  low FLOAT64 NOT NULL,
  high FLOAT64 NOT NULL,
  recorded_at TIMESTAMP NOT NULL
);
