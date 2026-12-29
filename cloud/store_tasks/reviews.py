"""Customer reviews: every one is saved, whatever its stars, and posted to Slack through the bridge.

Sources (Google today; Yelp, Instagram later) send ``POST /internal/stores/<s>/reviews``. When and where
they post is a setting per store, changed in the Operator Console: on or off, right away or once a day, and
the channel (none = the drafts channel). A review is
recorded in ``posts`` before it is published, so it never posts twice; the record is removed when publishing
fails, so the next tick tries again.
"""

from __future__ import annotations

import datetime
from zoneinfo import ZoneInfo

from cloud.store_tasks import auth, events as ev, model, service as svc, store as st

RIGHT_AWAY, DAILY = "right_away", "daily"
DEFAULTS = {"enabled": True, "mode": RIGHT_AWAY, "at": "20:00", "channel_id": None, "channel_name": None, "bonus": 20,
            "bonus_from": "2027-01-01"}
MAX_BONUS = 200
KEPT = 20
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
            "recent": [{k: r[k] for k in ("id", "reviewer", "rating", "seen_at", "slack_at", "url")} for r in rows[:KEPT]]}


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


def earns(review: dict, how: dict, tz: datetime.tzinfo) -> int:
    """Dollars the crew on shift share for it: 5 stars, with a comment, once the bonus is running."""
    day = datetime.datetime.fromisoformat(review.get("posted_at") or review["seen_at"]).astimezone(tz).date()
    ok = review["rating"] == 5 and review["comment"] and day.isoformat() >= how["bonus_from"]
    return how["bonus"] if ok else 0


def publish_due(tasks: svc.Tasks, store_id: str) -> list[str]:
    """Publish every saved review due now and not posted yet; returns their ids."""
    cfg, how, now = tasks.store(store_id), settings(tasks, store_id), tasks.now()
    if not how["enabled"]:
        return []
    zone = ZoneInfo(cfg.tz)
    local = now.astimezone(zone)
    if how["mode"] == DAILY and local.hour * 60 + local.minute < model.minutes(how["at"]):
        return []
    waiting = sorted((r for r in tasks.docs.query(st.REVIEWS, store=store_id, slack_at=None)
                      if now - datetime.datetime.fromisoformat(r["seen_at"]) <= TOO_LATE), key=lambda r: r["seen_at"])
    mine = [r for r in waiting
            if tasks.docs.create(st.POSTS, f"{r['id']}_review", {"id": f"{r['id']}_review", "kind": "review", "at": now.isoformat()})]
    sent: list[str] = []
    for group in ([mine] if how["mode"] == DAILY and mine else [[r] for r in mine]):
        rows = [{**{k: r[k] for k in ("id", "source", "reviewer", "rating", "comment", "url")},
                 "bonus": earns(r, how, zone), "pool": how["bonus"],
                 "pool_from": None if now.astimezone(zone).date().isoformat() >= how["bonus_from"] else how["bonus_from"]} for r in group]
        ok = tasks.events.publish(ev.REVIEWS_NEW, store_id, {"store_name": cfg.name, "channel": how["channel_id"], "reviews": rows})
        for r in group:
            if ok:
                tasks.docs.set(st.REVIEWS, r["id"], {"slack_at": now.isoformat()}, merge=True)
                sent.append(r["id"])
            else:
                tasks.docs.delete(st.POSTS, f"{r['id']}_review")
    return sent
