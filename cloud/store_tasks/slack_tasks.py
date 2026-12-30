"""Tasks made and edited from Slack: who the person is here, what they may do, and the writes.

The bridge proves which Slack account is asking (Slack signs its requests) and draws the form. Every
rule is the app's own: a project's tasks only for its members, a repeating store task only for managers.

A draft is one flat dict for both kinds of list. ``list`` is ``project:<id>`` or ``store:<id>``:

    both      title, detail, repeat (as in the app, or None)
    project   owners, tags, due, priority
    store     shift, date, due_time, needs_photo, assignee_id

A ``ref`` names a task that exists: ``project:<project>:<item>``, ``day:<store>:<task>`` or
``repeat:<store>:<template>``.
"""

from __future__ import annotations

import datetime
from urllib.parse import urlencode

from cloud.store_tasks import auth, model
from cloud.store_tasks import service as svc
from cloud.store_tasks import store as st
from cloud.store_tasks import tracker as tr

MAX_DRAFTS = 10


class SlackTasks:
    def __init__(self, tasks: svc.Tasks, tracker: tr.Tracker) -> None:
        self.tasks = tasks
        self.tracker = tracker
        self.docs = tasks.docs

    # ── who is asking ───────────────────────────────────────────────────────

    def _staff(self, slack_id: str, email: str) -> dict[str, dict]:
        """The person's staff record in each of their stores: by saved Slack account, or by their own Google account."""
        found = {s["store"]: s for s in self.docs.query(st.STAFF, slack_id=slack_id)} if slack_id else {}
        acct = self.docs.get(st.ACCOUNTS, email) if email else None
        if acct and acct.get("active", True) and not acct.get("shop") and acct.get("staff_id"):
            for store_id, staff_id in {acct["store"]: acct["staff_id"], **(acct.get("also") or {})}.items():
                s = self.docs.get(st.STAFF, staff_id)
                if s and s.get("store") == store_id:
                    found[store_id] = s
        return {k: s for k, s in found.items() if s.get("active", True)}

    def options(self, slack_id: str, email: str) -> dict:
        """Everything the form offers this person. Nothing for someone who is not in Store Tasks."""
        email = email.strip().lower()
        projects = []
        for p in self.tracker.projects(email):
            doc, me = self.tracker.member(p["id"], email)
            projects.append({"id": p["id"], "name": p["name"], "me": me, "tags": doc.get("tags") or [],
                             "today": self.tracker.today().isoformat(),
                             "people": [{"id": m["id"], "name": m["name"], "emails": m["emails"]} for m in doc["members"]]})
        stores = []
        for store_id, s in sorted(self._staff(slack_id, email).items()):
            cfg = self.tasks.store(store_id)
            stores.append({"id": store_id, "name": cfg.name, "me": s["id"], "manager": s.get("role") == auth.MANAGER,
                           "today": cfg.today(self.tasks.now()).isoformat(),
                           "shifts": [{"id": x.id, "label": x.label, "due": x.due} for x in cfg.shifts],
                           "people": [{"id": o["id"], "name": o["name"], "slack_id": o.get("slack_id")}
                                      for o in self.tasks.staff(store_id) if svc.assignable(o)]})
        return {"projects": projects, "stores": stores}

    def _me(self, slack_id: str, email: str, store_id: str) -> dict:
        s = self._staff(slack_id, email).get(store_id)
        if s is None:
            raise auth.AuthError("you are not on that store's team in Store Tasks", 403)
        return {"sid": s["id"], "role": s.get("role", auth.CREW)}

    # ── checking a draft ────────────────────────────────────────────────────

    def _project_fields(self, d: dict) -> dict:
        return {"title": d.get("title"), "detail": d.get("detail"), "owners": d.get("owners") or [],
                "tags": d.get("tags") or [], "due": d.get("due") or None,
                "priority": d.get("priority") or tr.DEFAULT_PRIORITY, "repeat": d.get("repeat") or None}

    def _store_fields(self, store_id: str, me: dict, d: dict, new: bool) -> dict:
        cfg = self.tasks.store(store_id)
        title = str(d.get("title") or "").strip()[:tr.MAX_TITLE]
        if not title:
            raise svc.Invalid("say what needs doing")
        shift = d.get("shift")
        if shift not in {s.id for s in cfg.shifts}:
            raise svc.Invalid("pick a shift")
        self.tasks._due(cfg, shift, d.get("due_time"))
        out = {"title": title, "instructions": str(d.get("detail") or "").strip()[:tr.MAX_DETAIL], "shift": shift,
               "due": d.get("due_time") or None, "needs_photo": bool(d.get("needs_photo"))}
        today = cfg.today(self.tasks.now())
        if d.get("repeat"):
            if me["role"] != auth.MANAGER:
                raise svc.Invalid("only a manager can make a store task repeat")
            return {**out, **self.tasks._schedule(d["repeat"], today)}
        if new:
            day = datetime.date.fromisoformat(d.get("date") or today.isoformat())
            if day < today:
                raise svc.Invalid("pick today or a later day")
            self.tasks._writable(store_id, day)
            out["date"] = day.isoformat()
        out["assignee_id"] = d.get("assignee_id") or None
        if out["assignee_id"]:
            self.tasks._assignee(store_id, out["assignee_id"])
        return out

    def _check(self, slack_id: str, email: str, d: dict) -> None:
        kind, _, where = str(d.get("list") or "").partition(":")
        if kind == "project":
            p, _ = self.tracker.member(where, email)
            self.tracker.new_fields(p, self._project_fields(d))
        elif kind == "store":
            self._store_fields(where, self._me(slack_id, email, where), d, new=True)
        else:
            raise svc.Invalid("pick a list")

    # ── creating ────────────────────────────────────────────────────────────

    def create(self, slack_id: str, email: str, form: str, source: str, drafts: list[dict]) -> dict:
        """Every draft or none: all are checked before any is written. ``form`` and each draft's ``key`` name
        the task, so a retry finishes what is missing and adds nothing twice."""
        email = email.strip().lower()
        if not form or not 1 <= len(drafts) <= MAX_DRAFTS:
            raise svc.Invalid(f"make between 1 and {MAX_DRAFTS} tasks at a time")
        if len({d.get("key") for d in drafts}) != len(drafts) or not all(d.get("key") for d in drafts):
            raise svc.Invalid("each task needs its own key")
        errors = {}
        for d in drafts:
            try:
                self._check(slack_id, email, d)
            except (svc.Invalid, svc.NotFound, auth.AuthError, ValueError, KeyError) as e:
                errors[d["key"]] = _said(e)
        if errors:
            return {"errors": errors}
        made = []
        for d in drafts:
            ref = self._write(slack_id, email, d, auth.sha256(f"{form}:{d['key']}")[:12])
            self.docs.create(st.SLACK_TASKS, ref, {"id": ref, "source": source, "by": slack_id,
                                                   "at": self.tasks.now().isoformat()})
            made.append(self.describe(ref))
        return {"tasks": made}

    def _write(self, slack_id: str, email: str, d: dict, uid: str) -> str:
        kind, _, where = d["list"].partition(":")
        if kind == "project":
            [item] = self.tracker.add(where, email, [self._project_fields(d)], ids=[f"a{uid}"])
            return f"project:{where}:{item['id']}"
        me = self._me(slack_id, email, where)
        fields = self._store_fields(where, me, d, new=True)
        if d.get("repeat"):
            tid = f"t{uid}"
            if self.docs.get(st.TEMPLATES, tid) is None:
                self.tasks.save_template(where, {**fields, "id": tid, "order": 1000}, me["sid"])
            return f"repeat:{where}:{tid}"
        t = self.tasks.add_one_off(where, {**fields, "id": f"{where}_{fields['date']}_o{uid}", "source": "slack"}, me["sid"])
        return f"day:{where}:{t['id']}"

    # ── tasks that exist ────────────────────────────────────────────────────

    def _load(self, ref: str) -> tuple[str, str, dict]:
        kind, where, tid = (ref.split(":", 2) + ["", ""])[:3]
        coll = {"project": st.TRACKER_ITEMS, "day": st.TASKS, "repeat": st.TEMPLATES}.get(kind)
        doc = self.docs.get(coll, tid) if coll and tid else None
        if doc is None or doc.get("project" if kind == "project" else "store") != where or doc.get("active") is False:
            raise svc.NotFound("that task was deleted")
        return kind, where, doc

    def describe(self, ref: str) -> dict:
        """What a confirmation says about a task, and the app path that opens it."""
        kind, where, t = self._load(ref)
        if kind == "project":
            p = self.docs.get(st.TRACKERS, where)
            names = {m["id"]: m["name"] for m in p["members"]}
            return {"ref": ref, "title": t["title"], "private": True, "list": p["name"], "tags": t.get("tags") or [],
                    "who": [names[o] for o in t.get("owners") or [] if o in names], "due": t.get("due"),
                    "repeats": bool(t.get("repeat")), "path": f"/p/{where}?{urlencode({'task': t['id']})}"}
        cfg = self.tasks.store(where)
        who = self.docs.get(st.STAFF, t.get("assignee_id") or "_none") or {}
        day = t.get("date") or self._first_day(cfg, t)
        return {"ref": ref, "title": t["title"], "private": False, "list": cfg.name, "tags": [cfg.shift(t["shift"]).label],
                "who": [who["name"]] if who else [], "due": day, "repeats": kind == "repeat",
                "path": f"/?{urlencode({'store': where, **({'date': day} if day else {}), 'shift': t['shift']})}"}

    def _first_day(self, cfg: model.StoreConfig, template: dict) -> str | None:
        today = cfg.today(self.tasks.now())
        t = model.Template.from_dict(template)
        return next((d.isoformat() for d in (today + datetime.timedelta(days=n) for n in range(tr.MAX_LOOKAHEAD_DAYS))
                     if model.due_on(t, d)), None)

    def made(self, slack_id: str, email: str, source: str) -> list[dict]:
        """Tasks already made from a message. Only those the person could open in the app."""
        email = email.strip().lower()
        mine = {f"project:{p['id']}" for p in self.tracker.projects(email)}
        mine |= {f"{kind}:{s}" for s in self._staff(slack_id, email) for kind in ("day", "repeat")}
        out = []
        for row in sorted(self.docs.query(st.SLACK_TASKS, source=source), key=lambda r: r["at"]) if source else []:
            if row["id"].rsplit(":", 1)[0] in mine:
                try:
                    out.append(self.describe(row["id"]))
                except svc.NotFound:
                    continue
        return out

    def open(self, slack_id: str, email: str, ref: str) -> dict:
        """A task as a draft, for the edit form. Refused unless the person may change it."""
        email = email.strip().lower()
        kind, where, t = self._load(ref)
        both = {"key": "edit", "title": t["title"], "repeat": None}
        if kind == "project":
            self.tracker.member(where, email)
            return {**both, "list": f"project:{where}", "detail": t.get("detail") or "", "owners": t.get("owners") or [],
                    "tags": t.get("tags") or [], "due": t.get("due"), "priority": t.get("priority"), "repeat": t.get("repeat")}
        me = self._me(slack_id, email, where)
        store = {**both, "list": f"store:{where}", "detail": t.get("instructions") or "", "shift": t["shift"],
                 "needs_photo": bool(t.get("needs_photo"))}
        if kind == "repeat":
            if me["role"] != auth.MANAGER:
                raise auth.AuthError("only a manager can change a repeating task", 403)
            return {**store, "due_time": t.get("due"), "repeat": {k: t.get(k) for k in (
                "weekdays", "every_weeks", "month_days", "start_date", "end_date")}}
        if me["role"] != auth.MANAGER and t.get("created_by") != me["sid"]:
            raise auth.AuthError("only the person who added it or a manager can change it", 403)
        due = t["due_at"][11:16]
        same = due == model.due_at(self.tasks.store(where), t["shift"], datetime.date.fromisoformat(t["date"]))[11:16]
        return {**store, "date": t["date"], "due_time": None if same else due, "assignee_id": t.get("assignee_id")}

    def save(self, slack_id: str, email: str, ref: str, d: dict) -> dict:
        """Change a task. Which list it is on, and whether a store task repeats, stay as they were made."""
        email = email.strip().lower()
        self.open(slack_id, email, ref)  # may they?
        kind, where, t = self._load(ref)
        try:
            if kind == "project":
                self.tracker.update(where, email, t["id"], self._project_fields(d))
            else:
                me = self._me(slack_id, email, where)
                if kind == "repeat" and not d.get("repeat"):
                    raise svc.Invalid("this task repeats; delete it in the app to stop it")
                fields = self._store_fields(where, me, d if kind == "repeat" else {**d, "repeat": None}, new=False)
                if kind == "repeat":
                    self.tasks.save_template(where, {**t, **fields}, me["sid"])
                else:
                    self.tasks.update_one_off(where, t["id"], fields, me)
        except (svc.Invalid, svc.NotFound, ValueError, KeyError) as e:
            return {"errors": {"edit": _said(e)}}
        return {"tasks": [self.describe(ref)]}


def _said(e: Exception) -> str:
    if isinstance(e, svc.NotFound):
        return "that person or list is no longer there; pick again"
    return str(e) if isinstance(e, (svc.Invalid, auth.AuthError)) else "check the dates and times"
