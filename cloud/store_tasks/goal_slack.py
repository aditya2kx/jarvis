"""The Slack message behind a flagged shift or a change of store hours, for Goals & bonus.

A link only adds context: it never excuses or counts anything. A wrong link is worse than none, so a message is
used only when its author, its wording and the day it is about all fit; anything unclear is left without a link.
Only the link and how long before it was posted are kept, never what was written.
"""

from __future__ import annotations

import datetime
import json
import os
import pathlib
import re
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

from cloud.store_tasks import goal_shifts, model

TZ = ZoneInfo("America/Chicago")
PROFILES = pathlib.Path(__file__).resolve().parents[2] / "agents/bhaga/knowledge-base/store-profiles"
SITE = "https://palmettosuperfoods.slack.com/archives"
LOOK_BACK = 14  # days before the day it is about
SMALL_HOURS = 4  # "tomorrow" written at 2 AM means after getting some sleep: the same date

DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
_WEEKDAY = re.compile(r"\b(mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\b")
_DATE = re.compile(r"\b(\d{1,2})/(\d{1,2})\b")
_NAMED = re.compile(rf"\b({'|'.join(MONTHS)})[a-z]*\.? (\d{{1,2}})(?:st|nd|rd|th)?\b(?!:)")
_ORDINAL = re.compile(r"\bthe (\d{1,2})(?:st|nd|rd|th)\b")

NOT = r"(?:can(?:'?t|not| not)|won'?t|unable|not (?:be |going to be |gonna be )?able|not going to|not gonna)"
AWAY = re.compile(
    rf"\b{NOT}\b[^.!?\n]{{0,40}}\b(?:come|make it|work|be there|be in)\b"
    r"|\b(?:cover|take|pick up|have|swap)\b[^.!?\n]{0,12}\bmy\b[^.!?\n]{0,40}\bshift\b"
    r"|\bcall(?:ing)? (?:out|in sick)\b|\bnot coming in\b|\b(?:if|idk)\b[^.!?\n]{0,25}\bable to come in\b")
LATE = re.compile(r"\b(?:be|am|i'?m|running|come|coming in|arrive|get there)\b[^.!?\n]{0,20}\blate\b|\brunning behind\b|\bstuck in traffic\b")
HOURS = re.compile(
    r"\bclosed\b|\bclos(?:e|es|ing)\b[^.!?\n]{0,12}\b(?:early|at \d)|\bopen(?:s|ing)?\b[^.!?\n]{0,12}\b(?:late|at \d)|\bstore hours\b")


def _get(path: str, query: dict) -> dict:
    req = urllib.request.Request(f"{os.environ['STORE_TASKS_SLACK_URL'].rstrip('/')}{path}?{urllib.parse.urlencode(query)}",
                                 headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def places(store: str) -> tuple[list[str], str]:
    """The store's running and shift coverage channels, and the owner's Slack account."""
    s = json.loads((PROFILES / f"{store}.json").read_text())["slack"]
    return [s["running_channel"]["id"], s["shift_coverage_channel"]["id"]], s["operator_user_id"]


def read(channels: list[str], since: datetime.date, get=_get) -> list[dict]:
    """What people wrote in the channels since then, oldest first. The Slack bridge owns the token."""
    oldest = datetime.datetime.combine(since, datetime.time(), TZ).timestamp()
    out = []
    for channel in channels:
        cursor = ""
        while True:
            page = get("/internal/messages", {"channel": channel, "oldest": oldest, "cursor": cursor})
            out += [{"at": datetime.datetime.fromtimestamp(float(m["ts"]), TZ), "user": m["user"], "text": plain(m["text"]), "raw": m["text"],
                     "link": f"{SITE}/{channel}/p{m['ts'].replace('.', '')}"} for m in page["messages"] if m["user"]]
            cursor = page.get("next_cursor")
            if not cursor:
                break
    return sorted(out, key=lambda m: m["at"])


def plain(text: str) -> str:
    return re.sub(r"<[^>]*>|[*_~]", "", text).replace("’", "'").lower()


def days_named(text: str, at: datetime.datetime) -> set[datetime.date]:
    """Every day a message names, as seen from when it was written. A weekday is the next one, today included."""
    today, out = at.date(), set()
    day = datetime.timedelta(days=1)
    if re.search(r"\b(?:today|tonight|this (?:morning|afternoon|evening))\b", text):
        out.add(today)
    if re.search(r"\b(?:tomorrow|tmrw?|tmw)\b", text):
        out.add(today if at.hour < SMALL_HOURS else today + day)
    if re.search(r"\byesterday\b", text):
        out.add(today - day)
    dated = [(int(m), int(d)) for m, d in _DATE.findall(text)] + [(MONTHS.index(m) + 1, int(d)) for m, d in _NAMED.findall(text)]
    dated += [(None, int(d)) for d in _ORDINAL.findall(text)]
    for month, number in dated:
        near = (today + n * day for n in range(-LOOK_BACK, 60))
        found = next((d for d in near if d.day == number and month in (None, d.month)), None)
        if found:
            out.add(found)
    exact = {d.weekday() for d in out}
    for name in _WEEKDAY.findall(text):
        weekday = next(i for i, d in enumerate(DAYS) if d.startswith(name[:3]))
        if weekday not in exact:  # "Tuesday the 22nd" is one day
            out.add(today + (weekday - today.weekday()) % 7 * day)
    return out


def about_shift(m: dict, day: datetime.date) -> bool:
    """The person wrote they can't come in or will be late, about this day and no other."""
    return bool(AWAY.search(m["text"]) or LATE.search(m["text"])) and (days_named(m["text"], m["at"]) or {m["at"].date()}) == {day}


def about_hours(m: dict, day: datetime.date) -> bool:
    """A line about opening or closing that is about this day; a line naming no day belongs to the one named above it."""
    current = {m["at"].date()}
    for line in m["text"].splitlines():
        current = days_named(line, m["at"]) or current
        if day in current and HOURS.search(line):
            return True
    return False


def _before(at: datetime.datetime, start: datetime.datetime) -> str:
    if at >= start:
        return "after the start"
    days, minutes = (start.date() - at.date()).days, int((start - at).total_seconds() // 60)
    if days > 1:
        return f"{days} days before"
    if days == 1 and minutes >= 12 * 60:
        return "the day before"
    return f"{goal_shifts.length(minutes if minutes < 60 else round(minutes / 60) * 60)} before"


def find(shifts: list[dict], hours: list[dict], messages: list[dict], people: list[dict], leads: set[str]) -> dict[str, dict]:
    """``{item id: {"links", "note"}}``. ``people``: staff with their Slack account. ``leads``: whose word on store
    hours is taken, the owner's and the managers'."""
    out = {}
    for item in shifts:
        day = datetime.date.fromisoformat(item["date"])
        who, start = item["id"][11:-6], datetime.datetime.combine(day, datetime.time.fromisoformat(item["id"][-5:]), TZ)
        staff = model.match_staff(who.replace("-", " "), people)
        end = datetime.datetime.combine(day, datetime.time(23, 59), TZ)
        said = [m for m in messages if staff and m["user"] == staff.get("slack_id") and start - datetime.timedelta(days=LOOK_BACK) <= m["at"] <= end
                and about_shift(m, day)]
        if said:
            out[item["id"]] = {"links": [said[0]["link"]], "note": f"Wrote in Slack {_before(said[0]['at'], start)}"}
    for item in hours:
        day = datetime.date.fromisoformat(item["date"])
        said = [m for m in messages if m["user"] in leads and 0 <= (day - m["at"].date()).days <= LOOK_BACK and about_hours(m, day)]
        if said:
            early = (day - said[-1]["at"].date()).days
            when = "the same day" if not early else "the day before" if early == 1 else f"{early} days before"
            out[item["id"]] = {"links": [said[-1]["link"]], "note": f"Posted in Slack {when}"}
    return out


def merge(saved: dict, found: dict, months: list[str]) -> dict:
    """What was matched by hand always stays, and so do months not read this time."""
    keep = {k: v for k, v in saved.items() if v.get("by_hand") or k[:7] not in months}
    return {**found, **keep}
