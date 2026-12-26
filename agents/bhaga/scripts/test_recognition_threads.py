"""Monthly recognition thread opening (Issue #650)."""

import datetime
import unittest
from unittest import mock

from agents.bhaga.scripts import recognition_threads as rt

DECEMBER = datetime.date(2026, 12, 1)
POSTED = datetime.datetime(2026, 12, 7, 15, 0, tzinfo=datetime.timezone.utc)


def _msg(text):
    return {"text": text, "ts": str(POSTED.timestamp())}


class ThreadDetection(unittest.TestCase):
    def test_own_title_is_recognised_per_store(self):
        title = rt.thread_title("Austin", DECEMBER)
        self.assertEqual(title, "🧵 Austin · December 2026 Recognition")
        self.assertTrue(rt.is_store_thread(title, POSTED, "palmetto", DECEMBER))
        self.assertFalse(rt.is_store_thread(title, POSTED, "houston", DECEMBER))

    def test_hand_started_threads(self):
        unnamed = ":thread: December Nominations\n*Sent using* Grok Build"
        self.assertTrue(rt.is_store_thread(unnamed, POSTED, "palmetto", DECEMBER))
        self.assertFalse(rt.is_store_thread(unnamed, POSTED, "houston", DECEMBER))
        named = ":thread: Houston – December Nominations"
        self.assertTrue(rt.is_store_thread(named, POSTED, "houston", DECEMBER))
        self.assertFalse(rt.is_store_thread("December recognition ideas for Austin?", POSTED, "palmetto", DECEMBER))

    def test_january_thread_opened_in_december(self):
        self.assertEqual(rt.thread_month("🧵 January Nominations", POSTED), (2027, 1))


class EnsureMonthThreads(unittest.TestCase):
    def _run(self, messages, channel="C0FAKE", today=datetime.date(2027, 1, 1)):
        posted = []
        with mock.patch.object(rt, "recognition_channel", return_value=channel), \
             mock.patch("skills.slack_chat.list_messages", return_value=messages), \
             mock.patch("skills.slack_chat.post_message", side_effect=lambda c, t: posted.append((c, t))):
            return rt.ensure_month_threads(today), posted

    def test_opens_one_thread_per_store_on_a_new_month(self):
        opened, posted = self._run([_msg(":thread: December Nominations")])
        self.assertEqual(opened, ["palmetto", "houston"])
        self.assertEqual([t.split("\n")[0] for _, t in posted],
                         ["🧵 Austin · January 2027 Recognition", "🧵 Houston · January 2027 Recognition"])

    def test_leaves_existing_threads_alone(self):
        opened, posted = self._run(
            [_msg(":thread: December Nominations"), _msg(":thread: Houston – December Nominations")],
            today=datetime.date(2026, 12, 27))
        self.assertEqual((opened, posted), ([], []))

    def test_no_channel_posts_nothing(self):
        self.assertEqual(self._run([], channel=None), ([], []))

    def test_failed_read_posts_nothing(self):
        with mock.patch.object(rt, "recognition_channel", return_value="C0FAKE"), \
             mock.patch("skills.slack_chat.list_messages", side_effect=RuntimeError("not_in_channel")), \
             mock.patch("skills.slack_chat.post_message") as post:
            with self.assertRaises(RuntimeError):
                rt.ensure_month_threads(datetime.date(2027, 1, 1))
        post.assert_not_called()


if __name__ == "__main__":
    unittest.main()
