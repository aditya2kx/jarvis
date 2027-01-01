"""Reading Instagram: whose numbers, whose story, which store, how often, and what a failure leaves behind."""

from __future__ import annotations

import datetime
import json
import pathlib

import pytest

from cloud.store_tasks import instagram as ig, instagram_job as job, instagram_place as place, instagram_visits as vis, model, social, store as st, watch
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
    env.shelf, env.asked, env.money = {"tagged": [], "own": [], "stories": [], "by_link": [], "their_stories": [], "their_posts": []}, [], (3.0, 20.0, 5.0)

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
    env.visits = []
    monkeypatch.setattr(vis, "read", lambda *a: env.visits)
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


def said(text, at="2027-01-04T09:30:00-06:00"):
    return {"at": datetime.datetime.fromisoformat(at), "raw": text}


def test_visits_are_read_from_free_wording_and_never_made_up():
    houston = next(s for s in STORES if s["id"] == "houston")
    messages = [said("lunch is here <@U0CN59HG31S>"), said("JAN 5 at 2pm / Sam <https://www.instagram.com/sam.k/?hl=en|x>"), said("@maker comes at noon, 100% comp")]
    asked = []

    def ask(parts, shape):
        asked.append(parts[0]["text"])
        return [{"message": 0, "handle": "sam.k", "day": "2027-01-05"}, {"message": 1, "handle": "@Maker", "day": "soon"},
                {"message": 1, "handle": "someone.else", "day": "2027-01-04"}, {"message": 0, "handle": "sam", "day": "2027-01-05"},
                {"message": 7, "handle": "maker", "day": "2027-01-04"}]
    got = vis.named(messages, houston, ask)
    assert [(v["handle"], v["store"], v["day"].isoformat()) for v in got] == [("sam.k", "houston", "2027-01-05"), ("maker", "houston", "2027-01-04")]
    assert "lunch" not in asked[0], "only messages with a handle leave Slack"
    assert vis.named(messages[:1], houston, ask) == [] and len(asked) == 1


def visit(handle="maker", day="2027-01-04", store="houston"):
    return {"handle": handle, "store": store, "store_name": "Houston", "day": datetime.date.fromisoformat(day)}


def story(code, by="maker", at="2027-01-04T18:00:00+00:00", shared=False, tags=True):
    raw = {"code": code, "taken_at": datetime.datetime.fromisoformat(at).timestamp(), "creator_username": "palmettosuperfoods" if shared else by,
           "story_permalink": f"https://www.instagram.com/stories/{'palmettosuperfoods' if shared else by}/{code}/",
           "reel_mentions": [{"user": {"username": "palmettosuperfoods"}}] if tags else []}
    return ig.story({**raw, **({"reshared_story_media_author": {"username": by}} if shared else {})})


def test_a_visit_settles_a_post_that_names_no_store():
    post = ig.post(raw(ownerUsername="maker"))
    got = place.decide(post, STORES, seen(), visit())
    assert got == {"stores": ["houston"], "why": "Marketing said this creator would visit Houston on Jan 4", "check": None}
    assert place.decide({**post, "caption": "Mueller!"}, STORES, seen(), visit())["stores"] == ["palmetto"], "the post itself wins"
    assert place.decide(post, STORES, seen("other", "certain"), visit())["check"]
    assert vis.behind({**post, "at": "2027-01-03T12:00:00-06:00"}, [visit()]) is None, "before the visit"
    assert vis.behind(post, [visit(), visit(day="2027-01-05", store="palmetto")])["store"] == "palmetto"


def test_a_story_and_our_sharing_of_it_count_once():
    mine, ours = story("A"), story("B", shared=True, at="2027-01-04T18:05:00+00:00")
    assert (mine["by"], ours["by"], mine["own"]) == ("maker", "maker", False)
    ids = lambda new, known=(): [s["id"] for s in ig.once(new, list(known))]
    assert ids([ours, mine]) == ["s-A"] and ids([ours], [mine]) == [] and ids([mine], [ours]) == []
    second = story("C", at="2027-01-04T19:00:00+00:00")
    assert ids([mine, second, ours]) == ["s-A", "s-C"], "one sharing hides one story"
    assert ids([story("D", tags=False), ours]) == ["s-D", "s-B"], "we can't share a story that does not tag us"


def test_an_announced_creator_is_looked_up_and_only_our_food_is_kept(reader, monkeypatch):
    reader.visits = [visit(), visit("late", "2027-01-05")]
    reader.shelf["their_stories"] = [story("A", tags=False), story("B", tags=False), story("C", "stranger")]
    monkeypatch.setattr(place, "look", lambda p, *a: {**seen(), "palmetto_shown": p["id"] == "s-A"})
    assert job.run(reader.clock.at, None, False) == 0
    assert ("their_stories", ["maker"]) in reader.asked and ("their_posts", ["maker"], "4 days") in reader.asked
    [p] = reader.tasks.docs.query(st.SOCIAL_POSTS)
    assert (p["id"], p["stores"], "houston" in p["slack"]) == ("s-A", ["houston"], True)


def test_creators_are_not_looked_up_without_money_and_slack_trouble_stops_nothing(reader, monkeypatch):
    reader.visits, reader.money = [visit()], (0.4, 20.0, 5.0)
    assert job.run(reader.clock.at, None, False) == 0 and not [a for a in reader.asked if a[0] == "their_stories"]
    monkeypatch.setattr(vis, "read", lambda *a: (_ for _ in ()).throw(OSError("down")))
    reader.shelf["tagged"] = [ig.post(raw(caption="Mueller!"))]
    assert job.run(reader.clock.at, None, False) == 1
    assert reader.tasks.docs.count(st.SOCIAL_POSTS) == 1 and reader.tasks.docs.get(st.GOAL_STATE, "all.instagram")


def test_a_creator_is_looked_up_until_both_a_story_and_a_post_are_found(env):
    rules = social.lookup(env.tasks)["stores"] | {"houston": dict(social.LOOKUP)}
    day = lambda n: datetime.date(2027, 1, 4) + datetime.timedelta(days=n)
    on = lambda kind, known=(), last=40: [n for n in range(last) if vis.due([visit()], list(known), rules, day(n), kind)]
    assert on("stories") == list(range(1, 22)) and on("posts") == [1, 4, 7, 10, 13, 16, 19, 21]
    found = {"by": "maker", "type": "story", "at": "2027-01-04T18:00:00+00:00", "stores": ["houston"], "check": None}
    assert on("stories", [found]) == [] and on("posts", [found]), "the other kind is still looked for"
    assert on("stories", [{**found, "at": "2027-01-02T18:00:00+00:00"}]), "from before the visit"
    assert on("stories", [{**found, "stores": []}]), "not about us"
    both = [visit("old", "2027-01-02"), visit("new", "2027-01-05")]
    assert vis.due(both, [], rules, day(3), "stories") == ["new", "old"]


def test_wordings_marketing_has_not_used_yet():
    """``answer`` is what the model really gave for these made-up messages on 2026-12-31."""
    messages = [said("heads up team! @bowl.hunter swinging thru tmrw around lunch, comp whatever she wants", "2027-01-04T10:00:00-06:00"),
                said("Two influencers this Saturday: foodie_jo (<https://instagram.com/foodie_jo>) 11am & @eats.with.max 1pm", "2027-01-04T11:00:00-06:00"),
                said("that girl from ig came in just now, @sunny_sips, got a smoothie", "2027-01-05T15:00:00-06:00"),
                said("follow our friends @wholefoods they reposted us lol", "2027-01-05T16:00:00-06:00"),
                said("@team please update your slack picture by friday", "2027-01-05T17:00:00-06:00"),
                said("@late.larry cancelled, not coming anymore", "2027-01-06T09:00:00-06:00")]
    answer = [{"message": 0, "handle": "bowl.hunter", "day": "2027-01-05"}, {"message": 1, "handle": "foodie_jo", "day": "2027-01-09"},
              {"message": 1, "handle": "eats.with.max", "day": "2027-01-09"}, {"message": 2, "handle": "sunny_sips", "day": "2027-01-05"}]
    got = vis.named(messages, STORES[0], lambda parts, shape: answer)
    assert [(v["handle"], v["day"].isoformat()) for v in got] == [(a["handle"], a["day"]) for a in answer]


def test_running_short_is_recorded_for_the_alert(reader):
    def money(left, days=20.0, hour=7):
        reader.money, reader.asked[:] = (left, days, 5.0), []
        assert job.run(reader.clock.at.replace(hour=hour), None, False) == 0
        return (reader.tasks.docs.get(st.GOAL_STATE, "all.money") or {}).get("value")

    reader.visits = [visit()]
    assert money(0.6) == {"until": None} and ("their_stories", ["maker"]) in reader.asked, "88% used: creators are still looked up"
    short = money(0.5)
    assert short["until"].startswith("2027-01-25") and short["left"] == 0.5
    assert short["buy"] == 1.1, "20 days of regular checks, 1.30, and the creator's 26 pages to come, 0.26, less the 0.50 left"
    assert money(4.0, hour=19) == short, "only the morning check decides"
    assert money(0.5, days=3.0) == {"until": None}, "90% used, but it lasts until the month starts again"
    assert money(0.5) and money(4.0) == {"until": None}


def test_what_is_left_is_read_from_apifys_own_answer(monkeypatch):
    """What ``users/me/limits`` really gave on 2027-01-01, without the parts not used."""
    monkeypatch.setattr(ig, "call", lambda path: {"data": {
        "monthlyUsageCycle": {"startAt": "2026-12-30T00:00:00.000Z", "endAt": "2099-01-29T23:59:59.999Z"},
        "limits": {"maxMonthlyUsageUsd": 5}, "current": {"monthlyUsageUsd": 2.6419343081661677}}})
    money, days, month = ig.left()
    assert (round(money, 2), month) == (2.36, 5) and days > 0


def test_what_to_buy_is_just_enough():
    assert job.to_buy(0.5, 5, []) == 0
    assert job.to_buy(0.5, 9, []) == 1.0, "Apify's least"
    assert job.to_buy(0.5, 10, [20] * 10) == 2.2
    assert job.to_buy(0.1, 28, [10] * 28) == 2.4, "no more than a token can use in its 14 days"
