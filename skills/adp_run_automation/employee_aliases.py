#!/usr/bin/env python3
"""Automatic detection + onboarding of newly-hired employees in ADP scrapes.

Problem: ADP exports use two forms of the same name — Timecard XLSX has
"Last First [MI]" (no comma), Earnings XLSX has "Last, First [MI]" (with
comma). The store profile (`palmetto.json`) maps every observed raw form
to a single canonical "Last, First" via `employees.aliases`. When a new
hire shows up in a scrape, their raw_name has no entry, so downstream the
record gets recorded with `employee_id == raw_name` — that splits one
person into two ledger identities (e.g. "Padron Lisette" AND "Padron,
Lisette"), breaks joins, and quietly forks the tip pool.

This module closes that loop AUTOMATICALLY (no human in the loop required):

    1. After parsing any ADP export, call `detect_new_employees(records, aliases)`
       to extract the set of raw_names not yet covered.
    2. For each new raw_name, derive the canonical "Last, First" form
       via `derive_canonical(raw)` (one-token-then-comma rule).
    3. `update_profile_with_new_aliases(profile_path, new_pairs)` rewrites
       the JSON in-place, adding BOTH forms ("X Y", "X, Y") -> "X, Y".
    4. Send a Slack DM via notify.py so the operator sees the new addition
       and can correct any mis-parsed canonical (e.g. compound last names).

The caller (typically backfill_from_downloads.py) then RE-PARSES the
source files with the updated aliases map so the records written to the
raw sheets get canonical employee_ids the first time, not raw forms.
"""

from __future__ import annotations

import json
import pathlib
from typing import Iterable


def _comma_free_key(name: str) -> str:
    return " ".join(name.replace(",", " ").split()).casefold()


def derive_canonical(raw_name: str, directory_names: Iterable[str] = ()) -> str:
    """Convert a raw ADP name into the canonical "Last, First [middle/MI]" form.

    Rules (matches the convention in palmetto.json):
        * If the name already contains a comma, return it stripped.
        * Otherwise, if exactly one ADP Directory name has the same words in
          the same order, that is the canonical: the Directory knows where a
          two-word surname ends ("Van Berg Anna" -> "Van Berg, Anna").
        * Otherwise, the FIRST whitespace-separated token is the last name;
          the rest is the first name + any middle/MI. Insert a comma after
          the first token.

    Examples:
        "Padron Lisette"     -> "Padron, Lisette"
        "Latham Aubree N"    -> "Latham, Aubree N"
        "Garcia, Jacob"      -> "Garcia, Jacob"        (already canonical)
        "Johnson Dolce J"    -> "Johnson, Dolce J"

    Caveat: with no Directory match, compound last names (e.g. "Van Der
    Berg Anna") are mis-split as ("Van", "Der Berg Anna").
    """
    name = raw_name.strip()
    if "," in name:
        # Normalize whitespace around the comma.
        last, _, rest = name.partition(",")
        return f"{last.strip()}, {rest.strip()}"
    key = _comma_free_key(name)
    hits = {" ".join(d.split()) for d in directory_names if "," in d and _comma_free_key(d) == key}
    if len(hits) == 1:
        return derive_canonical(hits.pop())
    parts = name.split()
    if len(parts) < 2:
        # Single-token name (e.g. mononym) — can't form Last,First. Keep as-is.
        return name
    last = parts[0]
    rest = " ".join(parts[1:])
    return f"{last}, {rest}"


def detect_new_employees(
    records: Iterable[dict],
    aliases: dict[str, str],
    *,
    raw_name_field: str = "raw_employee_name",
    fallback_field: str = "employee_name",
    directory_names: Iterable[str] = (),
) -> list[tuple[str, str]]:
    """Return [(raw_name, derived_canonical), ...] for unknown employees.

    Looks up each record's raw_employee_name (or employee_name as fallback
    if raw is empty/missing) in `aliases`. Any value not present gets a
    derived canonical guess. Duplicates within the batch are de-duped.

    Empty/whitespace raw_names are skipped silently — they show up in
    summary rows like "Total Paid Hours:" headers that the parser couldn't
    associate with a person.
    """
    directory_names = list(directory_names)
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    for rec in records:
        raw = (rec.get(raw_name_field) or rec.get(fallback_field) or "").strip()
        if not raw or raw in aliases or raw in seen:
            continue
        seen.add(raw)
        out.append((raw, derive_canonical(raw, directory_names)))
    return out


def update_profile_with_new_aliases(
    profile_path: pathlib.Path,
    new_pairs: list[tuple[str, str]],
) -> dict:
    """LEGACY: write new aliases into the store profile JSON.

    Kept for backward compatibility. New code should call
    `update_sheet_with_new_aliases(store, new_pairs)` instead, which writes
    to bhaga_model > employees (the canonical SOT). This local file is now
    just a bootstrap pointer.

    For each (raw, canonical) pair, adds both forms to aliases:
        raw       -> canonical
        canonical -> canonical

    Idempotent: skips pairs already present.
    """
    profile = json.loads(profile_path.read_text())
    aliases = profile.setdefault("employees", {}).setdefault("aliases", {})
    added = 0
    for raw, canonical in new_pairs:
        if raw not in aliases:
            aliases[raw] = canonical
            added += 1
        if canonical not in aliases:
            aliases[canonical] = canonical
            added += 1
    if added:
        profile_path.write_text(json.dumps(profile, indent=2) + "\n")
    return profile


def update_aliases_bq(
    store: str,
    new_pairs: list[tuple[str, str]],
) -> int:
    """Write new aliases into BQ employee_aliases table (BQ-canonical).

    For each (raw_name, canonical) pair, MERGEs into employee_aliases on
    (store, raw_name). Idempotent: re-running the same pair is a no-op.

    Returns the count of successfully written alias pairs.
    """
    if not new_pairs:
        return 0
    import datetime  # noqa: PLC0415
    from core.datastore import load_rows  # noqa: PLC0415

    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    rows = [
        {
            "store": store,
            "raw_name": raw,
            "canonical_name": canonical,
            "notes": "",
            "updated_at": now_iso,
            "updated_by": "auto-detect",
        }
        for raw, canonical in new_pairs
    ]
    try:
        load_rows(
            "employee_aliases", rows,
            merge_keys=["store", "raw_name"],
            column_bq_types={"updated_at": "TIMESTAMP"},
        )
        return len(rows)
    except Exception as exc:
        print(f"[employee_aliases] WARN: failed to write {len(rows)} alias(es) to BQ: {exc!r}")
        return 0


# Keep old name as an alias so any call sites not yet updated still work.
update_sheet_with_new_aliases = update_aliases_bq
