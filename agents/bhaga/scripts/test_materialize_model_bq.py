"""Tests for materialize_model_bq — conservation check and load_model_rows."""
from __future__ import annotations

import datetime
import importlib
import os
import sys
import types
import unittest
from unittest import mock


def _load_module():
    """Import materialize_model_bq with BQ disabled so no real client is needed."""
    import os
    os.environ.setdefault("BHAGA_DATASTORE", "disabled")
    import agents.bhaga.scripts.materialize_model_bq as m
    return m


class TestAssertConservation(unittest.TestCase):
    """_assert_conservation raises on drift, passes on balance, skips open periods."""

    def _make_period(
        self,
        *,
        start: str = "2026-04-07",
        end: str = "2026-04-20",
        is_open: bool = False,
        per_period_ours: dict | None = None,
        per_day_allocations: list | None = None,
    ) -> dict:
        if per_period_ours is None:
            per_period_ours = {"Alice": 5000, "Bob": 5000}  # cents
        if per_day_allocations is None:
            # pool_cents == sum(per_period_ours) — balanced
            per_day_allocations = [
                {"date": start, "employee": "Alice", "hours": 8.0, "share_cents": 5000},
                {"date": start, "employee": "Bob",   "hours": 8.0, "share_cents": 5000},
            ]
        return {
            "start": start, "end": end, "is_open": is_open,
            "coverage": "full", "check_dates": [],
            "per_period_ours": per_period_ours,
            "per_period_hours": {"Alice": 8.0, "Bob": 8.0},
            "per_day_allocations": per_day_allocations,
            "per_period_adp": {},
        }

    def test_balanced_passes(self):
        m = _load_module()
        m._assert_conservation([self._make_period()])  # should not raise

    def test_unbalanced_raises(self):
        m = _load_module()
        period = self._make_period(
            per_period_ours={"Alice": 5000, "Bob": 5000},  # total 10000
            per_day_allocations=[
                {"date": "2026-04-07", "employee": "Alice", "hours": 8.0, "share_cents": 4900},
                {"date": "2026-04-07", "employee": "Bob",   "hours": 8.0, "share_cents": 4900},
            ],  # pool = 9800, drift = 200 cents
        )
        with self.assertRaises(RuntimeError) as ctx:
            m._assert_conservation([period])
        self.assertIn("conservation violated", str(ctx.exception))
        self.assertIn("2026-04-07", str(ctx.exception))

    def test_within_rounding_tolerance_passes(self):
        """1-cent rounding difference should not raise."""
        m = _load_module()
        period = self._make_period(
            per_period_ours={"Alice": 5001},
            per_day_allocations=[
                {"date": "2026-04-07", "employee": "Alice", "hours": 8.0, "share_cents": 5000},
            ],
        )
        m._assert_conservation([period])  # 1 cent diff is OK

    def test_open_period_skipped(self):
        """Open periods are in-progress; conservation is not enforced."""
        m = _load_module()
        period = self._make_period(
            is_open=True,
            per_period_ours={"Alice": 9999},
            per_day_allocations=[
                {"date": "2026-04-07", "employee": "Alice", "hours": 8.0, "share_cents": 1},
            ],
        )
        m._assert_conservation([period])  # should not raise for open period

    def test_multiple_periods_fail_on_second(self):
        m = _load_module()
        good = self._make_period(start="2026-04-07", end="2026-04-20")
        bad = self._make_period(
            start="2026-03-24", end="2026-04-06",
            per_period_ours={"Alice": 9999},
            per_day_allocations=[{"date": "2026-03-24", "employee": "Alice", "hours": 8.0, "share_cents": 1}],
        )
        with self.assertRaises(RuntimeError):
            m._assert_conservation([good, bad])


class TestLoadModelRows(unittest.TestCase):
    """load_model_rows converts header+rows, coerces, and calls load_rows."""

    def _patch_load_rows(self, m):
        """Patch core.datastore.load_rows to capture calls."""
        calls = []
        original = m.load_rows

        def fake_load_rows(table, rows, *, merge_keys, column_bq_types=None):
            calls.append({"table": table, "rows": rows, "merge_keys": merge_keys})
            return len(rows)

        m.load_rows = fake_load_rows
        return calls, original

    def tearDown(self):
        pass

    def test_dry_run_returns_zero_without_writing(self):
        m = _load_module()
        header = ["date", "orders"]
        rows = [header, ["2026-01-01", 42]]
        result = m.load_model_rows("model_daily", rows, dry_run=True)
        self.assertEqual(result, 0)

    def test_empty_input_returns_zero(self):
        m = _load_module()
        self.assertEqual(m.load_model_rows("model_daily", [], dry_run=True), 0)
        self.assertEqual(m.load_model_rows("model_daily", [["date"]], dry_run=True), 0)

    def test_coerces_percent_string(self):
        """String percentages should be converted to floats."""
        m = _load_module()
        materialized_at = datetime.datetime(2026, 1, 1, 0, 0, 0)
        row = {"total_labor_pct_of_net_sales": "28.5%"}
        coerced = m._coerce("model_labor_daily", row, materialized_at)
        self.assertAlmostEqual(coerced["total_labor_pct_of_net_sales"], 0.285)

    def test_coerces_date_string(self):
        """ISO date strings should become date objects."""
        m = _load_module()
        materialized_at = datetime.datetime(2026, 1, 1, 0, 0, 0)
        row = {"date": "'2026-04-07"}  # apostrophe prefix from Sheets
        coerced = m._coerce("model_labor_daily", row, materialized_at)
        self.assertEqual(coerced["date"], datetime.date(2026, 4, 7))

    def test_coerces_blank_to_none(self):
        m = _load_module()
        materialized_at = datetime.datetime(2026, 1, 1, 0, 0, 0)
        row = {"orders": ""}
        coerced = m._coerce("model_daily", row, materialized_at)
        self.assertIsNone(coerced["orders"])

    def test_stamps_materialized_at(self):
        m = _load_module()
        materialized_at = datetime.datetime(2026, 6, 4, 12, 0, 0)
        row = {"date": "2026-06-04"}
        coerced = m._coerce("model_daily", row, materialized_at)
        self.assertEqual(coerced["materialized_at_utc"], materialized_at)

    def test_bool_coercion(self):
        m = _load_module()
        materialized_at = datetime.datetime(2026, 1, 1)
        for truthy in ("TRUE", "true", "1", "yes"):
            row = {"over_saturation": truthy}
            coerced = m._coerce("model_labor_daily", row, materialized_at)
            self.assertTrue(coerced["over_saturation"], f"Expected True for {truthy!r}")
        row = {"over_saturation": "FALSE"}
        coerced = m._coerce("model_labor_daily", row, materialized_at)
        self.assertFalse(coerced["over_saturation"])


class TestKdsFlowsIntoLaborDaily(unittest.TestCase):
    """June 13 regression: KDS from kds_by_date must populate labor_daily rows."""

    def test_kds_daily_flows_into_labor_daily_rows(self):
        os.environ.setdefault("BHAGA_DATASTORE", "disabled")
        from agents.bhaga.scripts.update_model_sheet import build_labor_daily_rows

        txns = [{
            "date_local": "2026-06-13", "hour_local": 10, "event_type": "Payment",
            "gross_sales_cents": 100000, "tip_cents": 5000,
            "discount_cents": 0, "total_collected_cents": 100000,
        }]
        shifts = [{
            "date": "2026-06-13", "employee_id": "barista-1", "employee_name": "Test",
            "regular_hours": 8.0, "ot_hours": 0.0, "doubletime_hours": 0.0, "total_hours": 8.0,
        }]
        wage_rates = [{
            "employee_name": "Test", "wage_rate_dollars": "15.00", "ot_rate_dollars": "22.50",
            "is_salaried": False, "excluded_from_labor_pct": False,
        }]
        kds_by_date = {
            "2026-06-13": {
                "date_local": "2026-06-13",
                "completed_tickets": 40,
                "completed_items": 100,
                "median_time_per_item_sec": 420,
                "p90_time_per_item_sec": 500,
                "p95_time_per_item_sec": 550,
                "p99_time_per_item_sec": 600,
                "pct_items_over_goal": 0.1,
                "pct_tickets_late": 0.05,
            },
        }
        rows = build_labor_daily_rows(
            txns=txns, shifts=shifts, wage_rates=wage_rates,
            excluded_from_tip_pool=set(),
            now_ct=datetime.datetime(2026, 6, 14, 12, 0, tzinfo=datetime.timezone.utc),
            kds_by_date=kds_by_date,
        )
        header = rows[0]
        by_date = {str(r[0]).lstrip("'"): r for r in rows[1:]}
        med_idx = header.index("kds_median_time_per_item_sec")
        self.assertEqual(by_date["2026-06-13"][med_idx], 420)


class TestReplaceMode(unittest.TestCase):
    """load_model_rows(replace=True) truncates before loading (ghost-row guard)."""

    def test_replace_issues_delete_before_load(self):
        import core.datastore as ds
        m = _load_module()
        delete_sql = []
        loaded = []

        def fake_read_query(sql):
            if sql.strip().upper().startswith("DELETE"):
                delete_sql.append(sql)
            return []

        def fake_load_rows(table, rows, *, merge_keys, column_bq_types=None):
            loaded.append((table, len(rows)))
            return len(rows)

        with mock.patch.object(ds, "read_query", fake_read_query), \
             mock.patch.object(m, "load_rows", fake_load_rows), \
             mock.patch.object(m, "_col_type_hints", return_value={}):
            rows = [["period_start", "employee"], ["2026-05-04", "Bob"]]
            n = m.load_model_rows("model_review_bonus_period", rows, replace=True)

        self.assertEqual(n, 1)
        self.assertEqual(len(delete_sql), 1, "expected exactly one DELETE before load")
        self.assertIn("model_review_bonus_period", delete_sql[0])
        self.assertEqual(loaded, [("model_review_bonus_period", 1)])

    def test_replace_dry_run_skips_delete(self):
        import core.datastore as ds
        m = _load_module()
        called = []
        with mock.patch.object(ds, "read_query", lambda sql: called.append(sql) or []):
            n = m.load_model_rows(
                "model_review_bonus_period",
                [["period_start", "employee"], ["2026-05-04", "Bob"]],
                replace=True, dry_run=True,
            )
        self.assertEqual(n, 0)
        self.assertEqual(called, [], "dry-run must not issue a DELETE")


class TestReplaceScopeMode(unittest.TestCase):
    """load_model_rows(replace_scope=True) evicts + upserts in ONE atomic MERGE.

    Previously this was a DELETE job followed by a MERGE job. Two concurrent
    recomputes could interleave between them and each insert a full copy of the
    batch — the cause of the 389 duplicate keys found in model_tip_alloc_daily on
    2026-09-07. The contract is now "exactly one atomic scoped merge, no
    standalone DELETE".
    """

    def _run_scope_clear(self, table: str, scope_col: str, scope_val: str):
        import core.datastore as ds
        m = _load_module()
        calls = []
        raw_sql = []

        def fake_merge_rows_scoped(tbl, rows, *, merge_keys, scope_col, column_bq_types=None):
            calls.append(
                {"table": tbl, "rows": rows, "merge_keys": merge_keys, "scope_col": scope_col}
            )
            return len(rows)

        def fake_read_query(sql):
            raw_sql.append(sql)
            return []

        with mock.patch.object(ds, "merge_rows_scoped", fake_merge_rows_scoped), \
             mock.patch.object(ds, "assert_unique_natural_key", lambda *a, **k: None), \
             mock.patch.object(ds, "read_query", fake_read_query), \
             mock.patch.object(m, "_col_type_hints", return_value={}):
            n = m.load_model_rows(
                table, [[scope_col, "employee"], [scope_val, "Alice"]], replace_scope=True
            )

        self.assertEqual(n, 1)
        self.assertEqual(len(calls), 1, f"expected exactly one atomic merge for {table}")
        self.assertEqual(calls[0]["table"], table)
        self.assertEqual(calls[0]["scope_col"], scope_col)
        self.assertIn("employee", calls[0]["merge_keys"])
        for sql in raw_sql:
            self.assertFalse(
                sql.strip().upper().startswith("DELETE"),
                f"standalone DELETE reintroduces the race: {sql}",
            )
        return calls, raw_sql

    def test_scope_clear_tip_alloc_daily(self):
        self._run_scope_clear("model_tip_alloc_daily", "date", "2026-06-19")

    def test_scope_clear_strips_sheet_apostrophe_prefix(self):
        """Sheet text-force prefix must be coerced away before it reaches the scope list."""
        calls, _ = self._run_scope_clear("model_tip_alloc_daily", "date", "'2026-06-19")
        scope_vals = {str(r["date"]) for r in calls[0]["rows"]}
        self.assertIn("2026-06-19", scope_vals)
        self.assertNotIn("'2026-06-19", scope_vals)

    def test_scope_clear_tip_alloc_period(self):
        self._run_scope_clear("model_tip_alloc_period", "period_start", "2026-06-09")

    def test_scope_clear_review_bonus_period(self):
        self._run_scope_clear("model_review_bonus_period", "period_start", "2026-06-09")

    def test_scope_clear_asserts_natural_key_uniqueness(self):
        """A duplicate must fail the write itself, not surface hours later."""
        import core.datastore as ds
        m = _load_module()
        with mock.patch.object(ds, "merge_rows_scoped", lambda *a, **k: 1), \
             mock.patch.object(
                 ds, "assert_unique_natural_key",
                 mock.Mock(side_effect=RuntimeError("2 duplicate row(s)")),
             ), \
             mock.patch.object(m, "_col_type_hints", return_value={}):
            with self.assertRaises(RuntimeError):
                m.load_model_rows(
                    "model_tip_alloc_daily",
                    [["date", "employee"], ["2026-06-19", "Alice"]],
                    replace_scope=True,
                )

    def test_scope_clear_dry_run_skips_delete(self):
        import core.datastore as ds
        m = _load_module()
        called = []
        with mock.patch.object(ds, "read_query", lambda sql: called.append(sql) or []):
            n = m.load_model_rows(
                "model_tip_alloc_daily",
                [["date", "employee"], ["2026-06-19", "Alice"]],
                replace_scope=True, dry_run=True,
            )
        self.assertEqual(n, 0)
        self.assertEqual(called, [], "dry-run must not issue a DELETE")

    def test_scope_clear_evicts_dropped_employee(self):
        """After scope-clear+reload without employee X, X must not appear for that partition."""
        import core.datastore as ds
        m = _load_module()

        # Simulate in-memory BQ state: {table: list[dict]}
        fake_store: dict[str, list[dict]] = {
            "model_tip_alloc_daily": [
                {"date": "2026-06-19", "employee": "Alice", "share_cents": 1000},
                {"date": "2026-06-19", "employee": "Bob",   "share_cents": 2000},
            ],
        }

        def fake_merge_rows_scoped(tbl, rows, *, merge_keys, scope_col, column_bq_types=None):
            """Simulate the atomic MERGE: upsert the batch, then evict any target
            row inside the batch's scope that the batch did not supply."""
            existing = fake_store.setdefault(tbl, [])
            batch_keys = {tuple(str(r.get(k)) for k in merge_keys) for r in rows}
            scope_vals = {str(r[scope_col]) for r in rows if r.get(scope_col) is not None}
            for row in rows:
                key = tuple(str(row.get(k)) for k in merge_keys)
                for i, ex in enumerate(existing):
                    if tuple(str(ex.get(k)) for k in merge_keys) == key:
                        existing[i] = row
                        break
                else:
                    existing.append(row)
            fake_store[tbl] = [
                r
                for r in existing
                if str(r.get(scope_col)) not in scope_vals
                or tuple(str(r.get(k)) for k in merge_keys) in batch_keys
            ]
            return len(rows)

        # Rebuild for 2026-06-19 with only Alice (Bob excluded/dropped)
        header = ["date", "employee", "share_cents"]
        new_rows = [header, ["2026-06-19", "Alice", 3000]]

        with mock.patch.object(ds, "merge_rows_scoped", fake_merge_rows_scoped), \
             mock.patch.object(ds, "assert_unique_natural_key", lambda *a, **k: None), \
             mock.patch.object(m, "_col_type_hints", return_value={}):
            m.load_model_rows("model_tip_alloc_daily", new_rows, replace_scope=True)

        remaining = fake_store["model_tip_alloc_daily"]
        employees_on_date = {
            r["employee"] for r in remaining if str(r.get("date")) == "2026-06-19"
        }
        self.assertNotIn("Bob", employees_on_date, "ghost row for Bob must be evicted")
        self.assertIn("Alice", employees_on_date, "Alice (rebuilt) must remain")


class TestScopeClearMetaGuard(unittest.TestCase):
    """_SCOPE_CLEAR_COL must cover every per-employee table in _MERGE_KEYS and
    every per-employee table's write call must use replace_scope=True."""

    def test_scope_clear_col_covers_all_employee_tables(self):
        m = _load_module()
        expected = {t for t, keys in m._MERGE_KEYS.items() if "employee" in keys}
        self.assertEqual(
            set(m._SCOPE_CLEAR_COL),
            expected,
            "_SCOPE_CLEAR_COL must contain exactly the tables whose merge key includes 'employee'",
        )

    def test_per_employee_write_calls_use_replace_scope(self):
        """Source-scan: every per-employee table write must pass replace_scope=True.

        model_tip_alloc_daily/period are written in materialize_model_bq.py;
        model_review_bonus_period is written in process_reviews.py.
        """
        import pathlib
        import re

        root = pathlib.Path(__file__).parent
        # All sources that write model tables via load_model_rows
        sources = {
            "materialize_model_bq.py": (root / "materialize_model_bq.py").read_text(),
            "process_reviews.py": (root / "process_reviews.py").read_text(),
        }
        combined = "\n".join(sources.values())

        m = _load_module()
        for table in m._SCOPE_CLEAR_COL:
            pattern = rf'load_model_rows\(\s*"{re.escape(table)}"[^)]+\)'
            calls = re.findall(pattern, combined, re.DOTALL)
            self.assertTrue(calls, f"no load_model_rows call found for {table!r} in any source")
            for call in calls:
                self.assertIn(
                    "replace_scope=True", call,
                    f"load_model_rows for {table!r} must pass replace_scope=True; got:\n{call}",
                )


class TestEvictWholeDayExemptTipAlloc(unittest.TestCase):
    def test_dry_run_counts_only_whole_day_marks(self):
        m = _load_module()
        n = m._evict_whole_day_exempt_tip_alloc(
            "palmetto",
            {
                ("Garcia, Jacob", "2026-07-06"): {
                    "exempt_start": None,
                    "exempt_end": None,
                    "note": "Prep",
                },
                ("Alvarez, Sebastian", "2026-07-06"): {
                    "exempt_start": "10:00",
                    "exempt_end": "10:30",
                    "note": "Prep",
                },
            },
            dry_run=True,
        )
        self.assertEqual(n, 1)

    def test_empty_training_shifts_is_noop(self):
        m = _load_module()
        self.assertEqual(
            m._evict_whole_day_exempt_tip_alloc("palmetto", {}, dry_run=True),
            0,
        )


class TestTouchedScope(unittest.TestCase):
    """touched_scope maps dates onto whole grain units, never partial ones."""

    PERIODS = [
        {"start": "2026-08-24", "end": "2026-09-06"},
        {"start": "2026-09-07", "end": "2026-09-20"},
    ]

    def test_single_date_expands_to_containing_week_and_period(self):
        m = _load_module()
        scope = m.touched_scope(["2026-09-08"], self.PERIODS)  # a Tuesday
        self.assertEqual(scope["model_daily"], {"2026-09-08"})
        self.assertEqual(scope["model_tip_alloc_daily"], {"2026-09-08"})
        # ISO week 37 of 2026 starts Monday 2026-09-07.
        self.assertEqual(scope["model_labor_weekly"], {"2026-W37"})
        # The containing pay period, as a whole unit — not the single day.
        self.assertEqual(scope["model_period_summary"], {"2026-09-07"})
        self.assertEqual(scope["model_labor_period"], {"2026-09-07"})
        self.assertEqual(scope["model_tip_alloc_period"], {"2026-09-07"})

    def test_dates_spanning_two_periods_take_both(self):
        m = _load_module()
        scope = m.touched_scope(["2026-09-06", "2026-09-07"], self.PERIODS)
        self.assertEqual(scope["model_period_summary"], {"2026-08-24", "2026-09-07"})
        # 2026-09-06 is the Sunday of ISO week 36; 09-07 opens week 37.
        self.assertEqual(scope["model_labor_weekly"], {"2026-W36", "2026-W37"})

    def test_date_outside_every_known_period_adds_no_period(self):
        m = _load_module()
        scope = m.touched_scope(["2026-12-25"], self.PERIODS)
        self.assertEqual(scope["model_daily"], {"2026-12-25"})
        self.assertEqual(scope["model_period_summary"], set())

    def test_every_model_table_gets_a_scope(self):
        m = _load_module()
        scope = m.touched_scope(["2026-09-08"], self.PERIODS)
        self.assertEqual(set(scope), set(m._MERGE_KEYS))


class TestLoadModelRowsScope(unittest.TestCase):
    """scope= filters the write to the named grain units and nothing else."""

    HEADER_ROWS = [
        ["date", "gross_sales"],
        ["2026-09-07", "100"],
        ["2026-09-08", "200"],
        ["2026-09-09", "300"],
    ]

    def test_scope_filters_rows_before_write(self):
        m = _load_module()
        with mock.patch.object(m, "_load", return_value=1) as mock_load:
            m.load_model_rows("model_daily", self.HEADER_ROWS, scope={"2026-09-08"})
        written = mock_load.call_args[0][1]
        self.assertEqual([r["date"] for r in written], ["2026-09-08"])

    def test_no_scope_writes_every_row(self):
        m = _load_module()
        with mock.patch.object(m, "_load", return_value=3) as mock_load:
            m.load_model_rows("model_daily", self.HEADER_ROWS)
        self.assertEqual(len(mock_load.call_args[0][1]), 3)

    def test_empty_scope_writes_nothing(self):
        m = _load_module()
        with mock.patch.object(m, "_load") as mock_load:
            n = m.load_model_rows("model_daily", self.HEADER_ROWS, scope=set())
        self.assertEqual(n, 0)
        mock_load.assert_not_called()

    def test_scope_uses_the_grain_column_not_the_date_column(self):
        """Weekly rows are selected by iso_week; their date columns are irrelevant."""
        m = _load_module()
        header_rows = [
            ["iso_week", "week_start", "hours"],
            ["2026-W36", "2026-08-31", "10"],
            ["2026-W37", "2026-09-07", "20"],
        ]
        with mock.patch.object(m, "_load", return_value=1) as mock_load:
            m.load_model_rows("model_labor_weekly", header_rows, scope={"2026-W37"})
        written = mock_load.call_args[0][1]
        self.assertEqual([r["iso_week"] for r in written], ["2026-W37"])


class TestScopedConservation(unittest.TestCase):
    """A scoped run must not fail on a period it never wrote."""

    def _period(self, start: str, *, balanced: bool) -> dict:
        share = 5000 if balanced else 4000
        return {
            "start": start, "end": start, "is_open": False,
            "per_period_ours": {"Alice": 5000},
            "per_day_allocations": [
                {"date": start, "employee": "Alice", "share_cents": share},
            ],
        }

    def test_out_of_scope_defect_does_not_raise(self):
        m = _load_module()
        periods = [self._period("2026-06-16", balanced=False),
                   self._period("2026-09-07", balanced=True)]
        m._assert_conservation(periods, {"2026-09-07"})  # must not raise

    def test_in_scope_defect_still_raises(self):
        m = _load_module()
        periods = [self._period("2026-09-07", balanced=False)]
        with self.assertRaises(RuntimeError):
            m._assert_conservation(periods, {"2026-09-07"})

    def test_unscoped_run_still_checks_everything(self):
        m = _load_module()
        periods = [self._period("2026-06-16", balanced=False)]
        with self.assertRaises(RuntimeError):
            m._assert_conservation(periods)


class TestBuildSoloHoursRows(unittest.TestCase):
    """Solo-shift premium row builder (Issue #309)."""

    CONFIG_KWARGS = dict(
        min_block_minutes=15,
        eligible_base_rate_cents=1525,
        premium_rate_cents=1625,
        effective_date="2026-09-07",
    )

    def _build(self, punches, wage_rates, aliases=None, remote=()):
        m = _load_module()
        from skills.bhaga_labor.solo_shift import SoloConfig, remote_day_key

        rows = m.build_solo_hours_rows(
            punches=punches,
            wage_rates=wage_rates,
            aliases=aliases or {},
            config=SoloConfig(
                **self.CONFIG_KWARGS,
                remote_days=frozenset(remote_day_key(d, e) for d, e in remote),
            ),
        )
        header, data = rows[0], rows[1:]
        return header, [dict(zip(header, r)) for r in data]

    def test_header_matches_migration_071_columns(self):
        header, _ = self._build([], [])
        self.assertEqual(header, [
            "date", "employee",
            "solo_minutes", "team_minutes", "total_minutes",
            "solo_hours", "team_hours", "total_hours",
            "base_rate_dollars", "eligible", "premium_cents",
            # Added by migration 072 (remote shifts are not floor coverage)
            "remote_minutes", "remote_hours",
        ])

    def test_a_remote_shift_frees_the_coworker_to_be_solo(self):
        punches = [
            {"date": "2026-09-10", "employee_name": "Solo, Sam",
             "in_time": "09:00", "out_time": "17:00"},
            {"date": "2026-09-10", "employee_name": "Remote, Rita",
             "in_time": "09:00", "out_time": "17:00"},
        ]
        rates = [{"employee_name": "Solo, Sam", "wage_rate_dollars": 15.25}]

        _, on_floor = self._build(punches, rates)
        self.assertEqual({r["employee"]: r["premium_cents"] for r in on_floor},
                         {"Solo, Sam": 0, "Remote, Rita": 0})

        _, rows = self._build(
            punches, rates, remote=[("2026-09-10", "Remote, Rita")]
        )
        by_name = {r["employee"]: r for r in rows}
        self.assertEqual(by_name["Solo, Sam"]["premium_cents"], 800)
        self.assertEqual(by_name["Solo, Sam"]["remote_minutes"], 0)
        # Rita keeps every minute; it is just not floor time.
        rita = by_name["Remote, Rita"]
        self.assertEqual(rita["total_minutes"], 480)
        self.assertEqual(rita["remote_minutes"], 480)
        self.assertEqual(rita["remote_hours"], 8.0)
        self.assertEqual(rita["solo_minutes"], 0)

    def test_empty_punches_yields_header_only(self):
        rows = self._build([], [])[1]
        self.assertEqual(rows, [])

    def test_eligible_employee_alone_earns_premium(self):
        _, rows = self._build(
            [{"date": "2026-09-10", "employee_name": "Solo, Sam",
              "in_time": "09:00", "out_time": "17:00"}],
            [{"employee_name": "Solo, Sam", "wage_rate_dollars": 15.25}],
        )
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["solo_minutes"], 480)
        self.assertEqual(row["team_minutes"], 0)
        self.assertEqual(row["solo_hours"], 8.0)
        self.assertTrue(row["eligible"])
        self.assertEqual(row["premium_cents"], 800)
        self.assertEqual(row["base_rate_dollars"], 15.25)

    def test_float_rate_compares_exactly_via_cents(self):
        """15.25 arriving as a string or a lossy float must still be eligible."""
        _, rows = self._build(
            [{"date": "2026-09-10", "employee_name": "Solo, Sam",
              "in_time": "09:00", "out_time": "17:00"}],
            [{"employee_name": "Solo, Sam", "wage_rate_dollars": "15.25"}],
        )
        self.assertTrue(rows[0]["eligible"])

    def test_manager_present_means_no_premium_for_either(self):
        _, rows = self._build(
            [
                {"date": "2026-09-10", "employee_name": "Hourly, Hank",
                 "in_time": "09:00", "out_time": "17:00"},
                {"date": "2026-09-10", "employee_name": "Krause, Lindsay",
                 "in_time": "09:00", "out_time": "17:00"},
            ],
            [
                {"employee_name": "Hourly, Hank", "wage_rate_dollars": 15.25},
                {"employee_name": "Krause, Lindsay", "wage_rate_dollars": 25.0},
            ],
        )
        self.assertEqual({r["premium_cents"] for r in rows}, {0})
        self.assertEqual({r["solo_minutes"] for r in rows}, {0})

    def test_superseded_day_keeps_minutes_but_earns_no_solo_premium(self):
        m = _load_module()
        from skills.bhaga_labor.solo_shift import SoloConfig

        rows = m.build_solo_hours_rows(
            punches=[{"date": "2026-12-24", "employee_name": "Solo, Sam",
                      "in_time": "09:00", "out_time": "17:00"}],
            wage_rates=[{"employee_name": "Solo, Sam", "wage_rate_dollars": 15.25}],
            aliases={},
            config=SoloConfig(**self.CONFIG_KWARGS),
            superseded=frozenset({("2026-12-24", "Solo, Sam")}),
        )
        row = dict(zip(rows[0], rows[1]))
        self.assertEqual(row["solo_minutes"], 480)
        self.assertFalse(row["eligible"])
        self.assertEqual(row["premium_cents"], 0)

    def test_missing_rate_leaves_base_rate_blank_and_no_premium(self):
        _, rows = self._build(
            [{"date": "2026-09-10", "employee_name": "New, Hire",
              "in_time": "09:00", "out_time": "17:00"}],
            [],
        )
        self.assertEqual(rows[0]["base_rate_dollars"], "")
        self.assertFalse(rows[0]["eligible"])
        self.assertEqual(rows[0]["premium_cents"], 0)

    def test_null_rate_row_is_skipped_not_treated_as_zero(self):
        _, rows = self._build(
            [{"date": "2026-09-10", "employee_name": "Salary, Sal",
              "in_time": "09:00", "out_time": "17:00"}],
            [{"employee_name": "Salary, Sal", "wage_rate_dollars": None}],
        )
        self.assertFalse(rows[0]["eligible"])

    def test_alias_spellings_collapse_to_one_row(self):
        aliases = {
            "Johnson, Dolce J": "Johnson, Dolce",
            "Johnson, Dolce": "Johnson, Dolce",
        }
        _, rows = self._build(
            [
                {"date": "2026-09-10", "employee_name": "Johnson, Dolce J",
                 "in_time": "09:00", "out_time": "12:00"},
                {"date": "2026-09-10", "employee_name": "Johnson, Dolce",
                 "in_time": "13:00", "out_time": "17:00"},
            ],
            [{"employee_name": "Johnson, Dolce J", "wage_rate_dollars": 15.25}],
            aliases=aliases,
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["employee"], "Johnson, Dolce")
        self.assertEqual(rows[0]["total_minutes"], 420)
        # The rate row spelled the long way must still resolve to this employee.
        self.assertTrue(rows[0]["eligible"])

    def test_reconciliation_invariant_holds_per_row(self):
        _, rows = self._build(
            [
                {"date": "2026-09-10", "employee_name": "A, One",
                 "in_time": "09:00", "out_time": "17:00"},
                {"date": "2026-09-10", "employee_name": "B, Two",
                 "in_time": "12:00", "out_time": "14:00"},
            ],
            [{"employee_name": "A, One", "wage_rate_dollars": 15.25}],
        )
        for row in rows:
            self.assertEqual(
                row["solo_minutes"] + row["team_minutes"], row["total_minutes"]
            )

    def test_rows_sorted_by_date(self):
        _, rows = self._build(
            [
                {"date": "2026-09-11", "employee_name": "A, One",
                 "in_time": "09:00", "out_time": "17:00"},
                {"date": "2026-09-10", "employee_name": "A, One",
                 "in_time": "09:00", "out_time": "17:00"},
            ],
            [],
        )
        self.assertEqual([r["date"] for r in rows], ["2026-09-10", "2026-09-11"])


class TestLoadSoloConfig(unittest.TestCase):
    """Tunables come from store_config, never from literals in code."""

    def test_store_config_values_win(self):
        m = _load_module()
        values = {
            "solo_shift_min_block_minutes": "30",
            "solo_shift_eligible_base_rate_dollars": "16.00",
            "solo_shift_premium_rate_dollars": "17.50",
            "solo_shift_effective_date": "2026-10-01",
        }
        with mock.patch(
            "core.store_config.get_config", side_effect=lambda s, k: values.get(k)
        ):
            config = m.load_solo_config("palmetto")
        self.assertEqual(config.min_block_minutes, 30)
        self.assertEqual(config.eligible_base_rate_cents, 1600)
        self.assertEqual(config.premium_rate_cents, 1750)
        self.assertEqual(config.effective_date, "2026-10-01")
        self.assertEqual(config.premium_delta_cents, 150)

    def test_missing_keys_fall_back_to_announced_policy(self):
        m = _load_module()
        with mock.patch("core.store_config.get_config", return_value=None):
            config = m.load_solo_config("palmetto")
        self.assertEqual(config.min_block_minutes, 15)
        self.assertEqual(config.eligible_base_rate_cents, 1525)
        self.assertEqual(config.premium_rate_cents, 1625)
        self.assertEqual(config.effective_date, "2026-09-07")
        self.assertEqual(config.premium_delta_cents, 100)

    def test_defaults_cover_every_key_the_loader_reads(self):
        m = _load_module()
        self.assertEqual(
            set(m._SOLO_CONFIG_DEFAULTS),
            {
                "solo_shift_min_block_minutes",
                "solo_shift_eligible_base_rate_dollars",
                "solo_shift_premium_rate_dollars",
                "solo_shift_effective_date",
                "solo_shift_remote_days",
                "solo_shift_end_date",
            },
        )

    def test_end_date_defaults_open_ended_and_reads_config(self):
        m = _load_module()
        with mock.patch("core.store_config.get_config", return_value=None):
            self.assertEqual(m.load_solo_config("palmetto").end_date, "")
        values = {"solo_shift_end_date": " 2027-01-04 "}
        with mock.patch(
            "core.store_config.get_config", side_effect=lambda s, k: values.get(k)
        ):
            self.assertEqual(m.load_solo_config("palmetto").end_date, "2027-01-04")

    def test_remote_days_reach_the_config(self):
        m = _load_module()
        values = {
            "solo_shift_remote_days":
                '[{"date": "2026-09-07", "employee": "Krause, Lindsay"}]',
        }
        with mock.patch(
            "core.store_config.get_config", side_effect=lambda s, k: values.get(k)
        ):
            config = m.load_solo_config("palmetto")
        self.assertTrue(config.is_remote("2026-09-07", "Krause, Lindsay"))
        self.assertFalse(config.is_remote("2026-09-08", "Krause, Lindsay"))


class TestParseRemoteDays(unittest.TestCase):
    """Remote-shift annotations are hand-edited config, so parsing is forgiving.

    A typo must never take the nightly materialize down — it degrades to
    "everyone was on the floor", which is the pre-migration-072 behaviour.
    """

    def _parse(self, raw):
        return _load_module().parse_remote_days(raw)

    def test_a_well_formed_list_parses(self):
        from skills.bhaga_labor.solo_shift import remote_day_key

        keys = self._parse(
            '[{"date": "2026-09-07", "employee": "Krause, Lindsay"},'
            ' {"date": "2026-09-23", "employee": "Krause, Lindsay"}]'
        )
        self.assertEqual(keys, frozenset({
            remote_day_key("2026-09-07", "Krause, Lindsay"),
            remote_day_key("2026-09-23", "Krause, Lindsay"),
        }))

    def test_absent_or_empty_means_nobody_is_remote(self):
        for raw in (None, "", "   ", "[]"):
            self.assertEqual(self._parse(raw), frozenset(), repr(raw))

    def test_malformed_json_degrades_instead_of_raising(self):
        self.assertEqual(self._parse('[{"date": "2026-09-07",'), frozenset())
        self.assertEqual(self._parse("not json at all"), frozenset())

    def test_a_non_list_payload_is_ignored(self):
        self.assertEqual(
            self._parse('{"date": "2026-09-07", "employee": "A, B"}'), frozenset()
        )

    def test_incomplete_entries_are_dropped_not_guessed(self):
        keys = self._parse(
            '[{"date": "2026-09-07"},'
            ' {"employee": "A, B"},'
            ' "a bare string",'
            ' {"date": "2026-09-07", "employee": "Good, One"}]'
        )
        self.assertEqual(len(keys), 1)


class TestBuildPremiumPayRows(unittest.TestCase):
    """Premium pay windows (Issue #642) at the materialize boundary."""

    PUNCHES = [
        {"date": "2026-12-24", "employee_name": "Base, Bea",
         "in_time": "09:00", "out_time": "15:00"},
        {"date": "2026-12-24", "employee_name": "Senior, Sue",
         "in_time": "09:00", "out_time": "10:00"},
        {"date": "2026-12-23", "employee_name": "Base, Bea",
         "in_time": "09:00", "out_time": "15:00"},
    ]
    RATES = [
        {"employee_name": "Base, Bea", "wage_rate_dollars": 15.25},
        {"employee_name": "Senior, Sue", "wage_rate_dollars": 18.00},
        {"employee_name": "Boss, Bo", "wage_rate_dollars": 10.0, "is_salaried": True},
    ]

    def _build(self, rules, punches=None):
        m = _load_module()
        from skills.bhaga_labor.solo_shift import SoloConfig

        rows, superseded = m.build_premium_pay_rows(
            punches=punches or self.PUNCHES,
            wage_rates=self.RATES,
            aliases={},
            config=SoloConfig(**TestBuildSoloHoursRows.CONFIG_KWARGS),
            rules=rules,
        )
        return [dict(zip(rows[0], r)) for r in rows[1:]], superseded

    def _rule(self, rate_cents=1825):
        from skills.bhaga_labor.premium_pay import PremiumRule
        return PremiumRule("r1", "Holiday 2026", "2026-12-24", "2026-12-25", rate_cents)

    def test_header_matches_migration_109_columns(self):
        m = _load_module()
        from skills.bhaga_labor.solo_shift import SoloConfig

        rows, _ = m.build_premium_pay_rows(
            punches=[], wage_rates=[], aliases={},
            config=SoloConfig(**TestBuildSoloHoursRows.CONFIG_KWARGS), rules=[],
        )
        self.assertEqual(rows[0], [
            "date", "employee", "rule_id", "label",
            "base_rate_cents", "rate_cents", "minutes", "hours", "premium_cents",
        ])

    def test_no_rules_means_no_rows(self):
        rows, superseded = self._build([])
        self.assertEqual(rows, [])
        self.assertEqual(superseded, frozenset())

    def test_rule_date_rows_only_and_floor_semantics(self):
        rows, superseded = self._build([self._rule()])
        by = {r["employee"]: r for r in rows}
        self.assertEqual(set(by), {"Base, Bea", "Senior, Sue"})
        self.assertEqual({r["date"] for r in rows}, {"2026-12-24"})
        self.assertEqual(by["Base, Bea"]["premium_cents"], 1800)  # 6h x $3.00
        self.assertEqual(by["Senior, Sue"]["premium_cents"], 25)  # 1h x $0.25
        # Bea was alone 10:00-15:00: that solo day is superseded by the rule.
        self.assertIn(("2026-12-24", "Base, Bea"), superseded)

    def test_salaried_never_paid(self):
        punches = [{"date": "2026-12-24", "employee_name": "Boss, Bo",
                    "in_time": "09:00", "out_time": "10:00"}]
        rows, _ = self._build([self._rule()], punches=punches)
        self.assertEqual(rows, [])

    def test_premium_pay_is_a_scope_cleared_per_employee_table(self):
        m = _load_module()
        self.assertEqual(m._MERGE_KEYS["model_premium_pay_daily"], ["date", "employee"])
        self.assertEqual(m._SCOPE_CLEAR_COL["model_premium_pay_daily"], "date")


class TestPremiumPayEviction(unittest.TestCase):
    """A deleted or narrowed rule must not leave premium rows behind."""

    T = "`p.d.model_premium_pay_daily`"

    def test_full_rebuild_with_no_rows_clears_the_table(self):
        m = _load_module()
        self.assertEqual(
            m.premium_pay_eviction_sql(self.T, set(), None),
            f"DELETE FROM {self.T} WHERE TRUE",
        )

    def test_full_rebuild_keeps_dates_still_paid(self):
        m = _load_module()
        sql = m.premium_pay_eviction_sql(self.T, {"2026-12-24"}, None)
        self.assertEqual(sql, f"DELETE FROM {self.T} WHERE date NOT IN (DATE '2026-12-24')")

    def test_scoped_run_only_touches_its_dates(self):
        m = _load_module()
        sql = m.premium_pay_eviction_sql(self.T, {"2026-12-24"}, {"2026-12-24", "2026-12-25"})
        self.assertIn("date IN (DATE '2026-12-24', DATE '2026-12-25')", sql)
        self.assertIn("date NOT IN (DATE '2026-12-24')", sql)

    def test_empty_scope_deletes_nothing(self):
        m = _load_module()
        self.assertIsNone(m.premium_pay_eviction_sql(self.T, set(), set()))

    def test_non_date_is_rejected(self):
        m = _load_module()
        with self.assertRaises(ValueError):
            m.premium_pay_eviction_sql(self.T, {"2026-12-24' OR '1'='1"}, None)


if __name__ == "__main__":
    unittest.main()
