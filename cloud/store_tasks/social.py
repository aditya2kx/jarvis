"""Instagram posts about the stores: saved once, read again as their numbers grow, counted for the goal, posted to Slack.

``instagram_job`` finds posts and decides which store each is about; people correct that in the Operator Console, and
what a person set is never overwritten by a later read. A post holds every reading in which its numbers changed, so
what was gained in any month can be worked out. Palmetto's own posts are kept, but count for no goal and never go to
Slack: the goal is about finding creators.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import urllib.request
from zoneinfo import ZoneInfo

from cloud.store_tasks import goals as gl, reviews, service as svc, store as st

log = logging.getLogger("store_tasks")

KINDS = ("reel", "carousel", "image", "story")
NUMBERS = ("likes", "views", "comments")
DEFAULTS = {"enabled": True, "channel_id": None, "channel_name": None, "managers": False}  # managers: they get the link to the console page
# Looking at the pages of creators marketing announced: for how many days after the visit, and how often, for each kind.
LOOKUP = {"days": 21, "stories_every": 1, "posts_every": 3}
MOST = {"days": 30, "stories_every": 7, "posts_every": 7}
EVERY_STORE = "all"  # the settings document shared by all stores
KEPT = 20
TOO_LATE = datetime.timedelta(days=3)  # after an outage: older news is saved, not posted
SAID = ("by", "name", "own", "collab", "type", "at", "caption", "url", "place")
SHOWN = ("id", "by", "name", "own", "collab", "type", "caption", "url", "stores", "why", "check", "set_by", "set_at", "added_by")


# ── saving ──────────────────────────────────────────────────────────────────

def _number(v) -> int | None:
    """None is "not public" or "could not be read", never zero."""
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else None


def _stores(tasks: svc.Tasks, ids) -> list[str]:
    known = {s["id"] for s in tasks.docs.query(st.STORES)}
    out = list(dict.fromkeys(ids or []))
    if not set(out) <= known:
        raise svc.Invalid("no such store")
    return sorted(out)


def latest(post: dict) -> dict:
    """The last known value of each number; one that was hidden later keeps what was seen before."""
    out: dict = dict.fromkeys(NUMBERS)
    for r in post.get("readings") or []:
        out |= {k: r[k] for k in NUMBERS if r.get(k) is not None}
    return out


def save(tasks: svc.Tasks, rows: list[dict], quiet: bool = False, by: str | None = None) -> dict:
    """Add posts not held yet and take new readings of the rest. ``quiet``: history, so nothing goes to Slack."""
    now = tasks.now().isoformat()
    added, changed = [], 0
    for r in rows:
        pid = str(r.get("id") or "").strip()
        if not pid or "/" in pid or not str(r.get("by") or "").strip() or r.get("type") not in KINDS:
            raise svc.Invalid("a post needs its id, creator and type")
        if datetime.datetime.fromisoformat(r["at"]).tzinfo is None:
            raise svc.Invalid("at needs a time zone")
        numbers = {k: _number(r.get(k)) for k in NUMBERS}
        reading = [{"at": now, **numbers}] if any(v is not None for v in numbers.values()) else []
        have = tasks.docs.get(st.SOCIAL_POSTS, pid)
        if have is None:
            stores = _stores(tasks, r.get("stores"))
            tasks.docs.create(st.SOCIAL_POSTS, pid, {
                "id": pid, **{k: r.get(k) for k in SAID}, "own": bool(r.get("own")), "collab": bool(r.get("collab")),
                "stores": stores, "why": r.get("why") or "", "check": r.get("check") or None, "set_by": by, "set_at": now if by else None,
                "added_by": by, "changes": [], "readings": reading, "seen_at": now, "read_at": now, "slack": {},
                "waiting": not quiet and not r.get("own")})
            added.append(pid)
            continue
        new: dict = {"read_at": now}
        was = latest(have)
        if any(v is not None and v != was[k] for k, v in numbers.items()):
            new["readings"] = [*(have.get("readings") or []), *reading]
            changed += 1
        if r.get("caption") and r["caption"] != have.get("caption"):
            new["caption"] = r["caption"]
        tasks.docs.set(st.SOCIAL_POSTS, pid, new, merge=True)
    return {"added": added, "changed": changed}


def set_stores(tasks: svc.Tasks, pid: str, stores: list[str], by: str) -> dict:
    """What a person says wins from then on. None picked: not about either store."""
    have = tasks.docs.get(st.SOCIAL_POSTS, pid)
    if have is None:
        raise svc.NotFound("post")
    was = {k: have.get(k) for k in ("stores", "check", "set_by", "set_at")}
    new = {"stores": _stores(tasks, stores), "check": None, "set_by": by, "set_at": tasks.now().isoformat(),
           "changes": [*(have.get("changes") or []), was]}
    tasks.docs.set(st.SOCIAL_POSTS, pid, new, merge=True)
    return {**have, **new}


def shown_to(tasks: svc.Tasks, pid: str, store_id: str | None) -> None:
    """Refuse a change from a store the post is not on: it must be there now, be unplaced, or have just been moved away."""
    have = tasks.docs.get(st.SOCIAL_POSTS, pid)
    if have is None:
        raise svc.NotFound("post")
    before = (have.get("changes") or [{}])[-1]
    if not (have.get("check") or before.get("check") or store_id in have["stores"] or store_id in (before.get("stores") or [])):
        raise svc.NotFound("post")


def undo(tasks: svc.Tasks, pid: str, by: str) -> dict:
    """Take back the last change to a post's store, or adding it by hand. An added post stays, counted nowhere, so
    the next read does not bring it back as new."""
    have = tasks.docs.get(st.SOCIAL_POSTS, pid)
    if have is None:
        raise svc.NotFound("post")
    if not have.get("changes"):
        if not have.get("added_by"):
            raise svc.Invalid("nothing to undo")
        return set_stores(tasks, pid, [], by)
    *rest, was = have["changes"]
    tasks.docs.set(st.SOCIAL_POSTS, pid, {**was, "changes": rest}, merge=True)
    return {**have, **was, "changes": rest}


def known(tasks: svc.Tasks) -> list[dict]:
    """What the job needs to tell new posts from old and pick which to read again."""
    return [{"id": p["id"], "type": p["type"], "at": p["at"], "read_at": p["read_at"], "url": p["url"], "own": p["own"],
             "stores": p["stores"], "check": p["check"], "by": p["by"]} for p in tasks.docs.query(st.SOCIAL_POSTS)]


# ── what the console shows ──────────────────────────────────────────────────

def day_of(post: dict) -> str:
    return datetime.datetime.fromisoformat(post["at"]).astimezone(gl.TZ).date().isoformat()


def overview(tasks: svc.Tasks, store_id: str) -> dict:
    """One store's posts, the ones no one could place, and its reviews."""
    name = tasks.store(store_id).name
    posts = [{**{k: p.get(k) for k in SHOWN}, "day": day_of(p), **latest(p)} for p in tasks.docs.query(st.SOCIAL_POSTS)
             if store_id in p["stores"] or p.get("check")]
    shown = (tasks.docs.get(st.GOAL_STATE, f"{store_id}.google") or {}).get("value") or {}
    zone = ZoneInfo(tasks.store(store_id).tz)
    said = [{**{k: r.get(k) for k in ("id", "reviewer", "rating", "comment", "url", "note")}, "day": reviews.posted_on(r, zone)}
            for r in tasks.docs.query(st.REVIEWS, store=store_id)]
    return {"store": store_id, "name": name, "stores": [{"id": s["id"], "name": tasks.store(s["id"]).name} for s in tasks.docs.query(st.STORES)],
            "posts": sorted(posts, key=lambda p: (p["day"], p["id"]), reverse=True),
            "reviews": sorted(said, key=lambda r: (r["day"], r["id"]), reverse=True),
            "total": shown.get("total"), "rating": shown.get("rating"),
            "read_at": (tasks.docs.get(st.GOAL_STATE, "all.instagram") or {}).get("at")}


# ── the goal ────────────────────────────────────────────────────────────────

def gained(post: dict, start: str, end: str) -> int:
    """Likes and views added from ``start`` to ``end``: the last reading in it less the last one before it. The first
    reading belongs to the day of the post, however late it was found."""
    total = 0
    for k in ("likes", "views"):
        before = last = 0
        for i, r in enumerate(x for x in post.get("readings") or [] if x.get(k) is not None):
            day = day_of(post) if i == 0 else datetime.datetime.fromisoformat(r["at"]).astimezone(gl.TZ).date().isoformat()
            if day < start:
                before = r[k]
            if day <= end:
                last = r[k]
        total += max(0, last - before)
    return total


def facts(posts: list[dict], store_id: str, period: str) -> dict:
    """Creators' and customers' posts of the period, and what all of them, old ones too, gained in it."""
    start, end = (d.isoformat() for d in gl.period_range(period))
    posted, reach = [], []
    for p in posts:
        if p["own"] or store_id not in p["stores"] or p.get("check"):
            continue
        day = day_of(p)
        item = {"id": p["id"], "date": day, "title": f"@{p['by']}", "detail": " ".join((p.get("caption") or "").split())[:140],
                "source": "Instagram", "store": store_id, "state": "counts", **({"links": [p["url"]]} if p.get("url") else {})}
        if start <= day <= end:
            posted.append(item)
        more = gained(p, start, end)
        if more:
            reach.append({**item, "value": more})
    return {"posts": {"items": posted}, "reach": {"items": reach}}


def refresh(goals: gl.Goals) -> int:
    """Work the goal out again for every period still open or just over. Runs after each read and each correction."""
    p = goals.program()
    if p is None:
        return 0
    now = goals.today().isoformat()[:7]
    months = [m for m in goals.months(p) if gl.add_months(now, -1) <= m <= now]
    periods = dict.fromkeys(x for m in months for x in (m, gl.period_of("quarterly", m)))
    posts = goals.docs.query(st.SOCIAL_POSTS)
    stores = dict.fromkeys(m["store"] for m in p["people"])
    for s in stores:
        for period in periods:
            goals.save_facts(s, "social", period, facts(posts, s, period))
    return len(stores) * len(periods)


# ── Slack ───────────────────────────────────────────────────────────────────

def settings(tasks: svc.Tasks, store_id: str) -> dict:
    saved = tasks.docs.get(st.SOCIAL_SETTINGS, store_id) or {}
    return {k: saved.get(k, v) for k, v in DEFAULTS.items()}


def save_settings(tasks: svc.Tasks, store_id: str, change: dict, by: str) -> dict:
    """Change the settings given. The versions before are kept on the document."""
    new = {**settings(tasks, store_id), **{k: v for k, v in change.items() if k in DEFAULTS}}
    if not isinstance(new["enabled"], bool) or not isinstance(new["managers"], bool):
        raise svc.Invalid("each setting is on or off")
    new["channel_id"], new["channel_name"] = new["channel_id"] or None, new["channel_name"] or None
    _keep(tasks, store_id, new, by)
    return new


def _keep(tasks: svc.Tasks, doc: str, new: dict, by: str) -> None:
    cur = tasks.docs.get(st.SOCIAL_SETTINGS, doc) or {}
    history = (cur.get("history") or []) + ([{k: v for k, v in cur.items() if k not in ("id", "history")}] if cur else [])
    kept = {k: v for k, v in cur.items() if k != "history"}
    tasks.docs.set(st.SOCIAL_SETTINGS, doc, {**kept, **new, "id": doc, "history": history[-KEPT:],
                                             "updated_at": tasks.now().isoformat(), "updated_by": by})


def lookup(tasks: svc.Tasks) -> dict:
    """``common`` for every store, each store's ``own`` values that replace it, and what applies to each (``stores``)."""
    saved = lambda doc: (tasks.docs.get(st.SOCIAL_SETTINGS, doc) or {}).get("lookup") or {}
    common = {**LOOKUP, **saved(EVERY_STORE)}
    own = {s["id"]: saved(s["id"]) for s in tasks.docs.query(st.STORES)}
    return {"common": common, "own": own, "stores": {s: {**common, **mine} for s, mine in own.items()}}


def save_lookup(tasks: svc.Tasks, store_id: str | None, values: dict, by: str) -> dict:
    """Set the shared values (no store), or one store's own; a value a store leaves out follows the shared one."""
    new = {k: v for k, v in values.items() if k in LOOKUP and v is not None}
    for k, v in new.items():
        if not isinstance(v, int) or isinstance(v, bool) or not 1 <= v <= MOST[k]:
            raise svc.Invalid(f"Use a whole number from 1 to {MOST[k]}.")
    if store_id is None and set(new) != set(LOOKUP):
        raise svc.Invalid("Every setting for all stores needs a number.")
    _keep(tasks, store_id or EVERY_STORE, {"lookup": new}, by)
    return lookup(tasks)


def deliver(event: dict) -> bool:
    """Hand a post to the Slack bridge; True only once Slack has it."""
    try:
        req = urllib.request.Request(f"{os.environ['STORE_TASKS_SLACK_URL'].rstrip('/')}/internal/social", data=json.dumps(event).encode(), headers={
            "Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=40) as r:
            return bool(json.loads(r.read())["ok"])
    except Exception as e:
        log.error("store-tasks fail reason=social_post store=%s err=%r", event["store"], e)
        return False


def publish_due(tasks: svc.Tasks) -> dict[str, list[str]]:
    """Tell each store's channel about its new posts, all of one check together. Those Slack did not take are tried
    again; a post no one could place waits until someone picks its store."""
    now, out = tasks.now(), {}
    waiting = [p for p in tasks.docs.query(st.SOCIAL_POSTS, waiting=True) if not p.get("check")]
    for store_id in sorted({s for p in waiting for s in p["stores"]}):
        how, group, again = settings(tasks, store_id), [], False
        for p in sorted((p for p in waiting if store_id in p["stores"] and store_id not in p["slack"]), key=lambda p: (p["at"], p["id"])):
            tried = (p.get("tried") or {}).get(store_id)
            if not how["enabled"] or (not tried and now - datetime.datetime.fromisoformat(p["seen_at"]) > TOO_LATE):
                continue
            n = reviews.claim(tasks, f"{p['id']}_{store_id}", now)
            if n:
                group.append(p)
                again = again or n > 1
        if not group:
            continue
        for p in group:
            p["tried"] = {**(p.get("tried") or {}), store_id: (p.get("tried") or {}).get(store_id) or now.isoformat()}
            tasks.docs.set(st.SOCIAL_POSTS, p["id"], {"tried": p["tried"]}, merge=True)
        rows = [{**{k: p[k] for k in ("id", "by", "type", "caption", "url")}, **latest(p)} for p in group]
        if not deliver({"store": store_id, "store_name": tasks.store(store_id).name, "channel": how["channel_id"], "again": again,
                        "since": min(p["seen_at"] for p in group), "posts": rows}):
            break  # Slack is likely down: the other store waits for the next run
        for p in group:
            p["slack"] = {**p["slack"], store_id: tasks.now().isoformat()}
            tasks.docs.set(st.SOCIAL_POSTS, p["id"], {"slack": p["slack"]}, merge=True)
        out[store_id] = [p["id"] for p in group]
    for p in waiting:
        old = now - datetime.datetime.fromisoformat(p["seen_at"]) > TOO_LATE
        if all(s in p["slack"] or (old and s not in (p.get("tried") or {})) for s in p["stores"]) and (p["stores"] or old):
            tasks.docs.set(st.SOCIAL_POSTS, p["id"], {"waiting": False}, merge=True)
    return out
