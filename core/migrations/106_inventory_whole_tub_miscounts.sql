-- jarvis:script
-- 106_inventory_whole_tub_miscounts.sql
-- Issue #599: smarter miscounts for stores that count whole tubs (Houston). Stock
-- there only rises on a delivery, so between deliveries every count that breaks the
-- longest non-increasing run is a miscount (Ube 5 → 3 → 5 → 3 → 3 → 4 → 3: the 5 and
-- the 4; Mango 3 → 1 → 42 → 3 → 3 → 39 → 38: the front-freezer-only 3s and 1). The
-- next good count is measured from the last kept one, up to a week back. Partial-tub
-- stores (Austin) keep migration 104's one-day rule. Both views are otherwise 104's.
--
-- Script migration (one BigQuery job): the JS function body has semicolons.
-- Apply per dataset: BHAGA_DATASTORE=bigquery [BHAGA_BQ_DATASET=bhaga_houston] python3 -c
--   "from core.datastore import ensure_schema; print(ensure_schema())"

-- Keep-flags for one item's counts between deliveries, oldest first: the longest run
-- that never rises by more than half a tub; ties go to the run ending latest, then to
-- the lower counts (a miscount is more often a tub too many).
CREATE OR REPLACE FUNCTION `jarvis-bhaga-prod.bhaga.inventory_kept_counts`(q ARRAY<FLOAT64>)
RETURNS ARRAY<BOOL>
LANGUAGE js AS r"""
  const n = q.length;
  const len = new Array(n).fill(1);
  const sum = q.slice();
  const prev = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      if (q[i] > q[j] + 0.5) continue;
      const l = len[j] + 1, s = sum[j] + q[i];
      if (l > len[i] || (l === len[i] && s < sum[i])) { len[i] = l; sum[i] = s; prev[i] = j; }
    }
  }
  let end = 0;
  for (let i = 1; i < n; i++) {
    if (len[i] >= len[end]) end = i;
  }
  const keep = new Array(n).fill(false);
  for (let i = end; i >= 0; i = prev[i]) keep[i] = true;
  return keep;
""";

CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_inventory_order_assistant` AS
WITH base_daily AS (
  SELECT store, item, submitted_date, submitted_ts, quantity_units, raw_text
  FROM (
    SELECT *,
      ROW_NUMBER() OVER (
        PARTITION BY store, submitted_date, item
        ORDER BY
        CASE
          WHEN REGEXP_CONTAINS(
            LOWER(IFNULL(raw_text, '')),
            r'\b(box|boxes|case|cases)\b'
          ) THEN 1
          ELSE 0
        END ASC,
        submitted_ts DESC,
        field_id ASC
      ) AS rn
    FROM `jarvis-bhaga-prod.bhaga.inventory_closing_daily`
    WHERE category = 'base' AND parse_ok = TRUE
  ) t
  WHERE rn = 1
),
-- Per-store knobs (latest row per key): Houston counts whole tubs and supplies Austin.
cfg AS (
  SELECT store,
    LOGICAL_OR(key = 'usage_count_whole_tubs' AND LOWER(value) = 'true') AS whole_tubs,
    ANY_VALUE(IF(key = 'supplies_store', value, NULL)) AS supplies_store
  FROM (
    SELECT store, key, value FROM `jarvis-bhaga-prod.bhaga.store_config`
    QUALIFY ROW_NUMBER() OVER (PARTITION BY store, key ORDER BY updated_at DESC) = 1
  )
  GROUP BY store
),
-- Tubs this store sent to the store it supplies: the supplied store's restock Actuals.
-- The backtick after `bhaga` keeps this on the Austin dataset when the migration is
-- rewritten for another store's dataset (core.datastore._rewrite_dataset).
transfers_out AS (
  SELECT c.store, r.delivery_date AS submitted_date, r.item, SUM(r.quantity_tubs) AS tubs
  FROM `jarvis-bhaga-prod.bhaga`.inventory_restock_orders r
  JOIN cfg c ON r.store = c.supplies_store
  GROUP BY c.store, r.delivery_date, r.item
),
-- Deliveries into a whole-tub store: its own restock Actuals, and for the store that
-- supplies another (the Houston walk-in) the HQ pool deliveries. The backtick after
-- `bhaga` keeps the pool table on the Austin dataset (core.datastore._rewrite_dataset).
inflows AS (
  SELECT c.store, r.item, r.delivery_date AS d
  FROM `jarvis-bhaga-prod.bhaga.inventory_restock_orders` r
  JOIN cfg c ON c.store = r.store AND c.whole_tubs
  WHERE r.quantity_tubs > 0
  UNION DISTINCT
  SELECT c.store, p.item, p.delivery_date
  FROM (
    SELECT * FROM `jarvis-bhaga-prod.bhaga`.inventory_pool_deliveries
    QUALIFY ROW_NUMBER() OVER (PARTITION BY pool, delivery_date, item ORDER BY recorded_at DESC) = 1
  ) p
  JOIN cfg c ON c.whole_tubs AND c.supplies_store IS NOT NULL
  WHERE p.austin_tubs + p.houston_tubs > 0
),
segmented AS (
  SELECT b.*, COALESCE(c.whole_tubs, FALSE) AS seg_whole_tubs,
    (SELECT COUNT(*) FROM inflows f
     WHERE f.store = b.store AND f.item = b.item AND f.d <= b.submitted_date) AS seg,
    LAG(b.quantity_units)  OVER (PARTITION BY b.store, b.item ORDER BY b.submitted_date) AS prev_q,
    LEAD(b.quantity_units) OVER (PARTITION BY b.store, b.item ORDER BY b.submitted_date) AS next_q
  FROM base_daily b
  LEFT JOIN cfg c ON c.store = b.store
),
-- Whole tubs only go up on a delivery, so between deliveries the counts that fit
-- (the longest non-increasing run, inventory_kept_counts) are kept and the rest are
-- miscounts: Ube 5 → 3 → 5 → 3 → 3 → 4 → 3 keeps 5, 3, 3, 3, 3.
kept AS (
  SELECT store, item, seg,
    ARRAY_AGG(submitted_date ORDER BY submitted_date) AS dates,
    `jarvis-bhaga-prod.bhaga.inventory_kept_counts`(ARRAY_AGG(quantity_units ORDER BY submitted_date)) AS keep
  FROM segmented
  WHERE seg_whole_tubs
  GROUP BY store, item, seg
),
kept_days AS (
  SELECT store, item, d AS submitted_date, keep[OFFSET(i)] AS keep
  FROM kept, UNNEST(dates) AS d WITH OFFSET i
),
-- Partial-tub counts: a one-day miscount jumps up (or dips) by a tub or more and is
-- back the next closing, e.g. 3 → 5 → 3 or 77 → 73 → 75. Either way the reading is
-- skipped: the next day is measured from the last good count.
readings AS (
  SELECT s.* EXCEPT (seg_whole_tubs, seg),
    IF(s.seg_whole_tubs, NOT COALESCE(k.keep, TRUE),
      (s.prev_q IS NOT NULL AND s.next_q IS NOT NULL AND s.next_q <= s.prev_q + 0.5 AND (
        (s.quantity_units - s.prev_q >= 0.99 AND s.quantity_units - s.next_q >= 0.99)
        OR (s.prev_q - s.quantity_units >= 0.99 AND s.next_q - s.quantity_units >= 0.99)
      ))) AS is_miscount
  FROM segmented s
  LEFT JOIN kept_days k USING (store, item, submitted_date)
),
transitions0 AS (
  SELECT
    b.store,
    b.item,
    b.submitted_date,
    b.submitted_ts,
    b.quantity_units AS curr_close,
    LAST_VALUE(IF(b.is_miscount, NULL, b.quantity_units) IGNORE NULLS) OVER w AS prev_close,
    LAST_VALUE(IF(b.is_miscount, NULL, b.submitted_date) IGNORE NULLS) OVER w AS prev_date,
    l.orders AS orders_on_day,
    b.is_miscount,
    COALESCE(LAG(b.is_miscount) OVER (PARTITION BY b.store, b.item ORDER BY b.submitted_date), FALSE)
      AS after_miscount,
    COALESCE(c.whole_tubs, FALSE) AS whole_tubs
  FROM readings b
  LEFT JOIN `jarvis-bhaga-prod.bhaga.vw_model_labor_daily` l
    ON l.date = b.submitted_date
  LEFT JOIN cfg c ON c.store = b.store
  WINDOW w AS (
    PARTITION BY b.store, b.item ORDER BY b.submitted_date
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
  )
),
transitions AS (
  SELECT t.*,
    DATE_DIFF(t.submitted_date, t.prev_date, DAY) AS span_days,
    COALESCE((
      SELECT SUM(x.tubs) FROM transfers_out x
      WHERE x.store = t.store AND x.item = t.item
        AND x.submitted_date > t.prev_date AND x.submitted_date <= t.submitted_date
    ), 0) AS transfer_out
  FROM transitions0 t
),
scored_raw AS (
  SELECT *,
    GREATEST(prev_close - curr_close - transfer_out, 0.0) / GREATEST(span_days, 1) AS usage_units,
    (curr_close - COALESCE(prev_close, 0) > 1.0 AND NOT is_miscount)   AS is_restock,
    (prev_close IS NOT NULL
      AND NOT is_miscount
      -- Whole-tub counts are measured across a skipped miscount; partial-tub counts
      -- (one-day Avg/day samples) leave the day after it out.
      AND (span_days = 1 OR (whole_tubs AND after_miscount AND span_days <= 7))
      AND (NOT after_miscount OR whole_tubs)
      AND curr_close >= 1.0
      AND COALESCE(orders_on_day, 0) > 0
      AND NOT (curr_close - COALESCE(prev_close, 0) > 1.0)
    ) AS rule_eligible
  FROM transitions
),
scored AS (
  SELECT
    r.*,
    o.mode AS override_mode,
    (
      (r.rule_eligible OR o.mode = 'force_include')
      AND IFNULL(o.mode, '') != 'force_exclude'
    ) AS eligible
  FROM scored_raw r
  LEFT JOIN `jarvis-bhaga-prod.bhaga.inventory_usage_day_overrides` o
    ON o.store = r.store
   AND o.item = r.item
   AND o.submitted_date = r.submitted_date
),
elig_recent AS (
  SELECT * FROM scored
  WHERE eligible
    AND submitted_date >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 30 DAY)
),
nonzero_stats AS (
  SELECT DISTINCT store, item,
    PERCENTILE_CONT(usage_units, 0.5) OVER (PARTITION BY store, item) AS med_nonzero
  FROM elig_recent
  WHERE usage_units > 0
),
scored_clean AS (
  SELECT e.*, s.med_nonzero,
    (IFNULL(e.override_mode, '') != 'force_include' AND NOT e.whole_tubs AND e.usage_units = 0) AS is_zero_usage,
    (IFNULL(e.override_mode, '') != 'force_include' AND NOT e.whole_tubs
      AND e.usage_units > 0 AND s.med_nonzero IS NOT NULL
      AND e.usage_units < 0.20 * s.med_nonzero)                            AS is_low_outlier
  FROM elig_recent e
  LEFT JOIN nonzero_stats s USING (store, item)
),
-- ── High-side robust-z over the low-filtered survivors ──────────────────────
hi_med AS (
  SELECT *,
    PERCENTILE_CONT(usage_units, 0.5) OVER (PARTITION BY store, item) AS med_surv
  FROM scored_clean
  WHERE NOT is_zero_usage AND NOT is_low_outlier
),
hi_mad AS (
  SELECT *,
    PERCENTILE_CONT(ABS(usage_units - med_surv), 0.5)
      OVER (PARTITION BY store, item) AS mad_surv
  FROM hi_med
),
hi_scored AS (
  SELECT *,
    (IFNULL(override_mode, '') != 'force_include'
     AND mad_surv > 0
     AND SAFE_DIVIDE(usage_units - med_surv, 1.4826 * mad_surv) > 2.5) AS is_high_outlier
  FROM hi_mad
),
ranked_dow AS (
  -- Per weekday (Mon-Sun), keep only the most recent day surviving both filters.
  -- Prevents "two Fridays" and drops zero/near-zero lows + robust-z high spikes.
  SELECT *,
    ROW_NUMBER() OVER (
      PARTITION BY store, item, EXTRACT(DAYOFWEEK FROM submitted_date)
      ORDER BY submitted_date DESC
    ) AS dow_rn
  FROM hi_scored
  WHERE NOT is_high_outlier
),
last7 AS (
  -- Aggregate across up to 7 unique weekdays (most recent eligible non-outlier day each)
  SELECT
    store,
    item,
    ROUND(SUM(usage_units), 2)                                AS usage_7d_total,
    ROUND(AVG(usage_units), 2)                                AS avg_daily_usage,
    STRING_AGG(
      FORMAT('%s (%.2f)', FORMAT_DATE('%m/%d %a', submitted_date), usage_units),
      ', ' ORDER BY submitted_date
    )                                                         AS days_considered
  FROM ranked_dow
  WHERE dow_rn = 1
  GROUP BY store, item
),
latest_reading AS (
  SELECT
    t.store,
    t.item,
    IF(ov.updated_at >= t.submitted_ts, ov.quantity_units, t.quantity_units) AS current_qty,
    IF(ov.updated_at >= t.submitted_ts, 'override', 'clickup') AS current_qty_source,
    t.submitted_ts AS reported_ts,
    t.submitted_date AS reported_date
  FROM (
    SELECT *,
      ROW_NUMBER() OVER (PARTITION BY store, item ORDER BY submitted_date DESC) AS rn
    FROM base_daily
  ) t
  LEFT JOIN `jarvis-bhaga-prod.bhaga.inventory_current_qty_overrides` ov
    ON ov.store = t.store AND ov.item = t.item
  WHERE t.rn = 1
),
last_restock AS (
  SELECT store, item, MAX(submitted_date) AS last_restock_date
  FROM scored
  WHERE is_restock
  GROUP BY store, item
),
excluded_recent AS (
  -- Recent transitions that were ineligible, with a human-readable reason.
  -- Capped to 30 days to keep the Notes string concise.
  SELECT store, item, submitted_date,
    CASE
      WHEN override_mode = 'force_exclude' THEN
        FORMAT('%s %s: operator force_exclude',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date))
      WHEN is_miscount THEN
        FORMAT('%s %s: miscount (%.1f, out of line with the counts around it)',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date), curr_close)
      WHEN after_miscount THEN
        FORMAT('%s %s: after miscount',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date))
      WHEN curr_close - COALESCE(prev_close, 0) > 1.0 THEN
        FORMAT('%s %s: restock (%.1f→%.1f)',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date),
          COALESCE(prev_close, 0.0), curr_close)
      WHEN DATE_DIFF(submitted_date, prev_date, DAY) != 1 THEN
        FORMAT('%s %s: gap (%d day(s) missing after %s)',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date),
          DATE_DIFF(submitted_date, prev_date, DAY) - 1,
          FORMAT_DATE('%m/%d', prev_date))
      WHEN COALESCE(orders_on_day, 0) = 0 THEN
        FORMAT('%s %s: closed',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date))
      WHEN curr_close < 1.0 THEN
        FORMAT('%s %s: qty<1 (%.2f)',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date),
          curr_close)
      ELSE NULL
    END AS excl_note
  FROM scored
  WHERE NOT eligible
    AND prev_close IS NOT NULL
    AND submitted_date >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 30 DAY)
),
low_usage_recent AS (
  -- Eligible transitions dropped by the low-usage filter (zero or < 20% of
  -- the item's nonzero median), within the same 30-day window they're computed over.
  SELECT store, item, submitted_date,
    CASE
      WHEN is_zero_usage THEN
        FORMAT('%s %s: zero usage (likely reporting gap)',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date))
      ELSE
        FORMAT('%s %s: low outlier (%.2f vs med %.2f, <20%%)',
          FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date),
          usage_units, med_nonzero)
    END AS excl_note
  FROM scored_clean
  WHERE (is_zero_usage OR is_low_outlier)
),
high_usage_recent AS (
  -- Survivors of the low filter dropped as high-side robust-z outliers.
  SELECT store, item, submitted_date,
    FORMAT('%s %s: high outlier (%.2f vs med %.2f)',
      FORMAT_DATE('%m/%d', submitted_date), FORMAT_DATE('%a', submitted_date),
      usage_units, med_surv) AS excl_note
  FROM hi_scored
  WHERE is_high_outlier
),
exclusions AS (
  SELECT store, item,
    STRING_AGG(excl_note, '; ' ORDER BY submitted_date DESC) AS excluded_days
  FROM (
    SELECT store, item, submitted_date, excl_note FROM excluded_recent WHERE excl_note IS NOT NULL
    UNION ALL
    SELECT store, item, submitted_date, excl_note FROM low_usage_recent
    UNION ALL
    SELECT store, item, submitted_date, excl_note FROM high_usage_recent
  ) combined
  GROUP BY store, item
)
SELECT
  'base'                                                              AS category,
  lr.store,
  lr.item,
  lr.current_qty,
  lr.current_qty_source,
  FORMAT_TIMESTAMP('%Y-%m-%d %H:%M', lr.reported_ts, 'America/Chicago') AS reported,
  lr.reported_date,
  rst.last_restock_date,
  l7.usage_7d_total,
  l7.avg_daily_usage,
  ROUND(
    SAFE_DIVIDE(lr.current_qty, NULLIF(l7.avg_daily_usage, 0)),
    1
  )                                                                   AS days_left,
  l7.days_considered,
  exc.excluded_days
FROM latest_reading lr
LEFT JOIN last7        l7  USING (store, item)
LEFT JOIN last_restock rst USING (store, item)
LEFT JOIN exclusions   exc USING (store, item)
ORDER BY lr.current_qty DESC;

CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_inventory_usage_day_audit` AS
WITH base_daily AS (
  SELECT store, item, submitted_date, submitted_ts, quantity_units, raw_text
  FROM (
    SELECT *,
      ROW_NUMBER() OVER (
        PARTITION BY store, submitted_date, item
        ORDER BY
        CASE
          WHEN REGEXP_CONTAINS(
            LOWER(IFNULL(raw_text, '')),
            r'\b(box|boxes|case|cases)\b'
          ) THEN 1
          ELSE 0
        END ASC,
        submitted_ts DESC,
        field_id ASC
      ) AS rn
    FROM `jarvis-bhaga-prod.bhaga.inventory_closing_daily`
    WHERE category = 'base' AND parse_ok = TRUE
  ) t
  WHERE rn = 1
),
-- Per-store knobs (latest row per key): Houston counts whole tubs and supplies Austin.
cfg AS (
  SELECT store,
    LOGICAL_OR(key = 'usage_count_whole_tubs' AND LOWER(value) = 'true') AS whole_tubs,
    ANY_VALUE(IF(key = 'supplies_store', value, NULL)) AS supplies_store
  FROM (
    SELECT store, key, value FROM `jarvis-bhaga-prod.bhaga.store_config`
    QUALIFY ROW_NUMBER() OVER (PARTITION BY store, key ORDER BY updated_at DESC) = 1
  )
  GROUP BY store
),
-- Tubs this store sent to the store it supplies: the supplied store's restock Actuals.
-- The backtick after `bhaga` keeps this on the Austin dataset when the migration is
-- rewritten for another store's dataset (core.datastore._rewrite_dataset).
transfers_out AS (
  SELECT c.store, r.delivery_date AS submitted_date, r.item, SUM(r.quantity_tubs) AS tubs
  FROM `jarvis-bhaga-prod.bhaga`.inventory_restock_orders r
  JOIN cfg c ON r.store = c.supplies_store
  GROUP BY c.store, r.delivery_date, r.item
),
-- Deliveries into a whole-tub store: its own restock Actuals, and for the store that
-- supplies another (the Houston walk-in) the HQ pool deliveries. The backtick after
-- `bhaga` keeps the pool table on the Austin dataset (core.datastore._rewrite_dataset).
inflows AS (
  SELECT c.store, r.item, r.delivery_date AS d
  FROM `jarvis-bhaga-prod.bhaga.inventory_restock_orders` r
  JOIN cfg c ON c.store = r.store AND c.whole_tubs
  WHERE r.quantity_tubs > 0
  UNION DISTINCT
  SELECT c.store, p.item, p.delivery_date
  FROM (
    SELECT * FROM `jarvis-bhaga-prod.bhaga`.inventory_pool_deliveries
    QUALIFY ROW_NUMBER() OVER (PARTITION BY pool, delivery_date, item ORDER BY recorded_at DESC) = 1
  ) p
  JOIN cfg c ON c.whole_tubs AND c.supplies_store IS NOT NULL
  WHERE p.austin_tubs + p.houston_tubs > 0
),
segmented AS (
  SELECT b.*, COALESCE(c.whole_tubs, FALSE) AS seg_whole_tubs,
    (SELECT COUNT(*) FROM inflows f
     WHERE f.store = b.store AND f.item = b.item AND f.d <= b.submitted_date) AS seg,
    LAG(b.quantity_units)  OVER (PARTITION BY b.store, b.item ORDER BY b.submitted_date) AS prev_q,
    LEAD(b.quantity_units) OVER (PARTITION BY b.store, b.item ORDER BY b.submitted_date) AS next_q
  FROM base_daily b
  LEFT JOIN cfg c ON c.store = b.store
),
-- Whole tubs only go up on a delivery, so between deliveries the counts that fit
-- (the longest non-increasing run, inventory_kept_counts) are kept and the rest are
-- miscounts: Ube 5 → 3 → 5 → 3 → 3 → 4 → 3 keeps 5, 3, 3, 3, 3.
kept AS (
  SELECT store, item, seg,
    ARRAY_AGG(submitted_date ORDER BY submitted_date) AS dates,
    `jarvis-bhaga-prod.bhaga.inventory_kept_counts`(ARRAY_AGG(quantity_units ORDER BY submitted_date)) AS keep
  FROM segmented
  WHERE seg_whole_tubs
  GROUP BY store, item, seg
),
kept_days AS (
  SELECT store, item, d AS submitted_date, keep[OFFSET(i)] AS keep
  FROM kept, UNNEST(dates) AS d WITH OFFSET i
),
-- Partial-tub counts: a one-day miscount jumps up (or dips) by a tub or more and is
-- back the next closing, e.g. 3 → 5 → 3 or 77 → 73 → 75. Either way the reading is
-- skipped: the next day is measured from the last good count.
readings AS (
  SELECT s.* EXCEPT (seg_whole_tubs, seg),
    IF(s.seg_whole_tubs, NOT COALESCE(k.keep, TRUE),
      (s.prev_q IS NOT NULL AND s.next_q IS NOT NULL AND s.next_q <= s.prev_q + 0.5 AND (
        (s.quantity_units - s.prev_q >= 0.99 AND s.quantity_units - s.next_q >= 0.99)
        OR (s.prev_q - s.quantity_units >= 0.99 AND s.next_q - s.quantity_units >= 0.99)
      ))) AS is_miscount
  FROM segmented s
  LEFT JOIN kept_days k USING (store, item, submitted_date)
),
transitions0 AS (
  SELECT
    b.store,
    b.item,
    b.submitted_date,
    b.submitted_ts,
    b.quantity_units AS curr_close,
    LAST_VALUE(IF(b.is_miscount, NULL, b.quantity_units) IGNORE NULLS) OVER w AS prev_close,
    LAST_VALUE(IF(b.is_miscount, NULL, b.submitted_date) IGNORE NULLS) OVER w AS prev_date,
    l.orders AS orders_on_day,
    b.is_miscount,
    COALESCE(LAG(b.is_miscount) OVER (PARTITION BY b.store, b.item ORDER BY b.submitted_date), FALSE)
      AS after_miscount,
    COALESCE(c.whole_tubs, FALSE) AS whole_tubs
  FROM readings b
  LEFT JOIN `jarvis-bhaga-prod.bhaga.vw_model_labor_daily` l
    ON l.date = b.submitted_date
  LEFT JOIN cfg c ON c.store = b.store
  WINDOW w AS (
    PARTITION BY b.store, b.item ORDER BY b.submitted_date
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
  )
),
transitions AS (
  SELECT t.*,
    DATE_DIFF(t.submitted_date, t.prev_date, DAY) AS span_days,
    COALESCE((
      SELECT SUM(x.tubs) FROM transfers_out x
      WHERE x.store = t.store AND x.item = t.item
        AND x.submitted_date > t.prev_date AND x.submitted_date <= t.submitted_date
    ), 0) AS transfer_out
  FROM transitions0 t
),
scored_raw AS (
  SELECT *,
    GREATEST(prev_close - curr_close - transfer_out, 0.0) / GREATEST(span_days, 1) AS usage_units,
    (curr_close - COALESCE(prev_close, 0) > 1.0 AND NOT is_miscount) AS is_restock,
    -- Signed stock change net of tubs sent out: negative = consumption, positive = restock/up
    (curr_close - prev_close + transfer_out) AS delta_signed,
    (prev_close IS NOT NULL
      AND NOT is_miscount
      -- Whole-tub counts are measured across a skipped miscount; partial-tub counts
      -- (one-day Avg/day samples) leave the day after it out.
      AND (span_days = 1 OR (whole_tubs AND after_miscount AND span_days <= 7))
      AND (NOT after_miscount OR whole_tubs)
      AND curr_close >= 1.0
      AND COALESCE(orders_on_day, 0) > 0
      AND NOT (curr_close - COALESCE(prev_close, 0) > 1.0)
    ) AS rule_eligible
  FROM transitions
),
scored AS (
  SELECT
    r.*,
    o.mode AS override_mode,
    (
      (r.rule_eligible OR o.mode = 'force_include')
      AND IFNULL(o.mode, '') != 'force_exclude'
    ) AS eligible
  FROM scored_raw r
  LEFT JOIN `jarvis-bhaga-prod.bhaga.inventory_usage_day_overrides` o
    ON o.store = r.store
   AND o.item = r.item
   AND o.submitted_date = r.submitted_date
),
elig_recent AS (
  SELECT * FROM scored
  WHERE eligible
    AND submitted_date >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 30 DAY)
),
nonzero_stats AS (
  SELECT DISTINCT store, item,
    PERCENTILE_CONT(usage_units, 0.5) OVER (PARTITION BY store, item) AS med_nonzero
  FROM elig_recent
  WHERE usage_units > 0
),
scored_clean AS (
  SELECT e.*, s.med_nonzero,
    (IFNULL(e.override_mode, '') != 'force_include' AND NOT e.whole_tubs AND e.usage_units = 0) AS is_zero_usage,
    (IFNULL(e.override_mode, '') != 'force_include' AND NOT e.whole_tubs
      AND e.usage_units > 0 AND s.med_nonzero IS NOT NULL
      AND e.usage_units < 0.20 * s.med_nonzero) AS is_low_outlier
  FROM elig_recent e
  LEFT JOIN nonzero_stats s USING (store, item)
),
hi_med AS (
  SELECT *,
    PERCENTILE_CONT(usage_units, 0.5) OVER (PARTITION BY store, item) AS med_surv
  FROM scored_clean
  WHERE NOT is_zero_usage AND NOT is_low_outlier
),
hi_mad AS (
  SELECT *,
    PERCENTILE_CONT(ABS(usage_units - med_surv), 0.5)
      OVER (PARTITION BY store, item) AS mad_surv
  FROM hi_med
),
hi_scored AS (
  SELECT *,
    (IFNULL(override_mode, '') != 'force_include'
     AND mad_surv > 0
     AND SAFE_DIVIDE(usage_units - med_surv, 1.4826 * mad_surv) > 2.5) AS is_high_outlier
  FROM hi_mad
),
ranked_dow AS (
  SELECT *,
    ROW_NUMBER() OVER (
      PARTITION BY store, item, EXTRACT(DAYOFWEEK FROM submitted_date)
      ORDER BY submitted_date DESC
    ) AS dow_rn
  FROM hi_scored
  WHERE NOT is_high_outlier
),
in_avg AS (
  SELECT store, item, submitted_date
  FROM ranked_dow
  WHERE dow_rn = 1
),
high_bars AS (
  SELECT DISTINCT store, item, med_surv, mad_surv,
    IF(mad_surv > 0, med_surv + 2.5 * 1.4826 * mad_surv, NULL) AS high_bar
  FROM hi_mad
),
window_days AS (
  SELECT store, item, submitted_date, curr_close AS qty, prev_close, usage_units,
    delta_signed, is_restock, rule_eligible, eligible, override_mode, orders_on_day, prev_date,
    is_miscount, after_miscount
  FROM scored
  WHERE submitted_date >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 30 DAY)
    AND prev_close IS NOT NULL
),
labeled AS (
  SELECT
    w.store,
    w.item,
    w.submitted_date,
    ROUND(w.qty, 2) AS qty,
    ROUND(w.delta_signed, 2) AS delta,
    w.rule_eligible,
    (ia.submitted_date IS NOT NULL) AS in_avg,
    w.override_mode,
    CASE
      WHEN w.override_mode = 'force_exclude' THEN 'force_exclude'
      WHEN w.override_mode = 'force_include' THEN 'force_include'
      WHEN ia.submitted_date IS NOT NULL THEN 'included'
      WHEN w.is_miscount THEN 'miscount'
      WHEN w.after_miscount THEN 'after miscount'
      WHEN w.is_restock THEN 'restock'
      WHEN DATE_DIFF(w.submitted_date, w.prev_date, DAY) != 1 THEN 'gap'
      WHEN COALESCE(w.orders_on_day, 0) = 0 THEN 'closed'
      WHEN w.qty < 1.0 THEN 'qty<1'
      WHEN w.eligible AND w.usage_units = 0 THEN 'zero usage'
      WHEN w.eligible AND sc.is_low_outlier THEN 'low outlier'
      WHEN hs.is_high_outlier THEN 'high outlier'
      WHEN w.eligible AND ia.submitted_date IS NULL THEN 'superseded weekday'
      ELSE 'excluded'
    END AS reason,
    hb.high_bar,
    CASE
      WHEN hb.high_bar IS NULL THEN TRUE
      WHEN w.usage_units IS NULL THEN NULL
      ELSE w.usage_units <= hb.high_bar
    END AS similar_tomorrow_passes
  FROM window_days w
  LEFT JOIN in_avg ia
    USING (store, item, submitted_date)
  LEFT JOIN scored_clean sc
    USING (store, item, submitted_date)
  LEFT JOIN hi_scored hs
    USING (store, item, submitted_date)
  LEFT JOIN high_bars hb
    USING (store, item)
)
SELECT
  store,
  item,
  submitted_date,
  qty,
  delta,
  rule_eligible,
  in_avg,
  CASE
    WHEN override_mode = 'force_exclude' THEN 'excluded'
    WHEN in_avg OR override_mode = 'force_include' THEN 'included'
    ELSE 'excluded'
  END AS status,
  reason,
  override_mode,
  ROUND(high_bar, 2) AS high_bar,
  similar_tomorrow_passes
FROM labeled
ORDER BY submitted_date DESC, item;
