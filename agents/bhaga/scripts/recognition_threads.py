"""Open each store's monthly-recognition thread in the Texas recognition channel (Issue #650).

Runs on the daily 08:00 CT webhook kick, so a month's threads open on the 1st (and a missed
day is caught up the next). A store that already has a thread for the month, opened here,
from the console or by hand, is left alone.

Thread detection mirrors ``isStoreThread`` in ``apps/operator-console/lib/recognition/parse.ts``.
"""

from __future__ import annotations

import datetime
import logging
import re
from zoneinfo import ZoneInfo

logger = logging.getLogger(__name__)

# Store id → the name in its thread title. A thread naming no store belongs to DEFAULT_STORE.
STORES = {"palmetto": "Austin", "houston": "Houston"}
DEFAULT_STORE = "palmetto"
MONTHS = ("january", "february", "march", "april", "may", "june", "july", "august",
          "september", "october", "november", "december")
# How long before its month a thread may have been opened by hand.
EARLY_DAYS = 75


def thread_title(store_name: str, month: datetime.date) -> str:
    return f"🧵 {store_name} · {month:%B %Y} Recognition"


def thread_month(head: str, posted: datetime.datetime) -> tuple[int, int] | None:
    """(year, month) a nomination thread's first line is for, else None."""
    text = head.lower().replace(":thread:", "🧵")
    if not re.search(r"nominat|recognition", text):
        return None
    if "🧵" not in text and not re.search(r"nominations? for|nominations\b", text):
        return None
    index = next((i for i, m in enumerate(MONTHS) if re.search(rf"\b{m}\b", text)), None)
    if index is None:
        return None
    year = posted.year
    if index < posted.month - 1 - 6:
        year += 1
    if index > posted.month - 1 + 6:
        year -= 1
    return year, index + 1


def is_store_thread(content: str, posted: datetime.datetime, store: str, month: datetime.date) -> bool:
    body = re.sub(r"\s*\*Sent using\*[\s\S]*$", "", content, flags=re.I).strip()
    body = re.sub(r"^From\s+[^:\n]{2,40}:\s*", "", body, flags=re.I)
    head = body.split("\n")[0]
    named = [sid for sid, name in STORES.items() if name.lower() in head.lower()]
    mine = store in named if named else store == DEFAULT_STORE
    return mine and thread_month(head, posted) == (month.year, month.month)


def recognition_channel() -> str | None:
    """The channel saved for both stores, or None while it is unset or switched off."""
    from core.datastore import fq, read_query

    rows = read_query(
        f"SELECT channel_id, enabled FROM {fq('automations')}"
        " WHERE store = 'texas' AND automation_id = 'monthly-recognition' LIMIT 1"
    )
    if not rows or not rows[0].get("enabled"):
        return None
    return str(rows[0].get("channel_id") or "").strip() or None


def ensure_month_threads(today: datetime.date | None = None) -> list[str]:
    """Open the current month's missing threads; returns the stores opened for.

    A channel read that fails raises before anything is posted.
    """
    from skills.slack_chat import list_messages, post_message

    channel = recognition_channel()
    if not channel:
        logger.info("recognition_threads: no recognition channel; nothing to do")
        return []
    today = today or datetime.datetime.now(ZoneInfo("America/Chicago")).date()
    month = today.replace(day=1)
    since = datetime.datetime.combine(
        month - datetime.timedelta(days=EARLY_DAYS), datetime.time(), datetime.timezone.utc)
    messages = list_messages(channel, oldest=str(since.timestamp()))
    opened = []
    for store, name in STORES.items():
        if any(is_store_thread(
                m.get("text") or "",
                datetime.datetime.fromtimestamp(float(m["ts"]), datetime.timezone.utc),
                store, month) for m in messages):
            continue
        post_message(channel, f"{thread_title(name, month)}\nReply here with nominations: who, and why.")
        opened.append(store)
    logger.info("recognition_threads: month=%s opened=%s", f"{month:%Y-%m}", opened)
    return opened
