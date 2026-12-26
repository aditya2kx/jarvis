"""Whose Slack account is whose, by name. Imports nothing heavy: the small Slack bridge uses it too."""

from __future__ import annotations

import re
import unicodedata


def tokens(name: str) -> frozenset[str]:
    plain = "".join(c for c in unicodedata.normalize("NFKD", name or "") if not unicodedata.combining(c))  # é = e
    return frozenset(t for t in re.split(r"[^a-z]+", plain.lower()) if len(t) > 1)


def match(person: dict, members: list[dict]) -> str | None:
    """The one Slack account with this person's first and last name. None when unsure: a wrong tag is worse than none."""
    wanted = [t for t in (tokens(person.get("name", "")), tokens(person.get("adp_name", ""))) if len(t) >= 2]
    hits = {m["id"] for m in members for have in map(tokens, m["names"])
            if len(have) >= 2 and any(have <= want or want <= have for want in wanted)}
    return hits.pop() if len(hits) == 1 else None
