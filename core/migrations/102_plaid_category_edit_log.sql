-- 102_plaid_category_edit_log.sql
-- Append-only history of accounting category edits (Issue #593): rules, taxonomy
-- nodes and per-transaction overrides are updated in place, so the state before
-- and after every edit is kept here. Never UPDATE or DELETE rows in this table.

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.plaid_category_edit_log` (
  event_id STRING NOT NULL,
  entity STRING NOT NULL,      -- rule | taxonomy | txn_override
  entity_id STRING NOT NULL,
  action STRING NOT NULL,      -- create | update | enable | disable | set | clear
  old_value JSON,
  new_value JSON,
  edited_by STRING,
  edited_at TIMESTAMP NOT NULL,
  source STRING                -- console | seed | fix-picker-overrides
)
PARTITION BY DATE(edited_at);
