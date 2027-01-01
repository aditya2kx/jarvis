"""Reads public Instagram posts through Apify, a paid reading service, with no Instagram account of ours.

Every run has a cost limit. Numbers are Instagram's own: some of Apify's fields add plays on Facebook, which one reel
had twice as many of. A number that is hidden or was not read is None, never zero.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import re
import time
import urllib.request

log = logging.getLogger("store_tasks")

API = "https://api.apify.com/v2/"
OURS = "palmettosuperfoods"
PROFILE = f"https://www.instagram.com/{OURS}/"
POSTS, STORIES = "apify/instagram-scraper", "data-slayer/instagram-stories-scraper"
REELS, GOOGLE = "deepmine/instagram-reels-search", "apify/google-search-scraper"
KIND = {"Video": "reel", "Sidecar": "carousel", "Image": "image"}
LINK = re.compile(r"instagram\.com/(?:[\w.]+/)?(?:reels?|p|tv)/([\w-]{5,40})")
WAIT_SECONDS = 420


class ReadFailed(Exception):
    """Apify did not finish a run, or finished it with nothing usable."""


def call(path: str, data: dict | None = None) -> dict | list:
    req = urllib.request.Request(API + path, data=None if data is None else json.dumps(data).encode(),
                                 headers={"Authorization": f"Bearer {os.environ['APIFY_TOKEN'].strip()}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def left() -> tuple[float, float, float]:
    """Dollars left in Apify's month, days until it starts again, and the whole month's dollars."""
    d = call("users/me/limits")["data"]
    end = datetime.datetime.fromisoformat(d["monthlyUsageCycle"]["endAt"].replace("Z", "+00:00"))
    days = (end - datetime.datetime.now(datetime.timezone.utc)).total_seconds() / 86400
    month = d["limits"]["maxMonthlyUsageUsd"]
    return month - d["current"]["monthlyUsageUsd"], max(days, 0.0), month


def read(reader: str, ask: dict, limit: float, wait: float = WAIT_SECONDS) -> list[dict]:
    """One run, never more than ``limit`` dollars. Not started twice: a second run would be paid for too."""
    run = call(f"acts/{reader.replace('/', '~')}/runs?maxTotalChargeUsd={limit}", ask)["data"]
    began = time.monotonic()
    while run["status"] in ("READY", "RUNNING", "TIMING-OUT", "ABORTING"):
        if time.monotonic() - began > wait:
            raise ReadFailed(f"{reader} run {run['id']} is still going")
        time.sleep(3)
        run = call(f"actor-runs/{run['id']}")["data"]
    if run["status"] != "SUCCEEDED":
        raise ReadFailed(f"{reader} run {run['id']} ended {run['status']}")
    return call(f"datasets/{run['defaultDatasetId']}/items?clean=1")


def code_of(url: str) -> str | None:
    m = LINK.search(url or "")
    return m[1] if m else None


def _names(people) -> list[str]:
    return [(u.get("username") or "").lower() for u in people or [] if isinstance(u, dict)]


def _shown(v) -> int | None:
    return v if isinstance(v, int) and v >= 0 else None


def _views(x: dict) -> int | None:
    if x.get("igPlayCount") is not None:
        return _shown(x["igPlayCount"])
    return None if _shown(x.get("videoPlayCount")) is None else max(0, x["videoPlayCount"] - (x.get("fbPlayCount") or 0))


def post(x: dict) -> dict | None:
    """A post from the main reader. ``names``, ``pictures`` and ``video`` are for telling the store, not for saving."""
    if not x.get("shortCode") or not x.get("timestamp") or x.get("type") not in KIND:
        return None
    by, kind = x["ownerUsername"].lower(), KIND[x["type"]]
    tagged, shared = _names(x.get("taggedUsers")), _names(x.get("coauthorProducers"))
    pictures = [k["displayUrl"] for k in x.get("childPosts") or [] if k.get("displayUrl")] or [u for u in [x.get("displayUrl")] if u]
    return {"id": x["shortCode"], "by": by, "name": x.get("ownerFullName") or "", "own": by == OURS, "collab": OURS in shared,
            "type": kind, "at": x["timestamp"].replace("Z", "+00:00"), "caption": (x.get("caption") or "").strip(), "place": x.get("locationName") or "",
            "url": f"https://www.instagram.com/{'reel' if kind == 'reel' else 'p'}/{x['shortCode']}/",
            "likes": _shown(x.get("likesCount")), "comments": _shown(x.get("commentsCount")), "views": _views(x) if kind == "reel" else None,
            "names": [*tagged, *shared, *(m.lower() for m in x.get("mentions") or [])], "pictures": pictures, "video": x.get("videoUrl"),
            "cover": x.get("displayUrl")}


def story(x: dict) -> dict | None:
    """A live story, ours or a creator's own. One we passed on belongs to whoever made it."""
    if not x.get("code") or not x.get("taken_at"):
        return None
    maker = x.get("reshared_story_media_author") or {}
    names = [((m.get("user") or {}).get("username") or "").lower() for m in x.get("reel_mentions") or []]
    owner = (x.get("creator_username") or OURS).lower()
    by = owner if owner != OURS else (maker.get("username") or "").lower() or next((n for n in names if maker and n != OURS), OURS)
    pictures = [i["url"] for i in ((x.get("image_versions") or {}).get("items") or [])[:1]]
    video = next((v["url"] for v in x.get("video_versions") or [] if v.get("url")), None)
    return {"id": f"s-{x['code']}", "by": by, "name": (maker.get("full_name") if owner == OURS else x.get("creator_full_name")) or "", "own": by == OURS, "collab": False, "type": "story",
            "at": datetime.datetime.fromtimestamp(x["taken_at"], datetime.timezone.utc).isoformat(), "caption": ((x.get("caption") or {}).get("text") or "").strip(),
            "place": (x.get("location") or {}).get("name") or "", "url": x.get("story_permalink") or "", "likes": None, "comments": None, "views": None,
            "names": [*names, *([OURS] if owner == OURS else [])], "pictures": pictures, "video": video, "cover": pictures[0] if pictures else None}


def about_us(p: dict) -> bool:
    """Tagged, named in the caption, or placed at the shop. Anything else is left alone (owner's rule)."""
    return p["own"] or OURS in p["names"] or "palmetto" in f"{p['caption']} {p['place']}".lower()


def _posts(rows: list[dict]) -> list[dict]:
    return [p for p in map(post, rows) if p]


def tagged(since: str, limit: float = 0.12) -> list[dict]:
    return _posts(read(POSTS, {"directUrls": [PROFILE], "resultsType": "mentions", "resultsLimit": 60, "onlyPostsNewerThan": since}, limit))


def own(since: str, limit: float = 0.08) -> list[dict]:
    return _posts(read(POSTS, {"directUrls": [PROFILE], "resultsType": "posts", "resultsLimit": 30, "onlyPostsNewerThan": since}, limit))


def stories(limit: float = 0.05) -> list[dict]:
    return [s for s in map(story, read(STORIES, {"usernames": [OURS]}, limit)) if s]


def their_stories(creators: list[str]) -> list[dict]:
    return [s for s in map(story, read(STORIES, {"usernames": creators}, 0.03 + 0.02 * len(creators))) if s]


def their_posts(creators: list[str], since: str) -> list[dict]:
    return _posts(read(POSTS, {"directUrls": [f"https://www.instagram.com/{c}/" for c in creators], "resultsType": "posts", "resultsLimit": 10,
                               "onlyPostsNewerThan": since}, 0.03 + 0.03 * len(creators)))


def passed_on(s: dict) -> bool:
    return f"/stories/{OURS}/" in s["url"]


def once(new: list[dict], known: list[dict]) -> list[dict]:
    """A creator's story and our sharing of it are two stories on Instagram with nothing linking them. Keep one: each of
    ours is matched with one by the same creator from the day before it. One already saved stays; else the creator's own."""
    kept, used = [], set()
    when = lambda s: datetime.datetime.fromisoformat(s["at"])
    for s in sorted(new, key=lambda s: (s["type"] == "story" and passed_on(s), s["at"])):
        if s["type"] != "story" or s["own"] or not (passed_on(s) or OURS in s["names"]):
            kept.append(s)
            continue
        twin = next((o for o in [*known, *kept] if o["type"] == "story" and o["by"] == s["by"] and o["id"] not in used and passed_on(o) != passed_on(s)
                     and OURS in o.get("names", [OURS])
                     and datetime.timedelta() <= (when(s) - when(o)) * (1 if passed_on(s) else -1) <= datetime.timedelta(days=1)), None)
        if twin:
            used.add(twin["id"])
        else:
            kept.append(s)
    return kept


def by_link(urls: list[str], limit: float = 0.4, wait: float = WAIT_SECONDS) -> list[dict]:
    return _posts(read(POSTS, {"directUrls": urls, "resultsType": "posts", "resultsLimit": 1}, limit, wait)) if urls else []


def search(words: list[str], since: str, limit: float = 0.12) -> list[str]:
    """Links that may be about us, from Instagram's reel search and Google. They are read by link before anything is kept."""
    reels = read(REELS, {"keywords": words, "maxResultsPerKeyword": 15, "maxResults": 15 * len(words), "onlyPostsNewerThan": since, "includeDetails": True,
                         "sortBy": "relevance"}, limit)
    found = {r["shortCode"] for r in reels if r.get("shortCode") and (
        OURS in [*_names(r.get("taggedUsers")), *_names(r.get("collaborators"))] or "palmetto" in f"{r.get('caption')} {r.get('locationName')}".lower())}
    pages = read(GOOGLE, {"queries": "\n".join(f'site:instagram.com "{w}"' for w in words if "palmetto" in w), "maxPagesPerQuery": 1, "resultsPerPage": 10}, limit)
    found |= {c for q in pages for r in q.get("organicResults") or [] if (c := code_of(r.get("url")))}
    return [f"https://www.instagram.com/p/{c}/" for c in sorted(found)]
