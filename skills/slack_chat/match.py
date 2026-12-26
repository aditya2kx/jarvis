"""Payroll name → Slack member, for @mentions (mirrored in the Operator Console's lib/slack/match.ts)."""

from __future__ import annotations

import re


def name_parts(canonical: str) -> tuple[str, str]:
    """('first', 'last') from payroll 'Last, First M' (or 'First Last')."""
    raw = canonical.strip().lower()
    if "," in raw:
        last, first = (s.strip() for s in raw.split(",", 1))
        return (first.split() or [""])[0], last
    parts = raw.split()
    return (parts[0] if parts else ""), (parts[-1] if len(parts) > 1 else "")


def display_name(canonical: str) -> str:
    raw = (canonical or "").strip()
    if ", " in raw:
        last, first = raw.split(", ", 1)
        return f"{first.strip()} {last.strip()}".strip()
    return raw


def match_member(canonical: str, members: list[dict]) -> dict | None:
    """The one member for a payroll name: full name, then first+last words, a unique first name,
    then a unique last name (nickname in Slack). None when nobody or more than one fits."""
    first, last = name_parts(canonical)
    if not first:
        return None
    words = [(m, (m.get("username") or "").lower().split()) for m in members]
    for test in (
        lambda w: w == [first, last] if last else w == [first],
        lambda w: first in w and (not last or last in w),
        lambda w: bool(w) and w[0] == first,
    ):
        hits = [m for m, w in words if test(w)]
        if len(hits) == 1:
            return hits[0]
        if len(hits) > 1:
            return None
    plain = re.sub(r"[^a-z]", "", last)
    hits = [m for m, w in words if plain and w and re.sub(r"[^a-z]", "", w[-1]) == plain]
    return hits[0] if len(hits) == 1 else None


def mention_for(canonical: str, members: list[dict]) -> str:
    """``<@id>``, or plain ``@First Last`` when no single member matches."""
    m = match_member(canonical, members)
    return f"<@{m['id']}>" if m else f"@{display_name(canonical)}"
