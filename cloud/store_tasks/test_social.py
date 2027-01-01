"""Instagram posts: saved once, read again, corrected by people, counted for the goal, posted once."""

from __future__ import annotations

import datetime
import json
import pathlib

import pytest

from cloud.store_tasks import model, reviews, social, store as st
from cloud.store_tasks.test_store_tasks import INTERNAL, TZ, env  # noqa: F401 — the shared fixture
from cloud.store_tasks_slack import app as bridge

H = {"Authorization": f"Bearer {INTERNAL}"}


@pytest.fixture(autouse=True)
def slack(env, monkeypatch):
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    env.tasks.put_store(model.StoreConfig.from_dict(json.loads((pathlib.Path(__file__).parent / "stores" / "houston.json").read_text())))
    env.slack = type("Slack", (), {"sent": [], "up": True})()
    monkeypatch.setattr(social, "deliver", lambda e: env.slack.up and not env.slack.sent.append(e))
    return env.slack


def post(pid="A1", **kw):
    return {"id": pid, "by": "creator", "type": "reel", "at": "2027-01-05T09:00:00-06:00", "caption": "So good", "url": f"https://ig.example/{pid}/",
            "stores": ["palmetto"], "likes": 10, "views": 100, "comments": 1, **kw}


def held(env, pid="A1"):
    return env.tasks.docs.get(st.SOCIAL_POSTS, pid)


def test_a_post_is_saved_once_and_only_changed_numbers_are_kept(env):
    assert env.client.post("/internal/social/posts", json={"posts": [post()]}).status_code == 401
    assert env.client.post("/internal/social/posts", json={"posts": [post()]}, headers=H).get_json() == {"added": ["A1"], "changed": 0}
    assert social.save(env.tasks, [post()]) == {"added": [], "changed": 0}
    assert social.save(env.tasks, [post(views=250, likes=None)]) == {"added": [], "changed": 1}
    assert len(held(env)["readings"]) == 2 and social.latest(held(env)) == {"likes": 10, "views": 250, "comments": 1}
    assert social.save(env.tasks, [post(views=None, likes=-1, comments=None)])["changed"] == 0, "a failed read is not a zero"
    for bad in ({"type": "poem"}, {"stores": ["mars"]}, {"at": "2027-01-05T09:00:00"}, {"by": ""}):
        assert env.client.post("/internal/social/posts", json={"posts": [post("B", **bad)]}, headers=H).status_code == 400


def test_what_a_person_set_outlives_later_reads_and_can_be_undone(env):
    social.save(env.tasks, [post(check="Two cities in the caption")])
    url = "/internal/social/posts/A1"
    assert env.client.put(f"{url}/stores", json={"stores": ["houston"], "by": "a@x"}, headers=H).get_json()["stores"] == ["houston"]
    social.save(env.tasks, [post(views=500)])
    assert (held(env)["stores"], held(env)["set_by"], held(env)["check"]) == (["houston"], "a@x", None)
    assert env.client.post(f"{url}/undo", json={}, headers=H).get_json() == {"stores": ["palmetto"], "check": "Two cities in the caption"}
    assert env.client.post(f"{url}/undo", json={}, headers=H).status_code == 400
    assert env.client.put("/internal/social/posts/none/stores", json={"stores": []}, headers=H).status_code == 404


def test_undoing_an_added_post_leaves_it_out_for_good(env):
    social.save(env.tasks, [post()], by="a@x")
    social.undo(env.tasks, "A1", "a@x")
    assert held(env)["stores"] == [] and social.save(env.tasks, [post()])["added"] == []


def test_gains_are_split_by_month_and_the_first_reading_goes_to_the_day_of_the_post():
    p = {"at": "2026-12-20T12:00:00-06:00", "readings": [{"at": "2027-01-02T12:00:00+00:00", "likes": 5, "views": 1000},
                                                          {"at": "2027-01-10T12:00:00+00:00", "likes": None, "views": 1500},
                                                          {"at": "2027-02-01T05:30:00+00:00", "likes": 9, "views": 1400}]}
    assert social.gained(p, "2026-12-01", "2026-12-31") == 1005
    assert social.gained(p, "2027-01-01", "2027-01-31") == 404, "the last reading is still January 31 in the stores' time"
    assert social.gained(p, "2027-02-01", "2027-02-28") == 0 == social.gained(p, "2026-11-01", "2026-11-30")


def test_only_placed_posts_by_others_count_and_both_counts_for_each(env):
    social.save(env.tasks, [post(), post("OWN", own=True), post("BOTH", stores=["palmetto", "houston"]), post("HM", check="Which?"),
                            post("OLD", at="2026-11-05T09:00:00-06:00"), post("NONE", stores=[])])
    got = lambda s: {k: [i["id"] for i in v["items"]] for k, v in social.facts(env.tasks.docs.query(st.SOCIAL_POSTS), s, "2027-01").items()}
    assert got("palmetto") == {"posts": ["A1", "BOTH"], "reach": ["A1", "BOTH"]}
    assert got("houston") == {"posts": ["BOTH"], "reach": ["BOTH"]}


def test_new_posts_go_to_slack_together_once_and_history_and_own_posts_never(env):
    social.save(env.tasks, [post("H")], quiet=True)
    social.save(env.tasks, [post(), post("B2", stores=["palmetto", "houston"]), post("OWN", own=True), post("Q", check="Which?")])
    env.slack.up = False
    assert social.publish_due(env.tasks) == {}
    env.slack.up, env.clock.at = True, env.clock.at + datetime.timedelta(hours=1)
    assert social.publish_due(env.tasks) == {"houston": ["B2"], "palmetto": ["A1", "B2"]} and social.publish_due(env.tasks) == {}
    assert [e["again"] for e in env.slack.sent] == [True, False] and not held(env)["waiting"]
    social.set_stores(env.tasks, "Q", ["palmetto"], "a@x")
    assert social.publish_due(env.tasks) == {"palmetto": ["Q"]}, "posted once someone says which store it is"


def test_old_news_and_a_store_switched_off_stay_quiet(env):
    env.client.put("/internal/stores/palmetto/social-settings", json={"enabled": False}, headers=H)
    social.save(env.tasks, [post()])
    assert social.publish_due(env.tasks) == {} and held(env)["waiting"]
    env.clock.at += datetime.timedelta(days=4)
    env.client.put("/internal/stores/palmetto/social-settings", json={"enabled": True, "channel_id": "C9"}, headers=H)
    assert social.publish_due(env.tasks) == {} and not held(env)["waiting"]
    assert env.client.get("/internal/stores/palmetto/social-settings", headers=H).get_json()["settings"]["channel_id"] == "C9"


def test_the_console_sees_the_stores_posts_and_the_unplaced_ones(env):
    social.save(env.tasks, [post(), post("HOU", stores=["houston"]), post("Q", stores=[], check="Which?"), post("NO", stores=[])])
    got = env.client.get("/internal/stores/palmetto/reputation", headers=H).get_json()
    assert {p["id"] for p in got["posts"]} == {"A1", "Q"} and got["posts"][0]["views"] == 100 and got["rating"] is None
    assert env.client.put("/internal/social/posts/A1/picture", data=b"jpg", headers=H).status_code == 200
    assert env.client.get("/internal/social/posts/A1/picture", headers=H).data == b"jpg"
    assert env.client.get("/internal/social/posts/Q/picture", headers=H).status_code == 404


def test_a_note_on_a_review_keeps_the_ones_before(env):
    reviews.save(env.tasks, "palmetto", [{"source": "google", "key": "k", "reviewer": "J", "rating": 2, "seen_at": "2027-01-05T14:00:00-06:00"}])
    [r] = env.tasks.docs.query(st.REVIEWS)
    for text in ("Greet at the door", "Greet within a minute"):
        assert env.client.put(f"/internal/stores/palmetto/reviews/{r['id']}/note", json={"text": text, "by": "a@x"}, headers=H).status_code == 200
    [r] = env.client.get("/internal/stores/palmetto/reputation", headers=H).get_json()["reviews"]
    assert r["note"]["text"] == "Greet within a minute" and len(env.tasks.docs.get(st.REVIEWS, r["id"])["notes"]) == 2
    assert env.client.put(f"/internal/stores/houston/reviews/{r['id']}/note", json={"text": "x"}, headers=H).status_code == 404


def test_the_slack_words(monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", INTERNAL)
    said = bridge.format_social({"store_name": "Austin", "posts": [post(caption="A <b> & c"), post("S", type="story", caption="", views=None, likes=None, url="")]})
    assert said == "📸 *2 new posts on Instagram · Austin*\n\n*@creator* · <https://ig.example/A1/|Reel> · 100 views · 10 likes\n> A &lt;b&gt; &amp; c\n\n*@creator* · Story"
    posted = []
    monkeypatch.setattr(bridge, "slack_post", lambda channel, text: posted.append(channel))
    c = bridge.create_app().test_client()
    event = {"store": "palmetto", "store_name": "Austin", "channel": "C9", "posts": [post()]}
    assert c.post("/internal/social", json=event).status_code == 401
    assert c.post("/internal/social", json=event, headers=H).get_json() == {"ok": True} and posted == ["C9"]


def test_a_store_cannot_change_a_post_it_does_not_have(env):
    social.save(env.tasks, [post("HOU", stores=["houston"])])
    url = "/internal/social/posts/HOU"
    assert env.client.put(f"{url}/stores", json={"stores": ["palmetto"], "store": "palmetto"}, headers=H).status_code == 404
    assert env.client.put(f"{url}/stores", json={"stores": ["palmetto"], "store": "houston"}, headers=H).status_code == 200
    # Moved away from Houston, so Houston may still take it back.
    assert env.client.post(f"{url}/undo", json={"store": "houston"}, headers=H).get_json()["stores"] == ["houston"]


def test_the_link_to_the_console_page_is_the_owners_until_a_stores_is_turned_on(env, monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INSIGHTS_URL", "https://console.example/reputation")
    people = [{"id": "m", "name": "M", "store": "palmetto", "role": "AM", "emails": ["m@x.co"]}]
    env.tasks.docs.set(st.GOALS, "main", {"id": "main", "version": 1, "owners": [{"id": "o", "name": "O", "emails": ["o@x.co"]}], "people": people,
                                          "access": {"palmetto": ["m"]}, "access_history": [], "goals": [], "starts": "2027-01", "pay": {}})
    link = lambda who: env.client.get("/v1/goals", headers={"X-Test-Google": who}).get_json().get("insights")  # noqa: E731
    assert link("o@x.co") == "https://console.example/reputation" and link("m@x.co") is None
    env.client.put("/internal/stores/palmetto/social-settings", json={"managers": True}, headers=H)
    assert link("m@x.co") == "https://console.example/reputation" and link("stranger@x.co") is None


def test_lookup_settings_are_shared_and_a_store_can_have_its_own(env):
    put = lambda **b: env.client.put("/internal/social/lookup", json={"by": "a@x", **b}, headers=H)  # noqa: E731
    shared = {"days": 14, "stories_every": 1, "posts_every": 2}
    assert env.client.get("/internal/social/lookup", headers=H).get_json()["stores"]["palmetto"] == social.LOOKUP
    assert put(values=shared).get_json()["stores"]["palmetto"] == shared
    env.client.put("/internal/stores/palmetto/social-settings", json={"enabled": False}, headers=H)
    assert put(store="palmetto", values={"days": 7, "posts_every": None}).get_json()["stores"]["palmetto"] == {**shared, "days": 7}
    env.client.put("/internal/stores/palmetto/social-settings", json={"enabled": True}, headers=H)
    got = put(values={**shared, "posts_every": 5}).get_json()
    assert got["stores"]["palmetto"] == {"days": 7, "stories_every": 1, "posts_every": 5}, "its own stays, the rest follows"
    assert put(store="palmetto", values={}).get_json()["stores"]["palmetto"]["days"] == 14
    assert social.settings(env.tasks, "palmetto")["enabled"] is True and len(env.tasks.docs.get(st.SOCIAL_SETTINGS, "all")["history"]) == 1
    for bad in ({"days": 0}, {"days": 31}, {"days": True}, {"days": "9"}):
        assert put(store="palmetto", values=bad).status_code == 400
    assert put(values={"days": 9}).status_code == 400 and put(store="nowhere", values={}).status_code == 404
