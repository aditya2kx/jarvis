"""Is Store Tasks itself running? Asked hourly from the payroll reconcile, because it can't report its own outage.

Store Tasks tells the owner about everything else (``cloud/store_tasks/watch.py``). This one goes out through the BHAGA
bot, so it also covers a broken Store Tasks Slack bot: its tick only counts as done once its alerts went through.
"""

from __future__ import annotations

import datetime
import json
import os
import time
import urllib.request

from agents.bhaga.notify import _safe_send
from skills.bhaga_config.state_adapter import get_notify_state, set_notify_state

KEY = "store_tasks_down"
LIMIT = datetime.timedelta(minutes=45)  # it ticks every 10


def last_tick() -> str | None:
    req = urllib.request.Request(f"{os.environ['STORE_TASKS_API_URL'].rstrip('/')}/internal/ticked",
                                 headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())["at"]


def problem(now: datetime.datetime) -> str:
    for left in (1, 0):
        try:
            at = last_tick()
            break
        except Exception as exc:  # noqa: BLE001
            print(f"[store_tasks_check] BREADCRUMB unreachable left={left} err={exc!r}")
            if not left:
                return "it does not answer"
            time.sleep(30)  # a deploy or a cold start
    if not at or now - datetime.datetime.fromisoformat(at) > LIMIT:
        return "its regular check has not finished for over 45 minutes"
    return ""


def check(now: datetime.datetime | None = None) -> None:
    """One message when it stops and one when it is back. Never raises: payroll goes on."""
    if not os.environ.get("STORE_TASKS_API_URL"):
        return  # a laptop or a test
    try:
        bad, told = problem(now or datetime.datetime.now(datetime.timezone.utc)), bool(get_notify_state(KEY))
        if bool(bad) == told:
            return
        text = (f"⚠️ *Store Tasks is not working*: {bad}. Checklists, goals and review posts may be stopped. I'll write again when it is back."
                if bad else "✅ *Store Tasks is working again.*")
        if _safe_send(text):
            set_notify_state(KEY, [bad] if bad else [])
    except Exception as exc:  # noqa: BLE001
        print(f"[store_tasks_check] BREADCRUMB check_failed err={exc!r}")
