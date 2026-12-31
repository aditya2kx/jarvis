"""Reading Instagram: whose numbers, whose story, which store, how often, and what a failure leaves behind."""

from __future__ import annotations

import datetime
import json
import pathlib

import pytest

from cloud.store_tasks import instagram as ig, instagram_job as job, instagram_place as place, model, social, store as st, watch
from cloud.store_tasks.test_store_tasks import INTERNAL, TZ, env  # noqa: F401 — the shared fixture

H = {"Authorization": f"Bearer {INTERNAL}"}
STORES = [json.loads(p.read_text()) for p in sorted(job.STORES.glob("*.json"))]


def raw(code="AAAAA1", **kw):
    return {"shortCode": code, "type": "Video", "ownerUsername": "Creator", "ownerFullName": "Cee", "timestamp": "2027-01-05T15:00:00.000Z",
            "caption": "Loved it", "likesCount": 12, "commentsCount": 1, "videoPlayCount": 500, "displayUrl": "https://x.example/a.jpg",
            "taggedUsers": [{"username": "palmettosuperfoods"}], "coauthorProducers": [], **kw}


def test_numbers_are_instagrams_own_and_hidden_is_not_zero():
    assert ig.post(raw())["views"] == 500
    assert ig.post(raw(igPlayCount=9116, videoPlayCount=27879, fbPlayCount=18763))["views"] == 9116
    assert ig.post(raw(videoPlayCount=389, fbPlayCount=10))["views"] == 379
    hidden = ig.post(raw(likesCount=-1, videoPlayCount=None))
    assert (hidden["likes"], hidden["views"]) == (None, None) and ig.post(raw(type="Image"))["views"] is None
    assert ig.post({"error": "not found"}) is None


def test_a_story_we_passed_on_belongs_to_its_maker():
    s = {"code": "S1", "taken_at": 1798571662, "story_permalink": "https://x.example/s", "reel_mentions": [{"user": {"username": "palmettosuperfoods"}}, {"user": {"username": "maker"}}]}
    assert (ig.story(s)["by"], ig.story(s)["own"]) == ("palmettosuperfoods", True)
    assert ig.story({**s, "reshared_story_media_author": {"username": "Allie"}})["by"] == "allie"
    assert ig.story({**s, "reshared_story_media_author": {"full_name": "M"}})["by"] == "maker"


def test_links_and_what_is_about_us():
    assert {ig.code_of(f"https://www.instagram.com/{x}") for x in ("p/DhOoZQVphBZ/", "reel/DhOoZQVphBZ/?igsh=1", "someone/reel/DhOoZQVphBZ")} == {"DhOoZQVphBZ"}
    assert ig.code_of("https://www.instagram.com/someone/") is None and ig.code_of("") is None
    assert ig.about_us(ig.post(raw())) and ig.about_us(ig.post(raw(taggedUsers=[], caption="Palmetto run")))
    assert not ig.about_us(ig.post(raw(taggedUsers=[])))


def seen(store="none", sure="weak", text="", city=""):
    return {"store_from_pictures": store, "how_sure": sure, "evidence": "", "place_text_on_screen": text, "other_city": city}


@pytest.mark.parametrize("change,pictures,stores,asks", [
    ({"caption": "Best bowls in Mueller"}, None, ["palmetto"], False),
    ({"locationName": "Houston, Texas"}, None, ["houston"], False),
    ({"caption": "Austin and Houston, both open"}, None, ["houston", "palmetto"], False),
    ({}, seen("palmetto", "certain"), ["palmetto"], False),
    ({}, seen(text="718 W 18th St"), ["houston"], False),
    ({"caption": "#atx"}, seen("palmetto", "likely"), ["palmetto"], False),
    ({"caption": "#atx"}, seen(), [], True),
    ({"caption": "Austin girl"}, seen("other", "certain"), [], True),
    ({"caption": "#atx in Beverly Hills"}, None, [], True),
    ({"caption": "Texas we are here"}, seen(), ["houston", "palmetto"], False),
    ({"caption": "Berkeley"}, seen("other", "certain"), [], False),
    ({}, None, [], False),
])
def test_which_store(change, pictures, stores, asks):
    got = place.decide(ig.post(raw(**change)), STORES, pictures)
    assert (got["stores"], bool(got["check"])) == (stores, asks), got


def test_old_posts_are_read_less_often_and_only_as_far_as_the_money_goes():
    now = datetime.datetime(2027, 1, 20, 7, 0, tzinfo=TZ)
    ago = lambda **kw: (now - datetime.timedelta(**kw)).isoformat()
    row = lambda i, age, read, **kw: {"id": i, "url": i, "type": "reel", "at": ago(days=age), "read_at": ago(hours=read), "stores": ["palmetto"], "check": None, **kw}
    known = [row("new", 2, 24), row("just read", 2, 12), row("week", 30, 24 * 7), row("not yet", 30, 48), row("old", 200, 24 * 30),
             row("story", 1, 24, type="story"), row("elsewhere", 1, 24, stores=[])]
    assert job.to_read_again(known, now, 99) == ["new", "week", "old"] and job.to_read_again(known, now, 1) == ["new"] and job.to_read_again(known, now, -5) == []
    end = datetime.datetime(2027, 1, 31, 19, 0, tzinfo=TZ)
    late = [{**row("m", 0, 0), "at": "2026-12-20T12:00:00-06:00", "read_at": "2027-01-30T07:00:00-06:00"}]
    assert job.to_read_again(late, end, 9) == ["m"] and job.to_read_again(late, end.replace(hour=7), 9) == []


@pytest.fixture
def reader(env, monkeypatch):
    """The job against the real API with a made-up Apify. ``shelf``: what each reader finds; an exception is raised."""
    env.clock.at = datetime.datetime(2027, 1, 5, 7, 0, tzinfo=TZ)
    env.tasks.put_store(model.StoreConfig.from_dict(json.loads((pathlib.Path(job.STORES) / "houston.json").read_text())))
    env.shelf, env.asked, env.money = {"tagged": [], "own": [], "stories": [], "by_link": []}, [], (3.0, 20.0)

    def api(method, path, data=None):
        got = env.client.open(f"/internal/{path}", method=method, headers=H, **({"data": data} if isinstance(data, bytes) else {"json": data}))
        assert got.status_code == 200, got.get_json()
        return got.get_json()

    def shelf(name):
        def read(*a, **kw):
            env.asked.append((name, *a))
            if isinstance(env.shelf[name], Exception):
                raise env.shelf[name]
            return [dict(p) for p in env.shelf[name]]
        return read

    monkeypatch.setattr(job, "api", api)
    monkeypatch.setattr(ig, "left", lambda: env.money)
    for name in env.shelf:
        monkeypatch.setattr(ig, name, shelf(name))
    monkeypatch.setattr(place, "look", lambda *a: None)
    monkeypatch.setattr(place, "fetch", lambda url: b"")
    monkeypatch.setattr(place, "small", lambda data, *a, **kw: b"jpg")
    monkeypatch.setattr(social, "deliver", lambda e: True)
    return env


def test_a_run_saves_what_is_ours_and_a_second_adds_nothing(reader):
    reader.shelf["tagged"] = [ig.post(raw(caption="Mueller!")), ig.post(raw("BBBBB2", taggedUsers=[], caption="lunch"))]
    assert job.run(reader.clock.at, None, False) == 0
    [p] = reader.tasks.docs.query(st.SOCIAL_POSTS)
    assert (p["id"], p["stores"]) == ("AAAAA1", ["palmetto"]) and reader.tasks.photos.get("social/AAAAA1.jpg")[0] == b"jpg"
    reader.shelf["tagged"] = [ig.post(raw(caption="Mueller!", videoPlayCount=900))]
    assert job.run(reader.clock.at, None, False) == 0
    assert social.latest(reader.tasks.docs.query(st.SOCIAL_POSTS)[0])["views"] == 900


def test_one_reader_failing_keeps_the_rest_but_is_not_called_a_good_read(reader):
    reader.shelf["tagged"], reader.shelf["stories"] = [ig.post(raw(caption="Mueller!"))], ig.ReadFailed("down")
    assert job.run(reader.clock.at, None, False) == 1
    assert reader.tasks.docs.count(st.SOCIAL_POSTS) == 1 and reader.tasks.docs.get(st.GOAL_STATE, "all.instagram") is None


def test_the_owner_hears_when_reading_stops(reader):
    assert job.run(reader.clock.at, None, False) == 0
    told = lambda: {k: v for k, v in watch.problems(reader.tasks).items() if k.endswith(".instagram")}
    assert not told()
    reader.clock.at += datetime.timedelta(hours=27)
    assert set(told()) == {"palmetto.instagram", "houston.instagram"} and "Tue 7:00 AM" in told()["palmetto.instagram"]


def test_history_is_loaded_without_telling_slack(reader, monkeypatch):
    told = []
    monkeypatch.setattr(social, "deliver", lambda e: not told.append(e))
    reader.shelf["by_link"] = [ig.post(raw(caption="Mueller!"))]
    assert job.run(reader.clock.at, ["https://www.instagram.com/p/AAAAA1/"], False) == 0
    assert reader.tasks.docs.count(st.SOCIAL_POSTS) == 1 and not told and [a[0] for a in reader.asked] == ["by_link"]


def test_adding_by_link(reader):
    add = lambda url, store="palmetto": reader.client.post(f"/internal/stores/{store}/social/links", json={"url": url, "by": "a@x"}, headers=H)
    assert add("https://www.instagram.com/creator/").status_code == 400
    assert add("https://www.instagram.com/p/AAAAA1/").status_code == 400, "nothing came back: private or deleted"
    reader.shelf["by_link"] = [ig.post(raw())]
    assert add("https://www.instagram.com/reel/AAAAA1/?igsh=x").get_json() == {"id": "AAAAA1", "already": False, "stores": ["palmetto"]}
    n = len(reader.asked)
    assert add("https://www.instagram.com/p/AAAAA1/", "houston").get_json() == {"id": "AAAAA1", "already": True, "stores": ["palmetto"]}
    assert len(reader.asked) == n, "a post we have is not paid for again"
    social.set_stores(reader.tasks, "AAAAA1", [], "a@x")
    assert add("https://www.instagram.com/p/AAAAA1/", "houston").get_json()["stores"] == ["houston"]
    reader.shelf["by_link"] = ig.ReadFailed("down")
    assert add("https://www.instagram.com/p/CCCCC3/").status_code == 502
