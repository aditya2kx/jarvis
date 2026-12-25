"""Structural tests for core/migrations/109_premium_pay_rules.sql (Issue #642)."""
from __future__ import annotations

import pathlib
import re
import unittest

from core.datastore import _split_statements

_MIGRATION = (
    pathlib.Path(__file__).parent / "migrations" / "109_premium_pay_rules.sql"
).read_text()
_SQL = "\n".join(
    line for line in _MIGRATION.splitlines() if not line.strip().startswith("--")
)


def _statement(kind: str, name: str) -> str:
    pattern = re.compile(rf"{kind} `[^`]*\.{re.escape(name)}`")
    matches = [s for s in _split_statements(_SQL) if pattern.search(s)]
    assert len(matches) == 1, f"expected exactly one {kind} for {name}"
    return matches[0]


class TestRulesAreVersioned(unittest.TestCase):
    def test_rules_table_is_rerunnable_and_money_is_cents(self):
        table = _statement("CREATE TABLE IF NOT EXISTS", "premium_pay_rules")
        self.assertIn("rate_cents INT64 NOT NULL", table)
        self.assertIn("deleted BOOL", table)

    def test_current_view_takes_latest_version_and_drops_deleted(self):
        view = _statement("CREATE OR REPLACE VIEW", "vw_premium_pay_rules_current")
        self.assertIn("PARTITION BY store, rule_id ORDER BY created_at DESC", view)
        self.assertIn("NOT IFNULL(deleted, FALSE)", view)


class TestModelAndPeriodView(unittest.TestCase):
    def test_daily_table_is_partitioned_and_in_cents(self):
        table = _statement("CREATE TABLE IF NOT EXISTS", "model_premium_pay_daily")
        self.assertIn("premium_cents INT64", table)
        self.assertIn("PARTITION BY date", table)
        # load_model_rows stamps this column on every model row (materialize_model_bq._coerce).
        self.assertIn("materialized_at_utc TIMESTAMP", table)

    def test_period_view_is_one_row_per_rate_line(self):
        view = _statement("CREATE OR REPLACE VIEW", "vw_premium_pay_period")
        self.assertIn("GROUP BY period_start, employee, rate_cents", view)

    def test_period_view_bounds_by_start_only(self):
        view = _statement("CREATE OR REPLACE VIEW", "vw_premium_pay_period")
        self.assertNotIn("BETWEEN", view.upper())
        self.assertIn("st.ps <= p.date", view)


class TestSoloPeriodViewCarriesPremiumSolo(unittest.TestCase):
    def test_premium_solo_counts_only_eligible_days(self):
        view = _statement("CREATE OR REPLACE VIEW", "vw_solo_hours_period")
        self.assertIn("SUM(IF(eligible, solo_minutes, 0))", view)
        self.assertIn("AS premium_solo_hours", view)

    def test_solo_hours_still_means_worked_alone(self):
        view = _statement("CREATE OR REPLACE VIEW", "vw_solo_hours_period")
        self.assertIn("ROUND(SUM(solo_minutes) / 60.0, 2)               AS solo_hours", view)
        self.assertNotIn("BETWEEN", view.upper())


if __name__ == "__main__":
    unittest.main()
