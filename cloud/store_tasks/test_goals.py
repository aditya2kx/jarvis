"""Goals & bonus: who sees what, who may decide, and what stays put. Made-up names."""

import datetime

import pytest

from cloud.store_tasks import auth, goals as gl, service as svc, store as st

OWNER, MAYA, PRIYA, JORDAN = "owner@example.com", "maya@example.com", "priya@example.com", "jordan@example.com"
PAY = {"anchorEnd": "2026-05-17", "days": 14, "checkLagDays": 5}
SHIFTS = [{"id": "shifts", "label": "Every shift covered", "measure": {"kind": "zero", "unit": "uncovered shift"}, "graceMinutes": 60}]
EVENTS = [{"id": "events", "label": "At least 4 events", "measure": {"kind": "atLeast", "target": 4, "unit": "event"}}]
LATE = [{"id": "late", "label": "No task finished late", "measure": {"kind": "zero", "unit": "late task"}}]


class Clock:
    def __init__(self, day):
        self.at = datetime.datetime.fromisoformat(f"{day}T12:00:00-06:00")

    def __call__(self):
        self.at += datetime.timedelta(seconds=1)
        return self.at

    def go(self, day):
        self.at = datetime.datetime.fromisoformat(f"{day}T12:00:00-06:00")


def goal(gid, people, kind="coverage", parts=SHIFTS, **kw):
    return {"id": gid, "people": people, "kind": kind, "title": gid, "cadence": "monthly", "bonus": 150, "parts": parts, "starts": "2027-01", **kw}


@pytest.fixture
def clock():
    return Clock("2027-01-20")


@pytest.fixture
def g(clock, tmp_path):
    tasks = svc.Tasks(st.MemoryStore(), st.DirPhotoStore(str(tmp_path)), None, now=clock)
    for sid, name in (("austin", "Austin"), ("houston", "Houston")):
        tasks.docs.set(st.STORES, sid, {"id": sid, "name": name, "tz": "America/Chicago", "shifts": []})
    out = gl.Goals(tasks)
    person = lambda i, n, s, e: {"id": i, "name": n, "store": s, "role": "Manager", "emails": [e]}
    out.set_up([{"id": "owner", "name": "Sam", "emails": [OWNER]}],
               [person("maya", "Maya Torres", "austin", MAYA), person("priya", "Priya Nair", "austin", PRIYA), person("jordan", "Jordan Reyes", "houston", JORDAN)],
               [goal("cover", ["maya", "priya"]), goal("events", ["maya", "priya"], "events", EVENTS, bonus=50),
                goal("maya-tasks", ["maya"], "tasks", LATE, bonus=100), goal("hou-cover", ["jordan"])], "2027-01", PAY)
    for s, who in (("austin", "maya"), ("austin", "priya"), ("houston", "jordan")):
        out.set_access(OWNER, s, who, True)
    item = lambda i, state="counts": {"id": i, "date": "2027-01-05", "title": "Mon open", "source": "Timecards", "state": state}
    out.save_facts("austin", "coverage", "2027-01", {"shifts": {"items": [item("a1"), item("a2"), item("a3", "covered")], "by_store": {"austin": {"total": 90}}}})
    out.save_facts("houston", "coverage", "2027-01", {"shifts": {"items": [item("h1")]}})
    return out


def act(g, email, what, items=(), goal="cover", period="2027-01", **kw):
    return g.act(email, {"act": what, "goal": goal, "period": period, "items": list(items), **kw})


def shift(g, email, item, key="cover@2027-01"):
    return next(i for i in g.view(email)["progress"][key]["shifts"]["items"] if i["id"] == item)


def test_no_access_means_nothing_is_there(g):
    for email in ("stranger@example.com", "", None):
        with pytest.raises(svc.NotFound):
            g.view(email)
    g.set_access(OWNER, "austin", "maya", False)
    assert not g.allowed(MAYA) and g.allowed(PRIYA)
    assert [h["what"] for h in g.view(OWNER)["access_history"]][-1] == "Removed Maya Torres from Austin"


def test_a_manager_sees_only_their_own_goals(g):
    v = g.view(PRIYA)
    assert {x["id"] for x in v["goals"]} == {"cover", "events"}
    assert {k.split("@")[0] for k in v["progress"]} == {"cover", "events"}
    assert [s["id"] for s in v["stores"]] == ["austin"] and "access" not in v and "emails" not in v["people"][0]
    assert len(g.view(OWNER)["goals"]) == 4


def test_only_the_owner_decides_and_settings_are_his(g):
    for what, kw in (("excuse", {}), ("count", {}), ("award", {"pct": 100}), ("sort", {"product": "x", "inventory": True})):
        with pytest.raises(auth.AuthError):
            act(g, MAYA, what, ["a1"], **kw)
    for call in (lambda: g.save_goals(MAYA, 1, []), lambda: g.set_access(MAYA, "austin", "maya", True), lambda: g.send(MAYA, []), lambda: g.withdraw(MAYA, "maya", "2027-01")):
        with pytest.raises(auth.AuthError):
            call()


def test_no_one_can_act_on_a_goal_or_item_that_is_not_theirs(g):
    with pytest.raises(svc.NotFound):
        act(g, JORDAN, "comment", ["a1"], reason="hi")
    with pytest.raises(svc.NotFound):
        act(g, OWNER, "excuse", ["h1"])
    with pytest.raises(svc.Invalid):
        act(g, OWNER, "excuse", ["a3"])


def test_a_bulk_excuse_is_undone_in_one_go_and_the_earlier_decision_returns(g):
    act(g, OWNER, "count", ["a1"], reason="not planned")
    said = act(g, OWNER, "excuse", ["a1", "a2"], reason="storm")
    assert [shift(g, MAYA, i)["state"] for i in ("a1", "a2")] == ["excused", "excused"]
    assert shift(g, PRIYA, "a1")["decision"]["reason"] == "storm"
    with pytest.raises(svc.NotFound):
        g.undo(MAYA, said[0]["batch"])
    assert g.undo(OWNER, said[0]["batch"]) == 2
    assert shift(g, MAYA, "a1")["decision"]["reason"] == "not planned" and "decision" not in shift(g, MAYA, "a2")


def test_new_facts_keep_what_was_said(g):
    act(g, OWNER, "excuse", ["a1"], reason="storm")
    act(g, MAYA, "comment", ["a1"], reason="Called four people")
    g.save_facts("austin", "coverage", "2027-01", {"shifts": {"items": [{"id": "a1", "date": "2027-01-05", "title": "New wording", "source": "Timecards", "state": "counts"}]}})
    i = shift(g, OWNER, "a1")
    assert (i["title"], i["state"], i["comments"][0]["by"]) == ("New wording", "excused", "Maya Torres")


def test_an_event_counts_only_after_its_day_with_a_photo(g, clock):
    e = g.save_event(MAYA, {"goal": "events", "period": "2027-01", "title": "Run club", "date": "2027-01-25"})
    done = {"goal": "events", "period": "2027-01", "id": e["id"], "done": True}
    with pytest.raises(svc.Invalid, match="once it has happened"):
        g.save_event(MAYA, done)
    clock.go("2027-01-26")
    with pytest.raises(svc.Invalid, match="photo"):
        g.save_event(MAYA, done)
    with pytest.raises(svc.Invalid, match="outside"):
        g.save_event(MAYA, {**done, "done": False, "date": "2027-02-02"})
    doc = g.docs.get(st.GOAL_EVENTS, e["id"])
    g.docs.set(st.GOAL_EVENTS, e["id"], {**doc, "photos": ["_goals/x.jpg"]})
    assert g.save_event(PRIYA, done)["state"] == "counts"
    act(g, OWNER, "count", [e["id"]], goal="events", reason="same place twice")
    assert g.view(MAYA)["progress"]["events@2027-01"]["events"]["items"][0]["state"] == "dropped"
    with pytest.raises(svc.NotFound):
        g.save_event(JORDAN, done)


def test_payroll_uses_the_owners_awards_and_waits_for_the_period_to_end(g, clock):
    row = [{"person": "maya", "period": "2027-01", "description": "Goals bonus", "amount": 9999}]
    with pytest.raises(svc.Invalid, match="not over"):
        g.send(OWNER, row)
    clock.go("2027-02-01")
    act(g, OWNER, "award", pct=90)
    act(g, OWNER, "award", goal="events", pct=0)
    with pytest.raises(svc.Invalid, match="maya-tasks"):
        g.send(OWNER, row)
    act(g, OWNER, "award", goal="maya-tasks", pct=100)
    sent = g.send(OWNER, row)[0]
    assert sent["amount"] == 235 and sent["paycheck"] == {"start": "2027-01-25", "end": "2027-02-07", "check": "2027-02-12"}
    with pytest.raises(svc.Invalid, match="already sent"):
        g.send(OWNER, row)
    with pytest.raises(svc.Invalid, match="take it back"):
        act(g, OWNER, "award", pct=50)
    assert list(g.view(MAYA)["payroll"]) == ["maya@2027-01"] and g.view(PRIYA)["payroll"] == {}
    g.withdraw(OWNER, "maya", "2027-01")
    act(g, OWNER, "award", pct=50)
    again = g.send(OWNER, row)[0]
    assert again["amount"] == 175 and again["history"][0]["amount"] == 235


def test_editing_goals_never_changes_a_month_that_is_over(g, clock):
    clock.go("2027-02-10")
    v = g.view(OWNER)
    cover = next(x for x in v["goals"] if x["id"] == "cover")
    rest = [x for x in v["goals"] if x["id"] != "cover"]
    with pytest.raises(svc.Invalid, match="is over"):
        g.save_goals(OWNER, v["version"], [*rest, {**cover, "bonus": 200}])
    split = [*rest, {**cover, "retiredFrom": "2027-02"}, {**cover, "id": "cover-2", "series": "cover", "starts": "2027-02", "bonus": 200}]
    new = g.save_goals(OWNER, v["version"], split)
    assert "cover@2027-01" in new["progress"] and "cover-2@2027-02" in new["progress"] and "cover@2027-02" not in new["progress"]
    with pytest.raises(svc.Invalid, match="reload"):
        g.save_goals(OWNER, v["version"], split)


def test_a_goal_split_off_keeps_the_earlier_comments_but_not_the_award(g):
    act(g, MAYA, "comment", ["a1"], reason="before")
    act(g, OWNER, "award", pct=80)
    until = g.stamp()
    v = g.view(OWNER)
    own = {**next(x for x in v["goals"] if x["id"] == "cover"), "id": "priya-cover", "people": ["priya"], "from": [{"series": "cover", "until": until}]}
    g.save_goals(OWNER, v["version"], [*v["goals"], own])
    act(g, MAYA, "comment", ["a1"], reason="after")
    v = g.view(OWNER)
    assert [c["reason"] for c in v["progress"]["priya-cover@2027-01"]["shifts"]["items"][0]["comments"]] == ["before"]
    assert "priya-cover@2027-01" not in v["awards"] and v["awards"]["cover@2027-01"]["pct"] == 80
