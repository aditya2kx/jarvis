"""Slack bridge: only Slack-signed requests act; events become posts; messages become tasks."""

from __future__ import annotations

import base64
import datetime
import hashlib
import hmac
import json
import pathlib
import time
import urllib.parse

import pytest

from cloud.store_tasks.slack_names import match
from cloud.store_tasks_slack import app as bridge

PUSH = "push-token-for-tests-0123456789"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("SLACK_SIGNING_SECRET", "shh")
    monkeypatch.setenv("STORE_TASKS_PUSH_TOKEN", PUSH)
    monkeypatch.setenv("STORE_TASKS_SLACK_CHANNELS", json.dumps({"palmetto": "C1"}))
    monkeypatch.setenv("STORE_TASKS_APP_URL", "https://app/")
    calls = {"posts": [], "tasks": []}
    monkeypatch.setattr(bridge, "slack_post", lambda ch, text, thread_ts=None: calls["posts"].append((ch, text, thread_ts)))
    monkeypatch.setattr(bridge, "create_task", lambda store, title, shift, source, key: (
        calls["tasks"].append((store, title, shift, key)) or {"title": title, "shift": shift or "opening"}))
    monkeypatch.setattr(bridge, "slack_members", lambda: [
        {"id": "U1", "names": ["Robin Vale", "robin"]}, {"id": "U2", "names": ["Jordan Hart"]}])
    c = bridge.create_app().test_client()
    c.calls = calls
    return c


def signed(client, path, form, secret="shh"):
    body = urllib.parse.urlencode(form)
    ts = str(int(time.time()))
    sig = "v0=" + hmac.new(secret.encode(), f"v0:{ts}:{body}".encode(), hashlib.sha256).hexdigest()
    return client.post(path, data=body, content_type="application/x-www-form-urlencoded",
                       headers={"X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig})


def push(client, event, token=PUSH, age_seconds=0):
    data = base64.b64encode(json.dumps(event).encode()).decode()
    at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=age_seconds)
    return client.post(f"/events?token={token}", json={"message": {
        "data": data, "publishTime": at.strftime("%Y-%m-%dT%H:%M:%S.123456789Z")}})


SUMMARY = {"type": "shift.summary", "store": "palmetto", "shift": "closing", "label": "Closing", "date": "2026-11-19",
           "done": 40, "total": 40, "left": [], "people": [{"name": "Robin Vale", "adp_name": "", "done": 24},
                                                           {"name": "Jojo", "adp_name": "Hart, Jordan T", "done": 16}]}


def test_only_summaries_post(client):
    for event in ({"type": "task.completed"}, {"type": "count.submitted", "date": "2026-11-19", "items": 39, "notes": {"out": "Cups"}},
                  {"type": "task.created", "date": "2026-11-19", "shift": "opening", "title": "Mop"}, {"type": "shift.incomplete"}):
        assert push(client, {**event, "store": "palmetto"}).status_code == 200  # acked, so never retried
    assert client.calls["posts"] == []
    push(client, SUMMARY)
    [(ch, summary, _)] = client.calls["posts"]
    assert ch == "C1"
    lines = summary.splitlines()
    assert lines[0].startswith("🌙 *Closing Duties: ") and lines[1] == "✅ Checklist: 40/40 done today, 0 left."
    assert lines[2].startswith("👏 Shoutouts: <@U1> 24, <@U2> 16. ") and len(lines) == 4  # tagged by name or ADP name
    assert push(client, SUMMARY, token="wrong").status_code == 401


def test_summary_says_what_is_left_at_every_stage():
    def text(done, total, left, people=()):
        return bridge.format_summary({**SUMMARY, "done": done, "total": total, "left": left, "people": list(people)}, [], "https://app")
    stages = {k: text(*v).splitlines()[0].split(": ", 1)[1][:-1] for k, v in {
        "all": (9, 9, []), "most": (8, 9, ["Mop"]), "some": (3, 9, ["Mop"]), "none": (0, 9, ["Mop"])}.items()}
    assert all(line in bridge.HEADLINES[k] for k, line in stages.items())
    none = text(0, 9, ["A", "B", "C", "D", "Wipe <door> & sink"])
    assert "No check-offs yet" in none and "…and 4 more" in none and "Wipe &lt;door&gt; &amp; sink" in none and "<https://app/?store=palmetto&amp;date=2026-11-19&amp;shift=closing|Open the Closing list>" in none
    assert "Shoutouts: Robin Vale 3." in text(3, 9, ["Mop"], [{"name": "Robin Vale", "adp_name": "", "done": 3}])  # no match: plain name


def test_a_person_is_tagged_only_when_there_is_one_match():
    members = [{"id": "U1", "names": ["Robin Vale"]}, {"id": "U2", "names": ["Robin Vale"]}, {"id": "U3", "names": ["Casey"]}]
    assert match({"name": "Robin Vale"}, members) is None  # two of them
    assert match({"name": "Casey Marlow"}, members) is None  # a first name alone is a guess
    assert match({"name": "Robin Vale"}, members[:1]) == "U1"
    assert match({"name": "Marisol Cadiz"}, [{"id": "U4", "names": ["marisol cádiz"]}]) == "U4"


def test_old_events_and_permanent_slack_errors_are_not_retried(client, monkeypatch):
    assert push(client, SUMMARY, age_seconds=4000).get_json()["skipped"] == "too old" and client.calls["posts"] == []

    def fails(code):
        def post(*a, **k):
            raise bridge.SlackError("chat.postMessage", code)
        return post
    monkeypatch.setattr(bridge, "slack_post", fails("channel_not_found"))
    assert push(client, SUMMARY).status_code == 200
    monkeypatch.setattr(bridge, "slack_post", fails("ratelimited"))
    assert push(client, SUMMARY).status_code == 502  # temporary: Pub/Sub tries again


def test_slash_command_creates_a_task_only_when_signed(client):
    form = {"channel_id": "C1", "user_id": "U1", "text": "Closing: wipe the door", "trigger_id": "t1"}
    assert signed(client, "/slack/commands", form, secret="forged").status_code == 401
    out = signed(client, "/slack/commands", form).get_json()
    assert client.calls["tasks"] == [("palmetto", "wipe the door", "closing", "t1")]
    assert out["response_type"] == "in_channel" and "wipe the door" in out["text"]
    other = signed(client, "/slack/commands", {**form, "channel_id": "C9"}).get_json()
    assert other["response_type"] == "ephemeral" and len(client.calls["tasks"]) == 1


def test_message_shortcut_makes_a_task_and_replies_in_thread(client):
    payload = {"type": "message_action", "callback_id": "make_task", "channel": {"id": "C1"},
               "message": {"text": "freezer door\nis sticking", "ts": "171.5"}}
    assert signed(client, "/slack/interactions", {"payload": json.dumps(payload)}).status_code == 200
    assert client.calls["tasks"] == [("palmetto", "freezer door is sticking", None, "C1-171.5")]
    assert client.calls["posts"][0][2] == "171.5"


def test_console_previews_and_tests_a_summary(client, monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", "internal-token-for-tests-012345")
    monkeypatch.setattr(bridge, "bot_channels", lambda: [{"id": "C5", "name": "drafts"}])
    h = {"Authorization": "Bearer internal-token-for-tests-012345"}
    assert client.get("/internal/channels").status_code == 401 and client.post("/internal/summary", json={}).status_code == 401
    assert client.get("/internal/channels", headers=h).get_json() == {"channels": [{"id": "C5", "name": "drafts"}], "defaults": {"palmetto": "C1"},
                                                                      "recognition": ["C0CMW6XM79P"]}
    text = client.post("/internal/summary", json={"event": SUMMARY}, headers=h).get_json()["text"]
    assert "@Robin Vale 24" in text and client.calls["posts"] == []
    client.post("/internal/summary", json={"event": SUMMARY, "channel": "C0CLX9XK396"}, headers=h)
    assert client.calls["posts"][0][0] == "C0CLX9XK396" and "<@U1> 24" in client.calls["posts"][0][1]


def test_a_summary_goes_to_the_channel_picked_for_it(client):
    push(client, {**SUMMARY, "channel": "C7"})
    push(client, {**SUMMARY, "store": "houston", "channel": None})
    assert [c for c, _, _ in client.calls["posts"]] == ["C7"]


def test_a_finished_list_still_links_to_its_store_day_and_list(client):
    push(client, SUMMARY)
    assert client.calls["posts"][0][1].splitlines()[-1] == \
        "🔗 <https://app/?store=palmetto&amp;date=2026-11-19&amp;shift=closing|Open the Closing list>"


def test_the_saved_slack_account_wins_over_the_name():
    people = [{"name": "Katherine Example", "slack_id": "U9", "done": 16}, {"name": "Robin Vale", "slack_id": None, "done": 1}]
    text = bridge.format_summary({**SUMMARY, "people": people}, [{"id": "U1", "names": ["Robin Vale"]}])
    assert "<@U9> 16, <@U1> 1." in text


def test_members_say_who_is_in_the_stores_channel(client, monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", "internal-token-for-tests-012345")
    monkeypatch.setattr(bridge, "channel_members", lambda channel: {"U2"} if channel == "C1" else set())
    assert client.get("/internal/members?store=palmetto").status_code == 401
    got = client.get("/internal/members?store=palmetto", headers={"Authorization": "Bearer internal-token-for-tests-012345"}).get_json()
    assert [(m["id"], m["in_channel"]) for m in got["members"]] == [("U1", False), ("U2", True)]


INTERNAL = "internal-token-for-tests-0123456789"


def test_console_posts_and_reads_only_with_the_internal_token(client, monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", INTERNAL)
    monkeypatch.setattr(bridge, "internal_access", lambda kind: {"here": "C1"})
    auth = {"Authorization": f"Bearer {INTERNAL}"}
    pages = {"conversations.history": {"messages": [{"ts": "1.0", "user": "U1", "text": "hello", "reply_count": 2},
                                                    {"ts": "2.0", "user": "U9", "bot_id": "B1", "text": "bot"}]},
             "conversations.replies": {"messages": [{"ts": "1.1", "user": "U2", "text": "reply", "thread_ts": "1.0"}]}}
    monkeypatch.setattr(bridge, "_slack_get", lambda method, query: pages[method])
    assert client.post("/internal/message", json={"channel": "C1", "text": "x"}).status_code == 401
    assert client.get("/internal/messages?channel=C1").status_code == 401
    assert client.get("/internal/users").status_code == 401
    assert client.post("/internal/message", json={"channel": "C1", "text": " "}, headers=auth).status_code == 400
    assert not client.calls["posts"]
    client.post("/internal/message", json={"channel": "C1", "text": "hi", "thread_ts": "1.0"}, headers=auth)
    assert client.calls["posts"] == [("C1", "hi", "1.0")]
    top = client.get("/internal/messages?channel=C1", headers=auth).get_json()["messages"]
    assert [(m["user"], m["reply_count"]) for m in top] == [("U1", 2), ("", 0)]
    thread = client.get("/internal/messages?channel=C1&thread_ts=1.0", headers=auth).get_json()["messages"]
    assert thread[0]["text"] == "reply"


def test_internal_token_reaches_only_the_configured_channels(client, monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", INTERNAL)
    auth = {"Authorization": f"Bearer {INTERNAL}"}
    monkeypatch.setattr(bridge, "_slack_get", lambda method, query: {"messages": []})
    assert client.get("/internal/messages?channel=COTHER", headers=auth).status_code == 403
    assert client.get("/internal/messages?channel=C0CLX9XK396", headers=auth).status_code == 403  # post only
    assert client.post("/internal/message", json={"channel": "COTHER", "text": "x"}, headers=auth).status_code == 403
    res = client.post("/internal/summary", json={"event": SUMMARY, "channel": "COTHER"}, headers=auth)
    assert res.status_code == 403 and not client.calls["posts"]
    for channel in bridge.internal_access("history").values():
        assert client.get(f"/internal/messages?channel={channel}", headers=auth).status_code == 200
    for channel in bridge.internal_access("post").values():
        assert client.post("/internal/message", json={"channel": channel, "text": "x"}, headers=auth).status_code == 200


def test_allowed_channels_cover_the_seeded_setting_and_ship_in_the_image():
    root = pathlib.Path(__file__).resolve().parents[2]
    history, post = bridge.internal_access("history"), bridge.internal_access("post")
    seed = (root / "core/migrations/111_recognition_channel.sql").read_text()
    assert f"'{history['recognition']}'" in seed and history["recognition"] == post["recognition"]
    assert set(history) < set(post) and len(history) == 5
    dockerfile = (root / "cloud/store_tasks/Dockerfile").read_text()
    for store in ("palmetto", "houston"):
        assert f"store-profiles/{store}.json" in dockerfile
