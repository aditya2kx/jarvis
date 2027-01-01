"""Goals & bonus: who sees what, who may decide, and what stays put. Made-up names."""

import base64
import datetime

import pytest

from cloud.store_tasks import auth, goal_buys as gb, goal_job as job, goal_orders as orders, goal_own as own, goal_shifts as gs, goal_slack as slack, goal_stock as stock, goals as gl, service as svc, store as st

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
    assert g.undo(OWNER, said[0]["batch"], "a2") == 1
    assert shift(g, MAYA, "a1")["state"] == "excused" and "decision" not in shift(g, MAYA, "a2")
    assert g.undo(OWNER, said[0]["batch"]) == 1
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


def test_a_month_before_bonuses_start_is_only_an_example(g, clock):
    g.set_pays_from("2027-02")
    clock.go("2027-03-01")
    assert g.view(OWNER)["pays_from"] == "2027-02" and g.view(OWNER)["starts"] == "2027-01"
    with pytest.raises(svc.Invalid, match="only an example"):
        act(g, OWNER, "award", pct=100)
    with pytest.raises(svc.Invalid, match="only an example"):
        g.send(OWNER, [{"person": "maya", "period": "2027-01"}])
    act(g, OWNER, "excuse", ["a1"])  # looking at it and commenting still work
    for goal_id in ("cover", "events", "maya-tasks"):
        act(g, OWNER, "award", goal=goal_id, period="2027-02", pct=100)
    assert g.send(OWNER, [{"person": "maya", "period": "2027-02"}])[0]["amount"] == 300
    for bad in ("2026-12", "2027-Q1", "soon"):
        with pytest.raises(svc.Invalid):
            g.set_pays_from(bad)


def test_editing_goals_never_changes_a_month_that_is_over(g, clock):
    clock.go("2027-02-10")
    v = g.view(OWNER)
    cover = next(x for x in v["goals"] if x["id"] == "cover")
    rest = [x for x in v["goals"] if x["id"] != "cover"]
    with pytest.raises(svc.Invalid, match="is over"):
        g.save_goals(OWNER, v["version"], [*rest, {**cover, "bonus": 200}])
    split = [*rest, {**cover, "retiredFrom": "2027-02"}, {**cover, "id": "cover-2", "series": "cover", "starts": "2027-02", "bonus": 200}]
    new = g.save_goals(OWNER, v["version"], split)
    assert {"cover@2027-01", "cover@2027-02"} <= set(new["progress"]) and not any(k.startswith("cover-2@") for k in new["progress"])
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


# ── facts ───────────────────────────────────────────────────────────────────

DAY = "2027-01-05"
USUAL = [(540, 1140)] * 7


def month(planned, worked, posted=None):
    sched = gs.schedule([{"date": DAY, "name": n, "ranges": [r]} for n, r in planned])
    punched = gs.punches([{"date": DAY, "name": n, "in": a, "out": b} for n, a, b in worked])
    f = gs.month_facts("austin", [DAY], sched, punched, USUAL, "", {DAY: posted} if posted else None)
    return [(i["title"], i["state"], i.get("lateMinutes")) for i in f["shifts"]["items"]], [i["title"] for i in f["hours"]["items"]]


def test_the_same_person_spelled_two_ways_is_one_person():
    assert month([("Reyes, Jo A", "9:00 AM - 7:00 PM")], [("Jo Reyes", "09:00", "19:00")]) == ([], [])


def test_an_uncovered_shift_is_flagged_and_a_swap_is_not():
    full = [("Reyes, Jo", "9:00 AM - 7:00 PM"), ("Lane, Al", "3:00 PM - 7:00 PM")]
    assert month(full, [("Jo Reyes", "09:00", "19:00")])[0] == [("Al, Tue 3 – 7 PM", "counts", None)]
    assert month(full, [("Jo Reyes", "09:00", "19:00"), ("Kit Moss", "15:00", "19:00")])[0] == [("Kit took Al's shift, Tue 3 – 7 PM", "covered", None)]


def test_late_counts_only_while_short_and_leaving_early_never():
    full = [("Reyes, Jo", "9:00 AM - 7:00 PM"), ("Lane, Al", "3:00 PM - 7:00 PM")]
    assert month(full, [("Jo Reyes", "09:00", "19:00"), ("Al Lane", "16:30", "19:00")])[0] == [("Al started 1 hr 30 min late, Tue 3 – 7 PM", "counts", 90)]
    assert month(full, [("Jo Reyes", "09:00", "19:00"), ("Al Lane", "15:00", "16:00")])[0] == []


def test_a_meeting_does_not_open_the_store_and_square_wins_for_planned_hours():
    full = [("Reyes, Jo", "9:00 AM - 7:00 PM")]
    late = month(full, [("Kit Moss", "09:00", "10:00"), ("Jo Reyes", "13:00", "19:00")])
    assert late[1] == ["Opened around 1 PM instead of 9 AM"]
    assert month(full, [("Jo Reyes", "09:00", "18:50")], (540, 1080))[1] == ["Closed at 6 PM instead of 7 PM"]
    assert month([], [], "closed")[1] == ["Closed all day"]


def test_sold_out_items_are_noted_once_a_day_and_the_menu_setup_is_not():
    at = lambda t, d="05": datetime.datetime.fromisoformat(f"2027-01-{d}T{t}:00-06:00")
    w = stock.update(None, {"bag": "Bag"}, at("08:00"), USUAL[0])
    w = stock.update(w, {"bag": "Bag", "k1": "Kiwi", "k2": "2x Kiwi"}, at("10:00"), USUAL[0])
    w = stock.update(w, {"bag": "Bag"}, at("12:00"), USUAL[0])
    w = stock.update(w, {"bag": "Bag", "k1": "Kiwi"}, at("15:00"), USUAL[0])
    w = stock.update(w, {"bag": "Bag"}, at("09:30", "06"), USUAL[0])
    w = stock.update(w, {"bag": "Bag", "m": "Mango"}, at("21:00", "06"), USUAL[0])
    got = stock.items(w, "austin", "2027-01")
    assert [(i["title"], i["detail"]) for i in got] == [("Kiwi", "Off from 10 AM to 12 PM, and again from 3 PM, back Jan 6 at 9:30 AM")]


def charge(name, amount, store="austin", **kw):
    return {"store": store, "date": DAY, "name": name, "merchant": "", "amount": amount, "pending": False, **kw}


def test_spending_follows_the_delivery_and_adds_up_to_the_charge():
    order = {"vendor": "Amazon", "store": "houston", "total": 33.0, "link": "https://a", "items": [{"title": "Food labels", "qty": 2, "value": 20.0}, {"title": "Coat rack", "value": 10.0}]}
    s = gb.spending([charge("Amazon", 33.0), charge("DoorDash", -500.0), charge("DoorDash", 40.0), charge("DoorDash", 25.0, category="Inventory purchases"), charge("Brothers", 100.0), charge("Rent", 900.0)],
                    [order], {"austin": "Austin", "houston": "Houston"})
    assert [(x["title"], x["value"]) for x in s["austin"]] == [("Brothers produce", 100.0), ("DoorDash", 25.0)]
    line = s["houston"][0]
    assert line["note"] == "Paid with Austin's card, delivered to Houston" and sum(i["value"] for i in line["items"]) == 33.0
    assert [i.get("skip", False) for i in line["items"]] == [False, True]


def test_a_product_choice_is_remembered_in_later_months(g):
    v = g.view(OWNER)
    g.save_goals(OWNER, v["version"], [*v["goals"], goal("stock", ["maya"], "stock", [{"id": "budget", "label": "Budget", "measure": {"kind": "atMost", "target": 4000, "unit": "$"}}])])
    for m in ("2027-01", "2027-02"):
        g.save_facts("austin", "stock", m, {"budget": {"items": [gb.item("austin", m, [{"date": f"{m}-05", "title": "Amazon", "value": 9.0, "items": [{"title": "Lamp", "value": 9.0}]}])]}})
    act(g, OWNER, "sort", ["budget-austin-2027-01"], goal="stock", product="Lamp", inventory=False)
    assert g.view(MAYA)["progress"]["stock@2027-02"]["budget"]["items"][0]["sorted"] == {"Lamp": False}


def test_tasks_late_open_and_measured_elsewhere():
    today = datetime.date(2027, 1, 20)
    t = lambda i, due, **kw: {"id": i, "title": i, "due": due, "owners": ["m1"], "status": "open", "log": [], **kw}
    rows = [t("open-late", "2027-01-10"), t("done", "2027-01-12", status="done", done_by="m1", done_at="2027-01-12T20:00:00-06:00"),
            t("done-late", "2027-01-12", status="done", done_by="m2", done_at="2027-01-15T20:00:00-06:00", owners=["m1", "m2"]),
            t("later", "2027-01-28"), t("Weekly Food Supply Cost Budget", "2027-01-05"), t("other", "2027-01-05", owners=["m2"])]
    f = own.task_facts(rows, {"store": "austin", "member": "m1"}, {"m1": "Maya", "m2": "Priya"}, "2027-01", today)["late"]
    assert [(i["id"], i["state"], i.get("lateDays")) for i in f["items"]] == [("open-late", "counts", 10), ("done-late", "counts", 3), ("later", "planned", None)]
    assert f["by_store"]["austin"]["total"] == 3 and f["items"][1]["detail"] == "Done Jan 15, 3 days late. Shared by Maya and Priya"


def test_reviews_add_to_what_google_showed():
    r = lambda i, at, stars: {"id": i, "source": "google", "seen_at": at, "rating": stars, "comment": "Nice", "reviewer": "A", "url": None}
    rows = [r("old", "2026-12-20T12:00:00-06:00", 5), r("new", "2027-01-10T12:00:00-06:00", 1)]
    f = own.review_facts(rows, "austin", "2027-Q1", {"total": 9, "rating": 5.0, "day": "2026-12-28T12:00:00-06:00"})
    assert (f["count"]["value"], f["rating"]["value"], [i["id"] for i in f["count"]["items"]]) == (10, 4.6, ["new"])
    # Google's times are in UTC: 17:30Z is 11:30 AM here, before the total was read at noon, so it is already in it.
    f = own.review_facts([r("in", "2027-01-10T17:30:00+00:00", 5)], "austin", "2027-Q1", {"total": 9, "rating": 5.0, "day": "2027-01-10T12:00:00-06:00"})
    assert f["count"]["value"] == 9


def test_a_finished_quarter_keeps_the_last_numbers_read_in_it(g, clock):
    g.save_state("austin.google", {"total": 240, "rating": 4.8, "day": "2027-03-31T12:00:00-05:00"})
    clock.go("2027-03-31")
    own.refresh(g)
    g.save_state("austin.google", {"total": 260, "rating": 4.9, "day": "2027-04-05T12:00:00-05:00"})
    clock.go("2027-04-05")
    own.refresh(g)
    value = lambda q: g.docs.get(st.GOAL_FACTS, f"austin.reviews@{q}")["parts"]["count"]["value"]
    assert (value("2027-Q1"), value("2027-Q2")) == (240, 260)


def test_a_late_task_moved_to_a_later_day_no_longer_counts():
    said = [{"act": "count", "by_name": "Adi", "at": "x", "reason": "", "batch": "b"}]
    assert gl._told({"state": "counts"}, said)["state"] == "counts"
    assert gl._told({"state": "planned"}, said) == {"state": "planned"}


def test_a_shift_deleted_after_a_callout_still_counts_and_a_moved_one_does_not():
    row = lambda n, r: {"date": DAY, "name": n, "ranges": [r]}
    was = {DAY: [row("Lane, Al", "3:00 PM - 7:00 PM"), row("Reyes, Jo", "9:00 AM - 3:00 PM")]}
    kept = row("Reyes, Jo", "9:00 AM - 3:00 PM")
    assert [r["name"] for r in job.with_removed([kept], was)] == ["Reyes, Jo", "Lane, Al"]
    assert [r["name"] for r in job.with_removed([kept, row("Moss, Kit", "3:00 PM - 7:00 PM")], was)] == ["Reyes, Jo", "Moss, Kit"]


def test_one_job_never_wipes_what_another_found(g):
    g.save_part("austin", "stock", "2027-01", "stockouts", {"items": [1]})
    g.save_part("austin", "stock", "2027-01", "budget", {"items": [2]})
    assert g.docs.get(st.GOAL_FACTS, "austin.stock@2027-01")["parts"] == {"stockouts": {"items": [1]}, "budget": {"items": [2]}}
    with pytest.raises(svc.Invalid):
        g.save_state("anything", {})


def mail(sender, mime, text, checks="mx.google.com; dkim=pass; dmarc=pass header.from=x"):
    return {"id": "m1", "payload": {"mimeType": mime, "headers": [{"name": "Authentication-Results", "value": checks}, {"name": "From", "value": f"Shop <{sender}>"}],
                                    "body": {"data": base64.urlsafe_b64encode(text.encode()).decode()}}}


AMAZON_TEXT = """Thanks for your order!\r\nArriving Wednesday\r\n\r\nPalmetto - HOUSTON, TX - On behalf of Example LLC\r\n\r\nOrder #\r\n111-1\r\n\r\nView or edit order\r\nhttps://x\r\n
* Honey, 12 oz\r\n  Quantity: 2\r\n  28 USD\r\n\r\nGrand Total:\r\n56.0 USD\r\n\r\nArriving January 4\r\nPalmetto - AUSTIN, TX - On behalf of Example LLC\r\nOrder #\r\n111-2\r\nView or edit order\r\nhttps://x
* Food labels\r\n  Quantity: 1\r\n  20.5 USD\r\n* Cups\r\n  Quantity: 3\r\n  1,000.10 USD\r\nGrand Total:\r\n3,250.75 USD\r\n"""
WEB_HTML = """<style>x{}</style><p>Ship to:</p><p>Example Shop</p><p>1 Main St</p><p>Austin, TX 78700</p><p>Order Number:</p><b>999</b>
<a href="https://www.webstaurantstore.com/myaccount:trackorder/o?n=1&amp;utm_source=x">Track Order</a><td>ITEM</td><td>QTY</td><td>PRICE</td><td>TOTAL</td>
<td>Cashews 25 lb.</td><td>113CARN</td><td>Estimated Delivery: Tue, Dec 29</td><td>2</td><td>$50.00</td><td>$100.00</td><td>Dome Lid - 500/Case</td><td>127DM</td><td>1</td><td>$30.49</td><td>$30.49</td>
<p>Subtotal</p><p>$130.49</p><p>Total</p><p>(USD)</p><p>$140.86</p>"""


def test_orders_are_read_from_both_vendors_and_only_from_them():
    names = {"palmetto": "Austin", "houston": "Houston"}
    got = orders.read([mail(orders.AMAZON, "text/plain", AMAZON_TEXT), mail(orders.WEBSTAURANT, "text/html", WEB_HTML)], names)
    assert [(o["no"], o["store"], o["total"]) for o in got] == [("111-1", "houston", 56.0), ("111-2", "palmetto", 3250.75), ("999", "palmetto", 140.86)]
    assert got[0]["items"] == [{"title": "Honey, 12 oz", "qty": 2, "value": 56.0}]
    assert [i["value"] for i in got[1]["items"]] == [20.5, 3000.3]
    assert [(i["title"], i["qty"], i["value"]) for i in got[2]["items"]] == [("Cashews 25 lb.", 2, 100.0), ("Dome Lid - 500/Case", 1, 30.49)]
    assert got[2]["link"].endswith("?n=1")
    assert orders.read([mail(orders.AMAZON, "text/plain", AMAZON_TEXT, "mx.google.com; dmarc=fail"), mail("someone@example.com", "text/plain", AMAZON_TEXT)], names) == []
    assert len(orders.merge(got, got)) == 3


def test_food_is_never_a_one_off():
    assert gb.one_off("Christmas tree") and not gb.one_off("Whey protein, mixes with a whisk") and not gb.one_off("Shelf life labels")


def wrote(at, user, text):
    return {"at": datetime.datetime.fromisoformat(at).replace(tzinfo=slack.TZ), "user": user, "text": slack.plain(text), "link": f"https://x.slack.com/archives/C1/p{at}"}


CREW = [{"name": "Al Lane", "adp_name": "Lane, Al", "slack_id": "UAL"}, {"name": "Jo Reyes", "adp_name": None, "slack_id": "UJO"}]


@pytest.mark.parametrize("at, user, text, note", [
    ("2027-01-06T05:30", "UAL", "I’m sick, can anyone take my shift this morning?", "Wrote in Slack 3 hr before"),
    ("2027-01-06T08:10", "UAL", "running late, stuck in traffic", "Wrote in Slack 20 min before"),
    ("2027-01-06T09:00", "UAL", "Sorry I can't make it today", "Wrote in Slack after the start"),
    ("2027-01-03T12:00", "UAL", "can someone cover my shift on Wednesday the 6th", "Wrote in Slack 3 days before"),
    ("2027-01-06T01:30", "UAL", "I won't be able to work tomorrow", "Wrote in Slack 7 hr before"),
    ("2027-01-06T05:30", "UJO", "can anyone take my shift this morning?", None),  # someone else
    ("2027-01-06T05:30", "UAL", "can anyone take my shift on Friday?", None),  # another day
    ("2027-01-04T12:00", "UAL", "can I swap my shift Wednesday for Friday?", None),  # two days: unclear
    ("2027-01-06T05:30", "UAL", "I can cover today if anyone needs it", None),  # an offer
    ("2027-01-05T20:00", "UAL", "can anyone take my shift?", None),  # no day, written the day before
])
def test_a_callout_is_linked_only_when_author_wording_and_day_fit(at, user, text, note):
    got = slack.find([{"id": "2027-01-06-al-lane-08:30", "date": "2027-01-06"}], [], [wrote(at, user, text)], CREW, set())
    assert [v["note"] for v in got.values()] == ([note] if note else [])


def test_an_hours_change_is_linked_to_what_a_lead_posted_about_that_day():
    plan = "Holiday plans\n*Thu, Jan 7*\n• *Store hours:* 9:00 AM – 2:00 PM\n*Fri, Jan 8*\n• Al: 8:30 AM – 2:30 PM"
    said = [wrote("2027-01-04T10:00", "UBOSS", plan), wrote("2027-01-06T10:00", "UAL", "are we closed tomorrow?")]
    find = lambda day: slack.find([], [{"id": f"{day}-hours", "date": day}], said, CREW, {"UBOSS"})
    assert find("2027-01-07") == {"2027-01-07-hours": {"links": [said[0]["link"]], "note": "Posted in Slack 3 days before"}}
    assert find("2027-01-08") == {} and find("2027-01-06") == {}


def test_a_thread_adds_a_link_and_never_changes_what_counts(g):
    before = shift(g, MAYA, "a1")
    g.save_state("austin.slack", {"a1": {"links": ["https://x.slack.com/archives/C1/p2"], "note": "Wrote in Slack 3 hr before"}, "h1": {"links": ["https://x"]}})
    after = shift(g, MAYA, "a1")
    assert after == {**before, "links": ["https://x.slack.com/archives/C1/p2"], "detail": "Wrote in Slack 3 hr before"}
    assert "links" not in shift(g, OWNER, "h1", "hou-cover@2027-01")  # the same id at the other store


def test_what_was_matched_by_hand_stays():
    saved = {"2027-01-05-a": {"links": ["hand"], "by_hand": True}, "2027-01-06-b": {"links": ["old"]}, "2026-12-01-c": {"links": ["past"]}}
    assert slack.merge(saved, {"2027-01-05-a": {"links": ["found"]}}, ["2027-01"]) == {"2027-01-05-a": saved["2027-01-05-a"], "2026-12-01-c": saved["2026-12-01-c"]}


def test_slack_being_down_leaves_the_links_known(monkeypatch):
    calls = []
    monkeypatch.setattr(job, "api", lambda *a: calls.append(a) or {})
    monkeypatch.setattr(job.goal_slack, "read", lambda *a: (_ for _ in ()).throw(OSError("down")))
    job.link_slack("palmetto", {"staff": [], "leads": []}, {"2027-01": {"shifts": [], "hours": []}}, False)
    assert calls == []


def test_a_problem_matching_slack_never_fails_the_run(monkeypatch):
    calls = []
    monkeypatch.setattr(job, "api", lambda *a: calls.append(a) or {})
    monkeypatch.setattr(job.goal_slack, "read", lambda *a: [])
    job.link_slack("palmetto", {}, {"2027-01": {"shifts": [], "hours": []}}, False)  # no staff list
    assert calls == []
