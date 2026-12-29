"""Reads what happened at the stores for the goals, and hands it to the Tasks API. A scheduled job with its own
identity: it alone can read timecards, bank charges and Square, and the app never can.

    python3 -m cloud.store_tasks.goal_job watch   every few minutes: what is sold out, and today's hours, from Square
    python3 -m cloud.store_tasks.goal_job facts   after the nightly: shifts, store hours, their Slack messages, purchases
    … facts --dry-run [--month YYYY-MM]           show what would be saved

What a run needs to remember is kept by the API (``/internal/goals/state/<key>``). A run can be repeated safely.

Env: STORE_TASKS_API_URL, STORE_TASKS_SLACK_URL, STORE_TASKS_INTERNAL_TOKEN, SQUARE_OAUTH (JSON), ORDER_INBOX_GRANT (JSON), GOOGLE_CLOUD_PROJECT.
"""

from __future__ import annotations

import argparse
import datetime
import json
import logging
import os
import re
import sys
import urllib.request
from zoneinfo import ZoneInfo

from google.cloud import bigquery

from cloud.store_tasks import goal_buys, goal_orders, goal_shifts, goal_slack, goal_stock

log = logging.getLogger("store_tasks")
TZ = ZoneInfo("America/Chicago")
SQUARE = "https://connect.squareup.com/v2/"
DAYS = ("MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN")


def _call(req: urllib.request.Request) -> dict:
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or "{}")


def api(method: str, path: str, data: dict | None = None) -> dict:
    return _call(urllib.request.Request(
        f"{os.environ['STORE_TASKS_API_URL'].rstrip('/')}/internal/goals/{path}", method=method,
        data=None if data is None else json.dumps(data).encode(),
        headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"}))


def square(path: str) -> dict:
    token = json.loads(os.environ["SQUARE_OAUTH"])["access_token"]
    return _call(urllib.request.Request(SQUARE + path, headers={"Authorization": f"Bearer {token}"}))


def catalog() -> list[dict]:
    out, cursor = [], ""
    while True:
        page = square("catalog/list?types=ITEM,ITEM_VARIATION,MODIFIER" + (f"&cursor={cursor}" if cursor else ""))
        out += page.get("objects") or []
        cursor = page.get("cursor")
        if not cursor:
            return out


def posted_hours(location: dict, day: datetime.date) -> tuple[int, int] | str:
    minute = lambda t: int(t[:2]) * 60 + int(t[3:5])
    spans = [(minute(p["start_local_time"]), minute(p["end_local_time"])) for p in (location.get("business_hours") or {}).get("periods") or []
             if p["day_of_week"] == DAYS[day.weekday()]]
    return (min(a for a, _ in spans), max(b for _, b in spans)) if spans else "closed"


def watch(now: datetime.datetime) -> None:
    conf = api("GET", "sources")
    objects = catalog()
    day = now.date()
    for store, c in conf["stores"].items():
        posted = posted_hours(square(f"locations/{c['location']}")["location"], day)
        key = f"{store}.stock"
        saved = api("GET", f"state/{key}").get("value")
        value = goal_stock.update(saved, goal_stock.off_now(objects, c["location"]), now, None if posted == "closed" else tuple(posted))
        api("PUT", f"state/{key}", {"value": value})
        hours = api("GET", f"state/{store}.posted").get("value") or {}
        # Hours are often put back the same evening, so a change seen at any time that day is kept.
        usual = c["usual"][day.weekday()]
        if day.isoformat() not in hours or (list(posted) if posted != "closed" else posted) != usual:
            api("PUT", f"state/{store}.posted", {"value": {**hours, day.isoformat(): posted}})
        month = day.isoformat()[:7]
        api("PUT", "facts", {"scope": store, "kind": "stock", "period": month, "part": "stockouts", "value": {
            "items": goal_stock.items(value, store, month), "by_store": {store: {"note": "Everything marked sold out in Square while the store was open."}}}})
        log.info("store-tasks goal_job watch store=%s off=%s", store, len(value["off"]))


def rows(client: bigquery.Client, sql: str, a: datetime.date, b: datetime.date) -> list[dict]:
    return [dict(r) for r in client.query(sql, job_config=bigquery.QueryJobConfig(query_parameters=[
        bigquery.ScalarQueryParameter("a", "DATE", a), bigquery.ScalarQueryParameter("b", "DATE", b)])).result()]


def dataset(client: bigquery.Client, name: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_]+", name):
        raise ValueError(f"bad dataset {name!r}")
    return f"`{client.project}.{name}`"


def read_shifts(client: bigquery.Client, ds: str, a: datetime.date, b: datetime.date) -> tuple[list[dict], list[dict]]:
    d = dataset(client, ds)
    planned = rows(client, f"SELECT date, employee_name name, shift_ranges_json FROM {d}.adp_scheduled_shifts WHERE date BETWEEN @a AND @b AND hour_kind = 'shift'", a, b)
    worked = rows(client, f"SELECT date, canonical_name name, in_time, out_time FROM {d}.adp_punches WHERE date BETWEEN @a AND @b", a, b)
    return ([{"date": r["date"].isoformat(), "name": r["name"], "ranges": json.loads(r["shift_ranges_json"] or "[]")} for r in planned],
            [{"date": r["date"].isoformat(), "name": r["name"], "in": r["in_time"], "out": r["out_time"]} for r in worked])


def read_charges(client: bigquery.Client, store: str, ds: str, a: datetime.date, b: datetime.date) -> list[dict]:
    d = dataset(client, ds)
    return [{**r, "store": store, "date": r["date"].isoformat(), "amount": float(r["amount"])} for r in rows(client, f"""
        SELECT t.date, IFNULL(t.name, '') name, IFNULL(t.merchant_name, '') merchant, t.amount, IFNULL(t.pending, FALSE) pending, IFNULL(l.label, '') category
        FROM {d}.plaid_transactions t LEFT JOIN {d}.plaid_taxonomy_nodes l
          ON l.id = COALESCE(t.override_subcategory_id, t.subcategory_id, t.override_category_id, t.category_id)
        WHERE t.date BETWEEN @a AND @b""", a, b)]


def read_orders(names: dict[str, str], dry: bool) -> list[dict]:
    """Every order known, with the last days' emails added. An inbox that can't be read leaves the ones known, and
    a charge with no order counts in full, so the rest of the run still goes ahead."""
    saved = api("GET", "state/orders").get("value") or []
    try:
        found = goal_orders.fetch(json.loads(os.environ["ORDER_INBOX_GRANT"]), 10 if saved else 45)
    except Exception as e:
        log.error("store-tasks fail reason=goal_orders_inbox err=%r", e)
        return saved
    orders = goal_orders.merge(saved, goal_orders.read(found, names))
    if not dry:
        api("PUT", "state/orders", {"value": orders})
    return orders


def with_removed(planned: list[dict], before: dict[str, list[dict]]) -> list[dict]:
    """The schedule plus any shift that was on it that morning and is on nobody's now: a callout whose shift was
    deleted. One that moved to someone else is that person's shift, and is not added back."""
    out = list(planned)
    for day, was in before.items():
        now = goal_shifts.schedule([r for r in planned if r["date"] == day]).get(day, [])
        then = goal_shifts.schedule(was).get(day, [])
        fresh = [s for s in now if not any(t.who == s.who and t.start < s.end and s.start < t.end for t in then)]
        for t in then:
            if any(s.who == t.who and s.start < t.end and t.start < s.end for s in now):
                continue
            taken = next((s for s in fresh if s.start < t.end and t.start < s.end), None)
            if taken:
                fresh.remove(taken)
            else:
                out.append({"date": day, "name": t.name, "ranges": [f"{goal_shifts.clock(t.start)} - {goal_shifts.clock(t.end)}"]})
    return out


def link_slack(store: str, c: dict, months: dict[str, dict[str, list[dict]]], dry: bool) -> None:
    """The Slack message behind each flagged shift and hours change. It only adds context, so a problem here leaves
    the links known and never fails the run."""
    if not months:
        return
    try:
        channels, owner = goal_slack.places(store)
        since = datetime.date.fromisoformat(f"{min(months)}-01") - datetime.timedelta(days=goal_slack.LOOK_BACK)
        messages = goal_slack.read(channels, since)
        shifts, hours = ([i for parts in months.values() for i in parts[p]] for p in ("shifts", "hours"))
        found = goal_slack.find(shifts, hours, messages, c["staff"], {owner, *c["leads"]})
        if dry:
            print(json.dumps({"slack": store, "found": found}))
            return
        saved = api("GET", f"state/{store}.slack").get("value") or {}
        api("PUT", f"state/{store}.slack", {"value": goal_slack.merge(saved, found, list(months))})
        log.info("store-tasks goal_job slack store=%s messages=%s linked=%s of=%s", store, len(messages), len(found), len(shifts) + len(hours))
    except Exception as e:
        log.error("store-tasks fail reason=goal_slack store=%s err=%r", store, e)


def facts(now: datetime.datetime, only: str | None, dry: bool) -> None:
    conf = api("GET", "sources")
    client = bigquery.Client(project=os.environ.get("GOOGLE_CLOUD_PROJECT") or None)
    today = now.date()
    save = (lambda **kw: print(json.dumps(kw, ensure_ascii=False))) if dry else (lambda **kw: api("PUT", "facts", kw))
    month_end = lambda m: (datetime.date(int(m[:4]), int(m[5:]), 28) + datetime.timedelta(days=4)).replace(day=1) - datetime.timedelta(days=1)
    names = {s: c["name"] for s, c in conf["stores"].items()}
    orders = read_orders(names, dry)
    flagged: dict[str, dict[str, dict[str, list[dict]]]] = {s: {} for s in conf["stores"]}
    for month in [only] if only else conf["months"]:
        first, last = datetime.date.fromisoformat(f"{month}-01"), month_end(month)
        charges: list[dict] = []
        for store, c in conf["stores"].items():
            planned, worked = read_shifts(client, c["dataset"], first, last)
            before = api("GET", f"state/{store}.planned").get("value") or {}
            if not dry and month == today.isoformat()[:7]:
                # What today's and tomorrow's schedule said before anyone called out; the first reading is kept.
                near = {d.isoformat(): [r for r in planned if r["date"] == d.isoformat()] for d in (today, today + datetime.timedelta(days=1))}
                keep = {d: v for d, v in before.items() if d >= (today - datetime.timedelta(days=62)).isoformat()}
                api("PUT", f"state/{store}.planned", {"value": {**{d: v for d, v in near.items() if v}, **keep}})
            planned = with_removed(planned, {d: v for d, v in before.items() if d.startswith(month) and d < today.isoformat()})
            posted = {d: h if h == "closed" else tuple(h) for d, h in (api("GET", f"state/{store}.posted").get("value") or {}).items()}
            punched = goal_shifts.punches(worked)
            # A day is judged once its timecards are in; the nightly brings them after close.
            read_to = max(punched, default="")
            days = [d.isoformat() for d in (first + datetime.timedelta(days=n) for n in range(last.day)) if d < today and d.isoformat() <= read_to]
            sched = goal_shifts.schedule(planned)
            if first > today:
                end = max((datetime.date.fromisoformat(d) for d, v in sched.items() if v), default=None)
                note = f"Scheduled through {end:%b} {end.day}." if end else f"No {first:%B} shifts are scheduled yet."
                parts = {"shifts": {"items": [], "by_store": {store: {"total": sum(map(len, sched.values())), "note": note}}}, "hours": {"items": []}}
            else:
                done = datetime.date.fromisoformat(days[-1]) if days else None
                note = f"{first:%b} 1 – {done.day}. A shift is covered when someone worked it, no matter who." if done else "No timecards for this month yet."
                parts = goal_shifts.month_facts(store, days, sched, punched, [tuple(h) if h else None for h in c["usual"]], note, posted)
            if first <= today:
                flagged[store][month] = {part: value["items"] for part, value in parts.items()}
            for part, value in parts.items():
                save(scope=store, kind="coverage", period=month, part=part, value=value)
            charges += read_charges(client, store, c["dataset"], first, last)
        for store, lines in goal_buys.spending(charges, orders, names).items():
            save(scope=store, kind="stock", period=month, part="budget", value={
                "items": [goal_buys.item(store, month, lines)] if lines else [],
                "by_store": {store: {"note": "By the day the card or bank was charged. An order counts for the store it was delivered to."}}})
        log.info("store-tasks goal_job facts month=%s charges=%s orders=%s", month, len(charges), len(orders))
    for store, months in flagged.items():
        link_slack(store, conf["stores"][store], months, dry)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("what", choices=("watch", "facts"))
    ap.add_argument("--month")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    now = datetime.datetime.now(TZ)
    try:
        watch(now) if args.what == "watch" else facts(now, args.month, args.dry_run)
    except Exception as e:
        log.error("store-tasks fail reason=goal_job_%s err=%r", args.what, e)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
