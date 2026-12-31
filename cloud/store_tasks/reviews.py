"""Customer reviews: every one is saved, whatever its stars, and posted to Slack through the bridge.

Sources (Google today; Yelp, Instagram later) send ``POST /internal/stores/<s>/reviews``. When and where
they post is a setting per store, changed in the Operator Console: on or off, right away or once a day, and
the channel (none = the drafts channel). Each try is recorded in ``posts`` first, so two runs never post the same
review; it counts as posted only once Slack has it, and is tried again until then.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import urllib.request
from zoneinfo import ZoneInfo

from cloud.store_tasks import auth, events as ev, model, service as svc, store as st

log = logging.getLogger("store_tasks")

RIGHT_AWAY, DAILY = "right_away", "daily"
DEFAULTS = {"enabled": True, "mode": RIGHT_AWAY, "at": "20:00", "channel_id": None, "channel_name": None, "bonus": 20,
            "bonus_from": "2027-01-01"}
MAX_BONUS = 200
KEPT = 20
MAX_NOTE = 500
RETRY = datetime.timedelta(minutes=15)
TOO_LATE = datetime.timedelta(days=3)  # after an outage: older news is saved, not posted


def settings(tasks: svc.Tasks, store_id: str) -> dict:
    saved = tasks.docs.get(st.REVIEW_SETTINGS, store_id) or {}
    return {k: saved.get(k, v) for k, v in DEFAULTS.items()}


def save_settings(tasks: svc.Tasks, store_id: str, change: dict, by: str) -> dict:
    """Change the settings given. The version before is kept on the document."""
    new = {**settings(tasks, store_id), **{k: v for k, v in change.items() if k in DEFAULTS}}
    if new["mode"] not in (RIGHT_AWAY, DAILY):
        raise svc.Invalid("reviews post right away, or once a day")
    if not isinstance(new["enabled"], bool):
        raise svc.Invalid("posting is on or off")
    new["channel_id"], new["channel_name"] = new["channel_id"] or None, new["channel_name"] or None
    if not isinstance(new["bonus"], int) or isinstance(new["bonus"], bool) or not 0 <= new["bonus"] <= MAX_BONUS:
        raise svc.Invalid(f"the shared bonus is a whole number of dollars, 0 to {MAX_BONUS}")
    m = model.minutes(str(new["at"]))
    new["at"] = f"{m // 60:02d}:{m % 60:02d}"
    new["bonus_from"] = datetime.date.fromisoformat(str(new["bonus_from"])).isoformat()
    cur = tasks.docs.get(st.REVIEW_SETTINGS, store_id) or {}
    history = (cur.get("history") or []) + ([{k: v for k, v in cur.items() if k not in ("id", "history")}] if cur else [])
    tasks.docs.set(st.REVIEW_SETTINGS, store_id, {**new, "id": store_id, "history": history[-KEPT:],
                                                  "updated_at": tasks.now().isoformat(), "updated_by": by})
    return new


def overview(tasks: svc.Tasks, store_id: str) -> dict:
    """What the console page shows: the settings and the latest reviews, with when each was posted."""
    rows = sorted(tasks.docs.query(st.REVIEWS, store=store_id), key=lambda r: r["seen_at"], reverse=True)
    return {"store": store_id, "name": tasks.store(store_id).name, "settings": settings(tasks, store_id),
            "recent": [{**{k: r[k] for k in ("id", "reviewer", "rating", "seen_at", "slack_at", "url")}, "tried_at": r.get("tried_at")} for r in rows[:KEPT]]}


def save(tasks: svc.Tasks, store_id: str, rows: list[dict]) -> int:
    """Store the ones not stored yet; returns how many were new. One we have is brought up to date when the source
    knows exactly when it was posted: the full comment, and stars or words the customer changed since."""
    added = 0
    for r in rows:
        rating = r.get("rating")
        if rating is not None and (not isinstance(rating, int) or isinstance(rating, bool) or not 1 <= rating <= 5):
            raise svc.Invalid("a rating is 1 to 5")
        source, key, reviewer = (str(r.get(k) or "").strip() for k in ("source", "key", "reviewer"))
        if not (source and key and reviewer):
            raise svc.Invalid("a review needs its source, key and reviewer")
        seen = datetime.datetime.fromisoformat(r["seen_at"])
        if seen.tzinfo is None:
            raise svc.Invalid("seen_at needs a time zone")
        rid = f"{store_id}_{source}_{auth.sha256(key)[:16]}"
        said = {"reviewer": reviewer, "rating": rating, "comment": str(r.get("comment") or "").strip(), "cut": bool(r.get("cut")),
                "posted_at": r.get("posted_at"), "url": r.get("url") or None}  # posted_at None: only when we heard of it is known
        have = tasks.docs.get(st.REVIEWS, rid)
        if have is None:
            added += tasks.docs.create(st.REVIEWS, rid, {
                "id": rid, "store": store_id, "source": source, "key": key, **said,
                "seen_at": seen.isoformat(), "slack_at": None, "saved_at": tasks.now().isoformat()})
        elif said["posted_at"] and any(have.get(k) != v for k, v in said.items()):
            tasks.docs.set(st.REVIEWS, rid, said, merge=True)
    return added


def save_note(tasks: svc.Tasks, store_id: str, review_id: str, text: str, by: str) -> dict:
    """What the store will change because of a review. The ones before are kept; an empty one clears it."""
    have = tasks.docs.get(st.REVIEWS, review_id)
    if have is None or have["store"] != store_id:
        raise svc.NotFound("review")
    note = {"text": text.strip()[:MAX_NOTE], "by": by, "at": tasks.now().isoformat()}
    tasks.docs.set(st.REVIEWS, review_id, {"note": note if note["text"] else None, "notes": [*(have.get("notes") or []), note]}, merge=True)
    return note


def posted_on(review: dict, tz: datetime.tzinfo) -> str:
    return datetime.datetime.fromisoformat(review.get("posted_at") or review["seen_at"]).astimezone(tz).date().isoformat()


def earns(review: dict, how: dict, tz: datetime.tzinfo) -> int:
    """Dollars the crew on shift share for it: 5 stars, with or without a comment, once the bonus is running."""
    ok = review["rating"] == 5 and posted_on(review, tz) >= how["bonus_from"]
    return how["bonus"] if ok else 0


def bonuses(tasks: svc.Tasks, store_id: str) -> list[dict]:
    """Every review since the bonus started, with the dollars it earns: what payroll splits."""
    how, zone = settings(tasks, store_id), ZoneInfo(tasks.store(store_id).tz)
    return [{**{k: r[k] for k in ("id", "posted_at", "rating", "reviewer", "comment", "url")}, "bonus": earns(r, how, zone)}
            for r in sorted((r for r in tasks.docs.query(st.REVIEWS, store=store_id) if r.get("posted_at")), key=lambda r: r["posted_at"])
            if posted_on(r, zone) >= how["bonus_from"]]


def deliver(event: dict) -> bool:
    """Hand a post to the Slack bridge; True only once Slack has it."""
    try:
        req = urllib.request.Request(f"{os.environ['STORE_TASKS_SLACK_URL'].rstrip('/')}/internal/reviews", data=json.dumps(event).encode(), headers={
            "Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=40) as r:
            return bool(json.loads(r.read())["ok"])
    except Exception as e:
        log.error("store-tasks fail reason=review_post store=%s err=%r", event["store"], e)
        return False


def due(tasks: svc.Tasks, store_id: str) -> list[dict]:
    """Saved reviews that should be on Slack by now and are not, oldest first. One tried before never gets too old."""
    how, now = settings(tasks, store_id), tasks.now()
    local = now.astimezone(ZoneInfo(tasks.store(store_id).tz))
    if not how["enabled"] or (how["mode"] == DAILY and local.hour * 60 + local.minute < model.minutes(how["at"])):
        return []
    return sorted((r for r in tasks.docs.query(st.REVIEWS, store=store_id, slack_at=None)
                   if r.get("tried_at") or now - datetime.datetime.fromisoformat(r["seen_at"]) <= TOO_LATE), key=lambda r: r["seen_at"])


def claim(tasks: svc.Tasks, review_id: str, now: datetime.datetime) -> int:
    """Which try this is, or 0 when one is still under way. Creating the record is what stops two runs posting at once."""
    n = 1
    while True:
        key = f"{review_id}_review" + (f"_{n}" if n > 1 else "")
        if tasks.docs.create(st.POSTS, key, {"id": key, "kind": "review", "at": now.isoformat()}):
            return n
        if now - datetime.datetime.fromisoformat(tasks.docs.get(st.POSTS, key)["at"]) < min(RETRY * n, datetime.timedelta(hours=1)):
            return 0
        n += 1


def publish_due(tasks: svc.Tasks, store_id: str) -> list[str]:
    """Post every saved review due now; returns the ids Slack confirmed. The rest are tried again."""
    cfg, how, now = tasks.store(store_id), settings(tasks, store_id), tasks.now()
    zone = ZoneInfo(cfg.tz)
    waiting = due(tasks, store_id)
    sent: list[str] = []
    for group in ([waiting] if how["mode"] == DAILY else [[r] for r in waiting]):
        tries = {r["id"]: claim(tasks, r["id"], now) for r in group}
        group = [r for r in group if tries[r["id"]]]
        if not group:
            continue
        for r in group:
            if not r.get("tried_at"):
                tasks.docs.set(st.REVIEWS, r["id"], {"tried_at": now.isoformat()}, merge=True)
        rows = [{**{k: r[k] for k in ("id", "source", "reviewer", "rating", "comment", "url")}, "bonus": earns(r, how, zone), "pool": how["bonus"],
                 "pool_from": None if posted_on(r, zone) >= how["bonus_from"] else how["bonus_from"]} for r in group]
        # On a second try the bridge first looks in the channel: Slack may have posted without us hearing back.
        if not deliver({"type": ev.REVIEWS_NEW, "store": store_id, "store_name": cfg.name, "channel": how["channel_id"],
                        "again": any(tries[r["id"]] > 1 for r in group), "since": min(r["seen_at"] for r in group), "reviews": rows}):
            break  # Slack is likely down: the others wait for the next run instead of each timing out in this one
        for r in group:
            tasks.docs.set(st.REVIEWS, r["id"], {"slack_at": tasks.now().isoformat()}, merge=True)
            sent.append(r["id"])
    return sent
