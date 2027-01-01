# BHAGA Scripts

Agent-specific orchestration for the BHAGA nightly pipeline. Reusable logic lives in `skills/`
(`square_tips`, `adp_run_automation`, `tip_pool_allocation`, `tip_ledger_writer`, `slack`,
`bhaga_config`); these scripts are the glue that wires those skills together and run **in the cloud**
as a Cloud Run Job.

> **Operate the live system from [`RUNBOOK.md`](../../../RUNBOOK.md).** Behavioral invariants are in
> [`.cursor/rules/bhaga.mdc`](../../../.cursor/rules/bhaga.mdc). What the data *means* (orders, items,
> labor, hourly vs full-time, KDS, tips, reviews, every metric) is in the domain data dictionary
> [`../knowledge-base/DOMAIN.md`](../knowledge-base/DOMAIN.md). This file is the **code map** + the
> guide for **extending the data model**.

---

## The nightly pipeline (what `daily_refresh.py` does)

Entry point for the Cloud Run Job is `daily_refresh.py` (via `daily_refresh_wrapper.py`). Order:

1. **BQ coverage gap resolver**: query `bhaga.square_transactions` via `bq_coverage.missing_ranges`
   to find which business days are absent → set `gap_start = earliest_missing_day`. If BQ is
   unavailable, falls back to reading `data_window_end` from the Model sheet config tab. This replaces
   the old sheet-based `_read_data_window_end_from_sheet` / `compute_gap_window` as the primary path.
2. **Ingest Square** transactions, item sales, and KDS via Square OAuth REST API
   (`skills/square_api/ingest.py` + `skills/square_api/kds_reporting.py`) — no browser, no
   CSV files, no OTP. Data flows: Square API → in-memory rows → `map_square_*` → BQ.
3. **Scrape ADP** timecards / earnings / **team schedule** for overlapping pay periods
   (`skills/adp_run_automation/`). Timecard nightly mode enumerates Pay Period options and
   picks the single period covering `target_date` (profile-anchor fallback; Select All last,
   180s download timeout). 2FA, if challenged, goes through the **OTP gate** (see below).
   The schedule scrape (forward scheduled hours, current + next week) is **best-effort** — a
   failure is non-fatal to the nightly run (see `daily_refresh._adp_bundle_then_raise`).
4. **Load ADP → BigQuery (primary)** (`backfill_from_downloads.py --skip square`, requires
   `BHAGA_DATASTORE=bigquery`): maps ADP parse-output dicts through `map_*` functions and calls
   `load_rows` (MERGE upsert). Square data is written directly by step 2 (no download file). BQ is
   the **single source of truth**. `adp_earnings` has no unique key and loads via
   `core.datastore.replace_rows_scoped(scope_col="check_date")`. Schedule, liability and rates load
   in isolation: a failure there exits `EXIT_PARTIAL` (3) with `--result-json`, and `daily_refresh`
   alerts but still runs the model (Issue #338; `RUNBOOK.md` § load_raw_bigquery table isolation). Handles: `adp_shifts`, `adp_punches`, `adp_wage_rates`,
   (dual-source Issue #213/#251: Earnings Regular + nightly People→Payroll-info refresh via
   `skills/adp_run_automation/pay_info_backend.py`),
   `adp_earnings`, `adp_scheduled_daily` (per-day scheduled hours, parsed from `Schedule-*.json`
   Team Schedule footer), `adp_scheduled_shifts` (per-employee day shifts from the same JSON
   `employee_rows`; paid ADP **Approved Time Off / PERSONAL** cells count toward hours with
   `hour_kind` = `shift` | `pto` | `mixed` — Issue #218; console may Exclude PTO; each load purges
   every scraped date with a row plus every day the footer shows `0 Employees`, so removing the last
   person from a day clears it — Issue #427; a week BQ already holds from a newer read is skipped in
   every schedule table, `schedule_backend.drop_superseded_weeks`),
   `adp_open_shifts` (open / unassigned slots from the same JSON's `open_shift_cells`, one row per
   `(date, slot_index)`, purged per scraped `week_start` — Issue #342; `RUNBOOK.md` § ADP open shifts),
   `adp_timecard_gaps` (open punches / scheduled-no-punch days from the Timecards month view
   `TimecardGaps-*.json`, classified by `skills/bhaga_labor/punch_gaps.py`; purged per
   `pay_period_start`, or only for the captured employees on a partial read — Issue #356;
   `RUNBOOK.md` § Missing punches),
   `adp_payroll_liability` (employer tax from Payroll Liability report),
   via `schedule_backend.build_schedule_records` / `build_employee_schedule_records`). Square tables (`square_transactions`,
   `square_daily_rollup`, `square_item_lines`, `square_item_daily`, `square_kds_daily`,
   `square_kds_tickets`) are populated in step 2.
   If `load_raw_bigquery` fails, the `square_transactions.done` and `adp_reports.done` markers are
   **cleared** so the next retry re-runs fresh data (retry-skips-rescrape guarantee). Those are the
   names the markers are actually written under — until Issue #305 the clear loop used `square`/`adp`
   and therefore never fired once.
   An ADP load is **never** allowed to report success on an empty directory: with `--require-adp`
   (set only when the ADP pipeline succeeded in the same execution) a load that finds no ADP export
   exits 1 with a `BREADCRUMB adp_inputs_absent` line, rather than writing `load_raw_bigquery.done`
   over a no-op. Without the flag an empty ADP load stays a graceful skip (unanswered OTP).
   Each ADP export that parses writes a `source_load_receipts` row — the durable BQ proof the scrape
   gate consults (see step 3 below).
4b. **Render raw Sheets from BQ** (`render_raw_sheet_from_bq.py`, non-fatal): inverse-maps each BQ raw
   table row → Sheet-header dict and calls `write_raw_*` upsert functions. Preserves historical rows
   outside the `--since` window. Reviews tab rendered separately after `process_reviews`.
   **Contract: raw Sheets are projections of BQ — BQ is authoritative.**
6. **Materialize Model → BigQuery** (`materialize_model_bq` step): computes all model tabs from BQ
   raw data (shared `build_*` functions in `update_model_sheet.py`) and writes to `model_*` BQ tables.
   Includes post-build tip-pool conservation check.
   **Scope = the ingest window, never just the refresh date.** `daily_refresh` passes `--dates` from
   `ingested_dates(gap_start, refresh_date, extra_windows=…)`, which spans the whole gap the run
   ingested and is widened (never narrowed) by `--square-from/--square-to` and `--adp-from/--adp-to`.
   A scope narrower than the ingest leaves fresh raw data under stale model rows — silently, since
   every table still holds exactly one row per key (Issue #295). Widening is safe: computation is
   full-history regardless, so an unchanged day re-materializes to identical values.
7. **BQ-internal verify** (`verify_model_bq()`): queries model BQ tables directly (row counts +
   KDS column check + semantic tip/ADP/review checks; a NULL weekly/period late % counts only when
   that window had due tickets). Replaces Sheet-reading verify. No Sheet
   projection steps (deleted 2026-06-15 Sheets exit). **Recovery retrigger:** `_prepare_projection_recovery`
   clears `materialize_model_bq` marker when BQ raw is present and a prior run failed.
8. **Reviews** (`review_bonus.py`, step name `process_reviews`): take the Google reviews from Store Tasks and split each one's
   bonus among everyone clocked in when it was posted (`docs/google-reviews-source.md`). Skipped in the sandbox job, which has no token.
8b. **ADP payroll draft** (Issue #251, `BHAGA_ADP_PAYROLL_DRAFT=1` only): Monday 07:00 after a Sunday period-end, **headless** Start → fill NQCCTips/Bonus/Misc → Preview (leave draft). Never Approve. Writes `payroll_draft_runs` (Preview URL). Default env unset. Visible browser only with `BHAGA_ADP_HEADED=1`. A Preview that disagrees with the keyed totals (`preview_matches`, 0.5h / $1) is stored `ok` with `fail_count` = attempt, so `_refresh_stale_payroll_drafts` re-runs it (3-attempt cap); premium lines left on employees now owed no premium are emptied before the split (`_fold_back_unowed_rate2`). See `RUNBOOK.md` § out-of-date drafts.

9. **Inventory ingest** (`ingest_inventory.py`): read the closing counts entered in Store Tasks
   (`GET /internal/stores/<s>/closing-counts`), parse per-base quantities, and MERGE into
   `inventory_closing_daily`.
9b. **Plaid Accounting catch-up** (`_plaid_sync_linked_items`, Issue #220): best-effort
   `skills.plaid_api.sync.sync_item` for every linked Item. **Non-fatal**, no Firestore marker —
   webhook is primary; this drains missed updates on the existing `bhaga-nightly` cron (no dedicated
   Plaid scheduler). Manual Sync on `/accounting` remains the backfill path.
7. **Verify the rebuilt Model** — first **mechanically** (`assert_model_tabs_populated`: tabs non-empty,
   KDS joined), then **semantically** (`model_semantics.assert_model_semantics`: tip-pool conservation,
   a closed period's `adp_paid` reconciles **only when** a covering GCS Earnings export actually carries
   that period's "Credit Card Tips Owed" lines — i.e. payroll has run, the cadence-safe gate
   `update_model_sheet.period_has_cc_tip_actuals` — and credited review bonuses survived the rebuild). A
   just-closed/unpaid period legitimately shows `N/A` and is skipped, not failed. A semantic failure
   clears the `update_model_sheet`
   marker (so a rerun REBUILDS) **and trips the circuit breaker** (next §). A green run **auto-clears**
   the breaker. The `review_bonus` semantic grid queries `model_review_bonus_period` on column
   `total_bonus` (not the phantom `review_bonus_dollars`).
8. **Heartbeat** success/failure DM to the BHAGA Slack channel (`notify.py`).

**Pipeline halt circuit breaker** (`state_adapter.{get,set,clear}_pipeline_halt`): a semantic-verify
failure is a known-bad regression that would otherwise repeat every night, so it trips a GLOBAL
breaker (Firestore `<collection>/_pipeline_state`; local `~/.bhaga/state/pipeline_state.json`). While
tripped, a fresh `daily_refresh` refuses to run and exits `EXIT_HALTED` (=3, **distinct** from the
OTP-pending `return 0`) with a loud alert; an in-flight OTP READY resume and `--ignore-halt` /
`BHAGA_IGNORE_HALT` pass through, and a fully-healthy verified run auto-clears it. See `RUNBOOK.md` §13.

Per-step **idempotency markers** live in Firestore `runs/<YYYY-MM-DD>`
(`skills/bhaga_config/state_adapter.py`: `mark_step_done` / `step_already_done` / `clear_step`). A
re-run skips steps already marked done. To force a step, clear its marker — see `RUNBOOK.md` § Common
tasks. **Recovery:** when an OTP portal (Square/ADP) succeeds on a later run while downstream markers
are already done from a prior partial run, `daily_refresh._recover_stale_downstream_markers`
invalidates them (via `clear_step`, the sanctioned path) so they recompute on the fresh data. The set
(`_RECOVERY_DOWNSTREAM_STEPS`) is every step that carries portal data to the window, in pipeline order:
`load_raw_bigquery` → `materialize_model_bq` → `process_reviews` (post-Sheets-exit)

**Raw-vs-model reconciliation (2026-06-09 fix).** `_recover_stale_downstream_markers` only fires when a
portal scrape *succeeds this run*, so a pure retrigger (scrape skipped as "already covered") never
triggered recovery. The 6/9 concurrent-execution race wrote `model_daily` Jun 9 = $0 while
`square_daily_rollup` had $1,964.51 — every subsequent retrigger SKIPped the stale model marker and Grafana
showed empty panels. Two new layers catch this:

1. **State-driven detector (`_detect_and_clear_stale_model`)** — runs on *every* execution before Phase 2.
   Single BQ query joins `square_daily_rollup` (raw) and `model_daily` (materialized) over a 14-day
   lookback. If any date has rollup gross_sales > $1 but model = $0, it clears `_MODEL_RECOMPUTE_STEPS`
   (`materialize_model_bq`, post-Sheets-exit) so the model recomputes on the next phase. Best-effort: a BQ error logs a breadcrumb and returns
   `[]` — the run is never blocked.

   Auth note: uses `google.cloud.bigquery.Client()` with ADC directly (not `core.datastore.get_client`,
   which is gated on `BHAGA_DATASTORE=bigquery` — not set in the parent `daily_refresh` process).

2. **Value-level post-condition guard (`_assert_model_matches_raw_rollup`)** — runs after the model step,
   alongside the existing boundary-check (`_assert_data_advanced_post_condition`). If residual drift remains
   after recompute, it raises `RuntimeError` → `failure_alert` Slack DM → non-zero exit. Converts silent
   "$0-inside-window" into a loud failure on the same night.

**Browser-launch resilience:** all scrapes launch Chromium through
`skills/_browser_runtime/runtime.py::launch_persistent`, which retries the launch _setup_ (not the
scrape body, never an auth error) on transient `TargetClosedError` crashes, adds headless-only
container-stability flags, and exposes `browser_healthcheck()` (pre-flight smoke test before an OTP is
spent). Config: `BHAGA_BROWSER_LAUNCH_RETRIES` / `BHAGA_BROWSER_LAUNCH_BACKOFF_MS`. See RUNBOOK §13.

**Browser observability:** `runtime._capture_failure_evidence` uploads screenshot + DOM + meta to
`gs://<cache>/<date>/evidence/` on failure, and `runtime.trace_step(page, label)` captures the full
browser **after each login + item-sales action** to `gs://<cache>/<date>/trace/NN-<label>.png` so the
whole flow is reviewable frame-by-frame with zero reruns. Trace is best-effort/never-raises and off by
default; `BHAGA_TRACE_SCREENSHOTS=1` enables it (set automatically for sandbox runs, off for the prod
nightly). Both honor sandbox write-bucket isolation via `gcs_cache`.

---

## Script catalog

| Script | Role |
|---|---|
| `status.py` | **Run this first for any operational question about whether a run landed.** Read-only freshness checker across BigQuery (`data_window_end`, model_* + raw tables) and Grafana BI contract views (vw_*); the retired model-sheet tabs are not checked. Prints a compact table and exits nonzero if any layer is missing the date (alert/CI usable). Anti-drift: its declarative registry is kept in sync with `core/migrations/*.sql` by CI-enforced coupling in `scripts/check_doc_freshness.py` and by sync tests in `test_status.py`. `GRAFANA_VIEWS` registry includes `vw_kds_order_quality_by_source_daily` (migration 025, per-source P95 KDS time backing panel 51) and `vw_labor_weekly` (migration 002, per-employee weekly hours backing panel 38 — Weekly Shift Hours per Person). Migration 033's `recognition_bonuses` is intentionally NOT in `BQ_TARGETS` either — it's an operator-console-only write table (Payroll & People screen), has no `vw_*` Grafana view, and is read via the console's own typed queries, not this status doctor. Migration 030's `inventory_restock_schedule`/`inventory_restock_orders` are intentionally NOT in `BQ_TARGETS` — like `store_config`, they're operator-input tables with no freshness cadence (rows only appear once `/bhaga-cloud restock` is used). Migration 034's `vw_kds_per_item_min` is likewise intentionally NOT in `GRAFANA_VIEWS` — it's a console-only view (raw per-ticket KDS per-item minutes at full float precision, used by `apps/operator-console/`'s `orderQualityByGrain` to recompute weekly/monthly Order Quality percentiles from source rows) that Grafana's `dashboard.json` never references. Migration 035/036's `vw_inventory_base_runway` (Issues #156/#164) is also intentionally NOT in `GRAFANA_VIEWS` — Operator Console `/inventory` Base runway table only (burn-down days left; dual Restock/Stockout/Status 1+2 from Actuals-only dates; Risky when restock empty or stockout < restock); freshness of underlying `vw_inventory_order_assistant` + restock orders is already covered. Migration 037's `plaid_items` / `plaid_transactions` / `vw_plaid_spend_by_category_daily` (Issue #158) are likewise intentionally NOT in `BQ_TARGETS`/`GRAFANA_VIEWS` — Operator Console Accounting (+ `skills/plaid_api` sync) only; same console-only class as `recognition_bonuses`. Migrations 043 (`plaid_accounts` masks) and 044 (`plaid_transactions.is_internal` + view exclude for checking↔card transfers, Issue #168 Phase A) stay in that console-only class — no new `BQ_TARGETS`/`GRAFANA_VIEWS` entries. Migrations 045/046 (Issue #160: `plaid_taxonomy_nodes` / `plaid_category_rules` + effective-category rewrite of `vw_plaid_spend_by_category_daily`) likewise stay console-only — no new registry targets. Migration 041 adds `delivery_date` on `inventory_order_reco` and date-joins the existing slot/combined views — no new `BQ_TARGETS`/`GRAFANA_VIEWS` entries (freshness still via `refresh_date` on the 031/032 views already registered). Migration 042 prefers tub `raw_text` over box/case packaging when collapsing duplicate display-name fields in `vw_inventory_base_latest_daily` / `vw_inventory_order_assistant` (two Mango count fields) — same views, no new targets. Migration 048 (Issue #194) adds `inventory_usage_day_overrides` + `vw_inventory_usage_day_audit` and joins overrides into `vw_inventory_order_assistant` — console `/inventory` only; no new `BQ_TARGETS`/`GRAFANA_VIEWS` (OA freshness still via the existing OA view target). Migration 049 (Issue #206) rewrites `vw_model_payroll_period` to LEFT JOIN aggregated `recognition_bonuses` (recognition_bonus / recognition_reason; folds into `est_total_pay` + `bonus_diff`) — same view already in `GRAFANA_VIEWS`, no new registry target. Migration 059 (Issue #251) adds `employee_perks` (console-only, cents) and rewrites that same payroll view (PT tip-alloc UNION FT punches; rate/OT/perks) — still no new `GRAFANA_VIEWS` target. Migrations 074/075 (Issue #343) add `adp_wage_rate_history` / `vw_wage_rate_effective` (change-only, no freshness cadence — same class as `store_config`) and republish `vw_model_payroll_period` / `vw_labor_*_live`, already covered. CLI: `python3 -m agents.bhaga.scripts.status --store palmetto [--date YYYY-MM-DD] [--json] [--check-schema]`. |
| `provision_store.py` | **Stand up a store's cloud targets** (Issue #533). From `store-profiles/<store>.json`: BigQuery dataset + all migrations, GCS cache bucket + IAM (orchestrator objectUser, cloud-agent objectViewer), and Cloud Scheduler `bhaga-nightly-<store>` running the shared `bhaga-daily-refresh` job with `--store` and the dataset / collection / bucket env overrides. Idempotent. CLI: `python3 -m agents.bhaga.scripts.provision_store --store houston [--schedule "30 22 * * *"] [--paused] [--skip-dataset] [--dry-run]`. A store with a `slack` profile block also gets `bhaga-team-pulse-<store>` / `bhaga-unavailability-reminder-<store>` job schedulers (`CHAT_AUTOMATIONS`; `--chat-only` creates just those). `--payroll-reconcile` (any store, Austin included) creates only the hourly `bhaga-payroll-reconcile-<store>` (`35 8-20 * * *` CT, `BHAGA_PAYROLL_RECONCILE=1`) that re-keys an ADP draft whose console totals moved or whose Preview hung (Issue #579). `--payroll-draft` (not Austin, which has `bhaga-payroll-draft`) creates only the Monday `bhaga-payroll-draft-<store>` at 07:`payroll_draft_minute` CT (profile, default 30) with `BHAGA_PAYROLL_DRAFT_ONLY=1` (Issue #623). |
| `adp_schedule_write.py` | **Console draft shifts → ADP Team Schedule** (Issue #337). `--push-id <id>`: creates every `labor_schedule_pushes` row of that push (status `queued`) as an ADP draft shift / draft open shift via `skills/adp_run_automation/schedule_write_backend.py`, marking each `drafted` / `skipped` (row_key already drafted) / `failed` (`BREADCRUMB adp_schedule_write …`); one bad shift never stops the rest. A shift ADP already has (an earlier unconfirmed save) is adopted as `drafted`, never saved twice; an unconfirmed save is resolved by looking for that exact shift, and only stops the run when that look fails (Issue #404); a stop or crash marks every unsaved row `failed` (never left `queued`) and re-reads the week (Issue #401). `--publish --week-start <Mon>`: ADP Publish drafts, flips the week's `drafted` rows to `published` (when ADP's count lags: `publish_drafts` reloads the week once and accepts a fresh 0, else the job reloads up to 3 more times, else a schedule re-read; a week ADP already shows published but BQ still has `drafted` is marked and notified), then re-reads ADP from this week through the published week (`refresh_open_shift_window`) and posts the operator a ready-to-post Shift Coverage note (Issue #381: `@everyone`, every open shift from tomorrow through the published Sunday, numbered by date; nothing posted to the team). `--publish-dm --weeks <Mon,Mon,…> [--to channel]` (console **Send schedule message**, `BHAGA_SCHEDULE_WEEKS`; `--week-start` still works for one week): re-reads ADP's open shifts through the last week, then sends one note for all of them — open-shift count (per week when several), and one line per active person tagging the picked weeks they marked no unavailability in — into `#palmetto-app-drafts`, or with `--to channel` (`BHAGA_SCHEDULE_MESSAGE_TO=channel`) from `@everyone` into the store's Shift Coverage channel (refused when the ADP read is stale). Both are posted by the Palmetto Slack bot (`slack` block of the store profile) with `<@id>` mentions; the draft goes to `#palmetto-app-drafts`. `--delete <row_key,…> --week-start <Mon>`: removes superseded assigned drafts, count-verified, marks them `deleted`. `--refresh-schedule --week-start <Mon>`: read-only re-scrape of the week. Every write ends with that re-scrape; every schedule load runs `reconcile_published`, so a week published directly in ADP also shows `published`, and a `failed` row whose exact shift ADP shows becomes `drafted` / `published` (Issue #406). `--assign-id <id>` (Issue #412, console **Write to ADP**): assigns each `labor_open_shift_assignments` row (status `queued`) to its existing ADP open shift via `schedule_write_backend.assign_open_shift` (open-shift cell → Select open shift → Assign → tick the person in ADP's eligible list → Assign), `assigned` only when a re-read shows that slot's open count dropped; not eligible / no longer open → `failed` (`BREADCRUMB adp_open_shift_assign …`), slot not open but its row_key assigned by an earlier run → `skipped` (an assignment undone in ADP is open again and is assigned again), crash → rest `not attempted`; ends by re-reading the touched weeks. `--dry-run` fills each wizard and backs out (no ADP save, no BQ writes). Cloud: `daily_refresh` early-exits here on `BHAGA_ADP_SCHEDULE_WRITE=drafts|publish|dm|inspect|delete|refresh|assign` (`assign` reads `BHAGA_SCHEDULE_ASSIGN_ID`). `--queue-assign shifts.json [--execute]` queues the same rows with the console's checks and refuses while any schedule-write execution is running; `--execute` starts that one run and does not change the job's own env. `notify_published` posts the schedule note through the Slack bot (the store profile's `slack` block). |
| `adp_schedule_write.py --apply-batch <id>` | **Console Changes to ADP** (Issue #434). Applies every `queued` `adp_shift_changes` row of one console Apply (migration 096) and its `adp_unavailability_changes` rows (approve / deny / add / edit / delete via `unavailability_approve_backend.py` and `unavailability_write_backend.py`, Issue #431; RUNBOOK § Changes to ADP): per week deletes → edits → reassigns and make-opens (`shift-to-open`, Issue #508: add + publish an open shift at the same times, confirm it, then delete the assigned shift) → adds / publishes → assigns (a `shift-publish`, or a `shift-add` whose shift ADP shows as a draft, deletes that draft and adds it published), each shift published on its own (`schedule_write_backend.create_shift/create_open_shift(publish=True)`, `edit_shift`, `edit_open_shift`, `delete_any_shift`, `delete_open_shift`, `assign_open_shift`). A row is `applied` only after an ADP re-read shows it (grid for assigned shifts, open-shift counts for open ones), `skipped` when ADP already showed it (no click), else `failed` (`BREADCRUMB adp_apply …`); a failed delete gets one more try after its week on a reloaded week view (an open-delete whose confirming re-read failed is only re-read, never clicked twice), nothing else is retried, a crash fails the rest, applied rows append to `adp_shift_events` / `adp_unavailability_events`, then `refresh_schedule` re-reads the touched weeks. Reassign = delete + add (ADP can't reassign). Cloud Run: `BHAGA_ADP_SCHEDULE_WRITE=apply BHAGA_SCHEDULE_BATCH_ID=<id>`. `--queue-changes "<kind> YYYY-MM-DD HH:MM-HH:MM [to=…] [count=N] [employee=First_Last] [to_employee=…]; …"` (Cloud Run: `BHAGA_SCHEDULE_CHANGES` instead of the batch id) queues the same rows from the command line — same rules as the console — then applies them (`unavail-add` / `unavail-edit` / `unavail-delete` queue unavailability, see `parse_unavailability`); with `--dry-run` nothing is queued. `--retry-failed` (Cloud Run: `BHAGA_SCHEDULE_RETRY_FAILED=1`) also re-walks the batch's failed `shift-delete` / `open-delete` rows. A shift ADP did not take because the person is off then ends with that reason (`explain_failures`, read after the closing refresh). |
| `adp_unavailability_approve.py` | **Approve a pending ADP unavailability request** (Issue #337). `--row-key <adp_unavailability.row_key>`: loads the stored pending row, clicks APPROVE on the one matching card in Team Schedule › Pending requests via `skills/adp_run_automation/unavailability_approve_backend.py` (zero or several matches → no click; unconfirmed click → reported, not retried). `--dry-run` matches without clicking. Cloud Run: `daily_refresh` runs it when `BHAGA_ADP_UNAVAIL_APPROVE` is set, then the schedule-only refresh. |
| `daily_refresh.py` | **Nightly orchestrator.** Issue #337: `BHAGA_ADP_SYNC_ALL=1` (console **Sync ADP**, always a Cloud Run job) runs every ADP read in one login — Timecard, Team Schedule, Earnings, Liability, pay_info — never a payroll draft; `BHAGA_ADP_SCHEDULE_WRITE=drafts|publish|dm|inspect|refresh|assign|delete|apply` early-exits to `adp_schedule_write.py`. Issue #450: `BHAGA_ADP_HIRE_DATES=1` early-exits to an incremental fill of `adp_hire_dates` (migration 097; `--force-hire-dates` re-reads everyone; a side job, so it writes no `pipeline_runs` row — nor does any `/prod-ops run-job-pr` copy `*-pr<N>`); the nightly pay_info pass fills Active people still missing a row (Employee status field on the same profile open as the wage rate, plus a gap pass for new hires with no punches). Issue #558: right after `ensure_schema`, `_snapshot_store_hours` copies the store's Square opening hours into `square_location_hours` (migration 099, `skills/square_api/location_hours.py`; `[store_hours]` log line, never fatal) — the console Labor page's fallback when Square can't be read. Issue #435: `BHAGA_UNAVAIL_REMINDER=scheduler|once` early-exits to `unavailability_reminder.py`. Issue #213: `BHAGA_ADP_SCHEDULE_ONLY=1` early-exits to Team Schedule scrape + BQ `adp_scheduled_shifts`. Issue #267: `BHAGA_ADP_TIMECARD_ONLY=1` early-exits to Timecard scrape + BQ `adp_shifts`/`adp_punches` (no pay_info); Issue #342 adds the Team Schedule to that same login (`download_adp_bundle(include_earnings=False, include_extras=False)`) so open shifts refresh too — a schedule failure only drops `adp_schedule` from the load. Issue #356: `BHAGA_PUNCH_FIX_APPLY_ONLY=1` (+ `BHAGA_PUNCH_FIX_WRITEBACK=1`, `BHAGA_PUNCH_FIX_DECISION_IDS`) runs `punch_fix_apply.py` — writes operator-approved punch fixes into ADP Timecards (a clock-out, a missing entry, or — Issue #574/#576, migration 100 — new In/Out for an edited closed punch, a deleted punch or a punch added beside others; an edit or delete is written only while ADP still shows its `prev_*`), re-downloads the Timecard export in the same login until each fix is in it (Issue #358; else `not_in_hours`), then the timecard-only resync — targeting the latest fixed date's pay period and reusing that export — without the Team Schedule. Issue #251: `BHAGA_PAYROLL_DRAFT_ONLY=1` early-exits to ADP Start→Preview (leave draft; `BHAGA_ADP_PAYROLL_DRAFT=1` required; optional `BHAGA_PAYROLL_PERIOD_START`/`END` for the console button). Gap compute → scrape → raw → model (scope = gap window ∪ open pay period ∪ back to any wage-history change written this run, clamped to the last closed period — Issue #348 `rate_change_scope` — ∪ back to `BHAGA_MODEL_SCOPE_FROM` when a deploy rebuild sets it; `BHAGA_FORCE_RESCRAPE=1` clears the date's scrape markers so a hole-repair rerun cannot skip the portals) → reviews → **mechanical + semantic verify** → notify → **record outcome**. After `assert_model_tabs_populated` it runs `model_semantics.assert_model_semantics` (conservation + adp reconciliation + review-bonus survival) and trips the **pipeline halt circuit breaker** on a semantic failure (refuses fresh runs with `EXIT_HALTED` until a healthy run / `--ignore-halt` clears it). The public `main()` is a wrapper around the internal `_run_refresh()`; its `finally` block calls `_record_pipeline_run(run_id=…)` (best-effort, skipped on `--dry-run`) which MERGEs one row into `pipeline_runs` and one row per attempted source into `source_pulls`. A clean exit after a non-fatal step failed is recorded `partial`, not `success`, with every missed step in `failed_step` (`run_step` failures via `_record_failure`; the ADP extras, OTP/throttle ADP skip, KDS, Plaid and an unexpected verify error via `_note_partial`), so `scripts/detect_gap_dates.py` replays them on the next deploy. **Recorder gate (prod-only):** `_should_record_pipeline_run()` returns True only when `CLOUD_RUN_JOB` env var is set (present in real Cloud Run jobs) or `BHAGA_RECORD_PIPELINE_RUN=1` is explicitly set (cloud-shell backfill opt-in). Laptop and GitHub CI never set `CLOUD_RUN_JOB` and therefore never write to `pipeline_runs` — this keeps Pipeline Health showing prod-only data. The ADP schedule-write and unavailability-reminder side jobs set `_RUN_SUMMARY['side_job']` and never record. **`verify_model_bq` KDS query:** uses `date_local` column (not `date`) when querying `square_kds_daily` for the date range. Powers the "0. Pipeline Health" Grafana section (RUNBOOK §14). **Tests:** `conftest.py` stubs `_record_pipeline_run` for all tests except `test_pipeline_runs_recorder`. CLI: `python3 -m agents.bhaga.scripts.daily_refresh --store palmetto [--date YYYY-MM-DD] [--skip-reviews] [--ignore-halt] [--dry-run]`. |
| `daily_refresh_wrapper.py` | Thin wrapper / Cloud Run entrypoint around `daily_refresh`. |
| `retry_scheduler.py` | **One-shot smart-retry scheduler** for ADP maintenance skips. `schedule_one_shot_retry(date, retry_at_utc, env=…)` creates an ephemeral Cloud Scheduler job `bhaga-retry-<date>` mirroring `bhaga-nightly` (HTTP → `bhaga-daily-refresh:run`, OAuth as `bhaga-orchestrator`) that fires once at `retry_at` with a `REFRESH_DATE` override; `delete_retry_schedule(date)` (called at dated-run start) makes it self-cleaning. Spec build (`build_retry_job`/`cron_for`) is pure; the Cloud Scheduler client is injectable for tests. Needs `roles/cloudscheduler.admin` + `roles/iam.serviceAccountUser` on the orchestrator SA. |
| `payroll_draft_scheduler.py` | **Permanent Monday 07:00 CT** Cloud Scheduler `bhaga-payroll-draft` → `bhaga-daily-refresh:run` with `BHAGA_PAYROLL_DRAFT_ONLY=1`. Does **not** move `bhaga-nightly` (21:30 CT). Spec `build_payroll_draft_job` is pure. |
| `set_experienced_staff.py` | **New-hire training experienced staff** (Issue #450): appends a `labor_schedule_rules` version with `staffing.training.experienced` replaced — the console's Save, for agents. First names resolve to exactly one Active ADP Directory person (else refuses); refuses without a saved staffing section or if another save lands first. Output is counts only (public logs). Run via `/prod-ops experienced-staff <FirstName> …`. |
| `set_training_trainer.py` | **Per-kind trainer** (Issue #450 follow-up): appends a rules version that adds one person to `experienced`, removes them from `trained`, and sets `trainsOnly` to open / close (or clears it for `both`). Same first-name resolution and counts-only output. Run via `/prod-ops training-trainer <FirstName> openers-only\|closers-only\|both`. |
| `clear_adp_weeks.py` | **Clear weeks for agents**: reads the Labor page's ADP rows (`adp_scheduled_shifts` via `employee_aliases`, PTO excluded; `adp_open_shifts`) for a date range after today (≤ 35 days), queues one `adp_shift_changes` batch of `shift-delete` + `open-delete`, then starts the Apply job (`adp_schedule_write.start_apply_job`, 2h timeout like the console). The job starts with that store's own settings (`store_env`, from its store profile). Refuses when `--store` and `BHAGA_BQ_DATASET` disagree (Issue #658), while another schedule write runs, or past 160 changes; `--limit N` = first N assigned shifts (canary); `--dry-run` queues nothing. Counts-only output. Run via `/prod-ops clear-weeks <from> <through> [limit=N] [dry-run]`. |
| `set_shift_windows.py` | **Shifts must fit within** staff rule: appends a `labor_schedule_rules` version replacing one person's `shift_windows` rules with one rule (1–4 `HH:MM-HH:MM` windows, `--days Mon,Tue`, default every day). Same first-name resolution, refusals and counts-only output as `set_experienced_staff.py`. Run via `/prod-ops shift-windows <FirstName> HH:MM-HH:MM …`. |
| `set_premium_pay_rule.py` | **Premium pay rules** (#642): `add <first> <last> <rate> <label>` / `delete <rule_id>` / `list` on the store's own `premium_pay_rules` (dataset from its store profile, never `BHAGA_BQ_DATASET`); every change is a new version row. Same table as `/payroll` → Premium pay. Run via `/prod-ops premium-pay add 2026-12-24 2026-12-25 18.25 "Holiday 2026" store=palmetto`. |
| `set_solo_premium_end.py` | **Solo-premium end date**: writes `solo_shift_end_date` in `bhaga.store_config` (first date the premium stops, exclusive; `clear` = open-ended) for both stores or `--store`; previous value goes into the row's notes. `materialize_model_bq.load_solo_config` reads it into `SoloConfig.end_date`. Run via `/prod-ops solo-premium-end <YYYY-MM-DD\|clear> [store=…]`. |
| `team_pulse.py` | **Team pulse automation** (Issue #216/#233/#245): compose review-bonus leaderboard + motivating template → Slack (`skills/slack_chat`). Fills `{greeting}` (Chicago time of day) + `{pay_cycle}` (current vs dated biweek). Gemini may vary greeting/closers; `accept_varied_copy` rejects multi-draft (`---` / repeated leaderboard). Scheduler: day-gated + soft once-per-CT-date on open period. Console Preview/Post once: Payroll `?period=` filter, **no** once/day cap. Default destination = a draft in `#palmetto-app-drafts`; only `slack_channel`, chosen in the Operator Console, reaches the crew (older saved values resolve to drafts). Payroll names become @mentions from the Slack account saved in Store Tasks (name match as fallback); a leaderboard with no bonuses is never posted. CLI: `--dry-run` / `--once`. Webhook: `POST /team-pulse`. Destinations and channels default to the store profile's `slack` block (`chat_defaults`); `slack_channel` posts to the Slack channel id saved in the console, else the profile's (`resolve_target_channel`, `send`, Issue #691). |
| `unavailability_reminder.py` | **Unavailability reminder** (Issues #381, #435): drafts a ready-to-post "update ADP unavailability" reminder on the first configured day (default Wed; schedules through the Sunday of the `lead_weeks`-th week ahead, default 4, + this Friday) and a one-line thread follow-up on later days (default Thu) that tags (`{flagged}`) every active hourly person with a blank week from the week after next through the lead week (`check_weeks` / `unmarked` / `match_member`, `skills/slack_chat/match.py` turns each name into a Slack @mention, else plain `@First Last`). Config = `automations` row `unavailability-reminder` (`template`, `followup_template`, `lead_weeks` — migrations 088, 094) edited at console `/automations/unavailability-reminder`. Delivery: `slack_drafts` (copy-ready draft in `#palmetto-app-drafts`, the default and what older saved values resolve to), `slack_dm`, or `slack_channel` (the channel saved in the console, else Shift Coverage; draft header dropped), posted by the Palmetto bot. Due on a configured day at/after `hour_local:minute_local` CT, once per CT day (`automation_posts`). Compose + flags shared with the console via `core/testdata/unavailability_reminder_golden.json`. CLI: `--dry-run [--date]` / `--once`. Webhook: `POST /unavailability-reminder` (15-min scheduler). |
| `recognition_threads.py` | **Monthly recognition threads** (Issue #650): opens each store's thread for the month if it is missing. Runs on the daily 08:00 CT webhook kick. Replies provide context only; the console selects winners from `recognition_bonuses` award tags (migration 112), which have no scheduled freshness target. |
| `recognition_nominations.py` | **Daily nominations** (Issue #654): right after the threads, reads the finished day in each store's running and shift-coverage channels, asks Gemini who went beyond their job, checks each pick and adds one linked reply to the month's thread. Once per store and day (`automation_posts`). Shows without posting unless `--post`: `python3 -m agents.bhaga.scripts.recognition_nominations --since YYYY-MM-DD`. |
| `otp_gate.py` | OTP availability gate + typed ADP exception home. **Default (inline autostart):** `evaluate()` returns PROCEED immediately; if ADP challenges for a 2FA code the runner posts an inline Slack OTP-code ask and raises `OtpWaitTimeout` on no reply (caught by `daily_refresh` as a graceful ADP skip via `_handle_adp_throttle_skip`, not a hard failure). **ADP throttle:** `AdpLoginThrottled` (also in this file) is raised by `_wait_for_login_form` when `sorry.adp.com` persists across all login attempts — `daily_refresh._handle_adp_throttle_skip` treats it identically to `OtpWaitTimeout` (alert, exit 0, `skipped_adp_throttle`). **Maintenance smart retry:** when ADP redirects to `sorry.adp.com` *after* a valid login (scheduled RUN maintenance), `_ensure_logged_in` parses the window-end from the banner (`skills/adp_run_automation/maintenance.py`) and raises `AdpLoginThrottled(retry_at=window_end+7min)`; `_handle_adp_throttle_skip` then schedules a one-shot Cloud Scheduler retry (`retry_scheduler.py`), status `skipped_adp_maintenance` (stateless cap `BHAGA_MAINT_RETRY_MAX`, default 3; degrades to `skipped_adp_throttle` on cap or scheduling failure). **Rollback mode** (`BHAGA_OTP_REQUIRE_READY=1`): restores the legacy checkpoint-and-resume READY handshake; `evaluate()` can return `EXIT_PENDING` (checkpoint + exit 0), `PROCEED` (READY received), or `SKIP_OTP` (48 h elapsed). The `force_request` flag (`BHAGA_OTP_FORCE_REQUEST=1`) is only meaningful in rollback mode. |
| `backfill_from_downloads.py` | **BQ-primary scrape sink.** Parse the just-downloaded scrape exports (local `extracted/downloads/`) directly into BigQuery raw tables via `map_*` + `load_rows` (MERGE upsert). **Does not read from GCS.** Requires `BHAGA_DATASTORE=bigquery`. Raw Sheets are rendered afterward by `render_raw_sheet_from_bq.py`. **`--replace`** (or `BHAGA_RAW_REPLACE=1`) = fresh full-history mode: TRUNCATE each target table before load, so the scrape fully owns the table and duplicate natural keys in one batch don't trip MERGE. Use ONLY for a full-history backfill (a windowed `--replace` drops out-of-window rows). After the pay_info rates load it records per-employee scrape outcomes to `adp_pay_info_outcomes` (migration 082) and Slacks `pay_info_blind_alert` once per streak for anyone with no live pay_info rate for ≥3 consecutive nights (Issue #348). |
| `bq_coverage.py` | **BQ coverage helper.** `present_days(table, date_col, start, end) -> set[date]` and `missing_ranges(table, date_col, start, end) -> [(start, end), ...]`. Used by `daily_refresh` to determine which business days are absent from BQ and need upstream scraping. `SOURCE_COVERAGE` maps logical source names to `(table, date_col)` pairs. |
| `backfill_item_lines_from_cache.py` | **No extra OTP** — replay GCS-cached `items-*.csv` into raw `item_lines` (GCS default; `--local-only` for tests). |
| `item_operations.py` | Build + upsert Model `item_operations` from `item_lines` + punches. |
| `update_model_sheet.py` | Recompute the **Model** workbook tabs from the raw sheets. Houses the `build_*_rows` functions (one per tab). Loads ADP "Credit Card Tips Owed" **actuals from BQ** via `load_cc_tips_earnings_from_bq` (reads `bhaga.adp_earnings`, returns ISO-string date keys) to populate `adp_paid`/`diff`/`diff_pct` + `period_summary.check_dates`. Reads operator tunables via `_read_config_value` (BQ-first via `core.store_config.get_config`, Sheet fallback). |
| `model_semantics.py` | **Pure, shared semantic post-conditions** (no I/O): `assert_tip_pool_conserved`, the cadence-safe `assert_period_reconciled`, `assert_review_bonus_present`, and the cadence-gating `assert_model_semantics`. One source of truth used by BOTH `sandbox_e2e` (per-PR gate) and `daily_refresh` (nightly), so a regression can't pass one and fail the other. The reconciliation cadence gate itself (`period_has_cc_tip_actuals`) lives in `update_model_sheet` next to the earnings loader it depends on. |
| `review_bonus.py` | **Staff review bonus from 2027** (Issue #670): reviews from Store Tasks (`review_source.py`), each one's dollars split among everyone clocked in when it was posted; unpaid periods are worked out again in the nightly, after an ADP sync, hourly and before a draft. `--dry-run` prints without writing. See `docs/google-reviews-source.md`. |
| `store_tasks_check.py` | Hourly, from Austin's payroll reconcile: one DM when Store Tasks stops running and one when it is back. |
| `process_reviews.py` | **Before 2027 only** (`--rebuild`). Reviews → date-bracketed bonus allocation ($20 pool for on/after 2026-06-08; legacy $10/$20 per-person before) → rebuild `review_bonus_period`. **`data_window_end`** (the review crediting upper bound) is derived live from `MAX(square_transactions.date_local)` via `core.store_config.resolve_data_window_end()` — never read from `store_config` (a stale stored value would freeze the review window; see 2026-06-15 incident). **`HELD-BACK: N`** counts fetched reviews that land after `data_window_end`. New reviews come from `review_source.py` (not connected yet — `docs/google-reviews-source.md`); with none, it prints why and writes nothing. `--since YYYY-MM-DD` backfills, `--rebuild` recomputes bonuses from stored reviews. |
| `ingest_inventory.py` | **Order Assistant ingest.** Reads the closing counts entered in Store Tasks, parses per-base quantities via `skills/inventory_parse/parse.py`, and MERGE-upserts into `bhaga.inventory_closing_daily` on natural key `(store, source_task_id, field_id)`. Incremental via `MAX(submitted_ts)` high-water mark; supports `--backfill-from YYYY-MM-DD` and `--date YYYY-MM-DD`. Non-fatal in the nightly — failure leaves today's inventory data stale but does NOT abort the tip/payroll run *only if `_run_refresh()` actually reaches the `run_step` call* (see 2026-07-01 incident below). Grafana sources: `vw_inventory_base_latest_daily` (freshness-checked in GRAFANA_VIEWS) and `vw_inventory_order_assistant` (analytics view — per-base current stock, last-7-eligible-days usage, avg/day, days remaining, restock date; see migration 028). **Since Issue #126, OA numbers live in BQ views** (`vw_order_assistant_table`, `vw_order_reco_combined`); Operator Console `/inventory` is the UI (Issue #276). panel 79 reads `bhaga.vw_order_assistant_table` (analytics table + TOTAL row, `core/migrations/029_order_assistant_functions.sql`). **Since Issue #137, the Order Recommendation is dual-date and MATERIALIZED** (Option D — a live chained slot-2 TVF exceeds BigQuery's query-planner limit): `bhaga.inventory_order_reco` holds one row per (Slot, Item), recomputed by `core/order_reco.refresh_order_reco()` (nightly here in `ingest_inventory.py`'s sibling step + on `/bhaga-cloud restock` submit + on `order_reco_max_tubs` config-set — see `cloud/webhook/handler.py`). Per operator feedback, panel 83 combines both slots into one table via `bhaga.vw_order_reco_combined` (migration 032, a self-join pivot — `Item`/`Current Qty`/`Avg per day` shown once with `frozenColumns` pinning them, each date getting its own `On Hand`/`Order Tubs`/`Order Weight`/`After Restock`/`Days Left`/`Source` columns); the original per-slot views `vw_order_reco_slot1`/`slot2` (migration 031) still exist for freshness tracking but are no longer rendered by any panel. Max Capacity is `store_config.order_reco_max_tubs` (no more live `oa_max_tubs` Grafana textbox); dates come from `vw_order_reco_next_dates` (next 2 future `inventory_restock_schedule` rows). Slot 2 projects as-if slot 1's tubs (estimated or uploaded actual) already arrived — chained off the *materialized* Slot=1 rows, not a nested TVF call. Migration 029's `tvf_order_reco` is superseded but kept as a reference fallback. Both slots show `Order Weight (lbs)` per row (`order_tubs × {Açaí 18 \| other bases 20} lbs/tub`, Blade = NA) and a pallet-aware TOTAL (`+50 lbs` per 40-tub pallet, `CEIL`-rounded), all inside `core/migrations/031_order_reco_dual.sql`'s TVFs. **2026-07-01 incident:** the ingest step's env-building code referenced `run_id` from `main()`'s scope while executing inside the separate `_run_refresh()` function, raising an unhandled `NameError` that aborted the *entire* nightly (not just inventory) the first night this shipped — fixed by threading `run_id` explicitly (`main() → _run_refresh(run_id) → _build_ingest_inventory_env(run_id)`, the last one unit-tested in `test_ingest_inventory_env_wiring.py`). |
| `forecast.py` | Pure forecast helpers — `_get_parsed_rows` (operating-day parser, honors `forecast_exclude`), `compute_outlier_stats` (trend-aware robust outlier detection: order-volume AND AOV robust-z DOWN signals; `exclude_default = order_down OR aov_down`), plus the legacy DOW-trend functions. **The Sheet-writing path (`build_labor_daily_forecast_rows`) is retired.** `forecast_bq.py` only reuses `_get_parsed_rows`; `compute_outlier_stats` is called from `update_model_sheet.py` and now requires `net_sales` in each `operating_days` dict to enable AOV-based auto-exclusion. |
| `forecast_bq.py` | **BQ-authoritative daily forecast (model: wow_median_4wk_v2).** `build_forecast_rows()` returns forward rows `{date, forecast_orders, forecast_items, forecast_generated_at, forecast_model_version}` for today..today+horizon (default 30) — **today is included** so next week's panel-71 `prior_wk_orders` always has a fallback for the current day. Panels 72 & 75 (Forecast vs Actual) query `model_forecast_daily LEFT JOIN vw_model_labor_daily` directly so the forecast line extends to today+30 days with the actual line stopping when data ends. Each day = the most recent **same-weekday actual** × a **growth multiplier**, compounded by the whole weeks between anchor and forecast day. **Growth (wow_median_4wk_v2):** `median` of consecutive same-weekday WoW ratios (orders[d]/orders[d-7]) over the past 28 days, clamped [0.80, 1.20]. ~19 ratios in a clean 4-week window; median is robust to one anomalous week. Returns 1.0 when <2 valid pairs. Excluded/closed anchor days are skipped a **whole week at a time** (DOW preserved). `build_backfill_rows()` writes leakage-free PAST forecasts (each computed cutoff=D); the caller makes this **gap-fill-only** to freeze history. `CURRENT_FORECAST_VERSION = "wow_median_4wk_v2"`; `_GROWTH_STRATEGIES` registry enables future model comparison. Called by `materialize_model_bq.py`; loaded via `load_rows("model_forecast_daily", …, merge_keys=["date"])`. Skip with `BHAGA_SKIP_FORECAST=1`. |
| `notify.py` | Slack DMs under the BHAGA identity. Always DM through here, never `send_message` directly. |
| `gcs_cache.py` | **Sessions + failure evidence ONLY — not a data pipeline.** `upload_session()`/`download_session()`/`delete_session()` persist / restore / **discard** a portal browser session (`storage_state`) under `<bucket>/_session/` for **trusted-device** reuse (skips 2FA next run); `delete_session()` drops a *poisoned* session (e.g. after a Square anti-bot block) so the next login starts fresh. `evidence_prefix()` / `upload_evidence()` persist failure screenshots+DOM under `gs://<bucket>/<date>/evidence/` so a postmortem needs no rerun. Writes honor `BHAGA_GCS_CACHE_WRITE_BUCKET` (sandbox isolation: write sandbox bucket). The data-file helpers (`upload_file`/`upload_scrape_artifacts`/`download_cached_files`) are **LEGACY** (offline backfill + `sandbox_e2e` replay only) — the nightly pipeline never reads/writes scrape data here; BQ is the single source of truth. |

**Square uses OAuth REST API — no browser, no OTP (2026-06-23).** Square transactions, item
sales, and KDS are ingested via `skills/square_api/ingest.py` (payments/refunds/orders) and
`skills/square_api/kds_reporting.py` (Reporting API KDS cube). No Chromium, no magic-link 2FA,
no session management, no OTP for Square. Token auto-refresh via `skills/square_api/auth.py`; the
`square_palmetto_oauth` GCP secret holds the OAuth token JSON.

**Concurrent-execution guard (ADP — distributed scrape lock).** ADP still uses a browser. Multiple Cloud
Run executions for the same date can overlap (nightly scheduler + webhook READY-resume + manual
`/bhaga refresh` + Slack retry delivery). The guard is layered:
- `cloud/webhook/handler.py`: discards Slack-retry deliveries (`X-Slack-Retry-Num > 0`), stores seen
  `event_id`s in Firestore `webhook_events/<event_id>` (5 min TTL), and checks `_any_execution_running`
  before calling `_trigger_cloud_run_job` (fail-open: listing errors allow the trigger). That check is
  keyed on the job, not on `REFRESH_DATE`, because every execution rebuilds the shared model tables;
  date ranges are dispatched one at a time via `_wait_for_job_idle`.
- ADP's own runner acquires a TTL-based lock so a second execution fails fast with `ScrapeLockHeldError`.
- `daily_refresh.py` classifies `ScrapeLockHeldError` via `_is_scrape_lock_held` and calls
  `notify.scrape_concurrency_alert`.
| `bootstrap_sheets.py` / `share_sheets_with_sa.py` | One-time: create sheets / share with the service account. |
| `sandbox_provision.py` | **Pool-based** sandbox for per-PR e2e: `create-pool` (operator, user creds) pre-creates N slots × 4 sheets shared with the SA; `provision` leases + clears + re-seeds; `teardown` releases. Registry: `sandbox_pool.json`. |
| `sandbox_e2e.py` | **Prod-like, zero-OTP e2e.** provision → seed sandbox raw → **mirror the prod `training_shifts` overlay** → model build → `assert_model_tabs_populated` (note: `labor_daily_forecast` removed from verification dict 2026-06-09 — tab is retired) → evidence → teardown. **`--source prod-raw --period last-closed`** (the CI default when opted in) reads the **PROD raw** Square+ADP sheets directly for the most-recent **closed** pay period (`most_recent_closed_period`) and writes only to the sandbox (read-prod/write-sandbox, hard-asserted), then runs the **strict full-period verify** incl. `assert_tip_pool_conserved` (per-day allocations == pool, cent-exact), **cadence-safe `adp_paid` reconciliation** (`assert_period_reconciled` when `period_has_cc_tip_actuals` confirms a covering Earnings export with CC-tip lines exists — no longer the blessed-`N/A` of commit 6f87f9c; an unpaid just-closed period is skipped, not failed), **and `assert_exemptions_applied`** (proves each worked training shift is dropped from tips, the day's pool redistributes to the rest, whole-period-exempt staff get $0 while partial-exempt staff keep their non-exempt earnings with exempt hours removed, and the period conserves). The overlay mirror (`seed_sandbox_training_shifts_from_prod`) copies the human-owned prod `training_shifts` rows for the window into the sandbox model so the build applies the SAME exemptions as prod. **`--source gcs-replay --auto-window --max-days N`** replays the GCS scrape cache for a small window (local smoke). Imports **no** scrape/login code (enforced by `test_sandbox_e2e.py`). **Opt-in only** (2026-06-09): add the `run-sandbox-e2e` label to a PR or trigger via `workflow_dispatch` — no longer runs on every PR automatically. See `RUNBOOK.md` §13. |
| `sandbox_live_run.py` | **LIVE sandbox run** (real Square/ADP scrape + OTP on **unmerged PR code**) — the only way to reproduce/prove a fix for selector drift OR an infra/gate change (see `otp-reprompt` pattern). Builds the PR image → deploys `bhaga-sandbox-refresh` (self-wires by inheriting prod's secrets + SA) → live pipeline for a `REFRESH_DATE`. Enforces isolation (`assert_sandbox_isolation`: staging sheets + sandbox GCS write bucket + sandbox Firestore collection — reads prod OK, writes prod NEVER) before any deploy. **OTP gate mode:** default supervised runs set `BHAGA_OTP_ASSUME_READY=1` (inline OTP, no webhook resume); `--otp-force-request` drops assume-ready and sets `BHAGA_OTP_FORCE_REQUEST=1` so `otp_gate.evaluate` exercises the real force re-prompt path instead of bypassing the gate. **Gate-only/infra scenarios:** `--seed-stale-otp-hours N` seeds a stale `pending_otp` checkpoint in `sandbox_runs` before the job runs (CI runner has WIF + Firestore backend); `--verify otp_reprompt` reads `sandbox_runs` after and asserts `requested_at` advanced past the seeded value (re-prompt fired, `ready_received=False`). On create it inherits prod's secrets + SA + **resources/timeout** + **plain env vars** (`BHAGA_SECRETS_BACKEND=gcp`, …); describe-JSON parsing is schema-robust (v2 + KRM). Supports `--skip <steps>` (scenario scoping → `BHAGA_SKIP_<STEP>`) and `--verify item_sales`/`otp_reprompt` gates. See `RUNBOOK.md` §13. |
| `sandbox_scenarios.py` | **Named scenario suite** for live sandbox runs. Scenarios: `item-sales-live` (Square-only, `skip:[adp,reviews,model]` + `verify:item_sales`); `full-live`; `unified-window`; `full-history-bq-sandbox`; **`otp-reprompt`** (gate-only infra proof: seeds stale Firestore checkpoint, `BHAGA_OTP_FORCE_REQUEST=1`, no scrape/OTP reply, `verify:otp_reprompt` — prototype for any PR whose key logic fires at the Firestore/OTP/Cloud-Run-env layer). Selects what runs via committed `.github/sandbox-live.yml` (+ `sandbox-live` label, pre-merge), a `/sandbox run <scenario> [date=…]` PR comment (post-merge), or manual dispatch. `sandbox_workflow_resolve.py` turns the triggering event into a run plan for `.github/workflows/sandbox-live-run.yml`. Each scenario posts evidence as a PR comment. |
| `verify_drilldown.py`, `verify_bq_parity.py`, `verify_against_historical_payroll.py` | Verification harnesses (parity vs historical payroll / BigQuery). |
| `verify_prod_parity.py` | **Cloud-runnable e2e parity tool.** Diffs BQ (raw + model) against the prod Google Sheets for a full window: per-source row counts (BQ vs Sheet tabs, same date filter) plus key-joined, unit-aware value comparison (handles `%`/currency/bool normalization). Dataset is env-driven (`BHAGA_BQ_DATASET`), so it verifies prod `bhaga` or an isolated `bhaga_sandbox`. Needs Sheets auth (`BHAGA_SECRETS_BACKEND=gcp` or `BHAGA_IMPERSONATE_SA`) + `BHAGA_DATASTORE=bigquery`. |
| `backfill_bigquery.py` | **One-shot historical backfill only.** Reads existing raw Sheets → writes BQ. NOT the nightly path. Use to bootstrap BQ raw tables from Sheet history or repair BQ after a migration/truncation. The nightly path is `backfill_from_downloads.py` (scrape files → BQ directly). **Issue #227 / migration 056:** `map_square_transaction` optionally copies fulfillment / ops-clock fields (`FULFILLMENT_BQ_FIELDS` from `skills.square_api.fulfillment`) when present on the parse record; legacy sheet-only rows leave those BQ columns NULL. |
| `materialize_model_bq.py` | Rebuild the computed model from BQ raw data and write to `model_*` BigQuery tables via MERGE. Called by `materialize_model_bq` step in `daily_refresh`. Reuses the same `build_*_rows` functions as `update_model_sheet.py`. Used by the Grafana Cloud dashboard. **Requires the orchestrator SA to hold `roles/bigquery.jobUser` + `roles/bigquery.dataEditor`** (RUNBOOK §14) — without them every BQ job 403s. Guards an **empty BQ raw `square_transactions`** read with a precise `RuntimeError` breadcrumb instead of the old cryptic `max() iterable argument is empty` (run `backfill_bigquery` first). Access errors in `core.datastore.read_query` are re-raised (no longer swallowed into `[]`). Also exposes `load_model_rows()` as the canonical BQ-write helper (used by `process_reviews.py` and `render_model_sheet_from_bq.py`). **Ghost-row invariant (2026-06 hardening):** per-employee tables (`model_tip_alloc_daily/period`, `model_review_bonus_period`) use `replace_scope=True` in `load_model_rows`, which deletes rows for the rebuilt partition values before the MERGE so a dropped employee leaves no ghost. `_SCOPE_CLEAR_COL` drives this mapping; a meta-guard test in `test_materialize_model_bq.py` enforces it for any future per-employee table. **Name-normalization (2026-06 hardening):** `model_inputs.normalize_input_name(store, raw)` resolves any raw employee name to its canonical form via `employee_aliases`; raises `ValueError` on unknown names. `materialize()` applies this to `training_shifts` and `training_through` inputs before comparison. **Write scoping (2026-09, `BHAGA_SCOPED_MATERIALIZE`):** `--dates <iso,…>` limits the write to the grain units those dates touch — `touched_scope()` maps each table to the days themselves, plus the *containing* ISO week and pay period for the week/period-grained aggregates, which are rebuilt as whole units. The computation is still full-history, so a scoped write is always a subset of the full write and never a differently-computed one; only the set of rows restamped changes. The conservation guard is scoped to the same periods, so a pre-existing defect in an untouched period can no longer halt a run that never wrote it. Off by default; `--dates` is ignored unless the flag is set. `daily_refresh` widens the scope back to the open pay-period start (`open_pay_period_start`) because the nightly reloads that whole period's Timecard. **Admin punches (Issue #343):** punches whose `note` contains a `store_config.tip_exempt_punch_note_keywords` keyword (default `admin`) become tip-exemption windows (`tip_exempt_windows_from_punches`), unioned with `training_shifts` windows in `_eligible_tip_hours_for_shift`; `BREADCRUMB tip_exempt_punch` per matched day. **Stores without a model Sheet (Issue #547):** training exclusions are read from the profile's `google_sheets.bhaga_model` Sheet only when it exists; Houston (BQ is its system of record) gets none. |
| `render_raw_sheet_from_bq.py` | **Raw Sheet projector.** Reads each BQ raw table (windowed by `--since`; `wage_rates` always all), inverse-maps rows to Sheet-header dicts, and incrementally upserts via `write_raw_*` functions. Non-fatal nightly step. Reviews tab rendered after `process_reviews`. |
| ~~`render_model_sheet_from_bq.py`~~ | **Deleted 2026-06-15 (Sheets exit).** Sheet projection no longer needed — model lives in BQ. |
| ~~`reconcile_model.py`~~ | **Deleted 2026-06-15 (Sheets exit).** No Sheet to compare against. |
| `test_*.py` | Unit tests. Run: `python3 -m pytest agents/bhaga/scripts/`. |

---

## Raw → Model data flow (the mental model)

```
Square / ADP ───────────scrape──▶  BigQuery raw tables  ──read──▶  build_*_rows()  ──upsert──▶  Model tabs
  (skills/square_tips,              (bhaga dataset;          (skills/tip_ledger_      (update_model_sheet.py)   (config, daily,
   adp_run_automation,              11 tables via            writer/reader.py)                                   labor_*, tip_alloc_*,
                                    backfill_from_downloads)                                                     review_bonus_period…)
                                         │
                                         ▼  (non-fatal projection)
                               raw Google Sheets  (bhaga_*_raw;
                               schema in tip_ledger_writer;
                               rendered by render_raw_sheet_from_bq)

            │ (parallel)                                           │ (parallel, via materialize_model_bq.py)
            ▼                                                      ▼
       BigQuery raw tables                                   model_* BigQuery tables
       (square_transactions,                                 (model_daily, model_labor_*,
        adp_shifts, adp_punches,                             model_tip_alloc_*, model_period_summary)
        adp_wage_rates)                                            │
            │                                                      │
            └──────────────────── vw_* BigQuery views ─────────────┘
                                        │
                                        ▼
                              Operator Console
           (https://operator-console-887772634501.us-central1.run.app)
```

BigQuery is the **source of truth**. Operator Console reads BQ views. BHAGA Grafana retired Issue #276. Jarvis-dev Grafana still uses `grafana-bq-reader` for PR cost.

- **Schema registry:** `skills/tip_ledger_writer/schema.py` (`WORKBOOK_SCHEMAS`) defines every tab's
  `header` + `natural_key_columns`. `get_tab_spec(workbook_title, tab_name)` returns it.
- **Writing:** `skills/tip_ledger_writer/writer.py::_upsert_tab` reads the tab, overlays incoming
  records by natural key, reconciles the header, writes back.
- **Reading raw:** `skills/tip_ledger_writer/reader.py` exposes typed readers (below).

---

## Extending the model

> **Operator Console Accounting (migrations 037–047):** Plaid ledger tables/views (`plaid_*`, `vw_plaid_spend_by_category_daily`, `vw_plaid_money_in_daily`) are console-only — not model_* / Grafana. Migration **047** (`exclude_from_accounting`, Internal transfers seed, rule `account_mask`) is registered as a no-new-target note in `status.py` (same class as 037–046). Skill-side: `skills/plaid_api/category_rules.py` + `sync.py` assign `internal_transfers` on transfer heuristics. Issue **#230**: post-sync `_dedupe_transactions` / console `dedupePlaidTransactions` remove race-inserted duplicate `transaction_id` rows; Accounting ledger query QUALIFY-distincts as defense in depth.

> **Texas tub pool (migration 103, Issue #599):** `inventory_pool_deliveries` (HQ deliveries to the Houston walk-in, tubs invoiced per store, price in cents) and `inventory_pool_settings` (HQ cadence in weeks, lead, safety days, deliveries ahead) are append-only, operator-entered from `/inventory`, and read by the console only from the default dataset for both stores. No cadence, so no freshness target; registered as a no-new-target note in `status.py` (`RUNBOOK.md` § BQ as single source of truth, Texas tub pool).

> **Whole-tub miscounts (migration 106, Issue #599):** for stores with `usage_count_whole_tubs`, `inventory_kept_counts` (JS UDF) keeps the longest non-increasing run of counts between deliveries; the rest are tagged `miscount`. Partial-tub stores keep 104's one-day rule.

> **Cash flow forecast (migration 107, Issue #600):** `cashflow_estimates`, `cashflow_rules`, `cashflow_settings`, `cashflow_forecast_snapshots` (append-only, shared by both stores, always the default dataset) back the Accounting forecast: entered estimates, recurring-bill rules, split/terms/cadence settings, and the nightly snapshot written by `.github/workflows/cashflow-snapshot.yml`. Operator-input tables with no freshness cadence — not in `BQ_TARGETS`.

> **Texas pool plan (migration 105, Issue #599):** `inventory_pool_schedule`, `inventory_pool_pins`, `inventory_pool_qty_overrides` (append-only, default dataset) back the Texas Restock drawer: registered/removed delivery dates, pinned tubs, Current Qty override.

> **Avg/day miscounts and transfers (migration 104, Issue #599):** `vw_inventory_order_assistant` and `vw_inventory_usage_day_audit` skip one-day miscounts (tag `miscount` / `after miscount`), net tubs sent to the supplied store (`store_config supplies_store`) out of the day's drop, and keep zero-use days for stores with `usage_count_whole_tubs = true`.

> **Operator Console Accounting category history (migration 102, Issue #593):** `plaid_category_edit_log` is the append-only before/after of every category rule, taxonomy node and transaction override edit (console or `skills/plaid_api/category_changes.py`). Written only when someone edits a category, so it has no freshness cadence; registered as a no-new-target note in `status.py` (`RUNBOOK.md` § Plaid, category history).

> **Operator Console monthly recognition (migrations 087 and 110, Issues #369, #650):** `chat_messages`, `chat_members`, `chat_sync_runs` (Slack chat copy) and `recognition_gift_cards` (Square gift-card ledger; recipient = `recipient_id`, a Slack user id) are console-only — not model_* / Grafana; registered as a no-new-target note in `status.py`. Freshness is the page's own "last synced" (`RUNBOOK.md` § Monthly recognition). The 087 chat tables are kept as history and no longer written.

> **Operator Console access grants (migration 090):** `console_access_grants` is append-only owner input from the console `/access` page (who can see which pages and sections) — not model_* / Grafana and has no nightly freshness; registered as a no-new-target note in `status.py` (`RUNBOOK.md` §17 Access).

> **Operator Console query cache probe (migration 091):** `console_cache_probe` holds only the rows `scripts/console_cache_probe.sh` writes to prove an outside BigQuery write reaches a console page within the audit-log delay (`/api/cache-probe`, `RUNBOOK.md` §17 Query cache). Not model_* / Grafana; registered as a no-new-target note in `status.py`.

> **Operator Console inventory day overrides (migration 048, Issue #194):** `inventory_usage_day_overrides` + rewrite of `vw_inventory_order_assistant` (override join) + `vw_inventory_usage_day_audit` — console `/inventory` day-grain audit only; not model_* / Grafana. Registered as a no-new-target note in `status.py` (same class as 037–047); OA freshness still via existing `vw_inventory_order_assistant` target.

> **Order Assistant next-dates / N-slots (migrations 051–052, Issue #215):** `vw_order_reco_next_dates` is closing-aware (keep today until a base `inventory_closing_daily` row exists) and capped by `order_reco_max_slots` (default 4). `tvf_order_reco_slot_n` chains slots ≥2; `refresh_order_reco` / webhook / console loop all live slots. Grafana `vw_order_reco_combined` stays dual-slot (existing GRAFANA_VIEWS); console pivots N slots. Registered as no-new-target notes in `status.py` (same class as 041/048).
>
> **Order tub Manual pins (migration 055, Issue #225):** `inventory_order_tub_overrides` + rewrite of `tvf_order_reco_slot1` / `tvf_order_reco_slot_n` so Estimated dates can pin per-base Order Tubs (incl. 0); Actuals still win. Console `/inventory` drawer → one Apply → `refresh_order_reco`. Not model_* / Grafana — no new `BQ_TARGETS`/`GRAFANA_VIEWS` (same class as 048/052); freshness still via `inventory_order_reco` refresh.
>
> **Square fulfillment ops clock (migration 056, Issue #227):** additive columns on `square_transactions` (`fulfillment_type` / `schedule_type` / promised + close timestamps / `ops_at_local_iso` / `ops_date_local` / `ops_hour_local`). Enriched on API ingest via `skills/square_api/fulfillment.py`; optional repair via `skills/square_api/backfill_fulfillment_times.py`. Operator Console Sales (and Labor %) Hour Aggregation buckets on ops clock. No new `BQ_TARGETS`/`GRAFANA_VIEWS` — note only in `status.py`.
>
> **Order reco atomic procedure + history (migrations 080/081, Issue #350):** `refresh_order_reco(store, trigger=…)` is one `CALL sp_refresh_order_reco(...)` — all slots in one BQ script job, MERGE swap + `inventory_order_reco_history` + `inventory_order_reco_runs` in one transaction, fingerprint re-check (up to 3 passes), `superseded` on concurrent conflict, `failed` + `order_reco_failed run_id=` breadcrumb otherwise. `core/order_reco_reference.py` is an independent Python water-fill checked against `core/testdata/order_reco_waterfill_golden.json` (shared with the console preview `lib/inventory/waterFill.ts`). `scripts/order_reco_sandbox.py` clones prod into `bhaga_sandbox_*` and runs parity / latency / concurrency / atomicity / coalesce / preview. The per-slot TVF chain below is no longer called at runtime (kept in BQ for the sandbox parity harness). History tables are append-only (`scripts/check_append_only_history.py`). `status.py` checks `inventory_order_reco_runs` recency.
>
> **Order reco write-then-swap (migration 067, Issue #261):** `refresh_order_reco` INSERTs a shared `refreshed_at` generation then DELETEs older rows (no empty table). `tvf_order_reco_slot_n` QUALIFYs `s_prev` to latest generation per item. Console `/inventory` omits date columns until item Order tubs sum to TOTAL.

> **Current Qty overrides (migration 058, Issue #240):** `inventory_current_qty_overrides` + COALESCE into `vw_inventory_order_assistant.latest_reading`. Console `/inventory` Current Qty Sheet → MERGE/clear → `refresh_order_reco`. Not model_* / Grafana — no new `BQ_TARGETS`/`GRAFANA_VIEWS` (same class as 055); freshness via reco refresh. Deploy workflow also forces `update-traffic --to-latest` so sticky tags cannot leave new revisions at 0%.
> Migration 093 (Issue #438) replaces the COALESCE: an override applies only while `updated_at >= ` that base's latest closing `submitted_ts`, so the next closing count always wins. `current_qty_source = 'override'` drives the console "Manual" badge.
>
> **Premium pay rules (migration 109, Issue #642):** `model_premium_pay_daily` (employee × date paid at
> max(base, rule rate)) from `materialize_model_bq.build_premium_pay_rows`; the pure attribution is
> `skills/bhaga_labor/premium_pay.py`. It runs before the solo rows, which take its `superseded` set so a
> day paid at the rule rate earns no solo premium. Rule dates that no longer carry premium are evicted.
>
> **Solo-shift hours (migration 071, Issue #309):** `model_solo_hours_daily` (employee × date) +
> `vw_solo_hours_daily` / `vw_solo_hours_period`. The interval math is a pure module,
> `skills/bhaga_labor/solo_shift.py`; `materialize_model_bq.py` reads punches via
> `datastore_reader.read_punches_bq()` and writes with `replace_scope=True` (per-employee merge key,
> invariant 9). Thresholds and the eligible/premium rates come from `store_config`, never literals.
> `solo_hours + team_hours = total_hours` is asserted in unit tests. Additive only — no existing
> labor-cost or tip-allocation column changes.
>
> **Remote shifts (migration 072, Issue #309 follow-up):** `remote_minutes` / `remote_hours` on the
> same table, plus `remote_hours` / `on_floor_hours` on both views. A shift worked away from the shop
> is excluded from the occupancy walk in `attribute_day`, so it neither masks a coworker's solo block
> nor earns solo minutes itself, while its hours still count — remote is a **subset of
> `team_minutes`**, never a fourth bucket, which is what keeps the reconciliation identity exact.
> Annotations come from `store_config.solo_shift_remote_days` (JSON `[{date, employee}]`) via
> `parse_remote_days`, which degrades to "nobody remote" on malformed JSON with a breadcrumb rather
> than failing the nightly run. Whole-day grain per employee; per-punch location is #332. No new
> `BQ_TARGETS` entry — same table, same nightly freshness signal.
>
> **ADP Preview runs (migration 065–066, Issue #251):** `payroll_draft_runs` stores last Start→Preview `status` + `preview_hours` / `preview_gross` per biweek. Console `/payroll` shows **Run ADP Preview** or **Preview done** (hours + total pay vs last Preview). No Preview URL — ADP session hashes 404. Paid periods still use **Open ADP payroll**. Not model_* / Grafana — no new `BQ_TARGETS`/`GRAFANA_VIEWS`.

Three supported ways to add information. Recipes A & B keep the raw → model contract intact (read raw
sheets, write derived tabs); Recipe C is for when the data isn't scraped yet. For what each field
*means*, see the domain data dictionary [`../knowledge-base/DOMAIN.md`](../knowledge-base/DOMAIN.md)
(§8 explains the two directions; §3 lists every existing field — check it before scraping, the raw
sheets often already have what you want).

### Raw reader catalog (`skills/tip_ledger_writer/reader.py`)

Use these to consume already-scraped data when building a derived column or tab:

| Reader | Returns |
|---|---|
| `read_raw_adp_shifts(sid)` | ADP shift rows |
| `read_raw_adp_punches(sid)` | ADP punch rows (per-punch granularity) |
| `read_raw_adp_rates(sid)` | ADP per-employee pay rates |
| `read_raw_square_transactions(sid)` | Square transaction rows |
| `read_raw_square_daily_rollup(sid)` | Square per-day rollup |
| `read_raw_square_item_daily_rollup(sid)` | Square per-item per-day rollup |
| `read_raw_square_item_lines(sid)` | Square per-item line rows |
| `read_raw_kds_daily(sid)` | Square KDS per-day metrics |

(All take `account="palmetto"` by default. Resolve `sid` from the store profile, never hardcode.)

### Recipe A — add a column to an existing Model tab

Use when the new field is naturally part of an existing tab (e.g. add `tips_per_labor_hour` to
`labor_daily`).

1. **Append the column to the schema header** for that tab in
   `skills/tip_ledger_writer/schema.py` (`WORKBOOK_SCHEMAS[...]["header"]`). **Append at the end** —
   additive changes auto-migrate; reordering/renaming/removing does **not** and will raise.
2. **Emit the new value** in the matching `build_*_rows` function in `update_model_sheet.py`
   (e.g. `build_labor_daily_rows`). Produce the column in the same position you appended it.
3. **Run it.** On the next write, `_reconcile_header` detects the additive drift, widens row 1, and
   pads existing rows with blanks — **no manual sheet edit, no destructive rewrite**. (Old rows show
   blank for the new column until they're recomputed; a full backfill recomputes history.)
4. **Test** (extend the relevant `test_update_model_sheet*.py`) and verify on the sheet.

> The additive-migration contract is the whole reason adding a column is safe: see
> `_reconcile_header` / `_upsert_tab` in `skills/tip_ledger_writer/writer.py`. Only **appended**
> columns migrate automatically.

### Recipe B — create a new derived tab from raw data

Use when the new view doesn't belong on an existing tab (e.g. a `daypart_summary` tab from Square
item rollups).

1. **Register the tab** in `WORKBOOK_SCHEMAS` (`skills/tip_ledger_writer/schema.py`): pick a
   `tab_name`, define `header`, and choose `natural_key_columns` (the columns that uniquely identify
   a row, so reruns upsert instead of duplicate — e.g. `("date_local",)`).
2. **Write a `build_<tab>_rows(...)` function** in `update_model_sheet.py` that reads raw via the
   reader catalog above and returns rows aligned to your header.
3. **Wire it into `main()`** in `update_model_sheet.py` next to the other tab builds, and write it
   with the `tip_ledger_writer` upsert path (same as the existing tabs) so idempotency + header
   reconciliation apply for free.
4. **Add the sheet/tab if new workbook** — most derived tabs live in the existing Model workbook, so
   no new spreadsheet is needed. If you genuinely need a new spreadsheet, add its ID to the store
   profile `google_sheets` block (`palmetto.json`) and resolve via `resolve_sheet_id`.
5. **Test + verify + deploy.**

### Recipe C — capture a NEW field straight from a source (source → raw sheet)

Use when the field **isn't scraped yet** (a new Square column, an ADP field, a review attribute).
Direction 1 in `DOMAIN.md` § Growing the data model.

1. **Emit the field in the scrape backend:**
   - Square → `skills/square_tips/transactions_backend.py` (`parse_csv` / `aggregate_*`).
   - ADP → `skills/adp_run_automation/shift_backend.py` (`daily_shifts` / `raw_punches`) or
     `compensation_backend.py` (`compensation`).
   - Reviews → the parser in `process_reviews.py`.
2. **Append the column to the raw tab's header:** ADP/Square in
   `skills/tip_ledger_writer/schema.py` (`WORKBOOK_SCHEMAS`); reviews in the `*_HEADER_ROW` constants
   in `process_reviews.py`. **Append at the end** so the additive migration handles the live sheet.
3. **Backfill:** re-scrape the window (`backfill_from_downloads.py` / re-run the gap) so the column
   populates history; old rows stay blank until re-scraped.
4. **Surface it in the model** if needed (Recipe A/B), then document it in `DOMAIN.md` §3.

### Recipe D — a high-volume model tab that upserts incrementally (NOT clear-and-write)

Most model tabs are rebuilt every night with `clear_and_write_tab` (cheap at ~hundreds of rows).
**Don't do that for a large tab** (thousands+ of rows, e.g. per-item-line) — a nightly full rewrite
burns Sheets quota and is slow. `item_operations` is the reference implementation of the incremental
pattern:

1. **Register the tab in `schema.py`** with a natural key (so rows upsert, not duplicate).
2. **Build rows in a dedicated module** (`agents/bhaga/scripts/item_operations.py`) reading raw via
   `reader.py`; compute in memory (load punches/rates once, index, then per-row).
3. **Upsert via `tip_ledger_writer`** (`write_model_*`) keyed by natural key — same idempotent path
   as raw tabs — instead of `clear_and_write_tab`.
4. **Scope the nightly run to the gap window.** Wire `daily_refresh.py` to recompute only the gap
   dates, and expose explicit flags on `update_model_sheet.py` for ops/backfill, e.g.
   `--item-operations-only`, `--all-item-operations`, `--item-ops-date-from/to`.
5. **Backfill is a separate one-off script** (`backfill_item_lines_from_cache.py`) that replays the
   GCS scrape cache — see RUNBOOK § "Run a one-off backfill against prod" (**cloud = GCS, never local
   downloads**).

> Rule of thumb: if a model tab can exceed ~1–2k rows or grows unbounded with history, use Recipe D
> (incremental upsert + gap-scoped recompute), not the default clear-and-write of Recipe B.

### Recipe E — tip exemptions (whole shift or time window)

Tip eligibility is reduced via `_eligible_tip_hours_for_shift` / `_is_excluded` in
`update_model_sheet.py`. Permanent / through-date exclusions drop the whole day from the tip
denominator; per-shift rows in `bhaga.training_shifts` may be **whole-day** (`exempt_start` /
`exempt_end` NULL) or a **partial window** (both HH:MM set) — only the overlap with the ADP
shift clock is subtracted (Issue #167). Labor% is unaffected either way.

| Source | Where | Granularity | Use for |
|---|---|---|---|
| `excluded_from_tip_pool` | `bhaga.store_config` (BQ) | permanent | managers/owners who never tip-pool |
| `training_excluded:<name>` | `bhaga.store_config` (BQ) | through a date (inclusive) | bulk "all shifts up to date X were training" |
| `training_shifts` BQ table | `bhaga.training_shifts` | one `(store, employee, date)` ± optional window | tip exemptions (training, meetings, …) |

**BQ-canonical:** `model_inputs.read_training_shifts()` returns
`{(canonical_name, date_iso): {exempt_start, exempt_end, note}}`. Operators edit via the
**Operator Console → Payroll → Tip Exemptions** editor (unpaid ADP pay period only —
period picker by start–end with Unpaid/Paid; batch Update + **one** Cloud Run
recompute job per Update — `materialize_model_bq` rebuilds tip alloc globally, so
N concurrent jobs per touched date race and trip tip-pool conservation). Slack
`/bhaga-cloud training set/rm` still writes whole-day rows
(NULL times). Orphan windows (no ADP shift yet) are stored and apply when the shift lands.

**Ingesting historical rows from a Sheet (one-time / backfill):** use
`migrate_inputs_to_bq.py`.  By default (`open_period_only=True`) the script only ingests rows whose
date falls in the **current open pay period** and skips closed/paid-period rows with a clear
`[migrate] SKIP closed-period:` breadcrumb.  To ingest historical rows into a closed period (explicit
backfill), pass `--allow-closed-periods`.  Always run `--dry-run` first to confirm which rows will
land vs be skipped before the real MERGE.

### After any recipe

- **Tests:** `python3 -m pytest agents/bhaga/scripts/ skills/tip_ledger_writer/`.
- **Deploy:** commit → push `main` → GitHub Actions builds/deploys the image. Local edits don't
  affect prod until deployed (`RUNBOOK.md` § Operating rules).
- **Backfill history** if the new field should be populated for past dates: re-run the model step for
  the historical window (force-rerun per `RUNBOOK.md` § Common tasks).
- **Document:** add the field/tab to the domain dictionary `../knowledge-base/DOMAIN.md` (§3 + the
  relevant metric section), note it in `RUNBOOK.md` § Sheet topology, and add a dated line to
  `PROGRESS.md`.
