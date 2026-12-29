"""Read a one-time sign-in code from the operator's Palmetto inbox (adi@mypalmetto.co).

Portals that can email their code (ADP) use this instead of a Slack round-trip, so a
sign-in needs no operator reply. The read-only OAuth grant lives in Secret Manager
``gmail_adi_palmetto`` as JSON ``{refresh_token, client_id, client_secret, email}``.
"""

from __future__ import annotations

import json
import re
import time
import urllib.parse

from google.cloud import secretmanager

from skills.gmail.inbox import get as _get, text as _text, token as _token

SECRET = "gmail_adi_palmetto"
PROJECT = "jarvis-bhaga-prod"

__all__ = ["available", "extract_code", "wait_for_code"]


def _grant() -> dict:
    client = secretmanager.SecretManagerServiceClient()
    name = f"projects/{PROJECT}/secrets/{SECRET}/versions/latest"
    return json.loads(client.access_secret_version(name=name).payload.data.decode())


def available() -> bool:
    """True when the inbox grant exists and this identity can read it."""
    try:
        return bool(_grant().get("refresh_token"))
    except Exception:  # noqa: BLE001
        return False


def extract_code(text: str, digits: int = 6) -> str | None:
    """The first standalone N-digit number in the mail, tags stripped."""
    plain = re.sub(r"<[^>]+>", " ", text or "")
    m = re.search(rf"(?<![\d#])(\d{{{digits}}})(?!\d)", plain)
    return m.group(1) if m else None


def wait_for_code(
    query: str,
    *,
    since_epoch: float,
    timeout_s: int = 300,
    poll_s: int = 5,
    digits: int = 6,
) -> str | None:
    """Poll for a mail matching ``query`` received after ``since_epoch``; return its code."""
    grant = _grant()
    token = _token(grant)
    deadline = time.time() + timeout_s
    q = f"{query} newer_than:1d"
    while time.time() < deadline:
        listing = _get("messages?" + urllib.parse.urlencode({"q": q, "maxResults": 5}), token)
        for stub in listing.get("messages") or []:
            msg = _get(f"messages/{stub['id']}?format=full", token)
            if int(msg.get("internalDate", "0")) / 1000 < since_epoch - 5:
                continue
            code = extract_code(_text(msg.get("payload") or {}), digits)
            if code:
                return code
        time.sleep(poll_s)
    return None
