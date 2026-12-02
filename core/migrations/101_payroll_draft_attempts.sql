-- 101_payroll_draft_attempts.sql
-- Issue #579: /payroll says whether it is safe to run payroll, and a draft that
-- stopped before Preview is retried (up to 3 attempts per set of totals).
--
-- preview_at_utc   when preview_hours / preview_gross were read (ok runs only),
--                  so a later failed run never makes an old reading look current.
-- attempt_hours    console totals the latest finished run tried to key; with
-- attempt_pay      fail_count they stop retries once the same totals failed 3x.
-- fail_count       consecutive failed attempts for attempt_*; 0 after an ok run.
--
-- Apply: BHAGA_DATASTORE=bigquery python3 -c
--   "from core.datastore import ensure_schema; print(ensure_schema())"

ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs`
  ADD COLUMN IF NOT EXISTS preview_at_utc TIMESTAMP;

ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs`
  ADD COLUMN IF NOT EXISTS attempt_hours FLOAT64;

ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs`
  ADD COLUMN IF NOT EXISTS attempt_pay FLOAT64;

ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs`
  ADD COLUMN IF NOT EXISTS fail_count INT64;
