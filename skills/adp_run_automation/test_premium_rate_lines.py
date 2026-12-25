"""Premium pay rule rate lines in the ADP draft (Issue #642).

A premium pay rule ("anyone working 12-24 earns $18.25") is keyed as its own
rate line next to base and solo. These tests drive the real rate-line passes
against a stateful fake Enter-payroll grid, so a solo pass and a rule pass have
to leave each other's lines alone and re-sum to the imported timecard.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from skills.adp_run_automation.payroll_draft_backend import (
    PayrollPacketRow,
    _apply_solo_rate2,
    _fold_back_unowed_rate2,
    classify_rate2_state,
    expected_gross_dollars,
    packet_from_view_rows,
    rate_line_passes,
    solo_premium_keying_lines,
    split_foreign_lines,
    stale_line_rates,
)

MOD = "skills.adp_run_automation.payroll_draft_backend"
NAME = "Balan, Ana"
BASE, SOLO, HOLIDAY = 15.25, 16.25, 18.25


def _view_row(**over) -> dict:
    row = {
        "employee": NAME,
        "labor_type": "Part-time",
        "hours_worked": 40.0,
        "ot_hours": 0,
        "wage_rate_dollars": BASE,
        "tips_allocated": 0,
        "review_bonus": 0,
        "recognition_bonus": 0,
        "perks": 0,
        "solo_hours": 6.0,
        "solo_eligible": True,
        "premium_lines": {HOLIDAY: 7.38},
    }
    row.update(over)
    return row


def _packet(**over) -> list[PayrollPacketRow]:
    return packet_from_view_rows([_view_row(**over)])


class TestPacketRuleLines(unittest.TestCase):
    def test_rule_lines_come_from_the_view(self):
        (row,) = _packet()
        self.assertEqual(row.solo_premium_hours, 6.0)
        self.assertEqual(row.rule_lines, {HOLIDAY: 7.38})

    def test_rule_lines_are_clamped_to_hours_left_after_solo(self):
        (row,) = _packet(hours_worked=10.0, premium_lines={HOLIDAY: 7.38})
        self.assertEqual(row.rule_lines, {HOLIDAY: 4.0})

    def test_a_rate_at_or_below_base_is_not_a_line(self):
        (row,) = _packet(wage_rate_dollars=19.0, solo_eligible=False)
        self.assertEqual(row.rule_lines, {})

    def test_no_rules_leaves_the_packet_as_before(self):
        (row,) = _packet(premium_lines=None)
        self.assertEqual(row.rule_lines, {})


class TestRateLinePasses(unittest.TestCase):
    def test_solo_first_then_rule_rates(self):
        passes = rate_line_passes(_packet(), solo_rate=SOLO)
        self.assertEqual(passes, [(SOLO, {NAME: 6.0}), (HOLIDAY, {NAME: 7.38})])

    def test_a_rule_at_the_solo_rate_shares_the_solo_line(self):
        passes = rate_line_passes(_packet(premium_lines={SOLO: 2.0}), solo_rate=SOLO)
        self.assertEqual(passes, [(SOLO, {NAME: 8.0})])

    def test_no_premium_means_no_passes(self):
        self.assertEqual(
            rate_line_passes(_packet(solo_eligible=False, premium_lines=None), solo_rate=SOLO),
            [],
        )


class TestExpectedGross(unittest.TestCase):
    def test_gross_adds_solo_and_rule_uplift(self):
        (row,) = _packet()
        base = 40 * BASE
        # 6h x $1.00 solo + 7.38h x $3.00 holiday
        self.assertAlmostEqual(
            expected_gross_dollars(row, premium_rate=SOLO), base + 6.0 + 22.14, places=2
        )

    def test_rate_lines_off_expects_base_only(self):
        (row,) = _packet()
        self.assertAlmostEqual(expected_gross_dollars(row, premium_rate=0.0), 40 * BASE)

    def test_keying_handoff_lists_every_line(self):
        self.assertEqual(
            solo_premium_keying_lines(_packet()),
            [f"{NAME}: rate-1 26.62h, rate-2 6.0h, $18.25 7.38h"],
        )


def _r(idx: str, reg: float, rate: float) -> dict:
    return {"row_index": idx, "reg": reg, "ot": 0.0, "rate": rate}


class TestClassifyWithForeignLines(unittest.TestCase):
    """The solo pass's view of a grid that already has a holiday line."""

    def _plan(self, rows, *, solo=6.0, full=40.0, foreign_rates=frozenset({HOLIDAY})):
        own, foreign = split_foreign_lines(rows, foreign_rates)
        return classify_rate2_state(
            own,
            solo_hours=solo,
            want_total=round(full - foreign, 2),
            premium_rate=SOLO,
            full_total=full if foreign else None,
        )

    def test_fresh_grid_splits(self):
        self.assertEqual(self._plan([_r("4", 40.0, BASE)]).verdict, "split")

    def test_three_correct_lines_are_already_split(self):
        rows = [_r("4", 26.62, BASE), _r("5", 6.0, SOLO), _r("6", 7.38, HOLIDAY)]
        self.assertEqual(self._plan(rows).verdict, "already_split")

    def test_reimported_base_with_both_lines_is_repaired_to_the_remainder(self):
        rows = [_r("4", 40.0, BASE), _r("5", 6.0, SOLO), _r("6", 7.38, HOLIDAY)]
        plan = self._plan(rows)
        self.assertEqual(plan.verdict, "repair")
        self.assertEqual(plan.base_hours, 32.62)
        self.assertEqual(plan.reuse_index, "5")

    def test_reimported_base_next_to_only_the_holiday_line_is_split(self):
        rows = [_r("4", 40.0, BASE), _r("6", 7.38, HOLIDAY)]
        plan = self._plan(rows)
        self.assertEqual(plan.verdict, "split")
        self.assertEqual(plan.base_hours, 32.62)

    def test_unexplained_total_is_still_suspect(self):
        rows = [_r("4", 35.0, BASE), _r("6", 7.38, HOLIDAY)]
        self.assertEqual(self._plan(rows).verdict, "suspect")

    def test_no_foreign_lines_keeps_legacy_behaviour(self):
        rows = [_r("4", 40.0, BASE), _r("5", 6.0, SOLO)]
        plan = self._plan(rows, foreign_rates=frozenset())
        self.assertEqual(plan.verdict, "repair")
        self.assertEqual(plan.base_hours, 40.0)


class FakeGrid:
    """Enter payroll for one employee: rows with Regular hours and a rate."""

    def __init__(self, rows: list[dict]):
        self.rows = [dict(r, employee=NAME, page_no=0) for r in rows]
        self._next = 100

    # --- the grid helpers the passes call -------------------------------
    def detail(self, _page):
        return {NAME: {"rows": [dict(r) for r in self.rows]}}

    def employee_rows(self, _page, employee):
        return [dict(r) for r in self.rows if r["employee"] == employee]

    def all_rows(self, _page):
        return list(self.rows)

    def add_row(self, page, label, *, test_id="", row_index=""):
        at = next(i for i, r in enumerate(self.rows) if r["row_index"] == row_index)
        self._next += 1
        self.rows.insert(
            at + 1,
            {"employee": NAME, "row_index": str(self._next), "reg": 0.0, "ot": 0.0,
             "rate": BASE, "page_no": 0},
        )
        return True

    def pick_rate(self, page, *, employee, row_index, rate_dollars):
        self._row(row_index)["rate"] = rate_dollars
        return True

    def fill(self, page, *, employee, amount, row_index, attempts=3):
        self._row(row_index)["reg"] = amount
        return True

    def _row(self, idx):
        return next(r for r in self.rows if r["row_index"] == str(idx))

    def lines(self) -> dict[float, float]:
        out: dict[float, float] = {}
        for r in self.rows:
            if r["reg"]:
                out[r["rate"]] = round(out.get(r["rate"], 0.0) + r["reg"], 2)
        return out

    def patches(self):
        return patch.multiple(
            MOD,
            _paginate_timecard_detail=self.detail,
            _employee_rows=self.employee_rows,
            _employee_rows_all_pages=self.employee_rows,
            _employee_line_count=lambda p, employee: len(self.employee_rows(p, employee)),
            _ag_grid_rows=self.all_rows,
            _open_row_action_menu=lambda p, *, row_index: True,
            _click_menu_item=self.add_row,
            _select_rate_checked=self.pick_rate,
            _fill_checked=self.fill,
            _grid_goto_page=lambda p, n: True,
            _dismiss_adp_error_dialog=lambda p: False,
        )


class _Page:
    keyboard = type("_Keyboard", (), {"press": lambda self, key: None})()

    def wait_for_timeout(self, _ms):
        return None

    def locator(self, _sel):
        class _L:
            first = None

            def __getattr__(self, _n):
                raise RuntimeError("no pagination in this fixture")

        return _L()


def _run_passes(grid: FakeGrid, packet: list[PayrollPacketRow]) -> list[dict]:
    passes = rate_line_passes(packet, solo_rate=SOLO)
    rates = [rate for rate, _h in passes]
    out = []
    with grid.patches():
        for rate, owed in passes:
            out.append(_apply_solo_rate2(
                _Page(), packet, premium_rate=rate, hours=owed,
                foreign_rates=frozenset(r for r in rates if r != rate),
            ))
    return out


class TestRateLinePassesOnAGrid(unittest.TestCase):
    def test_fresh_draft_gets_three_lines_that_resum_to_the_timecard(self):
        grid = FakeGrid([_r("4", 40.0, BASE)])
        results = _run_passes(grid, _packet())
        self.assertTrue(all(not r["failed"] for r in results), results)
        self.assertEqual(grid.lines(), {BASE: 26.62, SOLO: 6.0, HOLIDAY: 7.38})

    def test_rerun_on_a_keyed_draft_changes_nothing(self):
        grid = FakeGrid([_r("4", 26.62, BASE), _r("5", 6.0, SOLO), _r("6", 7.38, HOLIDAY)])
        results = _run_passes(grid, _packet())
        self.assertTrue(all(not r["failed"] for r in results), results)
        self.assertEqual(len(grid.rows), 3)
        self.assertEqual(grid.lines(), {BASE: 26.62, SOLO: 6.0, HOLIDAY: 7.38})

    def test_reimport_restoring_the_base_row_is_repaired(self):
        grid = FakeGrid([_r("4", 40.0, BASE), _r("5", 6.0, SOLO), _r("6", 7.38, HOLIDAY)])
        results = _run_passes(grid, _packet())
        self.assertTrue(all(not r["failed"] for r in results), results)
        self.assertEqual(len(grid.rows), 3)
        self.assertEqual(grid.lines(), {BASE: 26.62, SOLO: 6.0, HOLIDAY: 7.38})

    def test_holiday_only_employee_gets_two_lines(self):
        grid = FakeGrid([_r("4", 8.0, BASE)])
        packet = _packet(hours_worked=8.0, solo_eligible=False, premium_lines={HOLIDAY: 7.38})
        results = _run_passes(grid, packet)
        self.assertTrue(all(not r["failed"] for r in results), results)
        self.assertEqual(grid.lines(), {BASE: 0.62, HOLIDAY: 7.38})

    def test_a_deleted_rule_line_is_folded_back(self):
        grid = FakeGrid([_r("4", 40.0, BASE), _r("6", 7.38, HOLIDAY)])
        packet = _packet(solo_eligible=False, premium_lines=None)
        with grid.patches():
            out = _fold_back_unowed_rate2(
                _Page(), packet, premium_rate=HOLIDAY,
                on_rate2_line={NAME: 7.38}, hours={},
                foreign_rates=frozenset({SOLO}),
            )
        self.assertEqual(out["failed"], [])
        self.assertEqual(grid.lines(), {BASE: 40.0})


def _run_like_the_draft(grid: FakeGrid, packet: list[PayrollPacketRow]) -> tuple[dict, list[dict]]:
    """Fold-back over every known and stale rate, then the apply passes (run_live_preview order)."""
    passes = rate_line_passes(packet, solo_rate=SOLO)
    rates = [rate for rate, _h in passes]
    if SOLO not in rates:
        rates.insert(0, SOLO)
    rates += stale_line_rates(grid.detail(None), packet, known=set(rates))
    owed_at = dict(passes)
    folded = {"folded": [], "failed": []}
    applied: list[dict] = []
    with grid.patches():
        on_line = {NAME: sum(r["reg"] for r in grid.rows[1:])}
        for rate in rates:
            res = _fold_back_unowed_rate2(
                _Page(), packet, premium_rate=rate, on_rate2_line=on_line,
                hours=owed_at.get(rate, {}), foreign_rates=frozenset(r for r in rates if r != rate),
            )
            folded["folded"] += res["folded"]
            folded["failed"] += res["failed"]
        not_folded = {f.split(": ", 1)[0] for f in folded["failed"]}
        for rate, owed in passes:
            applied.append(_apply_solo_rate2(
                _Page(), packet, premium_rate=rate, hours=owed, skip=not_folded,
                foreign_rates=frozenset(r for r in rates if r != rate),
            ))
    return folded, applied


class TestARuleWhoseRateChanged(unittest.TestCase):
    """The operator edits $18.25 to $19.00 after a draft keyed the $18.25 line."""

    def test_stale_rate_is_named(self):
        grid = FakeGrid([_r("4", 32.62, BASE), _r("6", 7.38, HOLIDAY)])
        packet = _packet(solo_eligible=False, premium_lines={19.0: 7.38})
        self.assertEqual(stale_line_rates(grid.detail(None), packet, known={SOLO, 19.0}), [HOLIDAY])

    def test_a_failed_pick_at_base_is_not_stale(self):
        grid = FakeGrid([_r("4", 32.62, BASE), _r("6", 7.38, BASE)])
        self.assertEqual(stale_line_rates(grid.detail(None), _packet(), known={SOLO}), [])

    def test_old_line_is_emptied_and_the_new_rate_keyed(self):
        grid = FakeGrid([_r("4", 32.62, BASE), _r("6", 7.38, HOLIDAY)])
        packet = _packet(solo_eligible=False, premium_lines={19.0: 7.38})
        folded, applied = _run_like_the_draft(grid, packet)
        self.assertEqual(folded["failed"], [])
        self.assertTrue(all(not r["failed"] for r in applied), applied)
        self.assertEqual(grid.lines(), {BASE: 32.62, 19.0: 7.38})

    def test_after_reimport_with_solo_too(self):
        grid = FakeGrid([_r("4", 40.0, BASE), _r("5", 6.0, SOLO), _r("6", 7.38, HOLIDAY)])
        packet = _packet(premium_lines={19.0: 7.38})
        folded, applied = _run_like_the_draft(grid, packet)
        self.assertEqual(folded["failed"], [])
        self.assertTrue(all(not r["failed"] for r in applied), applied)
        self.assertEqual(grid.lines(), {BASE: 26.62, SOLO: 6.0, 19.0: 7.38})


class TestAFailedFoldBackStopsTheOtherPasses(unittest.TestCase):
    def test_employee_is_skipped_not_stacked(self):
        # Base disagrees with every explanation, so the stale line cannot be emptied.
        grid = FakeGrid([_r("4", 30.0, BASE), _r("6", 7.38, HOLIDAY)])
        packet = _packet(solo_eligible=False, premium_lines={19.0: 7.38})
        folded, applied = _run_like_the_draft(grid, packet)
        self.assertEqual(len(folded["failed"]), 1)
        self.assertEqual(grid.lines(), {BASE: 30.0, HOLIDAY: 7.38})
        self.assertIn("hours_disagree_not_a_split", applied[0]["failed"][0])


if __name__ == "__main__":
    unittest.main()
