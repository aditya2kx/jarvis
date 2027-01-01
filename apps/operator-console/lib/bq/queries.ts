import "server-only";
import { dateParam, fq, intParam, q, qStore } from "./client";
import type { StoreId } from "@/lib/config/stores";
import { bucketSql, hourBucketSql, WEEKDAY_ANCHOR_MON, type DateWindow, type Grain } from "@/lib/filters/range";
import {
  computeLaborForwardSummary,
  type LaborForwardSummary,
} from "@/lib/kpi/labor-forward";
import type { PunchDayRow, PunchGapRow } from "@/lib/labor/punch-gaps";
import type { TrendDay } from "@/lib/labor/demand-trend";

/** The request's store, or a named one for views that span stores (Texas). */
function read<T>(store: StoreId | undefined, sql: string, params?: Record<string, unknown>): Promise<T[]> {
  return store ? qStore<T>(store, sql, params) : q<T>(sql, params);
}

export type { LaborForwardSummary };

// Column names/units verified against core/migrations/005_raw_parity.sql
// (vw_model_labor_daily) and agents/bhaga/knowledge-base/DOMAIN.md — money
// here is dollars-and-cents float, not integer cents. Never guess a name.
export interface LaborDailyRow {
  date: string;
  dow: string;
  net_sales: number;
  total_labor_cost: number;
  labor_pct: number;
  hourly_pct: number;
  fulltime_pct: number;
  total_hours: number;
  hours_per_item: number;
  orders: number;
  items_sold: number;
  [key: string]: unknown;
}

// vw_model_labor_daily predates multi-store (core/migrations/003/005) and has
// no `store` column — it is implicitly Austin/palmetto today. Only the newer
// tables (store_config, training_shifts, inventory_*, pipeline_runs,
// source_pulls) carry a real `store` key; do not add a WHERE store= filter
// here until a second store's data actually lands in this table.
//
// Labor $ / %: `vw_labor_daily_live` (migration 075) = adp_shifts × the rate in
// effect on each shift date (vw_wage_rate_effective). Never read hourly/fulltime/total_labor_cost from
// vw_model_labor_daily (frozen last recompute — Issue #267 $1.25 scrape).
export function laborDaily(win: DateWindow): Promise<LaborDailyRow[]> {
  return q<LaborDailyRow>(
    `SELECT * FROM ${fq("vw_labor_daily_live")}
     WHERE date BETWEEN @start AND @end
     ORDER BY date DESC`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

// Sales/Labor pages' grain-aware reader (Issue #132 follow-up). `dow` is
// meaningless once multiple days are collapsed into one week/month bucket,
// so it's only populated at day grain — pages drop the "Day" column for
// week/month. Every ratio is *recomputed* from summed numerators/
// denominators (never averaged pre-computed daily ratios), so e.g. a
// month's `labor_pct` is (sum of labor cost)/(sum of net sales) — the same
// number you'd get hand-computing it from the raw rows, not an average of
// daily percentages that would misweight low-volume days. `laborDaily`
// above is untouched and still backs the Home scorecard (day-grain only,
// out of scope for the grain picker).
//
// Hour of day (Issue #227): model_labor_daily is day-grain only — hours/cost
// come from ADP shifts exploded across clock hours (in→out overlap), sales
// from square_transactions ops clock. Day/week/month/weekday use the same
// live rates × shifts overlay as `laborDaily` (sales still from the model
// view). Scheduled stacks are not supported at hour grain (ranges live in JSON).
export function laborByGrain(
  win: DateWindow,
  grain: Grain,
  stat: "total" | "avg" = "total",
): Promise<LaborDailyRow[]> {
  const useAvg = stat === "avg" && (grain === "weekday" || grain === "hour");
  const periodDaysExpr = "(DATE_DIFF(@end, @start, DAY) + 1)";

  if (grain === "hour") {
    const bucket = hourBucketSql("hour_local");
    const div = useAvg ? periodDaysExpr : "1";
    return q<LaborDailyRow>(
      `WITH clock AS (
         SELECT hour_local FROM UNNEST(GENERATE_ARRAY(0, 23)) AS hour_local
       ),
       shifts AS (
         SELECT
           s.date,
           s.employee_id,
           s.total_hours,
           SAFE.PARSE_TIME('%H:%M', s.in_time) AS tin,
           SAFE.PARSE_TIME('%H:%M', s.out_time) AS tout,
           IF(
             IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
             'fulltime',
             'parttime'
           ) AS labor_bucket,
           IFNULL(COALESCE(er.wage_rate_dollars, w.wage_rate_dollars), 0) AS wage
         FROM ${fq("adp_shifts")} s
         LEFT JOIN ${fq("adp_wage_rates")} w
           ON w.employee_id = s.employee_id
         LEFT JOIN ${fq("vw_wage_rate_effective")} er
           ON er.employee_id = s.employee_id
          AND s.date BETWEEN er.effective_from AND er.effective_to
         WHERE s.date BETWEEN @start AND @end
           AND IFNULL(s.total_hours, 0) > 0
           AND s.in_time IS NOT NULL AND s.out_time IS NOT NULL
       ),
       shift_slots AS (
         SELECT
           s.date,
           s.employee_id,
           c.hour_local,
           s.labor_bucket,
           s.wage,
           s.total_hours,
           GREATEST(
             0,
             TIME_DIFF(
               LEAST(
                 s.tout,
                 TIME_ADD(TIME(c.hour_local, 0, 0), INTERVAL 1 HOUR)
               ),
               GREATEST(s.tin, TIME(c.hour_local, 0, 0)),
               SECOND
             )
           ) / 3600.0 AS slot_raw
         FROM shifts s
         CROSS JOIN clock c
         WHERE s.tin IS NOT NULL AND s.tout IS NOT NULL AND s.tout > s.tin
       ),
       shift_hours AS (
         SELECT
           date,
           hour_local,
           labor_bucket,
           wage,
           SAFE_DIVIDE(
             total_hours * slot_raw,
             SUM(slot_raw) OVER (PARTITION BY date, employee_id)
           ) AS slot_hours
         FROM shift_slots
         WHERE slot_raw > 0
       ),
       labor_hour AS (
         SELECT
           hour_local,
           SUM(IF(labor_bucket = 'parttime', slot_hours, 0)) AS hourly_hours,
           SUM(IF(labor_bucket = 'fulltime', slot_hours, 0)) AS fulltime_hours,
           SUM(IF(labor_bucket = 'parttime', slot_hours * wage, 0)) AS hourly_labor_cost,
           SUM(IF(labor_bucket = 'fulltime', slot_hours * wage, 0)) AS fulltime_labor_cost
         FROM shift_hours
         GROUP BY hour_local
       ),
       sales_hour AS (
         SELECT
           COALESCE(
             ops_hour_local,
             EXTRACT(HOUR FROM DATETIME(
               TIMESTAMP(COALESCE(NULLIF(ops_at_local_iso, ''), created_at_local_iso)),
               'America/Chicago'))
           ) AS hour_local,
           SUM(net_sales_cents) / 100.0 AS net_sales,
           COUNTIF(event_type = 'Payment') AS orders
         FROM ${fq("square_transactions")}
         WHERE COALESCE(ops_date_local, date_local) BETWEEN @start AND @end
           AND COALESCE(NULLIF(ops_at_local_iso, ''), created_at_local_iso) IS NOT NULL
           AND COALESCE(NULLIF(ops_at_local_iso, ''), created_at_local_iso) != ''
         GROUP BY hour_local
       )
       SELECT
         ${bucket} AS date,
         CAST(NULL AS STRING) AS dow,
         SAFE_DIVIDE(COALESCE(s.net_sales, 0), ${div}) AS net_sales,
         SAFE_DIVIDE(
           COALESCE(l.hourly_labor_cost, 0) + COALESCE(l.fulltime_labor_cost, 0),
           ${div}
         ) AS total_labor_cost,
         SAFE_DIVIDE(
           COALESCE(l.hourly_labor_cost, 0) + COALESCE(l.fulltime_labor_cost, 0),
           NULLIF(s.net_sales, 0)
         ) AS labor_pct,
         SAFE_DIVIDE(COALESCE(l.hourly_labor_cost, 0), NULLIF(s.net_sales, 0)) AS hourly_pct,
         SAFE_DIVIDE(COALESCE(l.fulltime_labor_cost, 0), NULLIF(s.net_sales, 0)) AS fulltime_pct,
         SAFE_DIVIDE(
           COALESCE(l.hourly_hours, 0) + COALESCE(l.fulltime_hours, 0),
           ${div}
         ) AS total_hours,
         SAFE_DIVIDE(COALESCE(l.hourly_hours, 0), ${div}) AS hourly_hours,
         SAFE_DIVIDE(COALESCE(l.fulltime_hours, 0), ${div}) AS fulltime_hours,
         SAFE_DIVIDE(COALESCE(l.hourly_labor_cost, 0), ${div}) AS hourly_labor_cost,
         SAFE_DIVIDE(COALESCE(l.fulltime_labor_cost, 0), ${div}) AS fulltime_labor_cost,
         CAST(NULL AS FLOAT64) AS hours_per_item,
         SAFE_DIVIDE(COALESCE(s.orders, 0), ${div}) AS orders,
         CAST(NULL AS FLOAT64) AS items_sold,
         SAFE_DIVIDE(s.net_sales, NULLIF(s.orders, 0)) AS avg_order_price
       FROM labor_hour l
       FULL OUTER JOIN sales_hour s USING (hour_local)
       ORDER BY date DESC`,
      { start: dateParam(win.start), end: dateParam(win.end) },
    );
  }

  const bucket = bucketSql(grain);
  const dow = grain === "day" ? "ANY_VALUE(dow)" : "CAST(NULL AS STRING)";

  if (useAvg && grain === "weekday") {
    return q<LaborDailyRow>(
      `WITH period_weekday_n AS (
         SELECT
           DATE_ADD(
             DATE '${WEEKDAY_ANCHOR_MON}',
             INTERVAL MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) DAY
           ) AS bucket_date,
           COUNT(*) AS n_days
         FROM UNNEST(GENERATE_DATE_ARRAY(@start, @end)) AS d
         GROUP BY 1
       ),
       agg AS (
         SELECT
           ${bucket} AS date,
           CAST(NULL AS STRING) AS dow,
           SUM(net_sales) AS net_sales,
           SUM(total_labor_cost) AS total_labor_cost,
           SUM(hourly_labor_cost) AS hourly_labor_cost,
           SUM(fulltime_labor_cost) AS fulltime_labor_cost,
           SUM(hourly_hours) AS hourly_hours,
           SUM(fulltime_hours) AS fulltime_hours,
           SUM(orders) AS orders,
           SUM(items_sold) AS items_sold
         FROM ${fq("vw_labor_daily_live")}
         WHERE date BETWEEN @start AND @end
         GROUP BY date
       )
       SELECT
         a.date,
         a.dow,
         SAFE_DIVIDE(a.net_sales, p.n_days) AS net_sales,
         SAFE_DIVIDE(a.total_labor_cost, p.n_days) AS total_labor_cost,
         SAFE_DIVIDE(a.total_labor_cost, NULLIF(a.net_sales, 0)) AS labor_pct,
         SAFE_DIVIDE(a.hourly_labor_cost, NULLIF(a.net_sales, 0)) AS hourly_pct,
         SAFE_DIVIDE(a.fulltime_labor_cost, NULLIF(a.net_sales, 0)) AS fulltime_pct,
         SAFE_DIVIDE(a.hourly_hours + a.fulltime_hours, p.n_days) AS total_hours,
         SAFE_DIVIDE(a.hourly_hours, p.n_days) AS hourly_hours,
         SAFE_DIVIDE(a.fulltime_hours, p.n_days) AS fulltime_hours,
         SAFE_DIVIDE(a.hourly_labor_cost, p.n_days) AS hourly_labor_cost,
         SAFE_DIVIDE(a.fulltime_labor_cost, p.n_days) AS fulltime_labor_cost,
         SAFE_DIVIDE(a.hourly_hours + a.fulltime_hours, NULLIF(a.items_sold, 0)) AS hours_per_item,
         SAFE_DIVIDE(a.orders, p.n_days) AS orders,
         SAFE_DIVIDE(a.items_sold, p.n_days) AS items_sold,
         SAFE_DIVIDE(a.net_sales, NULLIF(a.orders, 0)) AS avg_order_price
       FROM agg a
       LEFT JOIN period_weekday_n p ON p.bucket_date = a.date
       ORDER BY a.date DESC`,
      { start: dateParam(win.start), end: dateParam(win.end) },
    );
  }

  return q<LaborDailyRow>(
    `SELECT
       ${bucket} AS date,
       ${dow} AS dow,
       SUM(net_sales) AS net_sales,
       SUM(total_labor_cost) AS total_labor_cost,
       SAFE_DIVIDE(SUM(total_labor_cost), SUM(net_sales)) AS labor_pct,
       SAFE_DIVIDE(SUM(hourly_labor_cost), SUM(net_sales)) AS hourly_pct,
       SAFE_DIVIDE(SUM(fulltime_labor_cost), SUM(net_sales)) AS fulltime_pct,
       SUM(hourly_hours) + SUM(fulltime_hours) AS total_hours,
       SUM(hourly_hours) AS hourly_hours,
       SUM(fulltime_hours) AS fulltime_hours,
       SUM(hourly_labor_cost) AS hourly_labor_cost,
       SUM(fulltime_labor_cost) AS fulltime_labor_cost,
       SAFE_DIVIDE(SUM(hourly_hours) + SUM(fulltime_hours), SUM(items_sold)) AS hours_per_item,
       SAFE_DIVIDE(SUM(hourly_hours), SUM(items_sold)) AS hourly_hours_per_item,
       SAFE_DIVIDE(SUM(fulltime_hours), SUM(items_sold)) AS fulltime_hours_per_item,
       SUM(orders) AS orders,
       SUM(items_sold) AS items_sold,
       SAFE_DIVIDE(SUM(net_sales), SUM(orders)) AS avg_order_price
     FROM ${fq("vw_labor_daily_live")}
     WHERE date BETWEEN @start AND @end
     GROUP BY date
     ORDER BY date DESC`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/**
 * Clocked hours per person per day (ADP shifts; Issue #213 L3, #335).
 *
 * Day-level so the page can total it for the Period and bucket it by
 * Aggregation for the single-person chart. Unlike `laborActualShiftDays` this
 * keeps today, which is part of the actual window once the evening ingest lands.
 */
export interface LaborPersonDayRow {
  date: string;
  employee: string;
  labor_bucket: string;
  hours: number;
  [key: string]: unknown;
}

export function laborHoursPerPersonDaily(win: DateWindow): Promise<LaborPersonDayRow[]> {
  return q<LaborPersonDayRow>(
    `SELECT
       CAST(s.date AS STRING) AS date,
       COALESCE(NULLIF(TRIM(s.canonical_name), ''), s.employee_id) AS employee,
       IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         'fulltime',
         'parttime'
       ) AS labor_bucket,
       SUM(s.total_hours) AS hours
     FROM ${fq("adp_shifts")} s
     LEFT JOIN ${fq("adp_wage_rates")} w
       ON w.employee_id = s.employee_id
     WHERE s.date BETWEEN @start AND @end
     GROUP BY date, employee, labor_bucket
     HAVING hours > 0
     ORDER BY date, employee`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/**
 * Solo vs team hours per person over the console Period (Issue #309).
 *
 * "Solo" is time an employee was the only person punched in, computed from punch
 * occupancy by the nightly materializer — never recomputed here, so the number
 * on this page is the same number payroll pays from.
 *
 * Windowed by date over the day-grain table rather than reading
 * `vw_solo_hours_period`, so this panel follows the page's Period filter like
 * every other labor query. `vw_solo_hours_period` stays the pay-period source
 * for the ADP hand-off, where pay-period boundaries are what matter.
 *
 * `premium_cents` is integer cents (DOMAIN.md money convention) — format with
 * `formatCents`, never `formatDollars`.
 */
export interface LaborSoloHoursRow {
  employee: string;
  solo_hours: number;
  team_hours: number;
  total_hours: number;
  /** Away from the shop (migration 072): a slice of team_hours, never solo. */
  remote_hours: number;
  base_rate_dollars: number | null;
  eligible: boolean;
  premium_cents: number;
  [key: string]: unknown;
}

export function laborSoloHoursPerPerson(
  win: DateWindow,
): Promise<LaborSoloHoursRow[]> {
  return q<LaborSoloHoursRow>(
    `SELECT
       employee,
       ROUND(SUM(solo_minutes) / 60.0, 2)  AS solo_hours,
       ROUND(SUM(team_minutes) / 60.0, 2)  AS team_hours,
       ROUND(SUM(total_minutes) / 60.0, 2) AS total_hours,
       ROUND(SUM(COALESCE(remote_minutes, 0)) / 60.0, 2) AS remote_hours,
       ANY_VALUE(base_rate_dollars)        AS base_rate_dollars,
       LOGICAL_OR(eligible)                AS eligible,
       SUM(premium_cents)                  AS premium_cents
     FROM ${fq("model_solo_hours_daily")}
     WHERE date BETWEEN @start AND @end
     GROUP BY employee
     HAVING total_hours > 0
     ORDER BY solo_hours DESC, employee`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/**
 * Average concurrent staff on each day (Issue #213).
 *
 * Per bucket (PT / FT): Σ hours ÷ (first in → last out) **within that bucket**
 * so one full-timer ≈ 1.0, not diluted by a longer store-open span from PT.
 * Total still uses the all-staff span. Week/month = AVG of daily values.
 * Matches scheduled concurrent (`aggregateScheduledDays` wall-clock ranges).
 */
export interface LaborConcurrentRow {
  date: string;
  parttime_concurrent: number;
  fulltime_concurrent: number;
  total_concurrent: number;
  [key: string]: unknown;
}

export function laborConcurrentByGrain(
  win: DateWindow,
  grain: Grain,
  stat: "total" | "avg" = "total",
): Promise<LaborConcurrentRow[]> {
  const useAvg = stat === "avg" && (grain === "weekday" || grain === "hour");
  const periodDaysExpr = "(DATE_DIFF(@end, @start, DAY) + 1)";

  if (grain === "hour") {
    const bucket = hourBucketSql("hour_local");
    const div = useAvg ? periodDaysExpr : "1";
    return q<LaborConcurrentRow>(
      `WITH clock AS (
         SELECT hour_local FROM UNNEST(GENERATE_ARRAY(0, 23)) AS hour_local
       ),
       shifts AS (
         SELECT
           s.date,
           SAFE.PARSE_TIME('%H:%M', s.in_time) AS tin,
           SAFE.PARSE_TIME('%H:%M', s.out_time) AS tout,
           IF(
             IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
             'fulltime',
             'parttime'
           ) AS labor_bucket
         FROM ${fq("adp_shifts")} s
         LEFT JOIN ${fq("adp_wage_rates")} w
           ON w.employee_id = s.employee_id
         WHERE s.date BETWEEN @start AND @end
           AND IFNULL(s.total_hours, 0) > 0
       ),
       covered AS (
         SELECT
           s.date,
           c.hour_local,
           s.labor_bucket,
           GREATEST(
             0,
             LEAST(
               1.0,
               TIME_DIFF(
                 LEAST(
                   s.tout,
                   TIME_ADD(TIME(c.hour_local, 0, 0), INTERVAL 1 HOUR)
                 ),
                 GREATEST(s.tin, TIME(c.hour_local, 0, 0)),
                 SECOND
               ) / 3600.0
             )
           ) AS frac
         FROM shifts s
         CROSS JOIN clock c
         WHERE s.tin IS NOT NULL AND s.tout IS NOT NULL AND s.tout > s.tin
       ),
       daily AS (
         SELECT
           date,
           hour_local,
           SUM(IF(labor_bucket = 'parttime', frac, 0)) AS parttime_concurrent,
           SUM(IF(labor_bucket = 'fulltime', frac, 0)) AS fulltime_concurrent,
           SUM(frac) AS total_concurrent
         FROM covered
         WHERE frac > 0
         GROUP BY date, hour_local
       )
       SELECT
         ${bucket} AS date,
         SAFE_DIVIDE(SUM(parttime_concurrent), ${div}) AS parttime_concurrent,
         SAFE_DIVIDE(SUM(fulltime_concurrent), ${div}) AS fulltime_concurrent,
         SAFE_DIVIDE(SUM(total_concurrent), ${div}) AS total_concurrent
       FROM daily
       GROUP BY hour_local
       ORDER BY date`,
      { start: dateParam(win.start), end: dateParam(win.end) },
    );
  }

  const bucket = bucketSql(grain, "date");

  if (useAvg && grain === "weekday") {
    return q<LaborConcurrentRow>(
      `WITH period_weekday_n AS (
         SELECT
           DATE_ADD(
             DATE '${WEEKDAY_ANCHOR_MON}',
             INTERVAL MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) DAY
           ) AS bucket_date,
           COUNT(*) AS n_days
         FROM UNNEST(GENERATE_DATE_ARRAY(@start, @end)) AS d
         GROUP BY 1
       ),
       shifts AS (
         SELECT
           s.date,
           s.total_hours,
           SAFE.PARSE_TIME('%H:%M', s.in_time) AS tin,
           SAFE.PARSE_TIME('%H:%M', s.out_time) AS tout,
           IF(
             IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
             'fulltime',
             'parttime'
           ) AS labor_bucket
         FROM ${fq("adp_shifts")} s
         LEFT JOIN ${fq("adp_wage_rates")} w
           ON w.employee_id = s.employee_id
         WHERE s.date BETWEEN @start AND @end
           AND IFNULL(s.total_hours, 0) > 0
       ),
       daily AS (
         SELECT
           date,
           SUM(IF(labor_bucket = 'parttime', total_hours, 0)) AS pt_hours,
           SUM(IF(labor_bucket = 'fulltime', total_hours, 0)) AS ft_hours,
           SAFE_DIVIDE(
             TIME_DIFF(
               MAX(IF(labor_bucket = 'parttime', tout, NULL)),
               MIN(IF(labor_bucket = 'parttime', tin, NULL)),
               SECOND
             ),
             3600.0
           ) AS pt_span,
           SAFE_DIVIDE(
             TIME_DIFF(
               MAX(IF(labor_bucket = 'fulltime', tout, NULL)),
               MIN(IF(labor_bucket = 'fulltime', tin, NULL)),
               SECOND
             ),
             3600.0
           ) AS ft_span,
           SAFE_DIVIDE(TIME_DIFF(MAX(tout), MIN(tin), SECOND), 3600.0) AS all_span
         FROM shifts
         WHERE tin IS NOT NULL AND tout IS NOT NULL AND tout > tin
         GROUP BY date
       ),
       daily_avg AS (
         SELECT
           date,
           SAFE_DIVIDE(pt_hours, pt_span) AS parttime_concurrent,
           SAFE_DIVIDE(ft_hours, ft_span) AS fulltime_concurrent,
           SAFE_DIVIDE(pt_hours + ft_hours, all_span) AS total_concurrent
         FROM daily
         WHERE all_span > 0
       ),
       agg AS (
         SELECT
           ${bucket} AS date,
           SUM(parttime_concurrent) AS parttime_concurrent,
           SUM(fulltime_concurrent) AS fulltime_concurrent,
           SUM(total_concurrent) AS total_concurrent
         FROM daily_avg
         GROUP BY date
       )
       SELECT
         a.date,
         SAFE_DIVIDE(a.parttime_concurrent, p.n_days) AS parttime_concurrent,
         SAFE_DIVIDE(a.fulltime_concurrent, p.n_days) AS fulltime_concurrent,
         SAFE_DIVIDE(a.total_concurrent, p.n_days) AS total_concurrent
       FROM agg a
       LEFT JOIN period_weekday_n p ON p.bucket_date = a.date
       ORDER BY a.date`,
      { start: dateParam(win.start), end: dateParam(win.end) },
    );
  }

  return q<LaborConcurrentRow>(
    `WITH shifts AS (
       SELECT
         s.date,
         s.total_hours,
         SAFE.PARSE_TIME('%H:%M', s.in_time) AS tin,
         SAFE.PARSE_TIME('%H:%M', s.out_time) AS tout,
         IF(
           IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
           'fulltime',
           'parttime'
         ) AS labor_bucket
       FROM ${fq("adp_shifts")} s
       LEFT JOIN ${fq("adp_wage_rates")} w
         ON w.employee_id = s.employee_id
       WHERE s.date BETWEEN @start AND @end
         AND IFNULL(s.total_hours, 0) > 0
     ),
     daily AS (
       SELECT
         date,
         SUM(IF(labor_bucket = 'parttime', total_hours, 0)) AS pt_hours,
         SUM(IF(labor_bucket = 'fulltime', total_hours, 0)) AS ft_hours,
         SAFE_DIVIDE(
           TIME_DIFF(
             MAX(IF(labor_bucket = 'parttime', tout, NULL)),
             MIN(IF(labor_bucket = 'parttime', tin, NULL)),
             SECOND
           ),
           3600.0
         ) AS pt_span,
         SAFE_DIVIDE(
           TIME_DIFF(
             MAX(IF(labor_bucket = 'fulltime', tout, NULL)),
             MIN(IF(labor_bucket = 'fulltime', tin, NULL)),
             SECOND
           ),
           3600.0
         ) AS ft_span,
         SAFE_DIVIDE(TIME_DIFF(MAX(tout), MIN(tin), SECOND), 3600.0) AS all_span
       FROM shifts
       WHERE tin IS NOT NULL AND tout IS NOT NULL AND tout > tin
       GROUP BY date
     ),
     daily_avg AS (
       SELECT
         date,
         SAFE_DIVIDE(pt_hours, pt_span) AS parttime_concurrent,
         SAFE_DIVIDE(ft_hours, ft_span) AS fulltime_concurrent,
         SAFE_DIVIDE(pt_hours + ft_hours, all_span) AS total_concurrent
       FROM daily
       WHERE all_span > 0
     )
     SELECT
       ${bucket} AS date,
       AVG(parttime_concurrent) AS parttime_concurrent,
       AVG(fulltime_concurrent) AS fulltime_concurrent,
       AVG(total_concurrent) AS total_concurrent
     FROM daily_avg
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/**
 * Scheduled hours by Aggregation grain for today+ (ADP Team Schedule).
 * PT/FT from adp_wage_rates (salaried / excluded_from_labor_pct → FT).
 * No net sales / labor % — callers must not invent %.
 */
export interface LaborScheduledHoursRow {
  date: string;
  parttime_hours: number;
  fulltime_hours: number;
  total_hours: number;
  /** Scheduled hours × each person's rate on that date (avg part-time rate when unpriced). */
  parttime_cost: number;
  fulltime_cost: number;
  [key: string]: unknown;
}

/** Current hourly rate per canonical name plus the average part-time rate, for pricing draft and open shifts. */
export interface LaborWageRates {
  byName: Record<string, number>;
  avgPartTime: number | null;
}

export async function laborWageRates(): Promise<LaborWageRates> {
  const [rows, avg] = await Promise.all([
    q<{ name: string; rate: number }>(
      `SELECT canonical_name AS name, ANY_VALUE(wage_rate_dollars) AS rate
       FROM ${fq("adp_wage_rates")}
       WHERE IFNULL(canonical_name, '') != '' AND wage_rate_dollars IS NOT NULL
       GROUP BY canonical_name`,
    ),
    q<{ rate: number | null }>(AVG_PT_WAGE_SQL),
  ]);
  return {
    byName: Object.fromEntries(rows.map((r) => [r.name, Number(r.rate)])),
    avgPartTime: avg[0]?.rate != null ? Number(avg[0].rate) : null,
  };
}

const AVG_PT_WAGE_SQL = `SELECT AVG(wage_rate_dollars) AS rate
       FROM ${fq("adp_wage_rates")}
       WHERE wage_rate_dollars IS NOT NULL
         AND NOT IFNULL(is_salaried, FALSE)
         AND NOT IFNULL(excluded_from_labor_pct, FALSE)`;

/**
 * Latest date that actually has clocked hours, or null if none.
 *
 * The chart used to hand off from actual to scheduled at "yesterday", on the
 * assumption that today's punches are never in yet. That assumption expires
 * every evening once the nightly ADP ingest lands: on 2026-09-13 BQ held 28.3
 * clocked hours for the day while the chart drew 31.4 *scheduled* hours in
 * their place, hiding real data behind a forecast and overstating the finished
 * week by 3.0 hours. Ask the data where it ends instead of assuming.
 */
export async function laborActualsThrough(): Promise<string | null> {
  const rows = await q<{ through: string | null }>(
    `SELECT CAST(MAX(date) AS STRING) AS through
     FROM ${fq("vw_labor_daily_live")}
     WHERE IFNULL(hourly_hours, 0) + IFNULL(fulltime_hours, 0) > 0`,
  );
  return rows[0]?.through ?? null;
}

/**
 * Scheduled hours per bucket. `win.start` is the authoritative handoff point —
 * see `scheduleTakesOverFrom`.
 *
 * This used to also filter `s.date >= CURRENT_DATE('America/Chicago')`. Two
 * boundaries for one decision is how they drift apart: the caller moved its
 * window past today while the SQL kept re-admitting today's schedule on top of
 * the actuals already counted for it.
 */
export function laborScheduledHoursByGrain(
  win: DateWindow,
  grain: Grain,
  opts?: { excludePto?: boolean },
): Promise<LaborScheduledHoursRow[]> {
  // Hour grain: schedule ranges are JSON strings — skip rather than invent.
  if (grain === "hour") return Promise.resolve([]);
  const bucket = bucketSql(grain, "s.date");
  const ptoClause = opts?.excludePto
    ? `AND IFNULL(s.hour_kind, 'shift') != 'pto'`
    : "";
  return q<LaborScheduledHoursRow>(
    `SELECT
       ${bucket} AS date,
       SUM(IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         0,
         s.scheduled_hours
       )) AS parttime_hours,
       SUM(IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         s.scheduled_hours,
         0
       )) AS fulltime_hours,
       SUM(s.scheduled_hours) AS total_hours,
       SUM(IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         0,
         s.scheduled_hours * COALESCE(er.wage_rate_dollars, w.wage_rate_dollars, avg_pt.rate)
       )) AS parttime_cost,
       SUM(IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         s.scheduled_hours * IFNULL(COALESCE(er.wage_rate_dollars, w.wage_rate_dollars), 0),
         0
       )) AS fulltime_cost
     FROM ${fq("adp_scheduled_shifts")} s
     LEFT JOIN ${fq("adp_wage_rates")} w
       ON w.employee_id = s.employee_id
     LEFT JOIN ${fq("vw_wage_rate_effective")} er
       ON er.employee_id = s.employee_id
      AND s.date BETWEEN er.effective_from AND er.effective_to
     CROSS JOIN (${AVG_PT_WAGE_SQL}) avg_pt
     WHERE s.date BETWEEN @start AND @end
       AND IFNULL(s.scheduled_hours, 0) > 0
       ${ptoClause}
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/** Day-level scheduled rows for concurrent + coverage swimlanes (ranges in TS). */
export interface LaborScheduledShiftDayRow {
  date: string;
  employee: string;
  labor_bucket: string;
  scheduled_hours: number;
  shift_ranges_json: string | null;
  [key: string]: unknown;
}

export function laborScheduledShiftDays(
  win: DateWindow,
  opts: { store: string; excludePto?: boolean; allowPast?: boolean },
): Promise<LaborScheduledShiftDayRow[]> {
  const ptoClause = opts.excludePto
    ? `AND IFNULL(s.hour_kind, 'shift') != 'pto'`
    : "";
  const todayClause = opts.allowPast
    ? ""
    : "AND s.date >= CURRENT_DATE('America/Chicago')";
  // The schedule carries ADP's display name ("Johnson, Dolce J") while clocked
  // shifts carry the canonical one ("Johnson, Dolce"); resolve through
  // employee_aliases (1:1 on store + raw_name) so one person is one swimlane
  // and one bar.
  return q<LaborScheduledShiftDayRow>(
    `SELECT
       CAST(s.date AS STRING) AS date,
       COALESCE(al.canonical_name, NULLIF(TRIM(s.employee_name), ''), s.employee_id) AS employee,
       IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         'fulltime',
         'parttime'
       ) AS labor_bucket,
       s.scheduled_hours,
       s.shift_ranges_json
     FROM ${fq("adp_scheduled_shifts")} s
     LEFT JOIN ${fq("adp_wage_rates")} w
       ON w.employee_id = s.employee_id
     LEFT JOIN ${fq("employee_aliases")} al
       ON al.store = @store AND al.raw_name = TRIM(s.employee_name)
     WHERE s.date BETWEEN @start AND @end
       ${todayClause}
       AND IFNULL(s.scheduled_hours, 0) > 0
       ${ptoClause}
     ORDER BY date, employee`,
    { start: dateParam(win.start), end: dateParam(win.end), store: opts.store },
  );
}

/**
 * Open (unassigned) ADP shift hours per bucket — Issue #342. Same window
 * contract as `laborScheduledHoursByGrain`; open shifts carry no employee, so
 * they are neither part-time nor full-time.
 */
export interface LaborOpenShiftHoursRow {
  date: string;
  open_hours: number;
  open_slots: number;
  [key: string]: unknown;
}

export function laborOpenShiftHoursByGrain(
  win: DateWindow,
  grain: Grain,
): Promise<LaborOpenShiftHoursRow[]> {
  if (grain === "hour" || grain === "weekday") return Promise.resolve([]);
  return q<LaborOpenShiftHoursRow>(
    `SELECT
       ${bucketSql(grain, "o.date")} AS date,
       SUM(o.scheduled_hours) AS open_hours,
       COUNT(*) AS open_slots
     FROM ${fq("adp_open_shifts")} o
     WHERE o.date BETWEEN @start AND @end
       AND IFNULL(o.scheduled_hours, 0) > 0
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/** Per-slot open shifts for the coverage panel (past days render as gaps). */
export interface LaborOpenShiftDayRow {
  date: string;
  slot_index: number;
  shift_range: string | null;
  scheduled_hours: number;
  [key: string]: unknown;
}

export function laborOpenShiftDays(win: DateWindow): Promise<LaborOpenShiftDayRow[]> {
  return q<LaborOpenShiftDayRow>(
    `SELECT
       CAST(o.date AS STRING) AS date,
       o.slot_index,
       o.shift_range,
       o.scheduled_hours
     FROM ${fq("adp_open_shifts")} o
     WHERE o.date BETWEEN @start AND @end
       AND IFNULL(o.scheduled_hours, 0) > 0
     ORDER BY date, slot_index`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/**
 * Open punches from the ADP Timecards month view (Issue #356) + the operator's
 * latest decision per (date, employee). Gaps disappear from adp_timecard_gaps
 * once ADP is fixed and re-scraped; decisions stay as the audit trail.
 */
export function laborPunchGaps(win: DateWindow, store: string): Promise<PunchGapRow[]> {
  return q<PunchGapRow>(
    `WITH latest AS (
       SELECT * EXCEPT (rn) FROM (
         SELECT d.*, ROW_NUMBER() OVER (
           PARTITION BY d.store, d.date, d.employee_id ORDER BY d.decided_at DESC
         ) AS rn
         FROM ${fq("punch_gap_decisions")} d
         WHERE d.store = @store AND d.date BETWEEN @start AND @end
       ) WHERE rn = 1
     )
     SELECT
       CAST(g.date AS STRING) AS date,
       g.employee_id,
       g.kind,
       g.entries_json,
       g.scheduled_ranges_json,
       g.open_entry_index,
       g.suggested_in,
       g.suggested_out,
       g.suggested_hours,
       g.rule,
       g.adp_error_flag,
       l.decision_id,
       l.action AS decision_action,
       l.in_time AS decision_in_time,
       l.out_time AS decision_out_time,
       l.status AS decision_status,
       l.error AS decision_error,
       l.decided_by,
       CAST(l.decided_at AS STRING) AS decided_at,
       l.open_entry_index AS decision_entry_index,
       l.prev_in_time AS decision_prev_in_time,
       l.prev_out_time AS decision_prev_out_time
     FROM ${fq("adp_timecard_gaps")} g
     LEFT JOIN latest l
       ON l.date = g.date AND l.employee_id = g.employee_id
     WHERE g.store = @store AND g.date BETWEEN @start AND @end
     ORDER BY date DESC, employee_id`,
    { store, start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/**
 * Every clocked person-day in the Period with its punches, the day's schedule and
 * the latest punch decision (which survives after the gap itself is fixed).
 */
export function laborPunchDays(win: DateWindow, store: string): Promise<PunchDayRow[]> {
  return q<PunchDayRow>(
    `WITH p AS (
       SELECT
         date,
         COALESCE(NULLIF(TRIM(canonical_name), ''), employee_id) AS employee,
         TO_JSON_STRING(ARRAY_AGG(
           STRUCT(in_time AS \`in\`, out_time AS \`out\`, ROUND(IFNULL(total_hours, 0), 2) AS hours)
           ORDER BY punch_index
         )) AS entries_json
       FROM ${fq("adp_punches")}
       WHERE date BETWEEN @start AND @end
       GROUP BY date, employee
     ),
     s AS (
       SELECT
         s.date,
         COALESCE(al.canonical_name, NULLIF(TRIM(s.employee_name), ''), s.employee_id) AS employee,
         ANY_VALUE(s.shift_ranges_json) AS shift_ranges_json
       FROM ${fq("adp_scheduled_shifts")} s
       LEFT JOIN ${fq("employee_aliases")} al
         ON al.store = @store AND al.raw_name = TRIM(s.employee_name)
       WHERE s.date BETWEEN @start AND @end
       GROUP BY date, employee
     ),
     latest AS (
       SELECT * EXCEPT (rn) FROM (
         SELECT d.*, ROW_NUMBER() OVER (
           PARTITION BY d.store, d.date, d.employee_id ORDER BY d.decided_at DESC
         ) AS rn
         FROM ${fq("punch_gap_decisions")} d
         WHERE d.store = @store AND d.date BETWEEN @start AND @end
       ) WHERE rn = 1
     )
     SELECT
       CAST(p.date AS STRING) AS date,
       p.employee,
       p.entries_json,
       s.shift_ranges_json,
       l.decision_id,
       l.action AS decision_action,
       l.in_time AS decision_in_time,
       l.out_time AS decision_out_time,
       l.status AS decision_status,
       l.error AS decision_error,
       l.decided_by,
       CAST(l.decided_at AS STRING) AS decided_at,
       l.open_entry_index AS decision_entry_index,
       l.prev_in_time AS decision_prev_in_time,
       l.prev_out_time AS decision_prev_out_time
     FROM p
     LEFT JOIN s ON s.date = p.date AND s.employee = p.employee
     LEFT JOIN latest l ON l.date = p.date AND l.employee_id = p.employee
     ORDER BY date DESC, employee`,
    { store, start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/** Write-back status of punch gap decisions (polled while "Write to ADP" runs). */
export function punchGapDecisionStatuses(
  store: string,
  ids: string[],
): Promise<{ decision_id: string; status: string; error: string | null }[]> {
  if (!ids.length) return Promise.resolve([]);
  return q(
    `SELECT decision_id, status, error
     FROM ${fq("punch_gap_decisions")}
     WHERE store = @store AND decision_id IN UNNEST(@ids)`,
    { store, ids },
  );
}

/** One gap row (server-side validation before recording a decision). */
export function punchGapFor(
  store: string,
  date: string,
  employee: string,
): Promise<PunchGapRow | null> {
  return q<PunchGapRow>(
    `SELECT CAST(g.date AS STRING) AS date, g.employee_id, g.kind, g.entries_json,
            g.scheduled_ranges_json, g.open_entry_index, g.suggested_in, g.suggested_out,
            g.suggested_hours, g.rule, g.adp_error_flag,
            ARRAY_AGG(d.status IGNORE NULLS ORDER BY d.decided_at DESC LIMIT 1)[SAFE_OFFSET(0)]
              AS decision_status
     FROM ${fq("adp_timecard_gaps")} g
     LEFT JOIN ${fq("punch_gap_decisions")} d
       ON d.store = g.store AND d.date = g.date AND d.employee_id = g.employee_id
     WHERE g.store = @store AND g.date = @date AND g.employee_id = @employee
     GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11`,
    { store, date: dateParam(date), employee },
  ).then((rows) => rows[0] ?? null);
}

/**
 * One clocked person-day's punches from the Timecard export, plus whether ADP
 * flags the day as a gap and the latest decision status (server-side check
 * before recording an edit of a closed punch).
 */
export function punchDayFor(
  store: string,
  date: string,
  employee: string,
): Promise<{ entries_json: string | null; has_gap: boolean; decision_status: string | null }> {
  return q<{ entries_json: string | null; has_gap: boolean; decision_status: string | null }>(
    `SELECT
       (SELECT TO_JSON_STRING(ARRAY_AGG(
          STRUCT(in_time AS \`in\`, out_time AS \`out\`, ROUND(IFNULL(total_hours, 0), 2) AS hours)
          ORDER BY punch_index))
        FROM ${fq("adp_punches")}
        WHERE date = @date AND COALESCE(NULLIF(TRIM(canonical_name), ''), employee_id) = @employee
       ) AS entries_json,
       EXISTS (
         SELECT 1 FROM ${fq("adp_timecard_gaps")}
         WHERE store = @store AND date = @date AND employee_id = @employee
       ) AS has_gap,
       (SELECT status FROM ${fq("punch_gap_decisions")}
        WHERE store = @store AND date = @date AND employee_id = @employee
        ORDER BY decided_at DESC LIMIT 1
       ) AS decision_status`,
    { store, date: dateParam(date), employee },
  ).then((rows) => rows[0] ?? { entries_json: null, has_gap: false, decision_status: null });
}

/** Day-level clocked shifts for coverage swimlanes (Issue #213). */
export interface LaborActualShiftDayRow {
  date: string;
  employee: string;
  labor_bucket: string;
  in_time: string | null;
  out_time: string | null;
  total_hours: number;
  [key: string]: unknown;
}

export function laborActualShiftDays(
  win: DateWindow,
): Promise<LaborActualShiftDayRow[]> {
  return q<LaborActualShiftDayRow>(
    `SELECT
       CAST(s.date AS STRING) AS date,
       COALESCE(NULLIF(TRIM(s.canonical_name), ''), s.employee_id) AS employee,
       IF(
         IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE),
         'fulltime',
         'parttime'
       ) AS labor_bucket,
       s.in_time,
       s.out_time,
       s.total_hours
     FROM ${fq("adp_shifts")} s
     LEFT JOIN ${fq("adp_wage_rates")} w
       ON w.employee_id = s.employee_id
     WHERE s.date BETWEEN @start AND @end
       AND s.date < CURRENT_DATE('America/Chicago')
       AND IFNULL(s.total_hours, 0) > 0
     ORDER BY date, employee`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export type UnavailabilityRow = {
  row_key: string;
  employee: string;
  status: "pending" | "approved";
  first_date: string;
  from_time: string | null;
  to_time: string | null;
  all_day: boolean;
  repeat_weekday: number | null;
  repeat_until: string | null;
  expires_at_ct: string | null;
  /** Hours until ADP expires the request (negative = expired), Central time. */
  hours_left: number | null;
  scraped_at: string | null;
};

export type AdpRosterRow = { employee: string; employment_status: string | null };

/**
 * Latest ADP People Directory snapshot (every status, nightly — migration 085), names resolved
 * like the schedule, salaried / labor-excluded staff dropped. A person is Active if any of their
 * Directory records is (ADP keeps a terminated record beside a rehire's active one).
 */
export function adpDirectoryRoster(store: string): Promise<AdpRosterRow[]> {
  return q<AdpRosterRow>(
    `WITH snap AS (
       SELECT employee_name, employment_status
       FROM ${fq("adp_directory_status")}
       WHERE store = @store
       QUALIFY scraped_at_utc = MAX(scraped_at_utc) OVER ()
     )
     SELECT COALESCE(al.canonical_name, s.employee_name) AS employee,
            IF(LOGICAL_OR(s.employment_status = 'Active'), 'Active', ANY_VALUE(s.employment_status)) AS employment_status
     FROM snap s
     LEFT JOIN ${fq("employee_aliases")} al ON al.store = @store AND al.raw_name = s.employee_name
     WHERE COALESCE(al.canonical_name, s.employee_name) NOT IN (
       SELECT canonical_name FROM ${fq("adp_wage_rates")}
       WHERE canonical_name IS NOT NULL
         AND (IFNULL(is_salaried, FALSE) OR IFNULL(excluded_from_labor_pct, FALSE))
     )
     GROUP BY employee
     ORDER BY employee`,
    { store },
  );
}

export type HireDateRow = { employee: string; hire_date: string };

/** ADP hire dates (migration 097), names resolved like the schedule — the new-hire window (Issue #450). */
export function adpHireDates(store: string): Promise<HireDateRow[]> {
  return q<HireDateRow>(
    `SELECT COALESCE(al.canonical_name, h.employee_name) AS employee,
            CAST(MAX(h.hire_date) AS STRING) AS hire_date
     FROM ${fq("adp_hire_dates")} h
     LEFT JOIN ${fq("employee_aliases")} al ON al.store = @store AND al.raw_name = h.employee_name
     WHERE h.store = @store AND h.hire_date IS NOT NULL
     GROUP BY employee`,
    { store },
  );
}

/** ADP unavailability (pending requests + approved blocks), names resolved like the schedule. */
export function adpUnavailability(store: string): Promise<UnavailabilityRow[]> {
  return q<UnavailabilityRow>(
    `SELECT
       u.row_key,
       COALESCE(al.canonical_name, NULLIF(TRIM(u.raw_employee_name), ''), u.employee_name) AS employee,
       u.status,
       CAST(u.first_date AS STRING) AS first_date,
       u.from_time,
       u.to_time,
       IFNULL(u.all_day, FALSE) AS all_day,
       u.repeat_weekday,
       CAST(u.repeat_until AS STRING) AS repeat_until,
       CAST(u.expires_at_ct AS STRING) AS expires_at_ct,
       DATETIME_DIFF(u.expires_at_ct, CURRENT_DATETIME('America/Chicago'), MINUTE) / 60 AS hours_left,
       CAST(u.scraped_at_utc AS STRING) AS scraped_at
     FROM ${fq("adp_unavailability")} u
     LEFT JOIN ${fq("employee_aliases")} al
       ON al.store = @store AND al.raw_name = TRIM(u.raw_employee_name)
     WHERE COALESCE(u.repeat_until, u.first_date) >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 28 DAY)
       -- ADP drops a pending request once it expires unapproved.
       AND NOT (u.status = 'pending' AND u.expires_at_ct <= CURRENT_DATETIME('America/Chicago'))
     ORDER BY employee, first_date`,
    { store },
  );
}

export type UnavailabilityEventRow = {
  event_at: string;
  employee: string;
  event: string;
  summary: string;
  source: "console" | "adp_read";
  actor: string | null;
};

/** Unavailability history, newest first (append-only, migration 092). */
export function adpUnavailabilityEvents(store: string, limit = 200): Promise<UnavailabilityEventRow[]> {
  return q<UnavailabilityEventRow>(
    `SELECT CAST(event_at_utc AS STRING) AS event_at, employee, event, summary, source, actor
     FROM ${fq("adp_unavailability_events")}
     WHERE store = @store
     ORDER BY event_at_utc DESC
     LIMIT @limit`,
    { store, limit },
  );
}

/** Whether a stored unavailability request is still pending (and not expired). */
export async function unavailabilityStillPending(rowKey: string): Promise<boolean> {
  const rows = await q<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${fq("adp_unavailability")}
     WHERE row_key = @key AND status = 'pending'
       AND (expires_at_ct IS NULL OR expires_at_ct > CURRENT_DATETIME('America/Chicago'))`,
    { key: rowKey },
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

/** Max scraped_at on clocked hours — the Sync ADP run stamps this last. */
export function adpHoursScrapedAt(): Promise<string | null> {
  return q<{ scraped: string | null }>(
    `SELECT CAST(MAX(scraped_at_utc) AS STRING) AS scraped
     FROM ${fq("adp_shifts")}`,
  ).then((rows) => rows[0]?.scraped ?? null);
}

export interface PunchFixNotInHoursRow {
  date: string;
  employee: string;
  in_time: string | null;
  /** Null for a deleted punch (prev_* is the punch that should be gone). */
  out_time: string | null;
  action: string;
  prev_in_time: string | null;
  prev_out_time: string | null;
}

/**
 * Punch fixes saved in ADP whose punch is not in adp_punches yet (Issue #358) —
 * so not in hours or payroll either. Same rule as punch_fix_apply.missing_from_hours.
 */
export function punchFixesNotInHours(
  store: string,
  start: string,
  end: string,
): Promise<PunchFixNotInHoursRow[]> {
  return q<PunchFixNotInHoursRow>(
    `SELECT CAST(d.date AS STRING) AS date, d.employee_id AS employee, d.in_time, d.out_time,
            d.action, d.prev_in_time, d.prev_out_time
     FROM (
       SELECT * FROM ${fq("punch_gap_decisions")} d
       WHERE d.store = @store AND d.date BETWEEN @start AND @end
       QUALIFY ROW_NUMBER() OVER (
         PARTITION BY d.store, d.date, d.employee_id ORDER BY d.decided_at DESC) = 1
     ) d
     WHERE d.status IN ('applied', 'not_in_hours')
       AND (d.out_time IS NOT NULL OR d.action = 'delete_entry')
       AND NOT IF(d.action = 'delete_entry',
         NOT EXISTS (
           SELECT 1 FROM ${fq("adp_punches")} p
           WHERE p.date = d.date AND p.employee_id = d.employee_id
             AND p.in_time = d.prev_in_time AND p.out_time = d.prev_out_time),
         EXISTS (
           SELECT 1 FROM ${fq("adp_punches")} p
           WHERE p.date = d.date AND p.employee_id = d.employee_id
             AND p.out_time = d.out_time
             AND (d.in_time IS NULL OR p.in_time = d.in_time)))
     ORDER BY date, employee`,
    { store, start: dateParam(start), end: dateParam(end) },
  );
}

/** Latest calendar date with scheduled or open hours (today+), for chart horizon. */
export function adpScheduleHorizonEnd(): Promise<string | null> {
  return q<{ horizon: string | null }>(
    `SELECT CAST(MAX(date) AS STRING) AS horizon
     FROM (
       SELECT date, scheduled_hours FROM ${fq("adp_scheduled_shifts")}
       UNION ALL
       SELECT date, scheduled_hours FROM ${fq("adp_open_shifts")}
     )
     WHERE date >= CURRENT_DATE('America/Chicago')
       AND IFNULL(scheduled_hours, 0) > 0`,
  ).then((rows) => {
    const h = rows[0]?.horizon;
    return h ? String(h).slice(0, 10) : null;
  });
}

// Sales page source filter (#198). Reads square_transactions (+ item_lines for
// items_sold) so we can filter/group by Square `source`. Unfiltered totals
// reconcile to vw_model_labor_daily. `sources === null` means all sources;
// bound via @all_sources / UNNEST(@sources) — never interpolated.
export interface SalesBySourceRow {
  date: string;
  source: string | null;
  net_sales: number;
  orders: number;
  items_sold: number;
  avg_order_price: number;
  [key: string]: unknown;
}

export function salesByGrain(
  win: DateWindow,
  grain: Grain,
  sources: string[] | null,
  bySource: boolean,
  stat: "total" | "avg" = "total",
): Promise<SalesBySourceRow[]> {
  const sourceSelect = bySource ? "source" : "CAST(NULL AS STRING)";
  const groupBy = bySource ? "date, source" : "date";
  const allSources = sources == null;
  // None selected (Clear) — skip BQ; charts render empty until the operator
  // picks one or more sources.
  if (!allSources && sources.length === 0) {
    return Promise.resolve([]);
  }
  // Node BQ client cannot infer types for empty arrays ("Parameter types must
  // be provided for empty arrays…"). When @all_sources is true the UNNEST arm
  // is never evaluated, so a one-element sentinel is enough to bind STRING[].
  const sourcesParam = allSources ? ["__all__"] : sources;
  const params = {
    start: dateParam(win.start),
    end: dateParam(win.end),
    all_sources: allSources,
    sources: sourcesParam,
  };

  // Average only meaningful for collapsing grains (weekday / hour). Day/week/
  // month/all stay as totals even if URL leaks stat=avg.
  const useAvg =
    stat === "avg" && (grain === "weekday" || grain === "hour");
  // Denominator = calendar days in Period (hour) or weekday occurrences
  // (weekday) — NOT "days that happened to have this bucket". Otherwise a
  // one-off 9pm order makes Average == Total.
  const periodDaysExpr = "(DATE_DIFF(@end, @start, DAY) + 1)";
  // AOV stays order-weighted (not average of daily AOVs).
  const aovExpr =
    "SAFE_DIVIDE(SUM(net_sales_cents) / 100.0, SUM(orders))";

  // Hour of day: use ops clock (promised fulfillment), not place-time.
  // Scheduled DoorDash/etc. often place at midnight but fulfill in the morning —
  // ops_at_local_iso / ops_hour_local (migration 056) bucket those correctly.
  // Fallback to created_at_local_iso when ops_* not yet backfilled.
  // IMPORTANT: EXTRACT(HOUR FROM TIMESTAMP(iso)) returns the UTC hour — during
  // CDT (UTC-5) that maps 19:00 CT → hour 0 ("12am"). Always project through
  // DATETIME(..., 'America/Chicago') (same bug exists in vw_tips_by_hour).
  if (grain === "hour") {
    const opsIso =
      "COALESCE(NULLIF(ops_at_local_iso, ''), created_at_local_iso)";
    const hourExpr =
      `COALESCE(ops_hour_local, EXTRACT(HOUR FROM DATETIME(TIMESTAMP(${opsIso}), 'America/Chicago')))`;
    const periodDate = "COALESCE(ops_date_local, date_local)";
    const bucket = hourBucketSql("hour_local");
    const netExprH = useAvg
      ? `SAFE_DIVIDE(SUM(net_sales_cents) / 100.0, ${periodDaysExpr})`
      : "SUM(net_sales_cents) / 100.0";
    const ordersExprH = useAvg
      ? `SAFE_DIVIDE(SUM(orders), ${periodDaysExpr})`
      : "SUM(orders)";
    const itemsExprH = useAvg
      ? `SAFE_DIVIDE(SUM(items_sold), ${periodDaysExpr})`
      : "SUM(items_sold)";
    return q<SalesBySourceRow>(
      `WITH txn AS (
         SELECT
           ${periodDate} AS date_local,
           ${hourExpr} AS hour_local,
           source,
           SUM(net_sales_cents) AS net_sales_cents,
           COUNTIF(event_type = 'Payment') AS orders
         FROM ${fq("square_transactions")}
         WHERE ${periodDate} BETWEEN @start AND @end
           AND ${opsIso} IS NOT NULL
           AND ${opsIso} != ''
           AND (@all_sources OR source IN UNNEST(@sources))
         GROUP BY date_local, hour_local, source
       ),
       items AS (
         SELECT
           COALESCE(t.ops_date_local, t.date_local) AS date_local,
           COALESCE(
             t.ops_hour_local,
             EXTRACT(HOUR FROM DATETIME(
               TIMESTAMP(COALESCE(NULLIF(t.ops_at_local_iso, ''), t.created_at_local_iso)),
               'America/Chicago'))
           ) AS hour_local,
           t.source,
           COUNT(*) AS items_sold
         FROM ${fq("square_item_lines")} i
         INNER JOIN ${fq("square_transactions")} t
           ON t.transaction_id = i.transaction_id
         WHERE COALESCE(t.ops_date_local, t.date_local) BETWEEN @start AND @end
           AND COALESCE(NULLIF(t.ops_at_local_iso, ''), t.created_at_local_iso) IS NOT NULL
           AND COALESCE(NULLIF(t.ops_at_local_iso, ''), t.created_at_local_iso) != ''
           AND i.event_type = 'Payment'
           AND (@all_sources OR t.source IN UNNEST(@sources))
         GROUP BY date_local, hour_local, t.source
       ),
       joined AS (
         SELECT
           COALESCE(txn.date_local, items.date_local) AS date_local,
           COALESCE(txn.hour_local, items.hour_local) AS hour_local,
           COALESCE(txn.source, items.source) AS source,
           COALESCE(txn.net_sales_cents, 0) AS net_sales_cents,
           COALESCE(txn.orders, 0) AS orders,
           COALESCE(items.items_sold, 0) AS items_sold
         FROM txn
         FULL OUTER JOIN items
           USING (date_local, hour_local, source)
       )
       SELECT
         ${bucket} AS date,
         ${sourceSelect} AS source,
         ${netExprH} AS net_sales,
         ${ordersExprH} AS orders,
         ${itemsExprH} AS items_sold,
         ${aovExpr} AS avg_order_price
       FROM joined
       GROUP BY ${groupBy}
       ORDER BY date DESC`,
      params,
    );
  }

  const bucket = bucketSql(grain, "date_local");
  // Weekday Average: divide by calendar occurrences of that weekday in Period
  // (e.g. 4 Mondays), via a period_weekday_n CTE — not days-with-sales.
  if (useAvg && grain === "weekday") {
    return q<SalesBySourceRow>(
      `WITH period_weekday_n AS (
         SELECT
           DATE_ADD(
             DATE '${WEEKDAY_ANCHOR_MON}',
             INTERVAL MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) DAY
           ) AS bucket_date,
           COUNT(*) AS n_days
         FROM UNNEST(GENERATE_DATE_ARRAY(@start, @end)) AS d
         GROUP BY 1
       ),
       txn AS (
         SELECT
           date_local,
           source,
           SUM(net_sales_cents) AS net_sales_cents,
           COUNTIF(event_type = 'Payment') AS orders
         FROM ${fq("square_transactions")}
         WHERE date_local BETWEEN @start AND @end
           AND (@all_sources OR source IN UNNEST(@sources))
         GROUP BY date_local, source
       ),
       items AS (
         SELECT
           t.date_local,
           t.source,
           COUNT(*) AS items_sold
         FROM ${fq("square_item_lines")} i
         INNER JOIN ${fq("square_transactions")} t
           ON t.transaction_id = i.transaction_id
         WHERE t.date_local BETWEEN @start AND @end
           AND i.event_type = 'Payment'
           AND (@all_sources OR t.source IN UNNEST(@sources))
         GROUP BY t.date_local, t.source
       ),
       joined AS (
         SELECT
           COALESCE(txn.date_local, items.date_local) AS date_local,
           COALESCE(txn.source, items.source) AS source,
           COALESCE(txn.net_sales_cents, 0) AS net_sales_cents,
           COALESCE(txn.orders, 0) AS orders,
           COALESCE(items.items_sold, 0) AS items_sold
         FROM txn
         FULL OUTER JOIN items
           USING (date_local, source)
       ),
       agg AS (
         SELECT
           ${bucket} AS date,
           ${sourceSelect} AS source,
           SUM(net_sales_cents) AS net_sales_cents,
           SUM(orders) AS orders,
           SUM(items_sold) AS items_sold
         FROM joined
         GROUP BY ${groupBy}
       )
       SELECT
         a.date,
         a.source,
         SAFE_DIVIDE(a.net_sales_cents / 100.0, p.n_days) AS net_sales,
         SAFE_DIVIDE(a.orders, p.n_days) AS orders,
         SAFE_DIVIDE(a.items_sold, p.n_days) AS items_sold,
         SAFE_DIVIDE(a.net_sales_cents / 100.0, a.orders) AS avg_order_price
       FROM agg a
       LEFT JOIN period_weekday_n p ON p.bucket_date = a.date
       ORDER BY a.date DESC`,
      params,
    );
  }

  const netExpr = useAvg
    ? `SAFE_DIVIDE(SUM(net_sales_cents) / 100.0, ${periodDaysExpr})`
    : "SUM(net_sales_cents) / 100.0";
  const ordersExpr = useAvg
    ? `SAFE_DIVIDE(SUM(orders), ${periodDaysExpr})`
    : "SUM(orders)";
  const itemsExpr = useAvg
    ? `SAFE_DIVIDE(SUM(items_sold), ${periodDaysExpr})`
    : "SUM(items_sold)";
  return q<SalesBySourceRow>(
    `WITH txn AS (
       SELECT
         date_local,
         source,
         SUM(net_sales_cents) AS net_sales_cents,
         COUNTIF(event_type = 'Payment') AS orders
       FROM ${fq("square_transactions")}
       WHERE date_local BETWEEN @start AND @end
         AND (@all_sources OR source IN UNNEST(@sources))
       GROUP BY date_local, source
     ),
     items AS (
       SELECT
         t.date_local,
         t.source,
         COUNT(*) AS items_sold
       FROM ${fq("square_item_lines")} i
       INNER JOIN ${fq("square_transactions")} t
         ON t.transaction_id = i.transaction_id
       WHERE t.date_local BETWEEN @start AND @end
         AND i.event_type = 'Payment'
         AND (@all_sources OR t.source IN UNNEST(@sources))
       GROUP BY t.date_local, t.source
     ),
     joined AS (
       SELECT
         COALESCE(txn.date_local, items.date_local) AS date_local,
         COALESCE(txn.source, items.source) AS source,
         COALESCE(txn.net_sales_cents, 0) AS net_sales_cents,
         COALESCE(txn.orders, 0) AS orders,
         COALESCE(items.items_sold, 0) AS items_sold
       FROM txn
       FULL OUTER JOIN items
         USING (date_local, source)
     )
     SELECT
       ${bucket} AS date,
       ${sourceSelect} AS source,
       ${netExpr} AS net_sales,
       ${ordersExpr} AS orders,
       ${itemsExpr} AS items_sold,
       ${aovExpr} AS avg_order_price
     FROM joined
     GROUP BY ${groupBy}
     ORDER BY date DESC`,
    params,
  );
}

export function salesSourceOptions(win: DateWindow): Promise<{ source: string }[]> {
  return q<{ source: string }>(
    `SELECT DISTINCT source
     FROM ${fq("square_transactions")}
     WHERE date_local BETWEEN @start AND @end
       AND source IS NOT NULL
       AND source != ''
     ORDER BY source`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export interface LaborWeeklyRow {
  iso_week: string;
  week_start: string;
  week_end: string;
  is_partial: boolean;
  net_sales: number;
  total_labor_cost: number;
  labor_pct: number;
  total_hours: number;
  orders: number;
  [key: string]: unknown;
}

export function laborWeekly(weeks = 12): Promise<LaborWeeklyRow[]> {
  return q<LaborWeeklyRow>(
    `SELECT * FROM ${fq("vw_labor_weekly_live")}
     ORDER BY week_start DESC LIMIT @weeks`,
    { weeks },
  );
}

/**
 * Completed + projected (incl. scheduled) labor cost summary for a Period
 * window (Issue #166). Presentation math lives in
 * `lib/kpi/labor-forward.ts::computeLaborForwardSummary`; this query only
 * gathers the inputs (completed punches, ADP schedule, avg PT wage, AOV,
 * trailing FT $/day, optional `labor_burden_pct`).
 *
 * Completed = dates in [start, end] that are strictly before Chicago today.
 * Forward = dates in [start, end] on/after Chicago today from vw_model_forecast.
 */
export async function laborForwardSummary(
  win: DateWindow,
  store = "palmetto",
): Promise<LaborForwardSummary> {
  type Row = {
    completed_pt_cost: number;
    completed_ft_cost: number;
    completed_net_sales: number;
    completed_day_count: number;
    fwd_scheduled_hours: number;
    fwd_forecast_orders: number;
    fwd_days: number;
    avg_pt_wage: number | null;
    aov: number | null;
    avg_ft_cost_per_open_day: number | null;
    labor_burden_pct: number | null;
    fwd_pt_cost_from_employees: number | null;
  };
  const rows = await q<Row>(
    `WITH completed AS (
       SELECT
         COALESCE(SUM(hourly_labor_cost), 0) AS completed_pt_cost,
         COALESCE(SUM(fulltime_labor_cost), 0) AS completed_ft_cost,
         COALESCE(SUM(net_sales), 0) AS completed_net_sales,
         COUNT(*) AS completed_day_count
       FROM ${fq("vw_labor_daily_live")}
       WHERE date BETWEEN @start AND @end
         AND date < CURRENT_DATE('America/Chicago')
     ),
     fwd AS (
       SELECT
         COALESCE(SUM(scheduled_hours), 0) AS fwd_scheduled_hours,
         COALESCE(SUM(forecast_orders), 0) AS fwd_forecast_orders,
         COUNT(*) AS fwd_days
       FROM ${fq("vw_model_forecast")}
       WHERE date BETWEEN @start AND @end
         AND date >= CURRENT_DATE('America/Chicago')
         AND scheduled_hours IS NOT NULL
         AND scheduled_hours > 0
     ),
     fwd_emp AS (
       SELECT COALESCE(SUM(
         CASE
           WHEN IFNULL(w.is_salaried, FALSE) OR IFNULL(w.excluded_from_labor_pct, FALSE)
             THEN 0
           WHEN w.wage_rate_dollars IS NOT NULL
             THEN s.scheduled_hours * w.wage_rate_dollars
           ELSE s.scheduled_hours * (
             SELECT AVG(wage_rate_dollars) FROM ${fq("adp_wage_rates")}
             WHERE wage_rate_dollars IS NOT NULL
               AND NOT IFNULL(is_salaried, FALSE)
               AND NOT IFNULL(excluded_from_labor_pct, FALSE)
           )
         END
       ), 0) AS fwd_pt_cost_from_employees
       FROM ${fq("adp_scheduled_shifts")} s
       LEFT JOIN ${fq("adp_wage_rates")} w
         ON w.employee_id = s.employee_id
       WHERE s.date BETWEEN @start AND @end
         AND s.date >= CURRENT_DATE('America/Chicago')
         AND s.scheduled_hours > 0
     ),
     wage AS (
       SELECT AVG(wage_rate_dollars) AS avg_pt_wage
       FROM ${fq("adp_wage_rates")}
       WHERE wage_rate_dollars IS NOT NULL
         AND NOT IFNULL(is_salaried, FALSE)
         AND NOT IFNULL(excluded_from_labor_pct, FALSE)
     ),
     trail AS (
       SELECT
         SAFE_DIVIDE(SUM(net_sales), NULLIF(SUM(orders), 0)) AS aov,
         SAFE_DIVIDE(
           SUM(fulltime_labor_cost),
           NULLIF(COUNTIF(orders > 0 OR hourly_hours > 0 OR fulltime_hours > 0), 0)
         ) AS avg_ft_cost_per_open_day
       FROM ${fq("vw_labor_daily_live")}
       WHERE date BETWEEN DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 28 DAY)
         AND DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 1 DAY)
     ),
     burden AS (
       SELECT SAFE_CAST(value AS FLOAT64) AS labor_burden_pct
       FROM ${fq("store_config")}
       WHERE store = @store AND key = 'labor_burden_pct'
     )
     SELECT
       completed.completed_pt_cost,
       completed.completed_ft_cost,
       completed.completed_net_sales,
       completed.completed_day_count,
       fwd.fwd_scheduled_hours,
       fwd.fwd_forecast_orders,
       fwd.fwd_days,
       wage.avg_pt_wage,
       trail.aov,
       trail.avg_ft_cost_per_open_day,
       burden.labor_burden_pct,
       fwd_emp.fwd_pt_cost_from_employees
     FROM completed
     CROSS JOIN fwd
     CROSS JOIN fwd_emp
     CROSS JOIN wage
     CROSS JOIN trail
     LEFT JOIN burden ON TRUE`,
    { start: dateParam(win.start), end: dateParam(win.end), store },
  );
  const r = rows[0];
  if (!r) {
    return computeLaborForwardSummary({
      completedPtCost: 0,
      completedFtCost: 0,
      completedNetSales: 0,
      completedDayCount: 0,
      fwdScheduledHours: 0,
      fwdForecastOrders: 0,
      fwdDays: 0,
      avgPtWage: null,
      aov: null,
      avgFtCostPerOpenDay: null,
      laborBurdenPct: 0,
      fwdPtCostFromEmployees: null,
    });
  }
  return computeLaborForwardSummary({
    completedPtCost: Number(r.completed_pt_cost) || 0,
    completedFtCost: Number(r.completed_ft_cost) || 0,
    completedNetSales: Number(r.completed_net_sales) || 0,
    completedDayCount: Number(r.completed_day_count) || 0,
    fwdScheduledHours: Number(r.fwd_scheduled_hours) || 0,
    fwdForecastOrders: Number(r.fwd_forecast_orders) || 0,
    fwdDays: Number(r.fwd_days) || 0,
    avgPtWage: r.avg_pt_wage != null ? Number(r.avg_pt_wage) : null,
    aov: r.aov != null ? Number(r.aov) : null,
    avgFtCostPerOpenDay:
      r.avg_ft_cost_per_open_day != null ? Number(r.avg_ft_cost_per_open_day) : null,
    laborBurdenPct: r.labor_burden_pct != null ? Number(r.labor_burden_pct) : 0,
    fwdPtCostFromEmployees:
      r.fwd_pt_cost_from_employees != null ? Number(r.fwd_pt_cost_from_employees) : null,
  });
}

/** Per-employee scheduled hours in the Period (forward days with ADP shifts). */
export async function scheduledHoursPerPerson(
  win: DateWindow,
): Promise<{ employee: string; hours: number; cost: number | null }[]> {
  type Row = { employee: string; hours: number; cost: number | null };
  return q<Row>(
    `SELECT
       s.employee_name AS employee,
       SUM(s.scheduled_hours) AS hours,
       SUM(s.scheduled_hours * w.wage_rate_dollars) AS cost
     FROM ${fq("adp_scheduled_shifts")} s
     LEFT JOIN ${fq("adp_wage_rates")} w
       ON w.employee_id = s.employee_id
     WHERE s.date BETWEEN @start AND @end
       AND s.date >= CURRENT_DATE('America/Chicago')
       AND s.scheduled_hours > 0
     GROUP BY s.employee_name
     ORDER BY hours DESC`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

/** Daily projected PT labor % for forward scheduled days (chart dashed series). */
export async function laborProjectedByDay(
  win: DateWindow,
): Promise<{ date: string; projected_pt_pct: number | null }[]> {
  type Row = { date: string; projected_pt_pct: number | null };
  return q<Row>(
    `WITH day_cost AS (
       SELECT
         s.date,
         SUM(s.scheduled_hours * w.wage_rate_dollars) AS pt_cost
       FROM ${fq("adp_scheduled_shifts")} s
       INNER JOIN ${fq("adp_wage_rates")} w ON w.employee_id = s.employee_id
       WHERE s.date BETWEEN @start AND @end
         AND s.date >= CURRENT_DATE('America/Chicago')
         AND s.scheduled_hours > 0
         AND w.wage_rate_dollars IS NOT NULL
         AND NOT IFNULL(w.is_salaried, FALSE)
         AND NOT IFNULL(w.excluded_from_labor_pct, FALSE)
       GROUP BY s.date
     ),
     aov AS (
       SELECT SAFE_DIVIDE(SUM(net_sales), NULLIF(SUM(orders), 0)) AS aov
       FROM ${fq("vw_model_labor_daily")}
       WHERE date BETWEEN DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 28 DAY)
         AND DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 1 DAY)
     )
     SELECT
       CAST(f.date AS STRING) AS date,
       SAFE_DIVIDE(d.pt_cost, NULLIF(f.forecast_orders * aov.aov, 0)) AS projected_pt_pct
     FROM ${fq("vw_model_forecast")} f
     INNER JOIN day_cost d ON d.date = f.date
     CROSS JOIN aov
     WHERE f.date BETWEEN @start AND @end
       AND f.date >= CURRENT_DATE('America/Chicago')
       AND f.scheduled_hours IS NOT NULL AND f.scheduled_hours > 0
     ORDER BY f.date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export interface ItemDailyRow {
  date_local: string;
  items_sold: number;
  units_sold: number;
  gross_sales_cents: number;
  avg_item_price_cents: number;
  [key: string]: unknown;
}

// square_item_daily is a raw table (money in cents — see DOMAIN.md §6a), not a
// vw_* view; still store-implicit like the model_* tables above.
export function salesItemDaily(days = 30): Promise<ItemDailyRow[]> {
  return q<ItemDailyRow>(
    `SELECT * FROM ${fq("square_item_daily")}
     WHERE date_local >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL @days DAY)
     ORDER BY date_local DESC`,
    { days },
  );
}

export interface ForecastRow {
  date: string;
  dow: string;
  forecast_orders: number;
  forecast_items: number;
  prior_wk_orders: number;
  prior_wk_items: number;
  orders_vs_prior_wk: number;
  items_vs_prior_wk: number;
  scheduled_hours: number;
  [key: string]: unknown;
}

// Grain-aware forecast SELECT body (Issue #132 follow-on): sums volume
 // columns, then *recomputes* `orders_vs_prior_wk`/`items_vs_prior_wk` from
 // the summed totals — never averages daily ratios (same anti-pattern
 // `laborByGrain` avoids). `dow` is day-grain-only.
function forecastGrainSelectSql(grain: Grain): string {
  const bucket = bucketSql(grain);
  const dow = grain === "day" ? "ANY_VALUE(dow)" : "CAST(NULL AS STRING)";
  return `SELECT
       ${bucket} AS date,
       ${dow} AS dow,
       SUM(forecast_orders) AS forecast_orders,
       SUM(forecast_items) AS forecast_items,
       SUM(prior_wk_orders) AS prior_wk_orders,
       SUM(prior_wk_items) AS prior_wk_items,
       SAFE_DIVIDE(SUM(forecast_orders) - SUM(prior_wk_orders), NULLIF(SUM(prior_wk_orders), 0)) AS orders_vs_prior_wk,
       SAFE_DIVIDE(SUM(forecast_items) - SUM(prior_wk_items), NULLIF(SUM(prior_wk_items), 0)) AS items_vs_prior_wk,
       SUM(scheduled_hours) AS scheduled_hours
     FROM ${fq("vw_model_forecast")}`;
}

// Period-scoped forecast reader — kept for callers that intentionally clip
 // to a DateWindow. Prefer `forecastForwardByGrain` for the /forecast
 // upcoming-schedule / forward charts (Issue #202).
export function forecastByGrain(win: DateWindow, grain: Grain): Promise<ForecastRow[]> {
  return q<ForecastRow>(
    `${forecastGrainSelectSql(grain)}
     WHERE date BETWEEN @start AND @end
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

// Forward-looking forecast rows: Chicago today → pipeline horizon
 // (`forecast_horizon_days`, typically 30). Ignores the Performance Period
 // control so "This month" near month-end does not clip the upcoming
 // schedule / forward charts (Issue #202). `vw_model_forecast` already
 // filters `date >= CURRENT_DATE('America/Chicago')`; the explicit predicate
 // here documents the contract and stays correct if the view ever widens.
export function forecastForwardByGrain(grain: Grain): Promise<ForecastRow[]> {
  return q<ForecastRow>(
    `${forecastGrainSelectSql(grain)}
     WHERE date >= CURRENT_DATE('America/Chicago')
     GROUP BY date
     ORDER BY date`,
  );
}

export interface ForecastExclusionRow {
  date: string;
  dow: string;
  orders: number;
  items_sold: number;
  prev_wk_orders: number;
  prev_wk_items: number;
  orders_vs_prev_wk: number;
  items_vs_prev_wk: number;
  net_sales: number;
  prev_wk_net_sales: number;
  net_sales_vs_prev_wk: number;
  aov: number;
  prev_wk_aov: number;
  forecast_exclude: boolean;
  // "excluded" | "success" — pre-mapped to DataTable's `status` format
  // convention (see app/pipeline/page.tsx's StatusBadge: "success" ->
  // default/green, any other truthy string -> destructive/red) so the raw
  // BOOLEAN never has to round-trip through the client component as-is
  // (a bare `true`/`false` renders as nothing in a Badge's children).
  excluded_status: "excluded" | "success";
  outlier_reason: string | null;
  forecast_exclude_reason: string | null;
  [key: string]: unknown;
}

// Grafana panel 84 parity ("Forecast Inputs / Exclusions") — read-only in
// the console; the `forecast_exclude` override itself stays a BQ-tab edit,
// same as Grafana (out of scope — see plan's "Out of scope" section).
// `vw_forecast_exclusions` already caps itself to the last 60 days
// (migration 014), so `days` only ever narrows that window further.
export function forecastExclusions(days = 60): Promise<ForecastExclusionRow[]> {
  return q<ForecastExclusionRow>(
    `SELECT
       *,
       IF(forecast_exclude, 'excluded', 'success') AS excluded_status
     FROM ${fq("vw_forecast_exclusions")}
     WHERE date >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL @days DAY)
     ORDER BY date DESC`,
    { days: intParam(days) },
  );
}

export interface ForecastAccuracyRow {
  date: string;
  forecast_orders: number;
  actual_orders: number;
  forecast_items: number;
  actual_items: number;
  [key: string]: unknown;
}

export function forecastAccuracyByGrain(win: DateWindow, grain: Grain): Promise<ForecastAccuracyRow[]> {
  const bucket = bucketSql(grain);
  return q<ForecastAccuracyRow>(
    `SELECT
       ${bucket} AS date,
       SUM(forecast_orders) AS forecast_orders,
       SUM(actual_orders) AS actual_orders,
       SUM(forecast_items) AS forecast_items,
       SUM(actual_items) AS actual_items
     FROM ${fq("vw_forecast_accuracy")}
     WHERE date BETWEEN @start AND @end
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export interface ForecastGoalScheduleRow {
  date: string;
  forecast_items: number;
  scheduled_hours: number | null;
  [key: string]: unknown;
}

// Period-scoped goal/schedule inputs for the Goal vs Scheduled chart
 // (Issue #202). Reads the underlying tables — not `vw_model_forecast` —
 // because that view is forward-only (`date >= CURRENT_DATE`). Scheduled
 // hours act like "actuals" and must look back across the Period window.
export function forecastGoalScheduleByGrain(
  win: DateWindow,
  grain: Grain,
): Promise<ForecastGoalScheduleRow[]> {
  const bucket = bucketSql(grain, "d.date");
  return q<ForecastGoalScheduleRow>(
    `WITH days AS (
       SELECT date FROM ${fq("model_forecast_daily")}
       WHERE date BETWEEN @start AND @end
       UNION DISTINCT
       SELECT date FROM ${fq("adp_scheduled_daily")}
       WHERE date BETWEEN @start AND @end
     )
     SELECT
       ${bucket} AS date,
       SUM(f.forecast_items) AS forecast_items,
       SUM(s.scheduled_hours) AS scheduled_hours
     FROM days d
     LEFT JOIN ${fq("model_forecast_daily")} f ON f.date = d.date
     LEFT JOIN ${fq("adp_scheduled_daily")} s ON s.date = d.date
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export interface OrderQualityDailyRow {
  date: string;
  kds_median_min: number;
  kds_avg_min: number;
  kds_p90_min: number;
  kds_p95_min: number;
  kds_p99_min: number;
  kds_pct_items_over_goal: number;
  kds_pct_tickets_late: number;
  [key: string]: unknown;
}

export function orderQualityDaily(win: DateWindow): Promise<OrderQualityDailyRow[]> {
  return q<OrderQualityDailyRow>(
    `SELECT * FROM ${fq("vw_order_quality_daily")}
     WHERE date BETWEEN @start AND @end
     ORDER BY date`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export interface KdsBySourceRow {
  date: string;
  order_source: string;
  kds_completed_tickets: number;
  kds_p95_min: number;
  kds_avg_min: number;
  [key: string]: unknown;
}

export function kdsBySource(win: DateWindow): Promise<KdsBySourceRow[]> {
  return q<KdsBySourceRow>(
    `SELECT
       date_local AS date,
       order_source,
       COUNT(*) AS kds_completed_tickets,
       APPROX_QUANTILES(completion_time_sec / num_items / 60.0, 100)[OFFSET(95)] AS kds_p95_min,
       AVG(completion_time_sec / num_items / 60.0) AS kds_avg_min
     FROM ${fq("square_kds_tickets")}
     WHERE date_local BETWEEN @start AND @end
       AND completion_time_sec > 0
       AND num_items > 0
     GROUP BY date_local, order_source
     ORDER BY date_local`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

// Grafana parity (Issue #132 follow-up): neither `orderQualityDaily` (derives
// percentiles from pre-collapsed per-item columns in model_labor_daily, no
// order_source) nor `kdsBySource` (already one-row-per-day+source, can't be
// re-aggregated into weeks/months) can serve a grain-aware, Source-filtered
// percentile view — both read pre-collapsed daily columns. This reads
// migration 034's `vw_kds_per_item_min` (raw per-ticket ratio) so
// APPROX_QUANTILES can run fresh at any GROUP BY <bucket>. Sources are bound
// as `@all_sources` / `UNNEST(@sources)` (Sales-style multi-select), never
// string-interpolated.
export function orderQualityByGrain(
  win: DateWindow,
  grain: Grain,
  sources: string[] | null,
  onTime: number,
): Promise<OrderQualityDailyRow[]> {
  const bucket = bucketSql(grain);
  const allSources = sources == null;
  if (!allSources && sources.length === 0) {
    return Promise.resolve([]);
  }
  const sourcesParam = allSources ? ["__all__"] : sources;
  return q<OrderQualityDailyRow>(
    `SELECT
       ${bucket} AS date,
       COUNT(*) AS kds_completed_tickets,
       APPROX_QUANTILES(per_item_min, 100)[OFFSET(50)] AS kds_median_min,
       AVG(per_item_min) AS kds_avg_min,
       APPROX_QUANTILES(per_item_min, 100)[OFFSET(90)] AS kds_p90_min,
       APPROX_QUANTILES(per_item_min, 100)[OFFSET(95)] AS kds_p95_min,
       APPROX_QUANTILES(per_item_min, 100)[OFFSET(99)] AS kds_p99_min,
       SAFE_DIVIDE(COUNTIF(per_item_min > @onTime), COUNT(*)) AS kds_pct_items_over_goal
     FROM ${fq("vw_kds_per_item_min")}
     WHERE date BETWEEN @start AND @end
       AND (@all_sources OR order_source IN UNNEST(@sources))
     GROUP BY date
     ORDER BY date`,
    {
      start: dateParam(win.start),
      end: dateParam(win.end),
      all_sources: allSources,
      sources: sourcesParam,
      onTime,
    },
  );
}

export interface KdsOrderInvestigationRow {
  date_local: string;
  ticket_name: string;
  order_source: string;
  start_time: string;
  end_time: string;
  num_items: number;
  order_min: number;
  min_per_item: number;
  staff_on_shift: string | null;
  items_in_ticket: string;
  [key: string]: unknown;
}

// The missing Grafana "Order KDS Times" investigation table (panel 52) —
// same shape/threshold semantics, but date-range-driven (BETWEEN @start AND
// @end) rather than Grafana's single-date `$kds_date` picker, matching every
// other console table's date-range convention.
export function kdsOrderInvestigation(
  win: DateWindow,
  sources: string[] | null,
  minPerItem: number,
): Promise<KdsOrderInvestigationRow[]> {
  const allSources = sources == null;
  if (!allSources && sources.length === 0) {
    return Promise.resolve([]);
  }
  const sourcesParam = allSources ? ["__all__"] : sources;
  return q<KdsOrderInvestigationRow>(
    `SELECT
       o.date_local,
       o.ticket_name,
       o.order_source,
       o.start_time,
       o.end_time,
       o.num_items,
       o.order_min,
       ROUND(o.order_min / o.num_items, 1) AS min_per_item,
       (
         SELECT STRING_AGG(DISTINCT s.employee, ' | ' ORDER BY s.employee)
         FROM ${fq("vw_staff_on_shift")} s
         WHERE s.date = o.date_local
           AND SAFE.PARSE_TIME('%H:%M', s.in_time) <= SAFE.PARSE_TIME('%H:%M:%S', o.end_time)
           AND SAFE.PARSE_TIME('%H:%M', s.out_time) >= SAFE.PARSE_TIME('%H:%M:%S', o.start_time)
       ) AS staff_on_shift,
       o.items_in_ticket
     FROM ${fq("vw_kds_order_investigation")} o
     WHERE o.date_local BETWEEN @start AND @end
       AND (@all_sources OR o.order_source IN UNNEST(@sources))
       AND ROUND(o.order_min / o.num_items, 1) >= @minPerItem
     ORDER BY min_per_item DESC, o.ticket_name`,
    {
      start: dateParam(win.start),
      end: dateParam(win.end),
      all_sources: allSources,
      sources: sourcesParam,
      minPerItem,
    },
  );
}

export interface PayrollPeriodRow {
  period_start: string;
  period_end: string;
  is_open: boolean;
  employee: string;
  labor_type: string;
  wage_rate_dollars: number | null;
  ot_rate_dollars: number | null;
  hours_worked: number;
  ot_hours: number;
  est_gross_pay: number | null;
  tips_allocated: number;
  review_bonus: number;
  /** Manual recognition bonus dollars (migration 049). */
  recognition_bonus: number;
  recognition_reason: string | null;
  perks: number;
  perk_reason: string | null;
  est_total_pay: number;
  adp_wages_paid: number;
  adp_tips_paid: number;
  adp_bonus_paid: number;
  adp_total_paid: number;
  wage_diff: number;
  tip_diff: number;
  bonus_diff: number;
  [key: string]: unknown;
}

/** Per-employee solo-shift premium for one pay period (migration 071, #309). */
export interface PayrollSoloPremiumRow {
  employee: string;
  /** Authoritative grain (bhaga.mdc invariant 11); hours are derived from it. */
  solo_minutes: number;
  solo_hours: number;
  team_hours: number;
  total_hours: number;
  /**
   * Hours worked away from the shop (migration 072). A subset of `team_hours`,
   * never an addition to `total_hours` — remote time can never be solo, so it
   * explains why someone with hours has no solo time.
   */
  remote_hours: number;
  on_floor_hours: number;
  base_rate_dollars: number | null;
  eligible: boolean;
  premium_cents: number;
  [key: string]: unknown;
}

/**
 * Solo hours + premium owed for a pay period, at the grain payroll is keyed at.
 *
 * Reads `vw_solo_hours_period` rather than re-rolling the daily table so the
 * console and the RUNBOOK keying command cannot disagree: the view assigns each
 * day to the latest `pay_period_start` at or before it and deliberately ignores
 * `pay_period_end`, which on an open period is truncated to the model's data
 * window and would drop the most recently worked solo hours.
 *
 * Solo minutes are the premium-bearing ones (migration 109): a day a premium
 * pay rule supersedes still worked alone, but is paid on the rule's line.
 */
export function payrollSoloPremium(
  periodStart: string,
): Promise<PayrollSoloPremiumRow[]> {
  return q<PayrollSoloPremiumRow>(
    `SELECT
       employee,
       premium_solo_minutes AS solo_minutes,
       premium_solo_hours AS solo_hours,
       team_hours, total_hours,
       remote_hours, on_floor_hours,
       base_rate_dollars, eligible, premium_cents
     FROM ${fq("vw_solo_hours_period")}
     WHERE period_start = @periodStart
     ORDER BY solo_hours DESC, employee`,
    { periodStart: dateParam(periodStart) },
  );
}

/** One premium pay rate line for one employee and pay period (migration 109, #642). */
export interface PayrollPremiumPayRow {
  employee: string;
  rate_cents: number;
  labels: string;
  base_rate_cents: number | null;
  minutes: number;
  hours: number;
  premium_cents: number;
  [key: string]: unknown;
}

/** Premium pay lines for a pay period; same period assignment as the solo view. */
export function payrollPremiumPay(periodStart: string): Promise<PayrollPremiumPayRow[]> {
  return q<PayrollPremiumPayRow>(
    `SELECT employee, rate_cents, labels, base_rate_cents, minutes, hours, premium_cents
     FROM ${fq("vw_premium_pay_period")}
     WHERE period_start = @periodStart
     ORDER BY employee, rate_cents DESC`,
    { periodStart: dateParam(periodStart) },
  );
}

/** Every version of every premium pay rule for a store (insert-only, migration 109). */
export interface PremiumPayRuleVersionRow {
  rule_id: string;
  label: string;
  start_date: string;
  end_date: string;
  rate_cents: number;
  note: string | null;
  created_by: string | null;
  created_at: string;
  deleted: boolean;
  [key: string]: unknown;
}

export function premiumPayRuleVersions(store: string): Promise<PremiumPayRuleVersionRow[]> {
  return q<PremiumPayRuleVersionRow>(
    `SELECT rule_id, label,
       FORMAT_DATE('%Y-%m-%d', start_date) AS start_date,
       FORMAT_DATE('%Y-%m-%d', end_date) AS end_date,
       rate_cents, note, created_by,
       FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', created_at) AS created_at,
       IFNULL(deleted, FALSE) AS deleted
     FROM ${fq("premium_pay_rules")}
     WHERE store = @store
     ORDER BY created_at DESC`,
    { store },
  );
}

/**
 * Period dates whose solo hours do not reflect the current punches (#309).
 *
 * Solo hours are materialized separately from the punches they derive from, so a
 * drift leaves the premium understated rather than errored — a smaller number is
 * indistinguishable from a quiet fortnight. Two ways to drift: the date has no
 * solo row at all (2026-09-20: screen read 12.24h against an actual 20.16h, ~$8
 * short for one employee), or its solo rows account for a different number of
 * worked minutes than its punches do.
 *
 * The second case is the operator-edit path: fixing a forgotten punch-out and
 * pressing **Sync clocked hours** rewrites `adp_punches` but never runs the
 * materialize, so date presence alone would report all-clear on numbers that just
 * changed. A restored coworker punch is what flips minutes from solo to team.
 *
 * Compared on minutes, not timestamps: `scraped_at_utc` is only stamped by the
 * sync-button path, so it is NULL for everything the nightly ingested and a
 * timestamp test would silently pass on most dates. Minutes reconcile exactly,
 * since `solo + team` is the same quantity the punches describe.
 *
 * This proves solo hours match the punches *in BQ*; whether BQ matches ADP is the
 * Timecard scrape's job.
 *
 * Minutes one person's own punches cover twice (`o.twice`) are subtracted: ADP
 * pays both entries but attribution counts the time once, so without this a
 * self-overlap reads stale forever (2026-09-22, Dolce's Admin half-hour inside
 * her shift). Mirrors `punch_self_overlaps` in `payroll_draft_backend.py`.
 */
export async function soloCoverageGap(
  periodStart: string,
  periodEnd: string,
): Promise<string[]> {
  const rows = await q<{ d: string }>(
    `WITH p AS (
       SELECT date, ROUND(SUM(total_hours) * 60) AS punch_min
       FROM ${fq("adp_punches")}
       WHERE date BETWEEN @periodStart AND @periodEnd
       GROUP BY date
     ), s AS (
       SELECT date, SUM(total_minutes) AS solo_min
       FROM ${fq("model_solo_hours_daily")}
       GROUP BY date
     ), iv AS (
       SELECT date, COALESCE(canonical_name, employee_id) AS emp,
         TIME_DIFF(COALESCE(SAFE.PARSE_TIME('%H:%M', in_time), SAFE.PARSE_TIME('%H:%M:%S', in_time)), TIME '00:00:00', MINUTE) AS st,
         TIME_DIFF(COALESCE(SAFE.PARSE_TIME('%H:%M', out_time), SAFE.PARSE_TIME('%H:%M:%S', out_time)), TIME '00:00:00', MINUTE) AS en0
       FROM ${fq("adp_punches")}
       WHERE date BETWEEN @periodStart AND @periodEnd
     ), ord AS (
       SELECT date, emp, st, IF(en0 <= st, en0 + 1440, en0) AS en
       FROM iv WHERE st IS NOT NULL AND en0 IS NOT NULL
     ), isl AS (
       SELECT *, COUNTIF(prev_end IS NULL OR st > prev_end) OVER (
         PARTITION BY date, emp ORDER BY st, en ROWS UNBOUNDED PRECEDING) AS g
       FROM (
         SELECT *, MAX(en) OVER (
           PARTITION BY date, emp ORDER BY st, en
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_end
         FROM ord)
     ), o AS (
       SELECT date, SUM(raw - span) AS twice
       FROM (SELECT date, emp, g, SUM(en - st) AS raw, MAX(en) - MIN(st) AS span
             FROM isl GROUP BY date, emp, g)
       GROUP BY date
     )
     SELECT FORMAT_DATE('%Y-%m-%d', p.date) AS d
     FROM p LEFT JOIN s USING (date) LEFT JOIN o USING (date)
     WHERE s.date IS NULL OR ABS(s.solo_min - (p.punch_min - IFNULL(o.twice, 0))) > 1
     ORDER BY 1`,
    { periodStart: dateParam(periodStart), periodEnd: dateParam(periodEnd) },
  );
  return rows.map((r) => r.d);
}

/**
 * Solo premium uplift in dollars per hour, from `store_config` (#309).
 *
 * Read live rather than hardcoded because the rates are operator tunables
 * (user-preferences #29) — a policy change must not need a console deploy.
 * Returns null when either key is unset, which makes the caller fall back to
 * the stored per-day cents instead of inventing a rate.
 */
export async function soloPremiumDeltaDollars(
  store: string,
): Promise<number | null> {
  const rows = await q<{ key: string; value: number | null }>(
    `SELECT key, SAFE_CAST(value AS FLOAT64) AS value
     FROM ${fq("store_config")}
     WHERE store = @store
       AND key IN ('solo_shift_premium_rate_dollars',
                   'solo_shift_eligible_base_rate_dollars')`,
    { store },
  );
  const get = (k: string) => rows.find((r) => r.key === k)?.value ?? null;
  const premium = get("solo_shift_premium_rate_dollars");
  const base = get("solo_shift_eligible_base_rate_dollars");
  if (premium == null || base == null) return null;
  const delta = premium - base;
  return delta > 0 ? delta : null;
}

export function payrollPeriod(periods = 2): Promise<PayrollPeriodRow[]> {
  return q<PayrollPeriodRow>(
    `SELECT * FROM ${fq("vw_model_payroll_period")}
     WHERE period_start >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL @periods * 15 DAY)
     ORDER BY period_start DESC, employee`,
    { periods },
  );
}

export interface PayrollDraftRunRow {
  status: string | null;
  error: string | null;
  preview_hours: number | null;
  preview_gross: number | null;
  started_at_utc?: string | null;
  finished_at_utc?: string | null;
  preview_at_utc?: string | null;
  fail_count?: number | null;
}

const DRAFT_RUN_COLUMNS = `status, error, preview_hours, preview_gross,
       CAST(started_at_utc AS STRING) AS started_at_utc,
       CAST(finished_at_utc AS STRING) AS finished_at_utc`;

/** Last Start→Preview for a biweek. Console-only table (migrations 065/066/101). */
export async function payrollDraftRun(
  store: string,
  periodStart: string,
  periodEnd: string,
): Promise<PayrollDraftRunRow | null> {
  const params = {
    store,
    start: dateParam(periodStart),
    end: dateParam(periodEnd),
  };
  const read = (columns: string) =>
    q<PayrollDraftRunRow>(
      `SELECT ${columns}
       FROM ${fq("payroll_draft_runs")}
       WHERE store = @store
         AND period_start = @start
         AND period_end = @end
       LIMIT 1`,
      params,
    );
  try {
    const rows = await read(
      `${DRAFT_RUN_COLUMNS}, CAST(preview_at_utc AS STRING) AS preview_at_utc, fail_count`,
    ).catch(() => read(DRAFT_RUN_COLUMNS));
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

export interface ReviewBonusDetailRow {
  post_date_ct: string;
  reviewer: string;
  rating: number;
  total_bonus: number;
  per_employee_bonus: number;
  employees_considered: string;
  shift_date_credited: string;
  [key: string]: unknown;
}

export function reviewBonusDetail(days = 30): Promise<ReviewBonusDetailRow[]> {
  return q<ReviewBonusDetailRow>(
    `SELECT * FROM ${fq("vw_review_bonus_detail")}
     WHERE post_date_ct >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL @days DAY)
     ORDER BY post_date_ct DESC`,
    { days },
  );
}

export interface PipelineRunRow {
  run_id: string;
  run_date: string;
  started_at_utc: string;
  finished_at_utc: string;
  runtime_s: number;
  status: string;
  failed_step: string | null;
  error: string | null;
  recovery_retrigger: boolean | null;
  [key: string]: unknown;
}

export function pipelineRuns(): Promise<PipelineRunRow[]> {
  return q<PipelineRunRow>(`SELECT * FROM ${fq("vw_pipeline_runs")}`);
}

export interface SourcePullRow {
  run_id: string;
  run_date: string;
  source: string;
  started_at_utc: string;
  finished_at_utc: string;
  status: string;
  error: string | null;
  [key: string]: unknown;
}

export function sourcePulls(): Promise<SourcePullRow[]> {
  return q<SourcePullRow>(`SELECT * FROM ${fq("vw_source_pulls")}`);
}

export interface StoreConfigRow {
  store: string;
  key: string;
  value: string;
  notes: string | null;
  updated_at: string | null;
  updated_by: string | null;
}

export function storeConfig(store: StoreId): Promise<StoreConfigRow[]> {
  return qStore<StoreConfigRow>(
    store,
    `SELECT * FROM ${fq("store_config")} WHERE store=@store ORDER BY key`,
    { store },
  );
}

/**
 * Median Payment orders per weekday (0 = Mon … 6 = Sun) × local hour over the
 * `weeks` weeks before `asOfIso` — one catering rush can't lift a whole weekday.
 * Only days that had orders count (a closed day isn't a zero day); an hour with
 * no orders on an open day counts as 0. Interpolated median, so a tie between
 * two middle days lands on the higher side of ⌈÷ orders per person⌉. Issue #337.
 */
export function laborDemandProfile(
  asOfIso: string,
  weeks = 8,
): Promise<{ dow: number; hour: number; orders: number }[]> {
  return q(
    `WITH o AS (
       SELECT
         COALESCE(ops_date_local, date_local) AS d,
         COALESCE(
           ops_hour_local,
           EXTRACT(HOUR FROM DATETIME(
             TIMESTAMP(COALESCE(NULLIF(ops_at_local_iso, ''), created_at_local_iso)),
             'America/Chicago'))
         ) AS hr,
         COUNT(*) AS n
       FROM ${fq("square_transactions")}
       WHERE event_type = 'Payment'
         AND COALESCE(ops_date_local, date_local)
           BETWEEN DATE_SUB(@asOf, INTERVAL @days DAY) AND DATE_SUB(@asOf, INTERVAL 1 DAY)
       GROUP BY 1, 2
     ),
     grid AS (
       SELECT DISTINCT o.d, h FROM o CROSS JOIN UNNEST(GENERATE_ARRAY(0, 23)) AS h
     ),
     cells AS (
       SELECT
         MOD(EXTRACT(DAYOFWEEK FROM g.d) + 5, 7) AS dow,
         g.h AS hour,
         PERCENTILE_CONT(COALESCE(o.n, 0), 0.5)
           OVER (PARTITION BY EXTRACT(DAYOFWEEK FROM g.d), g.h) AS orders
       FROM grid g LEFT JOIN o ON o.d = g.d AND o.hr = g.h
     )
     SELECT DISTINCT dow, hour, orders FROM cells WHERE orders > 0`,
    { asOf: dateParam(asOfIso), days: intParam(weeks * 7) },
  );
}

/** ADP scheduled hours per day between two dates — the cash flow forecast's pay periods. Issue #600. */
export function adpScheduledHours(
  startIso: string,
  endIso: string,
  store?: StoreId,
): Promise<{ date: string; hours: number }[]> {
  return read<{ date: string; hours: number }>(
    store,
    `SELECT CAST(date AS STRING) AS date, SUM(IFNULL(scheduled_hours, 0)) AS hours
     FROM ${fq("adp_scheduled_daily")}
     WHERE date BETWEEN @start AND @end
     GROUP BY date
     ORDER BY date`,
    { start: dateParam(startIso), end: dateParam(endIso) },
  );
}

/**
 * Daily orders, net sales and labor (cost + paid hours, same basis as Labor %) for the
 * `days` before `asOfIso` — the staffing forecast's recent trend and labor % cap. Issue #512.
 */
export function laborTrendDays(asOfIso: string, days = 56, store?: StoreId): Promise<TrendDay[]> {
  return read<TrendDay>(
    store,
    `SELECT
       CAST(date AS STRING) AS date,
       SUM(IFNULL(orders, 0)) AS orders,
       SUM(IFNULL(net_sales, 0)) AS net_sales,
       SUM(IFNULL(total_labor_cost, 0)) AS labor_cost,
       SUM(IFNULL(hourly_hours, 0) + IFNULL(fulltime_hours, 0)) AS hours
     FROM ${fq("vw_labor_daily_live")}
     WHERE date BETWEEN DATE_SUB(@asOf, INTERVAL @days DAY) AND DATE_SUB(@asOf, INTERVAL 1 DAY)
     GROUP BY date
     ORDER BY date`,
    { asOf: dateParam(asOfIso), days: intParam(days) },
  );
}

export interface ChannelDayRow {
  date: string;
  channel: "in_store" | "doordash" | "uber";
  net: number;
  tips: number;
  collected: number;
  fees: number;
}

/**
 * Square's sales a day by who pays them out: DoorDash, Uber Eats, or Square itself (in-store and
 * anything else rung through Square). ClassPass and Grubhub pay on their own and stay out.
 */
export function squareChannelDays(start: string, end: string, store?: StoreId): Promise<ChannelDayRow[]> {
  return read<ChannelDayRow>(
    store,
    `SELECT * FROM (
       SELECT
         CAST(DATE(date_local) AS STRING) AS date,
         CASE
           WHEN STARTS_WITH(source, 'DoorDash') THEN 'doordash'
           WHEN STARTS_WITH(source, 'Uber Eats') THEN 'uber'
           WHEN STARTS_WITH(source, 'ClassPass') OR STARTS_WITH(source, 'Grubhub') THEN 'other'
           ELSE 'in_store'
         END AS channel,
         SUM(IFNULL(net_sales_cents, 0)) / 100.0 AS net,
         SUM(IFNULL(tip_cents, 0)) / 100.0 AS tips,
         SUM(IFNULL(total_collected_cents, 0)) / 100.0 AS collected,
         SUM(IFNULL(total_collected_cents, 0) - IFNULL(net_total_cents, 0)) / 100.0 AS fees
       FROM ${fq("square_transactions")}
       WHERE DATE(date_local) BETWEEN @start AND @end
       GROUP BY date, channel
     )
     WHERE channel != 'other'
     ORDER BY date`,
    { start: dateParam(start), end: dateParam(end) },
  );
}

/**
 * Orders one person handled alone: p90 of Payment orders in clock hours exactly one person was
 * punched in for the whole hour, over the `weeks` before `asOfIso`. `p90` is null under 20 such
 * hours (too little history to trust). The labor cap's "second person" threshold. Issue #596.
 */
export async function soloOrdersHandled(
  asOfIso: string,
  weeks = 8,
): Promise<{ p90: number | null; hours: number }> {
  const [row] = await q<{ hours: number; p90: number | null }>(
    `WITH p AS (
       SELECT date, SAFE.PARSE_TIME('%H:%M', in_time) AS i, SAFE.PARSE_TIME('%H:%M', out_time) AS o
       FROM ${fq("adp_punches")}
       WHERE date BETWEEN DATE_SUB(@asOf, INTERVAL @days DAY) AND DATE_SUB(@asOf, INTERVAL 1 DAY)
     ),
     hrs AS (
       SELECT DISTINCT date, h FROM p, UNNEST(GENERATE_ARRAY(5, 22)) AS h WHERE p.i IS NOT NULL
     ),
     occ AS (
       SELECT x.date, x.h,
         COUNTIF(p.i <= TIME(x.h, 0, 0) AND p.o >= TIME(x.h + 1, 0, 0)) AS whole,
         COUNTIF(p.i < TIME(x.h + 1, 0, 0) AND p.o > TIME(x.h, 0, 0)) AS any_part
       FROM hrs x JOIN p USING (date)
       WHERE p.o > p.i
       GROUP BY 1, 2
     ),
     o AS (
       SELECT
         COALESCE(ops_date_local, date_local) AS d,
         COALESCE(
           ops_hour_local,
           EXTRACT(HOUR FROM DATETIME(
             TIMESTAMP(COALESCE(NULLIF(ops_at_local_iso, ''), created_at_local_iso)),
             'America/Chicago'))
         ) AS hr,
         COUNT(*) AS n
       FROM ${fq("square_transactions")}
       WHERE event_type = 'Payment'
         AND COALESCE(ops_date_local, date_local)
           BETWEEN DATE_SUB(@asOf, INTERVAL @days DAY) AND DATE_SUB(@asOf, INTERVAL 1 DAY)
       GROUP BY 1, 2
     ),
     solo AS (
       SELECT IFNULL(o.n, 0) AS n
       FROM occ c LEFT JOIN o ON o.d = c.date AND o.hr = c.h
       WHERE c.whole = 1 AND c.any_part = 1
     )
     SELECT COUNT(*) AS hours, IF(COUNT(*) >= 20, APPROX_QUANTILES(n, 100)[OFFSET(90)], NULL) AS p90
     FROM solo`,
    { asOf: dateParam(asOfIso), days: intParam(weeks * 7) },
  );
  return { hours: Number(row?.hours ?? 0), p90: row?.p90 == null || !(Number(row.p90) > 0) ? null : Number(row.p90) };
}

/** Frozen delivery dates on or after `fromIso` (dates only; no time window stored). */
export async function upcomingRestockDates(store: string, fromIso: string): Promise<string[]> {
  const rows = await q<{ d: string }>(
    `SELECT CAST(delivery_date AS STRING) AS d FROM ${fq("inventory_restock_schedule")}
     WHERE store = @store AND delivery_date >= @from ORDER BY delivery_date`,
    { store, from: dateParam(fromIso) },
  );
  return rows.map((r) => r.d);
}

export interface OrderAssistantRow {
  Item: string;
  "Current Qty": number;
  Reported: string;
  "Last Restock": string | null;
  "Usage 7d": number;
  "Avg per day": number;
  "Days Left": number | null;
  "Days Considered": string;
  Exclusions: string | null;
  [key: string]: unknown;
}

// M2 placeholder read (single store, filtered inside the view — see 028/029
// migrations). M3 replaces this page with vw_order_reco_combined's dual-date
// table; this keeps the nav item real in the meantime.
export function orderAssistantTable(): Promise<OrderAssistantRow[]> {
  return q<OrderAssistantRow>(`SELECT * FROM ${fq("vw_order_assistant_table")}`);
}

/** Issue #194 — day-grain usage include/exclude audit (last 30 CT days). */
export interface UsageDayAuditRow {
  store: string;
  item: string;
  submitted_date: string; // DATE as YYYY-MM-DD
  qty: number | null;
  delta: number | null;
  rule_eligible: boolean | null;
  in_avg: boolean | null;
  status: "included" | "excluded" | string;
  reason: string | null;
  override_mode: "force_include" | "force_exclude" | string | null;
  high_bar: number | null;
  similar_tomorrow_passes: boolean | null;
}

export function usageDayAudit(store = "palmetto"): Promise<UsageDayAuditRow[]> {
  return q<UsageDayAuditRow>(
    `SELECT store, item,
       CAST(submitted_date AS STRING) AS submitted_date,
       qty, delta, rule_eligible, in_avg, status, reason, override_mode,
       high_bar, similar_tomorrow_passes
     FROM ${fq("vw_inventory_usage_day_audit")}
     WHERE store = @store
     ORDER BY submitted_date DESC, item`,
    { store },
  );
}

// vw_order_reco_combined (migration 032) — one row per Item, date-qualified
// "N" suffix columns for slot 1/2. Hardcoded to store='palmetto' inside the
// view itself (Issue #137, single-store today); no store param here to match.
export interface OrderRecoCombinedRow {
  Item: string;
  "Current Qty": number;
  "Avg per day": number;
  "On Hand 1": number | null;
  "Order Tubs 1": number | null;
  "Order Weight 1": number | null;
  "After Restock 1": number | null;
  "Days Left 1": number | null;
  "Source 1": "Estimated" | "Actuals" | null;
  "On Hand 2": number | null;
  "Order Tubs 2": number | null;
  "Order Weight 2": number | null;
  "After Restock 2": number | null;
  "Days Left 2": number | null;
  "Source 2": "Estimated" | "Actuals" | null;
  _ord: number;
  refresh_date: string | null;
  [key: string]: unknown;
}

export function orderRecoCombined(): Promise<OrderRecoCombinedRow[]> {
  return q<OrderRecoCombinedRow>(`SELECT * FROM ${fq("vw_order_reco_combined")}`);
}

/** Long-format reco rows for all live next-dates slots (migration 052). */
export interface OrderRecoSlotLongRow {
  Item: string;
  Slot: number;
  delivery_date: string;
  "Current Qty": number;
  "Avg per day": number;
  /** Burn-down days left (no restock), unlike `Days Left After Restock`. */
  "Days left": number | null;
  "On Hand at Restock": number | null;
  "Order Tubs": number | null;
  "Order Weight lbs": number | null;
  "After Restock": number | null;
  "Days Left After Restock": number | null;
  Source: "Estimated" | "Manual" | "Actuals" | null;
  _ord: number;
  refreshed_at: string | null;
}

export function orderRecoSlots(): Promise<OrderRecoSlotLongRow[]> {
  return q<OrderRecoSlotLongRow>(
    `SELECT
       r.Item,
       r.Slot,
       CAST(r.delivery_date AS STRING) AS delivery_date,
       r.\`Current Qty\`,
       r.\`Avg per day\`,
       -- Burn-down days left: no restock assumed. Derived from the two columns
       -- displayed beside it rather than joined from vw_inventory_order_assistant,
       -- so the row stays internally consistent — inventory_order_reco is
       -- materialized and the view is live, so a join could show a Days left that
       -- does not divide out of the Current Qty on screen.
       ROUND(SAFE_DIVIDE(r.\`Current Qty\`, NULLIF(r.\`Avg per day\`, 0)), 1)
         AS \`Days left\`,
       r.\`On Hand at Restock\`,
       r.\`Order Tubs\`,
       r.\`Order Weight lbs\`,
       r.\`After Restock\`,
       r.\`Days Left After Restock\`,
       -- Source is materialized with the numbers (migration 080) so a row never
       -- pairs one generation's tubs with a later moment's pins/actuals. The
       -- live lookup only covers rows written before that column existed.
       COALESCE(r.Source, CASE
         WHEN EXISTS (
           SELECT 1 FROM ${fq("inventory_restock_orders")} o
           WHERE o.store = 'palmetto' AND o.delivery_date = r.delivery_date
         ) THEN 'Actuals'
         WHEN EXISTS (
           SELECT 1 FROM ${fq("inventory_order_tub_overrides")} ov
           WHERE ov.store = 'palmetto'
             AND ov.delivery_date = r.delivery_date
             AND ov.item = r.Item
         ) THEN 'Manual'
         ELSE 'Estimated'
       END) AS Source,
       r._ord,
       CAST(r.refreshed_at AS STRING) AS refreshed_at
     FROM ${fq("inventory_order_reco")} r
     INNER JOIN ${fq("vw_order_reco_next_dates")} d
       ON r.delivery_date = d.delivery_date
     WHERE r.store = 'palmetto'
     ORDER BY r._ord ASC, r.\`Current Qty\` DESC, r.Slot ASC`,
  );
}

export interface InventoryStockRow {
  Item: string;
  "Current Qty": number;
  "Avg per day": number;
  "Days left": number | null;
  reported_date?: string | null;
  _ord: number;
}

/**
 * Stock level and burn rate per base, independent of any delivery date.
 *
 * `orderRecoSlots` INNER JOINs the live delivery dates, and `refresh_order_reco`
 * clears `inventory_order_reco` outright when none are registered — so with no
 * date on the books the page had nothing to show and rendered an empty table.
 * But how much stock is on hand and how fast it is going are facts about the
 * store, not about an order: on 2026-09-13, with no date registered since
 * 09-08, the blanked page was withholding "Açaí: 5.9 days left".
 *
 * This is the same source the reco itself builds on, read directly.
 */
export function inventoryStockLevels(store: StoreId): Promise<InventoryStockRow[]> {
  return qStore<InventoryStockRow>(
    store,
    `SELECT
       item AS Item,
       current_qty AS \`Current Qty\`,
       avg_daily_usage AS \`Avg per day\`,
       days_left AS \`Days left\`,
       CAST(reported_date AS STRING) AS reported_date,
       0 AS _ord
     FROM ${fq("vw_inventory_order_assistant")}
     WHERE store = @store AND category = 'base'
     ORDER BY \`Days left\` ASC NULLS LAST, \`Current Qty\` DESC`,
    { store },
  );
}

/**
 * Bases whose Current Qty is an operator override still in force — i.e. saved
 * after that base's latest closing count (migration 093, Issue #438).
 */
export async function currentQtyOverrideItems(store: string): Promise<string[]> {
  const rows = await q<{ item: string }>(
    `SELECT item FROM ${fq("vw_inventory_order_assistant")}
     WHERE store = @store AND current_qty_source = 'override'`,
    { store },
  );
  return rows.map((r) => r.item);
}

// vw_order_reco_next_dates (031 + 041 + 051 + 052) — up to order_reco_max_slots
// planning dates (default 4): future, plus today until a base closing exists.
export interface NextDateRow {
  delivery_date: string;
  slot: number;
}

export function nextDates(): Promise<NextDateRow[]> {
  return q<NextDateRow>(`SELECT * FROM ${fq("vw_order_reco_next_dates")} ORDER BY slot`);
}

/** Future schedule dates with no actuals (Estimated-only) — for Replace estimated date. */
export interface EstimatedScheduleDateRow {
  delivery_date: string;
}

export function estimatedScheduleDates(store: string): Promise<EstimatedScheduleDateRow[]> {
  // Same closing-aware today window as vw_order_reco_next_dates (migration 051):
  // keep today until a base closing for today exists (Current Qty absorbed restock).
  return q<EstimatedScheduleDateRow>(
    `SELECT s.delivery_date
     FROM ${fq("inventory_restock_schedule")} s
     LEFT JOIN (
       SELECT DISTINCT delivery_date
       FROM ${fq("inventory_restock_orders")}
       WHERE store = @store
     ) o ON s.delivery_date = o.delivery_date
     WHERE s.store = @store
       AND (
         s.delivery_date > CURRENT_DATE('America/Chicago')
         OR (
           s.delivery_date = CURRENT_DATE('America/Chicago')
           AND NOT EXISTS (
             SELECT 1
             FROM ${fq("inventory_closing_daily")} c
             WHERE c.store = @store
               AND c.category = 'base'
               AND c.submitted_date = CURRENT_DATE('America/Chicago')
           )
         )
       )
       AND o.delivery_date IS NULL
     ORDER BY s.delivery_date`,
    { store },
  );
}

/** Future schedule dates (Estimated or Actuals) — Move / Remove pickers. */
export interface ScheduledRestockDateRow {
  delivery_date: string;
  has_actuals: boolean;
}

export function scheduledRestockDates(store: string): Promise<ScheduledRestockDateRow[]> {
  return q<ScheduledRestockDateRow>(
    `SELECT
       CAST(s.delivery_date AS STRING) AS delivery_date,
       IF(o.delivery_date IS NULL, FALSE, TRUE) AS has_actuals
     FROM ${fq("inventory_restock_schedule")} s
     LEFT JOIN (
       SELECT DISTINCT delivery_date
       FROM ${fq("inventory_restock_orders")}
       WHERE store = @store
     ) o ON s.delivery_date = o.delivery_date
     WHERE s.store = @store
       AND (
         s.delivery_date > CURRENT_DATE('America/Chicago')
         OR (
           s.delivery_date = CURRENT_DATE('America/Chicago')
           AND NOT EXISTS (
             SELECT 1
             FROM ${fq("inventory_closing_daily")} c
             WHERE c.store = @store
               AND c.category = 'base'
               AND c.submitted_date = CURRENT_DATE('America/Chicago')
           )
         )
       )
     ORDER BY s.delivery_date`,
    { store },
  );
}

/** Uploaded restock actuals in a Period — never estimated water-fill. */
export interface RestockActualsRow {
  delivery_date: string;
  item: string;
  quantity_tubs: number | null;
}

export function restockActuals(
  store: string,
  win: DateWindow,
): Promise<RestockActualsRow[]> {
  return q<RestockActualsRow>(
    `SELECT
       CAST(delivery_date AS STRING) AS delivery_date,
       item,
       quantity_tubs
     FROM ${fq("inventory_restock_orders")}
     WHERE store = @store
       AND delivery_date BETWEEN @start AND @end
     ORDER BY delivery_date DESC, item`,
    { store, start: dateParam(win.start), end: dateParam(win.end) },
  );
}

// Texas frozen-tub pool (migration 103, Issue #599). Pool tables are shared (default
// dataset); closings and runs are read from each store's own dataset with qStore.
export interface PoolDeliveryRow {
  delivery_date: string;
  item: string;
  austin_tubs: number;
  houston_tubs: number;
  unit_price_cents: number | null;
  note: string | null;
  recorded_by: string;
  recorded_at: string;
}

export function poolDeliveries(pool: string): Promise<PoolDeliveryRow[]> {
  return q<PoolDeliveryRow>(
    `SELECT CAST(delivery_date AS STRING) AS delivery_date, item, austin_tubs, houston_tubs,
       unit_price_cents, note, recorded_by, CAST(recorded_at AS STRING) AS recorded_at
     FROM ${fq("inventory_pool_deliveries")}
     WHERE pool = @pool
     QUALIFY ROW_NUMBER() OVER (PARTITION BY delivery_date, item ORDER BY recorded_at DESC) = 1
       AND austin_tubs + houston_tubs > 0
     ORDER BY delivery_date DESC, item`,
    { pool },
  );
}

export function poolSettingRows(pool: string): Promise<{ key: string; value: string }[]> {
  return q<{ key: string; value: string }>(
    `SELECT key, value FROM ${fq("inventory_pool_settings")}
     WHERE pool = @pool
     QUALIFY ROW_NUMBER() OVER (PARTITION BY key ORDER BY recorded_at DESC) = 1`,
    { pool },
  );
}

export interface PoolPlanRows {
  schedule: { delivery_date: string; status: string }[];
  pins: { delivery_date: string; item: string; tubs: number }[];
  qty: { item: string; qty: number; recorded_date: string }[];
}

/** Registered / removed HQ dates, manual pins and the Current Qty override, latest row per key. */
export async function poolPlan(pool: string): Promise<PoolPlanRows> {
  const [schedule, pins, qty] = await Promise.all([
    q<{ delivery_date: string; status: string }>(
      `SELECT CAST(delivery_date AS STRING) AS delivery_date, status
       FROM ${fq("inventory_pool_schedule")} WHERE pool = @pool
       QUALIFY ROW_NUMBER() OVER (PARTITION BY delivery_date ORDER BY recorded_at DESC) = 1`,
      { pool },
    ),
    q<{ delivery_date: string; item: string; tubs: number }>(
      `SELECT CAST(delivery_date AS STRING) AS delivery_date, item, tubs
       FROM ${fq("inventory_pool_pins")} WHERE pool = @pool
       QUALIFY ROW_NUMBER() OVER (PARTITION BY delivery_date, item ORDER BY recorded_at DESC) = 1
         AND tubs IS NOT NULL`,
      { pool },
    ),
    q<{ item: string; qty: number; recorded_date: string }>(
      `SELECT item, qty, CAST(DATE(recorded_at, 'America/Chicago') AS STRING) AS recorded_date
       FROM ${fq("inventory_pool_qty_overrides")} WHERE pool = @pool
       QUALIFY ROW_NUMBER() OVER (PARTITION BY item ORDER BY recorded_at DESC) = 1
         AND qty IS NOT NULL`,
      { pool },
    ),
  ]);
  return { schedule, pins, qty };
}

export interface FlavorFlowRow {
  item: string;
  first_date: string;
  last_date: string;
  first_qty: number;
  last_qty: number;
  runs: number;
}

/**
 * Each base's Austin closing count on the first and last day since `since`, and the run tubs
 * delivered between: first − last + runs is what Austin used. Every run is recorded, so only the
 * two end counts need to be right — a miscount in between drops out.
 */
export function austinFlavorFlow(since: string): Promise<FlavorFlowRow[]> {
  return qStore<FlavorFlowRow>(
    "palmetto",
    `WITH c AS (
       SELECT item, submitted_date AS d, quantity_units AS q
       FROM ${fq("inventory_closing_daily")}
       WHERE store = 'palmetto' AND category = 'base' AND parse_ok = TRUE AND submitted_date >= @since
       QUALIFY ROW_NUMBER() OVER (PARTITION BY submitted_date, item ORDER BY submitted_ts DESC) = 1
     ),
     f AS (
       SELECT item, MIN(d) AS d0, MAX(d) AS d1,
         ARRAY_AGG(q ORDER BY d LIMIT 1)[OFFSET(0)] AS first_qty,
         ARRAY_AGG(q ORDER BY d DESC LIMIT 1)[OFFSET(0)] AS last_qty
       FROM c GROUP BY item
     )
     SELECT f.item, CAST(f.d0 AS STRING) AS first_date, CAST(f.d1 AS STRING) AS last_date, f.first_qty, f.last_qty,
       IFNULL(SUM(r.quantity_tubs), 0) AS runs
     FROM f
     LEFT JOIN ${fq("inventory_restock_orders")} r
       ON r.item = f.item AND r.store = 'palmetto' AND r.quantity_tubs > 0
      AND r.delivery_date > f.d0 AND r.delivery_date <= f.d1
     GROUP BY f.item, f.d0, f.d1, f.first_qty, f.last_qty`,
    { since: dateParam(since) },
  );
}

/** Houston → Austin runs: Austin's restock actuals, delivered on or before today. */
export function poolRuns(since: string): Promise<RestockActualsRow[]> {
  return qStore<RestockActualsRow>(
    "palmetto",
    `SELECT CAST(delivery_date AS STRING) AS delivery_date, item, quantity_tubs
     FROM ${fq("inventory_restock_orders")}
     WHERE store = 'palmetto' AND quantity_tubs > 0
       AND delivery_date BETWEEN @since AND CURRENT_DATE('America/Chicago')`,
    { since: dateParam(since) },
  );
}

// The Base runway table (migration 036, Issue #164) was removed from /inventory:
// its burn-down `Days left` is now a column on the reco table, which already
// carries Current Qty and Avg/day, and Stockout/Status were dropped as noise.
// `vw_inventory_base_runway` is left in BQ with no console reader — see the
// follow-up issue for dropping the view.

// training_shifts / tip exemptions (migration 020 + 038 windows — Issue #167).
export interface TrainingShiftRow {
  employee_name: string;
  date: string;
  exempt_start: string | null;
  exempt_end: string | null;
  note: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

export function trainingShifts(store: string, days: number): Promise<TrainingShiftRow[]> {
  return q<TrainingShiftRow>(
    `SELECT employee_name, date, exempt_start, exempt_end, note, updated_by, updated_at
     FROM ${fq("training_shifts")}
     WHERE store=@store AND date >= DATE_SUB(CURRENT_DATE("America/Chicago"), INTERVAL @days DAY)
     ORDER BY date DESC`,
    { store, days },
  );
}

export interface AdpShiftRow {
  employee_name: string;
  date: string;
  in_time: string;
  out_time: string;
  total_hours: number;
}

/** Closed-out ADP shifts for a pay-period window (tip-exemption editor). */
export function adpShiftsForPeriod(
  store: string,
  start: string,
  end: string,
): Promise<AdpShiftRow[]> {
  return q<AdpShiftRow>(
    `SELECT canonical_name AS employee_name, CAST(date AS STRING) AS date,
            in_time, out_time, total_hours
     FROM ${fq("adp_shifts")}
     WHERE date BETWEEN @start AND @end
       AND canonical_name IS NOT NULL AND canonical_name != ""
     ORDER BY date, canonical_name`,
    { start: dateParam(start), end: dateParam(end) },
  );
}

export interface TipExemptionRow {
  employee_name: string;
  date: string;
  exempt_start: string | null;
  exempt_end: string | null;
  note: string | null;
  updated_by: string | null;
  updated_at: string | null;
  has_shift: boolean;
}

/** Tip exemptions for a period, with orphan flag when no ADP shift exists. */
export function tipExemptions(
  store: string,
  start: string,
  end: string,
): Promise<TipExemptionRow[]> {
  return q<TipExemptionRow>(
    `SELECT t.employee_name, CAST(t.date AS STRING) AS date,
            t.exempt_start, t.exempt_end, t.note, t.updated_by,
            CAST(t.updated_at AS STRING) AS updated_at,
            EXISTS(
              SELECT 1 FROM ${fq("adp_shifts")} s
              WHERE s.date = t.date AND s.canonical_name = t.employee_name
            ) AS has_shift
     FROM ${fq("training_shifts")} t
     WHERE t.store=@store AND t.date BETWEEN @start AND @end
     ORDER BY t.date DESC, t.employee_name`,
    { store, start: dateParam(start), end: dateParam(end) },
  );
}

/** Canonical employee names for orphan-exemption picker. */
export function listCanonicalEmployees(_store: string): Promise<{ employee_name: string }[]> {
  return q<{ employee_name: string }>(
    `SELECT DISTINCT canonical_name AS employee_name
     FROM ${fq("adp_shifts")}
     WHERE canonical_name IS NOT NULL AND canonical_name != ""
       AND date >= DATE_SUB(CURRENT_DATE("America/Chicago"), INTERVAL 90 DAY)
     ORDER BY canonical_name`,
  );
}

export interface PayPeriodOption {
  period_start: string;
  period_end: string;
  /** True when ADP has not paid tips for this biweek (adp_total_paid IS NULL). */
  unpaid: boolean;
  /**
   * Payroll Liability exists for this biweek's check date even if Earnings &
   * Hours (adp_total_paid) is still empty — submitted / in process.
   */
  submitted: boolean;
  /** In-progress calendar biweek (after last closed end). */
  is_current: boolean;
}

/**
 * Pay periods for the Payroll dropdown (Issue #170).
 * Full biweeks from period_summary plus the in-progress calendar open window
 * (e.g. Jul 13–26) even when the model only has a 1-day stub.
 */
export async function listPayPeriodsWithPaidStatus(
  limit = 6,
): Promise<PayPeriodOption[]> {
  const {
    calendarOpenPayPeriod,
    isPeriodUnpaid,
    checkDateMatchesPeriod,
  } = await import("@/lib/payroll/openPeriod");

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const current = calendarOpenPayPeriod(today);

  const rows = await q<{
    period_start: string;
    period_end: string;
    adp_total_paid: number | null;
  }>(
    `SELECT CAST(period_start AS STRING) AS period_start,
            CAST(period_end AS STRING) AS period_end,
            adp_total_paid
     FROM ${fq("vw_model_period_summary")}
     WHERE DATE_DIFF(period_end, period_start, DAY) >= 13
     ORDER BY period_start DESC
     LIMIT @limit`,
    { limit: intParam(limit) },
  );

  let checkDates: string[] = [];
  try {
    const liability = await q<{ check_date: string }>(
      `SELECT CAST(check_date AS STRING) AS check_date
       FROM ${fq("adp_payroll_liability")}`,
    );
    checkDates = liability.map((r) => String(r.check_date).slice(0, 10));
  } catch {
    checkDates = [];
  }

  const submittedFor = (periodEnd: string, unpaid: boolean) =>
    unpaid && checkDates.some((d) => checkDateMatchesPeriod(d, periodEnd));

  const out: PayPeriodOption[] = [
    {
      period_start: current.start,
      period_end: current.end,
      unpaid: true,
      submitted: submittedFor(current.end, true),
      is_current: true,
    },
  ];
  for (const r of rows) {
    if (r.period_start === current.start) continue;
    const unpaid = isPeriodUnpaid(r.adp_total_paid);
    out.push({
      period_start: r.period_start,
      period_end: r.period_end,
      unpaid,
      submitted: submittedFor(r.period_end, unpaid),
      is_current: false,
    });
  }
  return out;
}

/** All unpaid windows (current calendar + unpaid closed biweeks) for write guard. */
export async function unpaidPayPeriodWindows(): Promise<
  { start: string; end: string }[]
> {
  const periods = await listPayPeriodsWithPaidStatus(8);
  return periods.filter((p) => p.unpaid).map((p) => ({
    start: p.period_start,
    end: p.period_end,
  }));
}

/**
 * Primary unpaid bounds for default selection (just-ended unpaid biweek, else
 * calendar open). Write guard uses ``unpaidPayPeriodWindows`` (all unpaid).
 */
export async function openPayPeriodBounds(): Promise<{ start: string; end: string } | null> {
  const {
    mostRecentClosedPeriod,
    unpaidCurrentPayPeriod,
    isPeriodUnpaid,
  } = await import("@/lib/payroll/openPeriod");

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const closed = mostRecentClosedPeriod(today);
  const rows = await q<{ adp_total_paid: number | null }>(
    `SELECT adp_total_paid
     FROM ${fq("vw_model_period_summary")}
     WHERE period_start = @start AND period_end = @end
     LIMIT 1`,
    { start: dateParam(closed.start), end: dateParam(closed.end) },
  );
  const closedPaid = rows.length > 0 && !isPeriodUnpaid(rows[0].adp_total_paid);
  return unpaidCurrentPayPeriod(today, closedPaid);
}

// recognition_bonuses (migration 033) — manual per-employee bonus, distinct
// from the automated vw_review_bonus_detail (migration 026).
export function monthlyAwards(store: string, month: string) {
  return q<import("@/lib/recognition/payroll").PayrollAward>(
    `SELECT employee, pay_period, award_type, amount_cents
     FROM ${fq("recognition_bonuses")}
     WHERE store=@store AND award_month=@month AND award_type IN ('MVP', 'High Five')
       AND amount_cents > 0
     ORDER BY employee, pay_period`,
    { store, month },
  );
}

export interface RecognitionBonusRow {
  award_type: string | null;
  award_month: string | null;
  pay_period: string;
  employee: string;
  amount_cents: number;
  reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

export function recognitionBonuses(store: string, periods = 4): Promise<RecognitionBonusRow[]> {
  return q<RecognitionBonusRow>(
    `SELECT pay_period, employee, amount_cents, reason, award_month, award_type, updated_by, updated_at
     FROM ${fq("recognition_bonuses")} WHERE store=@store
     QUALIFY DENSE_RANK() OVER (ORDER BY pay_period DESC) <= @periods
     ORDER BY pay_period DESC, employee`,
    { store, periods: intParam(periods) },
  );
}

// employee_advances + employee_advance_adp_sync (migration 108, Issue #623).
// Each advance is its latest version (edits and deletes are new rows).
// adp_status is per employee: in_adp once ADP's Advance goal equals the total
// of their advances; next_draft until the draft sets it; failed when it tried.
// locked: a payroll draft finished after ADP got this advance, so that payroll
// already carries the deduction — amount, employee and delete are frozen.
export interface EmployeeAdvanceRow {
  advance_id: string;
  employee: string;
  amount_cents: number;
  paid_on: string;
  method: string | null;
  note: string | null;
  attachments: { uri: string; filename: string }[];
  created_by: string | null;
  adp_status: "in_adp" | "next_draft" | "failed";
  adp_balance_cents: number | null;
  locked: boolean;
  /** Day it was first recorded (America/Chicago); its payroll is the period containing it. */
  recorded_on: string;
  /** Period of the payroll that picked it up, once locked. */
  payroll_period_start: string | null;
}

export function employeeAdvances(store: string): Promise<EmployeeAdvanceRow[]> {
  return q<EmployeeAdvanceRow>(
    `WITH v AS (
       SELECT *, MIN(created_at) OVER (PARTITION BY advance_id) AS first_at
       FROM ${fq("employee_advances")} WHERE store = @store
       QUALIFY ROW_NUMBER() OVER (PARTITION BY advance_id ORDER BY created_at DESC) = 1
     ),
     a AS (SELECT * FROM v WHERE NOT IFNULL(deleted, FALSE)),
     t AS (SELECT employee, SUM(amount_cents) AS total_cents FROM a GROUP BY employee),
     s AS (
       SELECT employee, goal_cents, status, adp_balance_cents
       FROM ${fq("employee_advance_adp_sync")} WHERE store = @store
       QUALIFY ROW_NUMBER() OVER (PARTITION BY employee ORDER BY synced_at DESC) = 1
     ),
     in_adp AS (
       SELECT a.advance_id, MIN(x.synced_at) AS in_adp_at
       FROM a JOIN ${fq("employee_advance_adp_sync")} x
         ON x.store = @store AND x.employee = a.employee AND x.goal_cents > 0
        AND x.status IN ('applied', 'current') AND x.synced_at >= a.first_at
       GROUP BY a.advance_id
     ),
     locked AS (
       SELECT i.advance_id,
         ARRAY_AGG(r.period_start ORDER BY r.finished_at_utc LIMIT 1)[OFFSET(0)] AS period_start
       FROM in_adp i JOIN ${fq("payroll_draft_runs")} r
         ON r.store = @store AND r.status = 'ok' AND r.finished_at_utc > i.in_adp_at
       GROUP BY i.advance_id
     ),
     f AS (
       SELECT advance_id, ARRAY_AGG(STRUCT(uri, filename) ORDER BY added_at) AS attachments
       FROM (
         SELECT * FROM ${fq("employee_advance_files")} WHERE store = @store
         QUALIFY ROW_NUMBER() OVER (PARTITION BY advance_id, uri ORDER BY added_at DESC) = 1
       )
       WHERE NOT IFNULL(removed, FALSE)
       GROUP BY advance_id
     )
     SELECT a.advance_id, a.employee, a.amount_cents, CAST(a.paid_on AS STRING) AS paid_on,
       a.method, a.note, IFNULL(f.attachments, []) AS attachments, a.created_by,
       CAST(DATE(a.first_at, 'America/Chicago') AS STRING) AS recorded_on,
       CAST(l.period_start AS STRING) AS payroll_period_start,
       CASE
         WHEN s.goal_cents = t.total_cents AND s.status IN ('applied', 'current') THEN 'in_adp'
         WHEN s.goal_cents = t.total_cents THEN 'failed'
         ELSE 'next_draft'
       END AS adp_status,
       IF(s.status = 'current' AND s.goal_cents = t.total_cents, s.adp_balance_cents, NULL)
         AS adp_balance_cents,
       l.advance_id IS NOT NULL AS locked
     FROM a
     JOIN t USING (employee)
     LEFT JOIN s USING (employee)
     LEFT JOIN f USING (advance_id)
     LEFT JOIN locked l USING (advance_id)
     ORDER BY a.paid_on DESC, a.first_at DESC`,
    { store },
  );
}

export async function employeeAdvance(
  store: string,
  advanceId: string,
): Promise<EmployeeAdvanceRow | null> {
  return (await employeeAdvances(store)).find((a) => a.advance_id === advanceId) ?? null;
}

// ── Plaid Accounting (Issue #158, migration 037) ──────────────────────────

export interface PlaidItemRow {
  store: string;
  item_id: string;
  institution_name: string | null;
  cursor: string | null;
  linked_at: string | null;
  linked_by: string | null;
  last_synced_at: string | null;
}

export function plaidItems(store: string): Promise<PlaidItemRow[]> {
  return q<PlaidItemRow>(
    `SELECT store, item_id, institution_name, cursor, linked_at, linked_by, last_synced_at
     FROM ${fq("plaid_items")} WHERE store=@store
     ORDER BY linked_at DESC`,
    { store },
  );
}

export interface PlaidAccountRow {
  account_id: string;
  mask: string | null;
  type: string | null;
}

export function plaidAccountsForItem(itemId: string): Promise<PlaidAccountRow[]> {
  return q<PlaidAccountRow>(
    `SELECT account_id, mask, type FROM ${fq("plaid_accounts")} WHERE item_id=@item_id`,
    { item_id: itemId },
  );
}

/** Rows needed to auto-flag checking↔own-card transfers after sync. */
export function plaidTxnHintsForItem(itemId: string): Promise<
  {
    transaction_id: string;
    account_id: string | null;
    name: string | null;
    merchant_name: string | null;
    amount: number;
    date: string;
    pfc_primary: string | null;
    pfc_detailed: string | null;
    is_internal: boolean | null;
  }[]
> {
  return q(
    `SELECT
       transaction_id, account_id, name, merchant_name, amount,
       CAST(date AS STRING) AS date, pfc_primary, pfc_detailed,
       IFNULL(is_internal, FALSE) AS is_internal
     FROM ${fq("plaid_transactions")}
     WHERE item_id=@item_id`,
    { item_id: itemId },
  );
}

export interface PlaidTransactionRow {
  transaction_id: string;
  date: string;
  name: string | null;
  merchant_name: string | null;
  amount: number;
  pending: boolean | null;
  pfc_primary: string | null;
  pfc_detailed: string | null;
  account_id: string | null;
  account_name: string | null;
  account_mask: string | null;
  account_type: string | null;
  payment_channel: string | null;
  counterparty_name: string | null;
  is_internal: boolean | null;
  category_id: string | null;
  subcategory_id: string | null;
  rule_id: string | null;
  override_category_id: string | null;
  override_subcategory_id: string | null;
  category_label: string | null;
  subcategory_label: string | null;
  category_definition: string | null;
  rule_pattern: string | null;
  rule_operator: string | null;
  rule_priority: number | null;
}

export function plaidTransactions(win: DateWindow, store?: StoreId): Promise<PlaidTransactionRow[]> {
  return read<PlaidTransactionRow>(
    store,
    `SELECT
       t.transaction_id,
       t.date,
       t.name,
       t.merchant_name,
       t.amount,
       t.pending,
       t.pfc_primary,
       t.pfc_detailed,
       t.account_id,
       a.name AS account_name,
       a.mask AS account_mask,
       a.type AS account_type,
       JSON_VALUE(t.raw_json, '$.payment_channel') AS payment_channel,
       JSON_VALUE(t.raw_json, '$.counterparties[0].name') AS counterparty_name,
       IFNULL(t.is_internal, FALSE) AS is_internal,
       t.category_id,
       t.subcategory_id,
       t.rule_id,
       t.override_category_id,
       t.override_subcategory_id,
       COALESCE(oc.label, c.label) AS category_label,
       COALESCE(os.label, s.label) AS subcategory_label,
       COALESCE(oc.definition, c.definition) AS category_definition,
       r.match_pattern AS rule_pattern,
       r.match_operator AS rule_operator,
       r.priority AS rule_priority
     FROM ${fq("plaid_transactions")} t
     LEFT JOIN ${fq("plaid_accounts")} a ON a.account_id = t.account_id
     LEFT JOIN ${fq("plaid_taxonomy_nodes")} c ON c.id = t.category_id
     LEFT JOIN ${fq("plaid_taxonomy_nodes")} s ON s.id = t.subcategory_id
     LEFT JOIN ${fq("plaid_taxonomy_nodes")} oc ON oc.id = t.override_category_id
     LEFT JOIN ${fq("plaid_taxonomy_nodes")} os ON os.id = t.override_subcategory_id
     LEFT JOIN ${fq("plaid_category_rules")} r ON r.id = t.rule_id
     WHERE t.date BETWEEN @start AND @end
     QUALIFY ROW_NUMBER() OVER (
       PARTITION BY t.transaction_id
       ORDER BY t.updated_at DESC NULLS LAST
     ) = 1
     ORDER BY t.date DESC, t.transaction_id
     LIMIT 5000`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export interface PlaidSpendCategoryRow {
  pfc_primary: string;
  category_label?: string;
  category_id?: string | null;
  category_slug?: string | null;
  spend: number;
  txn_count: number;
}

export function plaidSpendByCategory(win: DateWindow): Promise<PlaidSpendCategoryRow[]> {
  return q<PlaidSpendCategoryRow>(
    `SELECT
       COALESCE(category_label, pfc_primary, 'Uncategorized') AS pfc_primary,
       COALESCE(category_label, pfc_primary, 'Uncategorized') AS category_label,
       category_id,
       category_slug,
       SUM(spend) AS spend,
       SUM(txn_count) AS txn_count
     FROM ${fq("vw_plaid_spend_by_category_daily")}
     WHERE date BETWEEN @start AND @end
     GROUP BY 1, 2, 3, 4
     ORDER BY spend DESC`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  );
}

export function plaidMoneyInTotal(win: DateWindow): Promise<number> {
  return q<{ money_in: number }>(
    `SELECT COALESCE(SUM(money_in), 0) AS money_in
     FROM ${fq("vw_plaid_money_in_daily")}
     WHERE date BETWEEN @start AND @end`,
    { start: dateParam(win.start), end: dateParam(win.end) },
  ).then((rows) => Number(rows[0]?.money_in ?? 0));
}

export interface TaxonomyNodeRow {
  id: string;
  parent_id: string | null;
  slug: string;
  label: string;
  definition: string | null;
  enabled: boolean | null;
  sort_order: number | null;
  exclude_from_accounting: boolean | null;
}

export function plaidTaxonomyNodes(store?: StoreId): Promise<TaxonomyNodeRow[]> {
  return read<TaxonomyNodeRow>(
    store,
    `SELECT id, parent_id, slug, label, definition, enabled, sort_order,
            exclude_from_accounting
     FROM ${fq("plaid_taxonomy_nodes")}
     WHERE IFNULL(enabled, TRUE) IS TRUE
     ORDER BY sort_order, label`,
  );
}

export interface CategoryRuleRow {
  id: string;
  priority: number;
  match_field: string;
  match_operator: string;
  match_pattern: string;
  amount_sign: string | null;
  account_mask: string | null;
  from_mask: string | null;
  to_mask: string | null;
  category_id: string;
  subcategory_id: string | null;
  confidence: string | null;
  enabled: boolean | null;
  notes: string | null;
}

export function plaidCategoryRules(): Promise<CategoryRuleRow[]> {
  return q<CategoryRuleRow>(
    `SELECT id, priority, match_field, match_operator, match_pattern,
            amount_sign, account_mask, from_mask, to_mask,
            category_id, subcategory_id, confidence, enabled, notes
     FROM ${fq("plaid_category_rules")}
     ORDER BY priority, id`,
  );
}

// ── Automations (Issue #216) ───────────────────────────────────────────

export interface AutomationRow {
  store: string;
  automation_id: string;
  enabled: boolean;
  days_of_week: string;
  hour_local: number;
  minute_local: number;
  timezone: string;
  destination: string;
  channel_id: string | null;
  dm_user_id: string | null;
  workspace_id: string;
  template: string;
  /** Migration 088; only the unavailability reminder uses it. */
  followup_template?: string | null;
  /** Migration 094; only the unavailability reminder uses it. */
  lead_weeks?: number | null;
  updated_at: string | null;
  updated_by: string | null;
}

export async function getAutomation(
  store: string,
  automationId: string,
): Promise<AutomationRow | null> {
  const rows = await q<AutomationRow>(
    `SELECT * FROM ${fq("automations")}
     WHERE store = @store AND automation_id = @id
     LIMIT 1`,
    { store, id: automationId },
  );
  return rows[0] ?? null;
}

export async function listAutomations(store: string): Promise<AutomationRow[]> {
  return q<AutomationRow>(
    `SELECT * FROM ${fq("automations")} WHERE store = @store ORDER BY automation_id`,
    { store },
  );
}

export interface AutomationPostRow {
  store: string;
  automation_id: string;
  post_date_ct: string;
  posted_at: string;
  destination: string;
  channel_id: string | null;
  message_id: string | null;
  content: string | null;
  dry_run: boolean;
  trigger: string;
  updated_by: string | null;
}

export function listAutomationPosts(
  store: string,
  automationId: string,
  limit = 50,
): Promise<AutomationPostRow[]> {
  return q<AutomationPostRow>(
    `SELECT store, automation_id,
       CAST(post_date_ct AS STRING) AS post_date_ct,
       CAST(posted_at AS STRING) AS posted_at,
       destination, channel_id, message_id, content, dry_run, trigger, updated_by
     FROM ${fq("automation_posts")}
     WHERE store = @store AND automation_id = @id AND dry_run = FALSE
     ORDER BY posted_at DESC
     LIMIT @limit`,
    { store, id: automationId, limit },
  );
}

export interface ReviewBonusLeaderboardRow {
  employee: string;
  total_bonus: number;
  period_start: string;
  period_end: string;
}

export interface ReviewBonusOpenMeta {
  period_start: string;
  period_end: string;
  materialized_at_utc: string | null;
}

/** Most-recent open pay period bounds + last rollup time (Team Pulse freshness). */
export async function openReviewBonusMeta(): Promise<ReviewBonusOpenMeta | null> {
  const rows = await q<ReviewBonusOpenMeta>(
    `WITH open_periods AS (
       SELECT period_start, period_end
       FROM ${fq("model_review_bonus_period")}
       WHERE is_open = TRUE
         -- the flag is only refreshed when reviews are processed
         AND period_end >= CURRENT_DATE('America/Chicago')
       ORDER BY period_start DESC
       LIMIT 1
     )
     SELECT CAST(m.period_start AS STRING) AS period_start,
       CAST(m.period_end AS STRING) AS period_end,
       CAST(MAX(m.materialized_at_utc) AS STRING) AS materialized_at_utc
     FROM ${fq("model_review_bonus_period")} m
     JOIN open_periods o
       ON m.period_start = o.period_start AND m.period_end = o.period_end
     WHERE m.is_open = TRUE
     GROUP BY m.period_start, m.period_end`,
  );
  return rows[0] ?? null;
}

/** Most-recent open pay period review-bonus rows. */
export async function openReviewBonusLeaderboard(): Promise<ReviewBonusLeaderboardRow[]> {
  return q<ReviewBonusLeaderboardRow>(
    `WITH open_periods AS (
       SELECT period_start, period_end
       FROM ${fq("model_review_bonus_period")}
       WHERE is_open = TRUE
         -- the flag is only refreshed when reviews are processed
         AND period_end >= CURRENT_DATE('America/Chicago')
       ORDER BY period_start DESC
       LIMIT 1
     )
     SELECT m.employee, m.total_bonus,
       CAST(m.period_start AS STRING) AS period_start,
       CAST(m.period_end AS STRING) AS period_end
     FROM ${fq("model_review_bonus_period")} m
     JOIN open_periods o
       ON m.period_start = o.period_start AND m.period_end = o.period_end
     WHERE m.is_open = TRUE
     ORDER BY m.total_bonus DESC, m.employee`,
  );
}

/** Review-bonus rows for an explicit biweek (manual Team pulse Preview/Post). */
export async function reviewBonusLeaderboardForPeriod(
  periodStart: string,
): Promise<ReviewBonusLeaderboardRow[]> {
  return q<ReviewBonusLeaderboardRow>(
    `SELECT m.employee, m.total_bonus,
       CAST(m.period_start AS STRING) AS period_start,
       CAST(m.period_end AS STRING) AS period_end
     FROM ${fq("model_review_bonus_period")} m
     WHERE m.period_start = @start
     ORDER BY m.total_bonus DESC, m.employee`,
    { start: dateParam(periodStart) },
  );
}

/** Rollup meta for an explicit biweek (manual Team pulse freshness line). */
export async function reviewBonusMetaForPeriod(
  periodStart: string,
): Promise<ReviewBonusOpenMeta | null> {
  const rows = await q<ReviewBonusOpenMeta>(
    `SELECT CAST(m.period_start AS STRING) AS period_start,
       CAST(m.period_end AS STRING) AS period_end,
       CAST(MAX(m.materialized_at_utc) AS STRING) AS materialized_at_utc
     FROM ${fq("model_review_bonus_period")} m
     WHERE m.period_start = @start
     GROUP BY m.period_start, m.period_end`,
    { start: dateParam(periodStart) },
  );
  return rows[0] ?? null;
}

// ── Cash flow forecast (Issue #600) — append-only tables, latest row per id / key wins ──

export interface CashEstimateRow {
  id: string;
  store: string;
  date: string;
  amount_cents: number;
  category_id: string;
  subcategory_id: string | null;
  name: string;
  note: string | null;
}

export function cashEstimates(): Promise<CashEstimateRow[]> {
  return q<CashEstimateRow>(
    `SELECT id, store, CAST(date AS STRING) AS date, amount_cents, category_id, subcategory_id, name, note
     FROM ${fq("cashflow_estimates")}
     QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY recorded_at DESC) = 1 AND status = 'active'
     ORDER BY date, id`,
  );
}

export interface CashRuleRow {
  id: string;
  store: string;
  name: string;
  category_id: string;
  subcategory_id: string | null;
  counterparty: string | null;
  amount_cents: number;
  every_months: number;
  day_of_month: number;
  start_date: string | null;
  end_date: string | null;
  enabled: boolean;
}

export function cashRules(): Promise<CashRuleRow[]> {
  return q<CashRuleRow>(
    `SELECT id, store, name, category_id, subcategory_id, counterparty, amount_cents, every_months,
       day_of_month, CAST(start_date AS STRING) AS start_date, CAST(end_date AS STRING) AS end_date, enabled
     FROM ${fq("cashflow_rules")}
     QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY recorded_at DESC) = 1
     ORDER BY store, name`,
  );
}

export function cashSettingRows(): Promise<{ key: string; value: string }[]> {
  return q<{ key: string; value: string }>(
    `SELECT key, value FROM ${fq("cashflow_settings")}
     QUALIFY ROW_NUMBER() OVER (PARTITION BY key ORDER BY recorded_at DESC) = 1`,
  );
}

export interface CashSnapshotRow {
  snapshot_date: string;
  store: string;
  month: string;
  money_in: number;
  money_out: number;
  cash_flow: number;
  low: number;
  high: number;
}

/** The forecast each closed month had on the last snapshot before it began. */
export function cashSnapshotsForClosedMonths(store: string): Promise<CashSnapshotRow[]> {
  return q<CashSnapshotRow>(
    `SELECT CAST(snapshot_date AS STRING) AS snapshot_date, store, month, money_in, money_out, cash_flow, low, high
     FROM ${fq("cashflow_forecast_snapshots")}
     WHERE store = @store
       AND snapshot_date < PARSE_DATE('%Y-%m', month)
       AND PARSE_DATE('%Y-%m', month) < DATE_TRUNC(CURRENT_DATE('America/Chicago'), MONTH)
     QUALIFY ROW_NUMBER() OVER (PARTITION BY month ORDER BY snapshot_date DESC, recorded_at DESC) = 1
     ORDER BY month`,
    { store },
  );
}
