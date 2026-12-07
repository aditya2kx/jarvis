#!/usr/bin/env python3
"""Tests for the ADP empty-load guard and BQ load receipts (Issue #305).

On 2026-09-14 a nightly scraped ADP, set its Firestore marker, then failed at
load_raw_bigquery. The rerun saw the marker, skipped the scrape, found an empty
extracted/downloads/ in a fresh container, upserted nothing, and exited 0 — so
load_raw_bigquery.done was written over an empty load and the run reported
success. Two things have to hold to make that impossible:

  1. A load asked for ADP sources that finds none of them must exit non-zero.
  2. Each ADP export that IS parsed must leave a durable BQ receipt, since the
     receipt (not the container-local file, and not the Firestore marker) is
     what the scrape gate consults.
"""

from __future__ import annotations

import datetime
import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))

from agents.bhaga.scripts import backfill_from_downloads as bfd


class TestAdpInputsAbsent(unittest.TestCase):
    def test_requested_but_nothing_loaded_is_a_failure(self):
        self.assertTrue(
            bfd.adp_inputs_absent(["square"], set(), require_adp=True),
        )

    def test_all_adp_skipped_is_not_a_failure(self):
        skip = ["square", "adp_shifts", "adp_schedule", "adp_liability", "adp_rates"]
        self.assertFalse(bfd.adp_inputs_absent(skip, set(), require_adp=True))

    def test_one_export_loaded_is_enough(self):
        """A single legitimately-absent export must not fail the nightly.

        Schedules are forward-looking and rates are pay-period cadenced, so
        demanding all four would fail on ordinary nights.
        """
        self.assertFalse(
            bfd.adp_inputs_absent(["square"], {"adp_timecard"}, require_adp=True),
        )

    def test_unanswered_otp_stays_a_graceful_skip(self):
        """`bhaga.mdc`: on no OTP reply the ADP step is skipped and the run
        still exits 0. Without --require-adp an empty ADP load must pass."""
        self.assertFalse(bfd.adp_inputs_absent(["square"], set()))

    def test_requested_set_excludes_skipped(self):
        self.assertEqual(
            bfd.adp_sources_requested(["square", "adp_rates", "adp_liability"]),
            {"adp_shifts", "adp_schedule"},
        )


class TestLoadReceipts(unittest.TestCase):
    """Receipts must be durable, idempotent, and never able to break a load.

    These exercise the real `record_load_receipt`, not a re-implementation of
    it — a fixture that merely mirrors the production logic is how the
    2026-09-14 FLOAT bug shipped green.
    """

    RD = datetime.date(2026, 9, 14)

    def _record(self, *, rows=104, refresh_date=RD, dry_run=False,
                side_effect=None):
        loaded: set[str] = set()
        with mock.patch.object(bfd, "_ds_load_rows",
                               side_effect=side_effect) as load:
            bfd.record_load_receipt(
                "adp_timecard",
                store="palmetto",
                refresh_date=refresh_date,
                rows=rows,
                loaded_sources=loaded,
                dry_run=dry_run,
            )
        return load, loaded

    def test_receipt_merges_on_store_date_source(self):
        load, _ = self._record()
        table, rows = load.call_args.args
        self.assertEqual(table, "source_load_receipts")
        self.assertEqual(
            load.call_args.kwargs["merge_keys"],
            ["store", "refresh_date", "source"],
        )
        self.assertEqual(rows[0]["source"], "adp_timecard")
        self.assertEqual(rows[0]["refresh_date"], "2026-09-14")

    def test_zero_rows_still_writes_a_receipt(self):
        """A store-closed day must leave a receipt or the gate re-scrapes it
        every night, re-prompting for ADP OTP each time."""
        load, _ = self._record(rows=0)
        self.assertEqual(load.call_count, 1)
        self.assertEqual(load.call_args.args[1][0]["rows_upserted"], 0)

    def test_receipt_failure_is_swallowed(self):
        load, loaded = self._record(side_effect=RuntimeError("BQ down"))
        self.assertIn("adp_timecard", loaded)   # must not raise

    def test_dry_run_writes_nothing(self):
        load, loaded = self._record(dry_run=True)
        load.assert_not_called()
        self.assertIn("adp_timecard", loaded)

    def test_source_tracking_survives_a_missing_refresh_date(self):
        """Without --refresh-date there is no receipt, but the empty-load guard
        still needs to know the export was present."""
        load, loaded = self._record(refresh_date=None)
        load.assert_not_called()
        self.assertFalse(bfd.adp_inputs_absent(["square"], loaded))


class TestReceiptsBypassReplaceTruncation(unittest.TestCase):
    """Receipts must never go through the module load_rows wrapper.

    In --replace (fresh full-history scrape) mode that wrapper injects
    replace=True, which TRUNCATEs the target — wiping every other date's
    receipt and re-arming the exact silent-skip this table exists to prevent.
    """

    def test_replace_mode_does_not_truncate_the_receipts_table(self):
        loaded: set[str] = set()
        try:
            bfd._REPLACE_TABLES = True
            with mock.patch.object(bfd, "_ds_load_rows") as load:
                bfd.record_load_receipt(
                    "adp_timecard",
                    store="palmetto",
                    refresh_date=datetime.date(2026, 9, 14),
                    rows=1,
                    loaded_sources=loaded,
                )
        finally:
            bfd._REPLACE_TABLES = False
        self.assertNotIn("replace", load.call_args.kwargs)

    def test_the_wrapper_would_have_truncated_it(self):
        """The bypass is load-bearing, not incidental.

        Asserting only that `record_load_receipt` omits `replace` is vacuous —
        it calls `_ds_load_rows` directly, so `replace` could never appear no
        matter what `_REPLACE_TABLES` said. What makes the bypass necessary is
        that the module wrapper WOULD have injected it for this same call, so
        pin that: if this assertion ever fails the wrapper stopped truncating
        and the bypass (plus the test above) is dead weight.
        """
        try:
            bfd._REPLACE_TABLES = True
            with mock.patch.object(bfd, "_ds_load_rows") as load:
                bfd.load_rows("source_load_receipts", [{"store": "palmetto"}],
                              merge_keys=["store", "refresh_date", "source"])
        finally:
            bfd._REPLACE_TABLES = False
        self.assertTrue(load.call_args.kwargs.get("replace"))


class TestTableIsolation(unittest.TestCase):
    """Issue #338: a non-tip table failing must not cost the day its tips.

    Drives the real `main()` with a timecard and a schedule on disk. The
    schedule parser is made to fail; the timecard must still load and the exit
    must be EXIT_PARTIAL with the failure written to --result-json.
    """

    def _run(self, *, schedule_error=None, shifts_error=None):
        import json
        import pathlib
        import tempfile

        tmp = pathlib.Path(tempfile.mkdtemp())
        (tmp / "Timecard-2026-09-23.xlsx").write_bytes(b"")
        (tmp / "Schedule-2026-09-23.json").write_text(json.dumps({"weeks": []}))
        result_json = tmp / "result.json"
        loaded: list[str] = []
        self.scopes: dict[str, str] = {}

        def _load(table, rows, **_kw):
            if table == "adp_shifts" and shifts_error:
                raise shifts_error
            loaded.append(table)
            return len(rows)

        def _replace(table, rows, *, scope_col, **kw):
            self.scopes[table] = scope_col
            return _load(table, rows, **kw)

        argv = ["backfill_from_downloads", "--store", "palmetto", "--skip", "square",
                "--skip", "adp_liability", "--skip", "adp_rates",
                "--refresh-date", "2026-09-22", "--require-adp",
                "--result-json", str(result_json)]
        punch = {"date": "2026-09-22"}
        with mock.patch.dict(os.environ, {"BHAGA_DATASTORE": "bigquery"}), \
             mock.patch.object(sys, "argv", argv), \
             mock.patch.object(bfd, "DOWNLOADS", tmp), \
             mock.patch.object(bfd, "load_store_profile", return_value={
                 "timezone": {"shop_tz": "America/Chicago"}, "google_account_key": "x"}), \
             mock.patch.object(bfd, "resolve_sheet_id", return_value="sid"), \
             mock.patch("skills.store_profile.load_aliases", return_value={}), \
             mock.patch("skills.store_profile.load_exclusions",
                        return_value={"permanent": []}), \
             mock.patch.object(bfd.shift_backend, "parse_xlsx", return_value=[punch]), \
             mock.patch.object(bfd.shift_backend, "aggregate_by_day", return_value=[punch]), \
             mock.patch.object(bfd, "detect_new_employees", return_value=[]), \
             mock.patch.object(bfd, "map_adp_shift", side_effect=lambda r: dict(r)), \
             mock.patch.object(bfd, "map_adp_punch", side_effect=lambda r: dict(r)), \
             mock.patch.object(bfd.schedule_backend, "build_schedule_records",
                               side_effect=schedule_error, return_value=[]), \
             mock.patch.object(bfd.schedule_backend, "build_employee_schedule_records",
                               return_value=[]), \
             mock.patch.object(bfd.schedule_backend, "reconcile_employee_vs_footer",
                               return_value=[]), \
             mock.patch.object(bfd, "load_rows", side_effect=_load), \
             mock.patch.object(bfd, "replace_rows_scoped", side_effect=_replace), \
             mock.patch.object(bfd, "_ds_load_rows"), \
             mock.patch("agents.bhaga.scripts.punch_fix_apply.reconcile_not_in_hours",
                        return_value=0), \
             mock.patch("agents.bhaga.scripts.punch_fix_apply.get_client"):
            rc = bfd.main()
        failures = (json.loads(result_json.read_text())["failures"]
                    if result_json.exists() else None)
        return rc, loaded, failures

    def test_clean_load_exits_zero_and_writes_no_result(self):
        rc, loaded, failures = self._run()
        self.assertEqual(rc, 0)
        self.assertIsNone(failures)
        self.assertIn("adp_shifts", loaded)

    def test_timecard_replaces_each_exported_date(self):
        """An entry deleted in ADP must leave BQ: upserts kept a removed one forever."""
        self._run()
        self.assertEqual(self.scopes, {"adp_shifts": "date", "adp_punches": "date"})

    def test_isolated_failure_is_partial_and_keeps_the_timecard(self):
        rc, loaded, failures = self._run(schedule_error=RuntimeError("schedule boom"))
        self.assertEqual(rc, bfd.EXIT_PARTIAL)
        self.assertEqual(loaded, ["adp_shifts", "adp_punches"])
        self.assertEqual(failures[0]["source"], "adp_schedule")
        self.assertIn("RuntimeError: schedule boom", failures[0]["error"])

    def test_tip_critical_failure_stays_fatal(self):
        """Tips are computed from shifts/punches, so they are never isolated."""
        with self.assertRaises(RuntimeError):
            self._run(shifts_error=RuntimeError("shifts boom"))


class TestOpenShiftsLoad(unittest.TestCase):
    """Issue #342: open slots purge by scraped week_start, then MERGE."""

    FIXTURE = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "..", "..",
        "skills", "adp_run_automation", "testdata", "schedule_open_shifts_spike.json",
    )

    def _run(self, weeks, *, open_error=None, loaded=None):
        import json
        import pathlib
        import tempfile

        tmp = pathlib.Path(tempfile.mkdtemp())
        (tmp / "Schedule-2026-09-25.json").write_text(
            json.dumps({"weeks": weeks, "scraped_at_utc": "2026-09-25T15:00:00Z"}))
        result_json = tmp / "result.json"
        loads: dict[str, list] = {}
        queries: list[str] = []

        def _load(table, rows, **kw):
            if table == "adp_open_shifts" and open_error:
                raise open_error
            loads[table] = (rows, kw)
            return len(rows)

        def _query(sql):
            if "MAX(scraped_at_utc)" in sql:
                return mock.Mock(result=lambda: [{"ws": k, "newest": v} for k, v in (loaded or {}).items()])
            queries.append(sql)
            return mock.Mock()

        client = mock.Mock()
        client.query.side_effect = _query
        argv = ["backfill_from_downloads", "--store", "palmetto",
                "--skip", "square", "--skip", "adp_shifts", "--skip", "adp_punches",
                "--skip", "adp_liability", "--skip", "adp_rates",
                "--refresh-date", "2026-09-24", "--result-json", str(result_json)]
        with mock.patch.dict(os.environ, {"BHAGA_DATASTORE": "bigquery"}), \
             mock.patch.object(sys, "argv", argv), \
             mock.patch.object(bfd, "DOWNLOADS", tmp), \
             mock.patch.object(bfd, "load_store_profile", return_value={
                 "timezone": {"shop_tz": "America/Chicago"}, "google_account_key": "x"}), \
             mock.patch.object(bfd, "resolve_sheet_id", return_value="sid"), \
             mock.patch("skills.store_profile.load_aliases", return_value={}), \
             mock.patch("skills.store_profile.load_exclusions",
                        return_value={"permanent": []}), \
             mock.patch("core.datastore.get_client", return_value=client), \
             mock.patch.object(bfd, "load_rows", side_effect=_load), \
             mock.patch.object(bfd, "_ds_load_rows"), \
             mock.patch("agents.bhaga.scripts.punch_fix_apply.reconcile_not_in_hours",
                        return_value=0), \
             mock.patch("agents.bhaga.scripts.punch_fix_apply.get_client"):
            rc = bfd.main()
        failures = (json.loads(result_json.read_text())["failures"]
                    if result_json.exists() else None)
        open_deletes = [q for q in queries if "adp_open_shifts" in q]
        self.queries = queries
        return rc, loads, open_deletes, failures

    def _weeks(self):
        import json
        with open(self.FIXTURE) as fh:
            return json.load(fh)["weeks"]

    def test_purges_scraped_weeks_then_merges_slots(self):
        rc, loads, deletes, failures = self._run(self._weeks())
        self.assertEqual(rc, 0)
        self.assertIsNone(failures)
        self.assertEqual(len(deletes), 1)
        for wk in ("2026-09-21", "2026-09-28", "2026-10-05"):
            self.assertIn(f"DATE '{wk}'", deletes[0])
        rows, kw = loads["adp_open_shifts"]
        self.assertEqual(len(rows), 8)
        self.assertEqual(kw["merge_keys"], ["date", "slot_index"])
        self.assertEqual(rows[0]["scraped_at_utc"], "2026-09-25T15:00:00Z")
        self.assertAlmostEqual(
            sum(r["scheduled_hours"] for r in rows if r["week_start"] == "2026-09-28"), 45.5)

    def test_all_slots_filled_still_purges(self):
        weeks = self._weeks()
        for wk in weeks:
            wk["open_shift_cells"], wk["open_row_label"] = [], None
        rc, loads, deletes, _ = self._run(weeks)
        self.assertEqual(rc, 0)
        self.assertEqual(len(deletes), 1)
        self.assertNotIn("adp_open_shifts", loads)

    def test_errored_or_legacy_payload_leaves_table_untouched(self):
        weeks = [{"week_label": "Week of Sep 28, 2026 - Oct 4, 2026",
                  "open_shifts_error": "TimeoutError"},
                 {"week_label": "Week of Oct 5, 2026 - Oct 11, 2026"}]
        rc, loads, deletes, _ = self._run(weeks)
        self.assertEqual(rc, 0)
        self.assertEqual(deletes, [])
        self.assertNotIn("adp_open_shifts", loads)

    def test_a_week_bq_read_more_recently_is_left_as_is(self):
        """2026-11-03: a Sync ADP read before an Apply loaded after the Apply's re-read and erased Nov 23–29."""
        import datetime
        newer = datetime.datetime(2026, 9, 25, 15, 5, tzinfo=datetime.timezone.utc)
        older = datetime.datetime(2026, 9, 25, 14, 0, tzinfo=datetime.timezone.utc)
        weeks = self._weeks()
        for wk in weeks:
            wk["days"] = ["1 Employees\n7:00 Hrs"] * 7
            wk["employee_rows"] = [{"name": "Doe, Alex",
                                    "days": [{"header_index": i, "ranges": ["6:30 AM - 1:30 PM"]} for i in range(7)]}]
        with mock.patch("builtins.print") as out:
            rc, loads, deletes, failures = self._run(
                weeks, loaded={"2026-09-28": newer, "2026-10-05": older})
        self.assertEqual((rc, failures), (0, None))
        self.assertNotIn("DATE '2026-09-28'", deletes[0])
        self.assertIn("DATE '2026-10-05'", deletes[0])
        for table in ("adp_scheduled_daily", "adp_scheduled_shifts", "adp_open_shifts"):
            rows, _kw = loads[table]
            self.assertTrue(rows)
            self.assertNotIn("2026-09-28", {r["week_start"] for r in rows}, table)
        purge = next(q for q in self.queries if "DELETE FROM" in q and "adp_scheduled_shifts" in q)
        self.assertNotIn("DATE '2026-09-29'", purge)
        printed = " ".join(str(c.args[0]) for c in out.call_args_list if c.args)
        self.assertIn("BREADCRUMB adp_schedule_superseded store=palmetto scraped_at=2026-09-25T15:00:00Z"
                      " weeks=2026-09-28", printed)

    def test_load_failure_is_isolated_partial(self):
        rc, _loads, _deletes, failures = self._run(
            self._weeks(), open_error=RuntimeError("bq boom"))
        self.assertEqual(rc, bfd.EXIT_PARTIAL)
        self.assertEqual(failures[0]["source"], "adp_schedule")
        self.assertIn("bq boom", failures[0]["error"])


class TestDirectoryNames(unittest.TestCase):
    """New-hire aliases read Directory names from pay info, else BQ snapshots."""

    def test_pay_info_file_and_bq_snapshot_are_merged(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = pathlib.Path(d)
            (tmp / "PayInfoRates-2026-12-06.json").write_text(json.dumps(
                {"directory": [{"name": "Van Berg, Anna"}, {"name": ""}]}))
            with mock.patch.object(bfd, "DOWNLOADS", tmp), \
                 mock.patch.object(bfd, "read_query", return_value=[{"employee_name": "Doe, Alex"}]):
                self.assertEqual(bfd._directory_names(), {"Van Berg, Anna", "Doe, Alex"})

    def test_bq_failure_keeps_file_names(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = pathlib.Path(d)
            (tmp / "PayInfoRates-2026-12-06.json").write_text(json.dumps(
                {"directory": [{"name": "Van Berg, Anna"}]}))
            with mock.patch.object(bfd, "DOWNLOADS", tmp), \
                 mock.patch.object(bfd, "read_query", side_effect=RuntimeError("no bq")):
                self.assertEqual(bfd._directory_names(), {"Van Berg, Anna"})


if __name__ == "__main__":
    unittest.main()
