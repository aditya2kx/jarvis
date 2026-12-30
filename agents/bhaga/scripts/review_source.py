"""Google reviews for the staff bonus, read from Store Tasks: the same saved reviews, dollars and start date its
Slack posts announce, so what was promised and what is paid can't differ."""

from __future__ import annotations

import json
import os
import urllib.request


def fetch(store: str) -> list[dict]:
    """Every review that counts from the bonus start on: ``{"id", "posted_at", "rating", "reviewer", "comment", "url",
    "bonus"}``; ``bonus`` is the dollars shared for it, 0 when it earns none."""
    req = urllib.request.Request(
        f"{os.environ['STORE_TASKS_API_URL'].rstrip('/')}/internal/stores/{store}/review-bonuses",
        headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())["reviews"]
