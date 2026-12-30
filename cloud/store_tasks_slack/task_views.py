"""What the Slack task form looks like, and how to read what was typed in it. Pure functions, no I/O.

One draft shows as its fields straight away. Several show as a list, each opening its fields on top.
"""

from __future__ import annotations

import datetime
import json
import re

from cloud.store_tasks_slack import task_ai

WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
NEVER, DAILY, WEEKLY, MONTHLY = "never", "daily", "weekly", "monthly"
MAX_TEXT = 3000  # Slack's own limit for a text box and for a section
SINGLE, PUSHED, EDIT, LIST = "single", "pushed", "edit", "list"


def _plain(text: str) -> dict:
    return {"type": "plain_text", "text": text or " ", "emoji": True}


def _option(value: str, label: str) -> dict:
    return {"text": _plain(label[:75]), "value": value}


def escape(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def sentence(text: str) -> str:
    """The app's error words, as a line of their own."""
    return text[:1].upper() + text[1:]


def short_date(day: str) -> str:
    d = datetime.date.fromisoformat(day)
    return f"{d:%a, %b} {d.day}"


def section(text: str, **extra) -> dict:
    return {"type": "section", "text": {"type": "mrkdwn", "text": text[:MAX_TEXT]}, **extra}


def context(text: str) -> dict:
    return {"type": "context", "elements": [{"type": "mrkdwn", "text": text[:MAX_TEXT]}]}


def button(label: str, action: str, value: str, **extra) -> dict:
    return {"type": "button", "text": _plain(label), "action_id": action, "value": value, **extra}


def view(title: str, blocks: list[dict], submit: str | None = None, meta: dict | None = None, close: str = "Cancel") -> dict:
    return {"type": "modal", "title": _plain(title), "close": _plain(close), "blocks": blocks, "notify_on_close": bool(meta),
            "private_metadata": json.dumps(meta or {}), "callback_id": "task_form",
            **({"submit": _plain(submit)} if submit else {})}


def note(title: str, text: str) -> dict:
    """A view that only says something."""
    return view(title, [section(text)], close="Close")


# ── one task's fields ───────────────────────────────────────────────────────


def _field(name: str, label: str, element: dict, scope: str, optional: bool = True, hint: str = "", live: bool = False) -> dict:
    """``scope`` is part of the block's id: Slack keeps what was typed while the id stays, and starts afresh when it changes."""
    return {"type": "input", "block_id": f"{name}|{scope}", "label": _plain(label), "optional": optional,
            "element": {**element, "action_id": name}, **({"hint": _plain(hint)} if hint else {}),
            **({"dispatch_action": True} if live else {})}


def _select(options: list[dict], chosen: str | None, placeholder: str = "Choose") -> dict:
    first = next((o for o in options if o["value"] == chosen), None)
    return {"type": "static_select", "placeholder": _plain(placeholder), "options": options,
            **({"initial_option": first} if first else {})}


def _several(kind: str, options: list[dict], chosen: list[str], **extra) -> dict:
    first = [o for o in options if o["value"] in chosen]
    return {"type": kind, "options": options, **({"initial_options": first} if first else {}), **extra}


def _date(day: str | None) -> dict:
    return {"type": "datepicker", **({"initial_date": day} if day else {})}


def repeat_mode(r: dict | None) -> str:
    if not r:
        return NEVER
    return MONTHLY if r.get("month_days") else WEEKLY if r.get("weekdays") or (r.get("every_weeks") or 1) > 1 else DAILY


def _repeat_fields(r: dict | None, scope: str, fixed: bool) -> list[dict]:
    mode = repeat_mode(r)
    modes = [_option(DAILY, "Every day"), _option(WEEKLY, "Weekly"), _option(MONTHLY, "Monthly")]
    out = [_field("repeat", "Repeats", _select(modes if fixed else [_option(NEVER, "Does not repeat"), *modes], mode), scope, False, live=True)]
    if mode == WEEKLY:
        every = max(4, r.get("every_weeks") or 1)
        out += [_field("weekdays", "On", _several("checkboxes", [_option(str(i), d) for i, d in enumerate(WEEKDAYS)],
                                                  [str(d) for d in r["weekdays"]]), scope, False),
                _field("every_weeks", "Every", _select([_option(str(n), {1: "week", 2: "other week"}.get(n, f"{n} weeks"))
                                                       for n in range(1, every + 1)], str(r.get("every_weeks") or 1)), scope, False)]
    if mode == MONTHLY:
        days = [_option(str(n), f"Day {n}") for n in range(1, 32)] + [_option("-1", "Last day of the month")]
        out.append(_field("month_day", "On", _select(days, str(r["month_days"][0])), scope, False))
    if mode != NEVER:
        out.append(_field("end_date", "Ends", _date(r.get("end_date")), scope))
    return out


def fields(d: dict, options: dict, mode: str) -> list[dict]:
    """The inputs for one draft. What is asked depends on its list, as in the app."""
    lists = task_ai.places(options)
    place = lists[d["list"]]
    base, scope = d["key"], f"{d['key']}|{d['list']}"
    people = [_option(p["id"], p["name"]) for p in place["people"]][:100]
    out = [_field("title", "Task", {"type": "plain_text_input", "max_length": task_ai.MAX_TITLE,
                                    **({"initial_value": d["title"]} if d["title"] else {})}, base, False)]
    if mode == EDIT:
        out.append(context(f"On *{escape(place['name'])}*"))
    else:
        out.append(_field("list", "List", _select([_option(k, p["name"] if p["kind"] == "project" else f"{p['name']} store list")
                                                   for k, p in lists.items()], d["list"]), base, False, live=True))
    detail = _field("detail", "Description" if place["kind"] == "project" else "How to do it",
                    {"type": "plain_text_input", "multiline": True, "max_length": MAX_TEXT,
                     **({"initial_value": d["detail"][:MAX_TEXT]} if d["detail"] else {})}, base)
    repeating = bool(d["repeat"])
    if place["kind"] == "project":
        if place["tags"]:
            out.append(_field("tags", "Location", _several("checkboxes", [_option(t, t) for t in place["tags"]], d["tags"]), scope))
        if people:  # Slack refuses a menu with nothing in it
            out.append(_field("owners", "Assigned to",
                              _several("multi_static_select", people, d["owners"], placeholder=_plain("Pick one or more")), scope))
        out += [_field("due", "First due" if repeating else "Due", _date(d["due"]), scope, repeating),
                _field("priority", "Priority", _select([_option(p, p.title()) for p in task_ai.PRIORITIES], d["priority"] or "normal"), scope, False),
                detail]
    else:
        shifts = [_option(s["id"], s["label"]) for s in place["shifts"]]
        out.append(_field("shift", "Shift", _select(shifts, d["shift"]), scope, False))
        if repeating:
            out.append(_field("start_date", "Starts", _date(d["repeat"].get("start_date")), scope))
        elif mode != EDIT:
            out.append(_field("date", "Day", _date(d["date"]), scope, False))
        out.append(_field("due_time", "Due by", {"type": "timepicker", **({"initial_time": d["due_time"]} if d["due_time"] else {})}, scope,
                          hint="Blank = when the shift's list is due"))
        if repeating:
            out.append(context("A repeating task is assigned each day, in the app."))
        elif people:
            out.append(_field("assignee_id", "Assigned to", _select(people, d["assignee_id"], "Pick a person"), scope))
        out += [_field("needs_photo", "Photo", _several("checkboxes", [_option("yes", "Needs a photo to be marked done")],
                                                        ["yes"] if d["needs_photo"] else []), scope), detail]
    fixed = mode == EDIT and place["kind"] == "store"
    if (place["kind"] == "project" or place["manager"]) and not (fixed and not repeating):
        # The picked mode is in the id, so the fields under it start from the new schedule.
        out += _repeat_fields(d["repeat"], f"{scope}|{repeat_mode(d['repeat'])}", fixed)
    return out


def read(d: dict, values: dict, options: dict) -> dict:
    """The draft with what is on screen now. Fields not on screen keep what they had."""
    got = {name: el for block in values.values() for name, el in block.items()}
    out = dict(d)

    def one(name):
        return (got[name].get("selected_option") or {}).get("value")

    def many(name):
        return [o["value"] for o in got[name].get("selected_options") or []]

    for name in ("title", "detail"):
        if name in got:
            out[name] = (got[name].get("value") or "").strip()
    for name in ("owners", "tags"):
        if name in got:
            out[name] = many(name)
    for name in ("due", "date"):
        if name in got:
            out[name] = got[name].get("selected_date")
    for name in ("priority", "shift", "assignee_id"):
        if name in got:
            out[name] = one(name)
    if "due_time" in got:
        out["due_time"] = got["due_time"].get("selected_time")
    if "needs_photo" in got:
        out["needs_photo"] = bool(many("needs_photo"))
    if "repeat" in got:
        out["repeat"] = _read_repeat(d["repeat"], one("repeat"), got, one, many,
                                     out["due" if d["list"].startswith("project:") else "date"] or datetime.date.today().isoformat())
        if out["repeat"] and not d["repeat"] and "date" in got:
            out["repeat"]["start_date"] = out["date"]  # the day picked is when it starts
    if "list" in got and one("list") and one("list") != d["list"]:
        out = move(out, one("list"), options)
    return out


def _read_repeat(was: dict | None, mode: str, got: dict, one, many, day: str) -> dict | None:
    if mode == NEVER:
        return None
    was = was or {}
    on = datetime.date.fromisoformat(day)
    r = {"weekdays": [], "every_weeks": 1, "month_days": [], "start_date": was.get("start_date"), "end_date": was.get("end_date")}
    for name in ("start_date", "end_date"):
        if name in got:
            r[name] = got[name].get("selected_date")
    if mode == WEEKLY:
        r["weekdays"] = sorted(int(x) for x in many("weekdays")) if "weekdays" in got else was.get("weekdays") or [on.weekday()]
        r["every_weeks"] = int(one("every_weeks") or 1) if "every_weeks" in got else was.get("every_weeks") or 1
    if mode == MONTHLY:
        r["month_days"] = [int(one("month_day"))] if "month_day" in got and one("month_day") else was.get("month_days") or [on.day]
    return r


def move(d: dict, where: str, options: dict) -> dict:
    """The draft on another list: the same people by name when they are on it too, and the same day."""
    lists = task_ai.places(options)
    old, new = lists[d["list"]], lists[where]
    names = {p["id"]: p["name"].lower() for p in old["people"]}
    picked = d["owners"] if old["kind"] == "project" else [d["assignee_id"]]
    wanted = {names[p] for p in picked if p in names}
    people = [p["id"] for p in new["people"] if p["name"].lower() in wanted]
    fresh = task_ai.blank(d["key"], options, where, d["title"], d["detail"])
    day = d["due"] if old["kind"] == "project" else d["date"]
    out = {**fresh, "owners": people if new["kind"] == "project" else [], "assignee_id": people[0] if people and new["kind"] == "store" else None,
           "priority": d["priority"], "needs_photo": d["needs_photo"], "repeat": d["repeat"]}
    if new["kind"] == "project":
        out["tags"] = d["tags"] or [t for t in new["tags"] if t.lower() in old["name"].lower()]
        out["due"] = day if old["kind"] == "project" or day != old["today"] else fresh["due"]  # a store task's day is today unless changed
    else:
        same = old["kind"] == "store" and d["shift"] in {s["id"] for s in new["shifts"]}
        out.update(shift=d["shift"] if same else None, due_time=d["due_time"], date=day if old["kind"] == "store" else fresh["date"])
        if not new["manager"]:
            out["repeat"] = None
    return out


def _reworded(text: str, old: str, new: str) -> str:
    """The text about the other location. Left alone when it names both; links are never touched."""
    if re.search(rf"\b{re.escape(new)}\b", text):
        return text
    return re.sub(rf"https?://\S+|\b{re.escape(old)}\b", lambda m: new if m[0] == old else m[0], text)


def copy(d: dict, key: str, options: dict) -> tuple[dict, dict]:
    """The draft and its copy: all the same, but for the other location and with nobody on it yet.

    A draft for several locations is split: it keeps the first and the copy takes the rest."""
    lists = task_ai.places(options)
    twin, names = {**d, "key": key}, None
    if d["list"].startswith("project:"):
        first, *rest = d["tags"] or [None]
        if rest:
            d = {**d, "tags": [first]}
        elif first:
            rest = [t for t in lists[d["list"]]["tags"] if t != first][:1] or [first]
        if len(rest) == 1:
            names = first, rest[0]
        twin["tags"] = rest
    else:
        other = next((k for k, p in lists.items() if p["kind"] == "store" and k != d["list"]), None)
        if other:
            twin, names = move(twin, other, options), (lists[d["list"]]["name"], lists[other]["name"])
    if names:
        twin.update({k: _reworded(twin[k], *names) for k in ("title", "detail")})
    return d, {**twin, "owners": [], "assignee_id": None}


# ── the views ───────────────────────────────────────────────────────────────


def _warning(text: str | None) -> list[dict]:
    return [section(f":warning: *{escape(sentence(text))}*")] if text else []


def _made(rows: list[dict], app_url: str) -> list[dict]:
    if not rows:
        return []
    links = "\n".join(f"• <{app_url.rstrip('/')}{escape(t['path'])}|{escape(t['title'])}> · {escape(t['list'])}" for t in rows[:10])
    return [section(f"*Already made from this message*\n{links}"), {"type": "divider"}]


def editor(form: dict, d: dict, mode: str, app_url: str) -> dict:
    single = mode == SINGLE
    blocks = [*(_made(form.get("made") or [], app_url) if single else []), *_warning((form.get("errors") or {}).get(d["key"]) or (
        form.get("problem") if mode != PUSHED else None)), *fields(d, form["options"], mode)]
    if single:
        if form.get("notice"):
            blocks.append(context(escape(form["notice"])))
        blocks.append({"type": "actions", "block_id": "more", "elements": [
            button("Make a copy", "copy_draft", d["key"]), button("Add another task", "add_draft", d["key"])]})
    title, submit = {SINGLE: ("New task", "Create task"), PUSHED: ("Edit task", "Done"), EDIT: ("Edit task", "Save")}[mode]
    return view(title, blocks, submit, {"form": form["id"], "key": d["key"], "mode": mode}, close="Back" if mode == PUSHED else "Cancel")


def summary(d: dict, options: dict) -> str:
    place = task_ai.places(options)[d["list"]]
    names = {p["id"]: p["name"] for p in place["people"]}
    if place["kind"] == "project":
        who = ", ".join(names[o] for o in d["owners"] if o in names)
        bits = [place["name"], ", ".join(d["tags"]), who or "nobody yet", f"due {short_date(d['due'])}" if d["due"] else "",
                f"{d['priority']} priority" if d["priority"] not in (None, "normal") else ""]
    else:
        shift = next((s["label"] for s in place["shifts"] if s["id"] == d["shift"]), "")
        bits = [f"{place['name']} store list", shift or ":warning: pick a shift", "" if d["repeat"] else names.get(d["assignee_id"], "nobody yet"),
                "" if d["repeat"] else short_date(d["date"]), f"by {d['due_time']}" if d["due_time"] else "", "photo needed" if d["needs_photo"] else ""]
    if d["repeat"]:
        bits.append({DAILY: "every day", WEEKLY: "repeats weekly", MONTHLY: "repeats monthly"}[repeat_mode(d["repeat"])])
    return " · ".join(b if b.startswith(":warning:") else escape(b) for b in bits if b)


def task_list(form: dict, app_url: str) -> dict:
    drafts, errors = form["drafts"], form.get("errors") or {}
    blocks = [*_made(form.get("made") or [], app_url), *_warning(form.get("problem"))]
    for n, d in enumerate(drafts, 1):
        wrong = f"\n:warning: *{escape(sentence(errors[d['key']]))}*" if d["key"] in errors else ""
        blocks += [section(f"*{n}. {escape(d['title'] or 'Untitled task')}*\n{summary(d, form['options'])}{wrong}"),
                   {"type": "actions", "block_id": f"draft|{d['key']}", "elements": [
                       button("Edit", "edit_draft", d["key"]),
                       *([button("Copy", "copy_draft", d["key"])] if len(drafts) < task_ai.MAX_DRAFTS else []),
                       *([button("Remove", "remove_draft", d["key"])] if len(drafts) > 1 else [])]},
                   {"type": "divider"}]
    if form.get("notice"):
        blocks.append(context(escape(form["notice"])))
    if len(drafts) < task_ai.MAX_DRAFTS:
        blocks.append({"type": "actions", "block_id": "more", "elements": [button("Add another task", "add_draft", "new")]})
    return view("New tasks", blocks, f"Create {len(drafts)} task{'s' if len(drafts) > 1 else ''}", {"form": form["id"], "mode": LIST})


def root(form: dict, app_url: str) -> dict:
    """What the form shows at the bottom of the stack."""
    if form.get("ref"):
        return editor(form, form["drafts"][0], EDIT, app_url)
    if len(form["drafts"]) == 1 and not form.get("listed"):
        return editor(form, form["drafts"][0], SINGLE, app_url)
    return task_list(form, app_url)


# ── the confirmation ────────────────────────────────────────────────────────


def receipt_blocks(t: dict, app_url: str) -> list[dict]:
    """One made task in a message: what it is, with Open and Edit. The ids let an edit replace just this task."""
    bits = [t["list"], ", ".join(t["tags"]), ", ".join(t["who"]) or "nobody yet",
            "repeats" if t["repeats"] else "", (f"next {short_date(t['due'])}" if t["repeats"] else short_date(t["due"])) if t["due"] else ""]
    return [section(f"*{escape(t['title'])}*\n{' · '.join(escape(b) for b in bits if b)}", block_id=f"task|{t['ref']}"),
            {"type": "actions", "block_id": f"act|{t['ref']}", "elements": [
                button("Open", "open_task", t["ref"], url=f"{app_url.rstrip('/')}{t['path']}"), button("Edit", "edit_task", t["ref"])]}]


def receipt(tasks: list[dict], user: str, app_url: str) -> tuple[str, list[dict]]:
    head = f":white_check_mark: <@{user}> made {'a task' if len(tasks) == 1 else f'{len(tasks)} tasks'}"
    return f"{head}: {', '.join(escape(t['title']) for t in tasks)}", [section(head), *(b for t in tasks for b in receipt_blocks(t, app_url))]


def replace_in_receipt(blocks: list[dict], t: dict, app_url: str) -> list[dict]:
    fresh = {b["block_id"]: b for b in receipt_blocks(t, app_url)}
    return [fresh.get(b.get("block_id"), b) for b in blocks]


def done(tasks: list[dict], app_url: str, saved: bool = False) -> dict:
    lines = "\n".join(f"• <{app_url.rstrip('/')}{escape(t['path'])}|{escape(t['title'])}> · {escape(t['list'])}" for t in tasks)
    head = "Saved" if saved else "Task created" if len(tasks) == 1 else f"{len(tasks)} tasks created"
    return note(head[:24], f":white_check_mark: *{head}*\n{lines}")
