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


def _tokens(name: str) -> frozenset[str]:
    return frozenset(w for w in re.split(r"[^a-z]+", (name or "").lower()) if len(w) > 1)


def saved_account(canonical: str, accounts: list[dict]) -> str | None:
    """The Slack id Store Tasks has saved for a payroll name (``accounts``: ``{"name",
    "adp_name", "slack_id"}``, this store's people first): by ADP name, else by their own name."""
    want = _tokens(canonical)
    first, last = name_parts(canonical)
    for hit in (
        lambda a: bool(want) and _tokens(a.get("adp_name") or "") == want,
        lambda a: bool(last) and name_parts(a.get("name") or "") == (first, last),
    ):
        ids = [a["slack_id"] for a in accounts if a.get("slack_id") and hit(a)]
        if ids:
            return ids[0]
    return None


def resolve_member(canonical: str, members: list[dict], accounts: list[dict] | None = None) -> dict | None:
    """The saved account first; a name match only for people without one, and never onto an
    account saved for somebody else."""
    accounts = accounts or []
    uid = saved_account(canonical, accounts)
    if uid:
        known = next((m for m in members if m.get("id") == uid), None)
        return known or {"id": uid, "username": display_name(canonical)}
    taken = {a.get("slack_id") for a in accounts}
    return match_member(canonical, [m for m in members if m.get("id") not in taken])


def mention_for(canonical: str, members: list[dict], accounts: list[dict] | None = None) -> str:
    """``<@id>``, or plain ``@First Last`` when there is no saved account and no single name match."""
    m = resolve_member(canonical, members, accounts)
    return f"<@{m['id']}>" if m else f"@{display_name(canonical)}"
