"""Menu items that sold out, from Square. Read every few minutes: Square keeps only what is off now, so each time
something goes off or comes back is noted here."""

from __future__ import annotations

import datetime
import re

from cloud.store_tasks import auth
from cloud.store_tasks.goal_shifts import clock

SOURCE = "Sold-out items"
SHOWN = 3


def off_now(objects: list[dict], location: str) -> dict[str, str]:
    """Catalog objects marked sold out at a location: id → the name staff know it by."""
    items = {o["id"]: o["item_data"].get("name", "") for o in objects if o["type"] == "ITEM"}
    out = {}
    for o in objects:
        d = o.get("item_variation_data") or o.get("modifier_data")
        if d and any(v.get("location_id") == location and v.get("sold_out") for v in d.get("location_overrides") or []):
            out[o["id"]] = (items.get(d.get("item_id"), "") or d.get("name") or "").strip()
    return {k: v for k, v in out.items() if v}


def tidy(names: list[str]) -> str:
    """'2x Hemp Protein Powder 30g' and 'Hemp Protein Powder 15g' are one thing to the team."""
    seen: dict[str, str] = {}
    for n in names:
        plain = re.sub(r"^\d+x\s+|\s*\(?\b\d+(\.\d+)?\s?(g|oz)\b\.?\)?", "", n, flags=re.I).strip()
        plain = plain.capitalize() if plain.isupper() else plain
        seen.setdefault(plain.lower(), plain)
    shown = list(seen.values())
    if len(shown) > SHOWN:
        return ", ".join(shown[:SHOWN]) + f" and {len(shown) - SHOWN} more"
    return " and ".join([", ".join(shown[:-1]), shown[-1]] if len(shown) > 1 else shown)


def update(watch: dict | None, now_off: dict[str, str], at: datetime.datetime, open_hours: tuple[int, int] | None) -> dict:
    """The store's watch record after one reading. ``at`` is store-local. What was already off at the first reading is
    how the menu is set up, not something that ran out. Things that go off in the same reading share a cause and are
    one item; the same thing going off again that day adds to its item."""
    stamp = at.isoformat()
    if watch is None:
        return {"off": {k: None for k in now_off}, "names": now_off, "outs": [], "read_at": stamp}
    off, outs = dict(watch["off"]), [dict(o) for o in watch["outs"]]
    day, minute = at.date().isoformat(), at.hour * 60 + at.minute
    for k in [k for k in off if k not in now_off]:
        out_id = off.pop(k)
        for o in outs:
            if o["id"] == out_id:
                o["still"] = [x for x in o["still"] if x != k]
                if not o["still"]:
                    o["spans"][-1][1] = stamp
    fresh = [k for k in now_off if k not in off]
    # The menu can be changed while the store is shut; only what is off when customers can order counts.
    if fresh and open_hours and minute < open_hours[1]:
        again = next((o for o in outs if o["date"] == day and not o["still"] and set(o["ids"]) & set(fresh)), None)
        if again:
            again.update(ids=sorted({*again["ids"], *fresh}), names=sorted({*again["names"], *(now_off[k] for k in fresh)}), still=fresh)
            again["spans"].append([stamp, None])
        else:
            again = {"id": f"{day}-{auth.sha256('|'.join(sorted(fresh)))[:10]}", "date": day, "ids": sorted(fresh), "names": sorted({now_off[k] for k in fresh}),
                     "still": fresh, "spans": [[stamp, None]]}
            outs.append(again)
        off.update({k: again["id"] for k in fresh})
    return {"off": off, "names": now_off, "outs": outs, "read_at": stamp}


def items(watch: dict, store: str, month: str) -> list[dict]:
    out = []
    for o in watch["outs"]:
        if not o["date"].startswith(month):
            continue
        said = []
        for a, b in o["spans"]:
            start, end = datetime.datetime.fromisoformat(a), datetime.datetime.fromisoformat(b) if b else None
            t = lambda x: clock(x.hour * 60 + x.minute)
            said.append(f"from {t(start)}, still off" if end is None else f"from {t(start)} to {t(end)}" if end.date() == start.date()
                        else f"from {t(start)}, back {end:%b} {end.day} at {t(end)}")
        out.append({"id": o["id"], "date": o["date"], "title": tidy(o["names"]), "detail": "Off " + ", and again ".join(said),
                    "source": SOURCE, "store": store, "state": "counts"})
    return out
