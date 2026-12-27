"""The Slack account saved for each person in Store Tasks (the 1:1 link of Issue #648)."""

from __future__ import annotations

import json
import logging
import os
import urllib.request

logger = logging.getLogger(__name__)


def saved_accounts(store: str) -> list[dict]:
    """``{"name", "adp_name", "slack_id"}`` rows, ``store``'s people first. Empty (tags then fall
    back to name matching) when Store Tasks is not configured or does not answer."""
    base = os.environ.get("STORE_TASKS_API_URL", "").rstrip("/")
    token = os.environ.get("STORE_TASKS_INTERNAL_TOKEN", "")
    if not base or not token:
        logger.warning("BREADCRUMB slack_accounts unavailable store=%s err=Store Tasks not configured", store)
        return []
    req = urllib.request.Request(f"{base}/internal/stores/{store}/slack-accounts",
                                 headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode())["accounts"]
    except Exception as exc:  # noqa: BLE001 — the post still goes out, tagged by name
        logger.warning("BREADCRUMB slack_accounts unavailable store=%s err=%s", store, exc)
        return []
