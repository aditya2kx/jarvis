"""Duty summaries (opening, shift change, closing), published as ``shift.summary`` events.

One per shift and day, by default 30 minutes after the last task on that shift's list is due, so a task
added with a later due time moves it. When, where and whether each posts is set per store in the
Operator Console (Automations → Duty summaries) and kept in ``summary_settings``. The Slack bridge turns the event into a post in the store's
channel. Each is recorded in ``posts`` before it is published, so two instances never both send it;
the record is removed when publishing fails, so the next tick tries again.
"""

from __future__ import annotations

import collections
import datetime
import re
import unicodedata

from cloud.store_tasks import events as ev, model, service as svc, store as st

DEFAULT_MINUTES = 30
MAX_MINUTES = 240
AFTER_DUE, FIXED = "after_due", "fixed"
TOO_LATE = datetime.timedelta(hours=2)  # after an outage: old news is not posted
LEFT_LISTED = 5


def shift_tasks(tasks: svc.Tasks, cfg: model.StoreConfig, day: datetime.date) -> dict[str, list[dict]]:
    """Each shift's top-level tasks as stored. Never builds the list: a day nobody opened (closed) has none."""
    out: dict[str, list[dict]] = {s.id: [] for s in cfg.shifts}
    for t in svc.clickup_only(cfg, day, tasks._stored(cfg, day)):
        if not t.get("parent_id") and t["shift"] in out:
            out[t["shift"]].append(t)
    return out


def settings(tasks: svc.Tasks, cfg: model.StoreConfig) -> dict[str, dict]:
    """Each shift's post: on or off, its timing, and its channel (none = the bridge's channel for the store)."""
    saved = (tasks.docs.get(st.SUMMARY_SETTINGS, cfg.id) or {}).get("shifts") or {}
    base = {"enabled": True, "mode": AFTER_DUE, "minutes": DEFAULT_MINUTES, "at": None, "channel_id": None, "channel_name": None}
    return {s.id: {**base, **(saved.get(s.id) or {})} for s in cfg.shifts}


def save_settings(tasks: svc.Tasks, store_id: str, shifts: dict, by: str) -> dict[str, dict]:
    """Replace the settings of the shifts given. The version before is kept on the document."""
    cfg = tasks.store(store_id)
    now = settings(tasks, cfg)
    for sid, raw in (shifts or {}).items():
        if sid not in now:
            raise svc.Invalid(f"no {sid} shift in this store")
        mode = raw.get("mode")
        if mode not in (AFTER_DUE, FIXED):
            raise svc.Invalid("the time is after the last task is due, or fixed")
        minutes = raw.get("minutes", DEFAULT_MINUTES)
        if not isinstance(minutes, int) or isinstance(minutes, bool) or not 0 <= minutes <= MAX_MINUTES:
            raise svc.Invalid(f"minutes after the last task is due: 0 to {MAX_MINUTES}")
        at = None
        if mode == FIXED:
            try:
                m = model.minutes(raw.get("at") or "")
            except ValueError:
                m = -1
            if not 0 <= m < 24 * 60:
                raise svc.Invalid("pick a time for the fixed post")
            at = f"{m // 60:02d}:{m % 60:02d}"
        now[sid] = {"enabled": bool(raw.get("enabled", True)), "mode": mode, "minutes": minutes, "at": at,
                    "channel_id": raw.get("channel_id") or None, "channel_name": raw.get("channel_name") or None}
    cur = tasks.docs.get(st.SUMMARY_SETTINGS, store_id) or {}
    history = (cur.get("history") or []) + ([{k: cur.get(k) for k in ("shifts", "updated_at", "updated_by")}] if cur else [])
    tasks.docs.set(st.SUMMARY_SETTINGS, store_id, {"id": store_id, "shifts": now, "history": history[-20:],
                                                   "updated_at": tasks.now().isoformat(), "updated_by": by})
    return now


def due(cfg: model.StoreConfig, day: datetime.date, shift_id: str, rows: list[dict], how: dict) -> datetime.datetime:
    if how["mode"] == FIXED:
        return datetime.datetime.fromisoformat(model.due_at(cfg, shift_id, day, how["at"]))
    last = max(datetime.datetime.fromisoformat(t.get("due_at") or model.due_at(cfg, shift_id, day)) for t in rows)
    return last + datetime.timedelta(minutes=how["minutes"])


def overview(tasks: svc.Tasks, store_id: str, day: datetime.date) -> dict:
    """What the console page shows: settings, that day's posts as they stand, due times and what was sent."""
    cfg = tasks.store(store_id)
    how = settings(tasks, cfg)
    stored = shift_tasks(tasks, cfg, day)
    templates = [t for t in tasks.templates(store_id) if t.active and not t.parent_id]
    planned = [t for t in model.build_day(cfg, templates, day) if not t["parent_id"]]
    shifts = []
    for s in cfg.shifts:
        rows = stored[s.id] or [t for t in planned if t["shift"] == s.id]
        shifts.append({"id": s.id, "label": s.label, "due": s.due, **how[s.id],
                       "post_at": due(cfg, day, s.id, rows, how[s.id]).isoformat() if rows else None,
                       "summary": shift_summary(tasks, store_id, day, s.id, stored[s.id])})
    sent = [p for p in tasks.docs.query(st.POSTS) if p["id"].startswith(f"{store_id}_") and p["id"].endswith("_duties")]
    return {"store": store_id, "name": cfg.name, "date": day.isoformat(), "shifts": shifts,
            "tasks": [{"id": t.id, "shift": t.shift, "title": t.title, "due": t.due,
                       "today": model.due_on(t, day)} for t in templates],
            "sent": sorted(({"shift": p["kind"], "at": p["at"]} for p in sent), key=lambda p: p["at"], reverse=True)[:30]}


def shift_summary(tasks: svc.Tasks, store_id: str, day: datetime.date, shift_id: str,
                  rows: list[dict] | None = None) -> dict | None:
    """What the post says, as data. None when there is no list that day."""
    cfg = tasks.store(store_id)
    if rows is None:
        rows = shift_tasks(tasks, cfg, day)[shift_id]
    if not rows:
        return None
    done = [t for t in rows if t["status"] == model.DONE]
    left = sorted((t for t in rows if t["status"] != model.DONE), key=model.sort_key)
    staff = {s["id"]: s for s in tasks.staff(store_id, include_inactive=True)}
    counts = collections.Counter(t["completed_by"] for t in done if t.get("completed_by") in staff)
    return {
        "date": day.isoformat(), "shift": shift_id, "label": cfg.shift(shift_id).label,
        "done": len(done), "total": len(rows), "left": [t["title"] for t in left[:LEFT_LISTED]],
        "people": [{"name": " ".join(staff[sid]["name"].split()), "adp_name": staff[sid].get("adp_name") or "",
                    "slack_id": staff[sid].get("slack_id") or None, "done": n}
                   for sid, n in counts.most_common()],
    }


def publish_due(tasks: svc.Tasks, store_id: str) -> list[str]:
    """Publish every summary due now and not sent yet; returns their ids."""
    cfg = tasks.store(store_id)
    now = tasks.now()
    day = cfg.today(now)
    how = settings(tasks, cfg)
    sent = []
    for shift_id, rows in shift_tasks(tasks, cfg, day).items():
        if not rows or not how[shift_id]["enabled"]:
            continue
        at = due(cfg, day, shift_id, rows, how[shift_id])
        if not at <= now < at + TOO_LATE:
            continue
        pid = f"{store_id}_{day.isoformat()}_{shift_id}_duties"
        if not tasks.docs.create(st.POSTS, pid, {"id": pid, "kind": shift_id, "at": now.isoformat()}):
            continue
        payload = {**shift_summary(tasks, store_id, day, shift_id, rows), "channel": how[shift_id]["channel_id"]}
        if tasks.events.publish(ev.SHIFT_SUMMARY, store_id, payload):
            sent.append(pid)
        else:
            tasks.docs.delete(st.POSTS, pid)
    return sent


def _key(name: str) -> str:
    """ClickUp's posts and its field names disagree on accents (Açai / Açaí)."""
    return "".join(c for c in unicodedata.normalize("NFKD", name) if not unicodedata.combining(c)).casefold().strip()


_HEADING = re.compile(r"^\*\*(.+?)\*\*\s*$")
_ITEM = re.compile(r"^\*\s+(.+?):\s*(.*)$")


def sections_from_update(cfg: model.StoreConfig, count: dict, text: str) -> tuple[dict, ...]:
    """Closing-count fields in the ClickUp form's order, each with its section, read from one of
    ClickUp's "Daily Closing Update" posts. Two fields can share a name (Mango is a base and a
    fruit), so a line is matched by name and the value that day's count holds."""
    items = count.get("items") or {}
    unplaced = list(cfg.count_items)
    out: list[dict] = []
    section = None
    for line in text.splitlines():
        line = line.strip()
        h = _HEADING.match(line)
        if h:
            section = h.group(1).strip().title()
            continue
        m = _ITEM.match(line)
        if not (m and section):
            continue
        name, value = m.group(1).strip(), m.group(2).strip()
        same = [i for i in unplaced if _key(i["name"]) == _key(name)]
        pick = next((i for i in same if items.get(i["id"], "").strip() == value), same[0] if len(same) == 1 else None)
        if pick:
            unplaced.remove(pick)
            out.append({**pick, "section": section})
    return tuple(out + unplaced)
