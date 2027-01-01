"""Unit tests for team_pulse compose + day gate (Issue #216)."""

from __future__ import annotations

import unittest

from agents.bhaga.scripts import team_pulse as tp


class ComposeTests(unittest.TestCase):
    def test_compose_replaces_leaderboard(self):
        out = tp.compose_message("Hi\n\n{leaderboard}\n\nBye", "*   **Ada** leading with $10.")
        self.assertIn("**Ada**", out)
        self.assertNotIn("{leaderboard}", out)
        self.assertTrue(out.startswith("Hi"))
        self.assertTrue(out.endswith("Bye"))

    def test_greeting_follows_chicago_hour(self):
        import datetime
        from zoneinfo import ZoneInfo

        afternoon = datetime.datetime(2026, 8, 11, 13, 0, tzinfo=ZoneInfo("America/Chicago"))
        self.assertEqual(tp.time_of_day_greeting(afternoon), "Good Afternoon")
        out = tp.compose_message(
            "Good Morning Team ! Sharing x.\n\n{leaderboard}",
            "*   **Ada** leading with $10.",
            now=afternoon,
        )
        self.assertTrue(out.startswith("Good Afternoon Team"))
        self.assertNotIn("Good Morning", out)

    def test_format_leaderboard_groups(self):
        rows = [
            {"employee": "Willingham, Brooke", "total_bonus": 70},
            {"employee": "Priyosha, Jarin", "total_bonus": 70},
            {"employee": "Garcia, Jacob", "total_bonus": 6.67},
            {"employee": "Zero, Person", "total_bonus": 0},
        ]
        md = tp.format_leaderboard(rows)
        self.assertIn("Brooke Willingham", md)
        self.assertIn("Jarin Priyosha", md)
        self.assertIn("$70", md)
        self.assertIn("Jacob Garcia", md)
        self.assertIn("at $6.67", md)
        self.assertNotIn("Zero", md)

    def test_format_leaderboard_empty(self):
        md = tp.format_leaderboard([])
        self.assertIn("No review bonuses", md)


class DayGateTests(unittest.TestCase):
    def test_enabled_matching_day(self):
        self.assertTrue(tp.should_run_today([1, 3, 6], today_weekday=1, enabled=True))

    def test_wrong_day(self):
        self.assertFalse(tp.should_run_today([1, 3, 6], today_weekday=0, enabled=True))

    def test_disabled(self):
        self.assertFalse(tp.should_run_today([1, 3, 6], today_weekday=1, enabled=False))

    def test_parse_days_json(self):
        self.assertEqual(tp.parse_days("[1,3,6]"), [1, 3, 6])


class AcceptVariedCopyTests(unittest.TestCase):
    LB = (
        "*   **Alex Example** and **Sam Sample** leading with $40 each.\n"
        "*   **Pat Placeholder** at $20."
    )

    def test_accepts_single_rewrite(self):
        text = f"Good morning, team!\n\n{self.LB}\n\nKeep up the great work."
        out, ok = tp.accept_varied_copy(text, self.LB)
        self.assertTrue(ok)
        self.assertEqual(out, text)

    def test_rejects_multi_draft_dashes(self):
        text = (
            f"Good morning, team!\n\n{self.LB}\n\nKeep going.\n\n---\n\n"
            f"Hi team!\n\n{self.LB}\n\nFantastic effort.\n\n---\n\n"
            f"Hey everyone!\n\n{self.LB}\n\nOne team."
        )
        out, ok = tp.accept_varied_copy(text, self.LB)
        self.assertFalse(ok)
        self.assertEqual(out, "")


    def test_rejects_recorded_2026_08_08_multi_draft_structure(self):
        """Scrubbed mirror of a recorded reply (3 drafts + ---)."""
        lb = (
            "*   **Alex Example** and **Sam Sample** leading with $70 each.\n"
            "*   **Pat Placeholder** at $30.\n"
            "*   **Jordan Quotient** at $10.\n"
            "*   **Casey Decimal** and **Riley Remainder** at $6.67 each.\n"
            "*   **Morgan Fraction** at $6.66."
        )
        content = (
            "Good morning, team! Here's the latest Google Review Bonus "
            "leaderboard for the current pay cycle.\n\n"
            f"{lb}\n\n"
            "Keep up the amazing work, everyone! Let's continue creating "
            "great experiences for our customers.\n\n"
            "---\n\n"
            "Hi team, sharing a quick update on our Google Review Bonus "
            "leaderboard.\n\n"
            f"{lb}\n\n"
            "Fantastic effort from everyone. Let's keep that momentum "
            "strong as a team!\n\n"
            "---\n\n"
            "Hey everyone! Time for our Google Review Bonus leaderboard "
            "check-in for this pay cycle.\n\n"
            f"{lb}\n\n"
            "Every contribution counts. Let's keep up the collaborative "
            "spirit and aim for more positive reviews!"
        )
        out, ok = tp.accept_varied_copy(content, lb)
        self.assertFalse(ok)
        self.assertEqual(out, "")
        self.assertEqual(content.count(lb), 3)

    def test_rejects_repeated_leaderboard(self):
        text = f"A\n\n{self.LB}\n\nB\n\n{self.LB}\n\nC"
        out, ok = tp.accept_varied_copy(text, self.LB)
        self.assertFalse(ok)
        self.assertEqual(out, "")


class StoreChatTests(unittest.TestCase):
    """Stores with a profile ``slack`` block (Houston, Austin) seed a Slack draft and post via Slack."""

    def test_defaults_per_store(self):
        self.assertEqual(tp.chat_defaults("palmetto", "running_channel"), {
            "destination": "slack_drafts", "channel_id": "C0CMU7EC3JQ",
            "dm_user_id": "U0971TA8SLB", "workspace_id": "TC5MS0JEA",
        })
        self.assertEqual(tp.chat_defaults("palmetto", "shift_coverage_channel")["channel_id"], "C0CMNH6S146")
        self.assertEqual(tp.chat_defaults("houston", "running_channel"), {
            "destination": "slack_drafts", "channel_id": "C0CLVRS97NC",
            "dm_user_id": "U0971TA8SLB", "workspace_id": "TC5MS0JEA",
        })
        self.assertEqual(tp.chat_defaults("houston", "shift_coverage_channel")["channel_id"], "C0CKZG0DLJJ")

    def test_send_posts_to_slack(self):
        from unittest import mock

        with mock.patch("skills.slack_chat.post_message", return_value={"id": "1.2"}) as slack:
            self.assertEqual(tp.send("C1", "hi"), "1.2")
        slack.assert_called_once_with("C1", "hi")

    def test_rows_saved_before_slack_resolve_to_the_drafts_channel(self):
        for legacy in ("dm", "drafts", "channel", "", None, "anything"):
            cfg = {"destination": legacy, "channel_id": "old-channel", "dm_user_id": "12345"}
            for store in ("palmetto", "houston"):
                self.assertEqual(tp.resolve_target_channel(cfg, store), ("slack_drafts", "C0CLX9XK396"), legacy)

    def test_picked_channel_is_used_for_both_stores(self):
        for store in ("palmetto", "houston"):
            cfg = {"destination": "slack_channel", "channel_id": "C0PICKED001"}
            self.assertEqual(tp.resolve_target_channel(cfg, store), ("slack_channel", "C0PICKED001"))
            self.assertEqual(tp.resolve_target_channel({**cfg, "destination": "slack_drafts"}, store),
                             ("slack_drafts", "C0CLX9XK396"))

    def test_crew_channel_comes_from_the_profile_when_the_row_has_no_slack_id(self):
        cfg = {"destination": "slack_channel", "channel_id": "somewhere-else"}
        self.assertEqual(tp.resolve_target_channel(cfg), ("slack_channel", "C0CMU7EC3JQ"))
        self.assertEqual(tp.resolve_target_channel(cfg, "houston"), ("slack_channel", "C0CLVRS97NC"))

    def test_dm_needs_a_slack_user_id(self):
        from unittest import mock

        with mock.patch("skills.slack_chat.open_dm", return_value="D1") as open_dm:
            self.assertEqual(tp.resolve_target_channel({"destination": "slack_dm", "dm_user_id": "U0FAKE0001"}),
                             ("slack_dm", "D1"))
            self.assertEqual(tp.resolve_target_channel({"destination": "slack_dm", "dm_user_id": "12345"}),
                             ("slack_drafts", "C0CLX9XK396"))
        open_dm.assert_called_once_with("U0FAKE0001")


class CrewChannelGuardTests(unittest.TestCase):
    def test_no_bonuses_never_posts_to_the_crew_channel(self):
        from unittest import mock

        cfg = {"enabled": True, "days_of_week": "[0]", "destination": "slack_channel"}
        with mock.patch.object(tp, "ensure_default_config", return_value=cfg), \
             mock.patch.object(tp, "already_posted", return_value=False), \
             mock.patch.object(tp, "fetch_open_leaderboard", return_value=[]), \
             mock.patch("skills.slack_chat.post_message") as slack:
            result = tp.run_team_pulse(force=True)
        self.assertEqual(result["status"], "skipped")
        slack.assert_not_called()

    def test_empty_leaderboard_is_not_drafted_either(self):
        from unittest import mock

        cfg = {"enabled": True, "days_of_week": "[0]", "destination": "slack_drafts"}
        with mock.patch.object(tp, "ensure_default_config", return_value=cfg), \
             mock.patch.object(tp, "already_posted", return_value=False), \
             mock.patch.object(tp, "fetch_open_leaderboard", return_value=[{"employee": "Lee, Dana", "total_bonus": 0}]), \
             mock.patch("skills.slack_chat.post_message") as slack, \
             self.assertLogs(tp.logger, "INFO") as logs:
            result = tp.run_team_pulse(force=True)
        self.assertEqual(result["status"], "skipped")
        self.assertIn("empty leaderboard", "\n".join(logs.output))
        slack.assert_not_called()

    def test_leaderboard_tags_people(self):
        md = tp.format_leaderboard([{"employee": "Lee, Dana", "total_bonus": 20}], lambda _n: "<@U1>")
        self.assertIn("<@U1> leading with $20", md)


if __name__ == "__main__":
    unittest.main()
