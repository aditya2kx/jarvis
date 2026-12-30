"""The Slack task form end to end: Slack's payloads in, the real Tasks API behind it, only Slack and the model faked."""

from __future__ import annotations

import datetime
import hashlib
import hmac
import io
import json
import pathlib
import time
import urllib.error
import urllib.parse

import pytest

from cloud.store_tasks import app as api_mod, auth, events as ev, model, service as svc, store as st, tracker as tr
from cloud.store_tasks_slack import app as bridge, task_ai, task_flow, task_views as tv

INTERNAL = "internal-token-for-tests-0123456789"
NOW = datetime.datetime(2026, 11, 19, 15, 0, tzinfo=datetime.timezone.utc)  # a Thursday
MESSAGE = {"text": "Austin needs new menus, <@UROB> and <@UANA>. Houston: <@ULEE> call the plumber", "ts": "171.5", "user": "UBOSS"}


def check(node, path="view"):
    """Slack's own rules, so a view it would refuse fails here first (a live run found an empty button value)."""
    if isinstance(node, list):
        for n, x in enumerate(node):
            check(x, f"{path}/{n}")
    if not isinstance(node, dict):
        return
    kind = node.get("type")
    if kind in ("plain_text", "mrkdwn"):
        assert 0 < len(node["text"]) <= 3000, path
    if "blocks" in node:
        ids = [b["block_id"] for b in node["blocks"] if "block_id" in b]
        assert len(ids) == len(set(ids)) and 0 < len(node["blocks"]) <= 100, path
    if kind == "modal":
        assert all(len(node[k]["text"]) <= 24 for k in ("title", "submit", "close") if k in node), path
        assert len(node["private_metadata"]) <= 3000, path
        assert "submit" in node or not any(b["type"] == "input" for b in node["blocks"]), path
    if kind == "button":
        assert 0 < len(node["value"]) <= 2000 and len(node["text"]["text"]) <= 75, path
    if "options" in node:
        assert 0 < len(node["options"]) <= (10 if kind == "checkboxes" else 100), path
        assert all(0 < len(o["value"]) <= 150 and len(o["text"]["text"]) <= 75 for o in node["options"]), path
        assert all(o in node["options"] for o in [*node.get("initial_options", []), *filter(None, [node.get("initial_option")])]), path
        assert node.get("initial_options") != [], path
    if kind == "plain_text_input":
        assert len(node.get("initial_value", "")) <= node.get("max_length", 3000) <= 3000, path
    for k, x in node.items():
        check(x, f"{path}/{k}")


class Slack:
    """Keeps the views as Slack would, so a test presses what a person would see."""

    def __init__(self):
        self.stack, self.posts, self.updates, self.refuse, self.calls = [], [], [], {}, []

    def call(self, method, payload):
        self.calls.append(method)
        check(payload)
        if method in self.refuse and (self.refuse[method] is True or payload.get("channel") in self.refuse[method]):
            raise bridge.SlackError(method, "not_in_channel")
        if method in ("views.open", "views.push"):
            if method == "views.open":
                self.stack = []
            self.stack.append({**payload["view"], "id": f"V{len(self.stack) + 1}"})
            return {"ok": True, "view": self.stack[-1]}
        if method == "views.update":
            for n, v in enumerate(self.stack):
                if v["id"] == payload["view_id"]:
                    self.stack[n] = {**payload["view"], "id": v["id"]}
        if method == "chat.postMessage":
            self.posts.append(payload)
        if method == "chat.update":
            self.updates.append(payload)
        return {"ok": True, "ts": "1.0"}


@pytest.fixture
def env(monkeypatch, tmp_path):
    for k, v in {"STORE_TASKS_SIGNING_KEY": "k" * 40, "STORE_TASKS_INTERNAL_TOKEN": INTERNAL, "SLACK_SIGNING_SECRET": "shh"}.items():
        monkeypatch.setenv(k, v)
    tasks = svc.Tasks(st.MemoryStore(), st.DirPhotoStore(str(tmp_path)), ev.Events(topic=""), lambda: NOW)
    people = {}
    for store in ("palmetto", "houston"):
        cfg = json.loads((pathlib.Path(api_mod.__file__).parent / "stores" / f"{store}.json").read_text())
        tasks.put_store(model.StoreConfig.from_dict({**cfg, "cutover_date": "2026-11-01"}))
    for name, role, slack in (("Robin Vale", auth.MANAGER, "UROB"), ("Ana Cruz", auth.CREW, "UANA")):
        people[name] = tasks.save_staff("palmetto", {"name": name, "role": role, "slack_id": slack}, "test")
    people["Lee Park"] = tasks.save_staff("houston", {"name": "Lee Park", "role": auth.MANAGER, "slack_id": "ULEE"}, "test")
    tr.Tracker(tasks).create("leads", "Leadership", [
        {"id": "boss", "name": "Bo Owner", "emails": ["bo@x.example"]}, {"id": "rob", "name": "Robin Vale", "emails": ["robin@x.example"]},
        {"id": "ana", "name": "Ana Cruz", "emails": ["ana@x.example"]}, {"id": "lee", "name": "Lee Park", "emails": ["lee@x.example"]},
    ], ["boss"], ["Austin", "Houston"], "test")
    api = api_mod.create_app(tasks, signed_in=lambda h: "", signin_access=object()).test_client()
    slack, state = Slack(), {"model": [], "down": False, "thread": [MESSAGE], "jobs": [], "hold": False}

    def call_api(path, payload):
        if state["down"]:
            raise OSError("no route")
        r = api.post(path, json=payload, headers={"Authorization": f"Bearer {INTERNAL}"})
        if r.status_code in (403, 404):
            raise task_flow.ApiRefused(r.get_json()["error"])
        assert r.status_code == 200, r.get_json()
        return r.get_json()

    def read(method, query):
        if state["thread"] is None:
            raise bridge.SlackError(method, "not_in_channel")
        return {"messages": state["thread"]}

    def ask(prompt):
        state["prompt"] = prompt
        if isinstance(state["model"], Exception):
            raise state["model"]
        return state["model"]

    def later(kind, form):
        state["jobs"].append((kind, form))
        if not state["hold"]:
            flow.work(kind, form)

    users = [{"id": f"U{k}", "username": n, "email": f"{e}@x.example"} for k, n, e in (
        ("BOSS", "Bo Owner", "bo"), ("ROB", "Robin Vale", "robin"), ("ANA", "Ana Cruz", "ana"), ("LEE", "Lee Park", "lee"), ("NEW", "New Person", "new"),
        ("CREW", "Cal Crew", "cal"))]
    people["Cal Crew"] = tasks.save_staff("palmetto", {"name": "Cal Crew", "slack_id": "UCREW"}, "test")
    flow = task_flow.Flow(st.MemoryStore(), slack.call, read, call_api, lambda: users, later, "https://app/",
                          {"C1": "palmetto"}.get,
                          lambda chat, me, options, home, made: task_ai.suggest(chat, me, options, home, made, ask))
    client = bridge.create_app(flow).test_client()

    def send(path, form, secret="shh"):
        body, ts = urllib.parse.urlencode(form), str(int(time.time()))
        sig = "v0=" + hmac.new(secret.encode(), f"v0:{ts}:{body}".encode(), hashlib.sha256).hexdigest()
        return client.post(path, data=body, content_type="application/x-www-form-urlencoded",
                           headers={"X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig})

    class E:
        pass

    e = E()
    e.slack, e.state, e.tasks, e.flow, e.people, e.client, e.send = slack, state, tasks, flow, people, client, send
    e.act = lambda payload: send("/slack/interactions", {"payload": json.dumps(payload)})
    e.items = lambda: tasks.docs.query(st.TRACKER_ITEMS)
    e.days = lambda: [t for t in tasks.docs.query(st.TASKS) if t["source"] == "slack"]

    def start(user="UBOSS", message=MESSAGE, channel="C1"):
        return e.act({"type": "message_action", "callback_id": "make_task", "trigger_id": "t", "user": {"id": user},
                      "team": {"domain": "shop"}, "channel": {"id": channel}, "message": message})

    def values(v, **typed):
        """What Slack would send back: what each field starts with, or what was typed."""
        out = {}
        for b in v["blocks"]:
            if b["type"] != "input":
                continue
            el, name = b["element"], b["element"]["action_id"]
            kind = el["type"]
            if kind == "plain_text_input":
                got = {"value": typed.get(name, el.get("initial_value"))}
            elif kind in ("checkboxes", "multi_static_select"):
                want = typed.get(name, [o["value"] for o in el.get("initial_options", [])])
                assert set(want) <= {o["value"] for o in el["options"]}
                got = {"selected_options": [{"value": w} for w in want]}
            elif kind == "datepicker":
                got = {"selected_date": typed.get(name, el.get("initial_date"))}
            elif kind == "timepicker":
                got = {"selected_time": typed.get(name, el.get("initial_time"))}
            else:
                want = typed.get(name, (el.get("initial_option") or {}).get("value"))
                assert want is None or want in {o["value"] for o in el["options"]}
                got = {"selected_option": {"value": want} if want else None}
            out[b["block_id"]] = {name: got}
        missing = set(typed) - {n for x in out.values() for n in x}
        assert not missing, f"not on the form: {missing}"
        return {"values": out}

    def press(action, value="", user="UBOSS", **typed):
        top = slack.stack[-1]
        return e.act({"type": "block_actions", "trigger_id": "t", "user": {"id": user}, "view": {**top, "state": values(top, **typed)},
                      "actions": [{"action_id": action, "value": value}]})

    def submit(user="UBOSS", **typed):
        top = slack.stack[-1]
        r = e.act({"type": "view_submission", "user": {"id": user}, "view": {**top, "state": values(top, **typed)}})
        if not r.data and len(slack.stack) > 1:
            slack.stack.pop()
        return r

    e.start, e.press, e.submit, e.values = start, press, submit, values
    return e


def fields(v):
    return {b["element"]["action_id"]: b["element"] for b in v["blocks"] if b["type"] == "input"}


def text(v):
    return json.dumps(v["blocks"], ensure_ascii=False)


TWO = [{"list": "project:leads", "title": "Order new menus", "people": ["rob", "ana"], "locations": ["Austin"], "date": "2026-11-24", "priority": "high"},
       {"list": "project:leads", "title": "Call the plumber", "people": ["lee"], "locations": ["Houston"]}]


def test_one_message_becomes_two_tasks_with_their_own_people_and_stores(env):
    env.state["model"] = TWO
    assert env.start().status_code == 200
    [hub] = env.slack.stack
    assert hub["submit"]["text"] == "Create 2 tasks" and "Robin Vale, Ana Cruz" in text(hub)
    assert "PICKED Bo Owner: Austin needs new menus, @Robin Vale and @Ana Cruz" in env.state["prompt"]
    env.submit()
    a, b = sorted(env.items(), key=lambda i: i["title"], reverse=True)
    assert (a["title"], a["owners"], a["tags"], a["due"], a["priority"], a["created_by"]) == (
        "Order new menus", ["rob", "ana"], ["Austin"], "2026-11-24", "high", "boss")
    assert (b["title"], b["owners"], b["tags"], b["due"]) == ("Call the plumber", ["lee"], ["Houston"], "2026-11-26")  # no date said: a week
    assert a["detail"] == "https://shop.slack.com/archives/C1/p1715"
    assert env.slack.posts == []  # a private project is never announced, and the maker already sees it on the form
    assert "2 tasks created" in text(env.slack.stack[0]) and env.flow.docs.query(st.SLACK_FORMS) == []


def test_a_store_task_keeps_every_setting_and_is_confirmed_in_the_thread(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Wipe the door", "shift": "closing", "people": [env.people["Cal Crew"]["id"]],
                           "time": "20:15", "photo": True, "date": "2026-11-20"}]
    env.start("UROB")
    [form] = env.slack.stack
    assert form["submit"]["text"] == "Create task" and "Add another task" in text(form)
    env.submit("UROB")
    [t] = env.days()
    assert (t["title"], t["shift"], t["date"], t["due_at"][11:16], t["needs_photo"], t["assignee_id"], t["created_by"]) == (
        "Wipe the door", "closing", "2026-11-20", "20:15", True, env.people["Cal Crew"]["id"], env.people["Robin Vale"]["id"])
    [post] = env.slack.posts
    assert (post["channel"], post["thread_ts"]) == ("C1", "171.5") and "store=palmetto&date=2026-11-20&shift=closing" in json.dumps(post)


def test_what_the_person_changes_wins_over_the_suggestion(env):
    env.state["model"] = TWO[:1]
    env.start()
    env.submit(title="Print menus", owners=["lee"], tags=["Houston"], due="2026-12-01", priority="urgent", detail="A4")
    [i] = env.items()
    assert (i["title"], i["owners"], i["tags"], i["due"], i["priority"], i["detail"]) == ("Print menus", ["lee"], ["Houston"], "2026-12-01", "urgent", "A4")


def test_edit_one_remove_one_add_one_then_create(env):
    env.state["model"] = [*TWO, {"list": "project:leads", "title": "Not needed"}]
    env.start()
    env.press("remove_draft", "d3")
    env.press("edit_draft", "d1")
    assert len(env.slack.stack) == 2
    env.submit(title="Order 40 menus")
    assert "Order 40 menus" in text(env.slack.stack[0]) and len(env.slack.stack) == 1
    env.press("add_draft")
    env.submit(title="Buy tape", owners=["boss"])
    assert env.slack.stack[0]["submit"]["text"] == "Create 3 tasks"
    env.submit()
    assert sorted(i["title"] for i in env.items()) == ["Buy tape", "Call the plumber", "Order 40 menus"]


def test_adding_a_second_task_keeps_what_was_typed_in_the_first(env):
    env.state["model"] = TWO[:1]
    env.start()
    env.press("add_draft", "d1", title="Typed first")
    assert len(env.slack.stack) == 2 and "Typed first" in text(env.slack.stack[0])
    env.submit(title="Second")
    env.submit()
    assert sorted(i["title"] for i in env.items()) == ["Second", "Typed first"]


def test_a_copy_keeps_everything_but_the_location_and_the_people(env):
    env.state["model"] = [{**TWO[0], "detail": "Matte paper", "repeat": {"every": "week", "weekdays": [1]}}, TWO[1]]
    env.start()
    env.press("copy_draft", "d1")
    f = fields(env.slack.stack[1])
    assert [o["value"] for o in f["tags"]["initial_options"]] == ["Houston"] and "initial_options" not in f["owners"]
    env.submit(owners=["lee"], priority="low")
    assert [d["key"] for d in env.flow.docs.query(st.SLACK_FORMS)[0]["drafts"]] == ["d1", "d3", "d2"]  # next to the one it copies
    env.submit()
    a, b = sorted((i for i in env.items() if i["title"] == "Order new menus"), key=lambda i: i["tags"])
    assert (a["tags"], a["owners"], a["priority"]) == (["Austin"], ["rob", "ana"], "high")
    assert (b["tags"], b["owners"], b["priority"]) == (["Houston"], ["lee"], "low")
    assert "Matte paper" in b["detail"] and all(a[k] == b[k] for k in ("detail", "due", "repeat"))


def test_copying_the_only_task_keeps_what_was_typed_and_splits_two_locations(env):
    env.state["model"] = TWO[:1]
    env.start()
    env.press("copy_draft", "d1", title="Typed first", tags=["Austin", "Houston"])
    env.submit(owners=["lee"])
    env.submit()
    assert sorted((i["title"], i["tags"], i["owners"]) for i in env.items()) == [
        ("Typed first", ["Austin"], ["rob", "ana"]), ("Typed first", ["Houston"], ["lee"])]


def test_a_copy_without_a_location_does_not_make_one_up(env):
    env.state["model"] = [{**TWO[0], "locations": []}]
    env.start()
    env.press("copy_draft", "d1")
    assert "initial_options" not in fields(env.slack.stack[1])["tags"]


@pytest.mark.parametrize("said, copied", [
    ("Message Houston team", "Message Austin team"),
    ("Fix Houston's sink, see https://x.example/Houston/1", "Fix Austin's sink, see https://x.example/Houston/1"),
    ("Drive from Houston to Austin", "Drive from Houston to Austin"),
    ("Mop", "Mop")])
def test_a_copy_names_its_own_location(said, copied):
    options = {"projects": [{"id": "p", "name": "P", "today": "2026-11-19", "people": [], "tags": ["Austin", "Houston"]}], "stores": []}
    d = {**task_ai.blank("d1", options, "project:p", said, said), "tags": ["Houston"]}
    same, twin = tv.copy(d, "d2", options)
    assert same == d and (twin["title"], twin["detail"], twin["tags"]) == (copied, copied, ["Austin"])
    same, twin = tv.copy({**d, "tags": ["Houston", "Austin"]}, "d2", options)  # split: worded the same way
    assert same == d and (twin["title"], twin["tags"]) == (copied, ["Austin"])


def test_a_store_task_is_copied_to_the_other_store_when_the_person_has_one(env):
    options = {"projects": [], "stores": [{"id": s, "name": s, "today": "2026-11-19", "manager": True, "people": [{"id": f"{s}1", "name": "Sam"}],
                                           "shifts": [{"id": "closing", "label": "Closing"}]} for s in ("a", "b")]}
    d = {**task_ai.blank("d1", options, "store:a", "Mop", "Hot water"), "shift": "closing", "date": "2026-11-20", "due_time": "20:15",
         "needs_photo": True, "assignee_id": "a1"}
    same, twin = tv.copy(d, "d2", options)
    assert same == d and twin == {**d, "key": "d2", "list": "store:b", "assignee_id": None}
    assert tv.copy(d, "d2", {**options, "stores": options["stores"][:1]})[1] == {**d, "key": "d2", "assignee_id": None}


def test_a_full_form_cannot_be_copied_into(env):
    env.state["model"] = TWO[:1] * task_ai.MAX_DRAFTS
    env.start()
    assert "copy_draft" not in text(env.slack.stack[0])
    env.press("copy_draft", "d1")  # pressed on a view from before it was full
    assert len(env.flow.docs.query(st.SLACK_FORMS)[0]["drafts"]) == task_ai.MAX_DRAFTS


def test_one_bad_task_saves_none_and_says_which(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Fine", "shift": "closing"}, {"list": "store:palmetto", "title": "No shift"}]
    env.start("UROB")
    env.submit("UROB")
    assert env.days() == [] and env.slack.posts == []
    assert "Nothing was saved" in text(env.slack.stack[0]) and "*2. No shift*" in text(env.slack.stack[0]) and "Pick a shift*" in text(env.slack.stack[0])
    env.press("edit_draft", "d2", "UROB")
    env.submit("UROB", shift="opening")
    env.submit("UROB")
    assert sorted((t["title"], t["shift"]) for t in env.days()) == [("Fine", "closing"), ("No shift", "opening")]


def test_repeating_store_tasks_are_for_managers_only(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Clean drains", "shift": "closing", "repeat": {"every": "week", "weekdays": [0], "weeks": 2}}]
    env.start("UCREW")
    assert "repeat" not in fields(env.slack.stack[0])
    env.submit("UCREW")
    assert len(env.days()) == 1 and not env.tasks.templates("palmetto")
    env.start("UROB", {**MESSAGE, "ts": "172.5"})
    env.submit("UROB")
    [t] = env.tasks.templates("palmetto")
    assert (t.title, t.weekdays, t.every_weeks, t.shift) == ("Clean drains", (0,), 2, "closing")
    forged = {"key": "d1", "list": "store:palmetto", "title": "x", "shift": "closing", "repeat": {"weekdays": [1]}}
    r = env.flow.api("/internal/slack/tasks", {"user": "UCREW", "email": "", "form": "f", "source": "", "drafts": [forged]})
    assert "only a manager" in r["errors"]["d1"]


def test_picking_another_list_or_schedule_changes_the_fields(env):
    env.state["model"] = [{"list": "project:leads", "title": "Fix the shelf", "people": ["rob"]}]
    env.start("UROB")
    assert {"owners", "tags", "priority", "due"} <= set(fields(env.slack.stack[0]))
    env.press("list", user="UROB", list="store:palmetto", title="Fix the top shelf")
    f = fields(env.slack.stack[0])
    assert "owners" not in f and {"shift", "date", "due_time", "needs_photo"} <= set(f)
    assert f["assignee_id"]["initial_option"]["value"] == env.people["Robin Vale"]["id"] and f["title"]["initial_value"] == "Fix the top shelf"
    env.press("repeat", user="UROB", repeat="monthly", shift="opening")
    f = fields(env.slack.stack[0])
    assert "month_day" in f and "assignee_id" not in f
    env.submit("UROB", month_day="-1")
    [t] = env.tasks.templates("palmetto")
    assert t.month_days == (-1,) and t.title == "Fix the top shelf" and t.shift == "opening"


def test_a_project_task_can_repeat_and_starts_on_its_first_day(env):
    env.state["model"] = [{**TWO[0], "date": None, "repeat": {"every": "week", "weekdays": [0]}}]
    env.start()
    env.submit()
    [i] = env.items()
    assert i["due"] == "2026-11-23" and i["repeat"]["weekdays"] == [0]


def test_retries_and_double_presses_add_nothing_twice(env):
    env.state.update(model=TWO, hold=True)
    env.start()
    env.flow.work(*env.state["jobs"][0])
    sent = dict(env.slack.stack[0])
    form = env.flow.docs.query(st.SLACK_FORMS)[0]
    env.submit()
    env.slack.stack[0] = sent
    assert "Already on it" in env.submit().get_data(as_text=True).replace("\\u2026", "…")  # pressed again while saving
    env.flow.work("create", form["id"])
    env.flow.docs.set(st.SLACK_FORMS, form["id"], form)  # the same work delivered twice
    env.flow.work("create", form["id"])
    assert len(env.items()) == 2
    env.flow.docs.delete(st.SLACK_FORMS, form["id"])
    assert "already sent" in env.submit().get_data(as_text=True)


def test_the_same_message_again_shows_what_was_made_only_to_those_who_may_see_it(env):
    env.state["model"] = TWO[:1]
    env.start()
    env.submit()
    env.start()
    assert "Already made from this message" in text(env.slack.stack[0]) and "Order new menus" in text(env.slack.stack[0])
    assert 'leave this work out: ["Order new menus"]' in env.state["prompt"]
    env.state["model"] = []
    env.start()  # nothing left to suggest: an empty form, so Create cannot repeat what is there
    assert "Already made" in text(env.slack.stack[0]) and env.slack.stack[0]["title"]["text"] == "New task"
    assert env.flow.docs.query(st.SLACK_FORMS)[-1]["drafts"][0]["title"] == ""
    env.start("UCREW")
    assert "Already made" not in text(env.slack.stack[0]) and "Leadership" not in text(env.slack.stack[0])


def test_the_form_opens_with_the_message_when_the_model_or_the_thread_is_not_there(env):
    env.state.update(model=RuntimeError("429"), thread=None)
    env.start()
    form = env.slack.stack[0]
    assert fields(form)["title"]["initial_value"].startswith("Austin needs new menus, @Robin Vale")
    assert "crew channel of the Austin (store:palmetto) store" in env.state["prompt"]
    assert fields(form)["list"]["initial_option"]["value"] == "project:leads"  # the owner is on no store here
    assert task_flow.AI_FAILED in text(form) and task_flow.ONLY_MESSAGE in text(form)
    env.submit(title="Menus")
    assert [i["title"] for i in env.items()] == ["Menus"]


def test_someone_not_in_store_tasks_is_told_so(env):
    env.start("UNEW")
    assert task_flow.NOT_HERE in text(env.slack.stack[0]) and "submit" not in env.slack.stack[0]


def test_an_unreachable_api_keeps_the_form_and_a_second_try_works(env):
    env.state["model"] = TWO
    env.start()
    env.state["down"] = True
    env.submit()
    assert task_flow.TRY_AGAIN in text(env.slack.stack[0]) and env.items() == []
    env.state["down"] = False
    env.submit()
    assert len(env.items()) == 2


def test_where_the_bot_cannot_post_nobody_is_messaged(env):
    env.slack.refuse = {"chat.postMessage": {"C1"}}
    env.state["model"] = [{"list": "store:palmetto", "title": "Mop", "shift": "closing"}]
    env.start("UROB")
    env.submit("UROB")
    assert env.slack.posts == [] and len(env.days()) == 1 and "Task created" in text(env.slack.stack[0])


def test_a_store_task_made_from_a_direct_message_posts_nothing(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Mop", "shift": "closing"}]
    env.start("UROB", channel="D1")
    env.submit("UROB")
    assert env.slack.posts == [] and len(env.days()) == 1


def edit(env, user, n=0):
    post = env.slack.posts[-1]
    ref = [b for b in post["blocks"] if b["type"] == "actions"][n]["elements"][1]["value"]
    env.act({"type": "block_actions", "trigger_id": "t", "user": {"id": user}, "container": {"channel_id": post["channel"], "message_ts": "9.9"},
             "message": {"text": post["text"], "blocks": post["blocks"]}, "actions": [{"action_id": "edit_task", "value": ref}]})


def test_edit_from_the_confirmation_changes_the_task_and_the_message(env):
    """Leadership confirmations are no longer sent; the ones already in Slack keep their Edit button."""
    env.state["model"] = TWO
    api, made = env.flow.api, []
    env.flow.api = lambda path, payload: made.append(api(path, payload)) or made[-1]
    env.start()
    env.submit()
    text_, blocks = tv.receipt(made[-1]["tasks"], "UBOSS", "https://app/")
    env.slack.posts.append({"channel": "UBOSS", "text": text_, "blocks": blocks})
    edit(env, "UBOSS")
    form = env.slack.stack[0]
    assert form["submit"]["text"] == "Save" and "list" not in fields(form)
    env.submit(title="Order 50 menus", owners=["rob", "ana", "lee"])
    assert {i["title"]: i["owners"] for i in env.items()} == {"Order 50 menus": ["rob", "ana", "lee"], "Call the plumber": ["lee"]}
    [u] = env.slack.updates
    assert "Order 50 menus" in json.dumps(u["blocks"]) and "Call the plumber" in json.dumps(u["blocks"])


def test_store_tasks_are_edited_by_their_author_or_a_manager(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Mop", "shift": "closing", "time": "20:15"}]
    env.start("UROB")
    env.submit("UROB")
    edit(env, "UCREW")
    assert "only the person who added it" in text(env.slack.stack[0])
    edit(env, "UROB")
    assert fields(env.slack.stack[0])["due_time"]["initial_time"] == "20:15"
    env.submit("UROB", shift="opening", due_time=None, assignee_id=env.people["Cal Crew"]["id"])
    [t] = env.days()
    assert (t["shift"], t["assignee_id"]) == ("opening", env.people["Cal Crew"]["id"])


def test_the_slash_command_opens_the_same_form(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Wipe the door", "shift": "closing"}]
    form = {"channel_id": "C1", "user_id": "UROB", "text": "closing: wipe the door", "trigger_id": "t1"}
    assert env.send("/slack/commands", form, secret="forged").status_code == 401 and env.slack.calls == []
    env.send("/slack/commands", form)
    env.submit("UROB")
    assert [t["title"] for t in env.days()] == ["Wipe the door"] and "thread_ts" not in env.slack.posts[0]
    env.state["model"] = []
    env.send("/slack/commands", {**form, "text": ""})
    assert "initial_value" not in fields(env.slack.stack[0])["title"]


def test_closing_the_form_forgets_it_and_the_work_route_needs_the_token(env):
    env.state["model"] = TWO
    env.start()
    env.act({"type": "view_closed", "user": {"id": "UBOSS"}, "view": env.slack.stack[0]})
    assert env.flow.docs.query(st.SLACK_FORMS) == []
    assert env.client.post("/internal/slack/work", json={"kind": "fill", "form": "x"}).status_code == 401


def test_suggestions_never_pass_on_what_is_not_on_offer(env):
    options = env.flow.api("/internal/slack/options", {"user": "UROB", "email": "robin@x.example"})
    [d] = task_ai.clean([{"list": "store:elsewhere", "title": " Do  it ", "people": ["ghost", "rob"], "locations": ["Paris"], "date": "2020-01-01",
                          "priority": "extreme", "repeat": {"every": "minute"}}, {"title": ""}, "junk"], options)
    assert (d["list"], d["title"], d["owners"], d["tags"], d["due"], d["priority"], d["repeat"]) == (
        "project:leads", "Do it", ["rob"], [], "2026-11-26", "normal", None)


def test_every_view_stays_within_slacks_limits(env):
    env.state["model"] = [{**TWO[0], "title": "x" * 400, "detail": "y" * 5000, "repeat": {"every": "week"}} for _ in range(14)]
    env.start()
    hub = env.slack.stack[0]
    env.press("edit_draft", "d1")
    for v in (hub, env.slack.stack[1]):
        assert len(v["blocks"]) <= 100 and len(v["title"]["text"]) <= 24 and len(v["submit"]["text"]) <= 24 and len(v["private_metadata"]) <= 3000
        for b in v["blocks"]:
            assert len(b.get("block_id", "")) <= 255 and len((b.get("text") or {}).get("text", "")) <= 3000
            if b["type"] == "input":
                assert len(b["element"].get("initial_value", "")) <= b["element"].get("max_length", 3000)
                assert len(b["element"].get("options", [])) <= (10 if b["element"]["type"] == "checkboxes" else 100)
    assert hub["submit"]["text"] == "Create 10 tasks" and tv.LIST in hub["private_metadata"]


@pytest.mark.parametrize("code, tries", [(503, 2), (400, 1)])
def test_a_busy_model_is_asked_once_more(monkeypatch, code, tries):
    seen = []

    def fetch(req):
        seen.append(req)
        if len(seen) == 1:
            raise urllib.error.HTTPError(req.full_url, code, "no", {}, None)
        return {"candidates": [{"content": {"parts": [{"text": "[]"}]}}]}

    monkeypatch.setenv(task_ai.TOKEN_ENV, "t")
    monkeypatch.setattr(task_ai, "BUSY_WAIT_SECONDS", 0)
    monkeypatch.setattr(task_ai, "fetch", fetch)
    if code == 503:
        assert task_ai.ask_model("p") == []
    else:
        with pytest.raises(urllib.error.HTTPError):
            task_ai.ask_model("p")
    assert len(seen) == tries


@pytest.mark.parametrize("where", ["project:p", "store:s"])
def test_a_list_with_nobody_on_it_still_opens(where):
    options = {"projects": [{"id": "p", "name": "P", "today": "2026-11-19", "people": [], "tags": []}],
               "stores": [{"id": "s", "name": "S", "today": "2026-11-19", "people": [], "manager": True, "shifts": [{"id": "am", "label": "AM"}]}]}
    form = {"id": "f", "options": options, "drafts": [task_ai.blank("d1", options, where)]}
    check(tv.root(form, "https://app.example"))


def test_a_store_task_made_weekly_starts_on_its_own_weekday(env):
    env.state["model"] = [{"list": "store:palmetto", "title": "Wipe the glass", "shift": "closing", "date": "2026-11-20"}]
    env.start("UROB")
    env.press("repeat", user="UROB", repeat="weekly")
    assert env.flow.docs.query(st.SLACK_FORMS)[0]["drafts"][0]["repeat"]["weekdays"] == [4]  # that Friday


def test_a_refusal_keeps_the_capitals_in_names(monkeypatch):
    def refuse(*a):
        raise urllib.error.HTTPError("u", 403, "no", {}, io.BytesIO(b'{"error": "you are not in Store Tasks"}'))

    monkeypatch.setenv("STORE_TASKS_API_URL", "http://x")
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", "t")
    monkeypatch.setattr(bridge, "_post_json", refuse)
    with pytest.raises(task_flow.ApiRefused, match="You are not in Store Tasks"):
        bridge.tasks_api("/x", {})
