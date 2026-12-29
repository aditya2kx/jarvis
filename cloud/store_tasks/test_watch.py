"""The owner hears once when something stops, and once when it is back."""

from __future__ import annotations

import datetime

import pytest

from cloud.store_tasks import reviews, store as st, watch
from cloud.store_tasks.test_store_tasks import INTERNAL, TZ, env  # noqa: F401 — the shared fixture

NOW = datetime.datetime(2027, 1, 5, 14, 0, tzinfo=TZ)
H = {"Authorization": f"Bearer {INTERNAL}"}


def ago(**kw):
    return (NOW - datetime.timedelta(**kw)).isoformat()


@pytest.fixture
def told(env, monkeypatch):
    env.clock.at = NOW
    out = []
    monkeypatch.setattr(watch, "tell", out.append)
    for key in ("google", "stock", "slack"):
        env.tasks.docs.set(st.GOAL_STATE, f"palmetto.{key}", {"at": ago(minutes=10)})
    return out


def test_one_message_when_it_stops_and_one_when_it_is_back(env, told):
    assert watch.check(env.tasks) == {"open": 0, "new": 0, "fixed": 0} and told == []
    env.tasks.docs.set(st.GOAL_STATE, "palmetto.google", {"at": ago(minutes=61)})
    watch.check(env.tasks), watch.check(env.tasks)
    assert len(told) == 1 and "⚠️ Austin: Google reviews have not been read" in told[0]
    env.tasks.docs.set(st.GOAL_STATE, "palmetto.google", {"at": ago(minutes=1)})
    watch.check(env.tasks), watch.check(env.tasks)
    assert len(told) == 2 and "✅ Working again" in told[1]


@pytest.mark.parametrize("where,doc,row,said", [
    (st.GOAL_STATE, "palmetto.stock", {"at": ago(hours=2)}, "sold-out items"),
    (st.GOAL_STATE, "palmetto.slack", {"at": ago(hours=18)}, "since Mon 8:00 PM"),
    (st.GOAL_FACTS, "palmetto.coverage@2027-01", {"read_at": ago(hours=18)}, "shifts and spending"),
    (st.JOBS, "palmetto", {"payroll_reviews": ago(hours=27)}, "payroll has not picked up"),
    (st.REVIEWS, "r1", {"id": "r1", "store": "palmetto", "slack_at": None, "seen_at": ago(hours=1), "tried_at": ago(minutes=31)}, "1 new review could not be posted"),
])
def test_each_thing_that_can_stop(env, told, where, doc, row, said):
    env.tasks.docs.set(where, doc, row)
    assert watch.check(env.tasks)["new"] == 1 and said in told[0]


def test_nights_are_quiet_for_stock_and_a_failed_message_is_sent_next_time(env, told, monkeypatch):
    env.tasks.docs.set(st.GOAL_STATE, "palmetto.stock", {"at": ago(hours=2)})

    def down(text):
        raise OSError("bridge down")

    monkeypatch.setattr(watch, "tell", down)
    monkeypatch.setattr(reviews, "deliver", lambda e: False)
    assert env.client.post("/internal/tick", headers=H).get_json()["alerts"] == "failed"
    assert env.client.get("/internal/ticked", headers=H).get_json() == {"at": None}, "payroll's check must notice"
    monkeypatch.setattr(watch, "tell", told.append)
    assert env.client.post("/internal/tick", headers=H).get_json()["alerts"]["new"] == 1 and len(told) == 1
    assert env.client.get("/internal/ticked", headers=H).get_json()["at"] == NOW.isoformat()
    env.clock.at = NOW.replace(hour=23)
    assert "palmetto.stock" not in watch.problems(env.tasks)
