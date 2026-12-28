"""Daily nominations from the store channels (Issue #654)."""

import datetime
import unittest
from unittest import mock

from agents.bhaga.scripts import recognition_nominations as rn

DAY = datetime.date(2026, 12, 23)
PEOPLE = {"U0ALEX": "Alex Doe", "U0SAM": "Sam Roe"}
NAMES = {**PEOPLE, "U0OP": "Op"}
SOURCES = {"m1": {"channel": "C0RUN", "ts": "1798084643.693769", "thread_ts": None}}


def _ts(day, hour=12):
    return str(datetime.datetime(2026, 12, day, hour, tzinfo=rn.CT).timestamp())


def _msg(user, text, day=23, hour=12, **extra):
    return {"user": user, "text": text, "ts": _ts(day, hour), **extra}


def _pick(**over):
    return {"person": "U0ALEX", "message": "m1", "kind": "covered_shift", "happened": True,
            "reason": "covering Sam's Sunday shift.", **over}


class DayChat(unittest.TestCase):
    def _chat(self, *conversations):
        return rn.day_chat({"C0RUN": list(conversations)}, DAY, NAMES, "U0OP")

    def test_ask_and_answer_stay_together_and_other_days_are_context(self):
        chat, sources = self._chat([_msg("U0SAM", "can anyone cover Sunday?", hour=9)],
                                   [_msg("U0ALEX", "I'll take it <@U0OP>", hour=10), _msg("U0OP", "Moved", day=24)])
        self.assertEqual(chat.split("\n")[1:], ["[m1] Sam Roe: can anyone cover Sunday?",
                                                "[m2] Alex Doe: I'll take it @Op", "    reply [later] Op: Moved"])
        self.assertEqual(list(sources), ["m1", "m2"])

    def test_operator_only_posts_and_bots_are_left_out(self):
        _, sources = self._chat([_msg("U0OP", "Good morning! Shifts today")],
                                [_msg("U0ALEX", "bot", bot_id="B1")], [_msg("U0ALEX", "old", day=20)])
        self.assertEqual(sources, {})

    def test_operator_confirmation_a_day_later_is_kept_and_cut_short(self):
        chat, sources = self._chat([_msg("U0ALEX", "I'll take it", day=22), _msg("U0OP", "x" * 900)])
        self.assertIn("[earlier] Alex Doe: I'll take it", chat)
        self.assertTrue(chat.endswith("Op: " + "x" * 200))
        self.assertEqual(len(sources), 1)


class Accept(unittest.TestCase):
    def _accept(self, *picks, already=""):
        return rn.accept(list(picks), PEOPLE, SOURCES, DAY, already)

    def test_reply_is_one_the_console_counts(self):
        self.assertEqual(self._accept(_pick()), [
            "From Daily check: Alex for covering Sam's Sunday shift (Dec 23) "
            "<https://palmettosuperfoods.slack.com/archives/C0RUN/p1798084643693769|message>"])

    def test_leading_name_is_dropped(self):
        self.assertIn(": Alex for covering", self._accept(_pick(reason="Alex Doe for covering Sam's shift"))[0])

    def test_bad_picks_are_dropped(self):
        for bad in ({"person": "U0NOBODY"}, {"message": "earlier"}, {"message": "m9"}, {"happened": False},
                    {"kind": "other"}, {"reason": ""}, {"reason": "<!channel> hi"}, {"reason": "x" * 201}):
            self.assertEqual(self._accept(_pick(**bad)), [], bad)
        self.assertEqual(self._accept("text"), [])

    def test_one_per_person_and_never_a_repeat(self):
        first = self._accept(_pick(), _pick(kind="praised"))
        self.assertEqual(len(first), 1)
        self.assertEqual(self._accept(_pick(), already=first[0]), [])


class ScanStore(unittest.TestCase):
    def _scan(self, *, post=True, thread="1.0", model=None):
        model = model or mock.Mock(return_value=[_pick()])
        slack = {"operator_user_id": "U0OP", "running_channel": {"id": "C0RUN"}, "shift_coverage_channel": {"id": "C0COV"}}
        accounts = [{"slack_id": u, "name": n} for u, n in NAMES.items()]
        channel = {"C0RUN": [_msg("U0ALEX", "I'll take it")]}
        with mock.patch.object(rn.rt, "recognition_channel", return_value="C0REC"), \
             mock.patch.object(rn.tp, "slack_profile", return_value=slack), \
             mock.patch.object(rn.tp, "record_post") as record, \
             mock.patch.object(rn, "month_thread", return_value=thread), \
             mock.patch.object(rn, "ask_model", model), \
             mock.patch("skills.slack_chat.accounts.saved_accounts", return_value=accounts), \
             mock.patch("skills.slack_chat.list_members", return_value=[]), \
             mock.patch("skills.slack_chat.list_messages", side_effect=lambda c, **k: channel.get(c, [])), \
             mock.patch("skills.slack_chat.list_replies", return_value=[{"text": "opener"}]), \
             mock.patch("skills.slack_chat.post_message") as posted:
            try:
                rn.scan_store("palmetto", [DAY], post=post)
            except RuntimeError:
                pass
        return posted, record, model

    def test_posts_in_the_thread_and_records_the_day(self):
        posted, record, model = self._scan()
        self.assertEqual(posted.call_args.args[0], "C0REC")
        self.assertEqual(posted.call_args.kwargs, {"thread_ts": "1.0"})
        self.assertEqual(record.call_args.kwargs["post_date_ct"], DAY)
        self.assertNotIn("U0OP: Op", model.call_args.args[0])

    def test_show_only_writes_nothing(self):
        posted, record, _ = self._scan(post=False)
        posted.assert_not_called()
        record.assert_not_called()

    def test_no_thread_or_failed_model_leaves_the_day_for_a_retry(self):
        for kw in ({"thread": None}, {"model": mock.Mock(side_effect=RuntimeError("503"))}):
            posted, record, _ = self._scan(**kw)
            posted.assert_not_called()
            record.assert_not_called()


class RunDaily(unittest.TestCase):
    def test_unscanned_finished_days_and_one_store_failing(self):
        done = {("palmetto", datetime.date(2026, 12, 30))}
        calls = []

        def scan(store, days, *, post):
            calls.append((store, [d.day for d in days], post))
            if store == "palmetto":
                raise RuntimeError("slack down")
            return {}

        with mock.patch.object(rn.tp, "already_posted", side_effect=lambda s, a, d: (s, d) in done), \
             mock.patch.object(rn, "scan_store", side_effect=scan):
            self.assertEqual(rn.run_daily(datetime.date(2027, 1, 1)), {"houston": {}})
        self.assertEqual(calls, [("palmetto", [31, 29], True), ("houston", [31, 30, 29], True)])


if __name__ == "__main__":
    unittest.main()
