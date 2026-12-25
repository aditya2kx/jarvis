-- 109_premium_pay_rules.sql
-- Issue #642: premium pay windows. "Anyone working 12-24 / 12-25 earns $18.25"
-- (Austin) / "$17.25" (Houston), edited from /payroll so the next holiday is a
-- console entry, never a deploy (user-preferences #29).
--
-- premium_pay_rules        one row per version of a rule, insert-only: an edit
--                          or delete (deleted = TRUE) is a new row with the same
--                          rule_id; the latest created_at wins, so superseded
--                          versions stay as history (user-preferences #31).
-- model_premium_pay_daily  employee x day minutes paid at a rule rate, built by
--                          the nightly materialize from punches (pay is
--                          max(base, rule rate); highest rate wins over solo).
-- premium_pay_rate_adp_sync one row per attempt to add a rule rate to an
--                          employee's ADP Payroll info, insert-only.
--
-- Apply: BHAGA_DATASTORE=bigquery python3 -c
--   "from core.datastore import ensure_schema; print(ensure_schema())"
-- (and again with BHAGA_BQ_DATASET=bhaga_houston for Houston).

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.premium_pay_rules` (
  store STRING NOT NULL,
  rule_id STRING NOT NULL,
  label STRING NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  rate_cents INT64 NOT NULL,
  note STRING,
  created_by STRING,
  created_at TIMESTAMP NOT NULL,
  deleted BOOL
);

CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_premium_pay_rules_current` AS
SELECT * EXCEPT (rn)
FROM (
  SELECT
    *,
    ROW_NUMBER() OVER (PARTITION BY store, rule_id ORDER BY created_at DESC) AS rn
  FROM `jarvis-bhaga-prod.bhaga.premium_pay_rules`
)
WHERE rn = 1 AND NOT IFNULL(deleted, FALSE);

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.model_premium_pay_daily` (
  date DATE NOT NULL,
  employee STRING NOT NULL,
  rule_id STRING,
  label STRING,
  base_rate_cents INT64,
  rate_cents INT64,
  minutes INT64,
  hours FLOAT64,
  premium_cents INT64,
  materialized_at TIMESTAMP
)
PARTITION BY date;

CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.premium_pay_rate_adp_sync` (
  store STRING NOT NULL,
  employee STRING NOT NULL,
  rate_cents INT64 NOT NULL,
  status STRING NOT NULL,
  error STRING,
  synced_at TIMESTAMP NOT NULL
);

-- One row per (pay period, employee, rate) = one ADP rate line. Days are assigned
-- to the latest pay_period_start at or before them, never BETWEEN start and end:
-- model_labor_period truncates the open period's end to the data window, and a
-- BETWEEN join would drop the newest premium hours (same fix as migration 071).
CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_premium_pay_period` AS
WITH period_starts AS (
  SELECT DISTINCT pay_period_start AS ps
  FROM `jarvis-bhaga-prod.bhaga.model_labor_period`
),
assigned AS (
  SELECT
    p.date,
    p.employee,
    p.label,
    p.base_rate_cents,
    p.rate_cents,
    p.minutes,
    p.premium_cents,
    MAX(st.ps) AS period_start
  FROM `jarvis-bhaga-prod.bhaga.model_premium_pay_daily` p
  JOIN period_starts st
    ON st.ps <= p.date
  GROUP BY
    p.date, p.employee, p.label, p.base_rate_cents, p.rate_cents,
    p.minutes, p.premium_cents
)
SELECT
  period_start,
  employee,
  rate_cents,
  STRING_AGG(DISTINCT label, ', ' ORDER BY label)  AS labels,
  MIN(date)                                        AS first_date,
  MAX(date)                                        AS last_date,
  ANY_VALUE(base_rate_cents)                       AS base_rate_cents,
  SUM(minutes)                                     AS minutes,
  ROUND(SUM(minutes) / 60.0, 2)                    AS hours,
  SUM(premium_cents)                               AS premium_cents,
  ROUND(SUM(premium_cents) / 100.0, 2)             AS premium_dollars
FROM assigned
GROUP BY period_start, employee, rate_cents;

-- vw_solo_hours_period, copied forward from 072 with premium_solo_minutes /
-- premium_solo_hours: solo time on days that still earn the solo premium. A day
-- a premium pay rule supersedes (or one past solo_shift_end_date) is
-- eligible = FALSE, so its solo minutes stay visible as coverage but are never
-- keyed as a rate-2 line. solo_hours keeps meaning "worked alone".
CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_solo_hours_period` AS
WITH period_starts AS (
  SELECT DISTINCT pay_period_start AS ps
  FROM `jarvis-bhaga-prod.bhaga.model_labor_period`
),
assigned AS (
  SELECT
    s.date,
    s.employee,
    s.solo_minutes,
    s.team_minutes,
    s.total_minutes,
    COALESCE(s.remote_minutes, 0) AS remote_minutes,
    s.base_rate_dollars,
    s.eligible,
    s.premium_cents,
    MAX(st.ps) AS period_start
  FROM `jarvis-bhaga-prod.bhaga.model_solo_hours_daily` s
  JOIN period_starts st
    ON st.ps <= s.date
  GROUP BY
    s.date, s.employee, s.solo_minutes, s.team_minutes, s.total_minutes,
    s.remote_minutes, s.base_rate_dollars, s.eligible, s.premium_cents
)
SELECT
  period_start,
  MIN(date)                                        AS first_date,
  MAX(date)                                        AS last_date,
  employee,
  SUM(solo_minutes)                                AS solo_minutes,
  SUM(team_minutes)                                AS team_minutes,
  SUM(total_minutes)                               AS total_minutes,
  SUM(remote_minutes)                              AS remote_minutes,
  ROUND(SUM(solo_minutes) / 60.0, 2)               AS solo_hours,
  ROUND(SUM(team_minutes) / 60.0, 2)               AS team_hours,
  ROUND(SUM(total_minutes) / 60.0, 2)              AS total_hours,
  ROUND(SUM(remote_minutes) / 60.0, 2)             AS remote_hours,
  ROUND((SUM(total_minutes) - SUM(remote_minutes)) / 60.0, 2) AS on_floor_hours,
  SUM(IF(eligible, solo_minutes, 0))               AS premium_solo_minutes,
  ROUND(SUM(IF(eligible, solo_minutes, 0)) / 60.0, 2) AS premium_solo_hours,
  ANY_VALUE(base_rate_dollars)                     AS base_rate_dollars,
  LOGICAL_OR(eligible)                             AS eligible,
  SUM(premium_cents)                               AS premium_cents,
  ROUND(SUM(premium_cents) / 100.0, 2)             AS premium_dollars
FROM assigned
GROUP BY period_start, employee;
