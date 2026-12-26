"""Where new Google reviews come from — the one seam for Google Business Profile.

Nothing is connected today. Until it is, ``process_reviews`` finds no new reviews and
writes nothing, so stored reviews and past bonuses stay exactly as they are.

To connect Google Business Profile, implement ``fetch_new_reviews`` and set
``CONNECTED = True``. Access, record shape and the backfill since 2026-10-30 are
described in ``docs/google-reviews-source.md``.

Each record returned:

    {"posted_at":  "2026-11-03T19:27:00-06:00",  # ISO 8601 with offset (review createTime)
     "rating":     5,                            # 1-5
     "reviewer":   "Jane D",                     # public display name
     "comment":    "Great bowls, thanks Sam!",   # "" for a rating with no text
     "review_url": "https://..."}                # optional

``process_reviews`` derives ``review_id`` from posted_at, reviewer and comment, drops
reviews it already stored, and applies the bonus rules.
"""

from __future__ import annotations

CONNECTED = False


def fetch_new_reviews(store: str, since_ts_ms: int) -> list[dict]:
    """Reviews for ``store`` posted after ``since_ts_ms`` (UTC epoch ms)."""
    return []
