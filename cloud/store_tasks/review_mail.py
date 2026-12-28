"""New Google reviews from Google's own emails, until the Business Profile API is approved.

A scheduled job with no address of its own: it alone can read the inbox, and it hands the Tasks API only the
reviews. It keeps no state; every run sends the last few days again and the API ignores what it has.

An email covers one review (stars in the text) or several (names, comments and a count per star). When a
batch mixes stars, which review got which is not said, so the rating is left empty rather than guessed.

    python3 -m cloud.store_tasks.review_mail [--dry-run]

Env: REVIEW_INBOX_GRANT (JSON), STORE_TASKS_API_URL, STORE_TASKS_INTERNAL_TOKEN,
REVIEW_STORES (JSON ``{"<name in the email>": "<store>"}``).
"""

from __future__ import annotations

import argparse
import datetime
import email.utils
import json
import logging
import os
import re
import sys
import urllib.request

from skills.gmail import inbox

log = logging.getLogger("store_tasks")

SENDER = "businessprofile-noreply@google.com"
QUERY = f"from:{SENDER} subject:(review OR reviews) newer_than:3d"  # Gmail does not match the plural on its own
# Google's email links open only for the account that manages the store, but they carry the ids Google Maps uses
# in public: the review's, and the store's (fid). Without them the link is the store's listing.
IDS = re.compile(r"Reply to review\s*<+https://business\.google\.com/n/\d+/reviews/([\w-]+=*)\?fid=(\d+)")
ONE_REVIEW = "https://www.google.com/maps/reviews/data=!4m6!14m5!1m4!2m3!1s{}!2m1!1s0x0:{:#x}?hl=en"
LISTING = "https://www.google.com/maps/search/?api=1&query=Palmetto+Superfoods+"
STORES = {"Austin": "palmetto", "Houston": "houston"}
NO_COMMENT = "This user only left a rating"
WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5}
SUBJECT = re.compile(r"(?:left a review for |^)Palmetto Superfoods - (\w+)(?:, you got (\d+) new reviews?)?\s*$")


def genuine(message: dict, headers: dict) -> bool:
    """Really from Google: anyone can write that sender's name, so Gmail's own check must have passed."""
    checks = headers.get("authentication-results", "")
    return (email.utils.parseaddr(headers.get("from", ""))[1].lower() == SENDER
            and checks.lstrip().startswith("mx.google.com") and "dmarc=pass" in checks)


def parse(message: dict, stores: dict[str, str]) -> tuple[str, list[dict]] | None:
    """``(store, reviews)`` from one email; None when it is not about new reviews of a store we know."""
    headers: dict[str, str] = {}
    for h in message["payload"].get("headers") or []:
        headers.setdefault(h["name"].lower(), h["value"])  # the first is the one Gmail added
    m = SUBJECT.search(headers.get("subject", ""))
    if not m or m[1] not in stores or not genuine(message, headers):
        return None
    text = inbox.text(message["payload"], "text/plain").replace("\r", "")
    ids = IDS.findall(text)
    text = re.sub(r"<+https?://[^>]*>+", "", text)
    text = re.sub(r" +\n(?=\S)", " ", text)  # a wrapped line ends in a space
    lines = [line.strip() for line in text.split("\n")]
    ends = [i for i, line in enumerate(lines) if line == "Reply to review"]
    start = next((i + 1 for i, line in enumerate(lines) if line == "Read review" or re.match(r"We.ll let customers know", line)), None)
    single = re.search(r"\b([1-5])-star review", text)
    counted = {WORDS[w.lower()]: int(n) for n, w in re.findall(r"\b(\d+) (one|two|three|four|five)-star reviews?", text, re.I)}
    rating = int(single[1]) if single else next(iter(counted)) if len(counted) == 1 else None
    seen = datetime.datetime.fromtimestamp(int(message["internalDate"]) / 1000, datetime.timezone.utc).isoformat()
    if len(ids) != len(ends):
        ids = []  # never pair a review with another one's link
    rows = []
    for n, end in enumerate(ends if start is not None else []):
        block = [line for line in lines[start:end] if line]
        start = end + 1
        if not block:
            continue
        comment = " ".join(block[1:])
        comment = "" if comment == NO_COMMENT else comment
        rows.append({"source": "google", "key": ids[n][0] if ids else f"{message['id']}-{n}", "reviewer": block[0], "rating": rating, "comment": comment,
                     "cut": comment.endswith(("...", "…")), "seen_at": seen, "url": ONE_REVIEW.format(ids[n][0], int(ids[n][1])) if ids else LISTING + m[1]})
    # What was read still goes out: a review without its stars or link beats one nobody hears about.
    expected = int(m[2] or 1)
    if len(rows) != expected or not ids or any(r["rating"] is None for r in rows):
        log.error("store-tasks fail reason=review_mail_partial store=%s mail=%s expected=%s read=%s links=%s stars=%s",
                  stores[m[1]], message["id"], expected, len(rows), len(ids), counted or rating)
    return stores[m[1]], rows


def send(store: str, rows: list[dict]) -> dict:
    req = urllib.request.Request(
        f"{os.environ['STORE_TASKS_API_URL'].rstrip('/')}/internal/stores/{store}/reviews",
        data=json.dumps({"reviews": rows}).encode(),
        headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dry-run", action="store_true", help="show what would be sent")
    ap.add_argument("--query", default=QUERY)
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    stores = json.loads(os.environ.get("REVIEW_STORES") or "null") or STORES
    try:
        found: dict[str, list[dict]] = {}
        for message in inbox.search(args.query, inbox.token(json.loads(os.environ["REVIEW_INBOX_GRANT"]))):
            parsed = parse(message, stores)
            if parsed is None:  # a reply notice, a new store, or Google changed its wording
                log.warning("store-tasks review_mail skipped mail=%s", message["id"])
            elif parsed[1]:
                found.setdefault(parsed[0], []).extend(parsed[1])
        for store, rows in found.items():
            log.info("store-tasks review_mail store=%s read=%s result=%s", store, len(rows),
                     json.dumps(rows, ensure_ascii=False) if args.dry_run else send(store, rows))
    except Exception as e:
        log.error("store-tasks fail reason=review_mail err=%r", e)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
