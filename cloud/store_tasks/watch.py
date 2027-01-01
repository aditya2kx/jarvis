"""Tells the owner on Slack when something here stops working, and again when it is back.

Checked with every tick, by looking at what each job last left behind, so it also catches a job that never started.
The tick itself is checked from outside, by the payroll reconcile (``agents/bhaga/scripts/store_tasks_check.py``).
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import urllib.request
from collections.abc import Collection
from zoneinfo import ZoneInfo

from cloud.store_tasks import reviews, service as svc, store as st

log = logging.getLogger("store_tasks")
ID = "watch"  # its document among the jobs
TZ = ZoneInfo("America/Chicago")
MIN = datetime.timedelta(minutes=1)
WHAT = {"google": "Google reviews", "stock": "Sold-out items", "facts": "Shifts and spending for the goals", "slack": "Slack messages for flagged shifts",
        "payroll": "Payroll picking up review bonuses", "posts": "Posting reviews to Slack", "instagram": "Instagram posts",
        "money": "Instagram reading money"}


def problems(tasks: svc.Tasks, known: Collection[str] = ()) -> dict[str, str]:
    """What is wrong now, by a key that stays the same while it lasts. ``known``: already told; only a good reading ends one."""
    now, out = tasks.now(), {}
    local = now.astimezone(TZ)

    def old(at: str | None, limit: datetime.timedelta) -> bool:
        return bool(at) and now - datetime.datetime.fromisoformat(at) > limit

    state = lambda key: (tasks.docs.get(st.GOAL_STATE, key) or {}).get("at")
    instagram = state("all.instagram")  # 7 AM and 7 PM
    money = (tasks.docs.get(st.GOAL_STATE, "all.money") or {}).get("value") or {}
    short = money.get("until") and now < datetime.datetime.fromisoformat(money["until"])
    for s in tasks.docs.query(st.STORES):
        sid = s["id"]
        if short:
            renews = datetime.datetime.fromisoformat(money["until"]).astimezone(TZ)
            out[f"{sid}.money"] = (f"90% of this month's Instagram reading money is used. ${money['left']:.2f} is left and it will likely run out before it "
                                   f"renews around {renews:%b} {renews.day}. A prepaid token of ${money['buy']:.2f} plus tax should cover the gap. Nothing is bought yet: "
                                   "ask Jarvis to buy it.")
        if old(instagram, 26 * 60 * MIN):
            out[f"{sid}.instagram"] = f"Instagram has not been read since {day_and_time(instagram)}."
        if old(state(f"{sid}.google"), 60 * MIN):
            out[f"{sid}.google"] = "Google reviews have not been read for over an hour."
        if (7 <= local.hour < 22 or f"{sid}.stock" in known) and old(state(f"{sid}.stock"), 60 * MIN):
            out[f"{sid}.stock"] = "Sold-out items have not been read from Square for over an hour."
        # Twice a day, 5 AM and 1 PM; 16 hours is the usual longest gap.
        months = (local, local.replace(day=1) - datetime.timedelta(days=1))  # on the 1st, last month's until this one is read
        read = max(((tasks.docs.get(st.GOAL_FACTS, f"{sid}.coverage@{m:%Y-%m}") or {}).get("read_at") or "" for m in months))
        if old(read, 17 * 60 * MIN):
            out[f"{sid}.facts"] = f"Shifts and spending for the goals have not been updated since {day_and_time(read)}."
        if old(state(f"{sid}.slack"), 17 * 60 * MIN):
            out[f"{sid}.slack"] = f"Slack messages for flagged shifts have not been read since {day_and_time(state(f'{sid}.slack'))}."
        paid = (tasks.docs.get(st.JOBS, sid) or {}).get("payroll_reviews")
        if old(paid, 26 * 60 * MIN):
            out[f"{sid}.payroll"] = f"Payroll has not picked up review bonuses since {day_and_time(paid)}."
        # Not reviews.due(): with one post a day that is empty until the evening, stuck or not.
        stuck = [r for r in tasks.docs.query(st.REVIEWS, store=sid, slack_at=None)
                 if old(r.get("tried_at"), 30 * MIN) and reviews.settings(tasks, sid)["enabled"]]
        if stuck:
            out[f"{sid}.posts"] = (f"{len(stuck)} new review{'s' if len(stuck) > 1 else ''} could not be posted to Slack. "
                                   "Still trying. Check that the bot is in the channel picked in Automations → Google reviews.")
    return out


def day_and_time(iso: str) -> str:
    at = datetime.datetime.fromisoformat(iso).astimezone(TZ)
    return f"{at:%a} {at.hour % 12 or 12}:{at:%M %p}"


def tell(text: str) -> None:
    base = os.environ["STORE_TASKS_SLACK_URL"].rstrip("/")
    req = urllib.request.Request(f"{base}/internal/owner", data=json.dumps({"text": text}).encode(), headers={
        "Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        r.read()


def by_store(tasks: svc.Tasks, said: dict[str, str]) -> list[str]:
    """One line per thing, naming every store it is true for."""
    stores: dict[str, list[str]] = {}
    for key, text in said.items():
        stores.setdefault(text, []).append(tasks.store(key.split(".")[0]).name)
    return [f"{text} ({' and '.join(names)})" if text in WHAT.values() else f"*{' and '.join(names)}:* {text}" for text, names in stores.items()]


def check(tasks: svc.Tasks) -> dict:
    """One message when something breaks and one when it is fixed. What was told is saved only after it was sent."""
    saved = tasks.docs.get(st.JOBS, ID) or {}
    known = saved.get("told") or {}
    now = problems(tasks, known)
    new, fixed = {k: v for k, v in now.items() if k not in known}, [k for k in known if k not in now]
    lines = [f"⚠️ {t}" for t in by_store(tasks, new)] + [f"✅ Working again: {t}" for t in by_store(tasks, {k: WHAT[k.split(".")[1]] for k in fixed})]
    if lines:
        log.error("store-tasks watch new=%s fixed=%s", list(new), fixed)
        tell("*Store Tasks*\n" + "\n".join(lines))
        tasks.docs.set(st.JOBS, ID, {**saved, "id": ID, "told": {k: known.get(k, v) for k, v in now.items()}})  # not merged: fixed ones go
    return {"open": len(now), "new": len(new), "fixed": len(fixed)}
