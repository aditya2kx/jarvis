-- 100: edit any closed ADP punch from the console /labor Punches table.
--
-- A punch_gap_decisions row with prev_out_time set changes an existing closed
-- entry: open_entry_index is the entry's position in the ADP day panel,
-- prev_in_time / prev_out_time what ADP showed when the operator edited it,
-- in_time / out_time the new times. punch_fix_apply writes it only while ADP
-- still shows prev_*, so a punch changed in ADP since the edit is never
-- overwritten.
--
-- Apply: BHAGA_DATASTORE=bigquery python3 -c \
--   "from core.datastore import ensure_schema; print(ensure_schema())"

ALTER TABLE `jarvis-bhaga-prod.bhaga.punch_gap_decisions`
  ADD COLUMN IF NOT EXISTS prev_in_time STRING;

ALTER TABLE `jarvis-bhaga-prod.bhaga.punch_gap_decisions`
  ADD COLUMN IF NOT EXISTS prev_out_time STRING;
