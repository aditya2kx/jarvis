"""Shift coverage and store hours, from the schedule and the clock-ins.

A shift is covered when enough people were in while it ran, whoever they were. Coming in late counts only for
the time the store was short because of it; leaving early never counts.

The day's hours come from Square when it shows a change; otherwise the store opened when the first of the crew
clocked in and closed when the last one left. A short clock-in outside someone's shift is a meeting or office
work, not crew on the floor. The schedule and the timecards share no id, so people are matched by name.
"""

from __future__ import annotations

import datetime
import re
from collections import defaultdict
from typing import NamedTuple

from cloud.store_tasks import model

STEP = 5  # minutes
HOURS_SLACK = 15  # clocking in a few minutes past opening is not a change of hours
NOT_CREW = 120  # a clock-in shorter than this, by someone not scheduled then
SOURCE = "Timecards"


class Span(NamedTuple):
    start: int
    end: int
    who: str
    name: str


def clock(minute: int) -> str:
    h, m = divmod(minute, 60)
    return f"{(h - 1) % 12 + 1}{f':{m:02d}' if m else ''} {'AM' if h % 24 < 12 else 'PM'}"


def hhmm(minute: int) -> str:
    return f"{minute // 60:02d}:{minute % 60:02d}"


def when(day: str, start: int, end: int) -> str:
    a, b = clock(start), clock(end)
    if a[-2:] == b[-2:]:
        a = a[:-3]
    return f"{datetime.date.fromisoformat(day):%a} {a} – {b}"


def length(minutes: int) -> str:
    h, m = divmod(minutes, 60)
    return " ".join([*([f"{h} hr"] if h else []), *([f"{m} min"] if m or not h else [])])


def first_name(name: str) -> str:
    """'Last, First Middle' or 'First Last' → 'First'."""
    last, comma, first = name.partition(",")
    return ((first if comma else last).split() or [name])[0]


def person(name: str) -> str:
    """One key for 'Reyes, Jo A' and 'Jo Reyes'."""
    return "-".join(sorted(model.name_tokens(name)))


def schedule(rows: list[dict]) -> dict[str, list[Span]]:
    """``{"date", "name", "ranges"}`` → the day's shifts."""
    out: dict[str, list[Span]] = defaultdict(list)
    for r in rows:
        out[r["date"]] += [Span(a, b, person(r["name"]), r["name"]) for a, b in model.parse_ranges(r["ranges"])]
    return out


def punches(rows: list[dict]) -> dict[str, list[Span]]:
    """``{"date", "name", "in", "out"}`` with 24-hour times. One still open is left out."""
    minute = lambda t: int(t.split(":")[0]) * 60 + int(t.split(":")[1])
    out: dict[str, list[Span]] = defaultdict(list)
    for r in rows:
        if r["in"] and r["out"]:
            a, b = minute(r["in"]), minute(r["out"])
            out[r["date"]].append(Span(a, b if b > a else b + 1440, person(r["name"]), r["name"]))
    return out


def crew(planned: list[Span], worked: list[Span]) -> list[Span]:
    return [p for p in worked if p.end - p.start >= NOT_CREW or any(s.who == p.who and s.start < p.end and s.end > p.start for s in planned)]


def _on(spans: list[Span], t: int) -> int:
    return sum(s.start <= t < s.end for s in spans)


def _short(planned: list[Span], worked: list[Span], a: int, b: int) -> tuple[int, int]:
    """The longest stretch in a–b with fewer people in than planned: (minutes, start)."""
    best = run = at = began = 0
    for t in range(a, b, STEP):
        if _on(worked, t) < _on(planned, t):
            began = began if run else t
            run += STEP
            if run > best:
                best, at = run, began
        else:
            run = 0
    return best, at


def shift_items(store: str, day: str, planned: list[Span], worked: list[Span]) -> list[dict]:
    out = []
    for s in sorted(planned):
        own = [p for p in worked if p.who == s.who and p.start < s.end and p.end > s.start]
        item = {"id": f"{day}-{s.who}-{hhmm(s.start)}", "date": day, "source": SOURCE, "store": store, "state": "counts"}
        name, span = first_name(s.name), when(day, s.start, s.end)
        if own:
            arrived = min(p.start for p in own)
            short, _ = _short(planned, worked, s.start, min(arrived, s.end))
            if short:
                late = arrived - s.start
                out.append({**item, "title": f"{name} started {length(late)} late, {span}", "lateMinutes": min(short, late), "hours": [hhmm(s.start), hhmm(arrived)],
                            "detail": f"Enough people were in for all but {length(short)}" if short + STEP < late else ""})
            continue
        short, at = _short(planned, worked, s.start, s.end)
        others = [p for p in worked if p.who != s.who and p.start < s.end and p.end > s.start
                  and not any(q.who == p.who and q.start < p.end and q.end > p.start for q in planned)]
        if short:
            item |= {"title": f"{name}, {span}", "detail": "No clock-in", "hours": [hhmm(s.start), hhmm(s.end)]}
            if others:
                item |= {"detail": f"No clock-in. {first_name(others[0].name)} came in, but the store was short for {length(short)} from {clock(at)}", "lateMinutes": short}
            out.append(item)
        elif others:
            out.append({**item, "title": f"{first_name(others[0].name)} took {name}'s shift, {span}", "detail": "", "state": "covered", "hours": [hhmm(s.start), hhmm(s.end)]})
        else:
            out.append({**item, "title": f"{name}, {span}", "detail": "No clock-in, but enough people were in", "state": "covered", "hours": [hhmm(s.start), hhmm(s.end)]})
    return out


def hours_item(store: str, day: str, usual: tuple[int, int], worked: list[Span], posted: tuple[int, int] | str | None = None) -> dict | None:
    """How the day differed from the store's usual hours; None when it did not. ``posted`` is what Square showed
    for the day: hours, ``"closed"``, or None when it was not read."""
    opens, closes = usual
    item = {"id": f"{day}-hours", "date": day, "source": SOURCE, "store": store, "state": "counts", "detail": ""}
    if posted == "closed" or not worked:
        return {**item, "title": "Closed all day", "hours": [hhmm(opens), hhmm(closes)]}
    first, last = min(p.start for p in worked), max(p.end for p in worked)
    around = {"open": "around ", "close": "around "}
    if posted and posted[0] > opens and posted[0] >= first - HOURS_SLACK:
        first, around["open"] = posted[0], ""
    if posted and posted[1] < closes:
        last, around["close"] = posted[1], ""
    late, early = first > opens + HOURS_SLACK, last < closes - HOURS_SLACK
    if not late and not early:
        return None
    said = [*([f"Opened {around['open'] or 'at '}{clock(first)} instead of {clock(opens)}"] if late else []),
            *([f"{'closed' if late else 'Closed'} {around['close'] or 'at '}{clock(last)} instead of {clock(closes)}"] if early else [])]
    return {**item, "title": " and ".join(said), "hours": [hhmm(opens if late else last), hhmm(first if late and not early else closes)]}


def month_facts(store: str, days: list[str], planned: dict[str, list[Span]], worked: dict[str, list[Span]],
                usual: list[tuple[int, int] | None], note: str, posted: dict[str, tuple[int, int] | str] | None = None) -> dict:
    """Both parts of the goal for the days whose timecards are in. ``usual`` is open and close per weekday, Monday first."""
    shifts, hours = [], []
    worked = {d: crew(planned.get(d, []), worked.get(d, [])) for d in days}
    for day in days:
        shifts += shift_items(store, day, planned.get(day, []), worked[day])
        normal = usual[datetime.date.fromisoformat(day).weekday()]
        if normal and (item := hours_item(store, day, normal, worked[day], (posted or {}).get(day))):
            hours.append(item)
    return {"shifts": {"items": shifts, "by_store": {store: {"total": sum(len(planned.get(d, [])) for d in days), "note": note}}},
            "hours": {"items": hours, "by_store": {store: {"note": "Every change from the usual hours shows up here, holidays too."}}}}
