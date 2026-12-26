"""Unavailability reminder (Issues #381, #435): compose, flags, day/time gate, daily dedupe, delivery."""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import unittest
from unittest import mock
from zoneinfo import ZoneInfo

from agents.bhaga.scripts import unavailability_reminder as ur

GOLDEN = json.loads(
    (pathlib.Path(__file__).resolve().parents[3] / "core/testdata/unavailability_reminder_golden.json").read_text()
)
CT = ZoneInfo("America/Chicago")
D = dt.date.fromisoformat


class Compose(unittest.TestCase):
    def test_golden_cases(self):
        for case in GOLDEN["cases"]:
            with self.subTest(case["name"]):
                kind, content = ur.compose(
                    D(case["today"]), case["days"],
                    case.get("template", ur.DEFAULT_TEMPLATE), case.get("followup", ur.DEFAULT_FOLLOWUP),
                    lead_weeks=case.get("lead_weeks", ur.DEFAULT_LEAD_WEEKS), flagged=case.get("flagged", []),
                )
                self.assertEqual((kind, content), (case["kind"], case["content"]))

    def test_edited_template_keeps_placeholders(self):
        _kind, content = ur.compose(
            D("2026-10-28"), [2, 3], "Week {target_week}, through {through_date} by {publish_day} ({lead_weeks}w)!", ""
        )
        self.assertTrue(content.endswith("Week Nov 23 - Nov 29, through Nov 29 by Friday(Oct 30) (4w)!"))

    def test_lead_weeks_is_clamped(self):
        self.assertEqual(ur.lead_weeks_of({}), 4)
        self.assertEqual(ur.lead_weeks_of({"lead_weeks": 1}), 2)
        self.assertEqual(ur.lead_weeks_of({"lead_weeks": 20}), 8)


class Flags(unittest.TestCase):
    def test_golden_unmarked(self):
        for case in GOLDEN["unmarked"]:
            with self.subTest(case["name"]):
                weeks = ur.check_weeks(D(case["today"]), case["lead_weeks"])
                self.assertEqual([w.isoformat() for w in weeks], case["check_weeks"])
                rows = [{**r, "first_date": D(r["first_date"]),
                         "repeat_until": D(r["repeat_until"]) if r["repeat_until"] else None}
                        for r in case["rows"]]
                self.assertEqual(ur.unmarked(case["roster"], rows, weeks), case["flagged"])

    def test_unmarked_weeks_lists_each_empty_week(self):
        weeks = [D("2026-11-09"), D("2026-11-16"), D("2026-11-23")]
        rows = [
            {"employee": "Lee, Dana", "first_date": D("2026-11-17"), "repeat_weekday": None, "repeat_until": None},
            {"employee": "Ng, Sam", "first_date": D("2026-11-02"), "repeat_weekday": 2, "repeat_until": None},
        ]
        self.assertEqual(
            ur.unmarked_weeks(["Lee, Dana", "Ng, Sam", "Roe, Bo"], rows, weeks),
            {"Lee, Dana": [D("2026-11-09"), D("2026-11-23")], "Roe, Bo": weeks},
        )


class Gate(unittest.TestCase):
    def at(self, day, hour, minute=0):
        return dt.datetime(2026, 10, day, hour, minute, tzinfo=CT)

    def test_due_from_the_configured_time_on_configured_days(self):
        due = lambda now: ur.is_due(now, days=[2, 3], hour=10, minute=0, enabled=True)  # noqa: E731
        self.assertFalse(due(self.at(7, 9, 45)))
        self.assertTrue(due(self.at(7, 10)))
        self.assertTrue(due(self.at(8, 15)))
        self.assertFalse(due(self.at(9, 10)))

    def test_disabled_is_never_due(self):
        self.assertFalse(ur.is_due(self.at(7, 11), days=[2, 3], hour=10, minute=0, enabled=False))


class Run(unittest.TestCase):
    CFG = {"enabled": True, "days_of_week": "[2,3]", "hour_local": 10, "minute_local": 0,
           "timezone": "America/Chicago", "destination": "slack_drafts", "dm_user_id": "",
           "workspace_id": "TC5MS0JEA", "template": ur.DEFAULT_TEMPLATE, "followup_template": None,
           "lead_weeks": 4}

    def _run(self, now, *, posted_today=False, cfg=None, flagged=(), **kw):
        sent, recorded = [], []
        with mock.patch.object(ur, "ensure_default_config", return_value={**self.CFG, **(cfg or {})}), \
             mock.patch.object(ur.tp, "already_posted", return_value=posted_today), \
             mock.patch.object(ur.tp, "record_post", lambda **k: recorded.append(k)), \
             mock.patch.object(ur, "flagged_mentions", **(
                 {"side_effect": flagged} if isinstance(flagged, Exception) else {"return_value": list(flagged)})), \
             mock.patch("skills.slack_chat.post_message",
                        lambda ch, content: sent.append((ch, content)) or {"id": "1.2"}):
            result = ur.run_reminder(now=now, **kw)
        return result, sent, recorded

    def test_wednesday_tick_sends_one_draft_and_logs_it(self):
        result, sent, recorded = self._run(dt.datetime(2026, 10, 28, 10, 0, tzinfo=CT))
        self.assertEqual((result["status"], result["kind"]), ("posted", "reminder"))
        self.assertEqual(sent, [("C0CLX9XK396", GOLDEN["cases"][0]["content"])])
        self.assertEqual(recorded[0]["automation_id"], "unavailability-reminder")

    def test_rows_saved_before_slack_only_ever_draft(self):
        for legacy in ("dm", "drafts", "channel", "", None):
            result, sent, _ = self._run(dt.datetime(2026, 10, 28, 10, tzinfo=CT),
                                        cfg={"destination": legacy, "channel_id": "old-channel"})
            self.assertEqual((result["destination"], sent[0][0]), ("slack_drafts", "C0CLX9XK396"), legacy)

    def test_channel_post_is_the_operators_choice_and_drops_the_draft_header(self):
        result, sent, _ = self._run(dt.datetime(2026, 10, 29, 10, tzinfo=CT),
                                    cfg={"destination": "slack_channel", "channel_id": "old-channel"},
                                    flagged=["<@U1>"])
        self.assertEqual((result["kind"], sent[0][0]), ("followup", "C0CMNH6S146"))
        self.assertNotIn(ur.DRAFT_SEPARATOR, sent[0][1])
        self.assertTrue(sent[0][1].startswith("<@U1> One last reminder"))

    def test_thursday_falls_back_to_the_default_followup_and_tags(self):
        _, sent, _ = self._run(dt.datetime(2026, 10, 29, 10, 0, tzinfo=CT), flagged=GOLDEN["cases"][1]["flagged"])
        self.assertEqual(sent[0][1], GOLDEN["cases"][1]["content"])

    def test_second_tick_same_day_sends_nothing(self):
        result, sent, recorded = self._run(dt.datetime(2026, 10, 28, 11, 0, tzinfo=CT), posted_today=True)
        self.assertEqual((result["status"], sent, recorded), ("skipped", [], []))

    def test_off_day_and_before_time_send_nothing(self):
        for now in (dt.datetime(2026, 10, 30, 10, tzinfo=CT), dt.datetime(2026, 10, 28, 9, 45, tzinfo=CT)):
            result, sent, _ = self._run(now)
            self.assertEqual((result["status"], sent), ("skipped", []))

    def test_once_ignores_the_gate_but_not_the_dedupe(self):
        result, _, _ = self._run(dt.datetime(2026, 10, 30, 8, tzinfo=CT), force=True)
        self.assertEqual(result["status"], "posted")
        result, sent, _ = self._run(dt.datetime(2026, 10, 30, 8, tzinfo=CT), force=True, posted_today=True)
        self.assertEqual((result["status"], sent), ("skipped", []))

    def test_dry_run_posts_nothing(self):
        result, sent, recorded = self._run(dt.datetime(2026, 10, 28, 10, tzinfo=CT), dry_run=True)
        self.assertEqual((result["status"], sent, recorded), ("dry_run", [], []))

    def test_flag_lookup_failure_still_sends_untagged(self):
        result, sent, _ = self._run(dt.datetime(2026, 10, 29, 10, tzinfo=CT), flagged=RuntimeError("bq down"))
        self.assertEqual((result["status"], sent[0][1]), ("posted", GOLDEN["cases"][2]["content"]))


if __name__ == "__main__":
    unittest.main()
