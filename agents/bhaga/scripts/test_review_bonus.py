"""The staff review bonus: who shares it, a punch filled in later, and what must never change. Made-up names."""

import datetime

import pytest

from agents.bhaga.scripts import review_bonus as rb, store_tasks_check as check

NOW = datetime.datetime(2027, 1, 12, 15, 0, tzinfo=datetime.timezone.utc)
PERIOD = {"start": "2027-01-11", "end": "2027-01-12", "is_open": True}


def review(at="2027-01-11T18:00:00Z", bonus=20, **kw):  # noon in Texas
    return {"id": "r1", "posted_at": at, "rating": 5, "reviewer": "Jane D", "comment": "Great", "url": None, "bonus": bonus, **kw}


def punch(who, start="09:00", end="17:00", day="2027-01-11"):
    return {"employee_name": who, "date": day, "in_time": start, "out_time": end}


def paid(reviews, punches, periods=(PERIOD,)):
    _, rows = rb.work_out(reviews, punches, list(periods), NOW)
    return {r[3]: r[8] for r in rows[1:]}


def test_everyone_clocked_in_shares_it_to_the_cent():
    crew = [punch("Ash, A"), punch("Birch, B"), punch("Cedar, C"), punch("Late, L", "12:01"), punch("Early, E", "06:00", "11:59")]
    assert paid([review()], crew) == {"Ash, A": 6.67, "Birch, B": 6.67, "Cedar, C": 6.66}
    assert paid([review(bonus=0)], crew) == {}


def test_a_missed_punch_filled_in_later_changes_the_split():
    open_punch = punch("Birch, B", end="")
    assert paid([review()], [punch("Ash, A"), open_punch]) == {"Ash, A": 20.0}
    assert paid([review()], [punch("Ash, A"), {**open_punch, "out_time": "17:00"}]) == {"Ash, A": 10.0, "Birch, B": 10.0}


def test_no_one_on_shift_pays_no_one_and_a_day_without_timecards_waits():
    saved, rows = rb.work_out([review(at="2027-01-12T05:00:00Z")], [punch("Ash, A")], [PERIOD], NOW)
    assert saved[0]["shift_assignment_reason"] == "no_one_clocked_in" and len(rows) == 1
    assert rb.work_out([review(at="2027-01-12T18:00:00Z")], [punch("Ash, A")], [PERIOD], NOW)[0] == []


def test_a_period_is_left_alone_after_its_payday():
    profile = {"adp_run": {"pay_periods_anchor_end_date": "2026-12-27", "pay_frequency": "biweekly", "check_date_lag_days": 5},
               "calibration": {"first_data_window": {"start": "2026-11-30"}}}
    ends = lambda day: [p["end"] for p in rb.unpaid_periods(profile, datetime.date.fromisoformat(day), "2027-01-14")]
    assert ends("2027-01-15") == ["2027-01-10", "2027-01-14"] and ends("2027-01-16") == ["2027-01-14"]


@pytest.fixture
def bq(monkeypatch):
    out = {"loaded": [], "sql": [], "punches": [punch("Ash, A")], "reviews": [review()]}
    monkeypatch.setattr(rb.review_source, "fetch", lambda s: out["reviews"])
    monkeypatch.setattr(rb, "read_punches_bq", lambda s: out["punches"])
    monkeypatch.setattr(rb, "resolve_data_window_end", lambda s: "2027-01-12")
    monkeypatch.setattr(rb, "load_rows", lambda t, rows, **kw: out["loaded"].append((t, rows)))
    monkeypatch.setattr(rb, "load_model_rows", lambda t, rows, **kw: out["loaded"].append((t, rows)))
    monkeypatch.setattr(rb, "read_query", lambda q: out["sql"].append(q))
    monkeypatch.setattr(rb, "fq", lambda t: t)
    return out


def test_a_failed_timecard_read_never_wipes_bonuses(bq):
    bq["punches"] = []
    with pytest.raises(RuntimeError):
        rb.refresh("palmetto", now=NOW)
    rb.refresh_quietly("palmetto")  # payroll goes on
    assert bq["loaded"] == [] and bq["sql"] == []


def test_the_open_period_ends_where_the_payroll_page_does_and_a_dropped_bonus_is_removed(bq):
    rb.refresh("palmetto", now=NOW)
    table, rows = bq["loaded"][1]
    assert table == "model_review_bonus_period" and rows[1][1] == "2027-01-12" and rows[1][8] == 20.0
    bq["reviews"] = [review(bonus=0)]  # the customer lowered the stars
    rb.refresh("palmetto", now=NOW)
    assert any("DELETE" in q and "2027-01-11" in q for q in bq["sql"])


def test_store_tasks_down_is_said_once_and_so_is_its_return(monkeypatch):
    state, sent = {}, []
    monkeypatch.setenv("STORE_TASKS_API_URL", "https://tasks.example")
    at = lambda minutes: (NOW - datetime.timedelta(minutes=minutes)).isoformat()
    monkeypatch.setattr(check, "get_notify_state", lambda k: state.get(k, []))
    monkeypatch.setattr(check, "set_notify_state", lambda k, v: state.__setitem__(k, v))
    monkeypatch.setattr(check, "_safe_send", lambda text: sent.append(text) or {"ok": True})
    monkeypatch.setattr(check.time, "sleep", lambda s: None)
    for tick in (lambda: at(5), lambda: at(50), lambda: at(110), lambda: 1 / 0, lambda: at(3), lambda: at(3)):
        monkeypatch.setattr(check, "last_tick", tick)
        check.check(NOW)
    assert len(sent) == 2 and "not working" in sent[0] and "working again" in sent[1]
