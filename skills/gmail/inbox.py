"""Read-only Gmail calls from an OAuth grant ``{refresh_token, client_id, client_secret}``. No Google client library."""

from __future__ import annotations

import base64
import email.utils
import json
import urllib.parse
import urllib.request

API = "https://gmail.googleapis.com/gmail/v1/users/me"


def token(grant: dict) -> str:
    body = urllib.parse.urlencode({
        "client_id": grant["client_id"],
        "client_secret": grant["client_secret"],
        "refresh_token": grant["refresh_token"],
        "grant_type": "refresh_token",
    }).encode()
    with urllib.request.urlopen("https://oauth2.googleapis.com/token", body, timeout=20) as r:
        return json.loads(r.read())["access_token"]


def get(path: str, access: str) -> dict:
    req = urllib.request.Request(f"{API}/{path}", headers={"Authorization": f"Bearer {access}"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


def headers(message: dict) -> dict[str, str]:
    """By lower-case name. The first of each is kept: that is the one Gmail added."""
    out: dict[str, str] = {}
    for h in message["payload"].get("headers") or []:
        out.setdefault(h["name"].lower(), h["value"])
    return out


def genuine(message: dict, sender: str) -> bool:
    """Really from ``sender``: anyone can write that name, so Gmail's own check must have passed."""
    h = headers(message)
    checks = h.get("authentication-results", "")
    return (email.utils.parseaddr(h.get("from", ""))[1].lower() == sender
            and checks.lstrip().startswith("mx.google.com") and "dmarc=pass" in checks)


def text(payload: dict, mime: str | None = None) -> str:
    """The message's text, every part of it, or only the parts of one ``mime`` type."""
    parts = []
    data = (payload.get("body") or {}).get("data")
    if data and mime in (None, payload.get("mimeType")):
        parts.append(base64.urlsafe_b64decode(data + "==").decode("utf-8", "ignore"))
    parts += [text(p, mime) for p in payload.get("parts") or []]
    return "\n".join(p for p in parts if p)


def search(query: str, access: str, limit: int = 50) -> list[dict]:
    """Full messages matching a Gmail search, newest first."""
    found = get("messages?" + urllib.parse.urlencode({"q": query, "maxResults": limit}), access)
    return [get(f"messages/{m['id']}?format=full", access) for m in found.get("messages") or []]
