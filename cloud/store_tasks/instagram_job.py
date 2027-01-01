"""Finds new Instagram posts about the stores and reads the known ones again, twice a day.

A scheduled job with no address of its own. It alone runs the readers on a schedule, and hands the Tasks API what it
found. Morning: tagged posts, our own posts and live stories (a story lasts a day). Evening: tagged posts. Mondays: a
search for posts that only name us. Known posts are read again daily while they are new, then weekly, then monthly, and
on a month's last evening. Creators marketing told a store about in Slack are looked up on their own pages too: each
morning for as long as the console's settings say, until both a story and a post are found. What Apify's month has left decides how much of the last three happens; finding new posts goes first.

    python3 -m cloud.store_tasks.instagram_job [--dry-run] [--links FILE]

``--links``: read these posts and save them without telling Slack, for loading history.
Env: APIFY_TOKEN, STORE_TASKS_GEMINI_TOKEN, STORE_TASKS_API_URL, STORE_TASKS_SLACK_URL,
STORE_TASKS_INTERNAL_TOKEN.
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import datetime
import json
import logging
import math
import os
import pathlib
import sys
import urllib.request
from zoneinfo import ZoneInfo

from cloud.store_tasks import instagram as ig, instagram_place as place, instagram_visits as vis

log = logging.getLogger("store_tasks")

STORES = pathlib.Path(__file__).parent / "stores"
TZ = ZoneInfo("America/Chicago")
STATE = "goals/state/all.instagram"
MONEY = "goals/state/all.money"  # until when the reading money is short, for the alert
LOW = 0.10  # of the month's money: from here creators are looked up only with money to spare, and the owner is told if it will not last
TOKEN_DAYS, TOKEN_LEAST = 14, 1.0  # Apify's prepaid tokens: how long one lasts, and the fewest dollars it can hold
CORE_A_DAY = 0.065  # dollars kept for finding new posts until Apify's month starts again
A_SEARCH = 0.25
A_POST = 0.0027
A_CREATOR = 0.01  # one creator's live stories, or a few days of their posts
AGAIN = ((14, 20), (90, 6.5 * 24), (3650, 29 * 24))  # up to this many days old: read again after this many hours
SENT = ("id", "by", "name", "own", "collab", "type", "at", "caption", "place", "url", "likes", "views", "comments")


def api(method: str, path: str, data: dict | bytes | None = None) -> dict:
    raw = isinstance(data, bytes)
    req = urllib.request.Request(
        f"{os.environ['STORE_TASKS_API_URL'].rstrip('/')}/internal/{path}", method=method, data=data if raw or data is None else json.dumps(data).encode(),
        headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "image/jpeg" if raw else "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())


def to_read_again(known: list[dict], now: datetime.datetime, room: int) -> list[str]:
    """Links of the posts due for a new reading, newest first, no more than the money allows."""
    month_end = (now + datetime.timedelta(days=1)).month != now.month and now.hour >= 12
    due = []
    for p in known:
        if p["type"] == "story" or not (p["stores"] or p["check"]):
            continue
        age, since = now - datetime.datetime.fromisoformat(p["at"]), now - datetime.datetime.fromisoformat(p["read_at"])
        wait = next(h for d, h in AGAIN if age.days < d)
        if since >= datetime.timedelta(hours=wait) or (month_end and age.days < 90 and since >= datetime.timedelta(hours=6)):
            due.append(p)
    return [p["url"] for p in sorted(due, key=lambda p: p["at"], reverse=True)[:max(0, room)]]


def to_buy(money: float, days: float, creators: list[int]) -> float:
    """Dollars missing until Apify's month starts again, 0 when it will last. ``creators``: pages to look up on each day to come."""
    need = lambda n: n * CORE_A_DAY + sum(creators[:math.ceil(n)]) * A_CREATOR
    missing = need(days) - money
    return 0.0 if missing <= 0 else max(TOKEN_LEAST, math.ceil(round(min(missing, need(min(days, TOKEN_DAYS))) * 10, 6)) / 10)


def placed(posts: list[dict], stores: list[dict], visits: list[dict]) -> list[dict]:
    """The posts with their stores. One that names us nowhere is kept only when its pictures show our name."""
    got = api("GET", "social/reference")["photos"]
    reference = {s: [base64.b64decode(p) for p in photos] for s, photos in got.items()}
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        seen = pool.map(lambda p: place.look(p, stores, reference), posts)
        return [{**p, **place.decide(p, stores, s, vis.behind(p, visits))} for p, s in zip(posts, seen)
                if p.get("named", True) or (s or {}).get("palmetto_shown")]


def send(posts: list[dict], quiet: bool) -> dict:
    """Pictures go last: a post without one is still a post."""
    out = {"added": [], "changed": 0}
    for i in range(0, len(posts), 50):
        got = api("POST", "social/posts", {"quiet": quiet, "posts": [{k: p[k] for k in (*SENT, "stores", "why", "check") if k in p} for p in posts[i:i + 50]]})
        out = {"added": out["added"] + got["added"], "changed": out["changed"] + got["changed"]}
    for p in posts:
        if p["id"] in out["added"] and p.get("cover") and (p["stores"] or p["check"]):
            try:
                api("PUT", f"social/posts/{p['id']}/picture", place.small(place.fetch(p["cover"]), 320, square=True))
            except Exception as e:
                log.error("store-tasks fail reason=instagram_picture post=%s err=%r", p["id"], e)
    return out


def run(now: datetime.datetime, links: list[str] | None, dry: bool) -> int:
    stores = [s for s in (json.loads(p.read_text()) for p in sorted(STORES.glob("*.json"))) if s.get("instagram")]
    known = api("GET", "social/known")["posts"]
    have = {p["id"] for p in known}
    failed: list[str] = []

    def attempt(what: str, read) -> list:
        """One reader's trouble does not hold up the others."""
        try:
            return read()
        except Exception as e:
            log.error("store-tasks fail reason=instagram_read what=%s err=%r", what, e)
            failed.append(what)
            return []

    money_note = None
    visits = attempt("visits", lambda: vis.read(stores, now.date()))
    if links is not None:
        found = attempt("links", lambda: ig.by_link([u for u in links if ig.code_of(u) not in have], limit=1.0))
    else:
        money, days, month = ig.left()
        low = month * LOW
        spare = money - days * CORE_A_DAY
        last = ((api("GET", STATE) or {}).get("value") or {}).get("found_at")
        gap = (now - datetime.datetime.fromisoformat(last)).days if last else 3
        since = f"{min(max(3, gap + 2), 30)} days"
        morning = now.hour < 12
        found = attempt("tagged", lambda: ig.tagged(since))
        if morning:
            found += attempt("own", lambda: ig.own(since)) + attempt("stories", ig.stories)
            if now.weekday() == 0 and spare > A_SEARCH:
                words = [w for s in stores for w in s["instagram"]["searches"]]
                urls = attempt("search", lambda: ig.search(words, "14 days"))
                fresh = [u for u in urls if ig.code_of(u) not in have | {p["id"] for p in found}]
                found += attempt("search links", lambda: ig.by_link(fresh))
                spare -= A_SEARCH
            rules = api("GET", "social/lookup")["stores"] if visits else {}
            since = f"{max((r['posts_every'] for r in rules.values()), default=1) + 1} days"
            # Once low, half of what is to spare; the other half is for new numbers of the posts already held.
            room = max(0, int((money - low if money > low else spare / 2) / A_CREATOR))
            for kind, look_up in (("stories", ig.their_stories), ("posts", lambda who: ig.their_posts(who, since))):
                every = vis.due(visits, [*known, *(p for p in found if ig.about_us(p))], rules, now.date(), kind)
                who, room = every[:room], max(0, room - len(every))
                if len(who) < len(every):
                    log.warning("store-tasks instagram skipped creators=%s kind=%s left=%.2f", len(every) - len(who), kind, money)
                if who:
                    theirs = attempt("creators", lambda: look_up(who))
                    found += [{**p, "named": ig.about_us(p)} for p in theirs if vis.behind(p, visits)]
                    spare -= len(who) * A_CREATOR
        if morning:
            renews = (now + datetime.timedelta(days=days)).isoformat()
            to_come = [sum(len(vis.due(visits, [*known, *found], rules, now.date() + datetime.timedelta(days=n), k)) for k in ("stories", "posts"))
                       for n in range(1, math.ceil(days) + 1)]
            buy = to_buy(money, days, to_come)
            if money > low:
                money_note = {"until": None}
            elif buy:
                money_note = {"until": renews, "left": round(money, 2), "buy": buy}
        read_now = {p["id"] for p in found}
        again = to_read_again([p for p in known if p["id"] not in read_now], now, int(spare / A_POST))
        found += attempt("again", lambda: ig.by_link(again))
        log.info("store-tasks instagram left=%.2f days=%.1f again=%s", money, days, len(again))
    ours = {p["id"] for p in known if p["stores"] or p["check"]}
    posts = list({p["id"]: p for p in found if p["id"] in ours or (p["id"] not in have and (links is not None or "named" in p or ig.about_us(p)))}.values())
    new = placed(ig.once([p for p in posts if p["id"] not in have], known), stores, visits)
    if dry:
        for p in new:
            log.info("store-tasks instagram would add %s", json.dumps({k: p[k] for k in ("id", "by", "type", "at", "stores", "why", "check", "views", "likes")}, ensure_ascii=False))
        log.info("store-tasks instagram dry run new=%s known=%s failed=%s", len(new), len(posts) - len(new), failed)
        return bool(failed)
    got = send([*new, *(p for p in posts if p["id"] in have)], quiet=links is not None)
    if links is None and not {"tagged", "own", "stories"} & set(failed):
        api("PUT", STATE, {"value": {"found_at": now.isoformat()}})
    if money_note:
        api("PUT", MONEY, {"value": money_note})
    log.info("store-tasks instagram result added=%s changed=%s failed=%s", len(got["added"]), got["changed"], failed)
    return bool(failed)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dry-run", action="store_true", help="read, and show what would be saved")
    ap.add_argument("--links", type=pathlib.Path, help="a file with one post link per line")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        return int(run(datetime.datetime.now(TZ), args.links.read_text().split() if args.links else None, args.dry_run))
    except Exception as e:
        log.error("store-tasks fail reason=instagram err=%r", e)
        return 1


if __name__ == "__main__":
    sys.exit(main())
