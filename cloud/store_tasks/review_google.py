"""Google reviews of each store, and the total and rating Google shows, from the Business Profile API.

A scheduled job with no address of its own: it alone holds the Google grant, which could also edit the listings
(Google has no read-only one), so this file only ever sends GET. It hands the Tasks API the latest reviews and
keeps nothing itself; the API ignores what it has. When the API holds fewer than Google shows (the first run, or
after a long outage) it sends every review.

    python3 -m cloud.store_tasks.review_google [--dry-run]

Env: GOOGLE_BUSINESS_GRANT (JSON), STORE_TASKS_API_URL, STORE_TASKS_INTERNAL_TOKEN.
"""

from __future__ import annotations

import argparse
import datetime
import json
import logging
import os
import pathlib
import re
import sys
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

from skills.gmail import inbox

log = logging.getLogger("store_tasks")

API = "https://businessprofilereviews.googleapis.com/v1alpha"
STORES = pathlib.Path(__file__).parent / "stores"
# The reply link opens only for the account that manages the store, but it carries the id Google Maps uses in public.
PUBLIC_ID = re.compile(r"/reviews/([\w-]+=*)")
ONE_REVIEW = "https://www.google.com/maps/reviews/data=!4m6!14m5!1m4!2m3!1s{}!2m1!1s0x0:{:#x}?hl=en"


def google(path: str, access: str, **query) -> dict:
    url = f"{API}/{path}" + (f"?{urllib.parse.urlencode(query)}" if query else "")
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Authorization": f"Bearer {access}"}), timeout=30) as r:
        return json.loads(r.read())


def listed(location: str, access: str, everything: bool = False) -> list[dict]:
    """The 50 last written or changed, or all of them."""
    out, page = [], {}
    while True:
        got = google(f"{location}/reviews", access, pageSize=50, orderBy="updateTime desc", **page)
        out += got.get("reviews") or []
        if not everything or not got.get("nextPageToken"):
            return out
        page = {"pageToken": got["nextPageToken"]}


def row(review: dict, cid: int) -> dict | None:
    """One review as the Tasks API takes it; None when its public id can't be read (saving it under another id
    would post it twice once it can)."""
    m = PUBLIC_ID.search(review.get("reviewReplyUrl") or "")
    if not m:
        log.error("store-tasks fail reason=review_google_id review=%s", review.get("name"))
        return None
    return {"source": "google", "key": m[1], "reviewer": (review.get("reviewer") or {}).get("displayName") or "A Google user",
            "rating": review["starRating"], "comment": review.get("comment") or "", "cut": False,
            "seen_at": review["createTime"], "posted_at": review["createTime"], "url": ONE_REVIEW.format(m[1], cid)}


def send(method: str, path: str, data: dict) -> dict:
    req = urllib.request.Request(
        f"{os.environ['STORE_TASKS_API_URL'].rstrip('/')}/internal/{path}", method=method, data=json.dumps(data).encode(),
        headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())


def run(store: dict, access: str, dry: bool) -> None:
    location, cid = store["google"]["location"], int(store["google"]["cid"])
    rows = lambda everything=False: [r for r in (row(x, cid) for x in listed(location, access, everything)) if r]
    # The time is taken first: a review written after it is added to this total, one before it is already in it.
    day = datetime.datetime.now(ZoneInfo(store["tz"])).isoformat()
    shown = google(f"{location}/reviewSummary", access)
    total, rating = shown["reviewCount"], round(shown["averageRating"], 1)
    latest = rows()
    if dry:
        log.info("store-tasks review_google store=%s total=%s rating=%s latest=%s", store["id"], total, rating, json.dumps(latest, ensure_ascii=False))
        return
    path = f"stores/{store['id']}/reviews"
    got = send("POST", path, {"reviews": latest})
    if got["held"] < total and len(latest) < total:
        first, got = got, send("POST", path, {"reviews": rows(everything=True)})
        got |= {k: first[k] + got[k] for k in ("added", "posted")}
    send("PUT", f"goals/state/{store['id']}.google", {"value": {"total": total, "rating": rating, "day": day}})
    log.info("store-tasks review_google store=%s total=%s rating=%s result=%s", store["id"], total, rating, got)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dry-run", action="store_true", help="show what would be sent")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    stores = [s for s in (json.loads(p.read_text()) for p in sorted(STORES.glob("*.json"))) if s.get("google")]
    try:
        access = inbox.token(json.loads(os.environ["GOOGLE_BUSINESS_GRANT"]))
    except Exception as e:
        log.error("store-tasks fail reason=review_google_access err=%r", e)
        return 1
    failed = 0
    for store in stores:  # one store's trouble does not hold up the other
        try:
            run(store, access, args.dry_run)
        except Exception as e:
            log.error("store-tasks fail reason=review_google store=%s err=%r", store["id"], e)
            failed = 1
    return failed


if __name__ == "__main__":
    sys.exit(main())
