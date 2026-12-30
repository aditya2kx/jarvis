"""Customer reviews: read from Google, saved once, posted once, worded for the team."""

from __future__ import annotations

import datetime
import re

import pytest

from cloud.store_tasks import review_google, reviews, store as st
from cloud.store_tasks.test_store_tasks import INTERNAL, TZ, env  # noqa: F401 — the shared fixture
from cloud.store_tasks_slack import app as bridge

H = {"Authorization": f"Bearer {INTERNAL}"}

@pytest.fixture(autouse=True)
def slack(env, monkeypatch):
    """The bridge: ``slack.sent`` is what it took; it says no while ``slack.up`` is False."""
    env.slack = type("Slack", (), {"sent": [], "up": True})()
    monkeypatch.setattr(reviews, "deliver", lambda e: env.slack.up and not env.slack.sent.append(e))
    return env.slack


def review(key="k1", **kw):
    return {"source": "google", "key": key, "reviewer": "Jane D", "rating": 5, "comment": "Great", "seen_at": "2027-01-05T14:00:00-06:00", **kw}


def test_a_review_is_saved_and_posted_once_to_drafts(env):
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    url = "/internal/stores/palmetto/reviews"
    assert env.client.post(url, json={"reviews": [review()]}).status_code == 401
    got = env.client.post(url, json={"reviews": [review()]}, headers=H).get_json()
    assert got["added"] == 1 and len(got["posted"]) == 1
    assert env.client.post(url, json={"reviews": [review()]}, headers=H).get_json() == {"added": 0, "held": 1, "posted": []}
    [e] = env.slack.sent
    assert (e["channel"], e["store_name"], e["reviews"][0]["bonus"]) == (None, "Austin", 20)
    assert env.client.post(url, json={"reviews": [review(rating=6)]}, headers=H).status_code == 400


def test_a_post_slack_did_not_take_is_tried_until_it_does_and_old_news_is_not_posted(env):
    at = env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    reviews.save(env.tasks, "palmetto", [review(), review("old", seen_at="2026-12-30T10:00:00-06:00")])
    env.slack.up = False
    assert reviews.publish_due(env.tasks, "palmetto") == []
    env.slack.up = True
    assert reviews.publish_due(env.tasks, "palmetto") == [], "the last try may still be under way"
    env.slack.up = False
    for days in (1, 2, 5):  # a long outage: one tried before never gets too old
        env.clock.at = at + datetime.timedelta(days=days)
        assert reviews.publish_due(env.tasks, "palmetto") == []
    env.slack.up, env.clock.at = True, env.clock.at + datetime.timedelta(hours=1)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 1 and reviews.publish_due(env.tasks, "palmetto") == []
    [e] = env.slack.sent
    assert e["again"] and [r["reviewer"] for r in e["reviews"]] == ["Jane D"]
    assert env.tasks.docs.count(st.REVIEWS, store="palmetto") == 2


def test_the_bridge_answers_for_slack_and_never_posts_twice(monkeypatch):
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", INTERNAL)
    posted, there = [], []
    monkeypatch.setattr(bridge, "slack_post", lambda channel, text, blocks=None: posted.append((channel, text)))
    monkeypatch.setattr(bridge, "channel_messages", lambda *a: {"messages": [{"text": t} for t in there], "next_cursor": ""})
    c = bridge.create_app().test_client()
    r = {"id": "r1", "source": "google", "reviewer": "Jane D", "rating": 5, "comment": "Great", "url": "https://x.example/?a=1&b=2"}
    event = {"store": "palmetto", "store_name": "Austin", "channel": "C9", "again": False, "since": "2027-01-05T14:00:00-06:00", "reviews": [r]}
    assert c.post("/internal/reviews", json=event).status_code == 401
    assert c.post("/internal/reviews", json=event, headers=H).get_json() == {"ok": True} and posted[0][0] == "C9"
    there.append(posted[0][1])
    assert c.post("/internal/reviews", json={**event, "again": True}, headers=H).get_json() == {"ok": True} and len(posted) == 1
    there.clear()
    c.post("/internal/reviews", json={**event, "again": True}, headers=H)
    assert len(posted) == 2

    def refuse(*a, **kw):
        raise bridge.SlackError("chat.postMessage", "not_in_channel")

    monkeypatch.setattr(bridge, "slack_post", refuse)
    got = c.post("/internal/reviews", json=event, headers=H)
    assert (got.status_code, got.get_json()["error"]) == (502, "Slack said not_in_channel")


def test_one_failure_does_not_hold_up_the_rest_and_a_late_december_review_promises_nothing(env):
    at = env.clock.at = datetime.datetime(2027, 1, 1, 0, 5, tzinfo=TZ)
    reviews.save(env.tasks, "palmetto", [review("a", seen_at="2026-12-31T23:50:00-06:00"), review("b", seen_at="2027-01-01T00:01:00-06:00")])
    env.slack.up = False
    assert reviews.publish_due(env.tasks, "palmetto") == []
    assert len([r for r in env.tasks.docs.query(st.REVIEWS, store="palmetto") if r.get("tried_at")]) == 1, "one timeout, not one each"
    env.slack.up, env.clock.at = True, at + datetime.timedelta(minutes=5)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 1
    env.clock.at = at + datetime.timedelta(minutes=20)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 1
    said = {r["bonus"]: r["pool_from"] for e in env.slack.sent for r in e["reviews"]}
    assert said == {20: None, 0: "2027-01-01"}


def test_payroll_gets_every_review_since_the_start_with_its_dollars(env):
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    reviews.save(env.tasks, "palmetto", [review("a", posted_at="2027-01-01T05:59:00Z"), review("b", posted_at="2027-01-01T06:00:00Z"),
                                         review("c", posted_at="2027-01-02T18:00:00Z", rating=4), review("d")])
    url = "/internal/stores/palmetto/review-bonuses"
    assert env.client.get(url).status_code == 401
    got = env.client.get(url, headers=H).get_json()["reviews"]
    assert [(r["posted_at"], r["bonus"]) for r in got] == [("2027-01-01T06:00:00Z", 20), ("2027-01-02T18:00:00Z", 0)]
    assert env.tasks.docs.get(st.JOBS, "palmetto")["payroll_reviews"]


def test_once_a_day_waits_and_sends_them_together(env):
    url = "/internal/stores/palmetto/review-settings"
    assert env.client.put(url, json={"mode": "daily", "at": "8:00 PM", "channel_id": "C9", "channel_name": "crew"}, headers=H).get_json()["at"] == "20:00"
    env.clock.at = datetime.datetime(2027, 1, 5, 19, 59, tzinfo=TZ)
    reviews.save(env.tasks, "palmetto", [review(), review("k2", rating=2)])
    assert reviews.publish_due(env.tasks, "palmetto") == []
    env.clock.at = datetime.datetime(2027, 1, 5, 20, 0, tzinfo=TZ)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 2
    [e] = env.slack.sent
    assert e["channel"] == "C9" and [r["bonus"] for r in e["reviews"]] == [20, 0]
    for bad in ({"mode": "hourly"}, {"enabled": "yes"}, {"bonus": 5000}, {"at": "soon"}):
        assert env.client.put(url, json=bad, headers=H).status_code == 400
    env.client.put(url, json={"mode": "right_away"}, headers=H)
    assert env.tasks.docs.get(st.REVIEW_SETTINGS, "palmetto")["history"][0]["mode"] == "daily"


@pytest.mark.parametrize("change,dollars", [({}, 20), ({"rating": 4}, 0), ({"comment": ""}, 20), ({"rating": None}, 0),
                                            ({"seen_at": "2026-12-31T23:30:00-06:00"}, 0), ({"seen_at": "2027-01-01T06:30:00+00:00"}, 20)])
def test_every_five_star_review_since_january_earns(change, dollars):
    assert reviews.earns({**review(), **change}, reviews.DEFAULTS, TZ) == dollars


def test_posts_thank_share_and_never_blame():
    say = lambda **kw: bridge.format_review({"id": "r1", "source": "google", "reviewer": "Jane D", "rating": 5, "comment": "Great", "bonus": 0, "url": None, **kw}, "Austin")
    five = say(bonus=20)
    assert five.startswith("⭐⭐⭐⭐⭐ *New Google review · Austin*\n> “Great” – Jane D\n\n") and "sharing *$20*" in five
    assert "Every 5-star review means *$20* shared" in say(pool=20) and "From January 1, every" in say(pool=20, pool_from="2027-01-01")
    assert "$" not in say() and "What would have made it one?" in say(rating=4)
    low = say(rating=2, comment="Cold & <slow>")
    assert "Let's understand what happened and do better next time" in low and "Cold &amp; &lt;slow&gt;" in low
    assert say(rating=None, comment="") == "*New Google review · Austin*\n> Jane D left a rating without a comment"


def test_off_saves_without_posting_and_the_console_sees_it(env):
    url = "/internal/stores/palmetto/review-settings"
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    env.client.put(url, json={"enabled": False}, headers=H)
    reviews.save(env.tasks, "palmetto", [review()])
    assert reviews.publish_due(env.tasks, "palmetto") == []
    got = env.client.get(url, headers=H).get_json()
    assert got["name"] == "Austin" and got["settings"]["enabled"] is False and got["recent"][0]["slack_at"] is None
    env.client.put(url, json={"enabled": True}, headers=H)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 1
    assert env.client.get(url, headers=H).get_json()["recent"][0]["slack_at"]


def test_reviews_go_to_drafts_until_a_channel_is_picked(monkeypatch):
    monkeypatch.setenv("STORE_TASKS_SLACK_CHANNELS", '{"houston": "C1"}')
    drafts = bridge.internal_access("post")["houston_drafts"]
    assert bridge.review_channel({"store": "houston", "channel": None}) == drafts == bridge.review_channel({"store": "houston"})
    assert bridge.review_channel({"store": "houston", "channel": "C9"}) == "C9"


def test_the_soft_nudge_is_once_per_post_and_not_on_a_low_review():
    r = {"id": "r1", "source": "google", "reviewer": "Jane D", "rating": 5, "comment": "Great", "url": None}
    say = lambda *stars: bridge.format_event({"type": "reviews.new", "store_name": "Austin", "reviews": [{**r, "rating": s} for s in stars]})
    assert say(5, 5, 2).count(bridge.NUDGE) == 1 and bridge.NUDGE not in say(2) and bridge.NUDGE not in say(None)


def test_reviews_are_spaced_and_kept_apart():
    r = {"id": "r1", "source": "google", "reviewer": "Jane D", "rating": 5, "comment": "Great " * 900, "url": "https://x.example", "pool": 20}
    event = {"type": "reviews.new", "store_name": "Austin", "reviews": [r, {**r, "rating": 2}]}
    blocks = bridge.review_blocks(event)
    assert [b["type"] for b in blocks] == ["section", "divider", "section", "context", "divider"]
    assert all(b["text"]["text"].count("\n\n") == 3 and len(b["text"]["text"]) < 3000 for b in blocks if b["type"] == "section")
    assert bridge.review_blocks({**event, "reviews": [r] * 30}) is None  # over Slack's limit: plain text instead


def on_google(i, stars=5, said="Great", at="2027-01-05T19:00:00.5Z", **kw):
    return {"name": f"locations/1/reviews/x{i}", "reviewId": f"x{i}", "reviewer": {"displayName": f"Jane {i}"}, "starRating": stars, "createTime": at,
            "updateTime": at, "reviewReplyUrl": f"https://business.google.com/n/1/reviews/Ci9A_-{i}", **({"comment": said} if said else {}), **kw}


@pytest.fixture
def job(env, monkeypatch):
    """The review job against the real API, with a made-up Google behind it. ``shelf``: each location's reviews."""
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    env.shelf = {}

    def google(path, access, pageSize=0, orderBy="", pageToken="0"):
        location = path.rsplit("/", 1)[0]
        have = env.shelf[location]
        if path.endswith("reviewSummary"):
            return {"averageRating": 4.800000190734863, "reviewCount": len(have)}
        at = int(pageToken)
        return {"reviews": have[at:at + pageSize], **({"nextPageToken": str(at + pageSize)} if at + pageSize < len(have) else {})}

    def send(method, path, data):
        got = env.client.open(f"/internal/{path}", method=method, json=data, headers=H)
        assert got.status_code == 200, got.get_json()
        return got.get_json()

    monkeypatch.setenv("GOOGLE_BUSINESS_GRANT", "{}")
    monkeypatch.setattr(review_google.inbox, "token", lambda grant: "t")
    monkeypatch.setattr(review_google, "google", google)
    monkeypatch.setattr(review_google, "send", send)
    monkeypatch.setattr(review_google, "STORES", env.places)
    return env


@pytest.fixture(autouse=True)
def places(env, tmp_path):
    env.places = tmp_path
    (tmp_path / "palmetto.json").write_text('{"id": "palmetto", "tz": "America/Chicago", "google": {"location": "locations/1", "cid": "10222791826497716658"}}')


def test_the_first_run_saves_every_review_and_posts_only_the_new_one(job):
    job.shelf["locations/1"] = [on_google(0), *(on_google(i, at="2026-06-01T12:00:00Z") for i in range(1, 120))]
    assert review_google.main([]) == 0
    assert job.tasks.docs.count(st.REVIEWS, store="palmetto") == 120
    [e] = job.slack.sent
    [r] = e["reviews"]
    assert r["reviewer"] == "Jane 0" and r["url"].endswith("!1sCi9A_-0!2m1!1s0x0:0x8ddea700e729c1b2?hl=en")
    shown = job.tasks.docs.get(st.GOAL_STATE, "palmetto.google")["value"]
    assert (shown["total"], shown["rating"]) == (120, 4.8)
    assert review_google.main([]) == 0 and len(job.slack.sent) == 1


def test_a_review_saved_from_an_email_is_completed_not_repeated(job):
    reviews.save(job.tasks, "palmetto", [review("Ci9A_-0", comment="Loved...", cut=True)])
    assert len(reviews.publish_due(job.tasks, "palmetto")) == 1
    job.shelf["locations/1"] = [on_google(0, said="Loved every bite")]
    assert review_google.main([]) == 0
    [r] = job.tasks.docs.query(st.REVIEWS, store="palmetto")
    assert (r["comment"], r["cut"], r["posted_at"]) == ("Loved every bite", False, "2027-01-05T19:00:00.5Z") and r["slack_at"]
    job.shelf["locations/1"] = [on_google(0, stars=3, said="On second thought")]
    assert review_google.main([]) == 0
    [r] = job.tasks.docs.query(st.REVIEWS, store="palmetto")
    assert (r["rating"], r["comment"]) == (3, "On second thought") and len(job.slack.sent) == 1


def test_one_store_failing_or_one_odd_review_does_not_stop_the_rest(job, caplog):
    (job.places / "aaa.json").write_text('{"id": "aaa", "tz": "America/Chicago", "google": {"location": "locations/9", "cid": "1"}}')
    job.shelf["locations/1"] = [on_google(0), on_google(1, reviewReplyUrl="")]
    assert review_google.main([]) == 1
    assert "reason=review_google store=aaa" in caplog.text and "reason=review_google_id review=locations/1/reviews/x1" in caplog.text
    assert job.tasks.docs.count(st.REVIEWS, store="palmetto") == 1


def test_it_only_reads_from_google():
    source = open(review_google.__file__).read()
    body = source[source.index("def google("):source.index("def listed(")]
    assert "method" not in body and "data=" not in body and len(re.findall(r"Request\(", source)) == 2
