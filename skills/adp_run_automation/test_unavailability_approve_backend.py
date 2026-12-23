"""Approve-card matching (Issue #337) — card text mirrors the 2026-09-27 ADP spike."""
from __future__ import annotations

import datetime
import unittest
from unittest import mock

from skills.adp_run_automation import unavailability_approve_backend as ab

ON = datetime.date(2026, 9, 27)
SAT = """AB
Doe, Alex
Sat, Oct 3,
6:00 AM - 10:00 AM
4.00 HRS
Repeats
Every Saturday until Nov 1, 2026
Request expires
 Oct 2, 2026 9:00 PM
 APPROVE
 REJECT"""
SUN = """Unavailability update
AB
Doe, Alex
Sun, Oct 4,
12:00 AM - 12:00 AM
24.00 HRS
 APPROVE
 REJECT"""


def target(first_date, from_time=None, to_time=None, name="Doe,  Alex"):
    return {"raw_employee_name": name, "first_date": first_date, "from_time": from_time, "to_time": to_time}


class TestMatchCard(unittest.TestCase):
    cards = [{"index": 0, "text": SAT}, {"index": 1, "text": SUN}]

    def test_matches_window_card_without_header(self):
        self.assertEqual(ab.match_card(self.cards, target("2026-10-03", "06:00", "10:00"), scraped_on=ON), 0)

    def test_matches_all_day_card(self):
        self.assertEqual(ab.match_card(self.cards, target("2026-10-04"), scraped_on=ON), 1)

    def test_no_match_never_guesses(self):
        with self.assertRaisesRegex(ab.ApproveError, "no pending ADP card"):
            ab.match_card(self.cards, target("2026-10-03", "07:00", "10:00"), scraped_on=ON)

    def test_duplicate_cards_are_ambiguous(self):
        dup = self.cards + [{"index": 2, "text": SUN}]
        with self.assertRaisesRegex(ab.ApproveError, "ambiguous"):
            ab.match_card(dup, target("2026-10-04"), scraped_on=ON)


class TestDecide(unittest.TestCase):
    """Which button is pressed, with the pane and its buttons faked."""

    def setUp(self):
        self.cards = [{"index": 0, "text": SAT}, {"index": 1, "text": SUN}]
        self.clicked = []
        self.goes_away = True
        self.has_button = True
        self.frame = mock.MagicMock()
        self.frame.evaluate.side_effect = lambda _js: list(self.cards)
        self.frame.locator.side_effect = self._locator
        opened = mock.patch("skills.adp_run_automation.runner._open_unavailability_requests",
                            return_value=(None, "", "Unavailability"))
        opened.start()
        self.addCleanup(opened.stop)
        today = mock.patch.object(ab, "dt", mock.Mock(date=mock.Mock(today=lambda: ON)))
        today.start()
        self.addCleanup(today.stop)

    def _locator(self, selector):
        loc = mock.MagicMock()
        if not selector.startswith("[data-jarvis-") or selector == "[data-jarvis-approve]":
            loc.filter.return_value.filter.return_value.count.return_value = 0
            return loc

        def click(**_kw):
            self.clicked.append(selector)
            if self.goes_away:
                self.cards.pop()
        loc.count.return_value = int(self.has_button)
        loc.first.click.side_effect = click
        return loc

    def test_deny_presses_the_matching_cards_reject(self):
        ab.decide(mock.MagicMock(), self.frame, target("2026-10-04"), reject=True)
        self.assertEqual(self.clicked, ["[data-jarvis-reject='1']"])

    def test_approve_presses_the_matching_cards_approve(self):
        ab.approve(mock.MagicMock(), self.frame, target("2026-10-04"))
        self.assertEqual(self.clicked, ["[data-jarvis-approve='1']"])

    def test_dry_run_presses_nothing(self):
        ab.decide(mock.MagicMock(), self.frame, target("2026-10-04"), reject=True, dry_run=True)
        self.assertEqual(self.clicked, [])

    def test_a_card_without_reject_is_left_alone(self):
        self.has_button = False
        with self.assertRaisesRegex(ab.ApproveError, "no REJECT button"):
            ab.decide(mock.MagicMock(), self.frame, target("2026-10-04"), reject=True)
        self.assertEqual(self.clicked, [])

    def test_a_card_that_stays_is_unconfirmed_and_pressed_once(self):
        self.goes_away = False
        with self.assertRaises(ab.UnconfirmedApprove):
            ab.decide(mock.MagicMock(), self.frame, target("2026-10-04"), reject=True)
        self.assertEqual(len(self.clicked), 1)


if __name__ == "__main__":
    unittest.main()
