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
from zoneinfo import ZoneInfo

from cloud.store_tasks import reviews, service as svc, store as st

log = logging.getLogger("store_tasks")
ID = "watch"  # its document among the jobs
TZ = ZoneInfo("America/Chicago")
MIN = datetime.timedelta(minutes=1)


def problems(tasks: svc.Tasks) -> dict[str, str]:
    """What is wrong now, by a key that stays the same while it lasts."""
    now, out = tasks.now(), {}
    local = now.astimezone(TZ)

    def old(at: str | None, limit: datetime.timedelta) -> bool:
        return bool(at) and now - datetime.datetime.fromisoformat(at) > limit

    state = lambda key: (tasks.docs.get(st.GOAL_STATE, key) or {}).get("at")
    for s in tasks.docs.query(st.STORES):
        sid, name = s["id"], tasks.store(s["id"]).name
        if old(state(f"{sid}.google"), 60 * MIN):
            out[f"{sid}.google"] = f"{name}: Google reviews have not been read for over an hour."
        if 7 <= local.hour < 22 and old(state(f"{sid}.stock"), 60 * MIN):
            out[f"{sid}.stock"] = f"{name}: sold-out items have not been read from Square for over an hour."
        # Twice a day, 5 AM and 1 PM; 16 hours is the usual longest gap.
        read = (tasks.docs.get(st.GOAL_FACTS, f"{sid}.coverage@{local:%Y-%m}") or {}).get("read_at")
        if old(read, 17 * 60 * MIN):
            out[f"{sid}.facts"] = f"{name}: shifts and spending for the goals have not been updated since {day_and_time(read)}."
        if old(state(f"{sid}.slack"), 17 * 60 * MIN):
            out[f"{sid}.slack"] = f"{name}: Slack messages for flagged shifts have not been read since {day_and_time(state(f'{sid}.slack'))}."
        paid = (tasks.docs.get(st.JOBS, sid) or {}).get("payroll_reviews")
        if old(paid, 26 * 60 * MIN):
            out[f"{sid}.payroll"] = f"{name}: payroll has not picked up review bonuses since {day_and_time(paid)}."
        stuck = [r for r in reviews.due(tasks, sid) if old(r.get("tried_at"), 30 * MIN)]
        if stuck:
            out[f"{sid}.posts"] = (f"{name}: {len(stuck)} new review{'s' if len(stuck) > 1 else ''} could not be posted to Slack. "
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


def check(tasks: svc.Tasks) -> dict:
    """One message when something breaks and one when it is fixed. What was told is saved only after it was sent."""
    saved = tasks.docs.get(st.JOBS, ID) or {}
    known = saved.get("told") or {}
    now = problems(tasks)
    new, fixed = [v for k, v in now.items() if k not in known], [v for k, v in known.items() if k not in now]
    lines = [f"⚠️ {t}" for t in new] + [f"✅ Working again. Earlier: {t}" for t in fixed]
    if lines:
        log.error("store-tasks watch new=%s fixed=%s", [k for k in now if k not in known], [k for k in known if k not in now])
        tell("*Store Tasks*\n" + "\n".join(lines))
        tasks.docs.set(st.JOBS, ID, {**saved, "id": ID, "told": {k: known.get(k, v) for k, v in now.items()}})  # not merged: fixed ones go
    return {"open": len(now), "new": len(new), "fixed": len(fixed)}
