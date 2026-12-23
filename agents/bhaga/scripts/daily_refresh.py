#!/usr/bin/env python3
"""BHAGA daily refresh orchestrator (incremental).

End-to-end nightly flow:
    1. Read `data_window_end` from the Model sheet's `config` tab.
    2. Compute gap window = [data_window_end + 1 .. refresh_date].
       If gap is empty (already covered), no scrape needed.
    3. Scrape Square Transactions CSV for the gap, then dedupe-append rows
       into the canonical master CSV (transactions-master.csv).
    4. Scrape ADP Timecard XLSX for pay periods overlapping the gap.
       (Skipped via --skip-timecard until iframe selectors are calibrated.)
    5. (When --include-rates) Scrape ADP Earnings & Hours V1 XLSX.
       Defaults: ON only on Mondays and Tuesdays.
    6. Parse the just-downloaded scrape exports straight into BigQuery as the
       primary sink via backfill_from_downloads (BHAGA_DATASTORE=bigquery). BQ is
       the system of record for raw data.
    6b. Render raw Google Sheets (bhaga_adp_raw, bhaga_square_raw) as projections
       from BQ via render_raw_sheet_from_bq (non-fatal; BQ is canonical).

DATA ARCHITECTURE — BigQuery is the SINGLE SOURCE OF TRUTH (read this first):
    upstream portal (Square / ADP / ClickUp)
        → Playwright/API scrape (browser writes a transient export file to
          extracted/downloads/ — Square/ADP have no row API, so a local file is
          unavoidable; it is ephemeral scratch, never a source of truth)
        → backfill_from_downloads parses that file → BQ raw tables (MERGE upsert;
          or TRUNCATE-then-load for a fresh full-history scrape, see --replace)
        → model computed FROM BQ (materialize_model_bq) and Sheets/Grafana are
          read-only PROJECTIONS of BQ.

    GCS is NOT part of any data pipeline. It is never read as a data source and
    no scrape data files are written to it. GCS holds ONLY:
        • trusted-device browser sessions (storage_state) → skip 2FA next run
        • failure evidence (screenshots + DOM) for postmortems
    Do not reintroduce GCS data uploads/downloads here — that was the old
    scrape→Sheets→GCS→BQ-mirror path this PR retired (it created dual writers
    and Sheet/BQ drift). If you need to "rebuild from scratch", re-scrape into BQ
    (--replace), do NOT restore data from GCS.
    7. Run update_model_sheet to refresh the 8 Model workbook tabs:
       config, daily, labor_daily, labor_weekly, labor_period,
       tip_alloc_period, tip_alloc_daily, period_summary.
       (Reads from raw sheets, NOT local files.)
    8. Run process_reviews to fetch Google reviews from ClickUp, allocate
       bonuses, write google_reviews to BQ (primary), and rebuild
       review_bonus_period on the Model sheet.
       (Skippable via --skip-reviews; idempotent on rerun.)
    8b. Render reviews Sheet tab from google_reviews BQ (non-fatal; BQ is canonical).
    9. Send success heartbeat to BHAGA Slack DM.

INCREMENTAL CONTRACT (per skill spec):
    - The Model sheet's config tab is the source of truth for "what we've
      already pulled". Never re-scrape what we already have.
    - refresh_date defaults to today_ct because the shop closes by 8 PM CT
      and nightly fires at 21:00 CT, so today is complete by then.
    - To rebuild from scratch: delete extracted/downloads/transactions-master.csv
      AND reset data_window_end in the config tab to data_window_start.

On any step failure: capture step name + exception + traceback, fire a
failure_alert DM, and exit non-zero so the launchd wrapper does NOT write
the success marker (the next 15-min wakeup will retry).

CLI:
    python3 -m agents.bhaga.scripts.daily_refresh --store palmetto
    python3 -m agents.bhaga.scripts.daily_refresh --store palmetto --date 2026-05-16
    python3 -m agents.bhaga.scripts.daily_refresh --store palmetto --skip-rates
    python3 -m agents.bhaga.scripts.daily_refresh --store palmetto --include-rates
    python3 -m agents.bhaga.scripts.daily_refresh --store palmetto --dry-run
"""

from __future__ import annotations

import argparse
import collections
import concurrent.futures
import csv
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.parse
import urllib.request
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from zoneinfo import ZoneInfo

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[3]))

import functools

from agents.bhaga.notify import (
    failure_alert,
    info_ping,
    otp_skipped_alert,
    ready_request,
    scrape_concurrency_alert,
    success_heartbeat,
)
from agents.bhaga.scripts import model_semantics, otp_gate
from agents.bhaga.scripts.gcs_cache import (
    evidence_prefix,
)
from core.config_loader import refresh_access_token, resolve_sheet_id
from skills.adp_run_automation.payroll_draft_backend import preview_matches
from skills.bhaga_config.dates import coerce_iso_date
from skills.bhaga_config.state_adapter import (
    clear_pending_otp as _adapter_clear_pending_otp,
    clear_pipeline_halt as _adapter_clear_pipeline_halt,
    clear_step as _adapter_clear_step,
    get_pending_otp as _adapter_get_pending_otp,
    get_pipeline_halt as _adapter_get_pipeline_halt,
    mark_step_done as _adapter_mark_step_done,
    record_step_failure as _adapter_record_step_failure,
    run_state_dir as _adapter_run_state_dir,
    save_pending_otp as _adapter_save_pending_otp,
    set_pipeline_halt as _adapter_set_pipeline_halt,
    step_already_done as _adapter_step_already_done,
)

# Distinct main() exit codes so monitoring can tell the three "stopped" reasons
# apart: 0 = success OR a clean OTP-pending wait; 1 = a step/verification
# failure (the wrapper retries); EXIT_HALTED = the circuit breaker is tripped on
# known-bad output and refuses to repeat it until cleared.
EXIT_HALTED = 3
# NOTE: Square/ADP scrape + browser imports are intentionally LAZY (inside the
# functions that scrape) so that importing daily_refresh — e.g. for its pure
# verification contract (MODEL_VERIFY_MIN_ROWS, assert_model_tabs_populated,
# is_refresh_date_complete) — never pulls in patchright or any login/OTP code.
# This is what lets the sandbox e2e runner compose update_model_sheet without a
# scrape module ever entering its import graph.

PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[3]
STORE_PROFILES = PROJECT_ROOT / "agents" / "bhaga" / "knowledge-base" / "store-profiles"
DOWNLOAD_DIR = PROJECT_ROOT / "extracted" / "downloads"
MASTER_TXN_CSV = DOWNLOAD_DIR / "transactions-master.csv"
CT = ZoneInfo("America/Chicago")
PAYROLL_DRAFT_STATUS_PATH = pathlib.Path("/tmp/jarvis-adp-payroll-draft.status.json")


def write_payroll_draft_status(state: str, **extra) -> None:
    payload = {"state": state, **extra}
    try:
        PAYROLL_DRAFT_STATUS_PATH.write_text(json.dumps(payload) + "\n")
    except OSError as exc:
        print(f"[adp_payroll_draft] BREADCRUMB status_write_failed {exc}")


def _load_profile(store: str) -> dict:
    return json.loads((STORE_PROFILES / f"{store}.json").read_text())


def _snapshot_store_hours(store: str) -> None:
    """Copy the store's Square opening hours into BQ (Labor page fallback). Never fatal."""
    try:
        from skills.square_api import location_hours  # noqa: PLC0415
        profile = json.loads((STORE_PROFILES / f"{store}.json").read_text())
        location_id = (profile.get("square") or {}).get("location_id")
        if not location_id:
            print(f"[store_hours] SKIP store={store}: no square.location_id in profile")
            return
        n = location_hours.snapshot(store, location_id, datetime.datetime.now(CT).date())
        print(f"[store_hours] store={store} location={location_id} rows={n}")
    except Exception as exc:  # noqa: BLE001
        print(f"[store_hours] WARN store={store}: snapshot failed (Labor page keeps the "
              f"last copy): {type(exc).__name__}: {exc}", file=sys.stderr)


def _assert_store_targets(store: str) -> None:
    """Refuse to run when the env points this store at another store's data.

    Each store owns a BQ dataset, a Firestore run-state collection and a
    scrape-cache bucket (store profile). A mismatch would write one store's
    rows or markers into the other's. Sandbox runs have their own guards.
    """
    if os.environ.get("BHAGA_SHEET_MODE", "").lower() == "staging":
        return
    # Read directly: _load_profile marks entry into the nightly path for tests.
    profile = json.loads((STORE_PROFILES / f"{store}.json").read_text())
    bucket = os.environ.get("BHAGA_GCS_CACHE_BUCKET", "bhaga-scrape-cache")
    targets = {
        "dataset": (os.environ.get("BHAGA_BQ_DATASET", "bhaga"),
                    profile.get("bq_dataset", "bhaga")),
        "collection": (os.environ.get("BHAGA_FIRESTORE_COLLECTION", "runs"),
                       profile.get("firestore_collection", "runs")),
        "bucket": (bucket, profile.get("gcs_cache_bucket", "bhaga-scrape-cache")),
        "write_bucket": (os.environ.get("BHAGA_GCS_CACHE_WRITE_BUCKET", bucket),
                         profile.get("gcs_cache_bucket", "bhaga-scrape-cache")),
    }
    wrong = {k: v for k, v in targets.items() if v[0] != v[1]}
    if wrong:
        detail = " ".join(f"{k}={got} expected={want}" for k, (got, want) in wrong.items())
        raise SystemExit(f"[daily_refresh] BREADCRUMB store_target_mismatch store={store} {detail}")


def _today_ct() -> datetime.date:
    """The current CT date. Used as the inclusive refresh_date.

    Nightly fires at 21:00 CT, which is AFTER the shop's 20:00 CT close,
    so today is a complete business day and safe to pull."""
    return datetime.datetime.now(CT).date()


def _read_data_window_end_from_sheet(
    *, spreadsheet_id: str, store: str
) -> tuple[datetime.date | None, bool]:
    """Read the `data_window_end` value from the Model sheet's config tab.

    Returns ``(prev_end, cell_was_empty)``:
      - ``prev_end`` is the parsed ``datetime.date`` when the cell holds a
        valid ISO date, an apostrophe-prefixed ISO date, or a Sheets
        date-serial that recovers cleanly via ``coerce_iso_date``.
      - ``prev_end`` is ``None`` when the cell is either empty OR genuinely
        unparseable; the second tuple slot ``cell_was_empty`` disambiguates
        these two cases so Layer C (compute_gap_window) can fresh-install
        in the empty branch but hard-error in the unparseable branch
        (we refuse to silently trigger a 60-day Square re-scrape).
      - Both ``None, True`` is also returned when the entire config tab
        is unreadable (network error, missing tab) — treated as fresh
        install for the legacy code path.
    """
    token = refresh_access_token(store)
    rng = urllib.parse.quote("config!A1:C200", safe="!:")
    url = (
        f"https://sheets.googleapis.com/v4/spreadsheets/"
        f"{spreadsheet_id}/values/{rng}"
    )
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read())
    except Exception as exc:  # noqa: BLE001
        print(f"  [config-read] could not read config tab: {exc}")
        return None, True
    for row in data.get("values", []):
        if row and row[0] == "data_window_end":
            raw = row[1] if len(row) >= 2 else ""
            iso = coerce_iso_date(raw)
            if iso is not None:
                return datetime.date.fromisoformat(iso), False
            # The key exists. Distinguish "empty cell" from
            # "cell holds something we can't parse".
            cell_was_empty = not (
                isinstance(raw, str) and raw.strip().lstrip("'").strip()
            )
            if not cell_was_empty:
                print(
                    f"  [config-read] data_window_end has unparseable value: {raw!r}"
                )
            return None, cell_was_empty
    return None, True


def ingested_dates(
    gap_start: datetime.date,
    refresh_date: datetime.date,
    extra_windows: Sequence[tuple[datetime.date | None, datetime.date | None]] = (),
) -> list[str]:
    """Every date this run could have rewritten raw data for.

    The scoped model write (``BHAGA_SCOPED_MATERIALIZE``) only rebuilds the
    grain units named here, so this list has to be at least as wide as the
    ingest. It used to be just ``refresh_date`` while ingest covered the whole
    gap window, which meant a catch-up run laid fresh raw data under stale model
    rows for every day but the last — invisible, because each table still had
    exactly one row per key (Issue #295).

    Source-specific overrides (``--square-from``, ``--adp-from/--adp-to``, the
    unified ``--from/--to``) can reach outside the gap window, so they *widen*
    it here rather than being assumed to fall inside it. Widening is cheap: a
    date whose raw data did not change re-materializes to the same values,
    because the computation is full-history either way and only the write is
    scoped. Narrowing is what loses data.

    Pure function so the scope/ingest agreement can be unit-tested without
    standing up Playwright/BQ/Slack.
    """
    start, end = gap_start, refresh_date
    for win_start, win_end in extra_windows:
        if win_start is not None and win_start < start:
            start = win_start
        if win_end is not None and win_end > end:
            end = win_end
    if end < start:
        # An empty gap (nothing to scrape) still materializes the day it ran for.
        return [refresh_date.isoformat()]
    return [
        (start + datetime.timedelta(days=offset)).isoformat()
        for offset in range((end - start).days + 1)
    ]


def open_pay_period_start(profile: dict, refresh_date: datetime.date) -> datetime.date | None:
    """First day of the pay period after the latest closed one (None if unknown).

    The nightly reloads the whole open period's Timecard, so a punch note the
    operator adds days later (Issue #343 admin punches) changes raw data for a
    date outside gap_start..refresh_date; the scoped model write must reach it.
    """
    adp = profile.get("adp_run", {})
    anchor = adp.get("pay_periods_anchor_end_date")
    if not anchor:
        return None
    from agents.bhaga.scripts import update_model_sheet  # noqa: PLC0415
    _, closed_end = update_model_sheet.most_recent_closed_period(
        anchor_end_date=anchor, pay_frequency=adp.get("pay_frequency", ""), today=refresh_date,
    )
    return closed_end + datetime.timedelta(days=1)


def rate_change_window_start(
    earliest_change: datetime.date | None, closed_period_start: datetime.date | None,
) -> datetime.date | None:
    """How far back tonight's rate changes reach the model (None = not at all).

    The model prices every date at today's rate, and the open-period rebuild
    stops at the open period. A correction ADP dates into the last closed period
    (pay_info "Added on", or the paid period an earnings rate came from) would
    otherwise leave that period's labor $ and solo-premium eligibility stale.
    Clamped to the last closed period: wage history never back-dates further.
    """
    if earliest_change is None:
        return None
    if closed_period_start is not None and earliest_change < closed_period_start:
        return closed_period_start
    return earliest_change


def model_scope_from_env() -> datetime.date | None:
    """``BHAGA_MODEL_SCOPE_FROM`` — set by a deploy whose PR changed model code,
    so days built by the old code are rebuilt (scripts/detect_gap_dates.py)."""
    raw = os.environ.get("BHAGA_MODEL_SCOPE_FROM", "").strip()
    return datetime.date.fromisoformat(raw) if raw else None


def _rate_change_floor(
    profile: dict, refresh_date: datetime.date, since_utc: datetime.datetime,
) -> datetime.date | None:
    try:
        from skills.adp_run_automation.wage_rate_history import earliest_change_since  # noqa: PLC0415
        from agents.bhaga.scripts import update_model_sheet  # noqa: PLC0415

        earliest = earliest_change_since(since_utc)
        adp = profile.get("adp_run", {})
        closed_start = None
        if adp.get("pay_periods_anchor_end_date"):
            closed_start, _ = update_model_sheet.most_recent_closed_period(
                anchor_end_date=adp["pay_periods_anchor_end_date"],
                pay_frequency=adp.get("pay_frequency", ""), today=refresh_date,
            )
        floor = rate_change_window_start(earliest, closed_start)
    except Exception as exc:  # noqa: BLE001
        print(f"[materialize_model_bq] BREADCRUMB rate_change_scope_failed "
              f"err={type(exc).__name__}: {exc}")
        return None
    if floor is not None:
        print(f"[materialize_model_bq] BREADCRUMB rate_change_scope from={floor} "
              f"earliest_change={earliest}")
    return floor


def compute_gap_window(
    prev_end: datetime.date | None,
    cell_was_empty: bool,
    data_start: datetime.date,
    refresh_date: datetime.date,
) -> tuple[datetime.date, str]:
    """Decide what date range Square needs to scrape this run.

    Pure function — extracted from ``main()`` so it can be unit-tested
    without standing up Sheets/Playwright/Slack side effects.

    Returns ``(gap_start, gap_source)``. ``gap_source`` is a short
    human-readable label that lands in the refresh log so operators
    can tell at a glance which branch fired.

    Branches:
      - ``prev_end`` set → incremental: gap_start = prev_end + 1 day.
      - ``prev_end`` is None AND cell_was_empty → fresh install: scrape
        from ``data_start`` (the store profile's first-data-window).
      - ``prev_end`` is None AND NOT cell_was_empty → the config cell
        holds something that even ``coerce_iso_date`` can't recover.
        Hard-error rather than silently fall back to a 60-day Square
        re-scrape (which costs the API budget AND a fresh 2FA round-
        trip). See ``seamless_bhaga_refresh`` Layer C for the
        rationale.

    Raises ``SystemExit`` on the unparseable+non-empty case. The
    message contains the literal phrase
    ``"60-day Square re-scrape"`` so a regression test can grep it.
    """
    if prev_end is not None:
        return prev_end + datetime.timedelta(days=1), (
            f"sheet.data_window_end={prev_end} + 1"
        )
    if cell_was_empty:
        return data_start, f"fresh install -> data_start={data_start}"
    raise SystemExit(
        "[daily_refresh] FATAL: bhaga_model > config.data_window_end "
        "is set but unparseable. Refusing to fall back to fresh-install "
        "because that would trigger a 60-day Square re-scrape + fresh 2FA. "
        "Inspect the config cell (it's likely a date-serial integer like "
        "'46162' — coerce_iso_date should normally recover it, so this "
        "is true junk) and rerun."
    )


def _consolidate_into_master(
    *, gap_csv: pathlib.Path, master_csv: pathlib.Path = MASTER_TXN_CSV
) -> tuple[int, int]:
    """Merge a freshly-downloaded gap CSV into the canonical master CSV.

    Strategy:
      - If master doesn't exist yet, the gap CSV becomes the master verbatim.
      - Otherwise, read both, dedupe by `Transaction ID` (Square's primary
        key), keep ALL master rows + any gap rows whose ID is not in master,
        and write back in original column order.

    Returns (rows_in_master_after, rows_added_from_gap).
    """
    if not gap_csv.exists():
        raise FileNotFoundError(f"gap CSV not found: {gap_csv}")

    if not master_csv.exists():
        master_csv.parent.mkdir(parents=True, exist_ok=True)
        master_csv.write_bytes(gap_csv.read_bytes())
        with master_csv.open("r", newline="") as fh:
            n = sum(1 for _ in csv.reader(fh)) - 1  # minus header
        return (max(n, 0), max(n, 0))

    with master_csv.open("r", newline="") as fh:
        master_rows = list(csv.DictReader(fh))
    with gap_csv.open("r", newline="") as fh:
        gap_reader = csv.DictReader(fh)
        fieldnames = gap_reader.fieldnames or []
        gap_rows = list(gap_reader)

    id_col = "Transaction ID"
    if id_col not in fieldnames:
        raise RuntimeError(
            f"Expected '{id_col}' column in gap CSV; got {fieldnames}"
        )

    existing_ids = {row.get(id_col, "") for row in master_rows if row.get(id_col)}
    new_rows = [r for r in gap_rows if r.get(id_col) and r[id_col] not in existing_ids]

    merged = master_rows + new_rows
    with master_csv.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fieldnames)
        w.writeheader()
        w.writerows(merged)

    return (len(merged), len(new_rows))


def _should_run_rates(*, override: str | None) -> bool:
    """Default: only Mon/Tue (Pythonic weekday: 0=Mon, 1=Tue).
    The default Palmetto pay period ends on Sunday, so rate scrapes the next
    two days catch the freshly-issued Credit Card Tips Owed lines."""
    if override == "yes":
        return True
    if override == "no":
        return False
    today = datetime.datetime.now(CT).date()
    return today.weekday() in {0, 1}


def _adp_payroll_draft_env_on() -> bool:
    return os.environ.get("BHAGA_ADP_PAYROLL_DRAFT", "").strip().lower() in {
        "1", "true", "yes", "on",
    }


def period_end_payroll_draft_bounds(
    refresh_date: datetime.date,
    *,
    closed_start: datetime.date,
    closed_end: datetime.date,
) -> tuple[datetime.date, datetime.date] | None:
    """Run once the calendar day after the biweek Sunday.

    Palmetto periods end Sunday. Dedicated ``bhaga-payroll-draft`` at
    07:00 CT Monday uses ``refresh_date`` = that Monday, so
    ``refresh_date == closed_end + 1 day``. Sunday punches are in BQ
    (from Sunday 21:30 nightly). Mid-biweek Mondays and Tuesday+ skip.
    ``bhaga-nightly`` (21:30 CT) never calls this path.
    """
    if closed_end == refresh_date - datetime.timedelta(days=1):
        return closed_start, closed_end
    return None


def _explicit_payroll_period_from_env() -> tuple[datetime.date, datetime.date] | None:
    """Console unpaid-period override. Both env vars or neither."""
    start_raw = os.environ.get("BHAGA_PAYROLL_PERIOD_START", "").strip()
    end_raw = os.environ.get("BHAGA_PAYROLL_PERIOD_END", "").strip()
    if not start_raw and not end_raw:
        return None
    if not start_raw or not end_raw:
        raise ValueError(
            "BHAGA_PAYROLL_PERIOD_START and BHAGA_PAYROLL_PERIOD_END "
            "must both be set"
        )
    start = datetime.date.fromisoformat(start_raw)
    end = datetime.date.fromisoformat(end_raw)
    if start > end:
        raise ValueError(f"period start {start} after end {end}")
    return start, end


def _rebuild_stale_solo_hours(store: str, period_start: str, period_end: str) -> list[str]:
    """Re-materialize period dates whose solo hours lag the punches.

    The draft-only job skips the model refresh, so a punch synced after the last
    materialize left the premium unkeyed until someone re-ran it by hand. A failed
    rebuild leaves the gap in place and the draft reports it, never keys on it.
    """
    from skills.adp_run_automation.payroll_draft_backend import (  # noqa: PLC0415
        punch_self_overlaps,
        solo_coverage_gap,
    )

    gap = solo_coverage_gap(
        period_start, period_end,
        overlaps=punch_self_overlaps(period_start, period_end),
    )
    dates = [d for d in gap if d != "unknown"]
    if not dates:
        return []
    print(f"[adp_payroll_draft] BREADCRUMB solo_hours_rebuild dates={','.join(dates)}")
    try:
        from agents.bhaga.scripts import materialize_model_bq as _mmb  # noqa: PLC0415

        _mmb.materialize(store, dates=dates)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB solo_hours_rebuild_failed {exc!r}")
        return []
    return dates


def _open_payroll_drafts(store: str) -> list[dict]:
    """Drafts of unpaid periods that closed in the last 10 days.

    Ok runs, failed runs (ADP may still hold an older keying) and runs stuck in
    ``running`` for over 2h (the job died). A live ``running`` row is left
    alone so two jobs never key the same draft.
    """
    from core.datastore import fq, read_query  # noqa: PLC0415

    return read_query(
        f"""
        SELECT FORMAT_DATE('%F', d.period_start) AS period_start,
               FORMAT_DATE('%F', d.period_end) AS period_end,
               d.status, d.error, d.packet_hours, d.packet_pay,
               d.attempt_hours, d.attempt_pay, d.fail_count,
               d.preview_hours, d.preview_gross
        FROM {fq('payroll_draft_runs')} d
        LEFT JOIN {fq('vw_model_period_summary')} s
          ON s.period_start = d.period_start AND s.period_end = d.period_end
        WHERE d.store = '{store}' AND s.adp_total_paid IS NULL
          AND (
            (d.status = 'ok' AND d.packet_hours IS NOT NULL)
            OR d.status = 'fail'
            OR (d.status = 'running'
                AND d.started_at_utc < TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 2 HOUR))
          )
          AND d.period_end >= DATE_SUB(CURRENT_DATE('America/Chicago'), INTERVAL 10 DAY)
        ORDER BY d.period_end
        """
    )


def _execution_store(execution: dict) -> str:
    """Store an execution runs for: ``BHAGA_STORE`` env wins over ``--store`` (as in main)."""
    containers = (execution.get("template") or {}).get("containers") or []
    for c in containers:
        for e in c.get("env") or []:
            if e.get("name") == "BHAGA_STORE" and e.get("value"):
                return e["value"]
    for c in containers:
        args = c.get("args") or []
        if "--store" in args[:-1]:
            return args[args.index("--store") + 1]
    return "palmetto"


def _other_execution_running(store: str) -> str | None:
    """Name of another unfinished ``bhaga-daily-refresh`` execution for ``store``, else None.

    Stores run independently, so only the same store's runs count (each has
    its own dataset and draft). An unreadable list counts as busy.
    """
    from agents.bhaga.scripts.adp_schedule_write import fetch_job_executions  # noqa: PLC0415

    own = os.environ.get("CLOUD_RUN_EXECUTION", "")
    try:
        executions = fetch_job_executions()
    except Exception as exc:  # noqa: BLE001
        return f"unknown ({exc!r})"
    for e in executions:
        name = (e.get("name") or "").rsplit("/", 1)[-1]
        if not e.get("completionTime") and name and name != own and _execution_store(e) == store:
            return name
    return None


def _failed_at_preview(d: dict) -> bool:
    """The run signed in and opened the draft; only Preview did not load."""
    err = d.get("error") or ""
    return d.get("status") == "fail" and (err == "no_preview" or "preview_wait_timeout" in err)


def _same_totals(hours: float, pay: float, ref_hours, ref_pay) -> bool:
    if ref_hours is None or ref_pay is None:
        return False
    return abs(hours - float(ref_hours)) < 0.005 and abs(pay - float(ref_pay)) < 0.005


def _draft_prior_fails(d: dict, hours: float, pay: float) -> int | None:
    """Earlier failed attempts of these totals; ``None`` means ADP already has them.

    An ok draft keyed from the same totals is current only if its Preview
    agreed with them; one that did not is retried as a failed attempt. A
    failure counts only against the totals it tried — new totals start a
    fresh 3 attempts.
    """
    if d.get("status") == "ok":
        if not _same_totals(hours, pay, d.get("packet_hours"), d.get("packet_pay")):
            return 0
        if preview_matches(
            d.get("packet_hours"), d.get("packet_pay"),
            d.get("preview_hours"), d.get("preview_gross"),
        ):
            return None
        # Rows written before mismatches counted carry fail_count 0.
        return max(int(d.get("fail_count") or 0), 1)
    if _same_totals(hours, pay, d.get("attempt_hours"), d.get("attempt_pay")):
        return int(d.get("fail_count") or 1)
    return 0


def _refresh_stale_payroll_drafts(store: str, *, materialize_first: bool = True) -> list[dict]:
    """Re-run an In Progress ADP draft until it matches the console totals.

    A punch fix or late timecard after the Monday draft left ADP keyed from the
    old hours until someone pressed the button again. Resume only: a submitted
    payroll (nothing In Progress) or another period's draft is left untouched.
    A run that stopped before Preview is retried, up to ``DRAFT_ATTEMPTS`` per
    set of totals across jobs (#579). ``materialize_first=False`` (hourly
    reconcile) reads the view as /payroll does and rebuilds only when it moved.
    ``BHAGA_PAYROLL_DRAFT_AUTO_REFRESH=0`` turns it off. Never raises.
    """
    if os.environ.get("BHAGA_PAYROLL_DRAFT_AUTO_REFRESH", "").strip().lower() in {
        "0", "false", "no", "off",
    }:
        return []
    os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
    try:
        drafts = _open_payroll_drafts(store)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB draft_refresh_check_failed {exc!r}")
        return []
    print(
        f"[adp_payroll_draft] BREADCRUMB draft_refresh_check store={store} open={len(drafts)} "
        f"periods={','.join(str(d['period_start']) for d in drafts) or '-'}"
    )
    from agents.bhaga.scripts import materialize_model_bq as _mmb  # noqa: PLC0415
    from skills.adp_run_automation.payroll_draft_backend import (  # noqa: PLC0415
        DRAFT_ATTEMPTS,
        _load_view_rows,
        draft_packet_totals,
        run_draft_until_preview,
    )

    results: list[dict] = []
    for d in drafts:
        ps, pe = d["period_start"], d["period_end"]
        if not materialize_first and d.get("status") == "fail" and not _failed_at_preview(d):
            # A sign-in failure can text another OTP; the next Sync ADP retries it.
            print(
                f"[adp_payroll_draft] BREADCRUMB reconcile_skip_signin_fail period={ps}..{pe} "
                f"error={(d.get('error') or '')[:80]!r}"
            )
            continue
        try:
            start = datetime.date.fromisoformat(ps)
            days = (datetime.date.fromisoformat(pe) - start).days + 1
            dates = [(start + datetime.timedelta(days=i)).isoformat() for i in range(days)]
            # Tips and solo hours follow the hours; the timecard-only sync
            # loads hours without the model, so rebuild the period first.
            if materialize_first:
                _mmb.materialize(store, dates=dates)
            rows = _load_view_rows(ps, pe)
            hours, pay = draft_packet_totals(store, rows)
            prior_fails = _draft_prior_fails(d, hours, pay)
            if prior_fails is None:
                print(
                    f"[adp_payroll_draft] BREADCRUMB draft_current period={ps}..{pe} "
                    f"keyed={d.get('packet_hours')}h/${d.get('packet_pay')} matches now"
                )
                continue
            if not materialize_first:
                _mmb.materialize(store, dates=dates)
                rows = _load_view_rows(ps, pe)
                hours, pay = draft_packet_totals(store, rows)
                prior_fails = _draft_prior_fails(d, hours, pay)
                if prior_fails is None:
                    continue
            if prior_fails >= DRAFT_ATTEMPTS:
                print(
                    f"[adp_payroll_draft] BREADCRUMB draft_gave_up period={ps}..{pe} "
                    f"fails={prior_fails} now={hours}h/${pay} — waiting for new "
                    "totals or Run ADP preview"
                )
                continue
            print(
                f"[adp_payroll_draft] BREADCRUMB draft_stale period={ps}..{pe} "
                f"status={d.get('status')} keyed={d.get('packet_hours')}h/${d.get('packet_pay')} "
                f"now={hours}h/${pay} preview={d.get('preview_hours')}h/${d.get('preview_gross')} "
                f"attempt={prior_fails + 1}/{DRAFT_ATTEMPTS} — re-running the In Progress draft"
            )
            results.append(
                run_draft_until_preview(
                    prior_fails=prior_fails,
                    store=store,
                    period_start=ps,
                    period_end=pe,
                    dry_run=False,
                    allow_prod_draft=True,
                    keep_draft=True,
                    view_rows=rows,
                    hold_seconds=0,
                    allow_start=False,
                    resume_only=True,
                )
            )
        except Exception as exc:  # noqa: BLE001
            print(
                f"[adp_payroll_draft] BREADCRUMB draft_refresh_failed "
                f"period={ps}..{pe} err={exc!r}"
            )
    return results


def _maybe_run_period_end_payroll_draft(
    *,
    store: str,
    refresh_date: datetime.date,
    profile: dict,
    dry_run: bool,
) -> dict | None:
    """Flagged Start→Preview; leave In Progress. Never Approve/Save/Delete.

    Used by ``BHAGA_PAYROLL_DRAFT_ONLY`` (Monday 07:00 scheduler + console
    button). Not invoked from ``bhaga-nightly``. Operator submits in ADP.
    """
    if not _adp_payroll_draft_env_on():
        print(
            "[adp_payroll_draft] SKIPPED — BHAGA_ADP_PAYROLL_DRAFT unset "
            f"(refresh_date={refresh_date.isoformat()})"
        )
        return None
    explicit = _explicit_payroll_period_from_env()
    if explicit is not None:
        ps, pe = explicit
    else:
        adp = profile.get("adp_run") or {}
        anchor = adp.get("pay_periods_anchor_end_date")
        freq = adp.get("pay_frequency", "Biweekly")
        if not anchor:
            print("[adp_payroll_draft] BREADCRUMB skip no pay_periods_anchor_end_date")
            return None
        from agents.bhaga.scripts import update_model_sheet as _ums  # noqa: PLC0415

        closed_start, closed_end = _ums.most_recent_closed_period(
            anchor_end_date=anchor, pay_frequency=freq, today=refresh_date,
        )
        window = period_end_payroll_draft_bounds(
            refresh_date, closed_start=closed_start, closed_end=closed_end,
        )
        if window is None:
            print(
                f"[adp_payroll_draft] SKIPPED — not first day after close "
                f"refresh_date={refresh_date.isoformat()} "
                f"closed={closed_start.isoformat()}..{closed_end.isoformat()}"
            )
            return None
        ps, pe = window
    print(
        f"[adp_payroll_draft] BREADCRUMB period_end_hook "
        f"store={store} period={ps.isoformat()}..{pe.isoformat()} "
        f"dry_run={dry_run}"
    )
    if dry_run:
        return None
    from skills.adp_run_automation.payroll_draft_backend import (  # noqa: PLC0415
        run_draft_until_preview,
    )

    _rebuild_stale_solo_hours(store, ps.isoformat(), pe.isoformat())
    return run_draft_until_preview(
        store=store,
        period_start=ps.isoformat(),
        period_end=pe.isoformat(),
        dry_run=False,
        allow_prod_draft=True,
        hold_seconds=0,
        allow_start=True,
        keep_draft=True,
    )


# ── Per-day step markers (Layer B idempotency) ─────────────────────
#
# When the wrapper fires and a step partially succeeds, we don't want the
# next manual --force re-run (or recovery attempt) to redo the already-done
# work. Each step writes a success marker to
#   ~/.bhaga/state/run-{refresh_date}/{step_name}.done
# and run_step short-circuits on entry if its marker is present.
#
# IMPORTANT: the marker dir is keyed by REFRESH_DATE (the business date
# whose data we're publishing), NOT by today_ct (wall-clock CT date). This
# matters for recovery runs — if at 13:20 CT on 5/21 an operator invokes
# `--date 2026-05-20` to retry yesterday's failure, the markers must land
# under run-2026-05-20/ so tonight's 21:00 CT cron (which runs --date
# 2026-05-21) starts with a fresh marker set. The previous keying-by-
# today_ct caused exactly this collision: the 5/20 recovery wrote markers
# under run-2026-05-21/ and the 21:00 CT cron then short-circuited.
#
# Layer A (file-based, in download_* functions) handles the cron-storm case:
# if the CSV/XLSX is on disk for today, skip the browser entirely.
# Layer B (here) handles non-download steps and any cross-process recovery
# the operator does. Cleanup: dirs older than 7 days are pruned at wrapper
# start.


def _run_state_dir(refresh_date: datetime.date) -> pathlib.Path:
    return _adapter_run_state_dir(refresh_date)


def step_already_done(refresh_date: datetime.date, step_name: str) -> bool:
    return _adapter_step_already_done(refresh_date, step_name)


def mark_step_done(refresh_date: datetime.date, step_name: str, *, note: str = "") -> None:
    _adapter_mark_step_done(refresh_date, step_name, note=note)


def _note_partial(step_name: str, err: object) -> None:
    """A non-fatal step failed: the run still exits 0, but is recorded ``partial``
    (not ``success``) so the deploy gap scan replays what this run missed."""
    steps = _RUN_SUMMARY.setdefault("partial_steps", [])
    if step_name not in steps:
        steps.append(step_name)
    _RUN_SUMMARY.setdefault("error", f"{step_name}: {err}"[:1000])


def _record_failure(
    refresh_date: datetime.date, step_name: str, exc: BaseException
) -> str | None:
    """Surface a step failure into durable run state for postmortem-from-state.

    Records the error + the run's ``gs://`` evidence prefix into ``runs/<date>``
    (best-effort) and returns that evidence prefix so the caller can also thread
    it into the Slack failure DM. Never raises — observability must not mask the
    real exception.
    """
    _RUN_SUMMARY.setdefault("failed_step", step_name)
    _RUN_SUMMARY.setdefault("error", f"{type(exc).__name__}: {exc}"[:1000])
    ev_uri: str | None = None
    try:
        ev_uri = evidence_prefix(refresh_date)
    except Exception:  # noqa: BLE001, S110
        ev_uri = None
    try:
        _adapter_record_step_failure(
            refresh_date,
            step_name,
            error=f"{type(exc).__name__}: {exc}",
            evidence_uri=ev_uri,
        )
    except Exception:  # noqa: BLE001, S110
        pass
    return ev_uri


def _is_scrape_lock_held(exc: BaseException | None) -> bool:
    """True if ``exc`` is a ScrapeLockHeldError (concurrent execution refused).

    Duck-typed by class name — no heavy runner import needed here. A concurrent
    execution being refused is NOT a transient error (the first run is already
    doing the work), so it should be reported as ``concurrent_execution``, not
    retried and not confused with device blocks or generic failures.
    """
    seen = 0
    cur = exc
    while cur is not None and seen < 20:
        if type(cur).__name__ == "ScrapeLockHeldError":
            return True
        cur = cur.__cause__ or cur.__context__
        seen += 1
    return False


def _is_otp_wait_timeout(exc: BaseException | None) -> bool:
    """True if ``exc`` is an OtpWaitTimeout raised by the ADP 2FA handler.

    Duck-typed so the import stays optional (same pattern as _is_scrape_lock_held).
    """
    seen = 0
    cur = exc
    while cur is not None and seen < 20:
        if type(cur).__name__ == "OtpWaitTimeout":
            return True
        cur = cur.__cause__ or cur.__context__
        seen += 1
    return False


def _is_adp_login_throttled(exc: BaseException | None) -> bool:
    """True if ``exc`` is an AdpLoginThrottled from _wait_for_login_form.

    Duck-typed (same pattern as _is_otp_wait_timeout) so the import stays
    optional and test mocks need not inherit from the real exception class.
    """
    seen = 0
    cur = exc
    while cur is not None and seen < 20:
        if type(cur).__name__ == "AdpLoginThrottled":
            return True
        cur = cur.__cause__ or cur.__context__
        seen += 1
    return False


def _adp_throttle_retry_at(exc: BaseException | None):
    """Return the AdpLoginThrottled.retry_at carried on ``exc`` (or its chain), else None."""
    seen = 0
    cur = exc
    while cur is not None and seen < 20:
        if type(cur).__name__ == "AdpLoginThrottled":
            return getattr(cur, "retry_at", None)
        cur = cur.__cause__ or cur.__context__
        seen += 1
    return None


def _handle_adp_throttle_skip(
    pipeline_name: str,
    pr,
    run_summary: dict,
    refresh_date_iso: str,
    *,
    schedule_fn=None,
) -> bool:
    """Apply the graceful ADP-throttle skip and return True if the caller should continue.

    Extracted from the results loop so the full branch — classifier + state
    mutation + Slack alert (+ smart-retry scheduling) — can be exercised by a
    unit test rather than only the classifier in isolation.

    Two flavours, distinguished by whether the AdpLoginThrottled carries a
    ``retry_at`` (parsed maintenance-window end + buffer):
    - ``retry_at`` present → schedule a one-shot Cloud Scheduler retry just after
      the window closes; status ``skipped_adp_maintenance``.
    - ``retry_at`` absent (plain login throttle) → status ``skipped_adp_throttle``;
      the next nightly re-attempts (unchanged behaviour).

    Never appends to failures, never sets otp_portal_failed, never trips the halt
    breaker. ``schedule_fn`` is injectable for tests (defaults to
    retry_scheduler.schedule_one_shot_retry).
    """
    if pipeline_name != "adp" or not _is_adp_login_throttled(pr.error):
        return False

    retry_at = _adp_throttle_retry_at(pr.error)
    scheduled_for = None
    if retry_at is not None:
        attempt = 0
        try:
            attempt = int(os.environ.get("BHAGA_MAINT_RETRY_ATTEMPT", "0") or "0")
        except ValueError:
            attempt = 0
        from agents.bhaga.scripts.retry_scheduler import (  # noqa: PLC0415
            MAX_MAINTENANCE_RETRIES,
            schedule_one_shot_retry,
        )
        if attempt < MAX_MAINTENANCE_RETRIES:
            fn = schedule_fn or schedule_one_shot_retry
            try:
                fn(
                    refresh_date_iso,
                    retry_at,
                    env={
                        "REFRESH_DATE": refresh_date_iso,
                        "BHAGA_IGNORE_HALT": "1",
                        "BHAGA_MAINT_RETRY_ATTEMPT": str(attempt + 1),
                    },
                )
                scheduled_for = retry_at
            except Exception as exc:  # noqa: BLE001
                print(
                    f"[adp_login] WARN: smart-retry scheduling failed for "
                    f"{refresh_date_iso} (falling back to next nightly): {exc}"
                )
        else:
            print(
                f"[adp_login] maintenance retry cap reached "
                f"(attempt={attempt}/{MAX_MAINTENANCE_RETRIES}) for {refresh_date_iso} "
                f"— not rescheduling; next nightly will retry."
            )

    if scheduled_for is not None:
        local = scheduled_for.astimezone(CT)
        print(
            f"[adp_login] ADP maintenance window (sorry.adp.com) — skipping ADP step; "
            f"smart retry scheduled for {scheduled_for.isoformat()} "
            f"({local.strftime('%Y-%m-%d %H:%M %Z')}). ({pr.error})"
        )
        info_ping(
            f":hourglass_flowing_sand: BHAGA: ADP in maintenance window on "
            f"{refresh_date_iso} — ADP step skipped, running on existing data. "
            f"Smart retry auto-scheduled for {local.strftime('%-I:%M %p %Z')}."
        )
        run_summary["source_pulls"][-1]["status"] = "skipped_adp_maintenance"
        return True

    print(
        f"[adp_login] ADP login throttle (sorry.adp.com) — skipping ADP step; "
        f"next nightly will retry. ({pr.error})"
    )
    info_ping(
        f":warning: BHAGA: ADP login throttled (sorry.adp.com) on "
        f"{refresh_date_iso} — ADP step skipped, running on existing data. "
        f"Next nightly auto-retries."
    )
    run_summary["source_pulls"][-1]["status"] = "skipped_adp_throttle"
    return True


def clear_step_done(refresh_date: datetime.date, step_name: str) -> None:
    """Invalidate a step's success marker (sanctioned, via the state adapter).

    Used by the OTP-portal recovery path so stale downstream markers recompute
    on fresh data. bhaga.md invariant: never `rm` a marker ad-hoc in a shell —
    clearing goes through state_adapter.clear_step (local + firestore aware)."""
    _adapter_clear_step(refresh_date, step_name)


def _adp_shift_count_for(refresh_date: datetime.date) -> int | None:
    """Row count in adp_shifts for refresh_date, or None if BQ is unavailable."""
    try:
        from core.datastore import fq, read_query  # noqa: PLC0415
        rows = read_query(
            f"SELECT COUNT(*) AS n FROM {fq('adp_shifts')} "
            f"WHERE date = DATE('{refresh_date.isoformat()}')"
        )
        if not rows:
            return 0
        return int(rows[0].get("n") or 0)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_reports] WARN: could not count adp_shifts: {exc}")
        return None


def clear_adp_reports_if_shifts_missing(refresh_date: datetime.date) -> bool:
    """Clear adp_reports when Timecard left 0 punches for refresh_date.

    Select All on day-1 of an open biweek upserts the closed period only
    (Issue #267 / 2026-08-24). Leaving adp_reports done skips ADP forever.
    Returns True iff the marker was cleared. BQ count None (unavailable)
    or n>0 does not clear. A legitimate zero-punch day will re-scrape
    until punches exist — no store-closed calendar yet.
    """
    n_shifts = _adp_shift_count_for(refresh_date)
    if n_shifts is None:
        return False
    if n_shifts == 0 and step_already_done(refresh_date, "adp_reports"):
        print(
            f"[adp_reports] BREADCRUMB adp_shifts_missing_refresh_date "
            f"date={refresh_date.isoformat()} — clearing adp_reports"
        )
        clear_step_done(refresh_date, "adp_reports")
        return True
    return False


def _stamp_adp_hours_scraped_at(start: datetime.date, end: datetime.date) -> None:
    """Set scraped_at_utc so the console Sync clocked hours button can poll."""
    try:
        from google.cloud import bigquery  # noqa: PLC0415
        from core.datastore import fq, get_client  # noqa: PLC0415

        client = get_client()
        if client is None:
            print("[adp-timecard-only] WARN: no BQ client; skip scraped_at stamp")
            return
        params = [
            bigquery.ScalarQueryParameter("start", "DATE", start),
            bigquery.ScalarQueryParameter("end", "DATE", end),
        ]
        cfg = bigquery.QueryJobConfig(query_parameters=params)
        for table in ("adp_shifts", "adp_punches"):
            job = client.query(
                f"UPDATE {fq(table)} SET scraped_at_utc = CURRENT_TIMESTAMP() "
                f"WHERE date BETWEEN @start AND @end",
                job_config=cfg,
            )
            job.result()
            print(
                f"[adp-timecard-only] stamped scraped_at_utc on {table} "
                f"{start.isoformat()}..{end.isoformat()} "
                f"rows={job.num_dml_affected_rows}"
            )
    except Exception as exc:  # noqa: BLE001
        print(f"[adp-timecard-only] WARN: scraped_at stamp failed: {exc}")


def _stamp_after_raw_load(
    artifacts: dict, refresh_date: datetime.date, *, dry_run: bool
) -> None:
    """Stamp scraped_at after a nightly raw load that included the ADP Timecard.

    The load rewrites adp_shifts / adp_punches with scraped_at NULL, and
    /payroll shows the stamp as "hours read from ADP" (#579).
    """
    if artifacts.get("adp_timecard_xlsx") and not dry_run:
        _stamp_adp_hours_scraped_at(refresh_date - datetime.timedelta(days=13), refresh_date)


def apply_force_model_recompute(refresh_date: datetime.date) -> list[str]:
    """Clear _MODEL_RECOMPUTE_STEPS markers when BHAGA_FORCE_MODEL_RECOMPUTE is set.

    Called once at daily_refresh startup.  When trigger_dated_refresh runs in
    recompute-only mode it injects BHAGA_FORCE_MODEL_RECOMPUTE=1 so this function
    clears the model markers via the backend-aware clear_step_done path (local or
    Firestore) — ensuring materialize_model_bq re-runs even if a prior invocation
    already marked it done in Firestore.

    Returns the list of step names cleared (empty when env var is absent).
    """
    if not os.environ.get("BHAGA_FORCE_MODEL_RECOMPUTE"):
        return []
    cleared: list[str] = []
    print(
        f"  [force-recompute] BHAGA_FORCE_MODEL_RECOMPUTE set — "
        f"clearing {len(_MODEL_RECOMPUTE_STEPS)} model marker(s) for "
        f"{refresh_date.isoformat()}"
    )
    for step in _MODEL_RECOMPUTE_STEPS:
        clear_step_done(refresh_date, step)
        print(f"    cleared: {step}")
        cleared.append(step)
    return cleared


_SCRAPE_STEPS = ("square_transactions", "square_kds", "adp_reports")


def apply_force_rescrape(refresh_date: datetime.date) -> list[str]:
    """Clear the portal scrape markers when BHAGA_FORCE_RESCRAPE is set.

    A deploy-time hole repair targets a date whose nightly may have marked its
    scrapes done (and left an ADP load receipt) while a day in the window still
    landed no rows; without clearing, the rerun would skip both portals and
    repair nothing. The re-scrape upserts by natural key, and
    _recover_stale_downstream_markers re-runs the load and model on success.
    """
    if not os.environ.get("BHAGA_FORCE_RESCRAPE"):
        return []
    print(f"  [force-rescrape] BHAGA_FORCE_RESCRAPE set — clearing scrape "
          f"markers for {refresh_date.isoformat()}")
    for step in _SCRAPE_STEPS:
        clear_step_done(refresh_date, step)
    return list(_SCRAPE_STEPS)


# Downstream steps whose markers must be invalidated when a previously-failed
# OTP portal recovers with fresh data on a later run (otherwise run_step would
# short-circuit them and the fresh data would never reach the Model sheet).
#
# This MUST list EVERY step that consumes the portal data on its way to the
# Model sheet's data_window_end — not just the first and last. The 2026-06-08
# incident: a partial run had already marked render_raw_sheets + materialize_model_bq
# done; on recovery we re-ran load_raw_bigquery/process_reviews but projection
# steps stayed skipped, so fresh Square rows landed in BQ raw yet were never
# re-projected into Sheet raw nor re-materialized — data_window_end stuck at
# the prior day (the post-condition guard caught it, but only after a wasted
# run). Listed in pipeline order: raw load → Sheet-raw projection → BQ model
# compute → Sheet model render → reviews.
_RECOVERY_DOWNSTREAM_STEPS = (
    "load_raw_bigquery",
    "materialize_model_bq",
    "process_reviews",
)

# Steps that must be re-run whenever the model is stale (rollup-vs-model $0
# drift, or a /bhaga-cloud refresh retrigger after a failed run with BQ data
# already present). materialize_model_bq is a full DELETE+reload, so clearing
# it heals ALL dates in one recompute.
_MODEL_RECOMPUTE_STEPS = (
    "materialize_model_bq",
)


def _recover_stale_downstream_markers(
    refresh_date: datetime.date,
    results: dict,
    *,
    dry_run: bool,
) -> list[str]:
    """Invalidate stale downstream markers when an OTP portal recovers.

    Trigger: an OTP portal (``square``/``adp``) produced FRESH data on THIS run
    (``results[name].success``) while a downstream marker (any of
    ``_RECOVERY_DOWNSTREAM_STEPS``: raw load → Sheet-raw projection → model
    compute → BQ-canonical render → reviews) is ALREADY done from a prior partial
    run. Left alone, ``run_step`` would short-circuit those steps and the fresh
    portal data would never reach the Model sheet (``data_window_end`` stuck —
    the 2026-05-31 incident, widened after 2026-06-08 when a stale
    render_raw_sheets/materialize_model_bq marker left the window stuck).

    Always on (no feature flag): the operation is safe by construction — clearing
    goes through the sanctioned ``state_adapter.clear_step`` (never an ad-hoc
    ``rm``), the downstream re-run only ever upserts by natural key (so it cannot
    duplicate rows), and the post-condition guard in ``main`` still verifies
    ``data_window_end`` advanced. Returns the list of cleared step names ([] on a
    dry run, when no portal recovered, or when no downstream marker was stale).

    The "prior partial run" signal is precisely "a downstream marker is already
    done while a portal produced fresh data THIS run": in a normal first run the
    downstream markers don't exist yet at this point, so ``stale`` is empty and
    nothing is cleared. (We can't gate on the portal's own marker here — it's
    named square_transactions/adp_reports and is set earlier in *this* run, so it
    can't distinguish a prior failure. The worst case — a forced full re-scrape of
    an already-complete date — only recomputes idempotently, never corrupts.)

    Returns the steps that were **actually** cleared (not merely stale): if a
    ``clear_step_done`` call fails mid-loop, that step is excluded from the
    return value and the breadcrumb, so a partial recovery never looks like a
    full one in a postmortem (the breadcrumb principle)."""
    if dry_run:
        return []
    recovered = [
        name
        for name in ("square", "adp")
        if name in results and getattr(results[name], "success", False)
    ]
    if not recovered:
        return []
    stale = [s for s in _RECOVERY_DOWNSTREAM_STEPS if step_already_done(refresh_date, s)]
    cleared: list[str] = []
    failed: list[str] = []
    for step in stale:
        try:
            clear_step_done(refresh_date, step)
            cleared.append(step)
        except Exception as exc:  # noqa: BLE001
            failed.append(step)
            print(f"[recovery] WARN: could not clear marker {step}: {exc}", file=sys.stderr)
    if cleared:
        msg = (
            f"[recovery] OTP portal(s) {recovered} produced fresh data for "
            f"refresh_date={refresh_date.isoformat()} while downstream markers "
            f"{stale} were already done from a prior partial run — invalidated "
            f"{cleared} so they recompute on the fresh data."
        )
        if failed:
            # Be honest in the log: a step we couldn't clear will still
            # short-circuit, so this is a PARTIAL recovery, not a full one.
            msg += f" WARN: {failed} could NOT be cleared and will still short-circuit."
        print(msg)
    return cleared


def _preflight_browser_ok() -> bool:
    """Best-effort pre-flight smoke test before spending an OTP.

    Launches a throwaway browser via the shared runtime (same retry path as the
    real scrape) so a transient container crash heals here for free. Never
    raises; returns the health verdict purely for the breadcrumb. Non-fatal: the
    scrape launch has its own retry, so a False verdict only warns."""
    try:
        from skills._browser_runtime.runtime import browser_healthcheck  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        print(f"[preflight] browser healthcheck unavailable (non-fatal): {exc}")
        return True
    healthy = browser_healthcheck(portal="preflight")
    print(f"[preflight] browser healthcheck: {'healthy' if healthy else 'UNHEALTHY'}")
    return healthy


# Cron triggers at 21:00 CT; the shop closes by ~20:00 CT so the +1h buffer
# guarantees end-of-day Square + ADP data is settled before we touch it.
# Tune by editing this constant — see is_refresh_date_complete().
_SHOP_CLOSE_BUFFER_HOUR_CT = 21


def is_refresh_date_complete(
    refresh_date: datetime.date,
    *,
    now_ct: datetime.datetime | None = None,
) -> bool:
    """Return True iff refresh_date's data sources are expected to be complete.

    A date X is "complete" when:
      - X < today_ct (any past calendar day in CT), OR
      - X == today_ct AND now_ct.hour >= _SHOP_CLOSE_BUFFER_HOUR_CT

    Otherwise X is in-progress (today before 21:00 CT) or in the future.

    Pure function; tests pass a fixed ``now_ct`` to stay deterministic.
    """
    if now_ct is None:
        now_ct = datetime.datetime.now(CT)
    today_ct = now_ct.date()
    if refresh_date < today_ct:
        return True
    if refresh_date > today_ct:
        return False
    return now_ct.hour >= _SHOP_CLOSE_BUFFER_HOUR_CT


def cleanup_old_run_dirs(*, keep_days: int = 7) -> None:
    """Prune ~/.bhaga/state/run-YYYY-MM-DD/ dirs older than keep_days.

    Safe no-op if the parent dir doesn't exist or no dirs match.
    """
    parent = pathlib.Path.home() / ".bhaga" / "state"
    if not parent.is_dir():
        return
    today = datetime.datetime.now(CT).date()
    cutoff = today - datetime.timedelta(days=keep_days)
    for child in parent.iterdir():
        if not child.is_dir() or not child.name.startswith("run-"):
            continue
        try:
            d = datetime.date.fromisoformat(child.name[len("run-"):])
        except ValueError:
            continue
        if d < cutoff:
            try:
                for f in child.iterdir():
                    f.unlink(missing_ok=True)
                child.rmdir()
                print(f"[cleanup] pruned old run dir: {child}")
            except Exception as exc:  # noqa: BLE001
                print(f"[cleanup] could not prune {child}: {exc}")


def _assert_master_not_older_than_gap(
    *, master_csv: pathlib.Path, gap_csv: pathlib.Path | None,
) -> None:
    """Pre-flight check before write_raw_sheets: master_csv mtime must be
    at least as new as the gap_csv mtime.

    If consolidate_csv ran successfully, master_csv was rewritten AFTER
    gap_csv was downloaded, so master_csv.mtime >= gap_csv.mtime. If this
    invariant is violated, something silently failed to merge the gap rows
    into the master and write_raw_sheets is about to ship stale data to the
    raw sheets. Fail LOUDLY rather than completing with exit 0.

    This is one of the two defenses added on 2026-05-23 against the
    "silent partial-success" class of bugs (the other is the post-condition
    guard in main() that re-reads data_window_end). Both check different
    things; both are needed.
    """
    if gap_csv is None or not gap_csv.exists():
        return
    if not master_csv.exists():
        raise RuntimeError(
            f"[load_raw_bigquery] precondition violated: gap CSV exists "
            f"({gap_csv.name}) but master CSV does not ({master_csv.name}). "
            f"consolidate_csv must have failed silently — refusing to load "
            f"raw BQ from an incomplete master."
        )
    gap_mtime = gap_csv.stat().st_mtime
    master_mtime = master_csv.stat().st_mtime
    if master_mtime < gap_mtime:
        raise RuntimeError(
            f"[load_raw_bigquery] precondition violated: master CSV "
            f"({master_csv.name}, mtime={master_mtime}) is OLDER than the gap "
            f"CSV ({gap_csv.name}, mtime={gap_mtime}). consolidate_csv did "
            f"not rewrite the master after the gap was downloaded — "
            f"refusing to load raw BQ from stale master."
        )


def _assert_data_advanced_post_condition(
    *,
    prev_end: datetime.date | None,
    post_end: datetime.date | None,
    rows_added_from_gap: int,
    update_model_ran: bool,
    refresh_date: datetime.date,
) -> None:
    """Final guard against the 2026-05-23 silent partial-success class.

    Fires AFTER all steps complete but BEFORE the orchestrator declares
    success. Catches the case where:
      * a non-empty Square gap was merged into the master CSV
      * update_model_sheet ran
      * but ``bhaga_model > config.data_window_end`` did NOT advance past
        ``prev_end``.

    That combination means write_raw_sheets or update_model_sheet silently
    swallowed the new data — exactly the failure mode that produced the
    2026-05-23 incident (parse_csv dropped all Asia/Calcutta-tz rows
    because the operator was traveling in India, so 189 fresh rows reached
    the master file but zero made it to the raw sheets). Without this
    guard the orchestrator exits 0, writes `.done` markers, and the
    operator loses 12+ hours before noticing.

    Pure function so the contract can be unit-tested without standing up
    Sheets / Playwright. Raises RuntimeError on violation.
    """
    if not update_model_ran:
        return
    if prev_end is None:
        # Fresh install or unreadable config — separate failure mode.
        return
    if rows_added_from_gap <= 0:
        # No new data was supposed to land; not advancing is correct.
        return
    if post_end is None:
        raise RuntimeError(
            f"silent partial-success guard: {rows_added_from_gap} new Square "
            f"row(s) were merged into the master CSV for refresh_date="
            f"{refresh_date.isoformat()}, but data_window_end could not be "
            f"re-read from bhaga_model > config after update_model_sheet. "
            f"Cannot verify the data made it through — refusing to declare "
            f"success."
        )
    if post_end <= prev_end:
        raise RuntimeError(
            f"silent partial-success guard: {rows_added_from_gap} new Square "
            f"row(s) merged into master.csv for refresh_date="
            f"{refresh_date.isoformat()}, but bhaga_model > config."
            f"data_window_end did NOT advance past {prev_end.isoformat()} "
            f"(post-run value={post_end.isoformat()}). This means "
            f"load_raw_bigquery or update_model_sheet silently dropped the "
            f"new rows. Inspect the square_transactions BQ table vs the "
            f"master CSV before retrying."
        )


# ── Raw-vs-model reconciliation (2026-06-09 fix) ──────────────────────────────
#
# Grafana reads model_daily/model_labor_daily (materialized by materialize_model_bq).
# In the 6/9 concurrent-execution race, materialize_model_bq ran against incomplete
# raw and wrote model_daily Jun 9 = $0 while square_daily_rollup had $1,964.51.
# The existing guards missed it because:
#   - _recover_stale_downstream_markers only fires when a portal scrape SUCCEEDS
#     this run (a pure retrigger skips scraping, so it never triggers recovery).
#   - _assert_data_advanced_post_condition only checks the data_window_end BOUNDARY
#     — it cannot see a $0 inside an already-advanced window.
# These three functions add a state-driven, value-level reconciliation that runs on
# EVERY execution (including pure retriggers) and catches the $0-inside-window class.

# Minimum gross_sales (cents) that must be present in square_daily_rollup for a
# date to count as "has real data". Configurable here; conservative $1 avoids false
# positives from tiny refund-only or void-only days.
_ROLLUP_MIN_SALES_FOR_DRIFT = 100  # cents (~$1)


def _model_vs_rollup_drift(
    refresh_date: datetime.date,
    *,
    lookback_days: int = 14,
) -> list[tuple[datetime.date, float, float]]:
    """Compare square_daily_rollup (raw) vs model_daily (materialized) for drift.

    Returns [(date, rollup_gross_sales, model_gross_sales)] for every date where
    the rollup has real sales (>= _ROLLUP_MIN_SALES_FOR_DRIFT cents) but model
    shows $0.  Empty list = healthy.  Best-effort: any BQ error logs a breadcrumb
    and returns [] so the caller is never blocked.

    The query covers [refresh_date - lookback_days .. refresh_date] to catch cases
    where a concurrent-execution race corrupted any day in the recent window, not
    only the most recent day.  14 days is enough to catch the longest OTP-retry
    cycle while keeping the query cheap (small date scan on indexed date columns).
    """
    # Use ADC directly (not core.datastore.get_client which requires BHAGA_DATASTORE=bigquery).
    # The parent daily_refresh process does not set that env var — only child subprocesses do.
    # ADC works in Cloud Run via the metadata server and locally via gcloud CLI credentials.
    try:
        from google.cloud import bigquery as _bigquery  # noqa: PLC0415
        try:
            client = _bigquery.Client(project="jarvis-bhaga-prod")
        except Exception:  # noqa: BLE001
            # Fall back to gcloud CLI token (laptop / CI without ADC file)
            import subprocess as _subprocess  # noqa: PLC0415
            try:
                token = _subprocess.check_output(
                    ["gcloud", "auth", "print-access-token",
                     "--project=jarvis-bhaga-prod"],
                    text=True, stderr=_subprocess.DEVNULL, timeout=15,
                ).strip()
            except Exception:  # noqa: BLE001
                token = None
            if not token:
                print("[reconcile] WARN: no BQ credentials for drift check — skipping (non-fatal)",
                      file=sys.stderr)
                return []
            from google.oauth2.credentials import Credentials as _Creds  # noqa: PLC0415
            client = _bigquery.Client(project="jarvis-bhaga-prod",
                                      credentials=_Creds(token=token))
    except ImportError:
        print("[reconcile] WARN: google-cloud-bigquery not installed — skipping (non-fatal)",
              file=sys.stderr)
        return []
    except Exception as exc:  # noqa: BLE001
        print(f"[reconcile] WARN: could not get BQ client for drift check: {exc}",
              file=sys.stderr)
        return []

    window_start = (refresh_date - datetime.timedelta(days=lookback_days)).isoformat()
    window_end = refresh_date.isoformat()
    # A sandbox run must judge its own model, not prod's: reading `bhaga` here
    # failed every sandbox run for a date prod had not yet materialized.
    dataset = os.environ.get("BHAGA_BQ_DATASET", "bhaga")
    query = f"""
        SELECT
            r.date_local AS date,
            SUM(r.gross_sales_cents) AS rollup_gross_cents,
            COALESCE(SUM(m.gross_sales), 0.0)  AS model_gross_sales
        FROM `jarvis-bhaga-prod.{dataset}.square_daily_rollup` r
        LEFT JOIN `jarvis-bhaga-prod.{dataset}.model_daily` m
          ON m.date = r.date_local
        WHERE r.date_local BETWEEN '{window_start}' AND '{window_end}'
        GROUP BY r.date_local
        HAVING SUM(r.gross_sales_cents) >= {_ROLLUP_MIN_SALES_FOR_DRIFT}
           AND COALESCE(SUM(m.gross_sales), 0.0) = 0
        ORDER BY r.date_local
    """
    try:
        rows = list(client.query(query).result())
        return [
            (
                row["date"],
                float(row["rollup_gross_cents"]) / 100.0,
                float(row["model_gross_sales"]),
            )
            for row in rows
        ]
    except Exception as exc:  # noqa: BLE001
        print(f"[reconcile] WARN: drift query failed (non-fatal): {exc}",
              file=sys.stderr)
        return []


def _detect_and_clear_stale_model(
    refresh_date: datetime.date,
    *,
    dry_run: bool,
) -> list[str]:
    """Auto-clear model-recompute markers when raw rollup diverges from model_daily.

    Trigger: square_daily_rollup has sales for a date but model_daily shows $0
    — indicating the model was materialized against incomplete raw (the 6/9
    concurrent-execution race pattern).  On detection, clears _MODEL_RECOMPUTE_STEPS
    via the sanctioned clear_step_done so the next phase re-runs materialize_model_bq
    (which is a full DELETE+reload, healing ALL dates in one pass).

    Runs EVERY execution (including pure retriggers where the scrape was skipped),
    unlike _recover_stale_downstream_markers which only fires on a fresh scrape
    success.  Returns cleared step names ([] on dry_run, healthy, or BQ error).
    """
    if dry_run:
        return []
    drifted = _model_vs_rollup_drift(refresh_date)
    if not drifted:
        return []
    dates_str = ", ".join(str(d) for d, _, _ in drifted)
    sales_str = ", ".join(
        f"{d}: rollup=${rs:.2f} model=${ms:.2f}"
        for d, rs, ms in drifted
    )
    print(
        f"[reconcile] RAW-VS-MODEL DRIFT detected for refresh_date="
        f"{refresh_date.isoformat()} — {len(drifted)} date(s) with rollup sales "
        f"but model=$0: {dates_str}. Clearing model-recompute markers so "
        f"materialize_model_bq re-runs on correct raw data. Details: {sales_str}",
        file=sys.stderr,
    )
    cleared: list[str] = []
    for step in _MODEL_RECOMPUTE_STEPS:
        if step_already_done(refresh_date, step):
            try:
                clear_step_done(refresh_date, step)
                cleared.append(step)
            except Exception as exc:  # noqa: BLE001
                print(f"[reconcile] WARN: could not clear marker {step}: {exc}",
                      file=sys.stderr)
    if cleared:
        print(f"[reconcile] cleared markers {cleared} — model will recompute.")
    return cleared


def _bq_raw_coverage_complete(refresh_date: datetime.date) -> bool:
    """True when square_transactions has rows for refresh_date in BQ."""
    if os.environ.get("BHAGA_DATASTORE", "").lower() != "bigquery":
        return False
    try:
        from agents.bhaga.scripts.bq_coverage import SOURCE_COVERAGE, present_days

        table, col = SOURCE_COVERAGE["square_transactions"]
        have = present_days(table, col, refresh_date, refresh_date)
        return refresh_date in have
    except Exception as exc:  # noqa: BLE001
        print(f"[recovery] WARN: BQ coverage check failed: {exc}", file=sys.stderr)
        return False


def _adp_timecard_loaded(store: str, refresh_date: datetime.date) -> bool:
    """True iff BQ holds a load receipt for this date's ADP timecard.

    The `adp_reports` Firestore marker says a scrape RAN; this says its export
    was actually parsed into BQ. Only the receipt survives the container, so
    only the receipt can safely suppress a re-scrape: on 2026-09-14 a scrape
    succeeded, set the marker, and then the load failed, so the rerun skipped
    ADP and loaded nothing while reporting success.

    Gated on the timecard alone, not all four ADP exports: the timecard is the
    one artifact every ADP run requires, while the schedule is forward-looking
    and earnings/rates are pay-period cadenced behind `include_rates` —
    demanding those would re-scrape, and re-prompt for OTP, nightly.

    Returns False on any query error: re-scraping is idempotent, skipping is
    not, so False is the safe direction.
    """
    if os.environ.get("BHAGA_DATASTORE", "").lower() != "bigquery":
        return True  # non-BQ runs keep the legacy marker-only behavior
    try:
        from core.datastore import fq, read_query

        rows = read_query(
            f"SELECT COUNT(*) AS n"
            f" FROM {fq('source_load_receipts')}"
            f" WHERE store = '{store}'"
            f" AND refresh_date = DATE('{refresh_date.isoformat()}')"
            f" AND source = 'adp_timecard'"
        )
        return bool(rows and int(rows[0]["n"]) > 0)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp] WARN: load-receipt check failed, will re-scrape: {exc}",
              file=sys.stderr)
        return False


def _scrape_markers_done(refresh_date: datetime.date) -> bool:
    """True when upstream scrape steps completed for this refresh_date."""
    return (
        step_already_done(refresh_date, "square_transactions")
        and step_already_done(refresh_date, "adp_reports")
    )


def _last_pipeline_run_failed(refresh_date: datetime.date) -> bool:
    """True when the most recent pipeline_runs row for run_date is failed."""
    if os.environ.get("BHAGA_DATASTORE", "").lower() != "bigquery":
        return False
    try:
        from core.datastore import dataset, read_query

        ds = dataset()
        rows = read_query(
            f"SELECT status FROM `jarvis-bhaga-prod.{ds}.pipeline_runs` "
            f"WHERE run_date = DATE('{refresh_date.isoformat()}') "
            f"ORDER BY recorded_at_utc DESC LIMIT 1"
        )
        return bool(rows) and rows[0].get("status") == "failed"
    except Exception as exc:  # noqa: BLE001
        print(f"[recovery] WARN: pipeline_runs lookup failed: {exc}", file=sys.stderr)
        return False


def _prepare_projection_recovery(
    refresh_date: datetime.date,
    store: str,
    *,
    dry_run: bool,
) -> list[str]:
    """Clear stale model markers when BQ raw is present but a prior run failed.

    Enables ``/bhaga-cloud refresh <date>`` to skip OTP/login and re-run only
    materialize_model_bq (post-Sheets-exit: no render/reconcile steps).
    """
    if dry_run:
        return []
    if not _bq_raw_coverage_complete(refresh_date):
        return []
    if not _scrape_markers_done(refresh_date):
        return []
    stale = [s for s in _MODEL_RECOMPUTE_STEPS if step_already_done(refresh_date, s)]
    if not stale:
        return []
    if not _last_pipeline_run_failed(refresh_date):
        return []
    cleared: list[str] = []
    for step in stale:
        try:
            clear_step_done(refresh_date, step)
            cleared.append(step)
        except Exception as exc:  # noqa: BLE001
            print(f"[recovery] WARN: could not clear marker {step}: {exc}", file=sys.stderr)
    if cleared:
        print(
            f"[recovery] BQ data present for {refresh_date.isoformat()} — "
            f"clearing model markers {cleared} for retrigger (prior run failed; no OTP).",
        )
        _RUN_SUMMARY["recovery_retrigger"] = True
    return cleared


def _assert_model_matches_raw_rollup(refresh_date: datetime.date) -> None:
    """Post-condition guard: raise RuntimeError if model_daily still has $0 days
    where square_daily_rollup has real sales, after the model step ran.

    Called after materialize_model_bq / update_model_sheet completes.  A residual
    drift at this point means the model step completed but still wrote zeroes —
    a harder failure requiring operator inspection.  Raises RuntimeError (which the
    caller converts into a failure_alert + pipeline halt).  Best-effort BQ errors
    are non-fatal (log and return) to avoid masking the main run result.
    """
    drifted = _model_vs_rollup_drift(refresh_date)
    if not drifted:
        return
    dates_str = ", ".join(str(d) for d, _, _ in drifted)
    sales_str = ", ".join(
        f"{d}: rollup=${rs:.2f} model=${ms:.2f}"
        for d, rs, ms in drifted
    )
    raise RuntimeError(
        f"raw-vs-model drift post-condition: {len(drifted)} date(s) still show "
        f"model_daily gross_sales=$0 despite square_daily_rollup having real sales "
        f"after model recompute: {sales_str}. Dates: {dates_str}. "
        f"Inspect materialize_model_bq output and square_transactions BQ for "
        f"refresh_date={refresh_date.isoformat()}."
    )


# ── Model-sheet verification (built into the pipeline) ─────────────
#
# After update_model_sheet rebuilds the Model workbook, read it back and
# assert the expected tabs are non-empty for the data window. This turns
# "the period tabs are silently empty" (the 2026-05-27 bug) into a loud,
# alerting failure that the operator sees the same night instead of
# discovering days later. The assertion logic is a pure function
# (assert_model_tabs_populated) so it's unit-testable without Sheets.

# Tabs that MUST have >= this many data rows after a full model rebuild.
# labor_period / period_summary expect >= 1 because the data window always
# spans multiple biweekly pay periods (so at least one period + one open
# period exist). daily / labor_daily / labor_weekly expect >= 1 because the
# window always covers >= 1 complete day.
# labor_daily_forecast was removed 2026-06-09 — forecast is now BQ-authoritative
# (model_forecast_daily); the Sheet tab is no longer written.
MODEL_VERIFY_MIN_ROWS: dict[str, int] = {
    "daily": 1,
    "labor_daily": 1,
    "labor_weekly": 1,
    "labor_period": 1,
    "period_summary": 1,
}

# Header used to confirm KDS columns made it into the model's labor tabs.
_KDS_MODEL_COLUMN_HEADER = "kds_completed_tickets"

# Per-item / over-goal / late KDS metrics that MUST populate at weekly + period
# grain for rows overlapping KDS coverage. These pool the per-day item
# distributions; the verification guards against the join silently blanking
# them. (avg_time_per_item_sec was removed — percentiles + median replace it.)
_KDS_PERIODIC_METRIC_HEADERS = (
    "kds_median_time_per_item_sec",
    "kds_p90_time_per_item_sec",
    "kds_p95_time_per_item_sec",
    "kds_p99_time_per_item_sec",
    "kds_pct_items_over_goal",
    "kds_pct_tickets_late",
)
# Date-boundary column names per tab, used to test KDS-coverage overlap.
_PERIODIC_DATE_COLS = {
    "labor_weekly": ("week_start", "week_end"),
    "labor_period": ("pay_period_start", "pay_period_end"),
}


def _parse_sheet_iso_date(cell: object) -> str | None:
    """Normalize a sheet date cell to a plain ISO ``YYYY-MM-DD`` string.

    Model-sheet date cells are written apostrophe-prefixed as text literals
    (e.g. ``'2026-05-04``); read back via the values API they come through
    without the apostrophe but we strip it defensively. Returns None if the
    first 10 chars aren't a parseable ISO date.
    """
    s = str(cell or "").strip().lstrip("'").strip()
    if len(s) < 10:
        return None
    candidate = s[:10]
    try:
        datetime.date.fromisoformat(candidate)
    except (ValueError, TypeError):
        return None
    return candidate


def verify_model_bq(store: str, *, expect_kds: bool) -> None:
    """BQ-internal model verification — replaces Sheet-read verify (post-Sheets-exit).

    Checks:
    1. Minimum row counts on 5 model BQ tables.
    2. KDS columns populated in model_labor_daily/weekly/period (when expect_kds).

    Raises RuntimeError on any failure (same contract as the legacy Sheet verify).
    Semantic checks (tip conservation, ADP, reviews) are intentionally left to the
    caller (main) so they can pass cadence-aware require_adp_period / reviews_credited.
    """
    from core.datastore import read_query, fq  # noqa: PLC0415

    problems: list[str] = []

    # ── 1. Row count checks ─────────────────────────────────────────────────
    _MIN: dict[str, int] = {
        "model_daily": 1,
        "model_labor_daily": 1,
        "model_labor_weekly": 1,
        "model_labor_period": 1,
        "model_period_summary": 1,
    }
    for tbl, minimum in sorted(_MIN.items()):
        rows = read_query(f"SELECT COUNT(*) AS c FROM {fq(tbl)}")
        n = rows[0]["c"] if rows else 0
        if n < minimum:
            problems.append(f"{tbl}: {n} rows (expected >= {minimum})")

    # ── 2. KDS checks ───────────────────────────────────────────────────────
    kds_lo: str | None = None
    kds_hi: str | None = None
    if expect_kds:
        kds_rows = read_query(
            f"SELECT CAST(MIN(date_local) AS STRING) lo, CAST(MAX(date_local) AS STRING) hi,"
            f" COUNT(*) c FROM {fq('square_kds_daily')}"
        )
        kds_rec = kds_rows[0] if kds_rows else {}
        if not kds_rec.get("c"):
            problems.append("square_kds_daily: 0 rows but KDS expected")
        else:
            kds_lo = kds_rec["lo"]
            kds_hi = kds_rec["hi"]
            # labor_daily: KDS columns must be populated for KDS-covered rows
            ld_rows = read_query(
                f"SELECT COUNT(*) c FROM {fq('model_labor_daily')}"
                f" WHERE kds_completed_tickets IS NOT NULL AND kds_completed_tickets > 0"
            )
            if not (ld_rows and ld_rows[0]["c"]):
                problems.append("model_labor_daily: KDS columns empty but KDS expected")
            # weekly/period: KDS-overlapping rows must have non-null metrics.
            # pct_tickets_late = late/due is undefined when no ticket in the
            # window had a due time (Houston's pre-opening test tickets), so
            # its NULL is only a blanked join when the window has due tickets.
            for tbl, s_col, e_col in (
                ("model_labor_weekly", "week_start", "week_end"),
                ("model_labor_period", "pay_period_start", "pay_period_end"),
            ):
                bad_rows = read_query(
                    f"SELECT COUNT(*) c FROM {fq(tbl)} m"
                    f" WHERE m.kds_completed_items > 0"
                    f" AND m.{e_col} >= DATE('{kds_lo}') AND m.{s_col} <= DATE('{kds_hi}')"
                    f" AND (m.kds_median_time_per_item_sec IS NULL"
                    f"      OR (m.kds_pct_tickets_late IS NULL AND EXISTS ("
                    f"          SELECT 1 FROM {fq('square_kds_daily')} k"
                    f"          WHERE k.date_local BETWEEN m.{s_col} AND m.{e_col}"
                    f"            AND k.due_tickets > 0)))"
                )
                bad = bad_rows[0]["c"] if bad_rows else 0
                if bad:
                    problems.append(
                        f"{tbl}: {bad} KDS-overlapping rows missing metrics"
                        f" (kds_lo={kds_lo}, kds_hi={kds_hi})"
                    )

    if problems:
        raise RuntimeError("model BQ verification failed: " + "; ".join(problems))


def check_weekly_period_kds(
    *,
    weekly_values: list[list] | None,
    period_values: list[list] | None,
    kds_min_date: str | None,
    kds_max_date: str | None,
) -> list[str]:
    """Pure check: weekly/period rows overlapping KDS coverage must carry the
    three per-item/late KDS metrics (Workstream A).

    For each row whose [start, end] window overlaps the KDS-covered date range
    ``[kds_min_date, kds_max_date]`` AND that already shows KDS throughput
    (``kds_completed_items`` non-empty), assert that every metric in
    ``_KDS_PERIODIC_METRIC_HEADERS`` (median / p90 / p95 / p99 /
    pct_items_over_goal / pct_tickets_late) is non-empty. This guards against
    the join silently hard-blanking those columns at weekly/period grain.

    Rows entirely BEFORE KDS coverage (KDS started 2026-04-24) have empty
    throughput and don't overlap, so they're skipped — no false positives.

    Also asserts that at least ONE overlapping row was actually checked in each
    tab (otherwise the whole KDS→weekly/period join silently produced nothing).

    Pure function (no I/O) so it's unit-testable without Sheets. Returns a list
    of problem strings (empty when healthy). When ``kds_min_date`` /
    ``kds_max_date`` are None (coverage unknown), returns [] (treated as
    "can't check", not "failed").
    """
    if not kds_min_date or not kds_max_date:
        return []
    problems: list[str] = []
    for tab, values in (("labor_weekly", weekly_values), ("labor_period", period_values)):
        if not values:
            problems.append(f"{tab}: tab unreadable for weekly/period KDS check")
            continue
        header = values[0]

        def _idx(name: str) -> int:
            try:
                return header.index(name)
            except ValueError:
                return -1

        start_name, end_name = _PERIODIC_DATE_COLS[tab]
        si, ei = _idx(start_name), _idx(end_name)
        items_i = _idx(_KDS_MODEL_COLUMN_HEADER.replace("tickets", "items"))  # kds_completed_items
        metric_idx = {m: _idx(m) for m in _KDS_PERIODIC_METRIC_HEADERS}
        missing_cols = [
            n for n, i in (
                [(start_name, si), (end_name, ei), ("kds_completed_items", items_i)]
                + [(m, metric_idx[m]) for m in _KDS_PERIODIC_METRIC_HEADERS]
            ) if i < 0
        ]
        if missing_cols:
            problems.append(f"{tab}: missing expected columns {missing_cols}")
            continue

        checked = 0
        for row in values[1:]:
            def _cell(i: int) -> str:
                return str(row[i]).strip() if 0 <= i < len(row) else ""

            start = _parse_sheet_iso_date(_cell(si))
            end = _parse_sheet_iso_date(_cell(ei))
            if not start or not end:
                continue
            overlaps = end >= kds_min_date and start <= kds_max_date
            has_items = _cell(items_i) != ""
            if not (overlaps and has_items):
                continue
            checked += 1
            empties = [m for m in _KDS_PERIODIC_METRIC_HEADERS if _cell(metric_idx[m]) == ""]
            if empties:
                problems.append(
                    f"{tab}: row {start}..{end} has KDS items but empty "
                    f"{', '.join(empties)}"
                )
        if checked == 0:
            problems.append(
                f"{tab}: no KDS-overlapping rows had populated metrics "
                f"(expected weekly/period KDS to populate for dates within "
                f"{kds_min_date}..{kds_max_date})"
            )
    return problems


def assert_model_tabs_populated(
    *,
    tab_row_counts: dict[str, int],
    expect_kds: bool,
    raw_kds_row_count: int | None = None,
    model_kds_columns_nonempty: bool | None = None,
    weekly_values: list[list] | None = None,
    period_values: list[list] | None = None,
    kds_min_date: str | None = None,
    kds_max_date: str | None = None,
    min_rows: dict[str, int] | None = None,
) -> None:
    """Pure guard: raise RuntimeError if the rebuilt model is under-populated.

    Args:
        tab_row_counts: {tab_name: data_row_count} read back from the model.
        expect_kds: True when KDS data was scraped this run (no --skip-kds),
            so the KDS-specific assertions apply.
        raw_kds_row_count: data rows in the raw square `kds_daily` tab, or
            None if not read. Only consulted when ``expect_kds``.
        model_kds_columns_nonempty: True/False whether the model's
            labor_daily KDS columns have at least one non-empty value, or
            None if not read. Only consulted when ``expect_kds``.
        weekly_values / period_values: full labor_weekly / labor_period grids
            (header + rows) read back from the model, or None if not read.
            Only consulted when ``expect_kds`` together with kds_min/max.
        kds_min_date / kds_max_date: ISO bounds of KDS-covered dates (from the
            raw kds_daily tab), or None when coverage is unknown. Used to scope
            the weekly/period KDS assertion to overlapping rows only.
        min_rows: override of MODEL_VERIFY_MIN_ROWS (for tests).

    Pure function — no I/O — so the contract can be unit-tested without
    standing up Sheets. Mirrors _assert_data_advanced_post_condition's style.
    """
    expectations = min_rows or MODEL_VERIFY_MIN_ROWS
    problems: list[str] = []
    for tab, minimum in sorted(expectations.items()):
        n = tab_row_counts.get(tab)
        if n is None:
            problems.append(f"{tab}: tab missing/unreadable (expected >= {minimum})")
        elif n < minimum:
            problems.append(f"{tab}: {n} row(s) (expected >= {minimum})")
    if expect_kds:
        if raw_kds_row_count is not None and raw_kds_row_count <= 0:
            problems.append(
                "kds_daily (raw square sheet): 0 rows but KDS was expected "
                "(no --skip-kds) — KDS scrape/backfill did not land"
            )
        if model_kds_columns_nonempty is False:
            problems.append(
                "labor_daily: KDS columns are entirely empty but KDS data "
                "was expected — model did not join KDS into labor tabs"
            )
        # Weekly + period grain KDS metrics (Workstream A regression guard).
        # Only runs when we actually read the grids back AND know KDS coverage;
        # otherwise it's a no-op (coverage unknown → can't false-positive).
        if weekly_values is not None or period_values is not None:
            problems.extend(
                check_weekly_period_kds(
                    weekly_values=weekly_values,
                    period_values=period_values,
                    kds_min_date=kds_min_date,
                    kds_max_date=kds_max_date,
                )
            )
    if problems:
        raise RuntimeError(
            "model-sheet verification failed: " + "; ".join(problems)
        )


def _sheets_batch_get(
    spreadsheet_id: str, token: str, ranges: list[str]
) -> dict:
    qs = "&".join(
        f"ranges={urllib.parse.quote(r, safe='!:')}" for r in ranges
    )
    url = (
        f"https://sheets.googleapis.com/v4/spreadsheets/"
        f"{spreadsheet_id}/values:batchGet?{qs}&majorDimension=ROWS"
    )
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())


def _labor_daily_has_kds(values: list[list]) -> bool:
    """True iff the labor_daily matrix has >= 1 non-empty KDS-tickets cell."""
    if not values:
        return False
    header = values[0]
    try:
        idx = header.index(_KDS_MODEL_COLUMN_HEADER)
    except ValueError:
        return False
    for row in values[1:]:
        if len(row) > idx and str(row[idx]).strip():
            return True
    return False


def _read_model_verification_data(
    *,
    spreadsheet_id: str,
    store: str,
    raw_square_sid: str,
    expect_kds: bool,
) -> dict:
    """Read back the model (and raw KDS) for verification.

    Returns a dict with keys:
        tab_row_counts            : {tab_name: data_row_count}
        model_kds_columns_nonempty: bool | None (labor_daily KDS join present)
        raw_kds_row_count         : int | None (raw kds_daily data rows)
        weekly_values             : list[list] | None (labor_weekly grid)
        period_values             : list[list] | None (labor_period grid)
        kds_min_date / kds_max_date: ISO bounds of KDS-covered dates, or None

    All KDS-specific values are None when ``expect_kds`` is False or the source
    can't be read (treated as "unknown", not "failed", by the assertion).
    """
    token = refresh_access_token(store)
    tabs = list(MODEL_VERIFY_MIN_ROWS.keys())
    ranges = [f"{t}!A1:A100000" for t in tabs]
    # When KDS is expected, also pull the full grids needed for the weekly /
    # period KDS-metric assertion (labor_daily for the existing join check,
    # labor_weekly + labor_period for the new per-item/late check).
    kds_grid_tabs = ["labor_daily", "labor_weekly", "labor_period"]
    if expect_kds:
        ranges.extend(f"{t}!A1:ZZ100000" for t in kds_grid_tabs)
    # Full grids for the SEMANTIC post-condition guard (model_semantics):
    # tip-pool conservation + adp reconciliation + review-bonus presence. Read
    # unconditionally (independent of KDS) and positioned AFTER the optional KDS
    # grids so the existing positional parsing above is unaffected.
    semantic_tabs = ["tip_alloc_daily", "tip_alloc_period", "review_bonus_period"]
    sem_start = len(ranges)
    ranges.extend(f"{t}!A1:ZZ100000" for t in semantic_tabs)
    data = _sheets_batch_get(spreadsheet_id, token, ranges)
    value_ranges = data.get("valueRanges", [])

    counts: dict[str, int] = {}
    for t, vr in zip(tabs, value_ranges):
        vals = vr.get("values", [])
        counts[t] = max(len(vals) - 1, 0)

    model_kds_nonempty: bool | None = None
    weekly_values: list[list] | None = None
    period_values: list[list] | None = None
    if expect_kds and len(value_ranges) >= len(tabs) + len(kds_grid_tabs):
        grids = value_ranges[len(tabs):len(tabs) + len(kds_grid_tabs)]
        labor_daily_full = grids[0].get("values", [])
        weekly_values = grids[1].get("values", [])
        period_values = grids[2].get("values", [])
        model_kds_nonempty = _labor_daily_has_kds(labor_daily_full)

    sem = value_ranges[sem_start:sem_start + len(semantic_tabs)]
    tip_alloc_daily_values = sem[0].get("values", []) if len(sem) > 0 else None
    tip_alloc_period_values = sem[1].get("values", []) if len(sem) > 1 else None
    review_bonus_values = sem[2].get("values", []) if len(sem) > 2 else None

    raw_kds_count: int | None = None
    kds_min_date: str | None = None
    kds_max_date: str | None = None
    if expect_kds:
        try:
            raw = _sheets_batch_get(raw_square_sid, token, ["kds_daily!A1:A100000"])
            rkv = (raw.get("valueRanges") or [{}])[0].get("values", [])
            raw_kds_count = max(len(rkv) - 1, 0)
            # Column A of kds_daily is date_local (plain ISO). Derive the
            # KDS-covered date range so the weekly/period assertion only fires
            # for overlapping rows (KDS coverage starts 2026-04-24).
            kds_dates = [
                d for d in (_parse_sheet_iso_date(r[0]) for r in rkv[1:] if r)
                if d is not None
            ]
            if kds_dates:
                kds_min_date = min(kds_dates)
                kds_max_date = max(kds_dates)
        except Exception as exc:  # noqa: BLE001
            print(f"  [verify_model] could not read raw kds_daily (treating "
                  f"as unknown): {exc}")
            raw_kds_count = None

    return {
        "tab_row_counts": counts,
        "model_kds_columns_nonempty": model_kds_nonempty,
        "raw_kds_row_count": raw_kds_count,
        "weekly_values": weekly_values,
        "period_values": period_values,
        "kds_min_date": kds_min_date,
        "kds_max_date": kds_max_date,
        "tip_alloc_daily_values": tip_alloc_daily_values,
        "tip_alloc_period_values": tip_alloc_period_values,
        "review_bonus_values": review_bonus_values,
    }


def _read_review_bonus_row_count(*, spreadsheet_id: str, store: str) -> int:
    """Pre-run ``review_bonus_period`` data-row count (0 if unreadable/empty).

    Captured BEFORE the rebuild so the semantic guard can require bonuses to
    SURVIVE a rebuild: if the tab had rows tonight-minus-one and the rebuild
    drops them to 0, that's the 4059604 regression. A brand-new store with no
    reviews yet reads 0 here and is therefore never falsely halted.
    """
    try:
        token = refresh_access_token(store)
        data = _sheets_batch_get(spreadsheet_id, token, ["review_bonus_period!A1:A100000"])
        vals = (data.get("valueRanges") or [{}])[0].get("values", [])
        return max(len(vals) - 1, 0)
    except Exception as exc:  # noqa: BLE001
        print(f"  [verify_model] could not pre-read review_bonus_period "
              f"(treating as 0): {exc}")
        return 0


def _latest_closed_period_with_earnings(
    *, profile: dict, store: str, refresh_date: datetime.date,
) -> tuple[str, str] | None:
    """Latest CLOSED pay period (start_iso, end_iso) IFF a covering ADP Earnings
    export exists in the GCS scrape cache (so adp_paid MUST reconcile), else None.

    Cadence-safe: the nightly only requires adp reconciliation for a period whose
    Earnings export it can actually find. Uses the SAME loader the model build
    uses (read-only, bounded to the latest closed period's window). Lazy-imports
    ``update_model_sheet`` to avoid its import cycle with this module.
    """
    try:
        from agents.bhaga.scripts import update_model_sheet
        adp = profile.get("adp_run", {})
        anchor = adp.get("pay_periods_anchor_end_date")
        freq = adp.get("pay_frequency", "")
        if not anchor:
            return None
        ps, pe = update_model_sheet.most_recent_closed_period(
            anchor_end_date=anchor, pay_frequency=freq, today=refresh_date,
        )
        key = (ps.isoformat(), pe.isoformat())
        has_actuals = update_model_sheet.period_has_cc_tip_actuals(
            store=store, period_start=key[0], period_end=key[1],
            last_data_date=refresh_date.isoformat(),
        )
        return key if has_actuals else None
    except Exception as exc:  # noqa: BLE001
        print(f"  [verify_model] adp cadence probe failed (treating as 'no "
              f"covering export', non-fatal): {type(exc).__name__}: {exc}")
        return None


def _adp_bundle_then_raise(
    *,
    store: str,
    target_date: datetime.date,
    include_earnings: bool,
    headed: bool,
    earnings_start: datetime.date | None = None,
    earnings_end: datetime.date | None = None,
    earnings_custom_range: bool = False,
) -> dict:
    """Wrap download_adp_bundle so the orchestrator's run_step sees a clean
    success/exception contract.

    The bundle deliberately swallows per-component exceptions so that a
    Timecard failure doesn't prevent Earnings from running (and vice versa).
    Once BOTH attempts have completed and per-component markers + screenshots
    have been written, this wrapper inspects `result["errors"]` and raises a
    summary RuntimeError if anything failed. By this point the partial
    success is durable on disk and run-state markers; the exception just
    surfaces it to the orchestrator + Slack alert path.
    """
    from skills.adp_run_automation.runner import download_adp_bundle
    result = download_adp_bundle(
        store=store,
        target_date=target_date,
        include_earnings=include_earnings,
        headed=headed,
        earnings_start=earnings_start,
        earnings_end=earnings_end,
        earnings_custom_range=earnings_custom_range,
    )
    errs = dict(result.get("errors") or {})
    # Best-effort auxiliary scrapes: warn, do not fail Timecard/tips.
    # adp_schedule — forward hours for Grafana; labor/tips do not depend on it.
    # adp_pay_info — wage refresh Slack-warns on its own; must not halt nightly.
    sched_err = errs.pop("adp_schedule", None)
    if sched_err:
        print(f"[adp_bundle] WARN: schedule scrape failed (non-fatal): {sched_err}")
        _note_partial("adp_schedule", sched_err)
    # adp_timecard_gaps — open-punch review list (Issue #356); hours never read it.
    gaps_err = errs.pop("adp_timecard_gaps", None)
    if gaps_err:
        print(f"[adp_bundle] WARN: timecard gaps scrape failed (non-fatal): {gaps_err}")
        _note_partial("adp_timecard_gaps", gaps_err)
    pay_info_err = errs.pop("adp_pay_info", None)
    if pay_info_err:
        print(f"[adp_bundle] WARN: pay_info scrape failed (non-fatal): {pay_info_err}")
        _note_partial("adp_pay_info", pay_info_err)
        try:
            from skills.adp_run_automation.pay_info_backend import (  # noqa: PLC0415
                report_pay_info_issues,
            )

            report_pay_info_issues(
                date=str(target_date),
                flow_error=str(pay_info_err),
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[adp_bundle] pay_info Slack warn skipped: {exc}")
    if errs:
        summary = "; ".join(f"{name}: {msg}" for name, msg in errs.items())
        raise RuntimeError(f"adp_bundle partial failure ({len(errs)} component(s)): {summary}")
    return result


@dataclass
class PipelineResult:
    """Outcome of a parallel data-gathering pipeline."""
    name: str
    success: bool = False
    error: Exception | None = None
    artifacts: dict[str, pathlib.Path | None] = field(default_factory=dict)
    master_stats: dict[str, int] = field(default_factory=dict)
    started_at_utc: datetime.datetime | None = None
    finished_at_utc: datetime.datetime | None = None


def _run_square_pipeline(
    *,
    gap_start: datetime.date,
    end_date: datetime.date,
    store: str,
    headed: bool,
    refresh_date: datetime.date,
    dry_run: bool,
    skip_kds: bool = False,
) -> PipelineResult:
    """Square transactions + item sales + KDS via OAuth REST API -> BigQuery directly.

    Replaces the browser-scrape path. No CSV files are written; no
    extracted/downloads/ directory is used for Square data. Data flows:
      Square API -> in-memory rows -> parse_transaction_rows / parse_item_rows
      -> map_square_* -> core.datastore.load_rows -> bhaga.square_* BQ tables.
    """
    result = PipelineResult(name="square")
    try:
        if dry_run:
            print("[square_pipeline] DRY RUN — skipped.")
            result.success = True
            return result

        from skills.square_api.ingest import ingest_window
        counts = ingest_window(start_date=gap_start, end_date=end_date, store=store)
        result.artifacts["square_counts"] = counts

        if not skip_kds and not step_already_done(refresh_date, "square_kds"):
            try:
                from skills.square_api import kds_reporting
                kds_counts = kds_reporting.ingest_window_kds(
                    start_date=gap_start, end_date=end_date, store=store,
                )
                result.artifacts["square_kds_counts"] = kds_counts
            except Exception as kds_exc:  # noqa: BLE001
                print(f"[square_pipeline] KDS WARN (non-fatal): {kds_exc}", file=sys.stderr)
                _note_partial("square_kds", kds_exc)

        result.success = True
    except Exception as exc:  # noqa: BLE001
        result.success = False
        result.error = exc
        print(f"[square_pipeline] FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
    return result


def _run_adp_pipeline(
    *,
    store: str,
    target_date: datetime.date | None,
    include_earnings: bool,
    headed: bool,
    refresh_date: datetime.date,
    dry_run: bool,
    earnings_start: datetime.date | None = None,
    earnings_end: datetime.date | None = None,
    earnings_custom_range: bool = False,
) -> PipelineResult:
    """Thread 2: ADP Timecard + Earnings scrape → parsed into BigQuery raw
    tables by load_raw_bigquery. No data files are written to GCS."""
    result = PipelineResult(name="adp")
    try:
        if dry_run:
            print("[adp_pipeline] DRY RUN — skipped.")
            result.success = True
            return result

        bundle = _adp_bundle_then_raise(
            store=store,
            target_date=target_date,
            include_earnings=include_earnings,
            headed=headed,
            earnings_start=earnings_start,
            earnings_end=earnings_end,
            earnings_custom_range=earnings_custom_range,
        )
        result.artifacts["adp_timecard_xlsx"] = bundle.get("timecard_xlsx")
        result.artifacts["adp_earnings_xlsx"] = bundle.get("earnings_xlsx")
        print(f"[adp_pipeline] bundle OK → {list(bundle.keys())}")

        # NOTE: ADP Timecard/Earnings XLSX are NOT uploaded to GCS. They are
        # parsed straight into the BQ raw tables (adp_shifts/adp_punches/
        # adp_wage_rates/adp_earnings) by load_raw_bigquery. BigQuery is the
        # single system of record; GCS holds only sessions + failure evidence.

        result.success = True
    except Exception as exc:  # noqa: BLE001
        result.success = False
        result.error = exc
        print(f"[adp_pipeline] FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
    return result


def _run_review_fetch(
    *,
    store: str,
    dry_run: bool,
    since_override: str | None = None,
) -> PipelineResult:
    """Thread 3: Fetch ClickUp review messages and cache locally as JSON.

    Does NOT do attribution — that requires punch data from raw sheets
    and must run after write_raw_sheets + update_model_sheet.

    Args:
        since_override: YYYY-MM-DD string. When set (e.g. via --from/--to unified
            window or --reviews-since), bypasses the BQ high-water mark and fetches
            from this date forward. Allows historical review backfill.
    """
    from agents.bhaga.scripts.process_reviews import (  # noqa: PLC0415
        REVIEW_CHANNEL_ID, CLICKUP_TEAM_ID, REVIEW_CHANNEL_NAME,
        _load_profile as _load_review_profile,
        _read_config_tab, _latest_review_ts_ms,
        BONUS_START_DATE, CT as REVIEW_CT,
        fetch_review_messages,
    )

    result = PipelineResult(name="review_fetch")
    try:
        if dry_run:
            print("[review_fetch] DRY RUN — skipped.")
            result.success = True
            return result

        profile = _load_review_profile(store)

        # Resolve the ClickUp fetch start. Priority:
        # 1. since_override (from --from/--to unified window or --reviews-since)
        # 2. BQ high-water mark (google_reviews.max(post_ts_ct))
        # 3. bonus_start_date fallback
        if since_override:
            since_dt = datetime.datetime.fromisoformat(since_override).replace(
                tzinfo=REVIEW_CT,
            ) if "T" in since_override else datetime.datetime.combine(
                datetime.date.fromisoformat(since_override),
                datetime.time.min,
                tzinfo=REVIEW_CT,
            )
            since_ts_ms = int(since_dt.timestamp() * 1000) - 1
            print(f"[review_fetch] since_override={since_override} → since_ts_ms={since_ts_ms}")
        else:
            # High-water mark now comes from google_reviews BQ (BQ-primary architecture).
            latest_in_bq_ms = _latest_review_ts_ms()
            if latest_in_bq_ms is not None:
                since_ts_ms = latest_in_bq_ms
            else:
                bonus_start_dt = datetime.datetime.combine(
                    BONUS_START_DATE, datetime.time.min, tzinfo=REVIEW_CT,
                )
                since_ts_ms = int(bonus_start_dt.timestamp() * 1000) - 1

        msgs = fetch_review_messages(
            since_ts_ms=since_ts_ms, max_pages=40,
        )
        print(f"[review_fetch] fetched {len(msgs)} messages from ClickUp")

        cache_path = DOWNLOAD_DIR / "review-messages-prefetched.json"
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps(msgs, default=str), encoding="utf-8")
        result.artifacts["prefetched_messages"] = cache_path
        result.success = True
    except Exception as exc:  # noqa: BLE001
        result.success = False
        result.error = exc
        print(f"[review_fetch] FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
    return result


# ── OTP availability gate helpers ──────────────────────────────────
#
# These decide, BEFORE launching any browser, which portals this run will
# actually need an OTP for. The rule is intentionally simple and matches the
# zero-OTP happy path: a portal needs an OTP iff its scrape will launch a
# browser this run (architecture is stateless — every browser launch does a
# fresh login → 2FA). If GCS cache + freshness markers already satisfy a
# step, NO browser launches and NO READY request is posted.


def _square_will_launch_browser(
    *,
    needs_square: bool,
    gap_start: datetime.date,
    end_date: datetime.date,
    refresh_date: datetime.date,
    skip_kds: bool,
) -> bool:
    """Square pipeline now uses OAuth REST API — never launches a browser."""
    return False


def _adp_will_launch_browser(
    *,
    needs_adp: bool,
    target_date: datetime.date | None,
    include_earnings: bool,
    earnings_start: datetime.date | None = None,
    earnings_end: datetime.date | None = None,
) -> bool:
    """Mirror download_adp_bundle's Layer-A gate to predict a browser launch."""
    if not needs_adp:
        return False
    from skills.adp_run_automation.runner import (
        DOWNLOADS_DIR as _DL,
        _earnings_report_date_window,
        _xlsx_fresh_for_target,
    )

    today = datetime.date.today()
    tc = _DL / f"Timecard-{today.isoformat()}.xlsx"
    er = _DL / f"Earnings-and-Hours-V1-{today.isoformat()}.xlsx"
    er_start, er_end = _earnings_report_date_window(
        today=today,
        target_date=target_date,
        earnings_start=earnings_start,
        earnings_end=earnings_end,
    )
    tc_fresh = _xlsx_fresh_for_target(tc, target_date=target_date, min_bytes=10_000)
    er_fresh = (
        _xlsx_fresh_for_target(
            er,
            target_date=target_date,
            min_bytes=5_000,
            range_start=er_start,
            range_end=er_end,
        )
        if include_earnings
        else False
    )
    needs_timecard = not tc_fresh
    needs_earnings = include_earnings and not er_fresh
    return needs_timecard or needs_earnings


def _execute_pipelines(
    specs: dict, *, serialize_otp: bool
) -> dict:
    """Run the data-gathering pipelines, returning {name: PipelineResult}.

    ``specs`` maps a pipeline name to a zero-arg callable returning a
    PipelineResult. Exceptions are captured into a failed PipelineResult so
    the caller's collection loop has a uniform contract.

    When ``serialize_otp`` is True and BOTH OTP-needing portals (square + adp)
    will run, they are driven BACK-TO-BACK rather than concurrently so the
    operator gets one fresh code at a time (codes can't be told apart if two
    SMS land together, and the pending-portal lookup is single-valued). Any
    non-OTP pipeline (review_fetch) still runs concurrently.
    """
    results: dict = {}

    def _capture(name: str, fn):
        started = datetime.datetime.now(datetime.timezone.utc)
        try:
            pr = fn()
        except Exception as exc:  # noqa: BLE001
            pr = PipelineResult(name=name)
            pr.success = False
            pr.error = exc
        pr.started_at_utc = started
        pr.finished_at_utc = datetime.datetime.now(datetime.timezone.utc)
        return pr

    otp_names = [n for n in ("square", "adp") if n in specs]
    if serialize_otp and len(otp_names) > 1:
        other = {n: f for n, f in specs.items() if n not in otp_names}
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=max(1, len(other) or 1)
        ) as pool:
            other_futs = {pool.submit(_capture, n, f): n for n, f in other.items()}
            # OTP portals strictly sequential (one fresh code at a time).
            for name in otp_names:
                results[name] = _capture(name, specs[name])
            for fut, n in other_futs.items():
                results[n] = fut.result()
        return results

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futs = {pool.submit(_capture, n, f): n for n, f in specs.items()}
        for fut, n in futs.items():
            results[n] = fut.result()
    return results


class RawLoadError(RuntimeError):
    """backfill_from_downloads failed; the message carries its root-cause line."""


# A traceback's final "pkg.mod.ExcType: message" line, or a bare "*Error: msg".
# Deliberately excludes undotted "Word: value" lines such as BigQuery's
# trailing "Location: US" / "Job ID: …", which follow the real error.
_ROOT_CAUSE_RE = re.compile(r"^(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*: \S|^\w*(?:Error|Exception)\w*: \S")


def _root_cause_line(lines: Sequence[str]) -> str | None:
    """The most specific error line in a subprocess's output, or None.

    A loader BREADCRUMB wins over a traceback line because it names the source.
    """
    crumbs = [ln for ln in lines if ln.startswith("BREADCRUMB")]
    if crumbs:
        return crumbs[-1].strip()[:500]
    for ln in reversed(lines):
        if _ROOT_CAUSE_RE.match(ln):
            return ln.strip()[:500]
    return None


def _run_streaming(cmd: list[str], *, cwd: str, env: dict) -> tuple[int, str | None]:
    """Run ``cmd`` teeing its output to ours; return (returncode, root-cause line).

    ``check=True`` alone reports only "returned non-zero exit status 1", which is
    all the 2026-09-15/21/22 alerts ever said; the cause was in the child's
    stderr, visible only in Cloud Run logs.
    """
    tail: collections.deque[str] = collections.deque(maxlen=400)
    proc = subprocess.Popen(
        cmd, cwd=cwd, env=env, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=1,
    )
    assert proc.stdout is not None
    for line in proc.stdout:
        sys.stdout.write(line)
        tail.append(line.rstrip("\n"))
    rc = proc.wait()
    return rc, (_root_cause_line(list(tail)) if rc else None)


def run_step(
    step_name: str,
    fn,
    *,
    refresh_date: datetime.date,
    dry_run: bool,
) -> tuple[bool, object]:
    """Run a step; on exception, send Slack failure_alert and return (False, exc).

    Idempotency: if the step's success marker already exists in the
    refresh_date's run state dir, skip execution entirely. Use
    --force-step (TODO) or delete the marker file to force a re-run.

    ``refresh_date`` is the BUSINESS date being published (not today_ct);
    markers are keyed off it so a recovery run for a past date never
    collides with the upcoming nightly cron's marker namespace.

    Returns (success, return_value_or_exception)."""
    if step_already_done(refresh_date, step_name) and not dry_run:
        print(f"\n[{step_name}] SKIPPED — already completed for "
              f"refresh_date={refresh_date.isoformat()} (marker: "
              f"{_run_state_dir(refresh_date) / f'{step_name}.done'})")
        return True, None
    print(f"\n[{step_name}] starting...")
    t0 = time.monotonic()
    if dry_run:
        print(f"[{step_name}] DRY RUN — skipped.")
        return True, None
    try:
        result = fn()
        dt = time.monotonic() - t0
        print(f"[{step_name}] OK ({dt:.1f}s) -> {result}")
        try:
            mark_step_done(
                refresh_date, step_name,
                note=f"runtime={dt:.1f}s, refresh_date={refresh_date.isoformat()}",
            )
        except Exception as mark_exc:  # noqa: BLE001
            print(f"[{step_name}] WARN: could not write step marker: {mark_exc}")
        return True, result
    except Exception as exc:  # noqa: BLE001
        dt = time.monotonic() - t0
        print(f"[{step_name}] FAILED after {dt:.1f}s: {type(exc).__name__}: {exc}", file=sys.stderr)
        ev_uri = _record_failure(refresh_date, step_name, exc)
        try:
            failure_alert(
                step=step_name,
                exception=exc,
                date=refresh_date.isoformat(),
                evidence_uri=ev_uri,
                extra=(
                    f"This step failed after {dt:.1f}s. With strict-1-attempt "
                    "enabled, the wrapper writes the day marker and stops. "
                    "Re-run manually: python3 -m agents.bhaga.scripts.daily_refresh_wrapper --force "
                    f"(steps already completed for refresh_date will skip via marker in "
                    f"{_run_state_dir(refresh_date)})."
                ),
            )
        except Exception:  # noqa: BLE001, S110
            pass
        return False, exc


_BACKFILL_EXIT_PARTIAL = 3  # backfill_from_downloads.EXIT_PARTIAL


def _run_backfill_from_downloads(
    *, store: str, refresh_date: datetime.date, require_adp: bool, env: dict,
) -> list[dict]:
    """Load tonight's exports into BQ; return isolated-table failures ([] = clean).

    Raises RawLoadError, carrying the child's root-cause line, when a
    tip-critical table fails.
    """
    fd, result_path = tempfile.mkstemp(prefix="bhaga-raw-load-", suffix=".json")
    os.close(fd)
    try:
        rc, cause = _run_streaming(
            [sys.executable, "-m", "agents.bhaga.scripts.backfill_from_downloads",
             "--store", store, "--skip", "square",
             "--refresh-date", refresh_date.isoformat(),
             "--result-json", result_path]
            + (["--require-adp"] if require_adp else []),
            cwd=str(PROJECT_ROOT), env=env,
        )
        if rc == 0:
            return []
        if rc == _BACKFILL_EXIT_PARTIAL:
            return json.loads(pathlib.Path(result_path).read_text())["failures"]
        raise RawLoadError(
            f"backfill_from_downloads exit {rc}: {cause or 'no error line in output'}")
    finally:
        pathlib.Path(result_path).unlink(missing_ok=True)


def _handle_partial_raw_load(
    refresh_date: datetime.date, table_failures: list[dict],
) -> RawLoadError:
    """Alert on isolated-table failures while letting tip allocation proceed.

    The step marker and adp_reports are cleared because the failed table's
    export lived only in this container: the next run must re-scrape it.
    """
    detail = "; ".join(f"{f['source']}: {f['error']}" for f in table_failures)
    exc = RawLoadError(f"{len(table_failures)} isolated source(s) failed to load: {detail}")
    print(f"[load_raw_bigquery] PARTIAL — {exc}", file=sys.stderr)
    ev_uri = _record_failure(refresh_date, "load_raw_bigquery", exc)
    for step in ("load_raw_bigquery", "adp_reports"):
        if step_already_done(refresh_date, step):
            clear_step_done(refresh_date, step)
            print(f"  [load_raw_bigquery] cleared {step}.done so the next run re-loads")
    try:
        failure_alert(
            step="load_raw_bigquery",
            exception=exc,
            date=refresh_date.isoformat(),
            evidence_uri=ev_uri,
            extra=("Tip-critical tables (shifts, punches) loaded, so the model and tip "
                   "allocation still ran. The failed source(s) re-load on the next run."),
        )
    except Exception:  # noqa: BLE001, S110
        pass
    return exc


_RUN_SUMMARY: dict = {}  # populated by _run_refresh(); read by main()'s recorder
_PR_JOB_COPY_RE = re.compile(r"-pr\d+$")


def _should_record_pipeline_run() -> bool:
    """True when this process should write pipeline_runs/source_pulls to BQ.

    Pipeline Health must reflect PROD runs only. A real Cloud Run job/execution
    always sets CLOUD_RUN_JOB (laptops and GitHub CI never do), so we gate on it.
    BHAGA_RECORD_PIPELINE_RUN=1 is an explicit opt-in so an intentional
    cloud-shell backfill can still be recorded. A bare BHAGA_SECRETS_BACKEND=gcp
    laptop run (e.g. a local e2e against prod BQ) must NOT record — that was the
    bug that polluted Pipeline Health with non-prod rows. A ``/prod-ops run-job-pr``
    copy (``bhaga-daily-refresh-pr<N>``) runs unmerged code, so it does not record
    either: its failures read as failed prod runs (2026-10-30/11-01).
    """
    if _RUN_SUMMARY.get("dry_run") or _RUN_SUMMARY.get("side_job"):
        return False
    if _RUN_SUMMARY.get("refresh_date") is None:
        return False
    if os.environ.get("BHAGA_RECORD_PIPELINE_RUN", "").strip() == "1":
        return True
    job = os.environ.get("CLOUD_RUN_JOB", "")
    return bool(job) and not _PR_JOB_COPY_RE.search(job)


def _record_pipeline_run(*, started_at_utc, exit_code, run_id, error=None) -> None:
    """Upsert tonight's terminal outcome to BQ pipeline_runs + source_pulls.
    Best-effort: skipped on --dry-run, never raises.
    Uses MERGE (merge_keys) so re-records from a retry converge rather than duplicate."""
    if not _should_record_pipeline_run():
        reason = (
            "dry_run" if _RUN_SUMMARY.get("dry_run")
            else f"side_job={_RUN_SUMMARY['side_job']}" if _RUN_SUMMARY.get("side_job")
            else "no_refresh_date" if _RUN_SUMMARY.get("refresh_date") is None
            else f"pr_job_copy={os.environ['CLOUD_RUN_JOB']}"
            if _PR_JOB_COPY_RE.search(os.environ.get("CLOUD_RUN_JOB", ""))
            else "not_cloud_run"
        )
        print(f"[pipeline_runs] skip: {reason}", file=sys.stderr)
        return
    refresh_date = _RUN_SUMMARY.get("refresh_date")
    _prev_ds = os.environ.get("BHAGA_DATASTORE")
    os.environ["BHAGA_DATASTORE"] = "bigquery"
    try:
        from core.datastore import load_rows  # noqa: PLC0415
        finished = datetime.datetime.now(datetime.timezone.utc)
        status = _RUN_SUMMARY.get("status_override") or {
            0: "success", EXIT_HALTED: "halted"}.get(exit_code, "failed")
        failed_step = _RUN_SUMMARY.get("failed_step")
        # A clean exit after a non-fatal step failed (run_step records it via
        # _record_failure; the rest via _note_partial) is not a success.
        missed = list(dict.fromkeys(
            ([failed_step] if failed_step else []) + (_RUN_SUMMARY.get("partial_steps") or [])))
        if status == "success" and missed:
            status, failed_step = "partial", ",".join(missed)
        load_rows("pipeline_runs", [{
            "run_id": run_id,
            "run_date": refresh_date.isoformat(),
            "store": _RUN_SUMMARY.get("store"),
            "started_at_utc": started_at_utc.isoformat(),
            "finished_at_utc": finished.isoformat(),
            "runtime_s": (finished - started_at_utc).total_seconds(),
            "status": status,
            "failed_step": failed_step,
            "error": error or _RUN_SUMMARY.get("error"),
            "exit_code": exit_code,
            "recovery_retrigger": bool(_RUN_SUMMARY.get("recovery_retrigger")),
            "recorded_at_utc": finished.isoformat(),
        }], merge_keys=["run_id"], column_bq_types={
            "started_at_utc": "TIMESTAMP", "finished_at_utc": "TIMESTAMP",
            "recorded_at_utc": "TIMESTAMP", "run_date": "DATE",
        })
        pulls = _RUN_SUMMARY.get("source_pulls") or []
        if pulls:
            load_rows("source_pulls", [{
                "run_id": run_id,
                "run_date": refresh_date.isoformat(),
                "store": _RUN_SUMMARY.get("store"),
                "source": p["source"],
                "started_at_utc": p["started_at_utc"].isoformat() if p["started_at_utc"] else None,
                "finished_at_utc": p["finished_at_utc"].isoformat() if p["finished_at_utc"] else None,
                "status": p["status"],
                "error": p["error"],
                "recorded_at_utc": finished.isoformat(),
            } for p in pulls], merge_keys=["run_id", "source"], column_bq_types={
                "started_at_utc": "TIMESTAMP", "finished_at_utc": "TIMESTAMP",
                "recorded_at_utc": "TIMESTAMP", "run_date": "DATE",
            })
        print(f"[pipeline_runs] recorded run_id={run_id} status={status} pulls={len(pulls)}",
              file=sys.stderr)
    except Exception as exc:  # noqa: BLE001
        print(f"[pipeline_runs] WARN: could not record run outcome: {exc}",
              file=sys.stderr)
    finally:
        if _prev_ds is None:
            os.environ.pop("BHAGA_DATASTORE", None)
        else:
            os.environ["BHAGA_DATASTORE"] = _prev_ds


def _build_ingest_inventory_env(run_id: str) -> dict:
    """Env for the ingest_inventory subprocess, threading the pipeline run_id.

    Extracted to a standalone, unit-testable function after the 2026-07-01
    incident: `run_id` was previously read directly from `_run_refresh()`'s
    enclosing scope, but `_run_refresh()` never received it as a parameter or
    local — `main()` and `_run_refresh()` are separate functions, not nested
    closures — so every nightly run crashed with `NameError: name 'run_id' is
    not defined` the moment it reached this step. Because the crash was
    unhandled, it aborted the ENTIRE nightly (not just inventory), which is
    why Order Assistant (and everything after it) went stale starting 7/1,
    the first night this code (Issue #113 slice A, commit 1af7608d) shipped.
    """
    return {
        **os.environ,
        "BHAGA_DATASTORE": "bigquery",
        "BHAGA_RUN_ID": run_id,
        "PYTHONUNBUFFERED": "1",
    }


def _plaid_sync_linked_items(store: str) -> None:
    """Best-effort Plaid Accounting catch-up (Issue #220).

    Webhook is the primary ingest path; this drains missed SYNC_UPDATES on the
    existing bhaga-nightly cron. Never raises — a Plaid outage must not fail
    Square/ADP tip/payroll. No Firestore step marker (always re-attempt).
    """
    try:
        from skills.plaid_api.sync import list_linked_items, sync_item
    except Exception as exc:  # noqa: BLE001
        print(f"[plaid_sync] import failed (non-fatal): {exc}", file=sys.stderr)
        _note_partial("plaid_sync", exc)
        return
    try:
        items = list_linked_items(store)
    except Exception as exc:  # noqa: BLE001
        print(
            f"[plaid_sync] list_linked_items failed store={store} (non-fatal): {exc}",
            file=sys.stderr,
        )
        _note_partial("plaid_sync", exc)
        return
    if not items:
        print(f"[plaid_sync] no linked Items for store={store}")
        return
    for row in items:
        item_id = row.get("item_id")
        if not item_id:
            continue
        try:
            result = sync_item(store, item_id)
            print(
                f"[plaid_sync] ok item={item_id} added={result.added} "
                f"modified={result.modified} removed={result.removed} pages={result.pages}"
            )
        except Exception as exc:  # noqa: BLE001
            print(
                f"[plaid_sync] failed item={item_id} (non-fatal): {exc}",
                file=sys.stderr,
            )
            _note_partial("plaid_sync", exc)


def main() -> int:
    started = datetime.datetime.now(datetime.timezone.utc)
    run_id = uuid.uuid4().hex
    rc = 1
    err: str | None = None
    try:
        rc = _run_refresh(run_id)
        return rc
    except BaseException as exc:
        err = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        _record_pipeline_run(started_at_utc=started, exit_code=rc,
                             run_id=run_id, error=err)


def _run_refresh(run_id: str) -> int:
    run_started = datetime.datetime.now(datetime.timezone.utc)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--store", default="palmetto")
    cli.add_argument("--date", default=None,
                     help="Refresh date YYYY-MM-DD (inclusive end of incremental window). "
                          "Default: today CT (shop closes at 8pm CT, nightly fires at 9pm).")
    cli.add_argument("--from-date", default=None,
                     help="Override the incremental start date instead of reading config tab. "
                          "Use this for manual gap-fill (e.g. --from-date 2026-05-10 to re-pull last 6 days).")
    cli.add_argument("--interactive", action="store_true",
                     help="Show browser windows (headed). Default: headed too (better than headless for ADP).")
    cli.add_argument("--headless", action="store_true",
                     help="Run browsers headless. Risky for ADP anti-bot.")
    cli.add_argument("--include-rates", choices=["yes", "no", "auto"], default="auto",
                     help="Include the Earnings & Hours rate scrape. auto = Mon/Tue only.")
    cli.add_argument("--skip-rates", action="store_true",
                     help="Shortcut for --include-rates=no.")
    cli.add_argument("--skip-square", action="store_true")
    cli.add_argument("--skip-kds", action="store_true",
                     help="Skip KDS performance report scrape.")
    cli.add_argument("--skip-timecard", action="store_true")
    cli.add_argument("--skip-adp", action="store_true",
                     help="Alias for --skip-timecard (skip ADP scrape).")
    cli.add_argument("--skip-reviews", action="store_true",
                     help="Skip the Google review bonus refresh step.")
    cli.add_argument("--skip-model", action="store_true",
                     help="Skip the final Model-sheet refresh (raw downloads only).")
    # Per-source date range overrides
    cli.add_argument("--square-from", default=None, metavar="DATE",
                     help="Override Square scrape start date (YYYY-MM-DD). Default: gap_start.")
    cli.add_argument("--square-to", default=None, metavar="DATE",
                     help="Override Square scrape end date (YYYY-MM-DD). Default: refresh_date.")
    cli.add_argument("--adp-from", default=None, metavar="DATE",
                     help="Override ADP target start date (YYYY-MM-DD). Default: derived from gap.")
    cli.add_argument("--adp-to", default=None, metavar="DATE",
                     help="Override ADP target end date (YYYY-MM-DD). Default: refresh_date.")
    cli.add_argument("--adp-pay-period", default=None, metavar="PERIOD",
                     help="Override ADP pay period selection (e.g. 'current', 'last', 'all').")
    cli.add_argument("--reviews-since", default=None, metavar="DATE",
                     help="Override reviews anchor timestamp (YYYY-MM-DD). Default: auto from sheet.")
    cli.add_argument("--reviews-until", default=None, metavar="DATE",
                     help="Override reviews end cap (YYYY-MM-DD). Default: data_window_end.")
    # Unified window — fans out to every source (Square, ADP timecard, ADP earnings,
    # reviews) unless a per-source flag overrides. Also accepts env vars
    # BHAGA_WINDOW_FROM / BHAGA_WINDOW_TO so Cloud Run jobs can set the window
    # without rewriting the container command.
    cli.add_argument("--from", dest="window_from", default=None, metavar="DATE",
                     help="Unified backfill window START (YYYY-MM-DD). Fans out to "
                          "Square/ADP/reviews unless a per-source flag overrides. "
                          "Env fallback: BHAGA_WINDOW_FROM.")
    cli.add_argument("--to", dest="window_to", default=None, metavar="DATE",
                     help="Unified backfill window END (YYYY-MM-DD). Also sets "
                          "refresh_date (the GCS cache folder). "
                          "Env fallback: BHAGA_WINDOW_TO.")
    cli.add_argument("--dry-run", action="store_true",
                     help="Print steps but do not actually scrape.")
    cli.add_argument("--no-slack", action="store_true",
                     help="Suppress all Slack messages (overrides notify.py).")
    cli.add_argument("--ignore-halt", action="store_true",
                     help="Run even if the pipeline circuit breaker is tripped "
                          "(use after fixing a known-bad regression; a healthy "
                          "run auto-clears the breaker).")
    args = cli.parse_args()

    # Env-var fallbacks for the unified window (mirrors how REFRESH_DATE works).
    # CLI flags win; env is a second-choice for Cloud Run job overrides.
    args.window_from = args.window_from or os.environ.get("BHAGA_WINDOW_FROM") or None
    args.window_to = args.window_to or os.environ.get("BHAGA_WINDOW_TO") or None

    # Console job launches name the store in BHAGA_STORE over the image's default
    # --store; check its targets before anything (incl. pipeline_runs) is written.
    args.store = os.environ.get("BHAGA_STORE") or args.store
    _assert_store_targets(args.store)

    # Scenario scoping via env: a focused sandbox run (e.g. the item-sales-live
    # scenario) sets BHAGA_SKIP_<STEP>=1 to exercise ONLY the surface that failed.
    # Each ORs with the matching --skip-* CLI flag (env can add skips, never unset).
    def _env_skip(name: str) -> bool:
        return (os.environ.get(name, "") or "").lower() in ("1", "true", "yes")

    args.skip_adp = args.skip_adp or _env_skip("BHAGA_SKIP_ADP")
    args.skip_reviews = args.skip_reviews or _env_skip("BHAGA_SKIP_REVIEWS")
    args.skip_model = args.skip_model or _env_skip("BHAGA_SKIP_MODEL")
    args.skip_kds = args.skip_kds or _env_skip("BHAGA_SKIP_KDS")
    args.skip_square = args.skip_square or _env_skip("BHAGA_SKIP_SQUARE")
    args.skip_rates = args.skip_rates or _env_skip("BHAGA_SKIP_RATES")
    args.skip_timecard = args.skip_timecard or _env_skip("BHAGA_SKIP_TIMECARD")
    args.ignore_halt = args.ignore_halt or _env_skip("BHAGA_IGNORE_HALT")

    # Unify --skip-adp / --skip-timecard
    if args.skip_adp:
        args.skip_timecard = True

    if args.no_slack:
        os.environ["BHAGA_SLACK_DISABLED"] = "1"

    # --date wins; then --to (unified window end); then REFRESH_DATE env (cloud
    # webhook); then today CT for the nightly cron.
    date_arg = args.date or args.window_to or os.environ.get("REFRESH_DATE") or None
    refresh_date = (
        datetime.date.fromisoformat(date_arg) if date_arg else _today_ct()
    )
    _RUN_SUMMARY.update(refresh_date=refresh_date, store=args.store, dry_run=args.dry_run)

    # Unavailability reminder draft (Issue #435): typed through the ClickUp web
    # app so mentions are real chips; the webhook tick starts this mode.
    reminder_mode = os.environ.get("BHAGA_UNAVAIL_REMINDER", "").strip()
    if reminder_mode:
        _RUN_SUMMARY["side_job"] = "unavailability-reminder"
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        from agents.bhaga.scripts import unavailability_reminder  # noqa: PLC0415
        argv = ["--store", os.environ.get("BHAGA_STORE") or args.store, "--in-browser-job"]
        if reminder_mode == "once":
            argv.append("--once")
        print(f"[unavailability-reminder] mode={reminder_mode} argv={argv}")
        return unavailability_reminder.main(argv)

    # New-hire training backfill (Issue #450): every Active person's ADP hire date
    # into adp_hire_dates (force re-read). Read-only; nightly pay_info already fills gaps.
    if _env_skip("BHAGA_ADP_HIRE_DATES"):
        _RUN_SUMMARY["side_job"] = "adp-hire-dates"
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        from skills.adp_run_automation import pay_info_backend  # noqa: PLC0415
        store = os.environ.get("BHAGA_STORE") or args.store
        print(f"[adp-hire-dates] store={store} — Directory + profile hire dates → BQ")
        return pay_info_backend.main(["--store", store, "--hire-dates", "--headless"])

    # Console Labor "Save to ADP as drafts" / "Publish week" (Issue #337): ADP
    # Team Schedule writes only, each an operator-confirmed click.
    write_mode = os.environ.get("BHAGA_ADP_SCHEDULE_WRITE", "").strip()
    if write_mode:
        # Not a nightly: a row here would read as the day's pipeline outcome (Pipeline
        # Health, _last_pipeline_run_failed recovery).
        _RUN_SUMMARY["side_job"] = f"adp-schedule-write:{write_mode}"
        args.store = os.environ.get("BHAGA_STORE") or args.store
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        if write_mode == "unavail-spike":
            from agents.bhaga.scripts import adp_unavailability_spike  # noqa: PLC0415
            return adp_unavailability_spike.run(
                args.store, datetime.date.fromisoformat(os.environ["BHAGA_SCHEDULE_WEEK_START"]))
        from agents.bhaga.scripts import adp_schedule_write  # noqa: PLC0415
        argv = ["--store", args.store, "--headless"]
        if write_mode == "publish":
            argv += ["--publish", "--week-start", os.environ.get("BHAGA_SCHEDULE_WEEK_START", "")]
        elif write_mode == "dm":
            # BHAGA_SCHEDULE_WEEKS: every Monday the one note covers (multi-week publish).
            weeks = os.environ.get("BHAGA_SCHEDULE_WEEKS", "").strip()
            argv += (["--publish-dm", "--weeks", weeks] if weeks
                     else ["--publish-dm", "--week-start", os.environ.get("BHAGA_SCHEDULE_WEEK_START", "")])
            if os.environ.get("BHAGA_SCHEDULE_MESSAGE_TO", "").strip() == "channel":
                argv += ["--to", "channel"]
        elif write_mode == "inspect":
            argv += ["--inspect", "--week-start", os.environ.get("BHAGA_SCHEDULE_WEEK_START", "")]
        elif write_mode == "refresh":
            argv += ["--refresh-schedule", "--week-start", os.environ.get("BHAGA_SCHEDULE_WEEK_START", "")]
        elif write_mode == "assign":
            argv += ["--assign-id", os.environ.get("BHAGA_SCHEDULE_ASSIGN_ID", "")]
        elif write_mode == "apply":
            # BHAGA_SCHEDULE_CHANGES: command-line changes (`/prod-ops run-job-pr`), queued then applied.
            changes = os.environ.get("BHAGA_SCHEDULE_CHANGES", "").strip()
            argv += (["--queue-changes", changes, "--requested-by", "agent:prod-ops"] if changes
                     else ["--apply-batch", os.environ.get("BHAGA_SCHEDULE_BATCH_ID", "")])
            if os.environ.get("BHAGA_SCHEDULE_RETRY_FAILED") == "1":
                argv.append("--retry-failed")
        elif write_mode == "delete":
            argv += ["--delete", os.environ.get("BHAGA_SCHEDULE_DELETE_KEYS", ""),
                     "--week-start", os.environ.get("BHAGA_SCHEDULE_WEEK_START", "")]
        else:
            argv += ["--push-id", os.environ.get("BHAGA_SCHEDULE_PUSH_ID", "")]
        # Walks each wizard to its last step and backs out — a live selector check that saves nothing.
        if os.environ.get("BHAGA_SCHEDULE_DRY_RUN") == "1":
            argv.append("--dry-run")
        print(f"[adp-schedule-write] mode={write_mode} store={args.store} argv={argv}")
        return adp_schedule_write.main(argv)

    # Console Labor "Approve" on an unavailability request (Issue #337): one
    # operator-confirmed APPROVE click, then the schedule-only refresh below so
    # the request leaves pending and the approved entry lands in BQ.
    approve_key = os.environ.get("BHAGA_ADP_UNAVAIL_APPROVE", "").strip()
    if approve_key:
        args.store = os.environ.get("BHAGA_STORE") or args.store
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        from agents.bhaga.scripts import adp_unavailability_approve  # noqa: PLC0415
        rc = adp_unavailability_approve.main([
            "--store", args.store, "--headless", "--row-key", approve_key,
            "--requested-by", os.environ.get("BHAGA_REQUESTED_BY", ""),
        ])
        if rc:
            return rc
        os.environ["BHAGA_ADP_SCHEDULE_ONLY"] = "1"

    # Console Labor "Sync scheduled shifts" (Issue #213): Team Schedule scrape
    # + BQ load only — no timecard/earnings/model. Runs before completeness gate
    # so it works mid-day. Forces a fresh Schedule JSON (deletes today's cache).
    if _env_skip("BHAGA_ADP_SCHEDULE_ONLY"):
        args.store = os.environ.get("BHAGA_STORE") or args.store
        print(f"[adp-schedule-only] store={args.store} — schedule scrape + BQ only")
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        from skills.adp_run_automation.runner import download_schedule  # noqa: PLC0415
        from skills.adp_run_automation import schedule_backend as _sb  # noqa: PLC0415
        today_json = _sb.DOWNLOADS_DIR / f"Schedule-{_today_ct().isoformat()}.json"
        if today_json.exists():
            today_json.unlink()
            print(f"[adp-schedule-only] removed cached {today_json.name} (force re-scrape)")
        # Console / Cloud sync must never pop a Playwright window. Opt into a
        # visible browser only for interactive debugging: BHAGA_ADP_HEADED=1.
        headed = _env_skip("BHAGA_ADP_HEADED")
        print(f"[adp-schedule-only] headed={headed} "
              f"(set BHAGA_ADP_HEADED=1 for a visible browser)")
        path = download_schedule(store=args.store, headed=headed, force=True)
        print(f"[adp-schedule-only] wrote {path}")
        # Same loader as nightly: schedule_backend.build_employee_schedule_records
        # (paid hours scale-down only; never inflate sparse weeks — keeps avg
        # concurrent ≈ headcount). Console concurrent uses wall-clock ranges.
        bq_env = {**os.environ, "BHAGA_DATASTORE": "bigquery", "PYTHONUNBUFFERED": "1"}
        subprocess.run(
            [
                sys.executable,
                "-m",
                "agents.bhaga.scripts.backfill_from_downloads",
                "--store",
                args.store,
                "--skip",
                "square",
                "--skip",
                "adp_shifts",
                "--skip",
                "adp_punches",
                "--skip",
                "adp_rates",
                "--skip",
                "adp_liability",
                "--skip",
                "square_rollup",
                "--skip",
                "adp_timecard_gaps",
                "--refresh-date",
                refresh_date.isoformat(),
            ],
            cwd=str(PROJECT_ROOT),
            check=True,
            env=bq_env,
        )
        print("[adp-schedule-only] BQ upsert complete")
        return 0

    # Console "Write to ADP" on missing punches (Issue #356): write the approved
    # clock-outs, then fall through to the timecard-only resync below so the
    # fixed punches land in adp_punches and drop off adp_timecard_gaps. The
    # resync targets the pay period of the latest fix (Issue #358) — "yesterday"
    # is the next period once ADP's open period lags the calendar — and loads
    # the export the write job verified instead of logging in again.
    after_punch_fix = False
    keep_punch_fix_export = False
    load_end = refresh_date
    if _env_skip("BHAGA_PUNCH_FIX_APPLY_ONLY"):
        args.store = os.environ.get("BHAGA_STORE") or args.store
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        from agents.bhaga.scripts.punch_fix_apply import run_from_env  # noqa: PLC0415

        counts = run_from_env(args.store)
        if not counts.get("max_date"):
            print("[punch-fix] nothing changed in ADP — skipping resync")
            return 0
        refresh_date = counts["max_date"]
        # Still load every finished day the export holds, not just through the fix.
        load_end = max(load_end, refresh_date)
        keep_punch_fix_export = bool(counts.get("export_on_disk"))
        os.environ["BHAGA_ADP_TIMECARD_ONLY"] = "1"
        after_punch_fix = True

    # Console "Sync clocked hours" (Issue #267): Timecard scrape + BQ shifts/punches
    # only — no pay_info (token hourlies), no Square/KDS/model. Before completeness
    # so it works mid-day after ADP punch-out fixes. Forces a fresh Timecard XLSX.
    # BHAGA_ADP_SYNC_ALL (console "Sync ADP", Issue #337) rides the same login and
    # adds earnings, liability and pay rates — every ADP read, never a payroll draft.
    sync_all = _env_skip("BHAGA_ADP_SYNC_ALL")
    if sync_all or _env_skip("BHAGA_ADP_TIMECARD_ONLY"):
        args.store = os.environ.get("BHAGA_STORE") or args.store
        print(
            f"[adp-timecard-only] store={args.store} sync_all={sync_all} "
            f"target_date={refresh_date.isoformat()} — "
            f"{'all ADP reads' if sync_all else 'timecard + BQ hours only'}"
        )
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        from skills.adp_run_automation.runner import (  # noqa: PLC0415
            DOWNLOADS_DIR,
            download_adp_bundle,
        )
        today_xlsx = DOWNLOADS_DIR / f"Timecard-{_today_ct().isoformat()}.xlsx"
        meta = today_xlsx.with_suffix(today_xlsx.suffix + ".target-meta.json")
        today_sched = DOWNLOADS_DIR / f"Schedule-{_today_ct().isoformat()}.json"
        today_gaps = DOWNLOADS_DIR / f"TimecardsUI-{_today_ct().isoformat()}.json"
        cached_exports = [today_xlsx, meta, today_sched, today_gaps]
        if sync_all:
            cached_exports.append(DOWNLOADS_DIR / f"Earnings-and-Hours-V1-{_today_ct().isoformat()}.xlsx")
        if keep_punch_fix_export:
            print("[adp-timecard-only] reusing the write job's post-write export (no second login)")
        else:
            for cached in cached_exports:
                if cached.exists():
                    cached.unlink()
                    print(f"[adp-timecard-only] removed cached {cached.name} (force re-scrape)")
        headed = _env_skip("BHAGA_ADP_HEADED")
        print(
            f"[adp-timecard-only] headed={headed} "
            f"(set BHAGA_ADP_HEADED=1 for a visible browser)"
        )
        # Team Schedule rides the same login (open shifts, Issue #342); earnings,
        # liability and pay rates only for Sync ADP. A punch write cannot change
        # the schedule, so its resync skips the ~2 min schedule walk.
        result = download_adp_bundle(
            store=args.store,
            target_date=refresh_date,
            include_earnings=sync_all,
            include_schedule=not after_punch_fix,
            include_extras=sync_all,
            headed=headed,
        )
        if result["errors"].get("adp_timecard") or not result.get("timecard_xlsx"):
            raise RuntimeError(
                f"[adp-timecard-only] timecard scrape failed: "
                f"{result['errors'].get('adp_timecard')}"
            )
        print(f"[adp-timecard-only] wrote {result['timecard_xlsx']}")
        skips = ["square", "square_rollup"]
        # The loader reads the newest file on disk, so a failed scrape must be
        # skipped rather than reload yesterday's export as if it were fresh.
        for key, source in (("adp_earnings", "adp_rates"), ("adp_liability", "adp_liability")):
            if not sync_all or result["errors"].get(key):
                skips.append(source)
                if sync_all:
                    print(f"[adp-timecard-only] WARN: {key} scrape failed "
                          f"({result['errors'][key]}); skipping its load")
                    _note_partial(key, result["errors"][key])
        if after_punch_fix:
            skips.append("adp_schedule")
        elif result.get("schedule_json") and not result["errors"].get("adp_schedule"):
            print(f"[adp-timecard-only] schedule refreshed → {result['schedule_json']}")
        else:
            skips.append("adp_schedule")
            print(
                f"[adp-timecard-only] WARN: schedule refresh failed "
                f"({result['errors'].get('adp_schedule')}); clocked hours still load"
            )
            if result["errors"].get("adp_schedule"):
                _note_partial("adp_schedule", result["errors"]["adp_schedule"])
        if result["errors"].get("adp_timecard_gaps") or not result.get("timecards_ui_json"):
            skips.append("adp_timecard_gaps")
            print(
                f"[adp-timecard-only] WARN: timecard gaps refresh failed "
                f"({result['errors'].get('adp_timecard_gaps')}); clocked hours still load"
            )
            if result["errors"].get("adp_timecard_gaps"):
                _note_partial("adp_timecard_gaps", result["errors"]["adp_timecard_gaps"])
        bq_env = {**os.environ, "BHAGA_DATASTORE": "bigquery", "PYTHONUNBUFFERED": "1"}
        subprocess.run(
            [
                sys.executable,
                "-m",
                "agents.bhaga.scripts.backfill_from_downloads",
                "--store",
                args.store,
                *[a for s in skips for a in ("--skip", s)],
                "--refresh-date",
                refresh_date.isoformat(),
                # The Timecard export runs through today; a daytime sync must not
                # land today's in-progress punches (they flip the console's
                # actual→schedule handoff and hide today's schedule).
                "--end",
                load_end.isoformat(),
            ],
            cwd=str(PROJECT_ROOT),
            check=True,
            env=bq_env,
        )
        stamp_start = refresh_date - datetime.timedelta(days=13)
        _stamp_adp_hours_scraped_at(stamp_start, refresh_date)
        print("[adp-timecard-only] BQ upsert complete")
        _refresh_stale_payroll_drafts(args.store)
        return 0

    # Hourly ``bhaga-payroll-reconcile-<store>`` (#579): catches console-side
    # changes (rates, bonuses, perks) no ADP sync would, and retries a draft
    # that stopped before Preview. ADP is only opened when the totals differ.
    if _env_skip("BHAGA_PAYROLL_RECONCILE"):
        args.store = os.environ.get("BHAGA_STORE") or args.store
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        busy = _other_execution_running(args.store)
        if busy:
            print(
                f"[adp_payroll_draft] BREADCRUMB reconcile_skipped store={args.store} "
                f"busy={busy} — another {args.store} run is in flight; next tick checks again"
            )
            return 0
        if not args.dry_run:
            _refresh_stale_payroll_drafts(args.store, materialize_first=False)
        return 0

    # Monday 07:00 CT ``bhaga-payroll-draft`` + /payroll button: Start→Preview
    # and leave In Progress (never Approve/Save/Delete). Before the completeness
    # gate so a 7am Monday run is not refused as "today's sources still in flight".
    if _env_skip("BHAGA_PAYROLL_DRAFT_ONLY"):
        args.store = os.environ.get("BHAGA_STORE") or args.store
        print(
            f"[adp-payroll-draft-only] store={args.store} "
            f"refresh_date={refresh_date.isoformat()} — Start→Preview, leave draft"
        )
        os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
        if args.dry_run:
            write_payroll_draft_status("ok", skipped="dry_run")
            return 0
        write_payroll_draft_status(
            "running",
            store=args.store,
            refresh_date=refresh_date.isoformat(),
            period_start=os.environ.get("BHAGA_PAYROLL_PERIOD_START") or "",
            period_end=os.environ.get("BHAGA_PAYROLL_PERIOD_END") or "",
        )
        try:
            profile = _load_profile(args.store)
            draft_result = _maybe_run_period_end_payroll_draft(
                store=args.store,
                refresh_date=refresh_date,
                profile=profile,
                dry_run=False,
            )
        except Exception as draft_exc:  # noqa: BLE001
            print(
                f"[adp_payroll_draft] BREADCRUMB draft_only_failed "
                f"refresh_date={refresh_date.isoformat()} err={draft_exc!r}",
                file=sys.stderr,
            )
            write_payroll_draft_status("fail", error=repr(draft_exc))
            return 1
        extra: dict = {}
        if draft_result:
            extra["period_start"] = draft_result.get("period_start")
            extra["period_end"] = draft_result.get("period_end")
            extra["preview_hours"] = draft_result.get("preview_hours")
            extra["preview_gross"] = draft_result.get("preview_gross")
        write_payroll_draft_status("ok", **extra)
        return 0

    # Self-clean any one-shot maintenance smart-retry scheduler for this date. The
    # run it triggered (or any stale one for the same date) is removed here so the
    # scheduler never re-fires. Cloud-only + best-effort (never blocks the run);
    # see agents/bhaga/scripts/retry_scheduler.py.
    if not args.dry_run and os.environ.get("BHAGA_STATE_BACKEND") == "firestore":
        try:
            from agents.bhaga.scripts.retry_scheduler import delete_retry_schedule  # noqa: PLC0415
            if delete_retry_schedule(refresh_date.isoformat()):
                print(f"[adp_login] cleaned up smart-retry scheduler "
                      f"bhaga-retry-{refresh_date.isoformat()}")
        except Exception as exc:  # noqa: BLE001
            print(f"[adp_login] WARN: retry-scheduler cleanup failed (non-fatal): {exc}")

    if not args.dry_run and _should_record_pipeline_run():
        try:
            from core.datastore import ensure_schema  # noqa: PLC0415
            applied = ensure_schema()
            if applied:
                print(f"[schema] applied migrations: {applied}", file=sys.stderr)
        except Exception as exc:  # noqa: BLE001
            print(f"[schema] WARN: ensure_schema failed: {exc}", file=sys.stderr)
        _snapshot_store_hours(args.store)

    # ── Completeness gate ────────────────────────────────────────────
    # Refuse to run for a refresh_date whose data sources are still in
    # flight (today before 21:00 CT, or any future date). Without this
    # gate, an operator who runs `--date <past>` at 13:00 CT to recover
    # from yesterday's failure would still trigger a partial today-pull
    # AND write markers under run-<today_ct>/ that block the nightly
    # cron. See the marker-dir refactor above for the other half of the
    # fix. Place BEFORE any data fetches / step runs / marker writes.
    if not is_refresh_date_complete(refresh_date):
        now_ct = datetime.datetime.now(CT)
        raise SystemExit(
            f"ERROR: refresh_date={refresh_date.isoformat()} is not yet complete.\n"
            f"  Now (CT): {now_ct.strftime('%Y-%m-%d %H:%M:%S %Z')}\n"
            f"  Required: today_ct > refresh_date OR "
            f"(today_ct == refresh_date AND hour >= "
            f"{_SHOP_CLOSE_BUFFER_HOUR_CT}:00 CT)\n"
            f"  Fix: wait until {_SHOP_CLOSE_BUFFER_HOUR_CT}:00 CT for today's "
            f"run, or pass --date <past-date> for backfill."
        )

    # ── Circuit breaker: refuse a fresh scheduled run while HALTED ──────
    # The breaker trips when a previous run produced semantically-bad output
    # (e.g. dead adp_paid). Refusing here stops the nightly from silently
    # repeating the known-bad computation. EXIT_HALTED is DISTINCT from the
    # OTP-pending exit (return 0): "waiting for the operator" must never be
    # read as "bad output". An in-flight OTP READY resume is allowed through
    # (it's completing a handshake, not a fresh attempt); --ignore-halt /
    # BHAGA_IGNORE_HALT lets the operator run a fix (which auto-clears below).
    halt = None if args.dry_run else _adapter_get_pipeline_halt(include_expired=True)

    # An expired breaker resumes — but never silently. Clear it, say so, and let
    # the run proceed; a breaker that holds unattended is the six-day outage.
    if halt and halt.get("expired"):
        print(f"[pipeline_halt] breaker EXPIRED (tripped {halt.get('since')}, "
              f"TTL reached at {halt.get('expires_at')}) — auto-resuming.",
              file=sys.stderr)
        try:
            failure_alert(
                step="pipeline_halt_expired",
                exception=RuntimeError(
                    f"breaker expired without operator action: {halt.get('reason')}"
                ),
                date=refresh_date.isoformat(),
                evidence_uri=None,
                extra=(
                    "The circuit breaker reached its TTL and auto-resumed. Nobody "
                    "acted on the original fault, so the underlying defect may still "
                    "be present — check the reason above against tonight's output."
                ),
            )
        except Exception:  # noqa: BLE001, S110
            pass
        try:
            _adapter_clear_pipeline_halt()
        except Exception:  # noqa: BLE001, S110
            pass
        halt = None

    # A model-scoped breaker stops model writes only. Raw ingest keeps running:
    # refusing to collect Square/ADP data cannot fix a bad computation, and on
    # 2026-09-07 it cost six days of raw data that then had to be backfilled.
    if halt and not args.ignore_halt and halt.get("scope") != "all":
        print(f"[pipeline_halt] breaker tripped at scope=model "
              f"({halt.get('reason')}) — skipping model writes, CONTINUING raw "
              f"ingest.", file=sys.stderr)
        args.skip_model = True
        halt = None

    if halt and not args.ignore_halt:
        pending = _adapter_get_pending_otp(refresh_date)
        otp_resume = bool(pending and pending.get("ready_received"))
        if not otp_resume:
            msg = (
                f"pipeline HALTED since {halt.get('since')} "
                f"(tripped by refresh_date={halt.get('refresh_date')}): "
                f"{halt.get('reason')}"
            )
            print(f"\n!!! REFUSING TO RUN — {msg}", file=sys.stderr)
            print("    Fix the regression + deploy, then re-run with "
                  "--ignore-halt (a healthy run auto-clears the breaker), or "
                  "clear it manually via state_adapter.clear_pipeline_halt().",
                  file=sys.stderr)
            try:
                failure_alert(
                    step="pipeline_halt",
                    exception=RuntimeError(msg),
                    date=refresh_date.isoformat(),
                    evidence_uri=None,
                    extra=(
                        "The circuit breaker is tripped: a prior run produced "
                        "semantically-bad model output and the nightly is "
                        "refusing to repeat it. Investigate the recorded reason, "
                        "deploy the fix, then re-run with --ignore-halt — a fully "
                        "healthy run clears the breaker automatically."
                    ),
                )
            except Exception:  # noqa: BLE001, S110
                pass
            return EXIT_HALTED
        print(f"[pipeline_halt] breaker is tripped but this is an OTP READY "
              f"resume — allowing it to complete the handshake.")
    elif halt and args.ignore_halt:
        print(f"[pipeline_halt] breaker tripped ({halt.get('reason')}) but "
              f"--ignore-halt set — proceeding (a healthy run will clear it).")

    profile = _load_profile(args.store)
    data_start = datetime.date.fromisoformat(profile["calibration"]["first_data_window"]["start"])
    # Stores opened after the Sheets exit (Houston) have no model sheet.
    spreadsheet_id = (
        resolve_sheet_id("bhaga_model", profile)
        if "bhaga_model" in profile.get("google_sheets", {}) else ""
    )
    # process_reviews reads Austin's ClickUp review channel; a store without its
    # own channel in the profile must not ingest Austin's reviews.
    if not (profile.get("clickup") or {}).get("review_channel") and not args.skip_reviews:
        print(f"[review_fetch] SKIPPED — store={args.store} has no clickup.review_channel")
        args.skip_reviews = True

    # Pre-run review_bonus_period row count, for the post-rebuild semantic guard
    # (require credited bonuses to survive the rebuild). Read once up front; soft.
    prev_review_bonus_rows = (
        0 if args.dry_run or not spreadsheet_id
        else _read_review_bonus_row_count(spreadsheet_id=spreadsheet_id, store=args.store)
    )

    # ---- Incremental window resolution ----------------------------------
    # Source of truth: Model sheet's config tab `data_window_end`.
    # gap = [data_window_end + 1, refresh_date]
    # If the sheet has no entry yet, this is a fresh install -> full backfill
    # from `data_start`. After that first run, all subsequent runs are
    # strictly incremental.
    # `prev_end` is captured for the post-condition guard at the end of
    # main(); we want the SAME value the gap window was computed against,
    # so we set it unconditionally here (None in the --from-date /
    # --skip-square branches where there's nothing to compare against).
    prev_end: datetime.date | None = None
    _from_override = args.from_date or args.window_from
    if _from_override:
        gap_start = datetime.date.fromisoformat(_from_override)
        gap_source = "--from/--to window" if args.window_from and not args.from_date else "--from-date override"
    elif args.skip_square:
        gap_start = refresh_date
        gap_source = "(square skipped)"
    else:
        # BQ-coverage-based gap resolver (BQ = single source of truth).
        # Ask BQ which days are already present; scrape only the missing prefix.
        # Falls back to the sheet-based path when BQ is unavailable (e.g. local dev
        # with BHAGA_DATASTORE unset) so the laptop flow keeps working.
        _bq_client_available = False
        try:
            from core.datastore import get_client as _bq_get_client
            _bq_client_available = _bq_get_client() is not None
        except Exception:  # noqa: BLE001
            pass

        if _bq_client_available:
            from agents.bhaga.scripts.bq_coverage import SOURCE_COVERAGE, missing_ranges as _missing_ranges
            _sq_table, _sq_col = SOURCE_COVERAGE["square_transactions"]
            _bq_gaps = _missing_ranges(
                _sq_table, _sq_col, data_start, refresh_date,
                closed=[datetime.date.fromisoformat(d) for d in profile.get("closed_dates") or []],
            )
            if _bq_gaps:
                gap_start = _bq_gaps[0][0]
                gap_source = f"bq-coverage: earliest-missing={gap_start}"
            else:
                # All days already in BQ; still refresh today for idempotency.
                gap_start = refresh_date
                gap_source = "bq-coverage: fully-covered -> today"
        else:
            # BQ unavailable — fall back to sheet-based window (laptop dev path).
            prev_end, cell_was_empty = _read_data_window_end_from_sheet(
                spreadsheet_id=spreadsheet_id, store=args.store
            )
            gap_start, gap_source = compute_gap_window(
                prev_end=prev_end,
                cell_was_empty=cell_was_empty,
                data_start=data_start,
                refresh_date=refresh_date,
            )

    needs_square_scrape = (not args.skip_square) and (gap_start <= refresh_date)

    # Fresh install: this is a full backfill from data_start, not an
    # incremental nightly.  Two consequences:
    #   1. ADP Timecard must select ALL pay periods (target_date=None triggers
    #      "Select All" in the pay-period dropdown) rather than just the single
    #      period containing refresh_date.  One login, one OTP, all data.
    #   2. Earnings should always be included so wage-rate data is present for
    #      the model sheet (override the Mon/Tue auto-gate).
    # Fresh install: gap covers the entire history from data_start.
    # With BQ coverage, this is when the gap starts at data_start.
    # With the sheet-based fallback path, it's the legacy "cell_was_empty" case.
    is_fresh_install = (
        gap_start == data_start
        and ("fresh install" in gap_source or "bq-coverage: earliest-missing" in gap_source)
    )
    adp_target_date: datetime.date | None = None if is_fresh_install else refresh_date

    include_rates = (
        True if is_fresh_install  # always pull earnings on backfill
        else (False if args.skip_rates else _should_run_rates(override=args.include_rates if args.include_rates != "auto" else None))
    )

    headed = not args.headless  # default headed

    # ── Resolve per-source date overrides ──────────────────────────────
    square_from = (
        datetime.date.fromisoformat(args.square_from) if args.square_from
        else gap_start
    )
    square_to = (
        datetime.date.fromisoformat(args.square_to) if args.square_to
        else refresh_date
    )

    if args.adp_pay_period == "all":
        adp_target_date = None  # triggers "Select All" in the pay-period dropdown
    elif args.adp_to:
        adp_target_date = datetime.date.fromisoformat(args.adp_to)
    # else: adp_target_date was already set above (None for fresh install, refresh_date otherwise)

    # Unified window defaults for ADP earnings: explicit --adp-from/--adp-to win;
    # otherwise fall back to the unified --from/--to window.
    adp_window_from = (
        datetime.date.fromisoformat(args.adp_from) if args.adp_from
        else (datetime.date.fromisoformat(args.window_from) if args.window_from else None)
    )
    adp_window_to = (
        datetime.date.fromisoformat(args.adp_to) if args.adp_to
        else (datetime.date.fromisoformat(args.window_to) if args.window_to else None)
    )
    # Earnings always uses custom date range + Employment=All in the bundle.
    # ADP From/To is check date, not period dates (Issue #251, 2026-08-18).
    earnings_custom_range = True
    # A windowed run with no explicit pay-period override => Select All periods
    # (extra periods upsert harmlessly via keyed BQ MERGE).
    if args.window_from and not args.adp_pay_period and not args.adp_to:
        adp_target_date = None  # Select All pay periods
    # Always include earnings on an explicit backfill window.
    if args.window_from:
        include_rates = True

    print(f"\n{'='*60}")
    print(f"BHAGA daily_refresh  store={args.store}  refresh_date={refresh_date.isoformat()}")
    print(f"  gap source:     {gap_source}")
    print(f"  gap window:     {gap_start.isoformat()} → {refresh_date.isoformat()}"
          + ("  (empty — nothing to scrape)" if not needs_square_scrape and not args.skip_square else ""))
    if args.window_from or args.window_to:
        print(f"  unified window: {args.window_from or '(start)'} → {args.window_to or '(end)'}"
              f"  earnings_custom_range={earnings_custom_range}")
    print(f"  fresh_install:  {is_fresh_install}")
    print(f"  adp_target:     {adp_target_date!r}{'  (Select All pay periods)' if adp_target_date is None else ''}")
    print(f"  include_rates:  {include_rates}")
    print(f"  headed:         {headed}")
    print(f"  dry_run:        {args.dry_run}")
    print(f"{'='*60}")

    # ── Force-recompute marker clear (BHAGA_FORCE_MODEL_RECOMPUTE=1) ──────────
    # When trigger_dated_refresh runs in recompute-only mode it injects this env.
    apply_force_model_recompute(refresh_date)
    apply_force_rescrape(refresh_date)

    t_start = time.monotonic()
    info_ping(
        f"daily refresh starting for {refresh_date.isoformat()} "
        f"(gap={gap_start.isoformat()}..{refresh_date.isoformat()}, "
        f"include_rates={include_rates})"
    )

    failures: list[tuple[str, Exception]] = []
    artifacts: dict[str, pathlib.Path | None] = {
        "square_csv": None, "adp_timecard_xlsx": None, "adp_earnings_xlsx": None,
    }
    master_stats: dict[str, int] = {}
    review_prefetch_path: pathlib.Path | None = None

    # ════════════════════════════════════════════════════════════════════
    # Phase 1: PARALLEL data gathering — Square, ADP, and review-fetch
    # run concurrently. Each gets its own error handling; a failure in
    # one does NOT block the others.
    # ════════════════════════════════════════════════════════════════════
    needs_square_txn = needs_square_scrape and not step_already_done(refresh_date, "square_transactions")
    needs_square_kds = needs_square_scrape and not args.skip_kds and not step_already_done(refresh_date, "square_kds")
    needs_square = needs_square_txn or needs_square_kds
    # Marker AND receipt: the Firestore marker proves a scrape ran, the BQ
    # receipt proves its export actually landed. Requiring both means a marker
    # that outlived its container-local files can no longer suppress the scrape,
    # while a date that genuinely loaded still skips — so scrape frequency (and
    # OTP exposure) is unchanged except in the broken case.
    needs_adp = not args.skip_timecard and not (
        step_already_done(refresh_date, "adp_reports")
        and _adp_timecard_loaded(args.store, refresh_date)
    )
    needs_review_fetch = not args.skip_reviews

    if not needs_square and not args.skip_square and not needs_square_scrape:
        print("[square_transactions] SKIPPED — already covered through refresh_date.")

    # ── OTP availability gate (two-step READY handshake) ──────────────
    # Decide which portals THIS run will actually need an OTP for (i.e. will
    # launch a browser). If none, this is the zero-OTP happy path — no READY
    # request is ever posted. If at least one will, consult the pending
    # checkpoint:
    #   - no checkpoint        → post ONE READY request covering all portals,
    #                            persist the checkpoint, and EXIT CLEANLY (0).
    #   - checkpoint, no READY → already-outstanding request; exit cleanly
    #                            (or, if 48h elapsed, skip ONLY the OTP steps).
    #   - checkpoint + READY   → operator is active; proceed to trigger a
    #                            FRESH code per portal back-to-back.
    otp_portals: list[str] = []
    if not args.dry_run:
        if _square_will_launch_browser(
            needs_square=needs_square, gap_start=square_from,
            end_date=square_to, refresh_date=refresh_date, skip_kds=args.skip_kds,
        ):
            otp_portals.append("Square")
        if _adp_will_launch_browser(
            needs_adp=needs_adp, target_date=adp_target_date,
            include_earnings=include_rates,
            earnings_start=adp_window_from,
            earnings_end=adp_window_to,
        ):
            otp_portals.append("ADP")

    serialize_otp = False
    if otp_portals:
        decision, info = otp_gate.evaluate(refresh_date, otp_portals)
        print(f"[otp_gate] portals={otp_portals} decision={decision} "
              f"({info.get('reason')})")
        if decision == otp_gate.EXIT_PENDING:
            if info.get("first_request"):
                _adapter_save_pending_otp(
                    refresh_date, otp_portals,
                    requested_at=datetime.datetime.now(CT).isoformat(),
                    agent="bhaga",
                )
                ready_request(date=refresh_date.isoformat(), portals=otp_portals)
                print("[otp_gate] posted READY request + checkpoint; exiting "
                      "cleanly (exit 0). Will resume when operator replies READY.")
            else:
                print("[otp_gate] READY request already outstanding; exiting "
                      "cleanly without re-pinging the operator.")
            _RUN_SUMMARY["status_override"] = "otp_pending"
            return 0
        if decision == otp_gate.SKIP_OTP:
            otp_skipped_alert(date=refresh_date.isoformat(), portals=otp_portals)
            _adapter_clear_pending_otp(refresh_date)
            if "Square" in otp_portals:
                args.skip_square = True
                needs_square = False
            if "ADP" in otp_portals:
                args.skip_timecard = True
                needs_adp = False
            print(f"[otp_gate] 48h cap hit — skipped {otp_portals}; finishing "
                  "every step that does NOT need an OTP.")
        elif decision == otp_gate.PROCEED:
            # Inline autostart (default) or READY already received (require-ready
            # rollback mode): bound the OTP code wait to 15 min. In the inline
            # path, ADP may not challenge at all (trusted-device session); if it
            # does, the runner posts a Slack OTP-code ask for up to 900 s, then
            # raises OtpWaitTimeout (caught below as a graceful ADP skip).
            # Serialize OTP portals so two SMS can't collide.
            os.environ.setdefault("BHAGA_OTP_WAIT_S", "900")
            serialize_otp = len(otp_portals) > 1
            # Pre-flight smoke test before spending an OTP: launch a throwaway
            # browser (same retry path as the real scrape) so a transient
            # container crash heals here for free instead of burning the
            # operator's SMS on a launch that would TargetClosedError. Only in
            # headless/container mode (where the 5/31 crash happened); skipped on
            # the laptop so a dev run doesn't flash a window. Non-fatal — the
            # scrape launch has its own retry; this just heals + leaves a crumb.
            # The bool is intentionally discarded: it does NOT gate the OTP spend
            # (a false negative here must not block a scrape that might succeed).
            if not headed:
                _preflight_browser_ok()

    # ── Build + run the data-gathering pipelines ──────────────────────
    pipeline_specs: dict = {}
    if needs_square:
        pipeline_specs["square"] = functools.partial(
            _run_square_pipeline,
            gap_start=square_from,
            end_date=square_to,
            store=args.store,
            headed=headed,
            refresh_date=refresh_date,
            dry_run=args.dry_run,
            skip_kds=args.skip_kds,
        )
    if needs_adp:
        if is_fresh_install:
            print(f"  [adp] FRESH INSTALL: target_date=None (Select All pay periods), include_earnings=True")
        pipeline_specs["adp"] = functools.partial(
            _run_adp_pipeline,
            store=args.store,
            target_date=adp_target_date,
            include_earnings=include_rates,
            headed=headed,
            refresh_date=refresh_date,
            dry_run=args.dry_run,
            earnings_start=adp_window_from,
            earnings_end=adp_window_to,
            earnings_custom_range=earnings_custom_range,
        )
    elif not args.skip_timecard:
        # Parity with run_step's SKIPPED line. Without this a marker-skipped ADP
        # pipeline printed nothing at all, which is why the 2026-09-14 rerun's
        # log gave no hint that ADP had been bypassed.
        print(
            f"\n[adp_pipeline] SKIPPED — adp_reports marker done AND BQ load "
            f"receipt present for refresh_date={refresh_date.isoformat()}"
        )
    if needs_review_fetch:
        _rev_since_override = args.reviews_since or args.window_from
        pipeline_specs["review_fetch"] = functools.partial(
            _run_review_fetch,
            store=args.store,
            dry_run=args.dry_run,
            since_override=_rev_since_override,
        )

    results = _execute_pipelines(pipeline_specs, serialize_otp=serialize_otp)

    # Only a successful ADP pipeline in THIS execution guarantees exports on
    # local disk, so only then may load_raw_bigquery treat their absence as a
    # failure. An ADP pipeline that failed (unanswered OTP, login error) is a
    # documented graceful skip that must still exit 0, and an ADP pipeline that
    # was skipped had its data verified present in BQ by the scrape gate.
    adp_exports_expected = bool(
        getattr(results.get("adp"), "success", False)
    )

    # Collect results from all pipelines (executor captured exceptions into
    # failed PipelineResults, so the contract is uniform here).
    otp_portal_failed = False
    for pipeline_name, pr in results.items():
        _RUN_SUMMARY.setdefault("source_pulls", []).append({
            "source": {"review_fetch": "google_reviews"}.get(pipeline_name, pipeline_name),
            "started_at_utc": pr.started_at_utc,
            "finished_at_utc": pr.finished_at_utc,
            "status": "success" if pr.success else "failed",
            "error": (f"{type(pr.error).__name__}: {pr.error}" if pr.error else None),
        })
        if not pr.success:
            if pr.error:
                # Inline-OTP timeout on ADP: the operator didn't reply with the
                # SMS code within BHAGA_OTP_WAIT_S seconds. Treat as a graceful
                # ADP-skip: alert, continue on existing ADP data, do NOT count
                # as a hard failure, do NOT trip the pipeline halt breaker.
                if pipeline_name == "adp" and _is_otp_wait_timeout(pr.error):
                    print(f"[otp_gate] ADP inline OTP timed out — skipping ADP step; "
                          f"next nightly will retry. ({pr.error})")
                    otp_skipped_alert(date=refresh_date.isoformat(), portals=["ADP"])
                    _RUN_SUMMARY["source_pulls"][-1]["status"] = "skipped_otp_timeout"
                    _note_partial("adp", pr.error)
                    continue
                # ADP login throttle (sorry.adp.com interstitial persisted across
                # all login attempts): transient upstream rate-limit. Treat as a
                # graceful ADP-skip identical to the OTP-timeout path — alert,
                # continue on existing ADP data, do NOT trip the halt breaker.
                # Next nightly or Retry-Dates rerun will re-attempt.
                if _handle_adp_throttle_skip(
                    pipeline_name, pr, _RUN_SUMMARY, refresh_date.isoformat()
                ):
                    _note_partial("adp", pr.error)
                    continue
                failures.append((pipeline_name, pr.error))
                if pipeline_name in ("square", "adp"):
                    otp_portal_failed = True
                ev_uri = _record_failure(refresh_date, pipeline_name, pr.error)
                try:
                    if _is_scrape_lock_held(pr.error):
                        # Concurrent execution refused — another Cloud Run task
                        # holds the distributed scrape lock. The second execution
                        # correctly bailed out without firing a duplicate SMS.
                        # Extract structured details from ScrapeLockHeldError.
                        exc = pr.error
                        while exc is not None:
                            if type(exc).__name__ == "ScrapeLockHeldError":
                                break
                            exc = exc.__cause__ or exc.__context__
                        _adapter_record_step_failure(
                            refresh_date,
                            pipeline_name,
                            error=(
                                f"concurrent_execution: lock={getattr(exc, 'lock_name', '?')} "
                                f"held_by={getattr(exc, 'held_by', '?')} "
                                f"acquired_at={getattr(exc, 'acquired_at', '?')} "
                                f"expires_at={getattr(exc, 'expires_at', '?')}"
                            ),
                            evidence_uri=ev_uri,
                        )
                        scrape_concurrency_alert(
                            date=refresh_date.isoformat(),
                            portal=pipeline_name.capitalize(),
                            held_by=getattr(exc, "held_by", "unknown"),
                            lock_name=getattr(exc, "lock_name", "unknown"),
                            expires_at=getattr(exc, "expires_at", "unknown"),
                        )
                    else:
                        failure_alert(
                            step=pipeline_name, exception=pr.error,
                            date=refresh_date.isoformat(),
                            evidence_uri=ev_uri,
                        )
                except Exception:  # noqa: BLE001, S110
                    pass
            continue

        if pipeline_name == "square":
            artifacts["square_counts"] = pr.artifacts.get("square_counts")
            artifacts["square_kds_counts"] = pr.artifacts.get("square_kds_counts")
            master_stats = pr.master_stats
            try:
                mark_step_done(refresh_date, "square_transactions")
                mark_step_done(refresh_date, "consolidate_csv")
                if pr.artifacts.get("square_kds_counts"):
                    mark_step_done(refresh_date, "square_kds")
            except Exception as mark_exc:  # noqa: BLE001
                print(f"  [square] WARN: marker write failed: {mark_exc}")

        elif pipeline_name == "adp":
            artifacts["adp_timecard_xlsx"] = pr.artifacts.get("adp_timecard_xlsx")
            artifacts["adp_earnings_xlsx"] = pr.artifacts.get("adp_earnings_xlsx")
            try:
                mark_step_done(refresh_date, "adp_reports")
            except Exception as mark_exc:  # noqa: BLE001
                print(f"  [adp] WARN: marker write failed: {mark_exc}")

        elif pipeline_name == "review_fetch":
            review_prefetch_path = pr.artifacts.get("prefetched_messages")

    # OTP portals completed (or none were needed / they were skipped at the
    # cap): tear down the pending checkpoint so a same-day rerun doesn't think
    # the run is still awaiting READY. If an OTP portal FAILED after READY we
    # keep the checkpoint (ready_received stays True) so the retry proceeds
    # straight to a fresh code without re-asking for availability.
    if otp_portals and not otp_portal_failed and not args.dry_run:
        try:
            _adapter_clear_pending_otp(refresh_date)
        except Exception as exc:  # noqa: BLE001
            print(f"[otp_gate] WARN: could not clear pending checkpoint: {exc}")

    # ── Auto-recover stale downstream markers on OTP-portal recovery ──
    # If an OTP portal (square/adp) produced FRESH data on THIS run while the
    # downstream markers are already done from a PRIOR partial run, those steps
    # would short-circuit and the fresh data would never reach the Model sheet
    # (data_window_end stuck — the 2026-05-31 incident). Invalidate them so they
    # recompute. Always on (safe by construction: idempotent upserts + the
    # post-condition guard below verifies data_window_end actually advanced).
    _recover_stale_downstream_markers(refresh_date, results, dry_run=args.dry_run)

    # State-driven raw-vs-model reconciliation: runs on EVERY execution (including
    # pure retriggers where the scrape was skipped). Catches the $0-inside-window
    # class that _recover_stale_downstream_markers misses because that function only
    # fires on a fresh scrape success (2026-06-09 incident).
    _detect_and_clear_stale_model(refresh_date, dry_run=args.dry_run)

    _prepare_projection_recovery(refresh_date, args.store, dry_run=args.dry_run)

    # ════════════════════════════════════════════════════════════════════
    # Phase 2: SEQUENTIAL downstream — write raw sheets, update model,
    # then attribution-phase of process_reviews.
    # ════════════════════════════════════════════════════════════════════

    failed_steps = {name for name, _ in failures}
    square_ok = (
        "square" not in failed_steps
        and "square_transactions" not in failed_steps
        and "consolidate_csv" not in failed_steps
        and not args.skip_square
    )
    raw_sheets_ok = False
    if square_ok or not args.skip_timecard:
        gap_csv_for_check = artifacts.get("square_csv") if isinstance(artifacts.get("square_csv"), pathlib.Path) else None

        bq_raw_env = {
            **os.environ,
            "BHAGA_DATASTORE": "bigquery",
            "PYTHONUNBUFFERED": "1",
        }

        def _load_raw_bigquery_step():
            _assert_master_not_older_than_gap(
                master_csv=MASTER_TXN_CSV, gap_csv=gap_csv_for_check,
            )
            return _run_backfill_from_downloads(
                store=args.store, refresh_date=refresh_date,
                require_adp=adp_exports_expected, env=bq_raw_env,
            )

        ok, step_val = run_step(
            "load_raw_bigquery",
            _load_raw_bigquery_step,
            refresh_date=refresh_date,
            dry_run=args.dry_run,
        )
        if ok:
            raw_sheets_ok = True
            # Select All Timecard on day-1 of an open biweek upserts closed
            # periods only; do not leave adp_reports done or the next nightly
            # skips ADP forever (2026-08-24 / Issue #267).
            clear_adp_reports_if_shifts_missing(refresh_date)
            _stamp_after_raw_load(artifacts, refresh_date, dry_run=args.dry_run)
            if step_val:
                failures.append(("load_raw_bigquery", _handle_partial_raw_load(
                    refresh_date, step_val)))
        else:
            failures.append(("load_raw_bigquery", step_val))
            # Gate: clear the scrape-done markers so the next retry re-scrapes
            # from upstream rather than trying to load absent local files.
            # (Cloud Run containers are ephemeral; local files vanish between runs.)
            # These must be the names the markers are WRITTEN under
            # (square_transactions / adp_reports); the earlier "square"/"adp"
            # spelling matched nothing, so this recovery never once fired.
            for _scrape_step in ("square_transactions", "adp_reports"):
                if step_already_done(refresh_date, _scrape_step):
                    clear_step_done(refresh_date, _scrape_step)
                    print(f"  [load_raw_bigquery] cleared {_scrape_step}.done "
                          "marker so next retry re-scrapes fresh data")
    else:
        print("[load_raw_bigquery] SKIPPED — no fresh inputs to load.")

    failed_steps = {name for name, _ in failures}
    # ── BQ-canonical model path ────────────────────────────────────────────
    # materialize_model_bq computes the model entirely from BQ raw tables.
    # No Sheet projection steps (render_raw_sheets / render_model_sheet_from_bq
    # deleted — BQ is the sole source of truth post-Sheets-exit).

    if not args.skip_model and (raw_sheets_ok or (args.skip_square and args.skip_timecard)):
        bq_model_env = {
            **os.environ,
            "BHAGA_DATASTORE": "bigquery",
            "PYTHONUNBUFFERED": "1",
        }
        # Scope the write to every date this run ingested, not just the day it
        # ran for — a catch-up covering gap_start..refresh_date rewrites raw data
        # for all of them, and a narrower scope leaves stale model rows on top of
        # it (Issue #295). materialize_model_bq ignores --dates unless
        # BHAGA_SCOPED_MATERIALIZE is set, so the default remains a full rebuild.
        model_dates = ingested_dates(
            gap_start,
            refresh_date,
            extra_windows=(
                (square_from, square_to),
                (adp_window_from, adp_window_to),
                (open_pay_period_start(profile, refresh_date), None),
                (_rate_change_floor(profile, refresh_date, run_started), None),
                (model_scope_from_env(), None),
            ),
        )
        print(f"[materialize_model_bq] scope: {len(model_dates)} date(s) "
              f"{model_dates[0]}..{model_dates[-1]}")
        bq_model_cmd = [
            sys.executable, "-m", "agents.bhaga.scripts.materialize_model_bq",
            "--store", args.store, "--dates", ",".join(model_dates),
        ]
        ok, val = run_step(
            "materialize_model_bq",
            lambda: subprocess.run(
                bq_model_cmd,
                cwd=str(PROJECT_ROOT), check=True, env=bq_model_env,
            ),
            refresh_date=refresh_date,
            dry_run=args.dry_run,
        )
        if not ok:
            failures.append(("materialize_model_bq", val))

    # Step: Google Review attribution (sequential, uses pre-fetched messages).
    # Architecture rule: ALL data fetching happens in the parallel phase.
    # process_reviews REQUIRES the pre-fetched JSON from review_fetch.
    # If review_fetch failed or produced no file, process_reviews is skipped.
    review_fetch_ok = "review_fetch" not in failed_steps
    process_reviews_ran = False
    if not args.skip_reviews and raw_sheets_ok and review_fetch_ok:
        if not review_prefetch_path or not review_prefetch_path.exists():
            print("[process_reviews] SKIPPED — review_fetch produced no output file.")
        else:
            review_cmd = [
                sys.executable, "-m", "agents.bhaga.scripts.process_reviews",
                "--store", args.store,
            ]
            if args.no_slack:
                review_cmd.append("--no-slack")
            review_cmd.extend(["--prefetched-messages", str(review_prefetch_path)])
            _rev_since = args.reviews_since or args.window_from
            _rev_until = args.reviews_until or args.window_to
            if _rev_since:
                review_cmd.extend(["--since", _rev_since])
            if _rev_until:
                review_cmd.extend(["--until", _rev_until])

            # process_reviews writes google_reviews to BQ (the system of record)
            # via load_rows. It MUST run with BHAGA_DATASTORE=bigquery or the BQ
            # client is None and the upsert silently no-ops (0 rows). Set it
            # explicitly per-step like every other BQ-writing step — do NOT rely
            # on the parent env (the sandbox job env doesn't set it globally).
            review_env = {
                **os.environ,
                "BHAGA_DATASTORE": "bigquery",
                "PYTHONUNBUFFERED": "1",
            }
            ok, val = run_step(
                "process_reviews",
                lambda: subprocess.run(
                    review_cmd, cwd=str(PROJECT_ROOT), check=True, env=review_env,
                ),
                refresh_date=refresh_date,
                dry_run=args.dry_run,
            )
            if not ok:
                failures.append(("process_reviews", val))
            else:
                process_reviews_ran = True
    elif args.skip_reviews:
        print("[process_reviews] SKIPPED — --skip-reviews flag set.")
    elif not review_fetch_ok:
        print("[process_reviews] SKIPPED — review_fetch failed in parallel phase.")
    else:
        print("[process_reviews] SKIPPED — raw_sheets_ok=False (need fresh ADP punches).")

    # ── Inventory ingest (Order Assistant) ──────────────────────────────────
    # Non-fatal: an ingest failure must not block the tip/payroll pipeline.
    # Runs after process_reviews so it doesn't delay the critical path.
    print("\n[ingest_inventory] starting incremental inventory ingest...")
    ingest_env = _build_ingest_inventory_env(run_id)
    ingest_cmd = [
        sys.executable, "-m", "agents.bhaga.scripts.ingest_inventory",
        "--store", args.store,
    ]
    ok, _ = run_step(
        "ingest_inventory",
        lambda: subprocess.run(
            ingest_cmd, cwd=str(PROJECT_ROOT), check=True, env=ingest_env,
        ),
        refresh_date=refresh_date,
        dry_run=args.dry_run,
    )
    if not ok:
        # Non-fatal: record failure for summary but don't abort the run.
        print("[ingest_inventory] FAILED (non-fatal) — inventory data will be stale for today.",
              file=sys.stderr)

    # ── Order Recommendation (dual-date, materialized — Issue #137) ────────
    # Non-fatal, mirrors ingest_inventory: a reco recompute failure must not
    # block the tip/payroll pipeline. Runs after ingest_inventory so the
    # water-fill reads today's freshly-ingested current_qty/avg_daily_usage.
    print("\n[refresh_order_reco] recomputing dual-date order recommendation...")
    os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
    from core.order_reco import refresh_order_reco  # noqa: PLC0415
    ok, _ = run_step(
        "refresh_order_reco",
        lambda: refresh_order_reco(args.store, trigger="nightly"),
        refresh_date=refresh_date,
        dry_run=args.dry_run,
    )
    if not ok:
        print("[refresh_order_reco] FAILED (non-fatal) — Order Recommendation panels will be stale.",
              file=sys.stderr)

    # ── Plaid Accounting catch-up (Issue #220) ──────────────────────────────
    # Non-fatal, no step marker: webhook is primary; this drains missed
    # SYNC_UPDATES on the existing bhaga-nightly cron. Must never abort tip/payroll.
    if not args.dry_run:
        print("\n[plaid_sync] catching up linked Plaid Items...")
        _plaid_sync_linked_items(args.store)
    else:
        print("[plaid_sync] SKIPPED — dry_run.")

    runtime_s = time.monotonic() - t_start

    if failures:
        names = ", ".join(name for name, _ in failures)
        print(f"\n=== {len(failures)} step(s) failed: {names} ===")
        # failure_alert was already called per-step. Don't double-DM.
        _RUN_SUMMARY.setdefault("failed_step", failures[0][0])
        return 1

    # ── Post-condition guard: did the new data actually land? ──────
    # Re-read bhaga_model > config.data_window_end and compare against
    # the pre-run value. If a non-empty gap was supposed to advance the
    # window but didn't, something silently swallowed the rows
    # (2026-05-23 incident). Fail loudly BEFORE writing the success
    # heartbeat — the wrapper will retry on the next 15-min wakeup.
    failed_step_names = {name for name, _ in failures}
    _model_step_ok = "materialize_model_bq" not in failed_step_names
    update_model_ran = (
        not args.skip_model
        and _model_step_ok
        and not args.dry_run
        # If --skip-square AND --skip-timecard both set, model is being
        # re-derived from existing raw data; data_window_end may legitimately
        # stay put. The rows_added_from_gap check below also covers this.
    )
    post_end: datetime.date | None = None
    if update_model_ran and not args.skip_square:
        try:
            from core.datastore import read_query as _post_rq, fq as _post_fq
            _rows = _post_rq(f"SELECT CAST(MAX(date_local) AS STRING) AS m FROM {_post_fq('square_transactions')}")
            _m = (_rows[0]["m"] if _rows else None) or ""
            if _m:
                post_end = datetime.date.fromisoformat(_m)
        except Exception as exc:  # noqa: BLE001
            print(f"  [post-condition] could not re-read data_window_end from BQ: {exc}")
            post_end = None
    try:
        _assert_data_advanced_post_condition(
            prev_end=prev_end,
            post_end=post_end,
            rows_added_from_gap=master_stats.get("rows_added", 0),
            update_model_ran=update_model_ran,
            refresh_date=refresh_date,
        )
    except RuntimeError as exc:
        print(f"\n!!! POST-CONDITION GUARD FAILED: {exc}", file=sys.stderr)
        ev_uri = _record_failure(refresh_date, "post_condition_guard", exc)
        try:
            failure_alert(
                step="post_condition_guard",
                exception=exc,
                date=refresh_date.isoformat(),
                evidence_uri=ev_uri,
                extra=(
                    "The daily refresh completed every step's marker but the "
                    "Model sheet's data_window_end did not advance despite new "
                    "Square rows merging into the master CSV. This is the "
                    "2026-05-23 silent-partial-success class — investigate "
                    "write_raw_sheets / update_model_sheet before retrying. "
                    "To force a retry, delete ~/.bhaga/state/run-"
                    f"{refresh_date.isoformat()}/write_raw_sheets.done and "
                    f"~/.bhaga/state/run-{refresh_date.isoformat()}/"
                    "update_model_sheet.done."
                ),
            )
        except Exception:  # noqa: BLE001, S110
            pass
        return 1

    # ── Value-level raw-vs-model post-condition guard ───────────────────────────
    # Complements _assert_data_advanced_post_condition (boundary check) by checking
    # per-day values: if any date has rollup gross_sales > 0 but model_daily = $0
    # AFTER the model step ran, something wrote zeroes and completed — a harder
    # failure than the window not advancing. Best-effort: BQ errors are non-fatal
    # inside _assert_model_matches_raw_rollup; a RuntimeError from drift is treated
    # identically to the boundary-post-condition failure above.
    if update_model_ran and not args.dry_run:
        try:
            _assert_model_matches_raw_rollup(refresh_date)
        except RuntimeError as exc:
            print(f"\n!!! RAW-VS-MODEL POST-CONDITION FAILED: {exc}", file=sys.stderr)
            ev_uri = _record_failure(refresh_date, "raw_vs_model_guard", exc)
            try:
                failure_alert(
                    step="raw_vs_model_guard",
                    exception=exc,
                    date=refresh_date.isoformat(),
                    evidence_uri=ev_uri,
                    extra=(
                        "materialize_model_bq completed but model_daily still shows "
                        "$0 for date(s) where square_daily_rollup has real sales. "
                        "This is the 2026-06-09 concurrent-execution class: the model "
                        "was computed from incomplete raw. Inspect square_transactions "
                        "BQ raw vs model_daily and re-run after verifying raw is complete."
                    ),
                )
            except Exception:  # noqa: BLE001, S110
                pass
            return 1

    # ── BQ-internal model verification (replaces Sheet-read verify) ────────
    # Runs on EVERY execution that actually rebuilt the model. Queries the
    # BQ model tables directly — no Sheet reads. On failure: loud RuntimeError
    # + failure_alert DM + non-zero exit, so the operator is notified the same
    # night. Skipped when the model wasn't refreshed this run (--skip-model /
    # dry-run / update failed) so we never false-positive on legitimately-empty
    # cases. Fixes the June 13 failure (Sheet-based verify read stale Sheet
    # config tab data; BQ tables are always current).
    model_verified_ok = False
    opening_date = profile.get("opening_date")
    if update_model_ran and opening_date and refresh_date.isoformat() < opening_date:
        print(f"[verify_model_bq] BREADCRUMB verify_skipped_pre_opening store={args.store} "
              f"opening_date={opening_date} — no sales yet, model tables are expected empty")
    elif update_model_ran:
        expect_kds = not args.skip_kds
        require_adp_period = _latest_closed_period_with_earnings(
            profile=profile, store=args.store, refresh_date=refresh_date,
        )
        reviews_credited = process_reviews_ran and prev_review_bonus_rows > 0
        try:
            from core.datastore import read_query, fq as _fq  # noqa: PLC0415

            # Row count + KDS checks
            verify_model_bq(args.store, expect_kds=expect_kds)
            print("[verify_model_bq] OK — all model BQ tables populated"
                  + (" (incl. KDS metrics)." if expect_kds else "."))

            # Semantic checks with cadence-aware grids from BQ
            def _bq_grid(tbl: str, cols: str) -> list[list]:
                col_list = [c.strip() for c in cols.split(",")]
                rows_bq = read_query(f"SELECT {cols} FROM {_fq(tbl)}")
                if not rows_bq:
                    return [col_list]
                return [col_list] + [[str(r.get(c, "")) for c in col_list] for r in rows_bq]

            tip_daily_grid = _bq_grid("model_tip_alloc_daily", "date,day_pool,our_share")
            tip_period_grid = _bq_grid(
                "model_tip_alloc_period", "period_start,period_end,is_open,adp_paid"
            )
            review_grid = _bq_grid(
                "model_review_bonus_period",
                "period_start,period_end,is_open,employee,total_bonus",
            )
            try:
                sem = model_semantics.assert_model_semantics(
                    tip_alloc_daily_values=tip_daily_grid,
                    tip_alloc_period_values=tip_period_grid,
                    review_bonus_values=review_grid,
                    require_adp_period=require_adp_period,
                    reviews_credited=reviews_credited,
                )
            except RuntimeError as sem_exc:
                try:
                    _adapter_set_pipeline_halt(
                        reason=f"semantic guard failed: {sem_exc}",
                        refresh_date=refresh_date,
                    )
                    print("[pipeline_halt] breaker TRIPPED on semantic-guard "
                          "failure — the nightly will refuse to repeat this "
                          "until a healthy run (or manual clear).", file=sys.stderr)
                except Exception:  # noqa: BLE001, S110
                    pass
                raise
            print(f"[verify_model_bq] semantics OK — {sem}")
            model_verified_ok = True
        except RuntimeError as exc:
            print(f"\n!!! MODEL VERIFICATION FAILED: {exc}", file=sys.stderr)
            ev_uri = _record_failure(refresh_date, "verify_model_bq", exc)
            try:
                clear_step_done(refresh_date, "materialize_model_bq")
            except Exception:  # noqa: BLE001, S110
                pass
            try:
                failure_alert(
                    step="verify_model_bq",
                    exception=exc,
                    date=refresh_date.isoformat(),
                    evidence_uri=ev_uri,
                    extra=(
                        "materialize_model_bq ran but BQ model verification failed — "
                        "either MECHANICAL (a model_* table is under-populated or KDS "
                        "columns are empty) or SEMANTIC (tip pool not conserved, ADP "
                        "reconciliation failed, or credited review bonuses dropped). "
                        "The model is NOT correct — investigate materialize_model_bq. "
                        "The materialize_model_bq marker was cleared, so re-running "
                        "will REBUILD and re-verify after a fix."
                    ),
                )
            except Exception:  # noqa: BLE001, S110
                pass
            return 1
        except Exception as exc:  # noqa: BLE001
            print(f"[verify_model_bq] WARN: BQ verify raised unexpected error "
                  f"(non-fatal): {type(exc).__name__}: {exc}",
                  file=sys.stderr)
            _note_partial("verify_model_bq", exc)

    print(f"\n=== DONE in {runtime_s:.1f}s ===")
    # Auto-resume: a fully-healthy run that rebuilt AND semantically verified the
    # model clears the circuit breaker (idempotent — a no-op when not tripped).
    # Gated on model_verified_ok so a --skip-model run can't clear a halt that
    # was about bad model output.
    if not args.dry_run and model_verified_ok:
        try:
            if _adapter_get_pipeline_halt():
                _adapter_clear_pipeline_halt()
                print("[pipeline_halt] healthy verified run — breaker CLEARED "
                      "(auto-resume).")
        except Exception as exc:  # noqa: BLE001
            print(f"[pipeline_halt] WARN: could not clear breaker: {exc}")
    if not args.dry_run:
        success_heartbeat(
            date=refresh_date.isoformat(),
            tabs_written=6,  # 5 model tabs + review_bonus_period
            runtime_s=runtime_s,
            extra=(
                f"Square gap: {gap_start.isoformat()} → {refresh_date.isoformat()}"
                + (f" ({master_stats.get('rows_added', 0)} new rows, "
                   f"master now {master_stats.get('master_rows', 0)})" if master_stats
                   else " (no new days)")
                + "\n"
                f"ADP Timecard: {artifacts['adp_timecard_xlsx'].name if artifacts['adp_timecard_xlsx'] else '(skipped)'}\n"
                f"ADP Earnings: {artifacts['adp_earnings_xlsx'].name if artifacts['adp_earnings_xlsx'] else '(skipped — not Mon/Tue)'}"
            ),
        )
    if not args.dry_run and model_verified_ok:
        _refresh_stale_payroll_drafts(args.store)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
