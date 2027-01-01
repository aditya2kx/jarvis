"""Creators marketing said would come by, read from each store's running channel in Slack.

The wording is free, so a model reads it; a handle counts only when it is really in the message. Each run reads the
channel again and nothing written there is saved: a visit is the handle, the store and the day.
"""

from __future__ import annotations

import datetime
import json
import logging
import re

from cloud.store_tasks import goal_slack, instagram as ig, instagram_place as place

log = logging.getLogger("store_tasks")

AHEAD = 30  # a message may announce a visit this many days on
BEHIND = 30  # a post this many days after the visit still comes from it
LOOK_BACK = AHEAD + BEHIND  # days of messages
HANDLE = re.compile(r"(?:instagram\.com/|(?<![\w<.])@)([\w.]{2,30})", re.I)
PROMPT = """These are messages from the Slack channel of a Palmetto Superfoods store. Marketing sometimes writes that a content creator or
influencer will come by, or staff write that one came. List each such creator whose Instagram handle is in the message, with the day of
the visit. The day is the day the message was posted unless it names another. Leave out staff, brands and anyone not visiting the store.

"""
SHAPE = {"type": "array", "items": {"type": "object", "required": ["message", "handle", "day"], "properties": {
    "message": {"type": "integer"}, "handle": {"type": "string"}, "day": {"type": "string", "description": "YYYY-MM-DD"}}}}


def named(messages: list[dict], store: dict, ask=place.ask) -> list[dict]:
    """``[{"handle", "store", "store_name", "day"}]`` from a channel's messages."""
    some = [m for m in messages if HANDLE.search(m["raw"])]
    if not some:
        return []
    listed = "\n\n".join(f"Message {i}, posted {m['at']:%A %Y-%m-%d %H:%M}:\n{m['raw']}" for i, m in enumerate(some))
    out = {}
    for v in ask([{"text": PROMPT + listed}], SHAPE):
        handle = v["handle"].strip().lower().removeprefix("@").strip("/.")
        if not 0 <= v["message"] < len(some) or handle == ig.OURS or not re.fullmatch(r"[\w.]{2,30}", handle):
            continue
        m = some[v["message"]]
        if handle not in {h.lower().rstrip(".") for h in HANDLE.findall(m["raw"])}:
            continue  # not in the message: made up
        posted = m["at"].date()
        try:
            day = datetime.date.fromisoformat(v["day"])
        except ValueError:
            day = posted
        if not -7 <= (day - posted).days <= AHEAD:
            day = posted
        out[handle, day] = {"handle": handle, "store": store["id"], "store_name": store["name"], "day": day}
    return list(out.values())


def read(stores: list[dict], today: datetime.date) -> list[dict]:
    """Every store's visits. Raises when a channel could not be read or understood."""
    out = []
    for s in stores:
        channels, _ = goal_slack.places(s["id"])
        out += named(goal_slack.read(channels[:1], today - datetime.timedelta(days=LOOK_BACK)), s)
    return out


def behind(post: dict, visits: list[dict]) -> dict | None:
    """The visit a post most likely came from: the creator's last one before it."""
    day = datetime.datetime.fromisoformat(post["at"]).astimezone(goal_slack.TZ).date()
    mine = [v for v in visits if v["handle"] == post["by"] and 0 <= (day - v["day"]).days <= BEHIND]
    return max(mine, key=lambda v: v["day"], default=None)


def due(visits: list[dict], known: list[dict], rules: dict[str, dict], today: datetime.date, kind: str) -> list[str]:
    """Creators whose own page is read today for ``kind``, "stories" or "posts", the newest visit first. ``rules``: each store's
    settings (``social.LOOKUP``). Once one of a kind is found, only the other kind is still looked for."""
    last: dict[str, dict] = {}
    for v in sorted(visits, key=lambda v: v["day"]):
        if v["day"] < today:
            last[v["handle"]] = v
    out = []
    for v in sorted(last.values(), key=lambda v: v["day"], reverse=True):
        how, after = rules[v["store"]], (today - v["day"]).days
        if after > how["days"] or ((after - 1) % how[f"{kind}_every"] and after != how["days"]):
            continue
        if not any(p["by"] == v["handle"] and (p["type"] == "story") == (kind == "stories") and ("stores" not in p or p["stores"] or p["check"]) and behind(p, [v]) for p in known):
            out.append(v["handle"])
    return out
