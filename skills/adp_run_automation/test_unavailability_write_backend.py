"""Unavailability add / edit / delete (Issue #431) — card text mirrors the 2026-12-23 ADP walk."""
from __future__ import annotations

import datetime as dt
import unittest
from unittest import mock

from skills.adp_run_automation import schedule_write_backend as wb
from skills.adp_run_automation import unavailability_write_backend as ub

TODAY = dt.date(2026, 12, 23)
TUE = dt.date(2026, 12, 29)
EARLY = (0, 480)


def card(time="12:00 AM - 8:00 AM", repeat="", comment=""):
    return ub.parse_card({"time": time, "repeat": repeat, "comment": comment})


DAILY = card(repeat="Daily Forever", comment="Can work sunday")
MON_SAT = card(repeat="Every Monday, Tuesday, Wednesday, Thursday, Friday, Saturday Forever")
RANGE = card("All day Dec 16, 2026 - Jan 11, 2027")


class ParseCard(unittest.TestCase):
    def test_cards_adp_shows(self):
        self.assertEqual((DAILY.hours, DAILY.weekdays, DAILY.until), (EARLY, frozenset(range(7)), None))
        self.assertEqual(MON_SAT.weekdays, frozenset(range(6)))
        self.assertEqual((RANGE.hours, RANGE.first, RANGE.last), (None, dt.date(2026, 12, 16), dt.date(2027, 1, 11)))
        self.assertEqual(card(repeat="Every Saturday until Nov 1, 2026").until, dt.date(2026, 11, 1))

    def test_patterns_it_cannot_rebuild_are_marked(self):
        for repeat in ("Every 2 weeks on Monday Forever", "Every month on day 3 Forever"):
            self.assertFalse(card(repeat=repeat).known)
        odd = card("8:00 AM Dec 1, 2026 - 5:00 PM Dec 3, 2026")
        self.assertFalse(odd.known)
        self.assertFalse(ub._matches(odd, None, TUE))


class Carve(unittest.TestCase):
    def test_one_date_of_a_repeat_needs_nothing_added_back(self):
        self.assertEqual(ub.carve(DAILY, date=TUE, series=False, today=TODAY), ("one", []))

    def test_one_weekday_of_a_repeat_keeps_the_other_days(self):
        how, keep = ub.carve(DAILY, date=TUE, series=True, today=TODAY)
        self.assertEqual(how, "future")
        self.assertEqual([(k.first, k.weekdays, k.until, k.comment) for k in keep],
                         [(dt.date(2026, 12, 30), frozenset(range(7)) - {1}, None, "Can work sunday")])

    def test_a_single_weekday_repeat_is_just_deleted(self):
        self.assertEqual(ub.carve(card(repeat="Every Tuesday Forever"), date=TUE, series=True, today=TODAY), ("future", []))

    def test_a_date_range_keeps_the_days_around_it_from_today_on(self):
        how, keep = ub.carve(RANGE, date=TUE, series=False, today=TODAY)
        self.assertIsNone(how)
        self.assertEqual([(k.first, k.last) for k in keep],
                         [(TODAY, dt.date(2026, 12, 28)), (dt.date(2026, 12, 30), dt.date(2027, 1, 11))])

    def test_what_cannot_be_split_is_refused(self):
        with self.assertRaisesRegex(wb.ScheduleWriteError, "change it in ADP"):
            ub.carve(card(repeat="Every 2 weeks on Tuesday Forever"), date=TUE, series=True, today=TODAY)
        with self.assertRaisesRegex(wb.ScheduleWriteError, "split one ADP entry"):
            ub.carve(card("All day Dec 23, 2026 - Dec 31, 2027"), date=TUE, series=True, today=TODAY)


class Overnight(unittest.TestCase):
    """ADP keeps an evening running past midnight as one entry; the console shows two."""

    SAT = dt.date(2027, 1, 2)
    NIGHT = card("Jan 2, 2027 4:01 PM - Jan 3, 2027 12:30 AM", repeat="Every Sunday, Saturday Forever")

    def test_matches_the_evening_on_its_own_day_only(self):
        evening = ub.hours_of(961, 0)
        self.assertEqual((self.NIGHT.hours, self.NIGHT.weekdays), ((961, 1470), frozenset({5, 6})))
        self.assertTrue(ub._matches(self.NIGHT, evening, self.SAT))
        self.assertFalse(ub._matches(self.NIGHT, evening, self.SAT + dt.timedelta(1)))
        for text in ("4:01 PM - 12:00 AM", "Jan 2, 2027 4:01 PM - Jan 3, 2027 12:00 AM"):
            self.assertEqual(card(text).hours, evening)

    def test_the_hours_after_midnight_are_added_back(self):
        sun = self.SAT + dt.timedelta(1)
        how, keep = ub.carve(self.NIGHT, date=self.SAT, series=False, today=TODAY)
        self.assertEqual((how, [(k.hours, k.first, k.weekdays) for k in keep]), ("one", [((0, 30), sun, frozenset())]))
        how, keep = ub.carve(self.NIGHT, date=self.SAT, series=True, today=TODAY)
        self.assertEqual(how, "future")
        self.assertEqual([(k.hours, k.first, k.weekdays) for k in keep],
                         [((0, 30), sun, frozenset({6})), ((961, 1470), sun, frozenset({6}))])

    def test_a_shorter_evening_does_not_cover_a_longer_one(self):
        want = ub.Entry((961, 1470), first=self.SAT)
        self.assertTrue(ub.covers(self.NIGHT, want))
        self.assertFalse(ub.covers(card("4:01 PM - 12:00 AM"), want))

    def test_the_same_night_read_on_sunday_is_still_the_entry_being_replaced(self):
        on_sunday = card("Jan 3, 2027 4:01 PM - Jan 4, 2027 12:30 AM", repeat="Every Sunday, Saturday Forever")
        _how, keep = ub.carve(self.NIGHT, date=self.SAT, series=True, today=TODAY)
        self.assertFalse(ub.blocked_already([on_sunday], keep[-1], (self.NIGHT,)))
        self.assertTrue(ub.blocked_already([on_sunday], keep[-1], ()))

    def test_the_early_hours_point_to_the_evening_before(self):
        sun = self.SAT + dt.timedelta(1)
        cards = [{"index": 0, "bins": 1, "time": "Jan 2, 2027 4:01 PM - Jan 3, 2027 12:30 AM", "repeat": "", "comment": ""}]
        frame = mock.MagicMock()
        frame.evaluate.return_value = cards
        with mock.patch.multiple(ub, _goto=mock.DEFAULT, _day_blocks=mock.Mock(return_value=["12:00 AM - 12:30 AM"])), \
                mock.patch.multiple(ub.wb, _back_out=mock.DEFAULT, _pane_text=mock.Mock(return_value="Doe, Alex")):
            with self.assertRaisesRegex(wb.ScheduleWriteError, "change Jan 2 instead"):
                ub.read_entries(mock.MagicMock(), frame, "Doe, Alex", sun, (0, 30))
            self.assertEqual(ub.read_entries(mock.MagicMock(), frame, "Doe, Alex", sun, (0, 30), strict=False), [])


class LeaveForm(unittest.TestCase):
    def test_presses_adps_own_cancel(self):
        frame = mock.MagicMock()
        with mock.patch.multiple(ub.wb, _pane_open=mock.Mock(return_value=True), _back_out=mock.DEFAULT) as wb_:
            ub._leave_form(mock.MagicMock(), frame)
        self.assertIn("[data-e2e=cancel-btn]", frame.locator.call_args.args[0])
        frame.locator.return_value.first.click.assert_called_once()
        wb_["_back_out"].assert_called_once()


class HiddenInALongerBlock(unittest.TestCase):
    """The grid draws overlapping entries as one block; the day pane lists each (seen live 2026-12-23)."""

    def test_an_added_entry_is_found_in_the_longer_block(self):
        cards = [{"index": i, "bins": 1, "time": x, "repeat": "", "comment": ""} for i, x in enumerate(("9:00 AM - 12:00 PM", "9:00 AM - 11:00 AM"))]
        frame = mock.MagicMock()
        frame.evaluate.return_value = cards
        with mock.patch.multiple(ub, _goto=mock.DEFAULT, _day_blocks=mock.Mock(return_value=["9:00 AM - 12:00 PM"])), \
                mock.patch.multiple(ub.wb, _back_out=mock.DEFAULT, _pane_text=mock.Mock(return_value="Doe, Alex")):
            read = lambda hours, **k: [e.hours for e in ub.read_entries(mock.MagicMock(), frame, "Doe, Alex", TUE, hours, **k)]
            self.assertEqual(read((540, 660), strict=False), [(540, 660)])
            self.assertEqual(read((540, 660)), [(540, 660)])  # else a longer replacement hides the old entry
            self.assertEqual(read((600, 660)), [])
            self.assertEqual(read((540, 780), strict=False), [])


class SaveReply(unittest.TestCase):
    REFUSED = '{"_confirmMessage":{"messages":[{"messageText":"Preference already present","messageTypeCode":"error"}]}}'

    def test_an_error_sent_as_http_200_is_a_refusal(self):
        self.assertEqual(ub._refusal(200, self.REFUSED), "Preference already present")
        self.assertIsNone(ub._refusal(200, '{"_confirmMessage":{"messages":[]}}'))
        self.assertEqual(ub._refusal(500, ""), "HTTP 500")

    def test_a_refused_save_is_not_called_unconfirmed(self):
        with mock.patch.multiple(ub, _ready_form=mock.DEFAULT, _leave_form=mock.DEFAULT,
                                 read_entries=mock.Mock(return_value=[]), _save=mock.Mock(return_value="Preference already present")):
            with self.assertRaisesRegex(ub.Refused, "ADP refused .*Preference already present") as got:
                ub.add(None, None, "Doe, Alex", ub.Entry(EARLY, first=TUE))
        self.assertNotIsInstance(got.exception, wb.UnconfirmedSave)


class FormWeek(unittest.TestCase):
    def test_opens_the_week_before_but_never_a_past_week(self):
        this_week = dt.date(2026, 12, 21)
        for first, week in ((dt.date(2027, 2, 2), dt.date(2027, 1, 25)), (TUE, this_week), (TODAY, this_week)):
            self.assertEqual(ub._form_week(first, TODAY), week)


class AddOnce(unittest.TestCase):
    """The form may be filled twice; Save is pressed at most once, and never on a dry run."""

    def _add(self, forms, *, shows=True, **kw):
        save = mock.MagicMock()
        reads = [[], [card()] if shows else []]
        with mock.patch.object(ub, "_ready_form", side_effect=[save if f == "ok" else f for f in forms]) as form, \
                mock.patch.object(ub, "read_entries", side_effect=lambda *_a, **_k: reads[0] if len(reads) == 1 else reads.pop(0)), \
                mock.patch.object(ub.r, "_goto_next_week"), mock.patch.object(ub, "_save", side_effect=lambda _p, _f, b: b.click() and None), \
                mock.patch.multiple(ub.wb, _back_out=mock.DEFAULT, _pane_text=mock.Mock(return_value=""),
                                    _pane_open=mock.Mock(return_value=False)):
            try:
                ub.add(mock.MagicMock(), mock.MagicMock(), "Doe, Alex", ub.Entry(EARLY, first=TUE), **kw)
                err = None
            except Exception as exc:  # noqa: BLE001
                err = exc
        return form.call_count, save.click.call_count, err

    def test_a_slow_form_is_filled_again_and_saved_once(self):
        self.assertEqual(self._add([wb.ScheduleWriteError("slow"), "ok"]), (2, 1, None))

    def test_a_form_that_never_fills_saves_nothing(self):
        forms, saves, err = self._add([wb.ScheduleWriteError("slow")] * 2)
        self.assertEqual((forms, saves, str(err)), (2, 0, "slow"))

    def test_an_unconfirmed_save_is_not_repeated(self):
        forms, saves, err = self._add(["ok", "ok"], shows=False)
        self.assertEqual((forms, saves), (1, 1))
        self.assertIsInstance(err, wb.UnconfirmedSave)

    def test_dry_run_never_saves(self):
        self.assertEqual(self._add(["ok"], dry_run=True), (1, 0, None))


class PickChoice(unittest.TestCase):
    CHOICES = [{"id": "a", "label": "Delete today and future unavailability"},
               {"id": "b", "label": "Delete Dec 29, 2026 and future unavailability"},
               {"id": "c", "label": "Delete Dec 29, 2026 unavailability"}]

    def test_picks_only_the_exact_date(self):
        self.assertEqual(ub.pick_choice(self.CHOICES, date=TUE, how="future"), "b")
        self.assertEqual(ub.pick_choice(self.CHOICES, date=TUE, how="one"), "c")
        self.assertIsNone(ub.pick_choice([], date=TUE, how=None))
        for choices, date, how in ((self.CHOICES, TODAY, "one"), ([], TUE, "one"), (self.CHOICES, TUE, None)):
            with self.assertRaises(wb.ScheduleWriteError):
                ub.pick_choice(choices, date=date, how=how)


class FakeAdp:
    """Entries by behaviour: a card shows on every date it covers."""

    def __init__(self, *entries, fail_delete=False, refuse=(), overlaps_ok=True):
        self.entries, self.fail_delete, self.log = list(entries), fail_delete, []
        self.refuse, self.overlaps_ok = refuse, overlaps_ok

    def _on(self, e, d):
        if e.repeats or e.weekdays:
            return d.weekday() in e.weekdays and (e.until is None or d <= e.until) and (e.first is None or d >= e.first)
        return (e.first or TUE) <= d <= (e.last or e.first or TUE)

    def read(self, _p, _f, _n, d, hours):
        return [e for e in self.entries if e.hours == hours and self._on(e, d)]

    def add(self, p, f, n, e, *, replacing=(), dry_run=False):
        if ub.blocked_already(self.read(p, f, n, e.first, e.hours), e, replacing):
            raise ub.AlreadyDone("shown")
        if e.hours in self.refuse or (not self.overlaps_ok and any(self._on(o, e.first) for o in self.entries)):
            raise ub.Refused(f"ADP refused {e.label()}")
        self.log.append(("add", e.first, e.last, e.weekdays, e.until))
        if not dry_run:
            self.entries.append(ub.dataclasses.replace(e, repeats=bool(e.weekdays), text=e.label()))

    def delete(self, _p, _f, _n, d, old, how, *, dry_run):
        self.log.append(("delete", d, how))
        if self.fail_delete:
            raise wb.UnconfirmedSave("still there")
        if not dry_run:
            self.entries.remove(old)
            if how == "future":  # days before the picked date stay
                self.entries.append(ub.dataclasses.replace(old, until=d - dt.timedelta(1), text=f"{old.text} cut"))

    def run(self, fn, *a, **k):
        with mock.patch.object(ub, "read_entries", self.read), mock.patch.object(ub, "add", self.add), \
                mock.patch.object(ub, "_delete_card", self.delete):
            return fn(None, None, "Doe, Alex", *a, today=TODAY, **k)

    def blocked(self, hours, days=28):
        dates = [TODAY + dt.timedelta(i) for i in range(days)]
        return {d for d in dates if self.read(None, None, None, d, hours)}


class RemoveAndEdit(unittest.TestCase):
    @staticmethod
    def live(e):
        return e.until is None or e.until >= TUE

    def test_removing_one_weekday_clears_overlapping_entries_and_nothing_else(self):
        for order in ((DAILY, MON_SAT), (MON_SAT, DAILY)):
            adp = FakeAdp(*order)
            before = adp.blocked(EARLY)
            adp.run(ub.remove, EARLY, [TUE + dt.timedelta(7 * i) for i in range(3)], series=True)
            self.assertEqual(before - adp.blocked(EARLY), {TUE + dt.timedelta(7 * i) for i in range(4)} & before)
            # The days to keep are back before the last entry covering them goes.
            self.assertEqual([x[0] for x in adp.log][-1], "delete")

    def test_a_series_made_of_separate_dates_is_removed_on_each(self):
        nxt = TUE + dt.timedelta(7)
        adp = FakeAdp(ub.Entry(EARLY, first=TUE, last=TUE, text="a"), ub.Entry(EARLY, first=nxt, last=nxt, text="b"))
        adp.run(ub.remove, EARLY, [TUE, nxt], series=True)
        self.assertEqual(adp.entries, [])

    def test_nothing_left_is_already_done(self):
        with self.assertRaises(ub.AlreadyDone):
            FakeAdp().run(ub.remove, EARLY, [TUE], series=False)

    def test_edit_adds_the_new_hours_before_deleting_and_keeps_adps_end_date(self):
        old = card(repeat="Every Tuesday until Mar 2, 2027", comment="class")
        adp = FakeAdp(old)
        adp.run(ub.edit, EARLY, [TUE], ub.Entry((540, 600), first=TUE, weekdays=frozenset({1})), series=True)
        self.assertEqual([x[0] for x in adp.log], ["add", "delete"])
        self.assertEqual([(e.hours, e.until, e.comment) for e in adp.entries if self.live(e)], [((540, 600), dt.date(2027, 3, 2), "class")])

    def test_edit_can_shorten_a_repeat_with_the_same_hours(self):
        adp = FakeAdp(card(repeat="Every Tuesday Forever"))
        end = dt.date(2027, 1, 5)
        adp.run(ub.edit, EARLY, [TUE, end], ub.Entry(EARLY, first=TUE, weekdays=frozenset({1}), until=end), series=True)
        self.assertEqual([e.until for e in adp.entries if self.live(e)], [end])

    def test_edit_can_move_a_single_day_with_the_same_hours(self):
        adp = FakeAdp(ub.Entry(EARLY, text="old"))
        wed = TUE + dt.timedelta(1)
        adp.run(ub.edit, EARLY, [TUE], ub.Entry(EARLY, first=wed), series=False)
        self.assertEqual([e.first for e in adp.entries], [wed])
        with self.assertRaises(ub.AlreadyDone):
            FakeAdp(ub.Entry(EARLY, text="old")).run(ub.edit, EARLY, [TUE], ub.Entry(EARLY, first=TUE), series=False)

    def test_a_refused_add_goes_in_after_the_delete(self):
        adp = FakeAdp(card("9:00 AM - 12:00 PM", comment="class"), overlaps_ok=False)
        adp.run(ub.edit, (540, 720), [TUE], ub.Entry((540, 660), first=TUE), series=False)
        self.assertEqual([x[0] for x in adp.log], ["delete", "add"])
        self.assertEqual([(e.hours, e.comment) for e in adp.entries], [((540, 660), "class")])

    def test_old_hours_are_put_back_when_the_new_ones_stay_refused(self):
        new = (540, 660)
        adp = FakeAdp(card("9:00 AM - 12:00 PM"), refuse=(new,))
        with self.assertRaisesRegex(wb.ScheduleWriteError, "not changed, the old hours are back"):
            adp.run(ub.edit, (540, 720), [TUE], ub.Entry(new, first=TUE), series=False)
        self.assertEqual([(e.hours, e.first) for e in adp.entries], [((540, 720), TUE)])
        adp = FakeAdp(card("9:00 AM - 12:00 PM"), refuse=(new, (540, 720)))
        with self.assertRaisesRegex(wb.ScheduleWriteError, "old hours are now missing from ADP"):
            adp.run(ub.edit, (540, 720), [TUE], ub.Entry(new, first=TUE), series=False)

    def test_a_series_is_put_back_as_a_series(self):
        new = (60, 480)
        adp = FakeAdp(DAILY, refuse=(new,))
        before = adp.blocked(EARLY)
        with self.assertRaisesRegex(wb.ScheduleWriteError, "not changed"):
            adp.run(ub.edit, EARLY, [TUE], ub.Entry(new, first=TUE, weekdays=frozenset({1})), series=True)
        self.assertEqual(adp.blocked(EARLY), before)

    def test_days_that_cannot_be_added_back_are_named(self):
        with self.assertRaisesRegex(wb.ScheduleWriteError, "now missing from ADP.*2026-12-23 to 2026-12-28.*2026-12-30 to"):
            FakeAdp(RANGE, refuse=(None,)).run(ub.remove, None, [TUE], series=False)

    def test_a_failed_delete_leaves_both_and_says_so(self):
        adp = FakeAdp(card(), fail_delete=True)
        with self.assertRaisesRegex(wb.ScheduleWriteError, "added the new hours, but the old entry"):
            adp.run(ub.edit, EARLY, [TUE], ub.Entry((540, 600), first=TUE), series=False)
        self.assertEqual(len(adp.entries), 2)

    def test_an_entry_that_cannot_be_split_stops_the_edit_before_anything_is_added(self):
        adp = FakeAdp()
        odd = card(repeat="Every 2 weeks on Tuesday Forever")
        with mock.patch.object(adp, "read", return_value=[odd]), self.assertRaises(wb.ScheduleWriteError):
            adp.run(ub.edit, EARLY, [TUE], ub.Entry((540, 600), first=TUE, weekdays=frozenset({1})), series=True)
        self.assertEqual(adp.log, [])


if __name__ == "__main__":
    unittest.main()
