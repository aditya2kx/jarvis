#!/usr/bin/env python3
"""Unavailability reminder — Slack drafts before the Friday publish (Issues #381, #435).

On the first configured day the operator gets a ready-to-post "update your ADP
unavailability" reminder; on later configured days a one-line follow-up for the same
thread that tags everyone with a week in the publish horizon and no ADP
unavailability marked. The schedule runs ``lead_weeks`` (default 4) ahead: each
Friday publishes through the end of the ``lead_weeks``-th week after this one.

Delivery (``automations.destination``): ``slack_drafts`` (default, and any value
saved before the move to Slack), ``slack_dm``, or ``slack_channel`` (Shift Coverage,
only when the operator picks it). See ``team_pulse.resolve_target_channel``.

Config (on/off, days, time, lead weeks, both texts) is the ``automations`` row
edited on the Operator Console ``/automations/unavailability-reminder``. Sends at
most one message per CT day; a tick before the configured time or on another day
does nothing.

CLI:
  BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.unavailability_reminder --dry-run [--date D]
  BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.unavailability_reminder --once
  BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.unavailability_reminder   # scheduler tick
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import logging
from typing import Any
from zoneinfo import ZoneInfo

from agents.bhaga.scripts import team_pulse as tp
from skills.slack_chat.accounts import saved_accounts
from skills.slack_chat.match import mention_for

logger = logging.getLogger(__name__)

AUTOMATION_ID = "unavailability-reminder"
DEFAULT_DAYS = [2, 3]  # Wed, Thu (Python weekday)
DEFAULT_HOUR = 10
DEFAULT_LEAD_WEEKS = 4
MIN_LEAD_WEEKS, MAX_LEAD_WEEKS = 2, 8
PUBLISH_WEEKDAY = 4  # Friday

DEFAULT_TEMPLATE = (
    "@everyone Friendly reminder to update unavailability on ADP. Schedules through {through_date} "
    "will be published this {publish_day} based entirely off your ADP unavailability. "
    "Please keep it updated at least {lead_weeks} weeks in advance to avoid swapping shifts after that."
)
DEFAULT_FOLLOWUP = (
    "{flagged} One last reminder before shifts through {through_date} get published tomorrow. "
    "Please keep your ADP unavailability updated at least {lead_weeks} weeks ahead."
)

DRAFT_SEPARATOR = "\n\n---\n\n"
_HEADERS = {
    "reminder": "Unavailability reminder for Shift Coverage & Trades — copy and post:",
    "followup": "Unavailability follow-up — post as a reply in this week's reminder thread:",
}


def _md(d: dt.date) -> str:
    return f"{d:%b} {d.day}"


def _monday(d: dt.date) -> dt.date:
    return d - dt.timedelta(days=d.weekday())


def kind_for(today: dt.date, days: list[int]) -> str:
    """'reminder' on the earliest configured weekday, 'followup' on the others."""
    return "reminder" if not days or today.weekday() <= min(days) else "followup"


def lead_weeks_of(cfg: dict) -> int:
    raw = cfg.get("lead_weeks")
    n = int(raw) if raw is not None else DEFAULT_LEAD_WEEKS
    return min(MAX_LEAD_WEEKS, max(MIN_LEAD_WEEKS, n))


def check_weeks(today: dt.date, lead_weeks: int) -> list[dt.date]:
    """Mondays of the weeks this Friday's publish can add: the week after next through the lead week."""
    monday = _monday(today)
    return [monday + dt.timedelta(days=7 * w) for w in range(2, lead_weeks + 1)]


def compose(
    today: dt.date,
    days: list[int],
    template: str,
    followup: str,
    *,
    lead_weeks: int = DEFAULT_LEAD_WEEKS,
    flagged: list[str] | tuple[str, ...] = (),
) -> tuple[str, str]:
    """Return (kind, draft content) for ``today``.

    ``{target_week}`` is the lead week (the one each Friday adds), ``{through_date}``
    its Sunday, ``{flagged}`` the mentions joined by spaces (dropped when empty).
    """
    monday = _monday(today)
    target = monday + dt.timedelta(days=7 * lead_weeks)
    publish = monday + dt.timedelta(days=PUBLISH_WEEKDAY)
    kind = kind_for(today, days)
    text = template if kind == "reminder" else followup
    tags = " ".join(flagged)
    if not tags:
        text = text.replace("{flagged} ", "").replace(" {flagged}", "")
    body = (
        text.replace("{flagged}", tags)
        .replace("{target_week}", f"{_md(target)} - {_md(target + dt.timedelta(days=6))}")
        .replace("{through_date}", _md(target + dt.timedelta(days=6)))
        .replace("{publish_day}", f"{publish:%A}({_md(publish)})")
        .replace("{lead_weeks}", str(lead_weeks))
        .strip()
    )
    return kind, f"{_HEADERS[kind]}{DRAFT_SEPARATOR}{body}"


def is_due(now: dt.datetime, *, days: list[int], hour: int, minute: int, enabled: bool) -> bool:
    return enabled and now.weekday() in set(days) and (now.hour, now.minute) >= (hour, minute)


def covers(row: dict, day: dt.date) -> bool:
    """Same rule as the console's ``coversDate``: a one-off date, or a weekly repeat through repeat_until."""
    first = row["first_date"]
    if day == first:
        return True
    until = row.get("repeat_until")
    weekday = row.get("repeat_weekday")
    return weekday is not None and day > first and (until is None or day <= until) and day.weekday() == int(weekday)


def unmarked_weeks(roster: list[str], rows: list[dict], weeks: list[dt.date]) -> dict[str, list[dt.date]]:
    """Each person on ``roster`` → the ``weeks`` (Mondays) with no unavailability on any day; only people with one."""
    by_person: dict[str, list[dict]] = {}
    for r in rows:
        by_person.setdefault(r["employee"], []).append(r)
    out: dict[str, list[dt.date]] = {}
    for person in sorted(set(roster)):
        mine = by_person.get(person, [])
        empty = [m for m in weeks if not any(covers(r, m + dt.timedelta(days=i)) for r in mine for i in range(7))]
        if empty:
            out[person] = empty
    return out


def unmarked(roster: list[str], rows: list[dict], weeks: list[dt.date]) -> list[str]:
    """People on ``roster`` with at least one of ``weeks`` that has no unavailability on any day."""
    return list(unmarked_weeks(roster, rows, weeks))


def load_roster(store: str) -> list[str]:
    """Active hourly staff from the latest ADP People Directory snapshot (console ``adpDirectoryRoster``)."""
    from core.datastore import fq, read_query

    s = tp._escape(store)
    rows = read_query(
        f"""
        WITH snap AS (
          SELECT employee_name, employment_status FROM {fq('adp_directory_status')}
          WHERE store = '{s}'
          QUALIFY scraped_at_utc = MAX(scraped_at_utc) OVER ()
        )
        SELECT COALESCE(al.canonical_name, snap.employee_name) AS employee
        FROM snap
        LEFT JOIN {fq('employee_aliases')} al ON al.store = '{s}' AND al.raw_name = snap.employee_name
        WHERE COALESCE(al.canonical_name, snap.employee_name) NOT IN (
          SELECT canonical_name FROM {fq('adp_wage_rates')}
          WHERE canonical_name IS NOT NULL
            AND (IFNULL(is_salaried, FALSE) OR IFNULL(excluded_from_labor_pct, FALSE))
        )
        GROUP BY employee
        HAVING LOGICAL_OR(snap.employment_status = 'Active')
        """
    )
    return [str(r["employee"]) for r in rows]


def load_unavailability(store: str, start: dt.date, end: dt.date) -> list[dict]:
    """Pending (unexpired) + approved ADP unavailability touching [start, end], names resolved."""
    from core.datastore import fq, read_query

    s = tp._escape(store)
    rows = read_query(
        f"""
        SELECT COALESCE(al.canonical_name, NULLIF(TRIM(u.raw_employee_name), ''), u.employee_name) AS employee,
               u.first_date, u.repeat_weekday, u.repeat_until
        FROM {fq('adp_unavailability')} u
        LEFT JOIN {fq('employee_aliases')} al ON al.store = '{s}' AND al.raw_name = TRIM(u.raw_employee_name)
        WHERE u.first_date <= DATE '{end.isoformat()}'
          AND (u.first_date >= DATE '{start.isoformat()}'
               OR (u.repeat_weekday IS NOT NULL
                   AND (u.repeat_until IS NULL OR u.repeat_until >= DATE '{start.isoformat()}')))
          AND NOT (u.status = 'pending' AND u.expires_at_ct <= CURRENT_DATETIME('America/Chicago'))
        """
    )
    return [
        {
            "employee": str(r["employee"]),
            "first_date": _as_date(r["first_date"]),
            "repeat_weekday": r.get("repeat_weekday"),
            "repeat_until": _as_date(r.get("repeat_until")),
        }
        for r in rows
    ]


def _as_date(v: Any) -> dt.date | None:
    if v is None or isinstance(v, dt.date):
        return v
    return dt.date.fromisoformat(str(v)[:10])


def unmarked_mentions(store: str, weeks: list[dt.date]) -> list[tuple[str, list[dt.date]]]:
    """(mention token, weeks with no unavailability) for each active person who has such a week."""
    from skills.slack_chat import list_members

    if not weeks:
        return []
    weeks = sorted(weeks)
    rows = load_unavailability(store, weeks[0], weeks[-1] + dt.timedelta(days=6))
    names = unmarked_weeks(load_roster(store), rows, weeks)
    logger.info("unavailability_reminder: flagged %d of the roster for weeks %s",
                len(names), [w.isoformat() for w in weeks])
    members = list_members()
    accounts = saved_accounts(store)
    return [(mention_for(n, members, accounts), empty) for n, empty in names.items()]


def flagged_mentions(store: str, today: dt.date, lead_weeks: int) -> list[str]:
    return [m for m, _weeks in unmarked_mentions(store, check_weeks(today, lead_weeks))]


def ensure_default_config(store: str, *, updated_by: str) -> dict:
    from core.datastore import fq, load_rows, read_query

    rows = read_query(
        f"SELECT * FROM {fq('automations')}"
        f" WHERE store = '{tp._escape(store)}' AND automation_id = '{AUTOMATION_ID}' LIMIT 1"
    )
    if rows:
        return dict(rows[0])
    row = {
        "store": store,
        "automation_id": AUTOMATION_ID,
        "enabled": True,
        "days_of_week": json.dumps(DEFAULT_DAYS),
        "hour_local": DEFAULT_HOUR,
        "minute_local": 0,
        "timezone": tp.DEFAULT_TZ,
        **tp.chat_defaults(store, "shift_coverage_channel"),
        "template": DEFAULT_TEMPLATE,
        "followup_template": DEFAULT_FOLLOWUP,
        "lead_weeks": DEFAULT_LEAD_WEEKS,
        "updated_at": dt.datetime.now(tz=dt.timezone.utc).isoformat(),
        "updated_by": updated_by,
    }
    load_rows(
        "automations", [row], merge_keys=["store", "automation_id"],
        column_bq_types={"updated_at": "TIMESTAMP", "enabled": "BOOL", "lead_weeks": "INT64"},
    )
    logger.info("unavailability_reminder: seeded default config store=%s", store)
    return row


def run_reminder(
    *,
    store: str = tp.DEFAULT_STORE,
    dry_run: bool = False,
    force: bool = False,
    trigger: str = "scheduler",
    updated_by: str = "unavailability_reminder",
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    """One tick. ``force`` (``--once``) skips the day/time/enabled gate, never the daily dedupe."""
    cfg = ensure_default_config(store, updated_by=updated_by)
    tz = str(cfg.get("timezone") or tp.DEFAULT_TZ)
    now = (now or dt.datetime.now(ZoneInfo(tz))).astimezone(ZoneInfo(tz))
    today = now.date()
    days = tp.parse_days(cfg.get("days_of_week")) if cfg.get("days_of_week") else list(DEFAULT_DAYS)
    hour = int(cfg.get("hour_local") if cfg.get("hour_local") is not None else DEFAULT_HOUR)
    minute = int(cfg.get("minute_local") or 0)
    enabled = bool(cfg.get("enabled"))
    base = {"post_date_ct": today.isoformat()}

    if not force and not is_due(now, days=days, hour=hour, minute=minute, enabled=enabled):
        reason = f"skip: enabled={enabled} now={now:%a %H:%M} days={days} at={hour:02d}:{minute:02d}"
        return {"status": "skipped", "reason": reason, **base}
    if not dry_run and tp.already_posted(store, AUTOMATION_ID, today):
        return {"status": "skipped", "reason": f"skip: already sent for {today}", **base}

    lead = lead_weeks_of(cfg)
    kind = kind_for(today, days)
    template = str(cfg.get("template") or DEFAULT_TEMPLATE)
    followup = str(cfg.get("followup_template") or DEFAULT_FOLLOWUP)
    flagged: list[str] = []
    if "{flagged}" in (template if kind == "reminder" else followup):
        try:
            flagged = flagged_mentions(store, today, lead)
        except Exception as exc:  # noqa: BLE001 — the reminder still goes out untagged
            logger.error("BREADCRUMB unavailability_reminder flags failed store=%s date=%s: %s", store, today, exc)
    kind, content = compose(today, days, template, followup, lead_weeks=lead, flagged=flagged)
    if dry_run:
        return {"status": "dry_run", "kind": kind, "content": content, "flagged": flagged, **base}

    dest, channel_id = tp.resolve_target_channel(cfg, store, "shift_coverage_channel")
    if dest == "slack_channel":
        content = content.split(DRAFT_SEPARATOR, 1)[-1]
    message_id = tp.send(channel_id, content)
    tp.record_post(
        store=store, post_date_ct=today, destination=dest, channel_id=channel_id,
        message_id=message_id or None, content=content, dry_run=False, trigger=trigger,
        updated_by=updated_by, automation_id=AUTOMATION_ID,
    )
    logger.info("unavailability_reminder: sent kind=%s dest=%s message_id=%s", kind, dest, message_id)
    return {"status": "posted", "kind": kind, "destination": dest, "message_id": message_id,
            "content": content, "flagged": flagged, **base}


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--store", default=tp.DEFAULT_STORE)
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--once", action="store_true", help="ignore the day/time gate (still once per CT day)")
    p.add_argument("--date", type=dt.date.fromisoformat, help="compose as if today were this date (with --dry-run)")
    a = p.parse_args(argv)
    now = None
    if a.date:
        if not a.dry_run:
            p.error("--date only works with --dry-run")
        now = dt.datetime.combine(a.date, dt.time(12), tzinfo=ZoneInfo(tp.DEFAULT_TZ))
    result = run_reminder(
        store=a.store, dry_run=a.dry_run, force=a.once or bool(a.date),
        trigger="once" if a.once else ("preview" if a.dry_run else "scheduler"),
        updated_by="cli", now=now,
    )
    print(json.dumps({k: v for k, v in result.items() if k != "content"}, default=str))
    if result.get("content"):
        print("---")
        print(result["content"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
