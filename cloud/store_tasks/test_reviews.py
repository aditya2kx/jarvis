"""Customer reviews: read from Google's emails, saved once, posted once, worded for the team."""

from __future__ import annotations

import base64
import datetime

import pytest

from cloud.store_tasks import review_mail, reviews, store as st
from cloud.store_tasks.test_store_tasks import INTERNAL, TZ, env  # noqa: F401 — the shared fixture
from cloud.store_tasks_slack import app as bridge

H = {"Authorization": f"Bearer {INTERNAL}"}
REPLY = "https://business.google.com/n/69/reviews/{}?fid=10222791826497716658&trk=x"
FOOTER = "\n\n\nSee all reviews  \n<https://x.example/a>\n\nVisit the Help Center  \n<https://x.example/b>  \nto learn more.\n"


def mail(subject, body, sender="Google Business Profile <businessprofile-noreply@google.com>", dmarc="pass", mid="m1"):
    data = base64.urlsafe_b64encode(body.replace("\n", "\r\n").encode()).decode().rstrip("=")
    return {"id": mid, "internalDate": "1799000000000", "payload": {"mimeType": "multipart/alternative", "headers": [
        {"name": "Subject", "value": subject}, {"name": "From", "value": sender},
        {"name": "Authentication-Results", "value": f"mx.google.com; dkim=pass; dmarc={dmarc} header.from=google.com"},
        {"name": "Authentication-Results", "value": "mx.google.com; dmarc=pass"},
    ], "parts": [{"mimeType": "text/plain", "body": {"data": data}}, {"mimeType": "text/html", "body": {"data": data}}]}}


def one(stars=5, said="Loved it, the açaí was  \nso fresh...", **kw):
    return mail("Jane left a review for Palmetto Superfoods - Houston",
                f"<https://x.example/i>\n\nGreat job, you got a new {stars}-star review\n\nRead review  \n<https://x.example/r>\n\n\n"
                f"Jane Doe\n\n{said}\n\nReply to review  \n<{REPLY.format("Ci9A_-x")}>{FOOTER}", **kw)


def batch(counts, *people):
    blocks = "".join(f"\n\n\n{n}\n\n{c}\n\nReply to review  \n<{REPLY.format(f"Id{i}")}>" for i, (n, c) in enumerate(people))
    return mail(f"Palmetto Superfoods - Austin, you got {len(people)} new reviews",
                f"{len(people)} people reviewed  your business recently\n\n{counts}\n\nReviews help, and replying helps  \nbuild loyalty.\n\n"
                f"We’ll let customers know when you’ve replied.{blocks}{FOOTER}")


def test_one_review_email():
    store, [r] = review_mail.parse(one(), review_mail.STORES)
    assert (store, r["reviewer"], r["rating"], r["comment"], r["cut"]) == ("houston", "Jane Doe", 5, "Loved it, the açaí was so fresh...", True)
    assert r["key"] == "Ci9A_-x" and "!1sCi9A_-x!2m1!1s0x0:0x8ddea700e729c1b2" in r["url"]
    assert review_mail.parse(one(2, "This user only left a rating"), review_mail.STORES)[1][0] | {"key": ""} == {
        **r, "key": "", "rating": 2, "comment": "", "cut": False}


def test_batch_email_gives_each_review_and_never_guesses_stars(caplog):
    people = (("Jane", "Great"), ("Sam Kay", "This user only left a rating"))
    store, rows = review_mail.parse(batch("2 five-star reviews", *people), review_mail.STORES)
    assert store == "palmetto" and [(r["reviewer"], r["rating"], r["comment"]) for r in rows] == [("Jane", 5, "Great"), ("Sam Kay", 5, "")]
    assert [r["key"] for r in rows] == ["Id0", "Id1"] and all(r["key"] in r["url"] for r in rows) and not caplog.records
    mixed = review_mail.parse(batch("1 five-star review\n\n1 two-star review", *people), review_mail.STORES)[1]
    assert [r["rating"] for r in mixed] == [None, None] and "review_mail_partial" in caplog.text


def test_only_googles_own_mail_about_a_known_store_counts():
    for bad in (one(dmarc="fail"), one(sender="businessprofile-noreply@google.com <x@evil.example>"),
                mail("Review Business Profile policies", "x"), mail("A left a review for Palmetto Superfoods - Dallas", "x")):
        assert review_mail.parse(bad, review_mail.STORES) is None


def review(key="k1", **kw):
    return {"source": "google", "key": key, "reviewer": "Jane D", "rating": 5, "comment": "Great", "seen_at": "2027-01-05T14:00:00-06:00", **kw}


def test_a_review_is_saved_and_posted_once_to_drafts(env):
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    url = "/internal/stores/palmetto/reviews"
    assert env.client.post(url, json={"reviews": [review()]}).status_code == 401
    got = env.client.post(url, json={"reviews": [review()]}, headers=H).get_json()
    assert got["added"] == 1 and len(got["posted"]) == 1
    assert env.client.post(url, json={"reviews": [review()]}, headers=H).get_json() == {"added": 0, "posted": []}
    [e] = [e for e in env.tasks.events.sent if e["type"] == "reviews.new"]
    assert (e["channel"], e["store_name"], e["reviews"][0]["bonus"]) == (None, "Austin", 20)
    assert env.client.post(url, json={"reviews": [review(rating=6)]}, headers=H).status_code == 400


def test_a_failed_publish_is_tried_again_and_old_news_is_not_posted(env, monkeypatch):
    env.clock.at = datetime.datetime(2027, 1, 5, 14, 5, tzinfo=TZ)
    reviews.save(env.tasks, "palmetto", [review(), review("old", seen_at="2026-12-30T10:00:00-06:00")])
    real = env.tasks.events.publish
    monkeypatch.setattr(env.tasks.events, "publish", lambda *a: False)
    assert reviews.publish_due(env.tasks, "palmetto") == []
    monkeypatch.setattr(env.tasks.events, "publish", real)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 1 and reviews.publish_due(env.tasks, "palmetto") == []
    assert env.tasks.docs.count(st.REVIEWS, store="palmetto") == 2


def test_once_a_day_waits_and_sends_them_together(env):
    url = "/internal/stores/palmetto/review-settings"
    assert env.client.put(url, json={"mode": "daily", "at": "8:00 PM", "channel_id": "C9", "channel_name": "crew"}, headers=H).get_json()["at"] == "20:00"
    env.clock.at = datetime.datetime(2027, 1, 5, 19, 59, tzinfo=TZ)
    reviews.save(env.tasks, "palmetto", [review(), review("k2", rating=2)])
    assert reviews.publish_due(env.tasks, "palmetto") == []
    env.clock.at = datetime.datetime(2027, 1, 5, 20, 0, tzinfo=TZ)
    assert len(reviews.publish_due(env.tasks, "palmetto")) == 2
    [e] = env.tasks.events.sent
    assert e["channel"] == "C9" and [r["bonus"] for r in e["reviews"]] == [20, 0]
    for bad in ({"mode": "hourly"}, {"enabled": "yes"}, {"bonus": 5000}, {"at": "soon"}):
        assert env.client.put(url, json=bad, headers=H).status_code == 400
    env.client.put(url, json={"mode": "right_away"}, headers=H)
    assert env.tasks.docs.get(st.REVIEW_SETTINGS, "palmetto")["history"][0]["mode"] == "daily"


@pytest.mark.parametrize("change,dollars", [({}, 20), ({"rating": 4}, 0), ({"comment": ""}, 0), ({"rating": None}, 0),
                                            ({"seen_at": "2026-12-31T23:30:00-06:00"}, 0), ({"seen_at": "2027-01-01T06:30:00+00:00"}, 20)])
def test_only_a_five_star_comment_since_january_earns(change, dollars):
    assert reviews.earns({**review(), **change}, reviews.DEFAULTS, TZ) == dollars


def test_posts_thank_share_and_never_blame():
    say = lambda **kw: bridge.format_review({"id": "r1", "source": "google", "reviewer": "Jane D", "rating": 5, "comment": "Great", "bonus": 0, "url": None, **kw}, "Austin")
    five = say(bonus=20)
    assert five.startswith("⭐⭐⭐⭐⭐ *New Google review · Austin*\n> “Great” – Jane D\n\n") and "sharing *$20*" in five
    assert "Every 5-star review with a comment means *$20* shared" in say(pool=20) and "From January 1, every" in say(pool=20, pool_from="2027-01-01")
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


def test_an_email_without_the_ids_links_to_the_store():
    m = one()
    m["payload"]["parts"][0]["body"]["data"] = base64.urlsafe_b64encode(
        base64.urlsafe_b64decode(m["payload"]["parts"][0]["body"]["data"] + "==").replace(b"?fid=", b"?f=")).decode()
    [r] = review_mail.parse(m, review_mail.STORES)[1]
    assert r["key"] == "m1-0" and r["url"].endswith("query=Palmetto+Superfoods+Houston")


def test_reviews_are_spaced_and_kept_apart():
    r = {"id": "r1", "source": "google", "reviewer": "Jane D", "rating": 5, "comment": "Great " * 900, "url": "https://x.example", "pool": 20}
    event = {"type": "reviews.new", "store_name": "Austin", "reviews": [r, {**r, "rating": 2}]}
    blocks = bridge.review_blocks(event)
    assert [b["type"] for b in blocks] == ["section", "divider", "section", "context", "divider"]
    assert all(b["text"]["text"].count("\n\n") == 3 and len(b["text"]["text"]) < 3000 for b in blocks if b["type"] == "section")
    assert bridge.review_blocks({**event, "reviews": [r] * 30}) is None  # over Slack's limit: plain text instead


def test_an_email_it_does_not_recognise_leaves_a_trace(monkeypatch, caplog):
    odd = one()
    for h in odd["payload"]["headers"]:
        if h["name"].lower() == "subject":
            h["value"] = "Something new about your store"
    odd["id"] = "odd1"
    monkeypatch.setenv("REVIEW_INBOX_GRANT", "{}")
    monkeypatch.setattr(review_mail.inbox, "token", lambda grant: "t")
    monkeypatch.setattr(review_mail.inbox, "search", lambda query, token: [odd])
    assert review_mail.main(["--dry-run"]) == 0 and "review_mail skipped mail=odd1" in caplog.text
