"""ADP Team Schedule: add, change and delete approved unavailability — Issue #431.

ADP has no Edit for unavailability, only Actions › Create unavailability and a
trash icon per entry in a person's day pane. A trash click asks to confirm:

  one-off / date range   "Please confirm …" — Confirm removes the WHOLE entry
  repeating              a choice: today and future | <date> and future | <date> only

ADP refuses a new entry that overlaps one the person already has ("Preference
already present"; the server's reply to Save, seen live 2026-12-23). So:

  edit    add the new entry, then delete the old one — unless they overlap:
          then delete first, add after, and put the old hours back if the add fails
  delete  one ADP entry can cover more than the console asked to remove (a date
          range, "Daily", "Every Monday, Tuesday"): delete it, then add back the rest

A failure after a delete names what is missing from ADP. Entries that can't be
rebuilt (every two weeks, monthly) are refused before anything is clicked.

No add or delete is pressed twice. Every add and delete is confirmed by re-reading the
person's day pane. ``dry_run=True`` fills each form / dialog and cancels it.
"Delete all schedules" in the same pane is never pressed.
"""

from __future__ import annotations

import dataclasses
import datetime as dt
import re
from zoneinfo import ZoneInfo

from skills.adp_run_automation import runner as r
from skills.adp_run_automation import schedule_write_backend as wb

DAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
DAY = 24 * 60
# (start_min, end_min); all day is None. An end past DAY runs into the next day: ADP keeps
# "Sat 4:01 PM - Sun 12:30 AM" as one entry, the grid and the console as two (split at midnight).
Hours = tuple[int, int] | None
MAX_KEEP = 8

_DATE = r"[A-Z][a-z]{2} \d{1,2}, \d{4}"
_CLOCK = r"\d{1,2}:\d{2} [AP]M"
_WEEKLY_RE = re.compile(rf"(Daily|Every ((?:{'|'.join(DAYS)})(?:(?:,| and|, and) (?:{'|'.join(DAYS)}))*)) (?:Forever|until ({_DATE}))", re.I)


class AlreadyDone(Exception):
    """ADP already shows the change; nothing was clicked."""


def hours_of(start: int, end: int) -> Hours:
    """Clock minutes → Hours; an end of 12:00 AM is the midnight closing that day."""
    return start, end or DAY


def _first_day(hours: Hours) -> Hours:
    """The part before midnight: what the grid draws on the entry's own day."""
    return hours and (hours[0], min(hours[1], DAY))


def _parse_date(text: str) -> dt.date:
    return dt.datetime.strptime(text, "%b %d, %Y").date()


@dataclasses.dataclass(frozen=True)
class Entry:
    """One entry to create, or one ADP card. ``known`` is False for a card we can't rebuild."""

    hours: Hours
    first: dt.date | None = None
    last: dt.date | None = None
    weekdays: frozenset[int] = frozenset()
    until: dt.date | None = None
    comment: str = ""
    repeats: bool = False
    known: bool = True
    text: str = ""

    def label(self) -> str:
        hours = "all day" if self.hours is None else " - ".join(wb.fmt_time(m % DAY) for m in self.hours)
        if self.weekdays:
            return f"every {', '.join(DAYS[d][:3] for d in sorted(self.weekdays))} {hours} from {self.first}"
        return f"{self.first}{f' to {self.last}' if self.last and self.last != self.first else ''} {hours}"


def parse_card(card: dict) -> Entry:
    """A day-pane card ({time, repeat, comment}) → Entry."""
    time, repeat, comment = (" ".join((card.get(k) or "").split()) for k in ("time", "repeat", "comment"))
    text = " | ".join((time, repeat, comment))
    clocks = re.fullmatch(rf"({_CLOCK}) - ({_CLOCK})(?: ({_DATE}))?", time)
    night = re.fullmatch(rf"({_DATE}) ({_CLOCK}) - ({_DATE}) ({_CLOCK})", time)
    if night and _parse_date(night[3]) - _parse_date(night[1]) != dt.timedelta(1):
        night = None  # a timed range over several days
    whole = re.fullmatch(rf"All day(?: ({_DATE})(?: - ({_DATE}))?)?", time, re.I)
    if not clocks and not night and not whole:
        return Entry(hours=None, repeats=bool(repeat), known=False, text=text)
    hours = hours_of(wb.parse_clock(clocks[1]), wb.parse_clock(clocks[2])) if clocks else None
    first = last = None
    if night:
        hours = (wb.parse_clock(night[2]), wb.parse_clock(night[4]) + DAY)
        first = last = _parse_date(night[1])
    if repeat:
        m = _WEEKLY_RE.fullmatch(repeat)
        if not m:
            return Entry(hours=hours, comment=comment, repeats=True, known=False, text=text)
        named = [d.lower() for d in re.findall("|".join(DAYS), m[2] or "", re.I)]
        days = frozenset(i for i, d in enumerate(DAYS) if d.lower() in named) or frozenset(range(7))
        return Entry(hours=hours, first=first, weekdays=days, until=_parse_date(m[3]) if m[3] else None,
                     comment=comment, repeats=True, text=text)
    if whole and whole[1]:
        first = _parse_date(whole[1])
        last = _parse_date(whole[2]) if whole[2] else first
    return Entry(hours=hours, first=first, last=last, comment=comment, text=text)


def _matches(e: Entry, hours: Hours, on: dt.date) -> bool:
    """A card we could read that blocks these hours on ``on`` (an unreadable one matches nothing)."""
    if e.hours is not None and e.first is not None and e.first != on:
        return False  # last night's entry, still listed the morning after
    return _first_day(e.hours) == _first_day(hours) and (e.known or e.repeats) and not (hours is None and not e.text.lower().startswith("all day"))


def covers(have: Entry, want: Entry) -> bool:
    """Whether ``have``, seen on ``want.first`` with the same hours, already blocks all of ``want``."""
    if not have.known or (have.hours is None) != (want.hours is None):
        return False
    if want.hours and (have.hours[0] != want.hours[0] or have.hours[1] < want.hours[1]):
        return False
    if want.weekdays:
        return want.weekdays <= have.weekdays and (
            have.until is None or (want.until is not None and have.until >= want.until))
    if want.last is None or want.last == want.first:
        return True
    if have.repeats:
        return len(have.weekdays) == 7 and (have.until is None or have.until >= want.last)
    return have.last is not None and have.last >= want.last


def _on(e: Entry, day: dt.date, seen: dt.date) -> bool:
    """Whether ``e``, a card seen on ``seen`` or an entry to create, starts on ``day``."""
    if e.weekdays:  # a card doesn't say since when it repeats
        return day.weekday() in e.weekdays and (e.repeats or day >= (e.first or seen)) and (e.until is None or day <= e.until)
    return (e.first or seen) <= day <= (e.last or e.first or seen)


def overlaps(old: Entry, new: Entry, seen: dt.date) -> bool:
    """Whether ADP would refuse ``new`` while ``old``, seen on ``seen``, is still there."""
    if not old.known:
        return True
    (a, b), (c, d) = old.hours or (0, DAY), new.hours or (0, DAY)
    start = min(new.first, seen) - dt.timedelta(1)
    end = max(new.last or new.first, old.last or seen, seen) + dt.timedelta(8)
    if old.weekdays and new.weekdays:
        end = max(end, old.first or seen, new.first) + dt.timedelta(8)
    for i in range((end - start).days + 1):
        day = start + dt.timedelta(i)
        if _on(old, day, seen) and any(
            _on(new, day + dt.timedelta(o), new.first) and a < d + o * DAY and c + o * DAY < b for o in (-1, 0, 1)
        ):
            return True
    return False


def _next_on(date: dt.date, weekdays: frozenset[int]) -> dt.date:
    return next(d for d in (date + dt.timedelta(i) for i in range(7)) if d.weekday() in weekdays)


def carve(old: Entry, *, date: dt.date, series: bool, today: dt.date) -> tuple[str | None, list[Entry]]:
    """How to remove ``date`` (``series``: and every later same weekday) from ``old``.

    Returns the delete choice (None | 'one' | 'future') and what must be added back.
    The hours past midnight belong to the next day, so they stay.
    Raises when the rest can't be rebuilt exactly.
    """
    morning: list[Entry] = []
    if old.hours and old.hours[1] > DAY:
        after = date + dt.timedelta(1)
        weekly = old.repeats and series
        morning = [Entry(hours=(0, old.hours[1] - DAY), first=after, comment=old.comment,
                         weekdays=frozenset({after.weekday()}) if weekly else frozenset(),
                         until=old.until + dt.timedelta(1) if weekly and old.until else None)]
    if old.repeats:
        if not series:
            return "one", morning
        if not old.known:
            raise wb.ScheduleWriteError(f"ADP repeats this in a way we can't split ({old.text}) — change it in ADP")
        rest = old.weekdays - {date.weekday()}
        if not rest:
            return "future", morning
        first = _next_on(date + dt.timedelta(1), rest)
        if old.until is not None and first > old.until:
            return "future", morning
        return "future", [*morning, Entry(hours=old.hours, first=first, weekdays=rest, until=old.until, comment=old.comment)]
    if old.first is None or old.first == old.last:
        return None, morning
    if old.hours is not None:
        raise wb.ScheduleWriteError(f"ADP holds this as one timed range ({old.text}) — change it in ADP")
    runs: list[list[dt.date]] = []
    day = max(old.first, today)
    while day <= old.last:
        gone = day == date or (series and day > date and day.weekday() == date.weekday())
        if not gone:
            if runs and runs[-1][1] == day - dt.timedelta(1):
                runs[-1][1] = day
            else:
                runs.append([day, day])
        day += dt.timedelta(1)
    if len(runs) > MAX_KEEP:
        raise wb.ScheduleWriteError(f"removing this would split one ADP entry into {len(runs)} — change it in ADP")
    return None, [Entry(hours=None, first=a, last=b, comment=old.comment) for a, b in runs]


# ── Playwright steps (frame = Team Schedule iframe) ──

# One person's unavailability blocks on one day; marks block ``pick``. Same row / column
# lookup as schedule_write_backend.FIND_SHIFT_JS. ``drawn`` = blocks drawn for anyone.
BLOCKS_JS = r"""
([name, day, pick, restart]) => {
  const norm = e => (e.innerText || '').replace(/\s+/g, ' ').trim();
  document.querySelectorAll('[data-jarvis-unavail]').forEach(e => e.removeAttribute('data-jarvis-unavail'));
  const sc = document.querySelector('.calendar-view') || document.querySelector('.team-work-schedules-list');
  if (restart && sc) sc.scrollTop = 0;
  const drawn = document.querySelectorAll('.calendar-row .unavailability-color').length;
  const dayRe = new RegExp('(^|\\D)' + day + '(\\D|$)');
  const heads = [...document.querySelectorAll('.day-cell.column-header')].filter(h => dayRe.test(norm(h)));
  if (heads.length !== 1) return { error: 'day header matches ' + heads.length };
  const hb = heads[0].getBoundingClientRect(); const hx = hb.x + hb.width / 2;
  const want = name.toLowerCase();
  const rows = [...document.querySelectorAll('.calendar-row')].filter(row => {
    const n = row.querySelector('.worker-name'); const t = n ? norm(n).toLowerCase() : '';
    return t === want || t.startsWith(want + ' ');
  });
  if (rows.length > 1) return { error: 'worker rows ' + rows.length };
  if (!rows.length) {
    if (sc) sc.scrollTop += 400;
    return { row: false, blocks: [], drawn };
  }
  let cell = null, bd = 1e9;
  for (const c of rows[0].querySelectorAll('team-schedule-calendar-day')) {
    const b = c.getBoundingClientRect(); const d = Math.abs(b.x + b.width / 2 - hx);
    if (d < bd) { bd = d; cell = c; }
  }
  if (!cell || bd > hb.width / 2) return { row: true, blocks: [], drawn };
  const blocks = [...cell.querySelectorAll('.detail-section')].filter(e => e.querySelector('.unavailability-color'));
  if (pick != null && blocks[pick]) {
    blocks[pick].scrollIntoView({ block: 'center', inline: 'nearest' });
    blocks[pick].setAttribute('data-jarvis-unavail', '1');
  }
  return { row: true, drawn, blocks: blocks.map(b => {
    const p = b.querySelector('[data-e2e=period-info]'); return p ? norm(p) : norm(b);
  }) };
}
"""

# The open day pane's unavailability cards; numbers each card's own trash icon.
CARDS_JS = r"""
() => {
  const vis = e => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
  const txt = (c, s) => [...c.querySelectorAll(s)].map(e => e.innerText || '').join(' ').replace(/\s+/g, ' ').trim();
  document.querySelectorAll('[data-jarvis-trash]').forEach(e => e.removeAttribute('data-jarvis-trash'));
  return [...document.querySelectorAll('sdf-focus-pane [data-e2e=shift-entry-availability]')].filter(vis)
    .filter(c => /unavailability/i.test(txt(c, '.availability-type')))
    .map((c, i) => {
      const bins = c.querySelectorAll('.delete-icon[role=button]');
      if (bins.length === 1) bins[0].setAttribute('data-jarvis-trash', String(i));
      return { index: i, bins: bins.length, time: txt(c, '.time-period'), repeat: txt(c, '.repeat'),
               comment: txt(c, '.availability-comment') };
    });
}
"""

DIALOG_JS = r"""
() => {
  const d = document.querySelector('work-availability-delete');
  if (!d || !d.querySelector('[data-e2e=save-btn] button')) return null;
  const norm = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  return {
    text: norm(d),
    choices: [...d.querySelectorAll('input[type=radio]')].map(i => {
      const l = d.querySelector(`label[for="${i.id}"]`); return { id: i.id, label: l ? norm(l) : '' };
    }),
    ready: !d.querySelector('[data-e2e=save-btn] button').disabled,
  };
}
"""

_DIALOG = "work-availability-delete"
_PANE = "sdf-focus-pane"


def _goto(page, frame, date: dt.date) -> None:
    wb._back_out(frame, page)
    monday = date - dt.timedelta(days=date.weekday())
    if wb._shown_week(frame) != monday:
        wb.goto_week(frame, page, monday)
        page.wait_for_timeout(2000)


def _day_blocks(page, frame, name: str, date: dt.date, pick: int | None = None) -> list[str]:
    """Block hours ADP draws for this person on this day. Raises if the grid can't be read."""
    info: dict = {}
    for i in range(25):
        info = frame.evaluate(BLOCKS_JS, [" ".join(name.split()), date.day, pick, i == 0])
        if info.get("error"):
            raise wb.ScheduleWriteError(f"can't read {name} on {date} in ADP's grid: {info['error']}")
        if info["row"]:
            break
        page.wait_for_timeout(400)
    if not info["blocks"] and not info["drawn"]:
        raise wb.ScheduleWriteError("ADP's grid shows nobody's unavailability (Filter › Show Unavailability)")
    return info["blocks"]


def _block_hours(text: str) -> Hours:
    m = re.search(rf"({_CLOCK}) - ({_CLOCK})", text)
    return hours_of(wb.parse_clock(m[1]), wb.parse_clock(m[2])) if m else None


def _open_cards(page, frame, name: str, date: dt.date, hours: Hours, *, strict: bool = True) -> list[tuple[int, Entry]]:
    """Open the person's day pane and return its (card number, entry) with these hours.

    Empty (pane closed) when the grid draws no such block. Raises when it draws one the
    pane doesn't list the same way (``strict=False``: empty then too).
    """
    hours = _first_day(hours)
    _goto(page, frame, date)
    picks = [i for i, b in enumerate(_day_blocks(page, frame, name, date)) if _block_hours(b) == hours]
    if not picks:
        return []
    cards: list[dict] = []
    for _ in range(4):
        _day_blocks(page, frame, name, date, picks[0])
        page.wait_for_timeout(500)
        frame.locator("[data-jarvis-unavail='1'] .unavailability-color").first.click(timeout=8000)
        if wb._wait_for(page, lambda: bool(frame.evaluate(CARDS_JS)), 8.0):
            page.wait_for_timeout(500)
            cards = frame.evaluate(CARDS_JS)
            break
        wb._back_out(frame, page)
    pane = wb._pane_text(frame)
    if name.split(",")[0].strip().lower() not in pane.lower():
        wb._back_out(frame, page)
        raise wb.ScheduleWriteError(f"the day pane is not {name}'s: {pane[:160]!r}")
    found = [(c["index"], parse_card(c)) for c in cards if c["bins"] == 1]
    hits = [(i, e) for i, e in found if _matches(e, hours, date)]
    if not hits:
        wb._back_out(frame, page)
        if not strict:
            return []
        if hours and hours[0] == 0 and any(e.hours and e.hours[1] == DAY + hours[1] for _i, e in found):
            raise wb.ScheduleWriteError(
                f"these hours are the end of an entry that starts the evening before — change {date - dt.timedelta(1):%b %-d} instead")
        listed = "; ".join(e.text for _i, e in found) or "none"
        raise wb.ScheduleWriteError(f"ADP holds {name}'s {date} hours differently (entries: {listed}) — change it in ADP")
    return hits


def read_entries(page, frame, name: str, date: dt.date, hours: Hours, *, strict: bool = True) -> list[Entry]:
    """Read-only: the ADP entries behind this person's block with these hours on this day."""
    hits = _open_cards(page, frame, name, date, hours, strict=strict)
    wb._back_out(frame, page)
    return [e for _i, e in hits]


def _settles(page, frame, check) -> bool:
    """``check`` turning true, re-reading for a while and then once more on a re-opened week."""
    for attempt in range(6):
        page.wait_for_timeout(2500)
        if attempt == 4:
            r._goto_next_week(page, frame)
        if check():
            return True
    return False


def _fill_date(page, frame, picker: str, date: dt.date) -> None:
    box = frame.locator(f"{_PANE} [data-e2e={picker}] input").first
    want = wb.fmt_date(date.isoformat())
    box.fill(want, timeout=5000)
    box.press("Tab")
    page.wait_for_timeout(400)
    got = box.input_value(timeout=3000)
    if got != want:
        raise wb.ScheduleWriteError(f"ADP's {picker} shows {got!r}, not {want}")


# Reads every radio afresh: picking one can make ADP redraw the group. ``key`` = id, value or label.
RADIO_JS = r"""
(radios, key) => {
  const text = e => ((e.closest('.vdl-radio') || e.parentElement).textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const hit = radios.find(e => e.id === key) || radios.find(e => e.value === key) || radios.find(e => text(e).startsWith(key));
  if (hit && hit.checked) return { ok: true };
  if (hit) hit.click();
  return { ok: false, seen: radios.map(e => `${e.id}|${e.value}|${text(e)}|${e.checked}|${e.disabled}`) };
}
"""


def _pick_radio(page, frame, scope: str, key: str) -> None:
    """ADP hides the real input off-screen, where a mouse click can't reach it."""
    state: dict = {}

    def picked() -> bool:
        nonlocal state
        state = frame.locator(f"{scope} input[type=radio]").evaluate_all(RADIO_JS, key)
        return state["ok"]

    if not wb._wait_for(page, picked, 8.0, 400):
        raise wb.ScheduleWriteError(f"could not pick {key!r} in ADP (choices: {state.get('seen')})")


def _form_week(first: dt.date, today: dt.date) -> dt.date:
    """The Monday to open Create unavailability from. ADP refuses dates before today's weekday
    in the week on screen (on a Wednesday, a later week's Mon and Tue), so open the week before."""
    monday = first - dt.timedelta(first.weekday())
    return max(monday - dt.timedelta(7), today - dt.timedelta(today.weekday()))


def _pick_person(page, frame, name: str, first: dt.date) -> None:
    """Create unavailability, step 1: date and person, then Next."""
    box = frame.locator(f"{_PANE} sdf-date-picker input").first
    box.fill(wb.fmt_date(first.isoformat()), timeout=5000)
    box.press("Tab")
    options = wb._settled_picker(frame, page)
    pick = wb.match_employee([o["name"] for o in options], name)
    if pick is None:
        raise wb.ScheduleWriteError(f"ADP doesn't offer {name} for unavailability on {first}")
    value = next(o["value"] for o in options if o["name"] == pick)
    frame.locator(f"input[name=employeeGroup][value='{value}']").check(force=True, timeout=5000)
    ready = wb._visible_button(frame, r"^\s*Next\b")
    if ready is None or not wb._wait_for(page, lambda: ready.get_attribute("aria-disabled") != "true", 5.0):
        raise wb.ScheduleWriteError(f"ADP keeps Next off for {name} on {first}: {wb._pane_text(frame)[:120]!r}")
    wb._click(frame, r"^\s*Next\b", what="Next")


def _fill_form(page, frame, e: Entry) -> None:
    """Create unavailability, step 2."""
    if e.hours is not None:
        switch = frame.locator(f"{_PANE} sdf-switch [role=switch]").first
        if switch.get_attribute("aria-checked", timeout=5000) == "true":
            switch.click(timeout=5000)
        if not wb._wait_for(page, lambda: switch.get_attribute("aria-checked") == "false", 5.0):
            raise wb.ScheduleWriteError("could not turn off All day")
    _fill_date(page, frame, "start-date-picker", e.first)
    # Before Repeats, which locks the end date.
    ends_next_day = e.hours is not None and e.hours[1] >= DAY
    _fill_date(page, frame, "end-date-picker", (e.last or e.first) + dt.timedelta(ends_next_day))
    if e.hours is not None:
        wb._fill_times(frame, page, *(m % DAY for m in e.hours))
    if e.weekdays:
        frame.locator(f"{_PANE} sdf-select-simple").first.click(timeout=5000)
        page.wait_for_timeout(800)
        frame.locator("sdf-select-item[aria-label='Every Week']").first.click(timeout=5000)
        page.wait_for_timeout(1000)
        for i, day in enumerate(DAYS):
            box = frame.locator(f"{_PANE} sdf-checkbox[aria-label='{day[:3]}']").first
            want = "true" if i in e.weekdays else "false"
            if box.get_attribute("aria-checked", timeout=5000) != want:
                box.click(timeout=5000)
            if not wb._wait_for(page, lambda: box.get_attribute("aria-checked") == want, 5.0):
                raise wb.ScheduleWriteError(f"could not set {day} in Repeats on")
        choice = "date" if e.until else "forever"
        _pick_radio(page, frame, _PANE, choice)
        page.wait_for_timeout(500)
        if e.until:
            _fill_date(page, frame, "custom-date-picker", e.until)
    if e.comment:
        frame.locator(f"{_PANE} textarea").first.fill(e.comment[:250], timeout=5000)


def _ready_form(page, frame, name: str, e: Entry):
    """Open Create unavailability and fill it up to, not including, Save. Returns the Save button."""
    _goto(page, frame, _form_week(e.first, dt.datetime.now(ZoneInfo("America/Chicago")).date()))
    wb._open_action(frame, page, "Create unavailability")
    _pick_person(page, frame, name, e.first)
    frame.locator(f"{_PANE} [data-e2e=start-date-picker] input").first.wait_for(state="visible", timeout=8000)
    page.wait_for_timeout(800)
    _fill_form(page, frame, e)
    save = frame.locator(f"{_PANE} sdf-button[data-e2e=save-btn]").first
    if not wb._wait_for(page, lambda: save.get_attribute("aria-disabled") != "true", 5.0):
        raise wb.ScheduleWriteError(f"ADP won't save {e.label()}: {wb._pane_text(frame)[:200]!r}")
    return save


def _refusal(status: int, body: str) -> str | None:
    """ADP's own words when its reply to Save is an error. It replies 200 to those too."""
    if '"messageTypeCode":"error"' in body.replace(" ", ""):
        return "; ".join(re.findall(r'"messageText"\s*:\s*"([^"]+)"', body)) or "an error without a message"
    return f"HTTP {status}" if status >= 400 else None


def _save(page, frame, button) -> str | None:
    """Press Save once and wait for ADP's reply. Returns why it refused, None when it didn't."""
    replies: list = []

    def replied(response) -> None:
        if response.request.method != "GET" and "/work-availability" in response.url:
            replies.append(response)

    page.on("response", replied)
    try:
        button.click(timeout=8000)
        wb._wait_for(page, lambda: bool(replies), 15.0, 500)
        page.wait_for_timeout(500)
        for reply in replies:
            try:
                body = reply.text()
            except Exception as exc:  # noqa: BLE001 — the re-read decides
                body = type(exc).__name__
            print(f"[unavail_write] save reply {reply.status} {body[:300]!r}")
            why = _refusal(reply.status, body)
            if why:
                return why
        wb._wait_for(page, lambda: not wb._pane_open(frame), 10.0, 500)
    finally:
        page.remove_listener("response", replied)
    return None


def _leave_form(page, frame) -> None:
    """Close the form after a refused Save; Escape alone doesn't close it then."""
    cancel = wb._visible_button(frame, r"^\s*Cancel\s*$")
    if cancel is not None:
        cancel.click(timeout=5000)
        page.wait_for_timeout(900)
    wb._back_out(frame, page)


def add(page, frame, name: str, e: Entry, *, dry_run: bool = False) -> None:
    """Create one entry; confirmed on the person's day pane. AlreadyDone when an ADP entry
    already blocks all of it."""
    # Not strict: last night's entry may already draw these early hours on the grid.
    have = read_entries(page, frame, name, e.first, e.hours, strict=False)
    if any(covers(h, e) for h in have):
        raise AlreadyDone("ADP already shows this unavailability")
    try:
        try:
            save = _ready_form(page, frame, name, e)
        except Exception as exc:  # noqa: BLE001 — a slow form; nothing is saved before Save, so fill it once more
            print(f"[unavail_write] form not ready ({type(exc).__name__}: {str(exc)[:160]!r}), again; pane {wb._pane_text(frame)[:200]!r}")
            save = _ready_form(page, frame, name, e)
        print(f"[unavail_write] form ready {name}: {e.label()} dry_run={dry_run}")
        if dry_run:
            wb._back_out(frame, page)
            return
        refused = _save(page, frame, save)
    except Exception:
        wb._back_out(frame, page)
        raise
    if refused:
        try:
            _leave_form(page, frame)
        except Exception as exc:  # noqa: BLE001 — the refusal is the news
            print(f"[unavail_write] form still open after the refusal ({type(exc).__name__}): {wb._pane_text(frame)[:200]!r}")
        raise wb.ScheduleWriteError(f"ADP refused {e.label()}: {refused}")
    wb._back_out(frame, page)
    if not _settles(page, frame, lambda: len(read_entries(page, frame, name, e.first, e.hours, strict=False)) > len(have)):
        raise wb.UnconfirmedSave(f"ADP doesn't show the new entry ({e.label()}) after Save — check ADP before adding it again")


def pick_choice(choices: list[dict], *, date: dt.date, how: str | None) -> str | None:
    """Radio id for ``how`` ('one' | 'future') on exactly ``date``; None when nothing is to be picked."""
    if how is None:
        if choices:
            raise wb.ScheduleWriteError(f"ADP asked which dates to delete for a one-off: {[c['label'] for c in choices]}")
        return None
    label = f"Delete {date:%b} {date.day}, {date.year}{' and future' if how == 'future' else ''} unavailability"
    hits = [c["id"] for c in choices if c["label"].lower().replace(" 0", " ") == label.lower()]
    if len(hits) != 1:
        raise wb.ScheduleWriteError(f"ADP doesn't offer {label!r}: {[c['label'] for c in choices]}")
    return hits[0]


def _delete_card(page, frame, name: str, date: dt.date, old: Entry, how: str | None, *, dry_run: bool) -> None:
    hits = _open_cards(page, frame, name, date, old.hours)
    same = [i for i, e in hits if e.text == old.text]
    if not same:
        wb._back_out(frame, page)
        raise wb.ScheduleWriteError(f"the entry changed while we worked ({old.text})")
    try:
        frame.locator(f"[data-jarvis-trash='{same[0]}']").first.click(timeout=5000)
        if not wb._wait_for(page, lambda: frame.evaluate(DIALOG_JS) is not None, 8.0):
            raise wb.ScheduleWriteError("ADP's delete confirmation did not open")
        page.wait_for_timeout(500)
        dialog = frame.evaluate(DIALOG_JS)
        radio = pick_choice(dialog["choices"], date=date, how=how)
        if radio:
            _pick_radio(page, frame, _DIALOG, radio)
        if not wb._wait_for(page, lambda: (frame.evaluate(DIALOG_JS) or {}).get("ready"), 5.0):
            raise wb.ScheduleWriteError(f"ADP's Confirm stayed off: {dialog['text'][:200]!r}")
        print(f"[unavail_write] delete ready {name} {date} how={how} entry={old.text!r} dry_run={dry_run}")
        if dry_run:
            _cancel_dialog(page, frame)
            wb._back_out(frame, page)
            return
        frame.locator(f"{_DIALOG} [data-e2e=save-btn] button").first.evaluate("b => b.click()")
        wb._wait_for(page, lambda: frame.evaluate(DIALOG_JS) is None, 15.0, 500)
    except Exception:
        _cancel_dialog(page, frame)
        wb._back_out(frame, page)
        raise
    _cancel_dialog(page, frame)
    wb._back_out(frame, page)

    def fewer() -> bool:
        return sum(e.text == old.text for e in read_entries(page, frame, name, date, old.hours)) < len(same)

    if not _settles(page, frame, fewer):
        raise wb.UnconfirmedSave(f"ADP still shows the entry after Delete ({old.text}) — check ADP")


def _cancel_dialog(page, frame) -> None:
    """Close the delete confirmation if it is still open. Raises when it won't close."""
    if frame.evaluate(DIALOG_JS) is None:
        return
    # The adp-button wrapper swallows a mouse click; its inner button takes a DOM click.
    frame.locator(f"{_DIALOG} [data-e2e=cancel-btn] button").first.evaluate("b => b.click()")
    if not wb._wait_for(page, lambda: frame.evaluate(DIALOG_JS) is None, 6.0):
        raise wb.ScheduleWriteError("could not close ADP's delete confirmation")


def _is(e: Entry, new: Entry | None, on: dt.date) -> bool:
    """``e``, a card on day ``on``, is the entry ``new``. A one-day card doesn't show its date."""
    if new is None or e.hours != new.hours or not e.known or bool(new.weekdays) != e.repeats:
        return False
    if new.weekdays:
        return (e.weekdays, e.until) == (new.weekdays, new.until)
    return (e.first or on, e.last or on) == (new.first, new.last or new.first)


def _removed(old: Entry, *, date: dt.date, series: bool) -> Entry:
    """What a delete took away, as one entry: ``date``, for ``series`` every later same weekday too."""
    hours = _first_day(old.hours)
    end = old.until if old.repeats else old.last or date
    if series and (end is None or end >= date + dt.timedelta(7)):
        return Entry(hours=hours, first=date, weekdays=frozenset({date.weekday()}), until=end, comment=old.comment)
    return Entry(hours=hours, first=date, comment=old.comment)


def _add_back(page, frame, name: str, entries: list[Entry], *, dry_run: bool = False) -> list[str]:
    """Add each entry, the widest first so it covers the narrower ones. Returns what failed and why."""
    failed = []
    for e in sorted(entries, key=lambda e: (len(e.weekdays), e.until or dt.date.max), reverse=True):
        try:
            add(page, frame, name, e, dry_run=dry_run)
        except AlreadyDone:
            pass
        except Exception as exc:  # noqa: BLE001 — still add the others
            failed.append(f"{e.label()} ({type(exc).__name__}: {exc})")
    return failed


def remove(page, frame, name: str, hours: Hours, dates: list[dt.date], *, series: bool, today: dt.date,
           spare: Entry | None = None, gone: list[Entry] | None = None, dry_run: bool = False) -> None:
    """Remove these hours on ``dates[0]`` — or, for ``series``, on it and every later same weekday.

    ``dates``: every date the console saw the series on. One series there can be several ADP
    entries, so each date is checked. ``spare`` is the replacement an edit just added.
    ``gone`` collects what was taken out of ADP. AlreadyDone when nothing was there to remove.
    """
    gone = [] if gone is None else gone
    done = 0
    for date in dates:
        olds = [e for e in read_entries(page, frame, name, date, hours) if not _is(e, spare, date)]
        # Every plan before the first click: carve refuses what can't be rebuilt.
        plans = [(old, *carve(old, date=date, series=series, today=today)) for old in olds]
        if not dry_run and any(rest for *_, rest in plans):
            print(f"[unavail_write] adding back {name}: {'; '.join(e.label() for *_, rest in plans for e in rest)}")
        keep: list[Entry] = []
        broke: Exception | None = None
        for old, how, rest in plans:
            try:
                _delete_card(page, frame, name, date, old, how, dry_run=dry_run)
            except wb.UnconfirmedSave as exc:  # it may be gone: ADP refuses the rest if it isn't
                keep += rest
                broke = exc
                break
            except Exception as exc:  # noqa: BLE001 — raised below, once the rest is back
                broke = exc
                break
            keep += rest
            if not dry_run:
                gone.append(_removed(old, date=date, series=series))
            done += 1
        missing = _add_back(page, frame, name, keep, dry_run=dry_run)
        if missing:
            raise wb.ScheduleWriteError(
                f"{'could not fill in' if dry_run else 'deleted the old entry, but these are now missing from ADP — add them there'}:"
                f" {'; '.join(missing)}") from broke
        if broke:
            raise broke
        if dry_run and done:
            break
    if not done:
        raise AlreadyDone("already gone from ADP")


def edit(page, frame, name: str, hours: Hours, dates: list[dt.date], new: Entry, *, series: bool, today: dt.date,
         dry_run: bool = False) -> None:
    """Replace those hours with ``new``. Keeps the old comment, and ADP's own end date when a
    repeating ``new`` has none."""
    olds = read_entries(page, frame, name, dates[0], hours)
    if not olds:
        raise wb.ScheduleWriteError("the entry is no longer in ADP")
    for old in olds:
        carve(old, date=dates[0], series=series, today=today)  # refuse before anything is clicked
    if new.weekdays and new.until is None and all(o.until for o in olds):
        new = dataclasses.replace(new, until=max(o.until for o in olds))
    new = dataclasses.replace(new, comment=next((o.comment for o in olds if o.comment), ""))
    if any(_is(o, new, dates[0]) for o in olds):
        raise AlreadyDone("ADP already shows this unavailability")

    # A series can continue in later ADP entries that aren't in ``olds``.
    later = [Entry(hours=hours, first=dates[0], weekdays=frozenset({dates[0].weekday()}))] if series else []
    if not any(overlaps(o, new, dates[0]) for o in [*olds, *later]):
        try:
            add(page, frame, name, new, dry_run=dry_run)
        except AlreadyDone:
            pass
        try:
            remove(page, frame, name, hours, dates, series=series, today=today, spare=new, dry_run=dry_run)
        except AlreadyDone:
            pass
        except Exception as exc:
            if dry_run:
                raise
            raise wb.ScheduleWriteError(
                f"added the new hours, but the old entry may still be in ADP — delete it there ({type(exc).__name__}: {exc})"
            ) from exc
        return

    gone: list[Entry] = []
    print(f"[unavail_write] overlapping edit {name}: delete {'; '.join(o.text for o in olds)}, then add {new.label()}")
    try:
        remove(page, frame, name, hours, dates, series=series, today=today, gone=gone, dry_run=dry_run)
        try:
            add(page, frame, name, new, dry_run=dry_run)
        except AlreadyDone:
            pass
    except Exception as exc:
        if dry_run or not gone:
            raise
        print(f"[unavail_write] edit failed, putting back {name}: {'; '.join(e.label() for e in gone)}")
        missing = _add_back(page, frame, name, gone)
        raise wb.ScheduleWriteError(
            (f"the old hours are now missing from ADP — add them there: {'; '.join(missing)}; " if missing
             else "not changed, the old hours are back in ADP: ") + f"{type(exc).__name__}: {exc}") from exc
