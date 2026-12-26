"""Tests for premium pay windows (Issue #642).

One named test per agreed jam decision (D2 floor, D3 highest-wins, D4 overlap) so
the PR evidence can cite scenarios rather than "all green".
"""

from __future__ import annotations

import unittest

from skills.bhaga_labor.premium_pay import (
    PremiumRule,
    attribute_premium,
    rule_for,
    supersede_solo,
)
from skills.bhaga_labor.solo_shift import SoloConfig, SoloDay, attribute_day, parse_hhmm

HOLIDAY = PremiumRule("r-holiday", "Holiday 2026", "2026-12-24", "2026-12-25", 1825)
SOLO_RATE = 1625
SOLO = SoloConfig(
    min_block_minutes=15,
    eligible_base_rate_cents=1525,
    premium_rate_cents=SOLO_RATE,
    effective_date="2026-09-07",
)


def day(employee: str, total: int, *, solo: int = 0, eligible: bool = False,
        date: str = "2026-12-24") -> SoloDay:
    return SoloDay(date, employee, solo, total - solo, total, eligible,
                   round(solo * 100 / 60) if eligible else 0)


def run(days, rates, rules=(HOLIDAY,), **kw):
    return attribute_premium(days, rates, list(rules), solo_rate_cents=SOLO_RATE, **kw)


class FloorTests(unittest.TestCase):
    def test_base_staff_paid_rule_rate_for_every_hour(self):
        rows, _ = run([day("Balan", 443)], {"Balan": 1525})
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].minutes, 443)
        # 443 min x $3.00/h = $22.15
        self.assertEqual(rows[0].premium_cents, 2215)

    def test_staff_just_below_rule_get_the_difference(self):
        rows, _ = run([day("Huynh", 60)], {"Huynh": 1800})
        self.assertEqual(rows[0].premium_cents, 25)

    def test_staff_at_or_above_rule_unchanged(self):
        rows, _ = run([day("Denton", 300), day("Even", 300)], {"Denton": 2400, "Even": 1825})
        self.assertEqual(rows, [])

    def test_salaried_never_paid_premium(self):
        rows, _ = run([day("Krause", 300)], {"Krause": 1500}, salaried=frozenset({"Krause"}))
        self.assertEqual(rows, [])

    def test_unknown_base_rate_gets_no_row(self):
        rows, _ = run([day("Nobody", 300)], {})
        self.assertEqual(rows, [])

    def test_date_outside_rule_pays_nothing(self):
        rows, _ = run([day("Balan", 300, date="2026-12-23"),
                       day("Balan", 300, date="2026-12-26")], {"Balan": 1525})
        self.assertEqual(rows, [])

    def test_end_date_is_inclusive(self):
        rows, _ = run([day("Balan", 60, date="2026-12-25")], {"Balan": 1525})
        self.assertEqual(len(rows), 1)


class HighestWinsTests(unittest.TestCase):
    def test_solo_on_rule_date_moves_whole_day_to_rule_rate(self):
        rows, sup = run([day("Williams", 361, solo=97, eligible=True)], {"Williams": 1525})
        self.assertEqual(rows[0].minutes, 361)
        self.assertEqual(sup, frozenset({("2026-12-24", "Williams")}))

    def test_superseded_solo_keeps_minutes_but_no_premium(self):
        d = day("Williams", 361, solo=97, eligible=True)
        (out,) = supersede_solo([d], frozenset({("2026-12-24", "Williams")}))
        self.assertFalse(out.eligible)
        self.assertEqual(out.premium_cents, 0)
        self.assertEqual(out.solo_minutes + out.team_minutes, out.total_minutes)

    def test_rule_below_solo_rate_lifts_team_minutes_only(self):
        low = PremiumRule("r-low", "Low", "2026-12-24", "2026-12-24", 1575)
        rows, sup = run([day("Williams", 300, solo=120, eligible=True)],
                        {"Williams": 1525}, rules=[low])
        self.assertEqual(rows[0].minutes, 180)
        self.assertEqual(sup, frozenset())

    def test_ineligible_solo_is_not_superseded(self):
        rows, sup = run([day("Huynh", 120, solo=60, eligible=False)], {"Huynh": 1800})
        self.assertEqual(rows[0].minutes, 120)
        self.assertEqual(sup, frozenset())


class OverlapTests(unittest.TestCase):
    def test_highest_rate_rule_applies(self):
        higher = PremiumRule("r-hi", "Christmas", "2026-12-25", "2026-12-25", 2000)
        self.assertEqual(rule_for("2026-12-25", [HOLIDAY, higher]), higher)
        self.assertEqual(rule_for("2026-12-24", [HOLIDAY, higher]), HOLIDAY)
        self.assertIsNone(rule_for("2026-12-26", [HOLIDAY, higher]))


class ProdBaselineTests(unittest.TestCase):
    """Austin 2026-12-24 punches from prod (read 2026-12-25): $40.62 uplift."""

    def test_austin_christmas_eve(self):
        hm = parse_hhmm
        intervals = {
            "Balan, Danielle": [(hm("11:37"), hm("19:00"))],
            "Huynh, Hillary": [(hm("09:00"), hm("10:00"))],
            "Johnson, Dolce": [(hm("09:00"), hm("09:40"))],
            "Williams, Kiara": [(hm("08:50"), hm("14:51"))],
        }
        rates = {"Balan, Danielle": 1525, "Huynh, Hillary": 1800,
                 "Johnson, Dolce": 1800, "Williams, Kiara": 1525}
        solo_days = attribute_day("2026-12-24", intervals, rates, SOLO)
        rows, sup = run(solo_days, rates)
        self.assertEqual(sum(r.premium_cents for r in rows), 4062)
        after = supersede_solo(solo_days, sup)
        self.assertEqual(sum(d.premium_cents for d in after), 0)


if __name__ == "__main__":
    unittest.main()
