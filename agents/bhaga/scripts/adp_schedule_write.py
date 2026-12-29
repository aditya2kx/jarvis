"""Push console draft shifts into ADP Team Schedule — Issue #337.

Two operator-confirmed modes, each started by one console click:

  drafts   python3 -m agents.bhaga.scripts.adp_schedule_write --store palmetto --push-id <id>
           Creates every ``labor_schedule_pushes`` row of that push (status='queued')
           as an ADP *draft* shift (assigned) or draft open shift (employee NULL).
           Rows whose row_key is already drafted/published are marked 'skipped'.
  publish  ... --publish --week-start 2026-09-28
           Clicks ADP "Publish drafts" for that week and flips the week's 'drafted'
           rows to 'published', re-reads ADP from tomorrow through that week, then
           DMs the operator a Shift Coverage draft listing every open shift left.
  dm       ... --publish-dm --weeks 2026-11-09,2026-11-16,2026-11-23 [--to channel]
           Re-reads ADP's open shifts through the last week, then sends one note for
           all the weeks — open-shift count, and one line tagging each active person
           with a week and no unavailability marked — typed into the operator's
           Slack drafts channel. ``--to channel`` posts the team
           note (from ``@everyone``, no draft header) to the store's Shift Coverage channel.
  assign   ... --assign-id <id>
           Assigns each queued ``labor_open_shift_assignments`` row's existing ADP open
           shift to its person (Issue #412), then re-reads the changed weeks.
  apply    ... --apply-batch <batch_id>
           Applies one console "Apply to ADP" (Issue #434): every queued
           ``adp_shift_changes`` row (add / edit / delete / reassign a shift or make it open, add /
           edit / delete / assign an open shift — each published on its own, never
           the week's drafts) and ``adp_unavailability_changes`` row (approve / deny a
           request, add / edit / delete unavailability — Issue #431). Each is
           confirmed by re-reading ADP, never retried, then the changed weeks are re-read.
  queue    ... --queue-assign shifts.json [--execute]
           Inserts those open shifts as ``queued`` rows (same checks as the console)
           and refuses while any ``BHAGA_ADP_SCHEDULE_WRITE`` execution is still
           running. ``--execute`` then starts the prod job with per-execution env
           overrides — it does not change the job's own env.

``--dry-run`` walks each ADP wizard to its final step and backs out; BQ is
left untouched. Cloud Run: daily_refresh early-exits here when
``BHAGA_ADP_SCHEDULE_WRITE`` is set (see that module).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
import uuid
from collections import Counter, defaultdict
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from zoneinfo import ZoneInfo

from agents.bhaga.scripts.adp_unavailability_approve import load_pending
from skills.adp_run_automation import schedule_write_backend as wb
from skills.adp_run_automation import unavailability_approve_backend as ab
from skills.adp_run_automation import unavailability_write_backend as ub
from skills.adp_run_automation.schedule_backend import MAX_SCHEDULE_WEEKS

_STORE_PROFILES = Path(__file__).resolve().parents[1] / "knowledge-base" / "store-profiles"


ASSIGN_TABLE = "labor_open_shift_assignments"


def _bq(table: str = "labor_schedule_pushes"):
    from google.cloud import bigquery

    from core.datastore import fq, get_client

    client = get_client()
    if client is None:
        raise RuntimeError("BigQuery datastore is not enabled (BHAGA_DATASTORE=bigquery)")
    return client, fq(table), bigquery


def _query(sql: str, params: list[tuple[str, str, object]], *, table: str = "labor_schedule_pushes") -> list[dict]:
    client, table, bigquery = _bq(table)
    cfg = bigquery.QueryJobConfig(
        query_parameters=[bigquery.ScalarQueryParameter(n, t, v) for n, t, v in params]
    )
    return [dict(r) for r in client.query(sql.replace("{T}", table), job_config=cfg).result()]


def _set_status(row_key: str, push_id: str, status: str, error: str | None = None) -> None:
    _query(
        "UPDATE {T} SET status = @status, error = @error, updated_at = CURRENT_TIMESTAMP()"
        " WHERE push_id = @push AND row_key = @key",
        [("status", "STRING", status), ("error", "STRING", error),
         ("push", "STRING", push_id), ("key", "STRING", row_key)],
    )


def _known_open_slots(store: str, week: dt.date) -> set[tuple[str, int, int]]:
    """Open shifts BQ already records as saved in ADP for that week (date_iso, start, end)."""
    rows = _query(
        "SELECT DISTINCT date, start_min, end_min FROM {T} WHERE store = @store AND employee IS NULL"
        " AND status IN ('drafted', 'published') AND date BETWEEN @a AND @b",
        [("store", "STRING", store), ("a", "DATE", week), ("b", "DATE", week + dt.timedelta(days=6))],
    )
    return {(r["date"].isoformat(), r["start_min"], r["end_min"]) for r in rows}


def week_start_of(date: dt.date) -> dt.date:
    return date - dt.timedelta(days=date.weekday())


def _same_person(a: str, b: str) -> bool:
    a, b = a.strip().lower(), b.strip().lower()
    return a == b or a.startswith(b + " ") or b.startswith(a + " ")


def published_row_keys(rows: list[dict], states: list[dict]) -> list[str]:
    """Drafted rows whose shift ADP now shows without the draft tag.

    An assigned row also matches an open shift at the same times: ADP unassigns a
    saved shift when that person's unavailability is approved.
    """
    live = [s for s in states if not s["draft"]]
    out = []
    for r in rows:
        if any(
            s["date"] == str(r["date"])
            and s["start_min"] == r["start_min"]
            and s["end_min"] == r["end_min"]
            and (s["employee"] is None or (r["employee"] and _same_person(s["employee"], r["employee"])))
            for s in live
        ):
            out.append(r["row_key"])
    return out


def found_failed_rows(rows: list[dict], states: list[dict]) -> dict[str, str]:
    """Failed rows whose exact shift ADP shows → the status ADP implies ('drafted' / 'published').

    A save ADP made but the job could not confirm, or a shift added in ADP by hand.
    Exact match only: same day and times, and the same person (or open for an open row).
    """
    out: dict[str, str] = {}
    for r in rows:
        for s in states:
            if (
                s["date"] == str(r["date"]) and s["start_min"] == r["start_min"] and s["end_min"] == r["end_min"]
                and ((r["employee"] is None and s["employee"] is None)
                     or (r["employee"] and s["employee"] and _same_person(s["employee"], r["employee"])))
            ):
                out[r["row_key"]] = "drafted" if s["draft"] else "published"
                break
    return out


def reconcile_published(store: str, states: list[dict]) -> int:
    """Bring console rows in line with ADP's schedule on every schedule load.

    Drafted rows ADP shows published → 'published' (e.g. published in ADP). Failed rows
    whose shift ADP shows → 'drafted' / 'published', so the console never reports a
    shift as failed that is in ADP (Issue #406).
    """
    dates = sorted({s["date"] for s in states})
    if not dates:
        return 0
    latest = _query(
        "SELECT push_id, row_key, status, CAST(date AS STRING) AS date, employee, start_min, end_min FROM {T}"
        " WHERE store = @store AND date BETWEEN @lo AND @hi"
        " QUALIFY ROW_NUMBER() OVER (PARTITION BY row_key ORDER BY updated_at DESC) = 1",
        [("store", "STRING", store), ("lo", "DATE", dates[0]), ("hi", "DATE", dates[-1])],
    )
    keys = published_row_keys([r for r in latest if r["status"] == "drafted"], states)
    if keys:
        _query(
            "UPDATE {T} SET status = 'published', error = NULL, updated_at = CURRENT_TIMESTAMP()"
            " WHERE store = @store AND status = 'drafted' AND row_key IN UNNEST(SPLIT(@keys, '\\n'))",
            [("store", "STRING", store), ("keys", "STRING", "\n".join(keys))],
        )
    failed = [r for r in latest if r["status"] == "failed"]
    found = found_failed_rows(failed, states)
    push_of = {r["row_key"]: r["push_id"] for r in failed}
    for status in ("drafted", "published"):
        ids = [f"{push_of[k]}|{k}" for k, v in found.items() if v == status]
        if ids:
            _query(
                "UPDATE {T} SET status = @status, error = NULL, updated_at = CURRENT_TIMESTAMP()"
                " WHERE store = @store AND status = 'failed'"
                " AND CONCAT(push_id, '|', row_key) IN UNNEST(SPLIT(@ids, '\\n'))",
                [("store", "STRING", store), ("status", "STRING", status), ("ids", "STRING", "\n".join(ids))],
            )
    for k, v in sorted(found.items()):
        print(f"[schedule_write] reconcile failed row {k} is in ADP → {v}")
    print(
        f"[schedule_write] reconcile store={store} dates={dates[0]}..{dates[-1]} "
        f"newly_published={len(keys)} failed_found_in_adp={len(found)}"
    )
    return len(keys)


_NOT_SCHEDULE = ("square", "adp_shifts", "adp_punches", "adp_rates", "adp_liability",
                 "adp_timecard_gaps", "square_rollup")


def refresh_schedule(page, store: str, week: dt.date, *, weeks: int = 1) -> bool:
    """Re-scrape ``weeks`` weeks from ``week`` (grid already open on it) and reload BQ.

    The console reads ADP's schedule from BQ; without this, a save/delete/publish
    only shows after the next sync. The loader purges each scraped date first, so
    removed shifts disappear too. Best-effort: the ADP write already happened.
    """
    from skills.adp_run_automation import runner as r

    try:
        frame = r._open_team_schedule(page)
        wb._back_out(frame, page)
        label = frame.get_by_text(re.compile(r"Week of")).first.inner_text(timeout=5000)
        if wb.week_label_start(label) != week:
            raise wb.ScheduleWriteError(f"grid shows {label!r}, not {week}")
        payloads, requests = r._schedule_within_session(page, weeks=weeks)
        path = r._write_schedule_json(payloads, store=store, requests=requests)
        subprocess.run(
            [sys.executable, "-m", "agents.bhaga.scripts.backfill_from_downloads", "--store", store,
             *[a for s in _NOT_SCHEDULE for a in ("--skip", s)]],
            check=True, env={**os.environ, "BHAGA_DATASTORE": "bigquery", "PYTHONUNBUFFERED": "1"},
        )
    except Exception as exc:  # noqa: BLE001
        print(f"BREADCRUMB adp_schedule_refresh store={store} week_start={week} error={type(exc).__name__}: {exc}"[:500])
        return False
    print(f"[schedule_write] schedule refreshed week_start={week} from {path.name}")
    return True


def refresh_open_shift_window(page, store: str, week_start: dt.date) -> bool:
    """Re-read every week the publish post lists open shifts for, so claimed shifts drop off."""
    from skills.adp_run_automation import runner as r

    first = min(week_start_of(open_shift_window(week_start, _today_ct())[0]), week_start)
    if first != week_start:
        try:
            wb.goto_week(r._open_team_schedule(page), page, first)
        except Exception as exc:  # noqa: BLE001
            print(f"BREADCRUMB adp_schedule_refresh store={store} week_start={first} error={type(exc).__name__}: {exc}"[:500])
            return False
    return refresh_schedule(page, store, first, weeks=(week_start - first).days // 7 + 1)


def run_drafts(store: str, push_id: str, *, headless: bool, dry_run: bool) -> int:
    rows = _query(
        "SELECT * FROM {T} WHERE store = @store AND push_id = @push AND status = 'queued'"
        " ORDER BY date, start_min",
        [("store", "STRING", store), ("push", "STRING", push_id)],
    )
    done = {
        r["row_key"]
        for r in _query(
            "SELECT DISTINCT row_key FROM {T} WHERE store = @store AND push_id != @push"
            " AND status IN ('drafted', 'published')",
            [("store", "STRING", store), ("push", "STRING", push_id)],
        )
    }
    todo = []
    for r in rows:
        if r["row_key"] in done:
            print(f"[schedule_write] skip already-drafted {r['row_key']}")
            if not dry_run:
                _set_status(r["row_key"], push_id, "skipped", "already drafted in ADP by an earlier save")
        else:
            todo.append(r)
    print(f"[schedule_write] push_id={push_id} queued={len(rows)} to_create={len(todo)} dry_run={dry_run}")
    if not todo:
        return 0

    from skills.adp_run_automation import runner as r

    by_week: dict[dt.date, list[dict]] = defaultdict(list)
    for row in todo:
        by_week[week_start_of(row["date"])].append(row)
    failed = 0
    stopped = False
    changed: set[dt.date] = set()
    pending = {row["row_key"] for row in todo}
    settled: set[str] = set()
    # BQ DML takes seconds; one ordered background writer keeps it off the browser's path.
    writer = ThreadPoolExecutor(max_workers=1)

    def set_status(row_key: str, status: str, error: str | None = None) -> None:
        settled.add(row_key)
        if not dry_run:
            writer.submit(_set_status, row_key, push_id, status, error)

    def fail(row_key: str, msg: str) -> None:
        print(f"BREADCRUMB adp_schedule_write push_id={push_id} row_key={row_key} error={msg}")
        set_status(row_key, "failed", msg)

    def slot(row: dict) -> tuple[str, int, int]:
        return (row["date"].isoformat(), row["start_min"], row["end_min"])

    def in_adp(frame, page, row: dict, open_before: Counter) -> bool:
        """Read-only: whether ADP now has this row's shift (open: one more than before)."""
        if row["employee"]:
            return wb.has_draft_shift(
                frame, page, date_iso=row["date"].isoformat(), employee=row["employee"],
                start_min=row["start_min"], end_min=row["end_min"],
            )
        return wb.read_open_shifts(page, frame, week_start_of(row["date"]))[slot(row)] > open_before[slot(row)]

    def reopen(page, week: dt.date):
        frame = r._open_team_schedule(page)
        wb._back_out(frame, page)
        wb.goto_week(frame, page, week)
        page.wait_for_timeout(1500)
        return frame

    def count_now(frame, fallback: int) -> int:
        try:
            return wb.drafts_pending(frame)
        except wb.ScheduleWriteError:
            return fallback

    try:
        with r.adp_session(store=store, headed=not headless) as (_ctx, page):
            frame = r._open_team_schedule(page)
            try:
                for week in sorted(by_week):
                    wb.goto_week(frame, page, week)
                    expected = wb.drafts_pending(frame)
                    open_adp: Counter = Counter()
                    unclaimed: Counter = Counter()
                    if any(not row["employee"] for row in by_week[week]):
                        # A save ADP made but never confirmed is in ADP and not in BQ;
                        # adopt it rather than create a duplicate.
                        open_adp = wb.read_open_shifts(page, frame, week)
                        known = _known_open_slots(store, week)
                        unclaimed = Counter({k: n - (k in known) for k, n in open_adp.items()})
                        print(f"[schedule_write] week={week} adp_open={dict(open_adp)} known={sorted(known)}")
                    for row in by_week[week]:
                        pending.discard(row["row_key"])
                        iso = row["date"].isoformat()
                        adp_name = "open shift"
                        started = time.monotonic()
                        if not row["employee"] and unclaimed[slot(row)] > 0:
                            unclaimed[slot(row)] -= 1
                            print(f"[schedule_write] adopted {row['row_key']} — already in ADP")
                            set_status(row["row_key"], "drafted")
                            continue
                        try:
                            if row["employee"]:
                                adp_name = wb.create_shift(
                                    frame, page, date_iso=iso, employee=row["employee"],
                                    start_min=row["start_min"], end_min=row["end_min"],
                                    before=expected, dry_run=dry_run,
                                )
                            else:
                                wb.create_open_shift(
                                    frame, page, date_iso=iso, start_min=row["start_min"],
                                    end_min=row["end_min"], before=expected, dry_run=dry_run,
                                )
                        except wb.UnconfirmedSave as exc:
                            # Ask ADP for this exact shift: a draft count can't tell a lag from a miss.
                            try:
                                frame = reopen(page, week)
                                present = in_adp(frame, page, row, open_adp)
                            except Exception as rexc:  # noqa: BLE001 — unknown = unconfirmed
                                # The console holds this shift until ADP's schedule is re-read.
                                fail(row["row_key"], f"UnconfirmedSave: {exc} (recheck failed: {type(rexc).__name__}: {rexc})"[:400])
                                for key in sorted(pending):
                                    fail(key, "not attempted: stopped after an unconfirmed save")
                                changed.add(week)
                                stopped = True
                                break
                            print(f"[schedule_write] recheck row_key={row['row_key']} in_adp={present}")
                            if not present:
                                failed += 1
                                fail(row["row_key"], "not saved — ADP does not show this shift")
                                expected = count_now(frame, expected)
                                continue
                        except Exception as exc:  # noqa: BLE001 — one bad shift must not stop the rest
                            try:
                                frame = reopen(page, week)
                                present = not dry_run and bool(row["employee"]) and in_adp(frame, page, row, open_adp)
                            except Exception:  # noqa: BLE001
                                present = False
                            if not present:
                                failed += 1
                                fail(row["row_key"], f"{type(exc).__name__}: {exc}"[:400])
                                expected = count_now(frame, expected)
                                continue
                            print(f"[schedule_write] adopted {row['row_key']} — already in ADP ({type(exc).__name__})")
                            expected = count_now(frame, expected)
                            set_status(row["row_key"], "drafted")
                            continue
                        if not dry_run:
                            expected = count_now(frame, expected + 1)
                            if not row["employee"]:
                                open_adp[slot(row)] += 1
                            changed.add(week)
                        print(
                            f"[schedule_write] {'checked' if dry_run else 'drafted'} {row['row_key']} "
                            f"as {adp_name!r} in {time.monotonic() - started:.1f}s"
                        )
                        set_status(row["row_key"], "drafted")
                    if stopped:
                        break
            finally:
                if changed and not dry_run:
                    # Statuses land first: the console trusts a schedule read newer than a row's updated_at.
                    writer.submit(lambda: None).result()
                    # The grid is on the last week written; the console saves one week per click.
                    refresh_schedule(page, store, max(changed))
    except Exception as exc:
        # A crash must not strand rows as 'queued' — the console reads that as still in flight.
        for row in todo:
            if row["row_key"] not in settled:
                fail(row["row_key"], f"not attempted: job stopped ({type(exc).__name__}: {exc})"[:400])
        raise
    finally:
        writer.shutdown(wait=True)
    return 1 if failed or stopped else 0


def run_assign(store: str, assign_id: str, *, headless: bool, dry_run: bool) -> int:
    """Assign each queued ``labor_open_shift_assignments`` row's ADP open shift to its person.

    Confirmed only when ADP's open-shift list for that slot drops by one. A slot ADP no
    longer lists open fails without a click — an assigned shift is never open, so a
    retry can't assign twice. Then re-reads the changed weeks into BQ.
    """
    def aq(sql: str, params: list[tuple[str, str, object]]) -> list[dict]:
        return _query(sql, params, table=ASSIGN_TABLE)

    rows = aq(
        "SELECT * FROM {T} WHERE store = @store AND assign_id = @id AND status = 'queued' ORDER BY date, start_min",
        [("store", "STRING", store), ("id", "STRING", assign_id)],
    )
    done = {
        r["row_key"]
        for r in aq(
            "SELECT DISTINCT row_key FROM {T} WHERE store = @store AND assign_id != @id AND status = 'assigned'",
            [("store", "STRING", store), ("id", "STRING", assign_id)],
        )
    }
    settled: set[str] = set()

    def set_status(row_key: str, status: str, error: str | None = None, adp_name: str | None = None) -> None:
        settled.add(row_key)
        if dry_run:
            return
        aq(
            "UPDATE {T} SET status = @status, error = @error, adp_name = @name, updated_at = CURRENT_TIMESTAMP()"
            " WHERE assign_id = @id AND row_key = @key",
            [("status", "STRING", status), ("error", "STRING", error), ("name", "STRING", adp_name),
             ("id", "STRING", assign_id), ("key", "STRING", row_key)],
        )

    failed = 0

    def fail(row_key: str, msg: str) -> None:
        nonlocal failed
        failed += 1
        print(f"BREADCRUMB adp_open_shift_assign assign_id={assign_id} row_key={row_key} error={msg}"[:500])
        set_status(row_key, "failed", msg[:400])

    todo = rows
    print(f"[schedule_write] assign_id={assign_id} queued={len(rows)} dry_run={dry_run}")
    if not todo:
        return 0

    from skills.adp_run_automation import runner as r

    by_week: dict[dt.date, list[dict]] = defaultdict(list)
    for row in todo:
        by_week[week_start_of(row["date"])].append(row)
    changed: set[dt.date] = set()

    def slot(row: dict) -> tuple[str, int, int]:
        return (row["date"].isoformat(), row["start_min"], row["end_min"])

    try:
        with r.adp_session(store=store, headed=not headless) as (_ctx, page):
            frame = r._open_team_schedule(page)
            try:
                for week in sorted(by_week):
                    wb.goto_week(frame, page, week)
                    page.wait_for_timeout(1500)
                    open_now = wb.read_open_shifts(page, frame, week)
                    for row in by_week[week]:
                        key = row["row_key"]
                        # An earlier 'assigned' row only counts while ADP agrees: one undone in ADP is open again.
                        if open_now[slot(row)] <= 0:
                            if key in done:
                                print(f"[schedule_write] skip already-assigned {key}")
                                set_status(key, "skipped", "already assigned by an earlier Write to ADP")
                            else:
                                fail(key, "no longer an open shift in ADP (claimed, assigned or removed)")
                            continue
                        try:
                            name = wb.assign_open_shift(
                                frame, page, date_iso=row["date"].isoformat(), employee=row["employee"],
                                start_min=row["start_min"], end_min=row["end_min"], dry_run=dry_run,
                            )
                        except Exception as exc:  # noqa: BLE001 — one shift must not stop the rest
                            fail(key, f"{type(exc).__name__}: {exc}")
                            continue
                        if dry_run:
                            print(f"[schedule_write] checked {key} as {name!r}")
                            settled.add(key)
                            continue
                        changed.add(week)
                        try:
                            after = wb.read_open_shifts(page, frame, week)
                        except Exception as exc:  # noqa: BLE001 — unknown; a retry can't double-assign
                            fail(key, f"UnconfirmedAssign: could not re-read ADP's open shifts ({type(exc).__name__}: {exc})")
                            continue
                        if after[slot(row)] < open_now[slot(row)]:
                            print(f"[schedule_write] assigned {key} as {name!r}")
                            set_status(key, "assigned", adp_name=name)
                        else:
                            fail(key, "ADP did not confirm the assignment — the open shift is still listed")
                        open_now = after
            finally:
                if changed and not dry_run:
                    lo, hi = min(changed), max(changed)
                    try:
                        wb.goto_week(r._open_team_schedule(page), page, lo)
                        refresh_schedule(page, store, lo, weeks=(hi - lo).days // 7 + 1)
                    except Exception as exc:  # noqa: BLE001 — the assignments already happened
                        print(f"BREADCRUMB adp_schedule_refresh store={store} week_start={lo} error={type(exc).__name__}: {exc}"[:500])
    except Exception as exc:
        for row in todo:
            if row["row_key"] not in settled:
                fail(row["row_key"], f"not attempted: job stopped ({type(exc).__name__}: {exc})")
        raise
    return 1 if failed else 0


SHIFT_TABLE = "adp_shift_changes"
UNAVAIL_TABLE = "adp_unavailability_changes"
UNAVAIL_KINDS = ("approve", "deny", "add", "edit", "delete")
# Within a week: free slots first so adds and reassigns don't collide with what they replace.
APPLY_ORDER = {
    "shift-delete": 0, "open-delete": 0, "shift-edit": 1, "open-edit": 1,
    "shift-reassign": 2, "shift-to-open": 2, "shift-add": 3, "shift-publish": 3, "open-add": 3, "open-assign": 4,
}


def apply_plan(rows: list[dict]) -> list[tuple[dt.date, list[dict]]]:
    """Queued shift changes → [(week_start, rows in APPLY_ORDER)], weeks ascending."""
    by_week: dict[dt.date, list[dict]] = defaultdict(list)
    for row in rows:
        by_week[week_start_of(row["date"])].append(row)
    return [
        (week, sorted(by_week[week], key=lambda r: (APPLY_ORDER[r["kind"]], r["date"], r["start_min"])))
        for week in sorted(by_week)
    ]


_MAX_CHANGES = 160  # four suggested weeks (~40 shifts each) in one Apply
_MAX_MESSAGE_WEEKS = 6
_MAX_OPEN_COUNT = 10
_SPAN = re.compile(r"(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})")
_NEEDS_EMPLOYEE = {
    "open-assign", "shift-add", "shift-delete", "shift-edit", "shift-reassign", "shift-publish", "shift-to-open",
}


def _span(text: str, where: str) -> tuple[int, int]:
    m = _SPAN.fullmatch(text)
    start, end = (int(m[1]) * 60 + int(m[2]), int(m[3]) * 60 + int(m[4])) if m else (-1, -1)
    if not 0 <= start < end <= 24 * 60:
        raise ValueError(f"{where}: times are HH:MM-HH:MM, got {text!r}")
    return start, end


def parse_changes(spec: str, today: dt.date) -> list[dict]:
    """Command-line shift changes, same rules as the console's shiftError. Raises ValueError.

    ';'-separated, each `kind YYYY-MM-DD HH:MM-HH:MM [to=HH:MM-HH:MM] [count=N] [employee=First_Last]
    [to_employee=First_Last]` ('_' stands for a space in names).
    """
    out = []
    for i, text in enumerate([t for t in spec.split(";") if t.strip()], start=1):
        where = f"Change {i} ({text.strip()})"
        parts = text.split()
        if len(parts) < 3:
            raise ValueError(f"{where}: expected kind date HH:MM-HH:MM")
        kind, date, span, *extra = parts
        if kind not in APPLY_ORDER:
            raise ValueError(f"{where}: unknown kind {kind!r}")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) or dt.date.fromisoformat(date) <= today:
            raise ValueError(f"{where}: shifts can only change from tomorrow on")
        start, end = _span(span, where)
        opts = dict(e.split("=", 1) for e in extra if "=" in e)
        if set(opts) - {"to", "count", "employee", "to_employee"} or len(opts) != len(extra):
            raise ValueError(f"{where}: options are to= count= employee= to_employee=")
        row = {"kind": kind, "date": dt.date.fromisoformat(date), "start_min": start, "end_min": end,
               "employee": opts.get("employee", "").replace("_", " ").strip() or None,
               "to_start_min": None, "to_end_min": None, "to_employee": None, "count": None}
        if kind == "open-add":
            count = opts.get("count", "1")
            if not count.isdigit() or not 1 <= int(count) <= _MAX_OPEN_COUNT:
                raise ValueError(f"{where}: add 1 to {_MAX_OPEN_COUNT} open shifts at a time")
            row["count"] = int(count)
        if kind in ("open-edit", "shift-edit"):
            row["to_start_min"], row["to_end_min"] = _span(opts.get("to", ""), where)
            if (row["to_start_min"], row["to_end_min"]) == (start, end):
                raise ValueError(f"{where}: change the start or end time")
        if kind in _NEEDS_EMPLOYEE and not row["employee"]:
            raise ValueError(f"{where}: pick a person (employee=)")
        if kind == "shift-reassign":
            row["to_employee"] = opts.get("to_employee", "").replace("_", " ").strip() or None
            if not row["to_employee"] or row["to_employee"] == row["employee"]:
                raise ValueError(f"{where}: pick someone else (to_employee=)")
        out.append(row)
    if not out or len(out) > _MAX_CHANGES:
        raise ValueError(f"1 to {_MAX_CHANGES} changes at a time, got {len(out)}")
    return out


def _unavail_hours(text: str, where: str) -> tuple[str | None, str | None]:
    if text == "all-day":
        return None, None
    start, end = _span(text, where)
    return tuple(f"{m // 60 % 24:02d}:{m % 60:02d}" for m in (start, end))


def parse_unavailability(text: str, today: dt.date) -> dict:
    """One command-line unavailability change → an adp_unavailability_changes row. Raises ValueError.

    `unavail-add|unavail-edit|unavail-delete YYYY-MM-DD HH:MM-HH:MM|all-day employee=First_Last`
    with, for edit / delete, `[scope=series]` (default: that date only); for edit
    `to=HH:MM-HH:MM|all-day [to_date=YYYY-MM-DD]`; for add / edit `[weekly=1] [until=YYYY-MM-DD]`.
    `employee` is the name ADP's schedule shows (`Last,_First`), or `@N` in a dry run (name_people).
    """
    where = f"Change ({text.strip()})"
    parts = text.split()
    opts = dict(e.split("=", 1) for e in parts[3:] if "=" in e)
    kind = parts[0].removeprefix("unavail-")
    allowed = {"add": {"employee", "weekly", "until"}, "delete": {"employee", "scope"},
               "edit": {"employee", "scope", "to", "to_date", "weekly", "until"}}
    if kind not in allowed or len(parts) < 4 or len(opts) != len(parts) - 3 or set(opts) - allowed[kind]:
        raise ValueError(f"{where}: expected unavail-add|edit|delete date hours employee= (see parse_unavailability)")
    date = dt.date.fromisoformat(parts[1])
    name = opts.get("employee", "").replace("_", " ").strip()
    scope = opts.get("scope", "date")
    if date < today or not name or scope not in ("date", "series"):
        raise ValueError(f"{where}: needs a date from today on, employee= and scope=date|series")
    old = _unavail_hours(parts[2], where)
    if kind == "edit" and "to" not in opts:
        raise ValueError(f"{where}: needs to=")
    new = _unavail_hours(opts["to"], where) if kind == "edit" else old
    fields = kind != "delete"
    weekly = opts.get("weekly") == "1"
    return {
        "kind": kind, "employee": name, "scope": None if kind == "add" else scope,
        "row_key": None if kind == "add" else "|".join(("approved", name, date.isoformat(), old[0] or "", old[1] or "")),
        "first_date": dt.date.fromisoformat(opts["to_date"]) if "to_date" in opts else date,
        "all_day": new[0] is None if fields else None, "from_time": new[0] if fields else None,
        "to_time": new[1] if fields else None, "weekly": weekly if fields else None,
        "repeat_until": dt.date.fromisoformat(opts["until"]) if weekly and "until" in opts else None,
        "summary": " ".join(parts),
    }


def name_people(spec: str, *, dry_run: bool) -> str:
    """Fill in `employee=@N`: the Nth person, by name, with approved unavailability from today on.

    `/prod-ops` comments are public, so a dry run there can't spell a name. Dry runs only: the
    numbering moves with every ADP sync, so it must never pick who gets a real change.
    """
    if not re.search(r"employee=@", spec):
        return spec
    if not dry_run:
        raise ValueError("employee=@N is for dry runs only — name the person")
    names = [x["name"] for x in _query(
        "SELECT DISTINCT raw_employee_name AS name FROM {T} WHERE status = 'approved' AND first_date >= @today ORDER BY name",
        [("today", "DATE", _today_ct())], table="adp_unavailability",
    )]

    def name(m: re.Match) -> str:
        n = int(m[1])
        if not 1 <= n <= len(names):
            raise ValueError(f"employee=@{n}: only {len(names)} people have unavailability coming up")
        return "employee=" + "_".join(names[n - 1].split())

    return re.sub(r"employee=@(\d+)", name, spec)


def change_rows(spec: str, *, by: str, today: dt.date | None = None) -> list[dict]:
    """Parsed command-line changes as adp_shift_changes / adp_unavailability_changes rows (no batch yet)."""
    today = today or _today_ct()
    texts = [t for t in spec.split(";") if t.strip()]
    unavail = [parse_unavailability(t, today) for t in texts if t.split()[0].startswith("unavail-")]
    shifts = [t for t in texts if not t.split()[0].startswith("unavail-")]
    rows = [
        {**r, "summary": f"{r['kind']} {r['date'].isoformat()} {r['start_min']}-{r['end_min']}"}
        for r in (parse_changes(";".join(shifts), today) if shifts or not unavail else [])
    ]
    return [{**r, "change_id": str(uuid.uuid4()), "requested_by": by} for r in rows + unavail]


def queue_changes(store: str, rows: list[dict], *, by: str) -> str:
    """Queue change_rows as one Apply batch (what the console's Apply inserts)."""
    batch_id = str(uuid.uuid4())
    shifts = [x for x in rows if x["kind"] not in UNAVAIL_KINDS]
    unavail = [x for x in rows if x["kind"] in UNAVAIL_KINDS]

    def params(items: list[dict]) -> list[tuple[str, str, object]]:
        return [("store", "STRING", store), ("batch", "STRING", batch_id), ("by", "STRING", by),
                ("items", "STRING", json.dumps(items, default=str))]

    if unavail:
        _query(
            "INSERT INTO {T} (store, batch_id, change_id, kind, row_key, employee, scope, first_date, all_day,"
            "  from_time, to_time, weekly, repeat_until, summary, status, error, requested_by, requested_at, updated_at)"
            " SELECT @store, @batch, JSON_VALUE(s, '$.change_id'), JSON_VALUE(s, '$.kind'), JSON_VALUE(s, '$.row_key'),"
            "        JSON_VALUE(s, '$.employee'), JSON_VALUE(s, '$.scope'), DATE(JSON_VALUE(s, '$.first_date')),"
            "        CAST(JSON_VALUE(s, '$.all_day') AS BOOL), JSON_VALUE(s, '$.from_time'), JSON_VALUE(s, '$.to_time'),"
            "        CAST(JSON_VALUE(s, '$.weekly') AS BOOL), DATE(JSON_VALUE(s, '$.repeat_until')),"
            "        JSON_VALUE(s, '$.summary'), 'queued', NULL, @by, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()"
            " FROM UNNEST(JSON_QUERY_ARRAY(@items)) AS s",
            params(unavail), table=UNAVAIL_TABLE,
        )
    if not shifts:
        return batch_id
    _query(
        "INSERT INTO {T} (store, batch_id, change_id, kind, date, employee, start_min, end_min,"
        "  to_start_min, to_end_min, to_employee, count, summary, status, error, adp_name,"
        "  requested_by, requested_at, updated_at)"
        " SELECT @store, @batch, JSON_VALUE(s, '$.change_id'), JSON_VALUE(s, '$.kind'),"
        "        DATE(JSON_VALUE(s, '$.date')), JSON_VALUE(s, '$.employee'),"
        "        CAST(JSON_VALUE(s, '$.start_min') AS INT64), CAST(JSON_VALUE(s, '$.end_min') AS INT64),"
        "        CAST(JSON_VALUE(s, '$.to_start_min') AS INT64), CAST(JSON_VALUE(s, '$.to_end_min') AS INT64),"
        "        JSON_VALUE(s, '$.to_employee'), CAST(JSON_VALUE(s, '$.count') AS INT64),"
        "        JSON_VALUE(s, '$.summary'), 'queued', NULL, NULL, @by, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()"
        " FROM UNNEST(JSON_QUERY_ARRAY(@items)) AS s",
        params(shifts),
        table=SHIFT_TABLE,
    )
    return batch_id


class ApplySkip(Exception):
    """ADP already shows the change — nothing was clicked."""


# Deletes re-check the grid before clicking, so a second try can't remove a shift twice.
RETRY_KINDS = ("shift-delete", "open-delete")


def _apply_open(frame, page, row: dict, open_now: Counter, *, dry_run: bool) -> tuple[str | None, Counter]:
    """One open-shift change. Returns (ADP name, open shifts re-read after it). Raises on failure."""
    week = week_start_of(row["date"])
    kind, d = row["kind"], row["date"].isoformat()
    slot = (d, row["start_min"], row["end_min"])
    times = {"date_iso": d, "start_min": row["start_min"], "end_min": row["end_min"]}
    name = None
    shown = None
    if kind == "open-add":
        made = 0
        try:
            for _ in range(1 if dry_run else row["count"] or 1):
                shown = wb.create_open_shift(frame, page, **times, publish=True, dry_run=dry_run)
                made += 1
        finally:
            if made and not dry_run:
                print(f"[schedule_write] open-add clicked {made}/{row['count']} {slot}")
    else:
        if open_now[slot] <= 0:
            if kind == "open-delete":
                raise ApplySkip("already gone from ADP's open shifts")
            raise wb.ScheduleWriteError("no longer an open shift in ADP (claimed, assigned or removed)")
        if kind == "open-assign":
            name = wb.assign_open_shift(frame, page, **times, employee=row["employee"], dry_run=dry_run)
        elif kind == "open-edit":
            wb.edit_open_shift(frame, page, **times, to_start_min=row["to_start_min"],
                               to_end_min=row["to_end_min"], dry_run=dry_run)
        elif kind == "open-delete":
            wb.delete_open_shift(frame, page, **times, dry_run=dry_run)
        else:
            raise ValueError(f"unknown open-shift change {kind!r}")
    if dry_run:
        return name, open_now
    try:
        after = wb.read_open_shifts(page, frame, week)
    except Exception as exc:  # noqa: BLE001 — unknown outcome; never retried
        raise wb.UnconfirmedSave(f"could not re-read ADP's open shifts ({type(exc).__name__}: {exc})") from exc
    if kind == "open-add":
        added = after[slot] - open_now[slot]
        if added < (row["count"] or 1):
            listed = sorted(f"{wb.fmt_time(s)}-{wb.fmt_time(e)}" for (day, s, e), n in after.items() if day == d for _ in range(n))
            raise wb.UnconfirmedSave(
                f"ADP shows {max(added, 0)} of {row['count']} new open shifts"
                f" (ADP lists {d}: {', '.join(listed) or 'none'}; after Publish ADP said: {(shown or '')[:290]!r})"
            )
    elif kind == "open-edit":
        new = (d, row["to_start_min"], row["to_end_min"])
        if not (after[slot] < open_now[slot] and after[new] > open_now[new]):
            raise wb.UnconfirmedSave("ADP does not show the open shift at the new times")
    elif after[slot] >= open_now[slot]:
        raise wb.UnconfirmedSave("ADP still lists the open shift")
    return name, after


def _make_open(frame, page, row: dict, open_now: Counter, *, dry_run: bool) -> Counter:
    """An assigned shift becomes an open shift at the same times: the open shift is added and
    confirmed first, then the assigned one is deleted, so a failure part-way leaves the slot
    covered twice, never empty. Returns the open shifts re-read after the add. Raises on failure."""
    emp, d = row["employee"], row["date"].isoformat()
    times = {"date_iso": d, "start_min": row["start_min"], "end_min": row["end_min"]}
    slot = (d, row["start_min"], row["end_min"])
    if not wb.shift_in_grid(frame, page, employee=emp, **times):
        raise wb.ScheduleWriteError("the shift is no longer in ADP")
    shown = wb.create_open_shift(frame, page, **times, publish=True, dry_run=dry_run)
    if dry_run:
        wb.delete_any_shift(frame, page, employee=emp, **times, dry_run=True)
        return open_now
    try:
        after = wb.read_open_shifts(page, frame, week_start_of(row["date"]))
    except Exception as exc:  # noqa: BLE001 — unknown outcome; never retried
        raise wb.UnconfirmedSave(
            f"could not re-read ADP's open shifts ({type(exc).__name__}: {exc}); {emp}'s shift was not deleted"
        ) from exc
    if after[slot] <= open_now[slot]:
        raise wb.UnconfirmedSave(
            f"ADP does not show the new open shift; {emp}'s shift was not deleted"
            f" (after Publish ADP said: {(shown or '')[:200]!r})"
        )
    try:
        wb.delete_any_shift(frame, page, employee=emp, **times)
    except Exception as exc:
        raise wb.ScheduleWriteError(
            f"added the open shift but could not delete {emp}'s shift ({type(exc).__name__}: {exc}) — delete it in ADP"
        ) from exc
    return after


def _publish_draft(frame, page, emp: str, times: dict, *, dry_run: bool) -> str | None:
    """Make one ADP draft live: delete it, then add the same shift published (that shift only)."""
    if dry_run:
        # The add can't be walked while the draft still holds the slot; check the delete only.
        wb.delete_any_shift(frame, page, employee=emp, **times, dry_run=True)
        return None
    wb.delete_any_shift(frame, page, employee=emp, **times)
    try:
        return wb.create_shift(frame, page, employee=emp, **times, publish=True)
    except Exception as exc:
        raise wb.ScheduleWriteError(
            f"removed {emp}'s draft but could not add it published ({type(exc).__name__}: {exc}) — add it again"
        ) from exc


def _apply_assigned(frame, page, row: dict, *, dry_run: bool) -> str | None:
    """One assigned-shift change; each backend call confirms itself on the grid. Raises on failure."""
    kind, d, emp = row["kind"], row["date"].isoformat(), row["employee"]
    times = {"date_iso": d, "start_min": row["start_min"], "end_min": row["end_min"]}
    present = wb.shift_in_grid(frame, page, employee=emp, **times)
    if kind in ("shift-add", "shift-publish"):
        if present and wb.shift_in_grid(frame, page, employee=emp, **times, state="published"):
            raise ApplySkip("already live in ADP")
        if present:
            return _publish_draft(frame, page, emp, times, dry_run=dry_run)
        if kind == "shift-publish":
            raise wb.ScheduleWriteError("the draft is no longer in ADP")
        return wb.create_shift(frame, page, employee=emp, **times, publish=True, dry_run=dry_run)
    if kind == "shift-delete":
        if not present:
            raise ApplySkip("already gone from ADP")
        wb.delete_any_shift(frame, page, employee=emp, **times, dry_run=dry_run)
        return None
    if kind == "shift-edit":
        if not present:
            moved = wb.shift_in_grid(frame, page, employee=emp, date_iso=d,
                                     start_min=row["to_start_min"], end_min=row["to_end_min"])
            if moved:
                raise ApplySkip("ADP already shows the new times")
            raise wb.ScheduleWriteError("the shift is no longer in ADP")
        wb.edit_shift(frame, page, employee=emp, **times, to_start_min=row["to_start_min"],
                      to_end_min=row["to_end_min"], dry_run=dry_run)
        return None
    if kind == "shift-reassign":
        to = row["to_employee"]
        if not present:
            if wb.shift_in_grid(frame, page, employee=to, **times):
                raise ApplySkip(f"{to} already has this shift in ADP")
            raise wb.ScheduleWriteError("the shift is no longer in ADP")
        if dry_run:
            # The add can't be walked while the shift still holds the slot; check the delete only.
            wb.delete_any_shift(frame, page, employee=emp, **times, dry_run=True)
            return None
        wb.delete_any_shift(frame, page, employee=emp, **times)
        try:
            return wb.create_shift(frame, page, employee=to, **times, publish=True)
        except Exception as exc:
            raise wb.ScheduleWriteError(
                f"removed {emp}'s shift but could not add it for {to} ({type(exc).__name__}: {exc}) — add it again"
            ) from exc
    raise ValueError(f"unknown shift change {kind!r}")


def _wanted_shift(row: dict) -> tuple[str, dt.date, int, int] | None:
    """Who should end up with which shift, for the changes that put someone on one."""
    if row["kind"] in ("shift-add", "shift-publish", "open-assign"):
        return row["employee"], row["date"], row["start_min"], row["end_min"]
    if row["kind"] == "shift-reassign":
        return row["to_employee"], row["date"], row["start_min"], row["end_min"]
    if row["kind"] == "shift-edit":
        return row["employee"], row["date"], row["to_start_min"], row["to_end_min"]
    return None


def unavailable_reason(row: dict, unavailable: list[dict], scheduled: list[dict]) -> str | None:
    """"<name> is unavailable …" when ADP's time off overlaps a failed change's shift; None when it
    doesn't, or when ADP shows the shift after all."""
    want = _wanted_shift(row)
    if want is None:
        return None
    who, day, start, end = want
    span = f"{wb.fmt_time(start)} - {wb.fmt_time(end)}"
    if any(s["date"] == day and _same_person(s["employee_name"], who) and span in (s["shift_ranges_json"] or "")
           for s in scheduled):
        return None
    for u in unavailable:
        if u["first_date"] != day or not _same_person(u["employee_name"], who):
            continue
        if u["all_day"] or not (u["from_time"] and u["to_time"]):
            return f"{who} is unavailable all day in ADP — pick another person"
        lo, hi = _hhmm(u["from_time"]), _hhmm(u["to_time"])
        if start < hi and end > lo:
            return f"{who} is unavailable {_clock(lo)}–{_clock(hi)} in ADP — change the time or pick another person"
    return None


def explain_failures(store: str, batch_id: str, failures: list[tuple[dict, str]]) -> None:
    """Say why on failed rows whose person is off at that time, from the ADP read the job just finished.

    ADP doesn't take such a shift and the add only sees that it never showed up. Never raises.
    """
    rows = [(row, msg) for row, msg in failures if _wanted_shift(row)]
    if not rows:
        return
    try:
        span = [("lo", "DATE", min(r["date"] for r, _ in rows)), ("hi", "DATE", max(r["date"] for r, _ in rows))]
        off = _query("SELECT employee_name, first_date, from_time, to_time, all_day FROM {T}"
                     " WHERE status = 'approved' AND first_date BETWEEN @lo AND @hi", span, table="adp_unavailability")
        live = _query("SELECT date, employee_name, shift_ranges_json FROM {T} WHERE date BETWEEN @lo AND @hi",
                      span, table="adp_scheduled_shifts")
        for row, msg in rows:
            why = unavailable_reason(row, off, live)
            if why is None:
                continue
            if "removed " in msg:  # the old shift is gone: that must stay in the message
                why = f"{msg.removeprefix('ScheduleWriteError: ').split(' (')[0]}: {why}"
            print(f"[schedule_write] explained {row['change_id']}: {why}")
            _record_change(store, batch_id, row, SHIFT_TABLE, "failed", why[:400], None)
    except Exception as exc:  # noqa: BLE001 — the first reason stands
        print(f"BREADCRUMB adp_apply_explain batch_id={batch_id} error={type(exc).__name__}: {exc}"[:500])


def run_apply(store: str, batch_id: str, *, headless: bool, dry_run: bool, rows: list[dict] | None = None,
              retry_failed: bool = False) -> int:
    """Apply one console "Apply to ADP" batch: queued adp_shift_changes + adp_unavailability_changes.

    Every row ends 'applied' (ADP re-read shows it), 'skipped' (ADP already showed it,
    nothing clicked) or 'failed' (breadcrumb + reason). A failed delete gets one more try
    after the rest of its week, on a reloaded week view; nothing else is retried, and a crash
    marks every unsettled row failed. Then the changed weeks are re-read into BQ, and a failed row
    whose person that read shows as unavailable says so.
    Unavailability changes come after the shifts, deletes first: ADP can refuse an entry
    it already has.
    `rows`: walk these unqueued changes instead (dry run only — nothing in BQ to settle).
    `retry_failed`: also the batch's failed deletes — a delete re-checks the grid first, so it can't
    remove twice; other kinds stay never-retried.
    """
    params = [("store", "STRING", store), ("id", "STRING", batch_id)]
    if rows is not None:
        assert dry_run, "unqueued rows can only be dry-run"
        shifts = [x for x in rows if x["kind"] not in UNAVAIL_KINDS]
        unavail = [x for x in rows if x["kind"] in UNAVAIL_KINDS]
    else:
        retry = f" OR (status = 'failed' AND kind IN {RETRY_KINDS!r})" if retry_failed else ""
        shifts = _query(
            f"SELECT * FROM {{T}} WHERE store = @store AND batch_id = @id AND (status = 'queued'{retry})",
            params, table=SHIFT_TABLE,
        )
        unavail = _query(
            "SELECT * FROM {T} WHERE store = @store AND batch_id = @id AND status = 'queued'", params, table=UNAVAIL_TABLE,
        )
    unavail.sort(key=lambda x: {"delete": 0, "edit": 1, "add": 3}.get(x["kind"], 2))
    print(f"[schedule_write] apply batch_id={batch_id} shifts={len(shifts)} unavailability={len(unavail)} dry_run={dry_run}")
    if not shifts and not unavail:
        return 0
    settled: set[str] = set()
    failed = 0
    failures: list[tuple[dict, str]] = []
    # Two DML statements per change take seconds; off the browser's path, a multi-week
    # Apply (~100 changes) fits the job's time budget. One ordered writer keeps the order.
    writer = ThreadPoolExecutor(max_workers=1)

    def set_status(row: dict, table: str, status: str, error: str | None = None, adp_name: str | None = None) -> None:
        settled.add(row["change_id"])
        if not dry_run:
            writer.submit(_record_change, store, batch_id, row, table, status, error, adp_name)

    def fail(row: dict, table: str, msg: str) -> None:
        nonlocal failed
        failed += 1
        print(f"BREADCRUMB adp_apply batch_id={batch_id} change_id={row['change_id']} kind={row['kind']} error={msg}"[:500])
        set_status(row, table, "failed", msg[:400])
        if table == SHIFT_TABLE:
            failures.append((row, msg))

    from skills.adp_run_automation import runner as r

    changed: set[dt.date] = set()
    announce: set[dt.date] = set()  # weeks staff see new or moved shifts in: the Slack draft covers them
    fresh = False
    try:
        with r.adp_session(store=store, headed=not headless) as (_ctx, page):
            frame = r._open_team_schedule(page)

            def walk(row: dict, week: dt.date, open_now: Counter, retry: list[dict] | None) -> Counter:
                """One shift change; a failed delete goes to `retry` (when given) instead of failing."""
                try:
                    if row["kind"].startswith("open-"):
                        name, open_now = _apply_open(frame, page, row, open_now, dry_run=dry_run)
                    elif row["kind"] == "shift-to-open":
                        name, open_now = None, _make_open(frame, page, row, open_now, dry_run=dry_run)
                    else:
                        name = _apply_assigned(frame, page, row, dry_run=dry_run)
                except ApplySkip as why:
                    print(f"[schedule_write] skip {row['change_id']} {row['kind']}: {why}")
                    set_status(row, SHIFT_TABLE, "skipped", str(why))
                    return open_now
                except Exception as exc:  # noqa: BLE001 — one change must not stop the rest
                    if not dry_run:
                        changed.add(week)
                    msg = f"{type(exc).__name__}: {exc}"
                    if retry is not None and not dry_run and row["kind"] in RETRY_KINDS:
                        print(f"[schedule_write] retry-later batch_id={batch_id} change_id={row['change_id']} error={msg}"[:500])
                        retry.append({**row, "_first": exc})
                    else:
                        fail(row, SHIFT_TABLE, msg if "_first" not in row else f"{msg} (after one retry)")
                    if (row["kind"].startswith("open-") or row["kind"] == "shift-to-open") and not dry_run:
                        try:
                            open_now = wb.read_open_shifts(page, frame, week)
                        except Exception:  # noqa: BLE001 — the next open change fails on its own read
                            pass
                    return open_now
                print(f"[schedule_write] {'checked' if dry_run else 'applied'} {row['change_id']} {row.get('summary')!r}")
                if dry_run:
                    settled.add(row["change_id"])
                    return open_now
                changed.add(week)
                if row["kind"] not in RETRY_KINDS:
                    announce.add(week)
                set_status(row, SHIFT_TABLE, "applied", adp_name=name)
                return open_now

            try:
                for week, rows in apply_plan(shifts):
                    wb.goto_week(frame, page, week)
                    page.wait_for_timeout(1500)
                    open_now = wb.read_open_shifts(page, frame, week)
                    retry: list[dict] = []
                    for row in rows:
                        open_now = walk(row, week, open_now, retry)
                    if not retry:
                        continue
                    # ADP's details pane sometimes won't open on the first try; a fresh week view usually does.
                    print(f"[schedule_write] retrying {len(retry)} failed delete(s) in week {week}")
                    try:
                        wb.goto_week(frame, page, week)
                        page.wait_for_timeout(1500)
                        if any(row["kind"] == "open-delete" for row in retry):
                            open_now = wb.read_open_shifts(page, frame, week)
                    except Exception as exc:  # noqa: BLE001 — the first failures stand
                        for row in retry:
                            fail(row, SHIFT_TABLE, f"{type(row['_first']).__name__}: {row['_first']}"
                                 f" (retry could not reload the week: {type(exc).__name__})")
                        continue
                    for row in retry:
                        slot = (row["date"].isoformat(), row["start_min"], row["end_min"])
                        if (row["kind"] == "open-delete" and isinstance(row["_first"], wb.UnconfirmedSave)
                                and open_now[slot] > 0):
                            # It may have been deleted already; with identical open shifts left, a second
                            # click could remove one that was meant to stay.
                            fail(row, SHIFT_TABLE, f"UnconfirmedSave: {row['_first']} — ADP still lists"
                                 f" {open_now[slot]} open at these times; check ADP before deleting again")
                            continue
                        open_now = walk(row, week, open_now, None)
                if any(row["kind"] in ("add", "edit", "delete") for row in unavail):
                    r._ensure_show_unavailability(page, frame)
                for row in unavail:
                    try:
                        _apply_unavailability(page, frame, row, dry_run=dry_run)
                    except (ApplySkip, ub.AlreadyDone) as why:
                        print(f"[schedule_write] skip {row['change_id']} {row['kind']}: {why}")
                        set_status(row, UNAVAIL_TABLE, "skipped", str(why))
                        continue
                    except Exception as exc:  # noqa: BLE001 — one change must not stop the rest
                        fail(row, UNAVAIL_TABLE, f"{type(exc).__name__}: {exc}")
                        if not dry_run:  # it may have landed in part
                            changed.update(_unavailability_weeks(row))
                        continue
                    print(f"[schedule_write] {'checked' if dry_run else 'applied'} {row['change_id']} {row.get('summary')!r}")
                    if dry_run:
                        settled.add(row["change_id"])
                        continue
                    set_status(row, UNAVAIL_TABLE, "applied")
                    changed.update(_unavailability_weeks(row))
            finally:
                if changed and not dry_run:
                    # Statuses land first: the console trusts a schedule read newer than a row's updated_at.
                    writer.submit(lambda: None).result()
                    if announce:
                        # The draft lists open shifts from tomorrow on; read those weeks too.
                        changed.update(_weeks(open_shift_window(max(announce), _today_ct())[0], max(announce)))
                    fresh = True
                    for lo, weeks in week_runs(changed):
                        try:
                            wb.goto_week(r._open_team_schedule(page), page, lo)
                            fresh = refresh_schedule(page, store, lo, weeks=weeks) and fresh
                        except Exception as exc:  # noqa: BLE001 — the ADP changes already happened
                            fresh = False
                            print(f"BREADCRUMB adp_schedule_refresh store={store} week_start={lo} error={type(exc).__name__}: {exc}"[:500])
                    if fresh:
                        explain_failures(store, batch_id, failures)
    except Exception as exc:
        for row in shifts:
            if row["change_id"] not in settled:
                fail(row, SHIFT_TABLE, f"not attempted: job stopped ({type(exc).__name__}: {exc})")
        for row in unavail:
            if row["change_id"] not in settled:
                fail(row, UNAVAIL_TABLE, f"not attempted: job stopped ({type(exc).__name__}: {exc})")
        raise
    finally:
        writer.shutdown(wait=True)
    print(f"[schedule_write] apply batch_id={batch_id} done failed={failed}")
    if announce:
        # The operator's draft only; posting to the team stays the console's Post to Shift Coverage.
        notify_published(store, sorted(announce), fresh=fresh)
    return 1 if failed else 0


def _record_change(store: str, batch_id: str, row: dict, table: str, status: str,
                   error: str | None, adp_name: str | None) -> None:
    """One Apply row's status, plus its history event when applied. Never raises (background writer)."""
    try:
        name_sql = ", adp_name = @name" if table == SHIFT_TABLE else ""
        _query(
            f"UPDATE {{T}} SET status = @status, error = @error{name_sql}, updated_at = CURRENT_TIMESTAMP()"
            " WHERE batch_id = @batch AND change_id = @cid",
            [("status", "STRING", status), ("error", "STRING", error), ("batch", "STRING", batch_id),
             ("cid", "STRING", row["change_id"])] + ([("name", "STRING", adp_name)] if name_sql else []),
            table=table,
        )
        if status != "applied":
            return
        if table == SHIFT_TABLE:
            _query(
                "INSERT INTO {T} (store, event_at_utc, date, kind, summary, actor, batch_id, change_id)"
                " VALUES (@store, CURRENT_TIMESTAMP(), @date, @kind, @summary, @actor, @batch, @cid)",
                [("store", "STRING", store), ("date", "DATE", row["date"]), ("kind", "STRING", row["kind"]),
                 ("summary", "STRING", row.get("summary") or row["kind"]), ("actor", "STRING", row.get("requested_by")),
                 ("batch", "STRING", batch_id), ("cid", "STRING", row["change_id"])],
                table="adp_shift_events",
            )
        else:
            _query(
                "INSERT INTO {T} (store, event_at_utc, employee, event, summary, source, actor, change_id, row_key)"
                " VALUES (@store, CURRENT_TIMESTAMP(), @emp, @event, @summary, 'console', @actor, @cid, @key)",
                [("store", "STRING", store), ("emp", "STRING", row["employee"]), ("event", "STRING", row["kind"]),
                 ("summary", "STRING", row.get("summary") or row["kind"]), ("actor", "STRING", row.get("requested_by")),
                 ("cid", "STRING", row["change_id"]), ("key", "STRING", row.get("row_key"))],
                table="adp_unavailability_events",
            )
    except Exception as exc:  # noqa: BLE001 — the ADP change happened; the row keeps its prior status
        print(f"BREADCRUMB adp_apply_record batch_id={batch_id} change_id={row['change_id']} status={status}"
              f" error={type(exc).__name__}: {exc}"[:500])


def _decide_unavailability(page, frame, row: dict, *, dry_run: bool) -> bool:
    """Approve or deny one pending request (False when it is no longer pending). Raises when ADP won't confirm."""
    target = load_pending(row["row_key"] or "")
    if target is None:
        return False
    try:
        ab.decide(page, frame, target, reject=row["kind"] == "deny", dry_run=dry_run)
    finally:
        wb._back_out(frame, page)
    return True


def _hhmm(text: str) -> int:
    return int(text[:2]) * 60 + int(text[3:5])


def _hours(start: str | None, end: str | None) -> ub.Hours:
    """BQ from / to times → the backend's hours; all day when either is empty."""
    return ub.hours_of(_hhmm(start), _hhmm(end)) if start and end else None


def _entry_of(row_key: str) -> tuple[str, dt.date, ub.Hours]:
    """An approved entry's ``adp_unavailability.row_key`` → (ADP name, date, hours)."""
    try:
        _status, name, date, start, end = row_key.split("|")
        return name, dt.date.fromisoformat(date), _hours(start, end)
    except ValueError as exc:
        raise wb.ScheduleWriteError(f"unreadable ADP entry {row_key!r}") from exc


def _same_weekday_dates(name: str, date: dt.date, hours: ub.Hours, today: dt.date) -> list[dt.date]:
    """The series the console shows for this entry: its next date from today on, then every
    following week BQ has the same hours (``collapseWeekly`` in the console folds those together)."""
    first = date + dt.timedelta(days=max(0, -(-(today - date).days // 7)) * 7)
    seen = {
        x["first_date"]
        for x in _query(
            "SELECT first_date, from_time, to_time FROM {T} WHERE status = 'approved'"
            " AND raw_employee_name = @name AND first_date >= @first",
            [("name", "STRING", name), ("first", "DATE", first)], table="adp_unavailability",
        )
        if _hours(x["from_time"], x["to_time"]) == hours
    }
    dates = [first]
    while dates[-1] + dt.timedelta(7) in seen:
        dates.append(dates[-1] + dt.timedelta(7))
    return dates


def _apply_unavailability(page, frame, row: dict, *, dry_run: bool) -> None:
    """One unavailability change; each backend call confirms itself in ADP. Raises on failure."""
    kind, today = row["kind"], _today_ct()
    if kind in ("approve", "deny"):
        if not _decide_unavailability(page, frame, row, dry_run=dry_run):
            raise ApplySkip("no longer pending in ADP")
        return
    new = None
    if kind in ("add", "edit"):
        first = row["first_date"]
        if row["weekly"] and first < today:
            first += dt.timedelta(days=-(-(today - first).days // 7) * 7)
        if first < today:
            raise wb.ScheduleWriteError("unavailability can't start in the past")
        if row["weekly"] and row["repeat_until"] and row["repeat_until"] < first:
            raise wb.ScheduleWriteError("the repeat ends before its next date")
        new = ub.Entry(
            hours=None if row["all_day"] else _hours(row["from_time"], row["to_time"]),
            first=first, weekdays=frozenset({first.weekday()}) if row["weekly"] else frozenset(),
            until=row["repeat_until"] if row["weekly"] else None,
        )
    if kind == "add":
        ub.add(page, frame, row["employee"], new, dry_run=dry_run)
        return
    name, date, hours = _entry_of(row["row_key"] or "")
    series = row["scope"] == "series"
    if series:
        dates = _same_weekday_dates(name, date, hours, today)
    else:
        dates = [row["first_date"] if kind == "delete" else date]
        if dates[0] < today:
            raise wb.ScheduleWriteError("that date has passed")
    if kind == "delete":
        ub.remove(page, frame, name, hours, dates, series=series, today=today, dry_run=dry_run)
    else:
        ub.edit(page, frame, name, hours, dates, new, series=series, today=today, dry_run=dry_run)


def _weeks(first: dt.date, last: dt.date) -> set[dt.date]:
    """Every week from ``first``'s to ``last``'s."""
    lo = week_start_of(first)
    return {lo + dt.timedelta(7 * i) for i in range((week_start_of(max(first, last)) - lo).days // 7 + 1)}


def week_runs(weeks: set[dt.date]) -> list[tuple[dt.date, int]]:
    """Weeks → (first week, how many) per refresh; one ADP read walks at most MAX_SCHEDULE_WEEKS."""
    runs: list[tuple[dt.date, int]] = []
    for week in sorted(weeks):
        if runs and runs[-1][1] < MAX_SCHEDULE_WEEKS and week == runs[-1][0] + dt.timedelta(7 * runs[-1][1]):
            runs[-1] = (runs[-1][0], runs[-1][1] + 1)
        else:
            runs.append((week, 1))
    return runs


def _unavailability_weeks(row: dict) -> set[dt.date]:
    """Weeks to re-read after this change: all the console shows, when it can reach past its own dates."""
    today = _today_ct()
    if row["kind"] in ("approve", "deny"):
        parts = (row["row_key"] or "").split("|")
        asked = dt.date.fromisoformat(parts[2]) if len(parts) == 5 else today
        return _weeks(today, max(asked, today))
    if not row["weekly"] and row["scope"] != "series":
        days = [row["first_date"]] if row["first_date"] else []
        if row["kind"] != "add":
            try:
                days.append(_entry_of(row["row_key"] or "")[1])
            except wb.ScheduleWriteError:
                pass  # the change itself failed on this key
        return {week_start_of(max(d, today)) for d in days}
    last = _query("SELECT MAX(first_date) AS d FROM {T} WHERE status = 'approved'", [], table="adp_unavailability")
    end = last[0]["d"] if last and last[0].get("d") else today
    return _weeks(today, max(end, today, row["first_date"] or today))


def _clock(m: int) -> str:
    h, mm = divmod(m, 60)
    return f"{(h - 1) % 12 + 1}:{mm:02d} {'AM' if h < 12 else 'PM'}"


def _span_label(start: dt.date, end: dt.date) -> str:
    tail = f"{end.day}" if end.month == start.month else f"{end:%b} {end.day}"
    return f"{start:%b} {start.day}–{tail}"


def _week_label(week_start: dt.date) -> str:
    return _span_label(week_start, week_start + dt.timedelta(days=6))


def _weeks_label(weeks: list[dt.date]) -> str:
    """"Nov 9–15"; consecutive weeks as one span ("Nov 9–29"); else "Nov 9–15 and Nov 23–29"."""
    weeks = sorted(weeks)
    if all((b - a).days == 7 for a, b in zip(weeks, weeks[1:])):
        return _span_label(weeks[0], weeks[-1] + dt.timedelta(days=6))
    labels = [_week_label(w) for w in weeks]
    return f"{', '.join(labels[:-1])} and {labels[-1]}"


def _today_ct() -> dt.date:
    return dt.datetime.now(ZoneInfo("America/Chicago")).date()


def open_shift_window(last_week: dt.date, today: dt.date) -> tuple[dt.date, dt.date]:
    """Dates the publish post lists open shifts for: tomorrow through the last published week's Sunday."""
    return today + dt.timedelta(days=1), last_week + dt.timedelta(days=6)


def _open_shift_lines(weeks: list[dt.date], open_shifts: list[dict]) -> list[str]:
    """The open-shift count — per week when the post spans several — then each day's open shifts."""
    if not open_shifts:
        return ["**Open shifts: none** — every shift is covered 🎉"]
    per_week = Counter(week_start_of(o["date"]) for o in open_shifts)
    shown = sorted(set(weeks) | set(per_week))
    split = " (" + " · ".join(f"{_week_label(w)}: {per_week[w] or 'none'}" for w in shown) + ")" if len(shown) > 1 else ""
    lines = [
        f"**Open shifts: {len(open_shifts)}**{split} — we really need folks for these, please let us know "
        "if someone can pick these up. We are flexible around below times. 🙏🏽",
        "",
    ]
    by_day: dict[dt.date, list[dict]] = defaultdict(list)
    for o in open_shifts:
        by_day[o["date"]].append(o)
    for i, d in enumerate(sorted(by_day), 1):
        lines.append(f"{i}. {d:%b} {d.day} ({d:%A})")
        for j, o in enumerate(sorted(by_day[d], key=lambda x: (x["start_min"], x["end_min"])), 1):
            lines.append(f"    {j}. {_clock(o['start_min'])} → {_clock(o['end_min'])}")
    return lines


def team_post(
    weeks: list[dt.date],
    open_shifts: list[dict],
    unmarked: list[tuple[str, list[dt.date]]] = (),
) -> str:
    """The note the team sees, starting at ``@everyone``. No draft header.

    ``unmarked``: (mention, published weeks with no unavailability marked) — one line each.
    """
    lines = [
        f"@everyone 🗞️ Hi team! The schedule for **{_weeks_label(weeks)}** is now published in ADP. "
        "Please take a moment to look over your shifts and make sure they work with your availability. "
        "If anything doesn't look right, just let me know in this thread and we'll sort it out together.",
        "",
        *_open_shift_lines(weeks, open_shifts),
    ]
    if unmarked:
        lines += ["", "No unavailability marked in ADP — please double-check your shifts:"]
        lines += [f"{who} {', '.join(_week_label(w) for w in sorted(empty))}" for who, empty in unmarked]
    return "\n".join(lines)


def publish_message(
    weeks: list[dt.date],
    open_shifts: list[dict],
    unmarked: list[tuple[str, list[dt.date]]] = (),
    *,
    stale_as_of: str | None = None,
) -> str:
    """The operator's draft: a ready-to-post Shift Coverage note for the team.

    ``open_shifts``: ``{"date": date, "start_min": int, "end_min": int}`` rows, already
    limited to ``open_shift_window``. ``stale_as_of`` notes that ADP could not be
    re-read, so claimed shifts may still be listed. The part after the ``---`` is
    ``team_post`` — what gets posted to the channel.
    """
    header = f"Published **{_weeks_label(weeks)}** in ADP. Here's a draft for Shift Coverage & Trades — copy and post:"
    if stale_as_of:
        header += f"\n\n_ADP re-read failed — open shifts are as of {stale_as_of}; check before posting._"
    return f"{header}\n\n---\n\n{team_post(weeks, open_shifts, unmarked)}"


def open_shifts_between(lo: dt.date, hi: dt.date) -> tuple[list[dict], str | None]:
    """ADP open shifts dated ``lo``..``hi`` from BQ, plus when they were last scraped (CT)."""
    from core.datastore import fq

    from skills.adp_run_automation.schedule_backend import _SHIFT_RANGE_RE, _to_minutes

    rows = _query(
        f"SELECT date, shift_range, scraped_at_utc FROM {fq('adp_open_shifts')}"
        " WHERE date BETWEEN @lo AND @hi ORDER BY date, slot_index",
        [("lo", "DATE", lo), ("hi", "DATE", hi)],
    )
    out = []
    for r in rows:
        m = _SHIFT_RANGE_RE.search(r["shift_range"] or "")
        if m:
            out.append({
                "date": r["date"],
                "start_min": _to_minutes(int(m.group(1)), int(m.group(2)), m.group(3)),
                "end_min": _to_minutes(int(m.group(4)), int(m.group(5)), m.group(6)),
            })
    scraped = max((r["scraped_at_utc"] for r in rows if r.get("scraped_at_utc")), default=None)
    if scraped is None:
        return out, None
    if isinstance(scraped, str):
        scraped = dt.datetime.fromisoformat(scraped.replace("Z", "+00:00"))
    if scraped.tzinfo is None:
        scraped = scraped.replace(tzinfo=dt.timezone.utc)
    when = scraped.astimezone(ZoneInfo("America/Chicago"))
    return out, f"{when:%b} {when.day} {_clock(when.hour * 60 + when.minute)} CT"


def _slack_note_target(slack: dict, to: str) -> str:
    """Slack channel for the note: Shift Coverage for the team, else the drafts channel."""
    return str(slack["shift_coverage_channel" if to == "channel" else "drafts_channel"]["id"])


def notify_published(store: str, weeks: list[dt.date], *, fresh: bool = True, to: str = "dm") -> bool:
    """Send one schedule note covering ``weeks``. ``dm`` (the operator's draft) or ``channel`` (Shift Coverage).

    The draft goes to the Slack drafts channel, like the unavailability reminder. A channel
    post is the team note only, and only after a fresh ADP read — a stale list of open
    shifts is never posted to the team.
    """
    from agents.bhaga.scripts import team_pulse as tp
    from agents.bhaga.scripts.unavailability_reminder import unmarked_mentions
    from skills.slack_chat import post_message

    weeks = sorted(weeks)
    label = ",".join(w.isoformat() for w in weeks)
    if to == "channel" and not fresh:
        print(
            f"BREADCRUMB adp_publish_channel store={store} weeks={label}"
            " error=stale ADP read; not posted to the team"
        )
        return False
    try:
        open_shifts, as_of = open_shifts_between(*open_shift_window(weeks[-1], _today_ct()))
        channel_id = _slack_note_target(tp.slack_profile(store), to)
        try:
            unmarked = unmarked_mentions(store, weeks)
        except Exception as exc:  # noqa: BLE001 — the note still goes out, untagged
            unmarked = []
            print(f"BREADCRUMB adp_publish_tags store={store} weeks={label} error={type(exc).__name__}: {exc}"[:500])
        if to == "channel":
            content = team_post(weeks, open_shifts, unmarked)
        else:
            content = publish_message(weeks, open_shifts, unmarked, stale_as_of=None if fresh else (as_of or "unknown"))
        post_message(channel_id, content)
    except Exception as exc:  # noqa: BLE001
        print(f"BREADCRUMB adp_publish_dm store={store} weeks={label} to={to} error={type(exc).__name__}: {exc}"[:500])
        return False
    where = "Shift Coverage" if to == "channel" else "draft"
    print(f"[schedule_write] publish {where} sent weeks={label} open_shifts={len(open_shifts)}"
          f" untagged_unavailability={len(unmarked)} fresh={fresh} channel={channel_id}")
    return True


def _drafted_left(store: str, week_start: dt.date) -> int:
    """Rows of the week still 'drafted' (after the refresh's reconcile)."""
    rows = _query(
        "SELECT status FROM {T} WHERE store = @store AND week_start = @week"
        " QUALIFY ROW_NUMBER() OVER (PARTITION BY row_key ORDER BY updated_at DESC) = 1",
        [("store", "STRING", store), ("week", "DATE", week_start)],
    )
    return sum(r["status"] == "drafted" for r in rows)


def _reloaded_draft_count(page, week_start: dt.date, *, attempts: int = 3) -> int | None:
    """The week's "Publish drafts (N)" count on a freshly loaded grid; None if never readable.

    Right after Publish the open grid can keep the pre-publish toolbar count and the
    open-shift cells' "Drafts: N" for minutes, while a fresh load shows 0.
    """
    from skills.adp_run_automation import runner as r

    n = None
    for i in range(1, attempts + 1):
        page.wait_for_timeout(10_000)
        try:
            page.reload(wait_until="domcontentloaded")
            frame = r._open_team_schedule(page)
            page.wait_for_timeout(2500)
            wb.goto_week(frame, page, week_start)
            page.wait_for_timeout(2000)
            n = wb.drafts_pending(frame)
        except Exception as exc:  # noqa: BLE001
            print(f"[schedule_write] reload {i}/{attempts} week_start={week_start} unreadable: {type(exc).__name__}: {exc}"[:300])
            continue
        print(f"[schedule_write] reload {i}/{attempts} week_start={week_start} publish_drafts={n}")
        if n == 0:
            return 0
    return n


def run_publish(store: str, week_start: dt.date, *, headless: bool, dry_run: bool) -> int:
    from skills.adp_run_automation import runner as r

    # Rows a previous publish left 'drafted' although ADP published them still need marking + the DM.
    had_drafted = _drafted_left(store, week_start)
    with r.adp_session(store=store, headed=not headless) as (_ctx, page):
        frame = r._open_team_schedule(page)
        page.wait_for_timeout(2500)
        wb.goto_week(frame, page, week_start)
        fresh = False
        try:
            try:
                pending = wb.publish_drafts(frame, page, dry_run=dry_run)
            except wb.PublishUnconfirmed as exc:
                print(f"[schedule_write] {exc}; reloading the week to check")
                if _reloaded_draft_count(page, week_start) == 0:
                    print(f"[schedule_write] publish confirmed by reload week_start={week_start}")
                elif refresh_schedule(page, store, week_start) and not _drafted_left(store, week_start):
                    print(f"[schedule_write] publish confirmed by schedule re-read week_start={week_start}")
                else:
                    raise
                pending = exc.pending
            if (pending or had_drafted) and not dry_run:
                fresh = refresh_open_shift_window(page, store, week_start)
        except Exception as exc:  # noqa: BLE001
            msg = f"{type(exc).__name__}: {exc}"[:400]
            print(f"BREADCRUMB adp_schedule_publish store={store} week_start={week_start} error={msg}")
            if not dry_run:
                _query(
                    "UPDATE {T} SET error = @error, updated_at = CURRENT_TIMESTAMP()"
                    " WHERE store = @store AND week_start = @week AND status = 'drafted'",
                    [("error", "STRING", f"publish failed: {msg}"), ("store", "STRING", store),
                     ("week", "DATE", week_start)],
                )
            return 1
    print(
        f"[schedule_write] publish week_start={week_start} pending_drafts={pending}"
        f" bq_drafted={had_drafted} dry_run={dry_run}"
    )
    if dry_run:
        return 0
    _query(
        "UPDATE {T} SET status = 'published', error = NULL, updated_at = CURRENT_TIMESTAMP()"
        " WHERE store = @store AND week_start = @week AND status = 'drafted'",
        [("store", "STRING", store), ("week", "DATE", week_start)],
    )
    if pending or had_drafted:
        notify_published(store, [week_start], fresh=fresh)
    return 0


def run_publish_dm(store: str, weeks: list[dt.date], *, headless: bool, to: str = "dm") -> int:
    """Console "Send Slack message": re-read ADP's open shifts through the last week, then send one note."""
    from skills.adp_run_automation import runner as r

    weeks = sorted(weeks)
    fresh = False
    try:
        with r.adp_session(store=store, headed=not headless) as (_ctx, page):
            frame = r._open_team_schedule(page)
            page.wait_for_timeout(2500)
            wb.goto_week(frame, page, weeks[-1])
            fresh = refresh_open_shift_window(page, store, weeks[-1])
    except Exception as exc:  # noqa: BLE001 — still sends the draft, flagged as not freshly read
        print(f"BREADCRUMB adp_publish_dm_reread store={store} weeks={','.join(map(str, weeks))}"
              f" error={type(exc).__name__}: {exc}"[:500])
    return 0 if notify_published(store, weeks, fresh=fresh, to=to) else 1


def run_delete(store: str, week_start: dt.date, row_keys: list[str], *, headless: bool, dry_run: bool) -> int:
    """Remove superseded draft shifts from ADP and mark their rows 'deleted'.

    Only rows that are currently 'drafted' in ``week_start`` and assigned to an
    employee are touched. Each delete must drop ADP's draft count by exactly one;
    anything else stops the run.
    """
    latest = _query(
        "SELECT * FROM {T} WHERE store = @store AND week_start = @week"
        " QUALIFY ROW_NUMBER() OVER (PARTITION BY row_key ORDER BY updated_at DESC) = 1",
        [("store", "STRING", store), ("week", "DATE", week_start)],
    )
    by_key = {r["row_key"]: r for r in latest}
    todo = []
    for key in row_keys:
        row = by_key.get(key)
        if row is None or row["status"] != "drafted" or not row["employee"]:
            print(f"[schedule_write] delete refused {key}: {row and row['status']!r} (needs an assigned 'drafted' row)")
            return 2
        todo.append(row)
    print(f"[schedule_write] delete week_start={week_start} rows={len(todo)} dry_run={dry_run}")
    if not todo:
        return 0

    from skills.adp_run_automation import runner as r

    with r.adp_session(store=store, headed=not headless) as (_ctx, page):
        frame = r._open_team_schedule(page)
        wb.goto_week(frame, page, week_start)
        page.wait_for_timeout(1500)
        expected = wb.drafts_pending(frame)
        rc, deleted = 0, 0
        for row in todo:
            started = time.monotonic()
            try:
                try:
                    wb.delete_shift(
                        frame, page, date_iso=row["date"].isoformat(), employee=row["employee"],
                        start_min=row["start_min"], end_min=row["end_min"], before=expected, dry_run=dry_run,
                    )
                except wb.UnconfirmedSave:
                    if dry_run:
                        raise
                    frame = r._open_team_schedule(page)
                    wb.goto_week(frame, page, week_start)
                    page.wait_for_timeout(1500)
                    n = wb.drafts_pending(frame)
                    print(f"[schedule_write] delete recheck row_key={row['row_key']} publish_drafts={n} expected={expected - 1}")
                    if n != expected - 1:
                        raise
            except Exception as exc:  # noqa: BLE001 — stop: the next delete's baseline would be unknown
                msg = f"{type(exc).__name__}: {exc}"[:400]
                print(f"BREADCRUMB adp_schedule_delete row_key={row['row_key']} expected={expected} error={msg}")
                rc = 1
                break
            print(
                f"[schedule_write] {'checked' if dry_run else 'deleted'} {row['row_key']}"
                f" in {time.monotonic() - started:.1f}s"
            )
            if not dry_run:
                expected -= 1
                deleted += 1
                _set_status(row["row_key"], row["push_id"], "deleted")
        if deleted:
            refresh_schedule(page, store, week_start)
    return rc


def run_refresh(store: str, week_start: dt.date, *, headless: bool) -> int:
    """Read-only: re-scrape one week of ADP Team Schedule into adp_scheduled_shifts."""
    from skills.adp_run_automation import runner as r

    with r.adp_session(store=store, headed=not headless) as (_ctx, page):
        frame = r._open_team_schedule(page)
        wb.goto_week(frame, page, week_start)
        page.wait_for_timeout(1500)
        return 0 if refresh_schedule(page, store, week_start) else 1


def run_inspect(store: str, week_start: dt.date, *, headless: bool) -> int:
    """Read-only: the week's "Publish drafts (N)" count and its open shifts, as ADP shows them."""
    from skills.adp_run_automation import runner as r

    with r.adp_session(store=store, headed=not headless) as (_ctx, page):
        frame = r._open_team_schedule(page)
        page.wait_for_timeout(2500)
        wb.goto_week(frame, page, week_start)
        page.wait_for_timeout(2000)
        try:
            pending: int | str = wb.drafts_pending(frame)
        except wb.ScheduleWriteError as exc:
            pending = f"unreadable ({exc})"
        print(f"[schedule_write] inspect week_start={week_start} publish_drafts={pending}")
        info = r._scrape_open_shifts(page, frame, week_label=str(week_start))
        for cell in info.get("open_shift_cells") or []:
            print(f"[schedule_write] inspect open {cell.get('heading')!r}: {cell.get('shifts')}")
        if info.get("open_shifts_error"):
            print(f"[schedule_write] inspect open_shifts_error={info['open_shifts_error']}")
    return 0


_ASSIGN_JOB = ("https://run.googleapis.com/v2/projects/jarvis-bhaga-prod"
               "/locations/us-central1/jobs/bhaga-daily-refresh")
_MAX_ASSIGN = 40


class ScheduleWriteBusy(RuntimeError):
    """A BHAGA_ADP_SCHEDULE_WRITE execution is still running."""


def validate_assign_items(items, today: dt.date) -> list[dict]:
    """Same rules as the console's validateAssignItems. Raises ValueError."""
    if not isinstance(items, list) or not items:
        raise ValueError("No open shifts selected.")
    if len(items) > _MAX_ASSIGN:
        raise ValueError(f"Too many open shifts ({len(items)}); max {_MAX_ASSIGN}.")
    seen: set[tuple[str, str]] = set()
    out = []
    for i, raw in enumerate(items, start=1):
        where = f"Shift {i}"
        if not isinstance(raw, dict):
            raise ValueError(f"{where}: expected an object.")
        date = raw.get("date")
        if not isinstance(date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            raise ValueError(f"{where}: bad date.")
        day = dt.date.fromisoformat(date)
        if day <= today:
            raise ValueError(f"{where}: {date} is today or in the past.")
        start = raw.get("start_min", raw.get("startMin"))
        end = raw.get("end_min", raw.get("endMin"))
        if (not all(isinstance(n, int) and not isinstance(n, bool) for n in (start, end))
                or start < 0 or end > 24 * 60 or end <= start):
            raise ValueError(f"{where}: bad start/end time.")
        employee = raw.get("employee")
        employee = employee.strip() if isinstance(employee, str) else ""
        if not employee:
            raise ValueError(f"{where}: choose who takes it.")
        if (date, employee) in seen:
            raise ValueError(f"{where}: {employee} already takes another selected shift on {date}.")
        seen.add((date, employee))
        out.append({"date": day, "employee": employee, "start_min": start, "end_min": end})
    return out


def execution_env(execution: dict) -> dict[str, str]:
    containers = ((execution.get("template") or {}).get("containers") or [])
    return {
        e["name"]: e.get("value") or ""
        for c in containers for e in (c.get("env") or []) if e.get("name")
    }


def running_schedule_write(executions: list[dict]) -> str | None:
    """Name of an unfinished execution whose env sets BHAGA_ADP_SCHEDULE_WRITE."""
    for execution in executions:
        if execution.get("completionTime"):
            continue
        if execution_env(execution).get("BHAGA_ADP_SCHEDULE_WRITE"):
            return execution.get("name") or "(unnamed execution)"
    return None


def _gcp_token() -> str:
    import google.auth
    import google.auth.transport.requests

    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    creds.refresh(google.auth.transport.requests.Request())
    if not creds.token:
        raise RuntimeError("no GCP access token")
    return creds.token


def fetch_job_executions() -> list[dict]:
    req = urllib.request.Request(
        f"{_ASSIGN_JOB}/executions?pageSize=10",
        headers={"Authorization": f"Bearer {_gcp_token()}"},
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read().decode()).get("executions") or []


def _insert_queued_assign(store: str, items: list[dict], by: str) -> str:
    assign_id = str(uuid.uuid4())
    payload = json.dumps([
        {"row_key": "|".join([store, i["date"].isoformat(), str(i["start_min"]), str(i["end_min"]), i["employee"]]),
         "date": i["date"].isoformat(), "employee": i["employee"],
         "start_min": i["start_min"], "end_min": i["end_min"]}
        for i in items
    ])
    _query(
        "INSERT INTO {T}"
        " (store, assign_id, row_key, date, employee, start_min, end_min,"
        "  status, error, adp_name, requested_by, requested_at, updated_at)"
        " SELECT @store, @id, JSON_VALUE(s, '$.row_key'), DATE(JSON_VALUE(s, '$.date')),"
        "        JSON_VALUE(s, '$.employee'), CAST(JSON_VALUE(s, '$.start_min') AS INT64),"
        "        CAST(JSON_VALUE(s, '$.end_min') AS INT64), 'queued', NULL, NULL, @by,"
        "        CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()"
        " FROM UNNEST(JSON_QUERY_ARRAY(@items)) AS s",
        [("store", "STRING", store), ("id", "STRING", assign_id), ("by", "STRING", by),
         ("items", "STRING", payload)],
        table=ASSIGN_TABLE,
    )
    return assign_id


def queue_assign(store: str, items, *, by: str, today: dt.date | None = None,
                 executions: list[dict] | None = None) -> str:
    """Queue open-shift rows, refusing while a schedule-write execution is running."""
    valid = validate_assign_items(items, today or _today_ct())
    found = fetch_job_executions() if executions is None else executions
    hit = running_schedule_write(found)
    if hit:
        raise ScheduleWriteBusy(f"ADP is busy with another schedule write ({hit})")
    return _insert_queued_assign(store, valid, by)


def start_assign_job(store: str, assign_id: str) -> str:
    """Start one assign execution. Overrides apply to this run only, not the job."""
    return _start_write_job(store, "assign", "BHAGA_SCHEDULE_ASSIGN_ID", assign_id)


def start_apply_job(store: str, batch_id: str) -> str:
    """Start one Apply execution, as the console's Apply does (2h task timeout, like the console)."""
    return _start_write_job(store, "apply", "BHAGA_SCHEDULE_BATCH_ID", batch_id, timeout="7200s")


def store_env(store: str) -> dict[str, str]:
    """The env that points a job at one store's data (as the console's withStoreEnv).

    The job's own defaults are Austin's, so only what the store's profile has different is sent.
    """
    profile = json.loads((_STORE_PROFILES / f"{store}.json").read_text())
    own = {
        "BHAGA_BQ_DATASET": (profile.get("bq_dataset"), "bhaga"),
        "BHAGA_FIRESTORE_COLLECTION": (profile.get("firestore_collection"), "runs"),
        "BHAGA_GCS_CACHE_BUCKET": (profile.get("gcs_cache_bucket"), "bhaga-scrape-cache"),
    }
    return {"BHAGA_STORE": store, **{k: v for k, (v, default) in own.items() if v and v != default}}


def _start_write_job(store: str, mode: str, key: str, value: str, *, timeout: str | None = None) -> str:
    overrides: dict = {"containerOverrides": [{"env": [
        {"name": "BHAGA_ADP_SCHEDULE_WRITE", "value": mode},
        {"name": "BHAGA_IGNORE_HALT", "value": "1"},
        *({"name": k, "value": v} for k, v in store_env(store).items()),
        {"name": key, "value": value},
    ]}]}
    if timeout:
        overrides["timeout"] = timeout
    body = {"overrides": overrides}
    req = urllib.request.Request(
        f"{_ASSIGN_JOB}:run", data=json.dumps(body).encode(), method="POST",
        headers={"Authorization": f"Bearer {_gcp_token()}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as res:
        data = json.loads(res.read().decode())
    return ((data.get("metadata") or {}).get("name")) or data.get("name") or ""


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--store", default="palmetto")
    p.add_argument("--push-id")
    p.add_argument("--publish", action="store_true")
    p.add_argument("--publish-dm", action="store_true",
                   help="re-read ADP's open shifts, then send one schedule note for --weeks (or --week-start)")
    p.add_argument("--weeks", help="with --publish-dm: the Mondays the note covers, comma- or plus-separated")
    p.add_argument("--to", choices=("dm", "channel"), default="dm", help="with --publish-dm: DM the operator, or post to Shift Coverage")
    p.add_argument("--inspect", action="store_true", help="read-only: draft count + open shifts for --week-start")
    p.add_argument("--refresh-schedule", action="store_true", help="read-only: reload --week-start's ADP schedule into BQ")
    p.add_argument("--delete", help="';'-separated row_keys of drafted shifts to remove from ADP (--week-start)")
    p.add_argument("--assign-id", help="assign the queued open shifts of this labor_open_shift_assignments run")
    p.add_argument("--apply-batch", help="apply every queued change of this console Apply to ADP batch")
    p.add_argument("--retry-failed", action="store_true",
                   help="with --apply-batch: also re-walk its failed deletes (each re-checks ADP first)")
    p.add_argument("--queue-changes", metavar="SPEC",
                   help="queue shift changes as one batch, then apply it (see parse_changes for SPEC)")
    p.add_argument("--queue-assign", metavar="FILE",
                   help="queue open shifts from this JSON file ('-' = stdin); refuses while a schedule write is running")
    p.add_argument("--execute", action="store_true",
                   help="with --queue-assign: start the prod assign job after the rows are queued")
    p.add_argument("--requested-by", default="agent:cli")
    p.add_argument("--week-start", type=dt.date.fromisoformat)
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--headless", action="store_true")
    a = p.parse_args(argv)
    if a.queue_assign:
        if any([a.assign_id, a.publish, a.publish_dm, a.inspect, a.refresh_schedule, a.delete, a.push_id]):
            p.error("--queue-assign stands alone")
        text = sys.stdin.read() if a.queue_assign == "-" else Path(a.queue_assign).read_text()
        try:
            items = json.loads(text)
            assign_id = queue_assign(a.store, items, by=a.requested_by)
        except (ScheduleWriteBusy, ValueError, json.JSONDecodeError) as exc:
            print(f"refused: {exc}")
            return 1
        print(f"queued assign_id={assign_id} rows={len(items)}")
        if not a.execute:
            return 0
        hit = running_schedule_write(fetch_job_executions())
        if hit:
            print(f"refused to start: ADP is busy ({hit}); rows stay queued under {assign_id}")
            return 1
        print(f"started {start_assign_job(a.store, assign_id)}")
        return 0
    if a.queue_changes:
        if a.apply_batch:
            p.error("--queue-changes makes its own batch; drop --apply-batch")
        try:
            rows = change_rows(name_people(a.queue_changes, dry_run=a.dry_run), by=a.requested_by)
        except ValueError as exc:
            print(f"refused: {exc}")
            return 1
        if a.dry_run:
            return run_apply(a.store, "dry-run", headless=a.headless, dry_run=True, rows=rows)
        a.apply_batch = queue_changes(a.store, rows, by=a.requested_by)
        print(f"queued batch_id={a.apply_batch} rows={len(rows)}")
    if a.apply_batch:
        return run_apply(a.store, a.apply_batch, headless=a.headless, dry_run=a.dry_run, retry_failed=a.retry_failed)
    if a.assign_id:
        return run_assign(a.store, a.assign_id, headless=a.headless, dry_run=a.dry_run)
    if a.refresh_schedule:
        if not a.week_start or a.week_start.weekday() != 0:
            p.error("--refresh-schedule needs --week-start on a Monday")
        return run_refresh(a.store, a.week_start, headless=a.headless)
    if a.delete:
        if not a.week_start or a.week_start.weekday() != 0:
            p.error("--delete needs --week-start on a Monday")
        keys = [k.strip() for k in a.delete.split(";") if k.strip()]
        return run_delete(a.store, a.week_start, keys, headless=a.headless, dry_run=a.dry_run)
    if a.publish_dm:
        try:
            # "+" too: `/prod-ops` env values can't hold commas.
            weeks = sorted({dt.date.fromisoformat(w) for w in re.split(r"[,+\s]+", a.weeks or "") if w})
        except ValueError:
            p.error("--weeks are YYYY-MM-DD Mondays, comma-separated")
        weeks = weeks or ([a.week_start] if a.week_start else [])
        if not weeks or len(weeks) > _MAX_MESSAGE_WEEKS or any(w.weekday() != 0 for w in weeks):
            p.error(f"--publish-dm needs 1 to {_MAX_MESSAGE_WEEKS} Mondays (--weeks or --week-start)")
        return run_publish_dm(a.store, weeks, headless=a.headless, to=a.to)
    if a.inspect:
        if not a.week_start or a.week_start.weekday() != 0:
            p.error("--inspect needs --week-start on a Monday")
        return run_inspect(a.store, a.week_start, headless=a.headless)
    if a.publish:
        if not a.week_start or a.week_start.weekday() != 0:
            p.error("--publish needs --week-start on a Monday")
        return run_publish(a.store, a.week_start, headless=a.headless, dry_run=a.dry_run)
    if not a.push_id:
        p.error("--push-id is required (or --publish --week-start)")
    return run_drafts(a.store, a.push_id, headless=a.headless, dry_run=a.dry_run)


if __name__ == "__main__":
    sys.exit(main())
