"""Goal facts this service already holds: leadership tasks and customer reviews."""

from __future__ import annotations

import datetime
import re

from cloud.store_tasks import goals as gl
from cloud.store_tasks import store as st

PROJECT = "leadership"
# Another goal measures these, and nothing counts in two goals.
ELSEWHERE = re.compile(r"supply cost budget|pictures from .* events", re.I)


def day_name(d: datetime.date) -> str:
    return f"{d:%b} {d.day}"


def _title(t: dict) -> str:
    return t["title"].strip().split("\n")[0].rstrip(".")


def task_facts(items: list[dict], me: dict, names: dict[str, str], period: str, today: datetime.date) -> dict:
    """One manager's leadership tasks due in the month. ``me``: ``{"store", "member"}``, the id they have in the project."""
    start, end = gl.period_range(period)
    mine = [t for t in items if t.get("due") and start.isoformat() <= t["due"] <= end.isoformat() and me["member"] in (t.get("owners") or [])
            and not ELSEWHERE.search(t["title"])]
    out, due_so_far = [], 0
    for t in sorted(mine, key=lambda t: (t["due"], t["id"])):
        due = datetime.date.fromisoformat(t["due"])
        done = datetime.datetime.fromisoformat(t["done_at"]).astimezone(gl.TZ).date() if t["status"] == "done" and t.get("done_at") else None
        item = {"id": t["id"], "date": t["due"], "title": _title(t), "source": "Store Tasks", "store": me["store"], "links": [f"/p/{PROJECT}?task={t['id']}"]}
        moved = next((e["was"]["due"] for e in t.get("log") or [] if e["was"].get("due")), None)
        extra = [*([f"Due date moved from {day_name(datetime.date.fromisoformat(moved))}"] if moved else []), *(["The app picked this due date"] if t.get("due_default") else [])]
        late = ((done or today) - due).days
        if due <= today or done:
            due_so_far += 1
        if late > 0:
            by = f"{late} day{'s' * (late > 1)} late"
            said = [f"Done {day_name(done)}, {by}" if done else f"Not done yet, {by}"]
            if done and t.get("done_by") not in t["owners"]:
                said.append(f"{names.get(t.get('done_by'), 'Someone else')} marked it done")
            shared = sorted(names[o] for o in t["owners"] if o in names)
            out.append({**item, "state": "counts", "lateDays": late, "detail": ". ".join([*said, *extra, *([f"Shared by {' and '.join(shared)}"] if len(shared) > 1 else [])])})
        elif not done:
            out.append({**item, "state": "planned", "detail": ". ".join(["To do", *extra])})
    total = len(mine) if start > today else due_so_far
    return {"late": {"items": out, "by_store": {me["store"]: {"total": total, "note": "Leadership tasks, by the latest due date on each."}}}}


def review_facts(rows: list[dict], store: str, period: str, shown: dict | None) -> dict:
    """The quarter's reviews, and the total and rating Google shows. ``shown``: ``{"total", "rating", "day"}`` as last read
    there, plus what has come in since; None until it has been read once."""
    start, end = gl.period_range(period)
    day = lambda r: datetime.datetime.fromisoformat(r.get("posted_at") or r["seen_at"]).astimezone(gl.TZ).date()
    items = [{"id": r["id"], "date": day(r).isoformat(), "source": "Google reviews", "store": store, "state": "counts",
              "title": f"{str(r['rating']) + '★' if r['rating'] else 'Review'} — {'“' + r['comment'] + '”' if r['comment'] else 'no comment'}",
              "detail": r["reviewer"], **({"links": [r["url"]]} if r.get("url") else {})}
             for r in sorted(rows, key=lambda r: r["seen_at"], reverse=True) if r["source"] == "google" and start <= day(r) <= end]
    if not shown:
        return {"new": {"items": items}, "rating": {"items": items}, "count": {"items": items, "value": 0, "valueNote": "Google's total has not been read yet"}}
    read = datetime.datetime.fromisoformat(shown["day"])
    since = [r for r in rows if r["source"] == "google" and datetime.datetime.fromisoformat(r["seen_at"]) > read and day(r) <= end]
    stars = [r["rating"] for r in since if r["rating"]]
    rating = round((shown["rating"] * shown["total"] + sum(stars)) / (shown["total"] + len(stars)), 1)  # as Google shows it
    note = f"On Google {day_name(datetime.datetime.fromisoformat(shown['day']).astimezone(gl.TZ).date())}" + (f", plus {len(since)} since" if since else "")
    return {"new": {"items": items}, "rating": {"items": items, "value": rating, "valueNote": note}, "count": {"items": items, "value": shown["total"] + len(since), "valueNote": note}}


def refresh(goals: gl.Goals) -> dict:
    """Work out both again for every period still open or just over. Runs with the tick."""
    p = goals.program()
    if p is None:
        return {"skipped": "not set up"}
    today, docs = goals.today(), goals.docs
    now = today.isoformat()[:7]
    months = [m for m in goals.months(p) if gl.add_months(now, -1) <= m]
    tasks = docs.query(st.TRACKER_ITEMS, project=PROJECT)
    project = docs.get(st.TRACKERS, PROJECT) or {"members": []}
    names = {m["id"]: m["name"].split()[0] for m in project["members"]}
    # A manager goes by the same name here as on the rest of the page.
    names |= {x["id"]: m["name"].split()[0] for m in p["people"] for x in project["members"] if set(x["emails"]) & set(m["emails"])}
    wrote = 0
    for m in p["people"]:
        member = next((x["id"] for x in project["members"] if set(x["emails"]) & set(m["emails"])), None)
        for month in months if member else []:
            goals.save_facts(m["id"], "tasks", month, task_facts(tasks, {"store": m["store"], "member": member}, names, month, today))
            wrote += 1
    for store in dict.fromkeys(m["store"] for m in p["people"]):
        rows, shown = docs.query(st.REVIEWS, store=store), (docs.get(st.GOAL_STATE, f"{store}.google") or {}).get("value")
        for quarter in dict.fromkeys(gl.period_of("quarterly", m) for m in months):
            parts = review_facts(rows, store, quarter, shown)
            before = (docs.get(st.GOAL_FACTS, f"{store}.reviews@{quarter}") or {}).get("parts", {})
            if shown and shown["day"][:10] > gl.period_range(quarter)[1].isoformat():
                # Google only shows today's numbers; a quarter that is over keeps the last ones read in it.
                for k in ("rating", "count"):
                    parts[k] |= {x: before[k][x] for x in ("value", "valueNote") if x in before.get(k, {})}
            goals.save_facts(store, "reviews", quarter, parts)
            wrote += 1
    return {"wrote": wrote}
