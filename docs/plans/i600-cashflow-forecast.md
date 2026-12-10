# Monthly cash flow forecast on /accounting — Milestone 3 of Issue #593

Issue #600 · Branch `feat/cashflow-forecast` · bot account `jarvis-agent-bot328` · one branch = one coherent change · never self-merge · reply to every review comment · babysit after `gh pr create --base main` · push with `--no-verify` after `scripts/verify.py --full` passes locally.

Consulted: `CONTRIBUTING.md` (dev loop, evidence tiers), `docs/WORKFLOW.md`, `docs/contributing/ui-polish.md` (D1, D2, D4, D6, D7, D9), `.cursor/rules/user-preferences.mdc` (#27, #29, #31, #34, #37), `docs/plans/i599-texas-tub-pool.md`, `apps/operator-console/app/accounting/page.tsx:34` (`AccountingPage`, row mapping L142–200), `apps/operator-console/components/accounting/AccountingLedger.tsx:103` (`cashFlowByGrain`), `:576` (Transactions columns), `:810` (Transactions card + `AccountingRulesDrawer`), `apps/operator-console/components/charts/BarChartCard.tsx:179` (hatch `<pattern>`), `apps/operator-console/components/charts/LineChartCard.tsx:26` (`Series.pattern`), `apps/operator-console/lib/labor/demand-trend.ts:29` (`trendFactor`), `:52` (`forecastWeek`), `:75` (`weekCap`), `apps/operator-console/lib/bq/queries.ts:2449` (`laborTrendDays`), `:3241` (`plaidTransactions`), `apps/operator-console/lib/labor/schedule-rules-store.ts` (`scheduleRulesHistory` → `laborCapPct`, `trendWeights`), `apps/operator-console/lib/inventory/texasPool.ts:146` (`hqSchedule`), `:176` (`texasPool`), `apps/operator-console/lib/config/stores.ts:19` (`REGION_SCOPES`), `apps/operator-console/lib/bq/client.ts:76` (`qStore`), `scripts/check_append_only_history.py:21`.

## Jam + evidence contract (approved 2026-12-09 23:08 ET)

Metric = **monthly operating cash flow** (business money in − business money out; owner money and transfers stay excluded, as today), per store (Austin, Houston) and Texas (both). Past months follow the page filters; the next 6 months are hatched with a confidence band. Estimates are rows in the existing Transactions table (Estimate column, certainty, same categories), editable / deletable / addable, plus estimate rules in the Rules drawer. Sales and labor come from the Labor page's own functions. HQ frozen orders: dates from the Texas reorder rule (key flavors = those making up the top 80% of combined use), payments split 75/25 Austin/Houston (Accounting setting), due 7 business days after invoice unless an installment plan is entered. Dry goods every 3 months at the November amounts ($3,920 Austin / $5,806 Houston). Houston → Austin runs $600 each.

- E3.1 Month grain: actuals per filters + 6 hatched months with band, both charts, Austin / Houston / Texas.
- E3.2 Transactions table: estimate rows (Estimate column, certainty, categories) incl. the 4 remaining installments (Austin $6,578 + $3,920, Houston $2,520 + $5,806, ~Jan 9 / ~Feb 9) and the $345.20 admin fees.
- E3.3 Edit / delete / add an estimate and add a rule: bars change, rows read back from BQ (real UI submits).
- E3.4 Confirming an item on "What would narrow this" shrinks the band by the amount shown.
- E3.5 Split 75/25 → 70/30 moves cost between stores; Texas total unchanged.
- E3.6 Texas HQ dates come from the key flavors (list shown); a pinned date overrides.
- E3.7 One month's forecast sales and labor match the Labor page's for the same weeks.
- E3.8 Moving a lever changes monthly cash flow by the amount the levers table states.
- E3.9 Sales tax, deposit lag and payroll dates land in the right month for one past month vs bank actuals.
- E3.10 Nightly forecast snapshot saved and read back.

Evidence tier: sandbox-e2e

## Invariants

- Actual rows, categories, rules and the Accounting totals for past months are unchanged; estimates never write to `plaid_transactions`.
- Estimate and rule tables are append-only (preference #31): an edit or delete is a new row; latest per id wins. Registered in `scripts/check_append_only_history.py`.
- Split, payment terms, dry-goods cadence and run cost are runtime settings (preference #29), edited in the console.
- Money in integer cents in storage (`amount_cents INT64`); "today" in America/Chicago; ADP untouched; sandbox isolation unchanged (`BHAGA_BQ_DATASET`).
- One forecast function (D2): the Accounting charts, estimate rows, band, levers and nightly snapshot all call `cashflowForecast`.

## Feature flag

No flag. Can it silently produce wrong numbers? Estimates are drawn hatched and tagged Estimate; they never mix into actual totals or any table the nightly, payroll or inventory read. Writes sit behind `FEATURES.writePlaid` and the existing `accounting` section grant.

## Forecast model (`apps/operator-console/lib/cashflow/forecast.ts`, pure)

```ts
export type Certainty = "committed" | "recurring" | "modeled";
export interface CashLine {           // one estimate row
  id: string; store: StoreId; date: string; month: string;
  amount: number;                     // signed dollars, + = money in
  sd: number;                         // dollars, 0 for committed
  categoryId: string; subcategoryId: string | null; name: string;
  certainty: Certainty; source: "estimate" | "rule" | "detected" | "sales" | "labor" | "cogs" | "hq" | "dry_goods" | "runs" | "irregular";
  ruleId?: string; estimateId?: string; narrow?: string;   // action that removes this line's width
}
export interface ForecastInput {
  store: StoreId; today: string; months: number;            // 6
  history: HistoryTxn[];                                     // business-only rows, last 6 full months
  trendDays: TrendDay[]; staffing: { laborCapPct: number | null; trendWeights: number[] | null };
  estimates: CashEstimate[]; rules: CashRule[]; settings: CashSettings;
  hq: { date: string; tubsByItem: Record<string, number>; priceCentsByItem: Record<string, number> }[];
  runsPerMonth: number; levers?: Levers;
}
export function cashflowForecast(input: ForecastInput): { lines: CashLine[]; months: MonthBand[] };
export interface MonthBand { month: string; moneyIn: number; moneyOut: number; cashFlow: number; low: number; high: number }
```

Line sources, each month k = 1..6:
1. **Committed** — `cashflow_estimates` rows (installments, one-offs) and enabled `cashflow_rules` (fixed amount, cadence monthly / every N months, day of month, start / end). sd 0.
2. **Recurring (detected)** — per (subcategory, counterparty) seen in ≥ 2 of the last 3 full months and not covered by a rule: mean amount, sd = stdev over those months, day = median day. Suggested in the Rules drawer; "Confirm" turns it into a rule (committed).
3. **Sales** — daily net sales = `forecastWeek` weekday averages × `trendFactor(trendDays, today, trendWeights)` (Labor page), × lever orders/day ratio. Each revenue subcategory (Square / Uber / DoorDash / ClassPass) = sales × its trailing 3-month deposits ÷ net sales ratio, landing `deposit_lag_days` (1) later. sd = monthly ratio stdev × amount, widened √k.
4. **Labor** — labor cost per day = `laborCapPct` × sales when set (the Labor page's cap), else `costPerHour` × trailing hours per day. Payroll cash lands on ADP pay dates (every 14 days from the last `payroll_labor__adp_wage_pay` date): wages = 14 days of labor cost × trailing bank-wages ÷ labor-cost ratio; taxes / fees / 401k each by their own trailing ratio to wages.
5. **COGS** — inventory subcategories except `hq_frozen_tubs` / `hq_dry_goods`: trailing 3-month share of sales.
6. **HQ frozen** — Texas reorder-rule deliveries in the horizon (stage 2): tubs × latest pool `unit_price_cents`, invoiced on delivery, store share from `hq_split_austin_pct` (75), due `hq_terms_business_days` (7) later. Recorded installments for a delivery replace this line.
7. **Dry goods** — every `dry_goods_every_months` (3) from the last HQ dry-goods payment, `dry_goods_cents_<store>`.
8. **Runs** — `runsPerMonth` × `run_cost_cents` (60000) on Austin (`houston_austin_runs`).
9. **Irregular** — everything else not matched above: trailing 3-month mean per category, sd = stdev (modeled).

Band per month = cashFlow ± 1.645 × √Σ sd² (90%). "What would narrow this" = lines sorted by sd², with `narrow` text (e.g. "Confirm rent amount", "Houston: 10 days of sales history — set expected orders/day").

Levers (page state, not saved): orders a day per store and month, average order, staff hours a week, split %, dry-goods cadence, payment terms. Levers table = Δ average monthly cash flow for a fixed nudge each (+10% orders, +$1 average order, −10 staff hours, …), computed by re-running `cashflowForecast`. HQ deliveries are re-planned from the pool (`hqPlan`) at the levers' orders a day. Ranges: the ± 5% target is on money in and money out at the forecast's orders a day (`inHalf` / `outHalf`); a sales miss is reported on its own (`volumeHalf`) and only netted in cash flow's dollar range. Deposits per channel (in-store / DoorDash / Uber Eats, `squareChannelDays`): channel share of sales (last 4 weeks) × deposits per channel sales dollar, with tax, tips and Square fees in the basis.

Texas = Austin lines + Houston lines (split only moves HQ / dry-goods cost between them).

## Milestone 1 — Storage + settings (Sonnet)

1. `core/migrations/107_cashflow.sql`:

```sql
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga`.cashflow_estimates (
  id STRING NOT NULL, store STRING NOT NULL, date DATE NOT NULL, amount_cents INT64 NOT NULL,
  category_id STRING NOT NULL, subcategory_id STRING, name STRING NOT NULL, note STRING,
  status STRING NOT NULL,              -- active | deleted
  recorded_by STRING, recorded_at TIMESTAMP NOT NULL);
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga`.cashflow_rules (
  id STRING NOT NULL, store STRING NOT NULL, name STRING NOT NULL,
  category_id STRING NOT NULL, subcategory_id STRING, counterparty STRING,
  amount_cents INT64 NOT NULL, every_months INT64 NOT NULL, day_of_month INT64 NOT NULL,
  start_date DATE, end_date DATE, enabled BOOL NOT NULL,
  recorded_by STRING, recorded_at TIMESTAMP NOT NULL);
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga`.cashflow_settings (
  key STRING NOT NULL, value STRING NOT NULL, recorded_by STRING, recorded_at TIMESTAMP NOT NULL);
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga`.cashflow_forecast_snapshots (
  snapshot_date DATE NOT NULL, store STRING NOT NULL, month STRING NOT NULL,
  money_in FLOAT64, money_out FLOAT64, cash_flow FLOAT64, low FLOAT64, high FLOAT64,
  recorded_at TIMESTAMP NOT NULL);
```
   Shared across stores via the backtick pin (as 103); `"cashflow_"` in `SHARED_TABLE_PREFIXES` (`lib/bq/bigquery.ts:16`); the three history tables in `scripts/check_append_only_history.py`.
2. Seed rows (`scripts/seed_cashflow_600.py`, run once post-migration, idempotent by id): the 4 installments (dates 2027-01-09 / 2027-02-09), admin-fee rules (34520, monthly, day 9, both stores), settings defaults.
3. `lib/bq/queries.ts`: `cashEstimates()`, `cashRules()`, `cashSettingRows()`, `cashHistory(store, start, end)` (business-only via `excludedFromAccountingRollup`, through `qStore`); `lib/bq/writes.ts`: `saveCashEstimate`, `saveCashRule`, `setCashSetting`, `writeForecastSnapshot`.

Verify: `python3 scripts/check_append_only_history.py && cd apps/operator-console && npx tsc --noEmit -p .` — pass: gate lists the three tables, no type errors.

## Milestone 2 — Texas reorder rule (Sonnet)

`lib/inventory/texasPool.ts`: `keyItems(rows)` = items by use desc until cumulative use ≥ 80%. `hqSchedule` replaced: from today's pool, the next delivery lands the first day a key flavor would drop below `safetyDays` of cover (never sooner than `leadDays` from today); each estimate fills the walk-in (Houston capacity + Austin's on hand), water-filled to even days of cover; each base's use at both stores is its tubs per order (Austin's first count − last count + recorded runs over 28 days ÷ Austin's orders; `austinFlavorFlow`) × each store's orders a day, so orders are the lever (Houston's walk-in is counted in whole tubs); recorded / registered dates and pins still win; `horizonDays` (default 180) lets the forecast take every delivery in 6 months. `TexasPoolSection` lists the key flavors in the HQ caption; `PoolSettingsSheet` field relabelled "Each HQ order covers (weeks)".

Verify: `cd apps/operator-console && npx vitest run __tests__/texas-pool.test.ts` — pass: new tests (key flavors at 80%, next date from the lowest key flavor, registered date overrides, horizon fills 6 months).

## Milestone 3 — Forecast on /accounting (Opus for model, Sonnet for UI; UI polish bar)

1. `lib/cashflow/forecast.ts` + `__tests__/cashflow-forecast.test.ts` (sources 1–9, band, levers, Texas sum, split invariance).
2. `lib/cashflow/loadForecast.ts` — loads history (6 full months), `laborTrendDays`, `scheduleRulesHistory` latest staffing, estimates / rules / settings, Texas pool (`loadTexasPool({ horizonDays: 180 })`), runs per month (Austin freezer capacity ÷ Austin use).
3. `REGION_SCOPES.texas.pages` += `"/accounting"`; Texas loads both stores via `qStore`.
4. `AccountingLedger`: at Month grain, future months appended to cash-flow and spend charts as `pattern: "hatch"` series + band (`BarChartCard` gains optional `band: { low, high }` per row → Recharts `ErrorBar`); four stat cards (next 6 months: average, weakest, strongest, month-to-month spread) in the existing `StatGrid`; estimate rows merged into the Transactions `DataTable` with `Estimate` (Actual / Estimate), `Certainty` columns, muted row highlight; row click → existing explain Sheet with Edit / Delete for estimate rows; "Add estimate" next to Rules; `AccountingRulesDrawer` gains "Estimate rules" (list, add, edit, enable, detected suggestions with Confirm); a "Forecast" card with Levers (sliders) + levers table + "What would narrow this".
5. `app/accounting/actions.ts`: `saveCashEstimateAction`, `deleteCashEstimateAction`, `saveCashRuleAction`, `setCashSettingsAction` → `lib/actions/registry.ts` (`accounting:forecast`).
6. Touch: controls `min-h-11` on phone, table scrolls sideways with Date pinned.

Verify: `cd apps/operator-console && npx vitest run && npx tsc --noEmit -p . && npx eslint components/accounting app/accounting lib/cashflow` — pass: all green, no new lint errors.

## Milestone 4 — Nightly snapshot + track record (Sonnet)

`app/api/internal/cashflow-snapshot/route.ts` (POST, bearer `CONSOLE_INTERNAL_TOKEN` from Secret Manager) runs `cashflowForecast` for each store and writes `cashflow_forecast_snapshots`; Cloud Scheduler `cashflow-snapshot` daily 23:55 America/Chicago (`deploy.yml`). The Forecast card shows forecast vs actual for closed months and whether the actual landed in the band.

Verify: `curl -X POST -H "Authorization: Bearer $T" $URL/api/internal/cashflow-snapshot` then `bq query "SELECT * FROM jarvis-bhaga-prod.bhaga.cashflow_forecast_snapshots ORDER BY recorded_at DESC LIMIT 14"` — pass: 7 rows per store for today.

## Evidence per scenario (PR §4)

| # | Scenario | Evidence |
|---|---|---|
| E3.1 | Happy path: chart | localhost screenshots (desktop + phone) Austin, Houston, Texas at Month grain |
| E3.2 | Estimate rows | Transactions filtered to Estimate: 4 installments + admin fees on the right months |
| E3.3 | Edit / delete / add / rule | real UI submits; BQ rows (append-only, latest wins); bar change |
| E3.4 | Narrow the band | before/after band width for one confirmed line |
| E3.5 | Split | 75/25 vs 70/30 per-store and Texas totals |
| E3.6 | Reorder rule | Texas Inventory HQ dates + key flavors; pinned date override |
| E3.7 | Labor parity | forecast sales / labor for a month vs Labor page week numbers |
| E3.8 | Levers | lever move Δ vs levers table |
| E3.9 | Timing backtest (recovery / legacy) | November forecast from Oct 31 data vs actual by category; payroll pay-date count; sales-tax month |
| E3.10 | Snapshot | route call + BQ read-back |

Live demo to the operator (screenshots in chat) before `gh pr create`.

## Docs lock-step

`RUNBOOK.md` (Accounting forecast + snapshot scheduler), `docs/operator-console/ARCHITECTURE.md` (cashflow tables, forecast module), `agents/bhaga/scripts/README.md` (migration 107), `PROGRESS.md` (dated entry), then `python3 scripts/check_doc_freshness.py`.

## Model routing

Forecast model and review on Opus in this chat; storage, UI wiring and snapshot route Sonnet-class. One chat for this PR.
