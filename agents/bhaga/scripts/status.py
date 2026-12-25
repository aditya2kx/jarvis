#!/usr/bin/env python3
"""Read-only ops freshness checker for the BHAGA pipeline.

Answers "did yesterday's run land in BigQuery and the console views?" without
spelunking coordinates or hand-writing queries.  Run this first for any
operational question about whether a nightly run completed — don't
hand-investigate.

Usage:
    # Check yesterday (default, America/Chicago):
    python3 -m agents.bhaga.scripts.status --store palmetto

    # Check a specific date:
    python3 -m agents.bhaga.scripts.status --store palmetto --date 2026-06-03

    # Machine-readable JSON (for scripting / alerting):
    python3 -m agents.bhaga.scripts.status --store palmetto --json

    # Verify all registry date columns exist in live BQ (catches schema drift):
    python3 -m agents.bhaga.scripts.status --store palmetto --check-schema
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import pathlib
import sys
import zoneinfo
from dataclasses import dataclass, field
from typing import Literal

# Repo root on sys.path so imports work regardless of invocation style.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[3]))

# Enable BigQuery before the datastore module loads its gate check.
os.environ.setdefault("BHAGA_DATASTORE", "bigquery")

from core.config_loader import project_dir
from core.datastore import read_query

_PROJECT = "jarvis-bhaga-prod"
_DATASET = os.environ.get("BHAGA_BQ_DATASET", "bhaga")
_STORE_PROFILE_DIR = (
    pathlib.Path(project_dir())
    / "agents"
    / "bhaga"
    / "knowledge-base"
    / "store-profiles"
)

GRAFANA_DASHBOARD_URL = (
    "https://operator-console-887772634501.us-central1.run.app"
)  # JSON key kept; BHAGA Grafana retired Issue #276

# ── Declarative target registry ───────────────────────────────────────────────
#
# THIS IS THE SINGLE SOURCE OF TRUTH for what the doctor checks.
#
# Anti-drift contract: tests in test_status.py parse:
#   - core/migrations/003_model_tables.sql → every model_* must be in BQ_TARGETS
#   - core/migrations/00*.sql column defs  → every date_column must exist
# GRAFANA_VIEWS is the Operator Console / BI freshness list (BHAGA Grafana
# dashboard.json retired Issue #276).
#
# When you add a new migration, model table, or console view:
#   1. Add the Target here.
#   2. Run: python3 -m pytest agents/bhaga/scripts/test_status.py
#
# (CI runs check_doc_freshness.py --strict which enforces editing this file
# alongside schema changes.)
#
# No Google Sheets layer: the pipeline stopped writing the model sheet on
# 2026-06-13, so its tabs read as missing every day.

CheckMode = Literal["exact", "iso_week", "period_coverage", "date_prefix", "refreshed_recently"]


@dataclass(frozen=True)
class Target:
    table: str
    date_column: str
    mode: CheckMode = "exact"


BQ_TARGETS: list[Target] = [
    # ── Model tables (materialized by materialize_model_bq.py) ──────────────
    Target("model_daily", "date"),
    Target("model_labor_daily", "date"),
    Target("model_tip_alloc_daily", "date"),
    Target("model_period_summary", "period_start", "period_coverage"),
    Target("model_labor_weekly", "iso_week", "iso_week"),
    Target("model_review_bonus_period", "period_start", "period_coverage"),  # migration 004
    # ── Raw tables (mirrored by backfill_bigquery.py) ────────────────────────
    Target("square_transactions", "date_local"),
    Target("adp_shifts", "date"),
    Target("adp_punches", "date"),
    Target("square_daily_rollup", "date_local"),
    # ── Raw-parity tables (migration 005) ────────────────────────────────────
    Target("square_item_lines", "date_local"),
    Target("square_item_daily", "date_local"),
    Target("square_kds_daily", "date_local"),
    Target("square_kds_tickets", "date_local"),
    Target("adp_earnings", "period_start", "period_coverage"),
    Target("google_reviews", "post_date_ct"),
    # store_config (migration 007) intentionally NOT a freshness target — it is a
    # config/tunables store (no date partition) edited via /bhaga-cloud config set.
    # ── Forecast table (migration 011) ───────────────────────────────────────
    # model_forecast_daily has future-only rows until the first nightly load runs;
    # status check will show EMPTY until then (expected pre-load).
    Target("model_forecast_daily", "date"),
    # ── ADP scheduled hours (migration 013) ──────────────────────────────────
    # adp_scheduled_daily is forward-looking (current + next week from the ADP
    # Team Schedule scrape); max_date is in the future, so the freshness check
    # reads as fresh. Empty until the first nightly schedule scrape runs.
    Target("adp_scheduled_daily", "date"),
    # migration 039 (Issue #166): per-employee schedule grain (same forward horizon).
    # migration 053 (Issue #218): hour_kind (shift|pto|mixed) on same table — paid PTO
    # counts toward scheduled hours; console Exclude PTO filters hour_kind=pto.
    Target("adp_scheduled_shifts", "date"),
    # migration 070 (Issue #305): durable proof that each ADP export was parsed
    # into BQ. This is the table the scrape gate consults, so it is the direct
    # answer to "did ADP actually land for this date?" — a missing row means the
    # next run re-scrapes, regardless of what the Firestore marker claims.
    Target("source_load_receipts", "refresh_date"),
    # migration 071 (Issue #309): per-employee solo vs team minutes, materialized
    # nightly from adp_punches. Registered as a freshness target because a stale
    # table underpays the solo premium silently — the Labor page and the payroll
    # keying breadcrumb both read it, and neither can tell "no solo shifts that
    # day" apart from "the occupancy walk never ran".
    Target("model_solo_hours_daily", "date"),
    # vw_solo_hours_daily / vw_solo_hours_period (same migration) are thin
    # projections of the table above, read only by the console Labor page — no
    # Grafana panel and no independent freshness signal, so no GRAFANA_VIEWS
    # entry (same class as vw_inventory_base_runway / 035-036).
    # migration 072 adds remote_minutes/remote_hours to that same table and
    # republishes those same two views — no new target: the freshness signal is
    # still the table's `date`, and remote hours are only ever written by the
    # same nightly walk. Registering the views would double-count one signal.
    # migration 073 (Issue #342): adp_open_shifts holds only unassigned slots, so
    # "empty" is the healthy state whenever every shift is filled — a freshness
    # target would false-alarm. Its scrape rides adp_scheduled_shifts (same JSON,
    # same load), which is the freshness signal. Intentionally NOT a BQ_TARGETS entry.
    # migrations 076-078 (Issue #337): labor_schedule_rules / labor_schedule_pushes are
    # operator-input tables (rows only on a console save) and adp_unavailability /
    # adp_schedule_requests are empty whenever nobody has asked for time off — same
    # class as 073 / 030. Their scrape rides adp_scheduled_shifts. NOT BQ_TARGETS entries.
    # migration 084 (Issue #356): adp_timecard_gaps is empty whenever every punch is
    # complete (same false-alarm class as adp_open_shifts; its read rides the Timecard
    # login, whose freshness signal is adp_shifts) and punch_gap_decisions is
    # operator input. Intentionally NOT BQ_TARGETS entries.
    # migration 089 (Issue #412): labor_open_shift_assignments is operator input (rows only
    # on a console Write to ADP) — same class as labor_schedule_pushes. NOT a BQ_TARGETS entry.
    # migration 090: console_access_grants is owner input (rows only on an /access save) — same
    # class as labor_schedule_rules. NOT a BQ_TARGETS entry.
    # migration 091: console_cache_probe is written only by console_cache_probe.sh (the
    # outside-write check of the console query cache). NOT a BQ_TARGETS entry.
    # migration 092 (Issue #427): adp_unavailability_changes / adp_unavailability_events are
    # operator input (rows only on a console unavailability change) — same class as
    # labor_schedule_pushes. NOT BQ_TARGETS entries.
    # migration 096 (Issue #434): adp_shift_changes / adp_shift_events are operator input
    # (rows only on a console Apply to ADP) — same class. NOT BQ_TARGETS entries.
    # migration 097 (Issue #450): adp_hire_dates rides the pay_info scrape (MERGE, rows only
    # change when someone is hired) — its scraped_at_utc is not a nightly signal. NOT a BQ_TARGETS entry.
    # migration 099 (Issue #558): square_location_hours is a best-effort nightly copy of Square
    # opening hours (a Labor page fallback; a miss only logs [store_hours]) — not a pipeline
    # freshness signal. NOT a BQ_TARGETS entry.
    # migration 100 (Issue #574): prev_in_time / prev_out_time columns on punch_gap_decisions
    # (operator input, see 084) — no new table. NOT a BQ_TARGETS entry.
    # migration 101 (Issue #579): retry columns on payroll_draft_runs (rows only when a draft
    # runs) — no new table. NOT a BQ_TARGETS entry.
    # migration 108 (Issue #623): employee_advances / employee_advance_files are operator input
    # (rows only on a console advance save) and employee_advance_adp_sync rows only when a
    # payroll draft runs. NOT BQ_TARGETS entries.
    # migration 109 (Issue #642): premium_pay_rules is operator input, and
    # model_premium_pay_daily only has rows on rule dates — empty is the healthy state
    # outside a premium window (same false-alarm class as 073). Its walk rides the solo
    # materialize, whose freshness signal is model_solo_hours_daily. NOT BQ_TARGETS entries.
    # migration 040 (Issue #166): adp_payroll_liability is a sparse paycheck
    # calibration snapshot (check_date), not a nightly freshness signal —
    # intentionally NOT a BQ_TARGETS entry (same class as store_config /
    # recognition_bonuses). Seeds store_config.labor_burden_pct for the console.
    # migration 030 (Issue #137): inventory_restock_schedule / inventory_restock_orders
    # are operator-input tables (like store_config) intentionally NOT freshness
    # targets — they only have rows once the operator registers a restock date via
    # /bhaga-cloud restock, so "no rows yet" is expected and not a staleness signal.
]

GRAFANA_VIEWS: list[Target] = [
    # Operator Console / BI contract views (name kept). Checked against BQ.
    Target("vw_daily_sales", "date_local"),
    Target("vw_labor_daily", "date"),
    Target("vw_labor_weekly", "week_start"),  # panel 38 — Weekly Shift Hours per Person
    Target("vw_tips_by_hour", "date_local"),
    Target("vw_sales_labor_daily", "date_local"),
    Target("vw_model_labor_daily", "date"),
    Target("vw_model_period_summary", "period_start", "period_coverage"),
    # migration 004 / dashboard refactor views
    Target("vw_model_labor_weekly", "iso_week", "iso_week"),
    # migration 069: live ADP rates × shifts for labor $ / % (Issue #267).
    Target("vw_labor_daily_live", "date"),
    Target("vw_labor_weekly_live", "week_start"),
    Target("vw_model_payroll_period", "period_start", "period_coverage"),
    # per-item KDS time distribution (percentile chart); dashboard v27 added
    # a dashed p99 Goal series — same view, no new entry needed.
    Target("vw_order_quality_daily", "date"),
    # migration 025: per-source daily p95 KDS time (panel 51 per-source chart).
    Target("vw_kds_order_quality_by_source_daily", "date"),
    # migration 009: order-level KDS investigation (slow-orders table);
    # dashboard v27 wired $kds_date / $kds_min_per_item vars; v28 fixed the
    # $kds_date query-var shape + unquoted threshold — same view, no new entry.
    Target("vw_kds_order_investigation", "date_local"),
    Target("vw_staff_on_shift", "date"),
    # migration 011: Labor Forecast section (section 7) panels — dashboard v30.
    # migration 012 added prev-week %-change columns to vw_forecast_exclusions;
    # the view set is unchanged so these Targets still cover section 7.
    # vw_model_forecast is empty pre-load; vw_forecast_accuracy fills from the
    # leakage-free backfill (build_backfill_rows) on the first materialize.
    Target("vw_model_forecast", "date"),
    Target("vw_forecast_accuracy", "date"),
    Target("vw_forecast_exclusions", "date"),
    # migration 013: adp_scheduled_daily; vw_scheduled_vs_goal kept for ad-hoc queries
    # (panel 74 now reads vw_model_forecast directly, dashboard v40).
    Target("vw_scheduled_vs_goal", "date"),
    # migration 014: vw_model_forecast + vw_forecast_exclusions refreshed with
    # scheduled_hours / net_sales / aov columns (dashboard v33). Existing Targets
    # above cover freshness; migration 014 only adds columns — no new view entries.
    # migration 015: vw_model_forecast refreshed with dow column + zero-gated
    # prior-week fallback (dashboard v34). No new BQ_TARGETS entries needed; the
    # existing vw_model_forecast Target above still covers freshness.
    # migration 017: Pipeline Health two-table design (dashboard v38). Both
    # views are empty / NULL run_date until the first nightly after merge.
    # migration 019: vw_pipeline_runs exposes recovery_retrigger (dashboard v41
    # Pipeline Runs panel); same Target covers freshness — column add only.
    Target("vw_pipeline_runs", "run_date"),
    Target("vw_source_pulls", "run_date"),
    # migration 020: vw_training_shifts (panel 62, 6. Payroll — Training Shifts table).
    # PR2 (Sheets exit): Sheet projection panels removed; vw_training_shifts remains.
    # migration 038 (Issue #167): adds exempt_start/exempt_end on training_shifts + view —
    # same Target; column add only (NULL/NULL = legacy whole-day).
    Target("vw_training_shifts", "date"),
    # migration 026: vw_review_bonus_detail (panel 76, 6. Payroll — per-review payroll table).
    # Filters google_reviews to total_bonus > 0; per_employee_bonus = total_bonus / member_count.
    Target("vw_review_bonus_detail", "post_date_ct"),
    # migration 027: vw_inventory_base_latest_daily (previously panel 78, 8. Order Assistant timeseries;
    # panel 78 removed in feat/i113-order-reco — replaced by reco table + text panels 80/81).
    # View still registered for freshness checks; test only enforces dashboard→registry direction.
    Target("vw_inventory_base_latest_daily", "submitted_date"),
    # migration 028: vw_inventory_order_assistant (source view — usage/avg/days-left
    # analytics over last 7 eligible reading days; feeds both panel 79 and the
    # tvf_order_reco table function below).
    Target("vw_inventory_order_assistant", "reported_date"),
    # migration 029 (Issue #126 — Grafana=visualization-only): panel 79's
    # analytics-table-with-TOTAL-row logic moved out of Grafana rawSql into this
    # view. Grafana now just does `SELECT * FROM vw_order_assistant_table`.
    # date_column is the "YYYY-MM-DD HH:MM" display string (matches panel 79's
    # original output exactly) — date_prefix mode compares only the date part.
    Target("vw_order_assistant_table", "Reported", "date_prefix"),
    # migration 031 (Issue #137, Option D): dual-date Order Recommendation is
    # MATERIALIZED into inventory_order_reco (nightly + on restock submit + on
    # order_reco_max_tubs change -- see refresh_order_reco). tvf_order_reco (029)
    # is superseded. slot1/slot2 are no longer read by any panel (combined
    # into vw_order_reco_combined / panel 83, migration 032) but stay listed
    # here -- harmless, and useful if a panel ever splits back out.
    # refresh_date is a recompute timestamp, not a business date -- "refreshed_recently"
    # mode checks recency against real now, not the --date argument.
    Target("vw_order_reco_slot1", "refresh_date", "refreshed_recently"),
    Target("vw_order_reco_slot2", "refresh_date", "refreshed_recently"),
    # migration 032 (Issue #137 iteration): panel 83 combines both slots into
    # one row per item with per-date Source (Estimated/Actuals) columns.
    Target("vw_order_reco_combined", "refresh_date", "refreshed_recently"),
    # migration 033 (Issue #132, operator console): recognition_bonuses is a new
    # write table consumed only by apps/operator-console/ (Payroll & People screen)
    # via its own typed queries.js reads — it is not a model_* table and has no
    # vw_* Grafana-facing view, so no new BQ_TARGETS/GRAFANA_VIEWS entry applies.
    # migration 034 (Issue #132, operator console): vw_kds_per_item_min exposes
    # raw per-ticket KDS per-item minutes at full float precision so the console
    # can recompute weekly/monthly Order Quality percentiles from source rows
    # (a daily percentile can't be re-aggregated). Grafana's dashboard.json does
    # not reference this view — console-only, same as recognition_bonuses above.
    # migration 074/075 (Issue #343): adp_wage_rate_history / vw_wage_rate_effective
    # are change-only rate inputs (rows appear only when a rate changes), so they
    # have no freshness cadence — same class as store_config. 075 republishes
    # vw_model_payroll_period / vw_labor_*_live, already covered as views.
    # adp_punches.note is a new column on an existing target.
    # migration 082 (Issue #348): adp_pay_info_outcomes is a per-attempt scrape
    # log read only by the 3-night blind alert; its health signal is that alert
    # (BREADCRUMB pay_info_blind_streak), not a freshness date. 083 deletes
    # raw-alias-keyed wage rows — data cleanup, no new object. No new targets.
    # migration 035/036 (Issues #156/#164, operator console): vw_inventory_base_runway
    # is the Base runway table on /inventory (burn-down days left; dual Restock 1/2
    # from Actuals-only dates; Status Risky if restock empty or stockout < restock;
    # Stockout 2 chains via Restock 1 qty). Console-only — no Grafana panel, so no
    # GRAFANA_VIEWS entry. Freshness of underlying oa + restock orders is already
    # covered by vw_inventory_order_assistant / operator restock writes above.
    # migration 037 (Issue #158, operator console): plaid_items / plaid_transactions
    # / vw_plaid_spend_by_category_daily back Accounting (Plaid Link + sync).
    # Console-only cash ledger — not a model_* table, no Grafana panel, so no
    # BQ_TARGETS/GRAFANA_VIEWS entry (same class as recognition_bonuses / 033).
    # migration 043 (Issue #168): plaid_accounts (mask/type for Accounting Account col).
    # Console-only join target — no Grafana panel; no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 044 (Issue #168 Phase A): plaid_transactions.is_internal + view exclude
    # for checking↔own-card transfers. Same vw_plaid_spend_by_category_daily — no new
    # BQ_TARGETS/GRAFANA_VIEWS entry.
    # migration 045/046 (Issue #160): plaid_taxonomy_nodes + plaid_category_rules +
    # vw_plaid_spend_by_category_daily effective-category rewrite (override > rule >
    # null). Console Accounting taxonomy/rules — not model_* / no Grafana panel;
    # no new BQ_TARGETS/GRAFANA_VIEWS (same class as 037/043/044).
    # migration 047 (Issue #189): exclude_from_accounting on taxonomy; Internal
    # transfers seed; account_mask on rules; rewrite spend view + add
    # vw_plaid_money_in_daily. Console-only Home/Accounting — no Grafana panel;
    # no new BQ_TARGETS/GRAFANA_VIEWS (same class as 037–046).
    # migration 048 (Issue #194): inventory_usage_day_overrides + rewrite
    # vw_inventory_order_assistant (override join) + vw_inventory_usage_day_audit.
    # Console /inventory day-grain audit — not model_* / no Grafana panel;
    # no new BQ_TARGETS/GRAFANA_VIEWS (same class as 037–047). Freshness of OA
    # still covered by existing vw_inventory_order_assistant target above.
    # migration 049 (Issue #206): vw_model_payroll_period adds recognition_bonus
    # + recognition_reason and folds recognition into est_total_pay / bonus_diff.
    # Same view already in GRAFANA_VIEWS — no new target.
    # migration 050 (Issue #213): adp_wage_rates.rate_source (earnings | pay_info |
    # roster_stub). Additive column on existing raw table — no new BQ_TARGETS /
    # GRAFANA_VIEWS (wage rates already feed model_labor_daily freshness above).
    # migration 041 (Issue #178 follow-up / PR #180): inventory_order_reco gains
    # delivery_date; vw_order_reco_{slot1,slot2,combined} + tvf_order_reco_* join
    # and filter by delivery_date (> today CT). No new BQ_TARGETS/GRAFANA_VIEWS —
    # same views already registered above (031/032); freshness still via refresh_date.
    # migration 042: vw_inventory_base_latest_daily + vw_inventory_order_assistant
    # prefer tub raw_text over box/case packaging when collapsing duplicate
    # display-name fields (two ClickUp "Mango" fields). Same views — no new targets.
    # migration 051 (Issue #215): vw_order_reco_next_dates closing-aware today
    # (include today until base inventory_closing_daily exists). Same view — no new target.
    # migration 052 (Issue #215): next_dates cap order_reco_max_slots (default 4);
    # tvf_order_reco_slot_n for slots ≥2. Console pivots N slots; Grafana combined
    # stays dual-slot — no new GRAFANA_VIEWS (031/032 targets unchanged).
    # migration 053 (Issue #218): adp_scheduled_shifts.hour_kind (worked | paid_pto).
    # Additive column on existing raw table — no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 054 (Issue #216): automations + automation_posts for Team Pulse
    # ClickUp schedule/history. Console-only config — not model_* / no Grafana panel;
    # no new BQ_TARGETS/GRAFANA_VIEWS (same class as recognition_bonuses / 033).
    # migration 087 (Issue #369): clickup_chat_messages / clickup_members /
    # clickup_sync_runs (ClickUp chat copy for the console Monthly recognition page)
    # + recognition_gift_cards (Square gift-card idempotency ledger). Console-only;
    # freshness is the page's own "last synced" — no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 088 (Issue #381): automations.followup_template for the
    # unavailability reminder's Thursday reply. Additive column on the 054 config
    # table — no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 094 (Issue #435): automations.lead_weeks + reminder defaults move to
    # drafts. Additive column on the 054 config table — no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 095 (Issue #447): clickup_mention_aliases maps payroll canonical →
    # ClickUp user_id for reminder chips when username fuzzy-match fails. Console /
    # Slack runtime edits (`/bhaga-cloud clickup-mention set|rm`); not model_* /
    # no Grafana panel — no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 055 (Issue #225): inventory_order_tub_overrides + rewrite
    # tvf_order_reco_slot1 / tvf_order_reco_slot_n for Manual pins on Estimated
    # dates. Console /inventory drawer — not model_* / no Grafana panel; freshness
    # still via inventory_order_reco refresh (031/032). No new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 067 (Issue #261): tvf_order_reco_slot_n QUALIFY latest refreshed_at
    # on s_prev; refresh_order_reco write-then-swap. Same TVF/table — no new targets.
    # migration 056 (Issue #227): square_transactions fulfillment + ops-clock
    # columns (pickup_at/deliver_at/ready_at/…, ops_at_local_iso, ops_date_local,
    # ops_hour_local). Additive on existing raw table — Sales Hour Aggregation
    # uses ops_* ; no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 057 (Issue #230): plaid_category_rules.from_mask / to_mask for
    # directional account-party matching. Additive columns on existing rules
    # table — Accounting console only; no new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 058 (Issue #240): inventory_current_qty_overrides + COALESCE into
    # vw_inventory_order_assistant.latest_reading. Console /inventory Current Qty
    # edit — not model_* / no Grafana panel; freshness via inventory_order_reco
    # refresh. No new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 093 (Issue #438): same view; override applies only until the next
    # closing, + current_qty_source column. No new BQ_TARGETS/GRAFANA_VIEWS.
    # migration 059 (Issue #251): employee_perks + rewrite vw_model_payroll_period
    # (PT tip-alloc UNION FT shifts; wage_rate, ot_hours, perks). Same view already
    # in GRAFANA_VIEWS — no new target.
    # migration 060 (Issue #251): perk_reason = id:dollars agg for multi-perk chips.
    # Same view — no new target.
    # migration 061 (Issue #251): hours/wages from adp_shifts, not tip-eligible hours.
    # Same view — no new target.
    # migration 062 (Issue #251): full ADP puncher roster + open hours through yesterday CT.
    # Same view — no new target.
    # migration 063 (Issue #251): 1:1 roster — biweek punchers (hours through yesterday)
    # plus carry 0h for recent punchers not in this window (terminated-but-listed).
    # Same view — no new target.
    # migration 064 (Issue #251): ADP half-up cents on hours×rate via NUMERIC ROUND
    # (FLOAT64 ROUND was $0.01 low on Ximena/Kayah). Same view — no new target.
    # migration 068 (Issue #267): employee_perks.pay_period ('' = recurring;
    # dated = once). Same vw_model_payroll_period — no new target.
    # (067 in prod _schema_migrations is order_reco_write_then_swap.)
    # migration 069 (Issue #267): vw_labor_daily_live + vw_labor_weekly_live
    # (current wage_rates × adp_shifts; Grafana panels 32/36 + console Labor/Home).
    # Registered in GRAFANA_VIEWS above.
    # migration 065–066 (Issue #251): payroll_draft_runs — last Start→Preview
    # status + preview_hours / preview_gross. Console /payroll only — not Grafana.
    # migration 080/081 (Issue #350): sp_refresh_order_reco replaces the TVF chain;
    # append-only inventory_order_reco_history / inventory_edit_log and the
    # inventory_order_reco_runs ledger (running → committed | superseded | failed,
    # latency = committed − running event_at). The runs ledger is the freshness
    # signal: every nightly writes a row, so an empty 2-day window means the
    # recompute stopped running.
    Target("inventory_order_reco_runs", "event_at", "refreshed_recently"),
    # migration 102 (Issue #593): plaid_category_edit_log — append-only history of
    # category rule / taxonomy / override edits. Written only when someone edits a
    # category, so it has no freshness target; Accounting console only — not Grafana.
    # migration 103 (Issue #599): inventory_pool_deliveries / inventory_pool_settings —
    # append-only HQ deliveries and settings for the Texas frozen-tub pool. Operator
    # input with no cadence; Inventory console only — not Grafana.
    # migration 107 (Issue #600): cashflow_estimates / cashflow_rules / cashflow_settings
    # are append-only operator input (rows only on an Accounting save), no cadence.
    # cashflow_forecast_snapshots is written nightly by cashflow-snapshot.yml, whose own
    # run status is the alert; the Accounting Track record shows any missed night.
    # Accounting console only — not Grafana.
]

# Tables/views referenced in dashboard.json that are NOT vw_* views and are
# therefore excluded from GRAFANA_VIEWS (Grafana queries them as model tables
# directly).  The sync test uses this allowlist to avoid false failures.
KNOWN_UNCHECKED_GRAFANA_REFS: frozenset[str] = frozenset({
    "model_tip_alloc_daily",   # panel 21 — Grafana reads this table directly
    "model_tip_alloc_period",  # panel 31 — Grafana reads this table directly
    "model_forecast_daily",    # panels 72/75 — Forecast vs Actual charts query the
                               # table directly (LEFT JOIN vw_model_labor_daily) so
                               # future forecast rows appear alongside historical actuals.
})

# ── Internal helpers ──────────────────────────────────────────────────────────


def _yesterday_chicago() -> datetime.date:
    tz = zoneinfo.ZoneInfo("America/Chicago")
    return (datetime.datetime.now(tz) - datetime.timedelta(days=1)).date()


def _iso_week(d: datetime.date) -> str:
    """Return ISO week string like '2026-W20' for a given date."""
    cal = d.isocalendar()
    return f"{cal.year}-W{cal.week:02d}"


@dataclass
class CheckResult:
    layer: str        # "bq" | "grafana"
    target: str
    present: bool
    rows: int | None = None
    max_date: str | None = None
    note: str = ""


def _check_punch_fixes_in_hours(store: str) -> CheckResult:
    """Punch fixes saved in ADP but absent from adp_punches (Issue #358) are
    missing from hours, labor and payroll — fail until a resync loads them."""
    try:
        from agents.bhaga.scripts.punch_fix_apply import missing_from_hours_sql

        rows = read_query(missing_from_hours_sql(store))
    except Exception as exc:  # noqa: BLE001
        return CheckResult("bq", "punch_fixes_in_hours", False, note=f"ERROR: {exc}")
    return CheckResult(
        "bq", "punch_fixes_in_hours", not rows, rows=len(rows),
        note="written fixes missing from adp_punches — Sync ADP" if rows else "",
    )


def _run_bq_target(t: Target, date: datetime.date, layer: str = "bq") -> CheckResult:
    """Execute a single BQ freshness query for the given target and date."""
    fq = f"`{_PROJECT}.{_DATASET}.{t.table}`"

    if t.mode == "exact":
        sql = (
            f"SELECT COUNT(*) AS c, CAST(MAX({t.date_column}) AS STRING) AS m"
            f" FROM {fq}"
            f" WHERE {t.date_column} = '{date.isoformat()}'"
        )
        note = ""
    elif t.mode == "iso_week":
        week = _iso_week(date)
        sql = (
            f"SELECT COUNT(*) AS c, MAX({t.date_column}) AS m"
            f" FROM {fq}"
            f" WHERE {t.date_column} = '{week}'"
        )
        note = f"week={week}"
    elif t.mode == "period_coverage":
        sql = (
            f"SELECT COUNT(*) AS c, CAST(MAX(period_start) AS STRING) AS m"
            f" FROM {fq}"
            f" WHERE period_start <= '{date.isoformat()}'"
            f" AND period_end >= '{date.isoformat()}'"
        )
        note = "covers date"
    elif t.mode == "date_prefix":
        # For a formatted-string column like "YYYY-MM-DD HH:MM" (Grafana display
        # columns, e.g. vw_order_assistant_table.Reported) — an exact match would
        # never hit since the time-of-day varies. Prefix match on the date part.
        sql = (
            f"SELECT COUNT(*) AS c, MAX({t.date_column}) AS m"
            f" FROM {fq}"
            f" WHERE {t.date_column} LIKE '{date.isoformat()}%'"
        )
        note = "prefix match"
    elif t.mode == "refreshed_recently":
        # For recompute-triggered tables (e.g. inventory_order_reco, refreshed
        # nightly + on every restock submit / order_reco_max_tubs change) the
        # date_column is a recompute timestamp, not a business date -- comparing
        # it against `date` (yesterday, Chicago) would false-fail whenever the
        # last recompute landed "today". Check recency against real now instead,
        # ignoring the `date` argument entirely.
        sql = (
            f"SELECT COUNT(*) AS c, MAX({t.date_column}) AS m"
            f" FROM {fq}"
            f" WHERE TIMESTAMP({t.date_column}) >="
            f" TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 2 DAY)"
        )
        note = "refreshed within 2 days"
    else:
        raise ValueError(f"Unknown CheckMode: {t.mode!r}")

    try:
        rows = read_query(sql)
    except Exception as exc:
        return CheckResult(layer, t.table, False, None, None, note=f"ERROR: {exc}")

    if not rows:
        return CheckResult(layer, t.table, False, 0, None, note=note)

    count = int(rows[0].get("c", 0) or 0)
    max_d = str(rows[0].get("m", "") or "").strip() or None
    return CheckResult(layer, t.table, count > 0, count, max_d, note=note)


def _check_schema_live() -> int:
    """Query INFORMATION_SCHEMA to verify all registry date columns exist in BQ.

    Catches drift that bypassed migrations (e.g. a view edited directly in BQ).
    Returns 0 on success, 1 if any column is missing.
    """
    all_targets: list[Target] = BQ_TARGETS + GRAFANA_VIEWS
    missing: list[str] = []
    errors: list[str] = []

    for t in all_targets:
        sql = (
            f"SELECT COUNT(*) AS c"
            f" FROM `{_PROJECT}.{_DATASET}.INFORMATION_SCHEMA.COLUMNS`"
            f" WHERE table_name = '{t.table}'"
            f" AND column_name = '{t.date_column}'"
        )
        try:
            rows = read_query(sql)
            count = int(rows[0]["c"]) if rows else 0
            if count == 0:
                missing.append(f"{t.table}.{t.date_column}")
        except Exception as exc:
            errors.append(f"{t.table}.{t.date_column}: {exc}")

    if errors:
        print("Schema check encountered errors (could not query INFORMATION_SCHEMA):")
        for e in errors:
            print(f"  WARN: {e}")

    if missing:
        print(
            "Schema check FAILED — these registry date columns are absent from BQ:"
        )
        for m in missing:
            print(f"  - {m}")
        print(
            "\nUpdate the Target registry in agents/bhaga/scripts/status.py"
            " to match the current schema."
        )
        return 1

    total = len(all_targets)
    print(
        f"Schema check PASSED — all {total} registry date columns exist in BQ."
    )
    return 0


def _print_table(results: list[CheckResult], *, date: datetime.date) -> None:
    """Print a compact freshness table to stdout."""
    W = {"layer": 8, "target": 34, "present": 8, "rows": 7, "max_date": 12, "note": 22}
    sep = "  "

    def _fmt(*vals: str) -> str:
        parts = []
        for val, width in zip(vals, W.values()):
            parts.append(str(val)[: width].ljust(width))
        return sep.join(parts).rstrip()

    header_line = _fmt("LAYER", "TARGET", "PRESENT?", "ROWS", "MAX-DATE", "NOTE")
    rule = "-" * len(header_line)

    print()
    print(f"  BHAGA freshness check — {date.isoformat()}")
    print(rule)
    print(header_line)
    print(rule)

    prev_layer = None
    for r in results:
        if prev_layer and r.layer != prev_layer:
            print()
        flag = "YES" if r.present else "NO "
        rows_s = str(r.rows) if r.rows is not None else "—"
        max_s = r.max_date or "—"
        print(_fmt(r.layer, r.target, flag, rows_s, max_s, r.note))
        prev_layer = r.layer

    print(rule)


def main(argv: list[str] | None = None) -> int:
    cli = argparse.ArgumentParser(
        description="Read-only BHAGA pipeline freshness checker.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Exit codes: 0 = all present, 1 = one or more layers missing the date,\n"
            "            2 = invocation / auth error."
        ),
    )
    cli.add_argument(
        "--store", default="palmetto",
        help="Store name (default: palmetto)",
    )
    cli.add_argument(
        "--date",
        help="Date to check YYYY-MM-DD (default: yesterday in America/Chicago)",
    )
    cli.add_argument(
        "--json", dest="as_json", action="store_true",
        help="Emit JSON output suitable for scripting / alerting",
    )
    cli.add_argument(
        "--check-schema", action="store_true",
        help=(
            "Query INFORMATION_SCHEMA to verify all registry date columns "
            "exist in live BQ, then exit.  Useful after schema migrations."
        ),
    )
    args = cli.parse_args(argv)

    # Resolve check date.
    if args.date:
        try:
            check_date = datetime.date.fromisoformat(args.date)
        except ValueError:
            print(f"ERROR: invalid --date {args.date!r} (expected YYYY-MM-DD)")
            return 2
    else:
        check_date = _yesterday_chicago()

    if args.check_schema:
        return _check_schema_live()

    # Load store profile.
    profile_path = _STORE_PROFILE_DIR / f"{args.store}.json"
    try:
        profile = json.loads(profile_path.read_text())
    except FileNotFoundError:
        print(f"ERROR: store profile not found: {profile_path}")
        return 2
    except json.JSONDecodeError as exc:
        print(f"ERROR: could not parse store profile {profile_path}: {exc}")
        return 2
    want_dataset = profile.get("bq_dataset", "bhaga")
    if want_dataset != _DATASET:
        print(f"ERROR: store {args.store} lives in dataset {want_dataset}, not {_DATASET}. "
              f"Re-run with BHAGA_BQ_DATASET={want_dataset}.")
        return 2

    results: list[CheckResult] = []

    # ── Layer 0: BQ data_window_end (derived from square_transactions) ────────
    # Always derived from MAX(square_transactions.date_local); store_config is
    # never consulted for this key (see core.store_config._DERIVED_KEYS and the
    # 2026-06-15 stale-row incident).
    try:
        from core.store_config import resolve_data_window_end as _resolve_dwe
        dwe_raw = (_resolve_dwe(args.store) or "").strip()
        present = dwe_raw == check_date.isoformat()
        results.append(CheckResult(
            "bq", "data_window_end", present,
            rows=None, max_date=dwe_raw or None, note="MAX(square_transactions.date_local)",
        ))
    except Exception as _exc:
        results.append(CheckResult("bq", "data_window_end", False, None, None, note=f"ERROR: {_exc}"))

    # ── Layer 2: BigQuery model + raw tables ──────────────────────────────────
    for t in BQ_TARGETS:
        results.append(_run_bq_target(t, check_date, layer="bq"))
    results.append(_check_punch_fixes_in_hours(args.store))

    # ── Layer 3: Grafana BI contract views ────────────────────────────────────
    for t in GRAFANA_VIEWS:
        results.append(_run_bq_target(t, check_date, layer="grafana"))

    # Verdict.
    missing = [r for r in results if not r.present]

    if args.as_json:
        payload = {
            "date": check_date.isoformat(),
            "store": args.store,
            "grafana_dashboard": GRAFANA_DASHBOARD_URL,
            "verdict": "OK" if not missing else "MISSING",
            "results": [
                {
                    "layer": r.layer,
                    "target": r.target,
                    "present": r.present,
                    "rows": r.rows,
                    "max_date": r.max_date,
                    "note": r.note,
                }
                for r in results
            ],
        }
        print(json.dumps(payload, indent=2))
    else:
        _print_table(results, date=check_date)
        print()
        print(f"  Operator console: {GRAFANA_DASHBOARD_URL}")
        print()
        if not missing:
            print(
                f"  VERDICT: ALL PRESENT — {check_date.isoformat()} landed in"
                " BigQuery and the console views."
            )
        else:
            print(
                f"  VERDICT: MISSING — {len(missing)} target(s) lack data"
                f" for {check_date.isoformat()}:"
            )
            for r in missing:
                print(f"    - [{r.layer}] {r.target}")

    return 0 if not missing else 1


if __name__ == "__main__":
    raise SystemExit(main())
