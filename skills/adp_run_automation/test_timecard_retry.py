"""ADP sometimes serves an error in place of the Timecard report; one bad load must not cost a night's punches."""
from __future__ import annotations

import datetime
import pathlib
import unittest
from unittest import mock

from skills.adp_run_automation import runner as r

DAY = datetime.date(2026, 12, 22)
HOME = "https://runpayrollmain.adp.com/@t-1/v2/"
TERMINATED = "Error: Error: Request has been terminated Possible causes: the network is offline"


def page_showing(*texts):
    page = mock.MagicMock(url=HOME)
    page.frames = [mock.MagicMock(**{"evaluate.return_value": t}) for t in texts]
    return page


class Retry(unittest.TestCase):
    def _run(self, *results):
        page = page_showing()
        with mock.patch.object(r, "_timecard_once", side_effect=results) as once, \
                mock.patch.object(r, "_goto_v2_dashboard") as home:
            try:
                got = r._timecard_within_session(page, target_date=DAY, store="houston")
            except Exception as exc:  # noqa: BLE001
                got = exc
        return got, once, home

    def test_a_good_first_load_goes_nowhere_else(self):
        path = pathlib.Path("t.xlsx")
        got, once, home = self._run(path)
        self.assertEqual((got, once.call_count, home.call_count), (path, 1, 0))

    def test_a_failed_load_starts_over_from_the_dashboard(self):
        path = pathlib.Path("t.xlsx")
        got, once, home = self._run(r.TimecardReportError("x"), TimeoutError("download"), path)
        self.assertEqual((got, once.call_count, home.call_count), (path, 3, 2))
        self.assertEqual((home.call_args.args[1], home.call_args.kwargs["store"]), (HOME, "houston"))
        self.assertEqual(once.call_args.kwargs, {"target_date": DAY, "store": "houston"})

    def test_it_gives_up_with_the_last_error(self):
        last = TimeoutError("third")
        got, once, _home = self._run(TimeoutError("1"), TimeoutError("2"), last)
        self.assertIs(got, last)
        self.assertEqual(once.call_count, 3)


class AwaitControl(unittest.TestCase):
    def test_adps_error_ends_the_wait_at_once(self):
        page = page_showing("Timecard", TERMINATED)
        control = mock.MagicMock(**{"is_visible.return_value": False})
        with self.assertRaisesRegex(r.TimecardReportError, "Request has been terminated"):
            r._await_timecard(page, control, timeout_ms=30_000)
        page.wait_for_timeout.assert_not_called()

    def test_waits_for_a_slow_report(self):
        page = page_showing("Timecard")
        control = mock.MagicMock(**{"is_visible.side_effect": [False, False, True]})
        r._await_timecard(page, control, timeout_ms=30_000)
        self.assertEqual(page.wait_for_timeout.call_count, 2)


if __name__ == "__main__":
    unittest.main()
