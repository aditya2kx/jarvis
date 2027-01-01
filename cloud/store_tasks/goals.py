"""Goals & bonus: what each manager's goals are, the facts behind them, and what the owner decided.

Three kinds of record, kept apart so refreshing one never touches another:

* ``goals/main``   the program: owners, managers, who has access, the goals and their versions.
* ``goal_facts``   what happened, one document per store (or person) + kind + period. Only jobs write these.
* ``goal_says``    what people said about it: one document per excuse, count, comment, award or product
                   choice, never edited, so two people at once cannot overwrite each other. Undo marks it undone.

A person is known by their Google account. Anyone without access is told nothing is there.
How far along a goal is gets worked out on the screen (``goalRules.ts``); who may see or do what is decided here.
"""

from __future__ import annotations

import calendar
import datetime
import re
import uuid
from zoneinfo import ZoneInfo

from cloud.store_tasks import auth
from cloud.store_tasks import service as svc
from cloud.store_tasks import store as st

TZ = ZoneInfo("America/Chicago")
MAIN = "main"
MAX_TEXT = 2000
MAX_BULK = 200
MAX_PHOTOS = 10
MONTHS_AHEAD = 3
PHOTO_ROOT = "_goals"  # not a store id, so no store's photo route can reach these
OWNER_ACTS = ("excuse", "count", "award", "sort")
ACTS = (*OWNER_ACTS, "comment")
CADENCES = ("monthly", "quarterly")
MEASURES = ("zero", "atLeast", "atMost", "floor")
EVENT_FIELDS = ("title", "date", "address", "about")

STATE_KEY = re.compile(r"orders|[a-z0-9_-]+\.(stock|posted|planned|google|slack)|all\.(instagram|money)")
_PERIOD = re.compile(r"\d{4}-(0[1-9]|1[0-2]|Q[1-4])")


def period_of(cadence: str, month: str) -> str:
    return month if cadence == "monthly" else f"{month[:4]}-Q{(int(month[5:7]) + 2) // 3}"


def period_range(period: str) -> tuple[datetime.date, datetime.date]:
    if not _PERIOD.fullmatch(period or ""):
        raise svc.Invalid("a period is a month or a quarter")
    year = int(period[:4])
    first, last = ((int(period[6]) - 1) * 3 + 1, int(period[6]) * 3) if "Q" in period else (int(period[5:]),) * 2
    return datetime.date(year, first, 1), datetime.date(year, last, calendar.monthrange(year, last)[1])


def add_months(month: str, n: int) -> str:
    y, m = divmod(int(month[:4]) * 12 + int(month[5:7]) - 1 + n, 12)
    return f"{y}-{m + 1:02d}"


def series(goal: dict) -> str:
    return goal.get("series") or goal["id"]


def active_in(goal: dict, month: str) -> bool:
    return (not goal.get("starts") or month >= goal["starts"]) and (not goal.get("retiredFrom") or month < goal["retiredFrom"])


class Goals:
    def __init__(self, tasks: svc.Tasks) -> None:
        self.tasks, self.docs = tasks, tasks.docs

    def today(self) -> datetime.date:
        return self.tasks.now().astimezone(TZ).date()

    def stamp(self) -> str:
        return self.tasks.now().isoformat()

    # ── who is asking ───────────────────────────────────────────────────────

    def program(self) -> dict | None:
        return self.docs.get(st.GOALS, MAIN)

    def who(self, email: str) -> tuple[dict, dict]:
        """The program and the person: ``{"id", "name", "owner"}``. Anyone without access: nothing is there."""
        p, email = self.program(), (email or "").strip().lower()
        if p and email:
            for o in p["owners"]:
                if email in o["emails"]:
                    return p, {"id": o["id"], "name": o["name"], "owner": True}
            for m in p["people"]:
                if email in m["emails"] and m["id"] in p["access"].get(m["store"], []):
                    return p, {"id": m["id"], "name": m["name"], "owner": False}
        raise svc.NotFound("goals")

    def allowed(self, email: str) -> bool:
        try:
            self.who(email)
        except svc.NotFound:
            return False
        return True

    def _owner(self, email: str) -> tuple[dict, dict]:
        p, me = self.who(email)
        if not me["owner"]:
            raise auth.AuthError("only the owner can do this", 403)
        return p, me

    def _goal(self, p: dict, me: dict, goal_id: str, period: str) -> dict:
        """A goal this person has, for a period it runs in."""
        start, _ = period_range(period)
        for g in p["goals"]:
            if g["id"] == goal_id and (me["owner"] or me["id"] in g["people"]):
                months = [add_months(start.isoformat()[:7], n) for n in range(3 if "Q" in period else 1)]
                if ("Q" in period) == (g["cadence"] == "quarterly") and any(active_in(g, m) for m in months):
                    return g
        raise svc.NotFound("goal")

    # ── what the screen shows ───────────────────────────────────────────────

    def months(self, p: dict) -> list[str]:
        """Program start (or this month, before it starts) to three months ahead."""
        now = self.today().isoformat()[:7]
        out, m = [], min(p["starts"], now)
        while m <= add_months(now, MONTHS_AHEAD):
            out.append(m)
            m = add_months(m, 1)
        return out

    def view(self, email: str) -> dict:
        p, me = self.who(email)
        mine = [g for g in p["goals"] if me["owner"] or me["id"] in g["people"]]
        facts = {f["id"]: f for f in self.docs.query(st.GOAL_FACTS)}
        says = self._says()
        events = self.docs.query(st.GOAL_EVENTS)
        threads = {s: self.state(f"{s}.slack").get("value") or {} for s in dict.fromkeys(s for g in mine for s in g["stores"])}
        # What the owner said about a product holds for every order of it, in any month and store.
        products = {**p.get("products", {}), **{s["product"]: s["inventory"] for s in says if s["act"] == "sort"}}
        progress: dict[str, dict] = {}
        comments: dict[str, list] = {}
        awards: dict[str, dict] = {}
        for g in mine:
            for period in dict.fromkeys(period_of(g["cadence"], m) for m in self.months(p) if active_in(g, m)):
                key = f"{series(g)}@{period}"  # versions of one goal never share a period
                heard = self._heard(g, period, says)
                progress[key] = self._progress(g, period, facts, heard, events, threads)
                for i in (i for part in progress[key].values() for i in part["items"] if i.get("lines")):
                    names = {b["title"] for line in i["lines"] for b in line.get("items", [])}
                    i["sorted"] = {n: products[n] for n in sorted(names & products.keys())}
                comments[key] = [{"id": s["id"], "by": s["by"], "at": s["at"], "text": s["reason"]}
                                 for s in heard if s["act"] == "comment" and not s.get("item")]
                for s in heard:
                    if s["act"] == "award":
                        awards[key] = {"pct": s["pct"], "by": s["by_name"], "at": s["at"], "reason": s["reason"]}
        people = p["people"] if me["owner"] else [m for m in p["people"] if any(m["id"] in g["people"] for g in mine)]
        return {
            "me": me, "version": p["version"], "today": self.today().isoformat(), "starts": p["starts"],
            "pays_from": p.get("pays_from") or p["starts"],
            "owner": {"id": p["owners"][0]["id"], "name": p["owners"][0]["name"]}, "pay": p["pay"],
            "stores": [{"id": s, "name": self.tasks.store(s).name} for s in dict.fromkeys(m["store"] for m in people)],
            "people": [{k: m[k] for k in ("id", "name", "store", "role")} | ({"emails": m["emails"]} if me["owner"] else {}) for m in people],
            "goals": mine, "progress": progress, "comments": comments, "awards": awards,
            "payroll": {r["id"]: r for r in self.docs.query(st.GOAL_PAYROLL)
                        if not r.get("withdrawn_at") and (me["owner"] or r["person"] == me["id"])},
            **({"access": p["access"], "access_history": p["access_history"]} if me["owner"] else {}),
        }

    def _says(self) -> list[dict]:
        return sorted((s for s in self.docs.query(st.GOAL_SAYS) if not s.get("undone_at")), key=lambda s: (s["at"], s["id"]))

    @staticmethod
    def _heard(g: dict, period: str, says: list[dict]) -> list[dict]:
        """What was said on this goal; one split off or joined also keeps what was said before on the other."""
        came = {i["series"]: i["until"] for i in g.get("from") or []}
        return [s for s in says if s["period"] == period
                and (s["series"] == series(g) or s["at"] <= came.get(s["series"], "") and s["act"] != "award")]

    def _progress(self, g: dict, period: str, facts: dict, heard: list[dict], events: list[dict], threads: dict) -> dict:
        parts: dict[str, dict] = {part["id"]: {"items": []} for part in g["parts"]}
        for scope in (g["people"] if g["kind"] == "tasks" else g["stores"]):
            for part, found in (facts.get(f"{scope}.{g['kind']}@{period}") or {}).get("parts", {}).items():
                if part not in parts:
                    continue
                cur = parts[part]
                seen = {i["id"] for i in cur["items"]}
                cur["items"] += [_with_thread(i, threads.get(scope, {}).get(i["id"])) for i in found.get("items", []) if i["id"] not in seen]
                if found.get("by_store"):
                    cur["byStore"] = {**cur.get("byStore", {}), **found["by_store"]}
                for k in ("value", "valueNote"):
                    if k in found:
                        cur[k] = found[k]
        if g["kind"] == "events" and "events" in parts:
            ours = {series(g), *(i["series"] for i in g.get("from") or [])}
            parts["events"]["items"] += [_event_item(e) for e in events if e["series"] in ours and e["period"] == period]
        by_item: dict[str, list[dict]] = {}
        for s in heard:
            if s.get("item"):
                by_item.setdefault(s["item"], []).append(s)
        for part in parts.values():
            part["items"] = sorted((_told(i, by_item.get(i["id"], [])) for i in part["items"]), key=lambda i: (i["date"], i["id"]))
        return parts

    # ── what people say ─────────────────────────────────────────────────────

    def act(self, email: str, data: dict) -> list[dict]:
        """Excuse, count, comment, award or place a product. Several items at once share one reason."""
        p, me = self.who(email)
        what = data.get("act")
        if what not in ACTS:
            raise svc.Invalid("unknown action")
        if what in OWNER_ACTS and not me["owner"]:
            raise auth.AuthError("only the owner can do this", 403)
        period = str(data.get("period") or "")
        g = self._goal(p, me, str(data.get("goal") or ""), period)
        reason = str(data.get("reason") or "").strip()[:MAX_TEXT]
        items = list(dict.fromkeys(str(i) for i in data.get("items") or []))
        if len(items) > MAX_BULK:
            raise svc.Invalid(f"up to {MAX_BULK} at a time")
        extra: dict = {}
        if what == "comment" and not reason:
            raise svc.Invalid("write a comment")
        if what == "award":
            pct = data.get("pct")
            if not isinstance(pct, int) or isinstance(pct, bool) or not 0 <= pct <= 100:
                raise svc.Invalid("a share is a whole number, 0 to 100")
            if period_range(period)[0] > self.today():
                raise svc.Invalid("this period has not started")
            if not _paid(p, period):
                raise svc.Invalid("bonuses had not started in this period; it is only an example")
            if any(self._sent(who, period) for who in g["people"]):
                raise svc.Invalid("already sent to payroll; take it back first")
            items, extra = [], {"pct": pct}
        elif what != "comment" and not items:
            raise svc.Invalid("pick at least one item")
        if what == "sort":
            if not str(data.get("product") or "").strip() or not isinstance(data.get("inventory"), bool):
                raise svc.Invalid("say which product, and whether it is inventory")
            extra = {"product": str(data["product"]).strip(), "inventory": data["inventory"]}
        if items:
            facts = {f["id"]: f for f in self.docs.query(st.GOAL_FACTS, period=period)}
            known = {i["id"]: i for part in self._progress(g, period, facts, [], self.docs.query(st.GOAL_EVENTS, period=period), {}).values() for i in part["items"]}
            if any(i not in known for i in items):
                raise svc.NotFound("item")
            if what in ("excuse", "count") and any(known[i]["state"] != "counts" and "event" not in known[i] for i in items):
                raise svc.Invalid("only something flagged needs a decision")
        batch = uuid.uuid4().hex[:12]
        said = [{"id": f"{batch}-{n}", "batch": batch, "series": series(g), "goal": g["id"], "period": period, "item": item,
                 "act": what, "reason": reason, "by": me["id"], "by_name": me["name"], "at": self.stamp(), "undone_at": None, **extra}
                for n, item in enumerate(items or [None])]
        self.docs.set_many(st.GOAL_SAYS, said)
        return said

    def undo(self, email: str, batch: str, item: str | None = None) -> int:
        """Take back one action, on every item it covered or only one of them. The record stays, marked undone."""
        _, me = self.who(email)
        rows = [s for s in self.docs.query(st.GOAL_SAYS, batch=str(batch or "")) if s["by"] == me["id"] and not s.get("undone_at") and item in (None, s.get("item"))]
        if not rows:
            raise svc.NotFound("action")
        for s in rows:
            if s["act"] == "award":
                g = next((g for g in self.program()["goals"] if g["id"] == s["goal"]), None)
                if g and any(self._sent(who, s["period"]) for who in g["people"]):
                    raise svc.Invalid("already sent to payroll; take it back first")
        return self.docs.set_many(st.GOAL_SAYS, [{"id": s["id"], "undone_at": self.stamp()} for s in rows], merge=True)

    # ── events ──────────────────────────────────────────────────────────────

    def save_event(self, email: str, data: dict) -> dict:
        """Add an event or change one. It counts once its day has come and it has a photo."""
        p, me = self.who(email)
        period = str(data.get("period") or "")
        g = self._goal(p, me, str(data.get("goal") or ""), period)
        if g["kind"] != "events":
            raise svc.Invalid("this goal has no events")
        cur = self._event(g, data["id"]) if data.get("id") else {
            "id": f"e{uuid.uuid4().hex[:12]}", "series": series(g), "period": period, "store": g["stores"][0], "title": "", "date": "",
            "address": "", "about": "", "photos": [], "done": False, "by": me["id"], "log": []}
        new = {**cur, **{k: str(data[k] or "").strip()[:MAX_TEXT] for k in EVENT_FIELDS if k in data}}
        if data.get("store") in g["stores"]:
            new["store"] = data["store"]
        if new["date"]:
            day = datetime.date.fromisoformat(new["date"])
            start, end = period_range(cur["period"])
            if not start <= day <= end:
                raise svc.Invalid("the date is outside this month")
        if "done" in data:
            new["done"] = bool(data["done"])
        if new["done"]:
            if not new["title"] or not new["date"]:
                raise svc.Invalid("Add a name and a date.")
            if new["date"] > self.today().isoformat():
                raise svc.Invalid("You can mark it done once it has happened.")
            if not new["photos"]:
                raise svc.Invalid("Add a photo to mark it done.")
        return self._save_event(cur, new, me)

    def _event(self, g: dict, event_id: str) -> dict:
        e = self.docs.get(st.GOAL_EVENTS, str(event_id))
        if e is None or e["series"] not in {series(g), *(i["series"] for i in g.get("from") or [])}:
            raise svc.NotFound("event")
        return e

    def _save_event(self, cur: dict, new: dict, me: dict) -> dict:
        was = {k: cur.get(k) for k in new if k != "log" and new[k] != cur.get(k)}
        new["log"] = [*cur["log"], {"at": self.stamp(), "by": me["id"], "was": was}]
        self.docs.set(st.GOAL_EVENTS, new["id"], new)
        return _event_item(new)

    def remove_event(self, email: str, goal_id: str, event_id: str) -> None:
        """Take a planned event off the list. One that is done, or that the owner ruled on, stays."""
        p, me = self.who(email)
        e = self.docs.get(st.GOAL_EVENTS, event_id)
        if e is None:
            raise svc.NotFound("event")
        self._event(self._goal(p, me, goal_id, e["period"]), event_id)
        if e["done"] or any(s["act"] in ("excuse", "count") for s in self.docs.query(st.GOAL_SAYS, item=event_id) if not s.get("undone_at")):
            raise svc.Invalid("only a planned event can be removed")
        self.docs.delete(st.GOAL_EVENTS, event_id)

    def add_event_photo(self, email: str, goal_id: str, event_id: str, data: bytes, content_type: str) -> dict:
        p, me = self.who(email)
        e = self.docs.get(st.GOAL_EVENTS, event_id)
        if e is None:
            raise svc.NotFound("event")
        self._event(self._goal(p, me, goal_id, e["period"]), event_id)
        if len(e["photos"]) >= MAX_PHOTOS:
            raise svc.Invalid(f"up to {MAX_PHOTOS} photos")
        path = self.tasks._photo(PHOTO_ROOT, event_id, data, content_type)
        self.tasks.photos.put(path, data, content_type)
        return self._save_event(e, {**e, "photos": [*e["photos"], path]}, me)

    def remove_event_photo(self, email: str, goal_id: str, event_id: str, path: str) -> dict:
        p, me = self.who(email)
        e = self.docs.get(st.GOAL_EVENTS, event_id)
        if e is None:
            raise svc.NotFound("event")
        self._event(self._goal(p, me, goal_id, e["period"]), event_id)
        left = [x for x in e["photos"] if x != path]
        return self._save_event(e, {**e, "photos": left, "done": e["done"] and bool(left)}, me)

    def photo(self, email: str, path: str, size: str | None) -> tuple[bytes, str]:
        p, me = self.who(email)
        mine = {s for g in p["goals"] if me["owner"] or me["id"] in g["people"]
                for s in (series(g), *(i["series"] for i in g.get("from") or []))}
        found = None
        if path.startswith(f"{PHOTO_ROOT}/") and any(path in e["photos"] and e["series"] in mine for e in self.docs.query(st.GOAL_EVENTS)):
            found = self.tasks.photo(path, size)
        if found is None:
            raise svc.NotFound("photo")
        return found

    # ── the owner's settings ────────────────────────────────────────────────

    def save_goals(self, email: str, version: int, goals: list[dict]) -> dict:
        """The goals after an edit. Refused when someone changed them since this screen loaded, or when the edit
        would change a period that is already over."""
        p, me = self._owner(email)
        if version != p["version"]:
            raise svc.Invalid("the goals changed since you opened this; reload and try again")
        ids = [g.get("id") for g in goals]
        if len(set(ids)) != len(ids):
            raise svc.Invalid("two goals have the same id")
        people = {m["id"]: m["store"] for m in p["people"]}
        clean = [_clean_goal(g, people) for g in goals]
        for month in self.months(p):
            for cadence in CADENCES:
                if period_range(period_of(cadence, month))[1] < self.today() and _judged(p["goals"], cadence, month) != _judged(clean, cadence, month):
                    raise svc.Invalid("a period that is over keeps the goals it was judged by")
        self._save({**p, "goals": clean}, me, {"goals": p["goals"]})
        return self.view(email)

    def set_access(self, email: str, store: str, person: str, on: bool) -> tuple[dict, list[str]]:
        """Give or take one manager's access. Returns the view and the person's Google accounts."""
        p, me = self._owner(email)
        m = next((m for m in p["people"] if m["id"] == person and m["store"] == store), None)
        if m is None:
            raise svc.NotFound("person")
        have = [x for x in p["access"].get(store, []) if x != person]
        what = f"{'Gave' if on else 'Removed'} {m['name']} {'access to' if on else 'from'} {self.tasks.store(store).name}"
        self._save({**p, "access": {**p["access"], store: [*have, person] if on else have},
                    "access_history": [*p["access_history"], {"by": me["name"], "at": self.stamp(), "what": what}]}, me, {"access": p["access"]})
        return self.view(email), m["emails"]

    def set_pays_from(self, month: str) -> dict:
        """Provisioning (not a route): the first month that pays. Earlier months of the program stay as examples."""
        p = self.program()
        if p is None:
            raise svc.NotFound("goals")
        if "Q" in month or month < p["starts"]:
            raise svc.Invalid("the first paid month is a month of the program")
        period_range(month)
        self._save({**p, "pays_from": month}, {"id": "admin-cli"}, {"pays_from": p.get("pays_from")})
        return self.program()

    def _save(self, p: dict, me: dict, was: dict) -> None:
        p["version"] += 1
        # The version before stays on record: who changed it, when, and what it was.
        self.docs.set(st.GOAL_HISTORY, f"{p['version']:06d}", {"id": f"{p['version']:06d}", "by": me["id"], "at": self.stamp(), "was": was})
        self.docs.set(st.GOALS, MAIN, p)

    def set_up(self, owners: list[dict], people: list[dict], goals: list[dict], starts: str, pay: dict,
               products: dict[str, bool] | None = None, sources: dict | None = None) -> dict:
        """Provisioning (not a route): the first program. Never replaces one that is there. ``sources``: per store,
        its Square ``location`` and ``usual`` hours, ``[open, close]`` in minutes per weekday, Monday first."""
        stores = {m["id"]: m["store"] for m in people}
        lower = lambda rows: [{**r, "emails": [e.strip().lower() for e in r["emails"]]} for r in rows]
        doc = {"id": MAIN, "version": 1, "owners": lower(owners), "people": lower(people), "access": {}, "access_history": [],
               "goals": [_clean_goal(g, stores) for g in goals], "starts": starts, "pay": pay, "products": products or {},
               "sources": sources or {}}
        if not self.docs.create(st.GOALS, MAIN, doc):
            raise svc.Invalid("the program is already set up")
        return doc

    # ── payroll ─────────────────────────────────────────────────────────────

    def _sent(self, person: str, period: str) -> dict | None:
        r = self.docs.get(st.GOAL_PAYROLL, f"{person}@{period}")
        return r if r and not r.get("withdrawn_at") else None

    def send(self, email: str, rows: list[dict]) -> list[dict]:
        """Approve bonuses for payroll. The amount is worked out here from the owner's awards, never taken from the screen."""
        p, me = self._owner(email)
        says, out = self._says(), []
        for r in rows:
            person, period = str(r.get("person") or ""), str(r.get("period") or "")
            start, end = period_range(period)
            if end >= self.today():
                raise svc.Invalid("this period is not over yet")
            if not _paid(p, period):
                raise svc.Invalid("bonuses had not started in this period; it is only an example")
            if not any(m["id"] == person for m in p["people"]):
                raise svc.NotFound("person")
            if self._sent(person, period):
                raise svc.Invalid("already sent to payroll")
            cadence = "quarterly" if "Q" in period else "monthly"
            total = 0
            for g in _judged(p["goals"], cadence, start.isoformat()[:7]):
                if person not in g["people"]:
                    continue
                award = next((s for s in reversed(self._heard(g, period, says)) if s["act"] == "award"), None)
                if award is None:
                    raise svc.Invalid(f"decide “{g['title']}” first")
                total += (g["bonus"] * award["pct"] + 50) // 100
            before = self.docs.get(st.GOAL_PAYROLL, f"{person}@{period}")
            out.append({"id": f"{person}@{period}", "person": person, "period": period, "amount": total,
                        "description": str(r.get("description") or "").strip()[:MAX_TEXT], "by": me["name"], "at": self.stamp(),
                        "paycheck": paycheck_for(self.today(), p["pay"]), "withdrawn_at": None,
                        "history": [*(before or {}).get("history", []), *([{k: v for k, v in before.items() if k != "history"}] if before else [])]})
        self.docs.set_many(st.GOAL_PAYROLL, out)
        return out

    def withdraw(self, email: str, person: str, period: str) -> None:
        self._owner(email)
        r = self._sent(person, period)
        if r is None:
            raise svc.NotFound("payroll entry")
        if r["paycheck"]["end"] < self.today().isoformat():
            raise svc.Invalid("that pay period is over, so it can't be taken back here")
        self.docs.set(st.GOAL_PAYROLL, r["id"], {"withdrawn_at": self.stamp()}, merge=True)

    # ── facts (jobs only) ───────────────────────────────────────────────────

    def sources(self) -> dict:
        """Where the jobs read each store, and the months still worth reading: last month to three ahead."""
        p = self.program()
        if p is None:
            raise svc.NotFound("goals")
        last = add_months(self.today().isoformat()[:7], -1)
        out = {}
        for s, c in p["sources"].items():
            staff = [x for x in self.tasks.staff(s, include_inactive=True) if x.get("slack_id")]
            out[s] = {**c, "name": self.tasks.store(s).name, "dataset": self.tasks.store(s).shifts_dataset,
                      "staff": [{k: x.get(k) for k in ("name", "adp_name", "slack_id")} for x in staff],
                      "leads": [x["slack_id"] for x in staff if x.get("role") == "manager"]}
        return {"months": [m for m in self.months(p) if m >= max(last, p["starts"])], "stores": out}

    def state(self, key: str) -> dict:
        return self.docs.get(st.GOAL_STATE, key) or {}

    def save_state(self, key: str, value) -> None:
        if not STATE_KEY.fullmatch(key):
            raise svc.Invalid("unknown state")
        self.docs.set(st.GOAL_STATE, key, {"id": key, "value": value, "at": self.stamp()})

    def save_part(self, scope: str, kind: str, period: str, part: str, value: dict) -> None:
        """One part of a goal's facts; jobs that read different sources leave each other's alone."""
        cur = self.docs.get(st.GOAL_FACTS, f"{scope}.{kind}@{period}") or {}
        self.save_facts(scope, kind, period, {**cur.get("parts", {}), part: value})

    def save_facts(self, scope: str, kind: str, period: str, parts: dict) -> None:
        """Replace what is known for a store or person, goal kind and period. What people said is stored elsewhere."""
        period_range(period)
        key = f"{scope}.{kind}@{period}"
        self.docs.set(st.GOAL_FACTS, key, {"id": key, "scope": scope, "kind": kind, "period": period, "parts": parts, "read_at": self.stamp()})


def paycheck_for(day: datetime.date, pay: dict) -> dict:
    """The biweekly paycheck that carries pay entered on ``day``."""
    first = datetime.date.fromisoformat(pay["anchorEnd"]) + datetime.timedelta(days=1)
    start = first + datetime.timedelta(days=(day - first).days // pay["days"] * pay["days"])
    end = start + datetime.timedelta(days=pay["days"] - 1)
    return {"start": start.isoformat(), "end": end.isoformat(), "check": (end + datetime.timedelta(days=pay["checkLagDays"])).isoformat()}


def _event_item(e: dict) -> dict:
    return {"id": e["id"], "date": e["date"], "title": e["title"], "source": "Event tasks", "store": e["store"],
            "state": "counts" if e["done"] else "planned",
            "event": {"address": e["address"], "about": e["about"], "photos": e["photos"]}}


def _with_thread(item: dict, thread: dict | None) -> dict:
    """An item with the Slack message behind it. Shown only: it never changes whether the item counts."""
    if not thread:
        return item
    said = ". ".join(t for t in (item.get("detail"), thread.get("note")) if t)
    return {**item, "detail": said, "links": [*item.get("links", []), *thread["links"]]}


def _told(item: dict, says: list[dict]) -> dict:
    """An item with what was said about it: the last decision wins."""
    out = {**item}
    for s in says:
        note = {"by": s["by_name"], "at": s["at"], "reason": s["reason"], "batch": s["batch"]}
        if s["act"] == "comment":
            out["comments"] = [*out.get("comments", []), note]
        elif s["act"] in ("excuse", "count") and (item["state"] == "counts" or "event" in item):  # a task moved to a later day is not late any more
            ok = s["act"] == "excuse"
            out["decision"] = {**note, "approved": ok}
            if "event" in item:  # an event is dropped or put back, not excused
                out["state"] = item["state"] if ok else "dropped"
            else:
                out["state"] = "excused" if ok else "counts"
    return out


def _paid(p: dict, period: str) -> bool:
    """False for a period that began before bonuses did: shown as an example, never awarded or sent to payroll."""
    return period_range(period)[0].isoformat()[:7] >= (p.get("pays_from") or p["starts"])


def _judged(goals: list[dict], cadence: str, month: str) -> list[dict]:
    """The goals of a period, as far as its result depends on them. A stop date or history line may still be added."""
    keep = ("id", "people", "stores", "kind", "title", "cadence", "bonus", "parts")
    first = period_range(period_of(cadence, month))[0].isoformat()[:7]
    months = [first] if cadence == "monthly" else [add_months(first, n) for n in range(3)]
    return sorted(({k: g[k] for k in keep} for g in goals if g["cadence"] == cadence and any(active_in(g, m) for m in months)), key=lambda g: g["id"])


def _clean_goal(g: dict, people: dict[str, str]) -> dict:
    title = str(g.get("title") or "").strip()[:200]
    if not title or not g.get("id"):
        raise svc.Invalid("Give the goal a name.")
    if g.get("cadence") not in CADENCES:
        raise svc.Invalid("a goal is monthly or quarterly")
    if not isinstance(g.get("bonus"), int) or isinstance(g["bonus"], bool) or g["bonus"] <= 0:
        raise svc.Invalid("The bonus must be a whole dollar amount above $0.")
    who = list(dict.fromkeys(g.get("people") or []))
    if not who or any(x not in people for x in who):
        raise svc.Invalid("Pick at least one manager.")
    parts = g.get("parts") or []
    if not parts or len({x.get("id") for x in parts}) != len(parts):
        raise svc.Invalid("Add at least one thing to measure.")
    for x in parts:
        m = x.get("measure") or {}
        if not str(x.get("label") or "").strip() or m.get("kind") not in MEASURES:
            raise svc.Invalid("Name each measure.")
        if m["kind"] != "zero" and not (isinstance(m.get("target"), (int, float)) and m["target"] > 0):
            raise svc.Invalid(f"Set a target above 0 for “{x['label']}”.")
    for k in ("starts", "retiredFrom"):
        if g.get(k) and not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", g[k]):
            raise svc.Invalid(f"{k} is a month")
    keep = ("id", "kind", "cadence", "bonus", "rule", "starts", "retiredFrom", "series", "from", "history")
    return {**{k: g[k] for k in keep if g.get(k) is not None}, "title": title, "people": who, "parts": parts,
            "stores": list(dict.fromkeys(people[x] for x in who)), "history": g.get("history") or [], "kind": g.get("kind") or "other"}
