"""Tasks API: access rules, daily lists, ticks, counts, alerts, history, shared shifts."""

from __future__ import annotations

import dataclasses
import datetime
import hashlib
import hmac
import io
import json
import urllib.parse
import pathlib

import pytest
from PIL import Image

from skills.google_signin import identity

from agents.bhaga.scripts.ingest_inventory import rows_from_task
from cloud.store_tasks import admin, app as app_mod
from cloud.store_tasks import auth, events as ev, model, service as svc
from cloud.store_tasks import notify, shared_sync, slack_people, store as st, summaries, tracker as tr

TZ = datetime.timezone(datetime.timedelta(hours=-6))
INTERNAL = "internal-token-for-tests-0123456789"
IPAD = "ipad@store.example"
OWNER = "owner@store.example"
FIELD = "f-acai"


def _give(env, tid, who=None, headers=None):
    """Assign a person before a tick (API refuses Start/Done without one)."""
    env.client.post("/v1/assign", json={"task_ids": [tid], "assignee_id": who or env.crew["id"]},
                    headers=headers or env.crew_h)


class Clock:
    def __init__(self):
        self.at = datetime.datetime(2026, 11, 19, 9, 0, tzinfo=TZ)  # a Thursday

    def __call__(self):
        return self.at


@pytest.fixture
def env(monkeypatch, tmp_path):
    monkeypatch.setenv("STORE_TASKS_SIGNING_KEY", "k" * 40)
    monkeypatch.setenv("STORE_TASKS_INTERNAL_TOKEN", INTERNAL)
    clock = Clock()
    tasks = svc.Tasks(st.MemoryStore(), st.DirPhotoStore(str(tmp_path)), ev.Events(topic=""), clock)
    cfg = json.loads((pathlib.Path(__file__).parent / "stores" / "palmetto.json").read_text())
    cfg.update(cutover_date="2026-11-19", count_items=[{"id": FIELD, "name": "Açaí", "kind": "text"}])
    tasks.put_store(model.StoreConfig.from_dict(cfg))
    for data in (
        {"id": "t1", "shift": "opening", "title": "Unlock", "order": 1},
        {"id": "t2", "shift": "opening", "title": "Deep Clean", "order": 2},
        {"id": "t3", "shift": "opening", "title": "Thu: blender", "order": 1, "parent_id": "t2",
         "weekdays": [3], "needs_photo": True},
        {"id": "t4", "shift": "opening", "title": "Fri: shelf", "order": 2, "parent_id": "t2", "weekdays": [4]},
        {"id": "t5", "shift": "closing", "title": "Mop", "order": 1},
    ):
        tasks.save_template("palmetto", data, "test")
    crew = tasks.save_staff("palmetto", {"name": "Dolce Johnson"}, "test")
    boss = tasks.save_staff("palmetto", {"name": "Lee Manager", "role": "manager"}, "test")
    tasks.set_pin("palmetto", crew["id"], "1234")
    tasks.set_pin("palmetto", boss["id"], "123456")
    tasks.save_account("palmetto", {"email": IPAD, "label": "Front iPad"}, "test")
    tasks.save_account("palmetto", {"email": OWNER, "staff_id": boss["id"]}, "test")
    grants = []

    def signed_in(headers):
        if not headers.get("X-Test-Google"):
            raise identity.NotSignedIn("no Google sign-in on this request")
        return headers["X-Test-Google"]

    fake_access = type("Access", (), {"set": lambda self, email, allowed: grants.append((email, allowed)) or "granted"})()
    client = app_mod.create_app(tasks, signed_in=signed_in, signin_access=fake_access).test_client()
    ipad = {"X-Test-Google": IPAD}

    def sign_in(staff, pin):
        r = client.post("/v1/sessions", json={"staff_id": staff["id"], "pin": pin}, headers=ipad)
        return {**ipad, "X-Staff-Session": r.get_json()["session"]}

    return type("Env", (), dict(tasks=tasks, client=client, clock=clock, ipad=ipad, crew=crew, boss=boss,
                                grants=grants, crew_h=sign_in(crew, "1234"), boss_h=sign_in(boss, "123456")))


def test_access_needs_an_allowed_google_account_then_a_session_then_a_role(env):
    c = env.client
    assert c.get("/v1/bootstrap").status_code == 401  # no Google sign-in
    assert c.get("/v1/bootstrap", headers={"X-Test-Google": "stranger@gmail.com"}).status_code == 403
    assert c.get("/v1/days/2026-11-19", headers=env.ipad).status_code == 401  # shared account, no PIN yet
    assert c.get("/v1/templates", headers=env.crew_h).status_code == 403
    assert c.get("/v1/templates", headers=env.boss_h).status_code == 200
    assert c.post("/internal/tick").status_code == 401
    forged = {**env.crew_h, "X-Staff-Session": env.crew_h["X-Staff-Session"][:-2] + "xx"}
    assert c.get("/v1/days/2026-11-19", headers=forged).status_code == 401
    # A session made on one Google account is useless on another.
    assert c.get("/v1/days/2026-11-19", headers={**env.crew_h, "X-Test-Google": OWNER}).status_code == 401


def test_google_sign_in_hop_hands_the_one_link_a_device_token(env, monkeypatch):
    monkeypatch.setenv("STORE_TASKS_HOME_URL", "https://tasks.example/")
    c = env.client
    r = c.get("/v1/handoff", headers={"X-Test-Google": OWNER})
    assert r.status_code == 302 and r.location.startswith("https://tasks.example/#signin=")
    token = r.location.split("#signin=")[1]
    boot = c.get("/v1/bootstrap", headers={"X-Shop-Device": token}).get_json()
    assert boot["account"]["email"] == OWNER and not boot["account"]["shop"]
    assert boot["own"]["staff"]["id"] == env.boss["id"]  # a person's own account: no PIN
    assert boot["device"]  # renewed on every bootstrap
    h = {"X-Shop-Device": token, "X-Staff-Session": boot["own"]["session"]}
    assert c.get("/v1/templates", headers=h).status_code == 200
    # A shared account signed in through the hop still needs a PIN.
    ipad = c.get("/v1/handoff", headers=env.ipad).location.split("#signin=")[1]
    assert c.get("/v1/bootstrap", headers={"X-Shop-Device": ipad}).get_json()["own"] is None
    # Not on the list, or not signed in: back to the link with the reason, never a token.
    r = c.get("/v1/handoff", headers={"X-Test-Google": "stranger@gmail.com"})
    assert "#signin_error=" in r.location and "#signin=" not in r.location
    assert "#signin_error=" in c.get("/v1/handoff").location
    # Removing the account stops its token at the next call.
    env.tasks.remove_account("palmetto", OWNER)
    assert c.get("/v1/bootstrap", headers={"X-Shop-Device": token}).status_code == 403


def test_own_google_account_signs_a_person_in_without_a_pin(env):
    boot = env.client.get("/v1/bootstrap", headers={"X-Test-Google": OWNER}).get_json()
    assert boot["own"]["staff"]["id"] == env.boss["id"]
    h = {"X-Test-Google": OWNER, "X-Staff-Session": boot["own"]["session"]}
    assert env.client.get("/v1/templates", headers=h).status_code == 200
    assert env.client.get("/v1/bootstrap", headers=env.ipad).get_json()["own"] is None


def test_manager_adds_and_removes_google_accounts(env):
    c = env.client
    assert c.post("/v1/accounts", json={"email": "New@Gmail.com"}, headers=env.crew_h).status_code == 403
    assert c.post("/v1/accounts", json={"email": "New@Gmail.com", "label": "Back iPad"}, headers=env.boss_h).status_code == 200
    assert env.grants == [("new@gmail.com", True)]
    assert c.get("/v1/bootstrap", headers={"X-Test-Google": "new@gmail.com"}).status_code == 200
    assert c.delete(f"/v1/accounts/{IPAD}", headers=env.boss_h).status_code == 400  # the one in use
    assert c.delete("/v1/accounts/new@gmail.com", headers=env.boss_h).status_code == 200
    assert env.grants[-1] == ("new@gmail.com", False)
    assert c.get("/v1/bootstrap", headers={"X-Test-Google": "new@gmail.com"}).status_code == 403


def test_bootstrap_never_leaks_pin_material(env):
    body = env.client.get("/v1/bootstrap", headers=env.ipad).get_data(as_text=True)
    assert "pin_hash" not in body and "pin_salt" not in body and "Dolce Johnson" in body


def test_wrong_pin_locks_after_five_misses(env):
    h = env.ipad
    for _ in range(auth.MAX_PIN_MISSES):
        assert env.client.post("/v1/sessions", json={"staff_id": env.crew["id"], "pin": "0000"},
                               headers=h).status_code == 403
    assert env.client.post("/v1/sessions", json={"staff_id": env.crew["id"], "pin": "1234"},
                           headers=h).status_code == 429
    env.clock.at += datetime.timedelta(seconds=auth.LOCK_SECONDS + 1)
    assert env.client.post("/v1/sessions", json={"staff_id": env.crew["id"], "pin": "1234"},
                           headers=h).status_code == 200


def test_shop_device_signs_in_with_the_store_code_and_ticks_for_the_assignee(env):
    c = env.client
    assert c.put("/v1/shop-code", json={"code": "482913"}, headers=env.crew_h).status_code == 403
    assert c.put("/v1/shop-code", json={"code": "4829"}, headers=env.boss_h).status_code == 400
    saved = c.put("/v1/shop-code", json={"code": "482913"}, headers=env.boss_h).get_json()
    assert saved["set"] is True and saved["code"] == "482913" and saved["needs_rotate"] is False
    assert c.get("/v1/shop-code", headers=env.boss_h).get_json()["code"] == "482913"
    assert c.get("/v1/shop-code", headers=env.crew_h).status_code == 403
    assert c.post("/v1/shop/enroll", json={"code": "000000"}).status_code == 403
    device = c.post("/v1/shop/enroll", json={"code": "482913"}).get_json()["device"]
    shop = {"X-Shop-Device": device}
    boot = c.get("/v1/bootstrap", headers=shop).get_json()  # no Google account at all
    assert boot["account"]["shop"] is True and boot["own"]["staff"]["id"] == auth.SHOP and boot["device"]
    h = {**shop, "X-Staff-Session": boot["own"]["session"]}
    assert c.get("/v1/templates", headers=h).status_code == 403
    # The shop ticks, photographs and comments; adding tasks waits for a manager.
    assert c.post("/v1/tasks", json={"title": "Extra", "date": "2026-11-19"}, headers=h).status_code == 403
    tid = "palmetto_2026-11-19_t1"
    c.get("/v1/days/2026-11-19", headers=h)
    c.post("/v1/assign", json={"task_ids": [tid], "assignee_id": env.crew["id"]}, headers=h)
    done = c.post(f"/v1/tasks/{tid}/complete", json={}, headers=h).get_json()
    assert done["completed_by"] == env.crew["id"] and done["ticked_by"] == auth.SHOP
    assert c.post(f"/v1/tasks/{tid}/reopen", headers=h).get_json()["status"] == "open"
    # Only managers sign in on the shop device; crew just use it.
    assert c.post("/v1/sessions", json={"staff_id": env.crew["id"], "pin": "1234"}, headers=shop).status_code == 403
    boss = c.post("/v1/sessions", json={"staff_id": env.boss["id"], "pin": "123456"}, headers=shop).get_json()
    boss_on_shop = {**shop, "X-Staff-Session": boss["session"]}
    assert c.get("/v1/templates", headers=boss_on_shop).status_code == 200
    assert c.post("/v1/tasks", json={"title": "Extra", "date": "2026-11-19"}, headers=boss_on_shop).status_code == 200
    # The shop session is no Google session and no staff session is a device token.
    assert c.get("/v1/bootstrap", headers={"X-Shop-Device": env.crew_h["X-Staff-Session"]}).status_code == 401
    assert c.get("/v1/days/2026-11-19", headers={**env.ipad, "X-Staff-Session": device}).status_code == 401
    # A new code signs old devices out.
    c.put("/v1/shop-code", json={"code": "771204"}, headers=env.boss_h)
    assert c.get("/v1/bootstrap", headers=shop).status_code == 401
    # Changing the code while signed in as shop renews this device so it keeps working.
    shop2 = {"X-Shop-Device": c.post("/v1/shop/enroll", json={"code": "771204"}).get_json()["device"]}
    boss2 = c.post("/v1/sessions", json={"staff_id": env.boss["id"], "pin": "123456"}, headers=shop2).get_json()
    renewed = c.put("/v1/shop-code", json={"code": "880011"},
                    headers={**shop2, "X-Staff-Session": boss2["session"]}).get_json()
    assert renewed["code"] == "880011" and renewed["device"]
    assert c.get("/v1/bootstrap", headers={"X-Shop-Device": renewed["device"]}).status_code == 200
    assert c.get("/v1/bootstrap", headers=shop2).status_code == 401


def test_wrong_shop_codes_pause_shop_sign_in(env):
    env.tasks.set_shop_code("palmetto", "482913", "test")
    assert env.client.post("/v1/shop/enroll", json={"code": "111111"}).status_code == 403
    env.clock.at += datetime.timedelta(seconds=auth.CODE_LOCK_SECONDS + 1)  # an old miss no longer counts
    for _ in range(auth.MAX_CODE_MISSES):
        assert env.client.post("/v1/shop/enroll", json={"code": "111111"}).status_code == 403
    assert env.client.post("/v1/shop/enroll", json={"code": "482913"}).status_code == 429
    env.clock.at += datetime.timedelta(seconds=auth.CODE_LOCK_SECONDS + 1)
    assert env.client.post("/v1/shop/enroll", json={"code": "482913"}).status_code == 200


def test_managers_see_and_issue_shop_codes_across_stores(env):
    """Plaintext codes for every managed store; omit code to issue; legacy hash-only needs rotate."""
    hou_boss = _second_store(env)
    c = env.client
    # Own Google account (not the shared iPad): lists every store the person manages.
    aus_boot = c.get("/v1/bootstrap", headers={"X-Test-Google": OWNER}).get_json()
    aus = {"X-Test-Google": OWNER, "X-Staff-Session": aus_boot["own"]["session"]}
    listed = c.get("/v1/shop-codes", headers=aus).get_json()
    by_id = {r["store"]: r for r in listed["stores"]}
    assert set(by_id) == {"palmetto", "houston"}
    assert by_id["palmetto"]["set"] is False and by_id["houston"]["code"] is None

    issued = c.put("/v1/shop-codes/houston", json={}, headers=aus).get_json()
    assert issued["set"] and auth.valid_shop_code(issued["code"]) and issued["needs_rotate"] is False
    assert c.post("/v1/shop/enroll", json={"code": issued["code"]}).status_code == 200

    # Austin legacy: hash only → needs_rotate until a new code is issued.
    h = auth.hash_pin("111222")
    env.tasks.docs.set(st.SHOP_CODES, "palmetto", {
        "id": "palmetto", "code_hash": h["pin_hash"], "code_salt": h["pin_salt"], "gen": "old",
        "updated_at": "2026-11-01T00:00:00+00:00", "updated_by": "legacy"})
    legacy = c.get("/v1/shop-codes", headers=aus).get_json()["stores"]
    aus_row = next(r for r in legacy if r["store"] == "palmetto")
    assert aus_row["set"] and aus_row["code"] is None and aus_row["needs_rotate"] is True
    rotated = c.put("/v1/shop-code", json={}, headers=aus).get_json()
    assert rotated["code"] != "111222" and rotated["needs_rotate"] is False
    assert c.post("/v1/shop/enroll", json={"code": "111222"}).status_code == 403
    assert c.post("/v1/shop/enroll", json={"code": rotated["code"]}).status_code == 200
    hist = env.tasks.docs.query(st.SHOP_CODE_HISTORY, store="palmetto")
    assert len(hist) == 1 and hist[0]["code_hash"] == h["pin_hash"]

    assert c.get("/v1/shop-codes", headers=env.crew_h).status_code == 403
    # Shared-iPad manager session still sees the current store's code.
    shared = c.get("/v1/shop-codes", headers=env.boss_h).get_json()["stores"]
    assert [r["store"] for r in shared] == ["palmetto"] and shared[0]["code"] == rotated["code"]
    # From a Houston session, a manager who also owns Austin can still rotate Austin.
    hou_session = c.get("/v1/bootstrap", headers={"X-Test-Google": OWNER, "X-Store": "houston"}).get_json()["own"]["session"]
    hou = {"X-Test-Google": OWNER, "X-Store": "houston", "X-Staff-Session": hou_session}
    assert hou_boss["role"] == "manager"
    assert c.put("/v1/shop-codes/palmetto", json={"code": "333444"}, headers=hou).get_json()["code"] == "333444"


def test_day_is_generated_once_with_only_todays_deep_clean(env):
    day = env.client.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()
    assert sorted(t["title"] for t in day["tasks"]) == ["Deep Clean", "Mop", "Thu: blender", "Unlock"]
    again = env.client.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()
    assert [t["id"] for t in again["tasks"]] == [t["id"] for t in day["tasks"]]
    assert env.tasks.docs.count(st.TASKS, store="palmetto", date="2026-11-19") == 4


def test_tick_records_who_and_is_idempotent_and_undo_is_limited(env):
    tid = "palmetto_2026-11-19_t1"
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    assert env.client.post(f"/v1/tasks/{tid}/complete", json={}, headers=env.crew_h).status_code == 400
    _give(env, tid)
    first = env.client.post(f"/v1/tasks/{tid}/complete", json={"note": "ok"}, headers=env.crew_h).get_json()
    env.clock.at += datetime.timedelta(minutes=5)
    second = env.client.post(f"/v1/tasks/{tid}/complete", json={}, headers=env.boss_h).get_json()
    assert first["completed_by"] == env.crew["id"] == second["completed_by"]
    assert first["completed_at"] == second["completed_at"]
    assert [e["type"] for e in env.tasks.events.sent] == [ev.TASK_COMPLETED]
    other = env.tasks.save_staff("palmetto", {"name": "Other Person"}, "test")
    assert env.tasks.reopen("palmetto", tid, {"sid": env.crew["id"], "role": "crew"})["status"] == model.OPEN
    env.tasks.complete("palmetto", tid, {"sid": env.crew["id"], "role": "crew"})
    with pytest.raises(auth.AuthError):
        env.tasks.reopen("palmetto", tid, {"sid": other["id"], "role": "crew"})


def test_photo_task_needs_a_photo_whoever_ticks_it(env):
    tid = "palmetto_2026-11-19_t3"
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    _give(env, tid)
    assert env.client.post(f"/v1/tasks/{tid}/complete", json={}, headers=env.crew_h).status_code == 400
    assert env.client.post(f"/v1/tasks/{tid}/complete", json={}, headers=env.boss_h).status_code == 400
    up = env.client.post(f"/v1/tasks/{tid}/photo", headers=env.crew_h,
                         data={"photo": (io.BytesIO(b"\xff\xd8jpeg"), "a.jpg", "image/jpeg")})
    path = up.get_json()["photos"][0]["path"]
    assert env.client.get(f"/v1/photos/{path}", headers=env.crew_h).data == b"\xff\xd8jpeg"
    assert env.client.get("/v1/photos/houston/x", headers=env.crew_h).status_code == 404
    assert env.client.post(f"/v1/tasks/{tid}/complete", json={}, headers=env.crew_h).status_code == 200


JPEG = b"\xff\xd8jpeg"


def _upload(env, url, headers):
    return env.client.post(url, headers=headers, data={"photo": (io.BytesIO(JPEG), "a.jpg", "image/jpeg")})


def test_feedback_keeps_where_they_were_and_what_they_did_and_tells_the_operator(env, monkeypatch):
    sent = []
    monkeypatch.setenv("SLACK_BOT_TOKEN", "xoxb-test")
    monkeypatch.setenv("STORE_TASKS_FEEDBACK_SLACK_USER", "U1")
    monkeypatch.setattr(notify, "_slack", lambda token, method, payload: sent.append((method, payload)) or {"channel": {"id": "D1"}})
    c = env.client
    context = {"screen": "Day", "date": "2026-11-19", "shift": "closing", "task": "Mop", "task_id": "x", "online": True}
    events = [{"at": f"t{i}", "kind": "api", "what": "x" * 200} for i in range(150)]
    r = c.post("/v1/feedback", json={"kind": "problem", "text": "Tick did nothing", "context": context, "events": events},
               headers=env.crew_h)
    fid = r.get_json()["id"]
    assert c.post("/v1/feedback", json={"text": "  "}, headers=env.crew_h).status_code == 400
    photo = (io.BytesIO(JPEG), "shot.jpg", "image/jpeg")
    c.post("/v1/feedback", data={"data": json.dumps({"kind": "idea", "text": ""}), "photo": photo},
           headers=env.crew_h, content_type="multipart/form-data")

    assert c.get("/v1/feedback", headers=env.crew_h).status_code == 403
    listed = c.get("/v1/feedback", headers=env.boss_h).get_json()["feedback"]
    assert sorted(f["kind"] for f in listed) == ["idea", "problem"]
    first = next(f for f in listed if f["id"] == fid)
    assert first["staff_name"] == "Dolce Johnson" and first["context"]["task"] == "Mop"
    assert 0 < len(first["events"]) <= svc.MAX_FEEDBACK_EVENTS and first["events"][-1]["at"] == "t149"
    assert next(f for f in listed if f["kind"] == "idea")["photos"]
    assert c.post(f"/v1/feedback/{fid}/done", json={}, headers=env.boss_h).get_json()["status"] == "done"

    posts = [p for m, p in sent if m == "chat.postMessage"]
    assert len(posts) == 2 and posts[0]["channel"] == "D1"
    assert "Tick did nothing" in posts[0]["text"] and "Closing list" in posts[0]["text"] and fid in posts[0]["text"]


def test_a_manager_puts_a_shift_in_the_order_it_is_done(env):
    c, h = env.client, env.boss_h
    assert c.post("/v1/templates/order", json={"shift": "opening", "ids": ["t2"]}, headers=env.crew_h).status_code == 403
    assert c.post("/v1/templates/order", json={"shift": "opening", "ids": ["t5"]}, headers=h).status_code == 400
    assert c.post("/v1/templates/order", json={"shift": "opening", "ids": ["t2"]}, headers=h).get_json() == {"changed": 2}
    assert c.post("/v1/templates/order", json={"shift": "opening", "ids": ["t2"]}, headers=h).get_json() == {"changed": 0}
    top = [t["title"] for t in c.get("/v1/days/2026-11-19", headers=h).get_json()["tasks"]
           if t["shift"] == "opening" and not t["parent_id"]]
    assert top == ["Deep Clean", "Unlock"]
    assert len(env.tasks.docs.query(st.TEMPLATE_HISTORY, template_id="t1")) == 1  # the old order is kept

    # A history day shows its stored tasks in today's order; the stored copy is untouched.
    base = {"store": "palmetto", "date": "2026-11-18", "shift": "opening", "source": "imported", "status": "open",
            "parent_id": None}
    env.tasks.docs.set(st.TASKS, "old_u", {**base, "id": "old_u", "title": "Unlock", "template_id": "t1", "order": 1.0})
    env.tasks.docs.set(st.TASKS, "old_d", {**base, "id": "old_d", "title": "Deep Clean", "template_id": "t2", "order": 2.0})
    shown = [t["id"] for t in c.get("/v1/days/2026-11-18", headers=h).get_json()["tasks"] if t["shift"] == "opening"]
    assert shown == ["old_d", "old_u"]
    assert env.tasks.docs.get(st.TASKS, "old_u")["order"] == 1.0


def test_example_media_takes_a_short_video(env):
    tid = "palmetto_2026-11-19_t1"
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    r = env.client.post(f"/v1/tasks/{tid}/reference-photo", headers=env.boss_h,
                        data={"photo": (io.BytesIO(b"\x00\x00\x00\x18ftypmp42"), "how.mp4", "video/mp4")})
    assert r.status_code == 200 and r.get_json()["reference_photos"][0]["type"] == "video/mp4"
    listed = {t["id"]: t for t in env.client.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]}
    assert listed[tid]["examples"] == {"photos": 0, "videos": 1}
    assert listed["palmetto_2026-11-19_t5"]["examples"] == {"photos": 0, "videos": 0}
    r = env.client.post(f"/v1/tasks/{tid}/photo", headers=env.boss_h,
                        data={"photo": (io.BytesIO(b"\x00\x00\x00\x18ftypmp42"), "how.mp4", "video/mp4")})
    assert r.status_code == 400  # a task's own proof is a photo


def test_big_photos_are_served_small(env):
    tid = "palmetto_2026-11-19_t1"
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    big = io.BytesIO()
    Image.effect_noise((2400, 1600), 64).convert("RGB").save(big, "JPEG", quality=95)
    up = env.client.post(f"/v1/tasks/{tid}/photo", headers=env.crew_h,
                         data={"photo": (io.BytesIO(big.getvalue()), "p.jpg", "image/jpeg")})
    path = up.get_json()["photos"][0]["path"]
    for size, edge in svc.PHOTO_SIZES.items():
        r = env.client.get(f"/v1/photos/{path}?size={size}", headers=env.crew_h)
        assert r.status_code == 200 and max(Image.open(io.BytesIO(r.data)).size) == edge
        assert env.tasks.photos.get(f"palmetto/{svc.SIZED_DIR}/{size}/{path.split('/', 1)[1]}")  # kept
    assert env.client.get(f"/v1/photos/{path}", headers=env.crew_h).data == big.getvalue()
    assert env.client.get(f"/v1/photos/{path}?size=huge", headers=env.crew_h).status_code == 400
    small = env.client.get(f"/v1/photos/{path}?size=thumb", headers=env.crew_h).data
    assert len(small) < len(big.getvalue()) / 4


def test_anyone_assigns_any_person_to_one_or_many_tasks(env):
    c = env.client
    ids = [t["id"] for t in c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]]
    r = c.post("/v1/assign", json={"task_ids": ids[:2], "assignee_id": env.boss["id"]}, headers=env.crew_h)
    assert [t["assignee_id"] for t in r.get_json()["tasks"]] == [env.boss["id"]] * 2
    day = c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]
    assert sum(1 for t in day if t["assignee_id"] == env.boss["id"]) == 2
    c.post("/v1/assign", json={"task_ids": ids[:1], "assignee_id": None}, headers=env.crew_h)
    assert c.get(f"/v1/tasks/{ids[0]}", headers=env.crew_h).get_json()["task"]["assignee_id"] is None
    assert c.post("/v1/assign", json={"task_ids": ids[:1], "assignee_id": "nobody"}, headers=env.crew_h).status_code == 404
    assert c.post("/v1/assign", json={"task_ids": [], "assignee_id": None}, headers=env.crew_h).status_code == 400


def test_task_detail_has_how_to_example_photos_and_earlier_days_photos(env):
    c = env.client
    tid = "palmetto_2026-11-19_t1"
    c.get("/v1/days/2026-11-19", headers=env.crew_h)
    # Any task takes a photo, not only the ones that require it.
    path = _upload(env, f"/v1/tasks/{tid}/photo", env.crew_h).get_json()["photos"][0]["path"]
    assert _upload(env, f"/v1/tasks/{tid}/reference-photo", env.crew_h).status_code == 403
    ref = _upload(env, f"/v1/tasks/{tid}/reference-photo", env.boss_h).get_json()["reference_photos"]
    assert len(ref) == 1 and c.get(f"/v1/photos/{ref[0]['path']}", headers=env.crew_h).data == JPEG
    assert c.post(f"/v1/tasks/{tid}/instructions", json={"instructions": "x"}, headers=env.crew_h).status_code == 403
    c.post(f"/v1/tasks/{tid}/instructions", json={"instructions": "Key is in the safe"}, headers=env.boss_h)

    today = c.get(f"/v1/tasks/{tid}", headers=env.crew_h).get_json()
    assert today["task"]["instructions"] == "Key is in the safe"
    assert today["recent_photos"] == []  # today's own photo is not an earlier one

    env.clock.at += datetime.timedelta(hours=20)  # the next morning: yesterday's sessions have run out
    def session(staff, pin):
        r = c.post("/v1/sessions", json={"staff_id": staff["id"], "pin": pin}, headers=env.ipad)
        return {**env.ipad, "X-Staff-Session": r.get_json()["session"]}
    env.crew_h, env.boss_h = session(env.crew, "1234"), session(env.boss, "123456")
    c.get("/v1/days/2026-11-20", headers=env.crew_h)
    tomorrow = c.get("/v1/tasks/palmetto_2026-11-20_t1", headers=env.crew_h).get_json()
    assert tomorrow["task"]["instructions"] == "Key is in the safe"
    assert [p["path"] for p in tomorrow["reference_photos"]] == [ref[0]["path"]]
    assert [(p["path"], p["date"]) for p in tomorrow["recent_photos"]] == [(path, "2026-11-19")]

    # Only the person who added a photo, or a manager, removes it.
    other = env.tasks.save_staff("palmetto", {"name": "Other Crew"}, "test")
    env.tasks.set_pin("palmetto", other["id"], "4321")
    other_h = session(other, "4321")
    assert c.delete(f"/v1/tasks/{tid}/photos/{path}", headers=other_h).status_code == 403
    assert c.delete(f"/v1/tasks/{tid}/photos/{path}", headers=env.crew_h).get_json()["photos"] == []
    assert c.get("/v1/tasks/palmetto_2026-11-20_t1", headers=env.crew_h).get_json()["recent_photos"] == []
    assert c.delete(f"/v1/tasks/{tid}/reference-photos/{ref[0]['path']}", headers=env.boss_h).get_json()["reference_photos"] == []


def test_added_task_takes_an_assignee_and_only_its_author_or_a_manager_deletes_it(env):
    c = env.client
    t = c.post("/v1/tasks", json={"title": "Call plumber", "shift": "closing", "date": "2026-11-19",
                                  "assignee_id": env.boss["id"]}, headers=env.boss_h).get_json()
    assert t["assignee_id"] == env.boss["id"] and t["created_by"] == env.boss["id"]
    assert c.delete(f"/v1/tasks/{t['id']}", headers=env.crew_h).status_code == 403
    c.get("/v1/days/2026-11-19", headers=env.crew_h)
    assert c.delete("/v1/tasks/palmetto_2026-11-19_t1", headers=env.boss_h).status_code == 400  # recurring
    assert c.delete(f"/v1/tasks/{t['id']}", headers=env.boss_h).status_code == 200
    titles = [x["title"] for x in c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]]
    assert "Call plumber" not in titles and "Unlock" in titles


def test_comments_are_kept_in_order_with_who_wrote_them(env):
    c = env.client
    tid = "palmetto_2026-11-19_t1"
    c.get("/v1/days/2026-11-19", headers=env.crew_h)
    assert c.post(f"/v1/tasks/{tid}/comments", json={"text": "  "}, headers=env.crew_h).status_code == 400
    c.post(f"/v1/tasks/{tid}/comments", json={"text": "Door sticks"}, headers=env.crew_h)
    got = c.post(f"/v1/tasks/{tid}/comments", json={"text": "Fixed"}, headers=env.boss_h).get_json()["comments"]
    assert [(m["text"], m["by"]) for m in got] == [("Door sticks", env.crew["id"]), ("Fixed", env.boss["id"])]


def test_closing_count_photos_survive_sending_the_count(env):
    c = env.client
    up = _upload(env, "/v1/counts/2026-11-19/photo", env.crew_h).get_json()["count"]
    assert len(up["photos"]) == 1
    assert c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["count_submitted"] is False
    sent = c.put("/v1/counts/2026-11-19", json={"items": {FIELD: "2"}}, headers=env.crew_h).get_json()["count"]
    assert len(sent["photos"]) == 1 and sent["revisions"] == []
    assert c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["count_submitted"] is True


def test_closing_count_feeds_inventory(env):
    env.clock.at = datetime.datetime(2026, 11, 19, 20, 15, tzinfo=TZ)
    r = env.client.put("/v1/counts/2026-11-19", headers=env.crew_h,
                       json={"items": {FIELD: "38+20%", "unknown": "1"}, "notes": {"shift": "slow"}})
    assert r.get_json()["count"]["items"] == {FIELD: "38+20%"}
    env.client.put("/v1/counts/2026-11-19", headers=env.crew_h, json={"items": {FIELD: "39"}})
    out = env.client.get("/internal/stores/palmetto/closing-counts",
                         headers={"Authorization": f"Bearer {INTERNAL}"}).get_json()["tasks"]
    assert len(out) == 1 and out[0]["name"].startswith("Form Submission - #2026-11-19T20:15:00")
    assert out[0]["custom_fields"] == [{"id": FIELD, "name": "Açaí", "section": None, "value": "39"}]
    assert len(env.tasks.count("palmetto", datetime.date(2026, 11, 19))["revisions"]) == 1
    rows = rows_from_task(out[0], "palmetto", run_id="test")  # the nightly inventory parser, unchanged
    assert [(r["field_id"], r["submitted_date"], r["source_task_id"]) for r in rows] == [
        (FIELD, "2026-11-19", "st-palmetto_2026-11-19")]


def test_closing_count_sent_after_midnight_stays_on_its_day(env):
    env.tasks.docs.set(st.COUNTS, "palmetto_2026-11-19", {
        "id": "palmetto_2026-11-19", "store": "palmetto", "date": "2026-11-19", "items": {FIELD: "38"},
        "source": "app", "submitted_at": "2026-11-20T00:20:00-06:00"})
    out = env.client.get("/internal/stores/palmetto/closing-counts",
                         headers={"Authorization": f"Bearer {INTERNAL}"}).get_json()["tasks"]
    assert out[0]["name"].startswith("Form Submission - #2026-11-20T00:20:00")
    assert out[0]["business_date"] == "2026-11-19"
    assert {r["submitted_date"] for r in rows_from_task(out[0], "palmetto", run_id="test")} == {"2026-11-19"}


def _history(env):
    """Stored tasks and a count from before cutover (2026-11-19), with extra fields kept from then."""
    day = "2026-11-18"
    base = {"store": "palmetto", "date": day, "shift": "closing", "status": "done", "source": "imported",
            "completed_by": env.crew["id"], "assignee_id": env.crew["id"], "photos": [], "comments": [],
            "kept_record": {"url": "https://example.com"}, "order": 9.0}
    env.tasks.docs.set(st.TASKS, "old1", {**base, "id": "old1", "title": "Mop as it was", "template_id": "t5"})
    env.tasks.docs.set(st.TASKS, "old2", {**base, "id": "old2", "title": "Sweep", "status": "open", "template_id": None})
    return day


def test_history_days_stay_viewable_with_the_current_how_to(env):
    day = _history(env)
    env.tasks.save_template("palmetto", {"id": "t5", "shift": "closing", "title": "Mop", "order": 1,
                                         "instructions": "Wet floor sign out.", "needs_photo": True}, "test")
    got = env.client.get(f"/v1/days/{day}", headers=env.crew_h).get_json()
    shown = {t["id"]: t for t in got["tasks"]}
    assert not got["generated"] and set(shown) == {"old1", "old2"}
    assert shown["old1"]["title"] == "Mop as it was" and shown["old1"]["instructions"] == "Wet floor sign out."
    assert shown["old1"]["needs_photo"] and "kept_record" not in shown["old1"]
    assert "kept_record" not in env.client.get("/v1/tasks/old1", headers=env.crew_h).get_json()["task"]
    assert env.tasks.docs.get(st.TASKS, "old1")["kept_record"]  # nothing stored is rewritten
    assert summaries.shift_summary(env.tasks, "palmetto", datetime.date(2026, 11, 18), "closing")["done"] == 1


def test_history_days_are_read_only(env):
    day = _history(env)
    c, h = env.client, env.boss_h
    before = {i: env.tasks.docs.get(st.TASKS, i) for i in ("old1", "old2")}
    calls = [
        c.post("/v1/tasks/old2/complete", json={}, headers=h),
        c.post("/v1/tasks/old1/reopen", headers=h),
        _upload(env, "/v1/tasks/old2/photo", h),
        c.post("/v1/assign", json={"task_ids": ["old2"], "assignee_id": env.boss["id"]}, headers=h),
        c.post("/v1/tasks/old2/comments", json={"text": "late"}, headers=h),
        c.patch("/v1/tasks/old2", json={"title": "Changed"}, headers=h),
        c.delete("/v1/tasks/old2", headers=h),
        c.post("/v1/tasks", json={"title": "Fix the sign", "shift": "closing", "date": day}, headers=h),
        c.put(f"/v1/counts/{day}", json={"items": {FIELD: "5"}}, headers=h),
        _upload(env, f"/v1/counts/{day}/photo", h),
    ]
    assert [r.status_code for r in calls] == [400] * len(calls)
    assert {i: env.tasks.docs.get(st.TASKS, i) for i in before} == before
    assert env.tasks.count("palmetto", datetime.date(2026, 11, 18)) is None


def test_carried_over_recurring_tasks_stay_off_the_lists_from_cutover(env):
    env.tasks.docs.set(st.TASKS, "old3", {"id": "old3", "store": "palmetto", "date": "2026-11-19", "shift": "closing",
                                          "title": "Mop", "template_id": "t5", "source": "imported", "status": "open"})
    tasks = env.client.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]
    assert "old3" not in {t["id"] for t in tasks} and "palmetto_2026-11-19_t5" in {t["id"] for t in tasks}


def test_cutover_removes_only_lists_built_for_history_days(env):
    day = "2026-11-19"
    env.client.get(f"/v1/days/{day}", headers=env.crew_h)
    made = env.client.post("/v1/tasks", json={"title": "Fix the sign", "shift": "closing", "date": day},
                           headers=env.boss_h).get_json()
    assert admin.set_cutover(env.tasks, "palmetto", "2026-12-01") > 0
    assert env.tasks.store("palmetto").cutover_date == "2026-12-01"
    assert {t["id"] for t in env.tasks.docs.query(st.TASKS, store="palmetto", date=day)} == {made["id"]}


def test_closing_counts_feed_serves_app_counts_with_sections(env):
    """Counts sent before the app are already in inventory, so the feed leaves them out."""
    cfg = env.tasks.store("palmetto")
    env.tasks.put_store(dataclasses.replace(cfg, count_items=[
        {"id": "b-mango", "name": "Mango", "kind": "text", "section": "Bases"},
        {"id": "f-mango", "name": "Mango", "kind": "text", "section": "Fruit"}]))
    for day, source, at in (("2026-11-17", "app", "2026-11-17T23:00:00+00:00"),
                            ("2026-11-18", "imported", "2026-11-18T20:10:00-06:00")):
        env.tasks.docs.set(st.COUNTS, f"palmetto_{day}", {
            "id": f"palmetto_{day}", "store": "palmetto", "date": day, "source": source,
            "items": {"b-mango": "10+50%", "f-mango": "2"}, "submitted_at": at})
    h = {"Authorization": f"Bearer {INTERNAL}"}
    out = env.client.get("/internal/stores/palmetto/closing-counts", headers=h).get_json()["tasks"]
    assert [t["id"] for t in out] == ["st-palmetto_2026-11-17"]
    rows = [r for t in out for r in rows_from_task(t, "palmetto", run_id="test")]
    assert [(r["field_id"], r["quantity_units"]) for r in rows] == [("b-mango", 10.5)]
    since = urllib.parse.quote("2026-11-19T01:00:00+00:00")
    assert env.client.get(f"/internal/stores/palmetto/closing-counts?since={since}", headers=h).get_json()["tasks"] == []


def test_due_times_shift_to_another_store(env):
    tasks = env.tasks
    tasks.save_template("palmetto", {"id": "t1", "shift": "opening", "title": "Unlock", "due": "11:00"}, "test")
    cfg = tasks.store("palmetto")
    early = tuple(dataclasses.replace(s, due="06:00") if s.id == "opening" else s for s in cfg.shifts)
    tasks.put_store(dataclasses.replace(cfg, id="houston", shifts=early))
    tasks.save_template("houston", {"id": "h1", "shift": "opening", "title": "unlock"}, "test")
    assert [(r["id"], r["due"]) for r in admin.due_times(tasks, "houston", "palmetto")] == [("h1", "10:00")]


def _summaries(env):
    return [e for e in env.tasks.events.sent if e["type"] == "shift.summary"]


def _tick_at(env, hour, minute, day=19):
    env.clock.at = datetime.datetime(2026, 11, day, hour, minute, tzinfo=TZ)
    return env.client.post("/internal/tick", headers={"Authorization": f"Bearer {INTERNAL}"}).get_json()["palmetto"]["summaries"]


def test_summary_goes_out_once_30_minutes_after_the_last_task_is_due(env, monkeypatch):
    monkeypatch.setattr(shared_sync, "sync", lambda tasks, sid: {})
    env.clock.at = datetime.datetime(2026, 11, 19, 6, 0, tzinfo=TZ)
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    assert _tick_at(env, 7, 29) == []
    # A task added with a later due time moves the post.
    made = env.client.post("/v1/tasks", json={"title": "Prep list", "shift": "opening", "date": "2026-11-19", "due": "11:00"},
                           headers=env.boss_h).get_json()
    assert made["due_at"].startswith("2026-11-19T11:00")
    assert _tick_at(env, 7, 40) == [] and _tick_at(env, 11, 29) == []
    assert _tick_at(env, 11, 30) == ["palmetto_2026-11-19_opening_duties"]
    assert _tick_at(env, 11, 40) == [] and len(_summaries(env)) == 1
    sent = _summaries(env)[0]
    assert (sent["label"], sent["done"], sent["total"], sent["left"]) == ("Opening", 0, 3, ["Unlock", "Deep Clean", "Prep list"])


def test_summary_is_skipped_when_very_late_or_nobody_opened_the_day(env, monkeypatch):
    monkeypatch.setattr(shared_sync, "sync", lambda tasks, sid: {})
    assert _tick_at(env, 7, 45, day=20) == []  # closed: no list, and the tick does not build one
    assert env.tasks.docs.query(st.TASKS, store="palmetto", date="2026-11-20") == []
    env.clock.at = datetime.datetime(2026, 11, 19, 6, 0, tzinfo=TZ)
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    assert _tick_at(env, 9, 31) == [] and _summaries(env) == []


def test_a_summary_that_could_not_be_published_is_tried_again(env, monkeypatch):
    monkeypatch.setattr(shared_sync, "sync", lambda tasks, sid: {})
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    real = env.tasks.events.publish
    monkeypatch.setattr(env.tasks.events, "publish", lambda *a: False)
    assert _tick_at(env, 7, 31) == []
    monkeypatch.setattr(env.tasks.events, "publish", real)
    assert _tick_at(env, 7, 41) == ["palmetto_2026-11-19_opening_duties"]


def test_console_settings_change_when_where_and_whether_a_summary_posts(env, monkeypatch):
    monkeypatch.setattr(shared_sync, "sync", lambda tasks, sid: {})
    h, url = {"Authorization": f"Bearer {INTERNAL}"}, "/internal/stores/palmetto/duty-summaries"
    assert env.client.get(url).status_code == 401 and env.client.put(url, json={}).status_code == 401
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    seen = env.client.get(url, headers=h).get_json()
    opening = next(s for s in seen["shifts"] if s["id"] == "opening")
    assert (opening["mode"], opening["minutes"], opening["post_at"][11:16]) == ("after_due", 30, "07:30")
    assert opening["summary"]["total"] == 2 and {"id": "t2", "shift": "opening", "title": "Deep Clean", "due": None, "today": True} in seen["tasks"]
    save = lambda body: env.client.put(url, json={"by": "a@b.com", **body}, headers=h)
    assert save({"due": {"t2": "10:00"}, "shifts": {"opening": {"enabled": True, "mode": "after_due", "minutes": 15, "channel_id": "C9", "channel_name": "x"},
                                                    "closing": {"enabled": False, "mode": "after_due", "minutes": 30}}}).status_code == 200
    assert _tick_at(env, 10, 14) == [] and _tick_at(env, 10, 15) == ["palmetto_2026-11-19_opening_duties"]
    assert _summaries(env)[0]["channel"] == "C9"
    assert _tick_at(env, 21, 5) == []  # closing is off
    assert save({"shifts": {"closing": {"enabled": True, "mode": "fixed", "at": "20:00"}}}).status_code == 200
    assert next(s for s in env.client.get(url, headers=h).get_json()["shifts"] if s["id"] == "opening")["minutes"] == 15  # untouched
    assert _tick_at(env, 21, 5) == ["palmetto_2026-11-19_closing_duties"]
    for bad in ({"mode": "fixed", "at": ""}, {"mode": "after_due", "minutes": 999}, {"mode": "soon"}):
        assert save({"shifts": {"closing": bad}}).status_code == 400
    assert len(env.tasks.docs.get(st.SUMMARY_SETTINGS, "palmetto")["history"]) == 1


def test_a_task_keeps_its_own_due_time(env):
    c, h = env.client, env.boss_h
    c.get("/v1/days/2026-11-19", headers=h)
    saved = env.tasks.save_template("palmetto", {"id": "t1", "shift": "opening", "title": "Unlock", "order": 1, "due": "11:00"}, "test")
    assert saved.due == "11:00"
    due = lambda day: next(t["due_at"] for t in c.get(f"/v1/days/{day}", headers=h).get_json()["tasks"] if t.get("template_id") == "t1")
    assert due("2026-11-19")[11:16] == "11:00" and due("2026-11-20")[11:16] == "11:00"
    # A save that does not mention it keeps it; the shift's own time or a blank clears it.
    assert env.tasks.save_template("palmetto", {"id": "t1", "shift": "opening", "title": "Unlock"}, "test").due == "11:00"
    assert env.tasks.save_template("palmetto", {"id": "t1", "shift": "opening", "title": "Unlock", "due": "7:00"}, "test").due is None
    with pytest.raises(svc.Invalid):
        env.tasks.save_template("palmetto", {"id": "t1", "shift": "opening", "title": "Unlock", "due": "25:00"}, "test")


def test_tick_runs_hourly_jobs_once_per_hour(env, monkeypatch):
    runs = []
    monkeypatch.setattr(shared_sync, "sync", lambda tasks, sid: runs.append(sid) or {"days": 1})
    h = {"Authorization": f"Bearer {INTERNAL}"}
    env.client.post("/internal/tick", headers=h)
    env.clock.at += datetime.timedelta(minutes=10)
    env.client.post("/internal/tick", headers=h)
    env.clock.at += datetime.timedelta(minutes=55)
    out = env.client.post("/internal/tick", headers=h).get_json()
    assert runs == ["palmetto", "palmetto"] and set(out["palmetto"]) == {"summaries", "sync_shifts", "reviews"}


def test_shift_summary_counts_top_level_tasks_and_credits_people(env):
    tasks, day = env.tasks, datetime.date(2026, 11, 19)
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    _give(env, "palmetto_2026-11-19_t1")
    tasks.complete("palmetto", "palmetto_2026-11-19_t1", {"sid": env.crew["id"], "role": "crew"})
    got = summaries.shift_summary(tasks, "palmetto", day, "opening")
    assert (got["done"], got["total"], got["left"]) == (1, 2, ["Deep Clean"])  # its step is not counted on its own
    assert got["people"] == [{"name": "Dolce Johnson", "adp_name": "", "slack_id": None, "done": 1}]


def test_closing_count_requires_every_stock_field(env):
    """Staff must fill every field; tubs+% needs both numbers. Partial → 400."""
    c = env.client
    cfg = env.tasks.store("palmetto")
    env.tasks.put_store(dataclasses.replace(cfg, count_items=(
        {"id": FIELD, "name": "Açaí", "kind": "text", "section": "Bases", "unit": "tubs + %"},
        {"id": "blade", "name": "Blade", "kind": "text", "section": "Bases", "unit": "tubs"},
    )))
    assert c.put("/v1/counts/2026-11-19", json={"items": {FIELD: "30+50%"}}, headers=env.crew_h).status_code == 400
    assert c.put("/v1/counts/2026-11-19", json={"items": {FIELD: "30", "blade": "1"}}, headers=env.crew_h).status_code == 400
    ok = c.put("/v1/counts/2026-11-19", json={"items": {FIELD: "30+50%", "blade": "1"}}, headers=env.crew_h)
    assert ok.status_code == 200 and ok.get_json()["count"]["items"]["blade"] == "1"


def test_internal_one_off_is_idempotent_by_key(env):
    h = {"Authorization": f"Bearer {INTERNAL}"}
    body = {"title": "Freezer door sticks", "shift": "closing", "source": "slack", "key": "C1-171.5"}
    a = env.client.post("/internal/stores/palmetto/tasks", json=body, headers=h).get_json()
    b = env.client.post("/internal/stores/palmetto/tasks", json=body, headers=h).get_json()
    assert a["id"] == b["id"] and (a["shift"], a["date"], a["source"]) == ("closing", "2026-11-19", "slack")
    assert [e["type"] for e in env.tasks.events.sent] == [ev.TASK_CREATED]


def test_template_edit_keeps_history(env):
    env.client.post("/v1/templates", headers=env.boss_h,
                    json={"id": "t1", "shift": "opening", "title": "Unlock doors", "order": 1})
    assert [h["title"] for h in env.tasks.docs.query(st.TEMPLATE_HISTORY, template_id="t1")] == ["Unlock"]


def _tpl(**kw):
    return model.Template.from_dict({"id": "x", "store": "palmetto", "shift": "opening", "title": "x", **kw})


def test_repeat_rules_decide_which_days_a_task_is_on():
    d = datetime.date
    assert model.due_on(_tpl(), d(2026, 11, 19))
    assert not model.due_on(_tpl(active=False), d(2026, 11, 19))
    assert [model.due_on(_tpl(weekdays=[3]), d(2026, 11, n)) for n in (19, 20)] == [True, False]
    # Every other Thursday, counted from the week it starts.
    other = _tpl(weekdays=[3], every_weeks=2, start_date="2026-11-19")
    assert [model.due_on(other, d(2026, 11, 19) + datetime.timedelta(days=7 * n)) for n in range(4)] == [
        True, False, True, False]
    assert [model.due_on(_tpl(month_days=[1, 15]), d(2026, 12, n)) for n in (1, 2, 15)] == [True, False, True]
    last = _tpl(month_days=[model.LAST_DAY])
    assert model.due_on(last, d(2027, 2, 28)) and not model.due_on(last, d(2027, 2, 27))
    window = _tpl(start_date="2026-11-20", end_date="2026-11-21")
    assert [model.due_on(window, d(2026, 11, n)) for n in (19, 20, 21, 22)] == [False, True, True, False]


def test_manager_adds_a_repeating_task_and_a_schedule_change_updates_days_already_built(env):
    c = env.client
    assert c.post("/v1/templates", headers=env.crew_h, json={"shift": "closing", "title": "x"}).status_code == 403
    bad = c.post("/v1/templates", headers=env.boss_h, json={"shift": "closing", "title": "x", "every_weeks": 99})
    assert bad.status_code == 400
    t = c.post("/v1/templates", headers=env.boss_h, json={
        "shift": "closing", "title": "Filter", "weekdays": [3], "every_weeks": 2}).get_json()["template"]
    assert t["start_date"] == "2026-11-19"  # the weeks are counted from the day it was set up
    titles = lambda day: [x["title"] for x in c.get(f"/v1/days/{day}", headers=env.crew_h).get_json()["tasks"]]
    assert "Filter" in titles("2026-11-19") and "Filter" not in titles("2026-11-26")
    detail = c.get(f"/v1/tasks/palmetto_2026-11-19_{t['id']}", headers=env.crew_h).get_json()
    assert detail["definition"]["every_weeks"] == 2

    # Moved to Fridays in the other shift: today's untouched copy goes, tomorrow's appears there.
    c.post("/v1/templates", headers=env.boss_h, json={**t, "weekdays": [4], "every_weeks": 1, "shift": "opening"})
    assert "Filter" not in titles("2026-11-19")
    fri = c.get("/v1/days/2026-11-20", headers=env.crew_h).get_json()["tasks"]
    assert [x["shift"] for x in fri if x["title"] == "Filter"] == ["opening"]

    # Taking a parent off the list takes its steps with it.
    assert "Thu: blender" in titles("2026-11-19")
    c.post("/v1/templates", headers=env.boss_h, json={"id": "t2", "shift": "opening", "title": "Deep Clean",
                                                      "order": 2, "active": False})
    assert not {"Deep Clean", "Thu: blender"} & set(titles("2026-11-19"))


def test_duplicate_starts_with_the_originals_example_photos(env):
    c = env.client
    c.get("/v1/days/2026-11-19", headers=env.crew_h)
    c.post("/v1/tasks/palmetto_2026-11-19_t1/reference-photo", headers=env.boss_h,
           data={"photo": (io.BytesIO(b"jpg"), "p.jpg", "image/jpeg")})
    copy = c.post("/v1/templates", headers=env.boss_h, json={
        "shift": "closing", "title": "Lock up", "copy_from": "t1"}).get_json()["template"]
    detail = c.get(f"/v1/tasks/palmetto_2026-11-19_{copy['id']}", headers=env.crew_h)
    assert detail.status_code == 404  # not built until the day is read
    c.get("/v1/days/2026-11-19", headers=env.crew_h)
    detail = c.get(f"/v1/tasks/palmetto_2026-11-19_{copy['id']}", headers=env.crew_h).get_json()
    assert len(detail["reference_photos"]) == 1


def test_shift_team_comes_from_shared_schedule(env):
    rows = [{"date": "2026-11-19", "name": "Johnson, Dolce J", "ranges": ["6:30 AM - 2:30 PM"]},
            {"date": "2026-11-19", "name": "Vu, Phong", "ranges": ["3:00 PM - 8:30 PM"]}]
    out = shared_sync.sync(env.tasks, "palmetto", read=lambda ds, a, b: rows, roster=lambda ds, s: [])
    assert out["days"] == shared_sync.DAYS_BACK + shared_sync.DAYS_AHEAD + 1
    teams = env.client.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["teams"]
    assert teams["opening"] == [{"id": env.crew["id"], "name": "Dolce Johnson"}]
    assert teams["shift_change"] == [{"id": env.crew["id"], "name": "Dolce Johnson"}]
    assert teams["closing"] == [{"id": None, "name": "Vu, Phong"}]


def test_only_people_adp_employs_can_be_picked(env):
    leaver = env.tasks.save_staff("palmetto", {"name": "Old Hand"}, "test")
    nick = env.tasks.save_staff("palmetto", {"name": "Quinnz", "adp_name": "Nguyen, Quyen P"}, "test")
    sync = lambda names: shared_sync.sync(env.tasks, "palmetto", read=lambda ds, a, b: [], roster=lambda ds, s: names)
    out = sync(["Johnson, Dolce J", "Nguyen, Quyen P", "Guerrero, Amy"])
    assert (out["adp_active"], out["added"]) == (3, 1)
    staff = {s["name"]: s for s in env.client.get("/v1/bootstrap", headers=env.ipad).get_json()["staff"]}
    assert {n for n, s in staff.items() if s["assignable"]} == {"Dolce Johnson", "Quinnz", "Amy Guerrero"}
    assert staff["Amy Guerrero"]["adp_name"] == "Guerrero, Amy"
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    one = ["palmetto_2026-11-19_t1"]
    assert env.client.post("/v1/assign", json={"task_ids": one, "assignee_id": leaver["id"]}, headers=env.crew_h).status_code == 400
    assert env.client.post("/v1/assign", json={"task_ids": one, "assignee_id": nick["id"]}, headers=env.crew_h).status_code == 200
    added = env.client.post("/v1/tasks", json={"title": "x", "shift": "opening", "assignee_id": env.boss["id"]}, headers=env.crew_h)
    assert added.status_code == 400  # the manager is not on the ADP roster here
    # A failed scrape (no one active) changes nothing.
    assert sync([])["skipped"] and env.tasks.docs.get(st.STAFF, nick["id"])["adp_active"]


# ── projects ─────────────────────────────────────────────────────────


NOTES = """Action items for Thursday. Please post here as you finish them.

[@Lee Manager](#user_mention#77)
1. \\[Houston + Austin\\] Branding material for events, with [@Sam Other](#user_mention#99)
2. Order QR codes

Dolce \\+ Lee
1. Put up laminations
    *   Sink and filter
    *   Frozen delivery
        *   Emailed already
2. 100% shift coverage
Call the landlord
"""


LEE, SAM = "lee@gmail.example", "sam@gmail.example"


def _project(env):
    """Lee runs it; the crew member Dolce (who uses the store iPad) is on it by her own Google account."""
    tr.Tracker(env.tasks).create("leads", "Leadership", [
        {"id": "cu77", "name": "Lee Manager", "emails": [LEE]},
        {"id": "m2", "name": "Dolce Johnson", "emails": [SAM]},
    ], ["cu77"], ["Austin", "Houston"], "test")
    return {"X-Test-Google": LEE}, {"X-Test-Google": SAM}


def test_pasted_meeting_notes_become_items_per_owner(env):
    lee, _ = _project(env)
    drafts = env.client.post("/v1/projects/leads/parse", json={"text": NOTES}, headers=lee).get_json()["items"]
    assert [(d["title"], d["owners"], d["tags"]) for d in drafts] == [
        ("Branding material for events, with Sam Other", ["cu77"], ["Austin", "Houston"]),
        ("Order QR codes", ["cu77"], []),
        ("Put up laminations", ["m2", "cu77"], []),
        ("100% shift coverage", ["m2", "cu77"], []),
        ("Call the landlord", ["m2", "cu77"], []),
    ]
    assert drafts[2]["detail"] == "- Sink and filter\n- Frozen delivery\n  - Emailed already"
    plain = env.client.post("/v1/projects/leads/parse", json={"text": "Buy an iPad\nCall the landlord"}, headers=lee)
    assert [(d["title"], d["owners"]) for d in plain.get_json()["items"]] == [
        ("Buy an iPad", ["cu77"]), ("Call the landlord", ["cu77"])]


def test_a_project_is_apart_from_the_store_and_seen_only_by_its_members(env):
    lee, sam = _project(env)
    c = env.client
    # A member signs in with Google without any store access; store routes still refuse them.
    token = env.tasks.google_device(SAM)
    dev = {"X-Shop-Device": token}
    assert c.get("/v1/bootstrap", headers=dev).status_code == 403
    assert c.get("/v1/projects", headers=dev).get_json() == {"store": None, "stores": [], "projects": [{"id": "leads", "name": "Leadership"}]}
    tr.Tracker(env.tasks).create("owners", "Owners", [{"id": "o1", "name": "Lee", "emails": [OWNER]}], ["o1"], [], "test")
    both = c.get("/v1/projects", headers={"X-Test-Google": OWNER}).get_json()
    assert (both["store"]["id"], both["projects"]) == ("palmetto", [{"id": "owners", "name": "Owners"}])
    with pytest.raises(auth.AuthError):
        env.tasks.google_device("stranger@gmail.example")
    # The store's people, its manager, and the shop device see nothing of it.
    assert c.get("/v1/projects/leads", headers=env.boss_h).status_code == 404
    assert c.get("/v1/projects", headers=env.ipad).get_json()["projects"] == []
    shop = {"X-Shop-Device": auth.sign_device("palmetto", "g")}
    assert c.get("/v1/projects/leads", headers=shop).status_code == 404
    assert c.post("/v1/projects/leads/items", json={"items": [{"title": "x"}]}, headers=env.ipad).status_code == 404

    seen = c.get("/v1/projects/leads", headers=dev).get_json()
    assert (seen["me"], seen["admin"], seen["device"] is not None, "emails" in seen["members"][0]) == ("m2", False, True, False)
    made = c.post("/v1/projects/leads/items", headers=sam, json={"items": [
        {"title": "Order QR codes", "owners": ["m2"], "tags": ["Houston", "Mars"], "due": "2026-11-25"}]})
    item = made.get_json()["items"][0]
    assert (item["tags"], item["due"], item["status"], item["created_by"]) == (["Houston"], "2026-11-25", "open", "m2")
    assert item["updated_at"] == item["created_at"]
    bad = c.post("/v1/projects/leads/items", json={"items": [{"title": "x", "owners": [env.boss["id"]]}]}, headers=lee)
    assert bad.status_code == 400

    env.clock.at += datetime.timedelta(hours=1)
    done = c.patch(f"/v1/projects/leads/items/{item['id']}", json={"status": "done", "title": "Order 20 QR codes"},
                   headers=lee).get_json()
    assert (done["status"], done["done_by"], done["title"]) == ("done", "cu77", "Order 20 QR codes")
    assert done["log"][-1]["was"] == {"title": "Order QR codes", "status": "open"}
    assert done["updated_at"] > item["updated_at"]
    noted = c.post(f"/v1/projects/leads/items/{item['id']}/notes", json={"text": "Arrived"}, headers=sam).get_json()
    assert [(n["by"], n["text"]) for n in noted["notes"]] == [("m2", "Arrived")]
    assert noted["updated_at"] >= done["updated_at"]

    env.clock.at += datetime.timedelta(hours=1)
    photoed = c.post(
        f"/v1/projects/leads/items/{item['id']}/photo",
        data={"photo": (io.BytesIO(JPEG), "shot.jpg", "image/jpeg")},
        headers=sam,
        content_type="multipart/form-data",
    ).get_json()
    assert photoed["updated_at"] > noted["updated_at"]
    path = photoed["photos"][0]["path"]
    env.clock.at += datetime.timedelta(minutes=5)
    cleared = c.delete(f"/v1/projects/leads/items/{item['id']}/photos/{path}", headers=sam).get_json()
    assert cleared["updated_at"] > photoed["updated_at"] and cleared["photos"] == []

    # Only its admin changes who is on it; Google sign-in follows, and the admin always stays.
    assert c.put("/v1/projects/leads/members", json={"members": []}, headers=sam).status_code == 403
    env.grants.clear()
    after = c.put("/v1/projects/leads/members", headers=lee,
                  json={"members": [{"name": "Ana Lead", "email": "Ana@Gmail.example"}]}).get_json()
    assert [m["name"] for m in after["members"]] == ["Lee Manager", "Ana Lead"]
    assert env.grants == [("ana@gmail.example", True), (SAM, False)]
    assert c.get("/v1/projects/leads", headers=sam).status_code == 404
    assert len(env.tasks.docs.get(st.TRACKERS, "leads")["history"]) == 2
    assert c.delete(f"/v1/projects/leads/items/{item['id']}", headers=lee).status_code == 200


def test_a_problem_reported_in_a_project_goes_to_the_store_of_whoever_runs_it(env, monkeypatch):
    sent = []
    monkeypatch.setenv("SLACK_BOT_TOKEN", "xoxb-test")
    monkeypatch.setenv("STORE_TASKS_FEEDBACK_SLACK_USER", "U1")
    monkeypatch.setattr(notify, "_slack", lambda token, method, payload: sent.append((method, payload)) or {"channel": {"id": "D1"}})
    c = env.client
    lee, sam = _project(env)
    report = {"kind": "problem", "text": "Cannot add an item", "context": {"screen": "Project · All"}}
    # Lee has no store account, so the project has nowhere to send it yet.
    assert c.post("/v1/projects/leads/feedback", json=report, headers=sam).status_code == 400
    tr.Tracker(env.tasks).create("leads", "Leadership", [
        {"id": "o1", "name": "Lee Owner", "emails": [OWNER]},
        {"id": "m2", "name": "Dolce Johnson", "emails": [SAM]},
    ], ["o1"], [], "test")
    assert c.post("/v1/projects/leads/feedback", json=report, headers={"X-Test-Google": "stranger@gmail.example"}).status_code == 404
    assert c.post("/v1/projects/leads/feedback", json=report, headers=sam).status_code == 200
    f = c.get("/v1/feedback", headers=env.boss_h).get_json()["feedback"][0]
    assert (f["staff_name"], f["device"], f["context"]["project"]) == ("Dolce Johnson", "Leadership", "leads")
    assert "Dolce Johnson on Leadership" in [p for m, p in sent if m == "chat.postMessage"][0]["text"]


def test_project_tasks_take_photos_that_only_members_can_see(env):
    lee, sam = _project(env)
    c = env.client
    item = c.post("/v1/projects/leads/items", json={"items": [{"title": "Fix the sign", "due": "2026-11-26"}]}, headers=lee).get_json()["items"][0]
    url = f"/v1/projects/leads/items/{item['id']}"
    shot = lambda: {"photo": (io.BytesIO(JPEG), "shot.jpg", "image/jpeg")}
    got = c.post(f"{url}/photo", data=shot(), headers=sam, content_type="multipart/form-data").get_json()
    path = got["photos"][0]["path"]
    assert path.startswith("_projects/leads/") and got["photos"][0]["by"] == "m2"
    assert c.get("/v1/projects/leads", headers=lee).get_json()["items"][0]["photos"][0]["path"] == path
    assert c.get(f"/v1/projects/leads/photos/{path}", headers=lee).status_code == 200
    assert c.get(f"/v1/projects/leads/photos/{path}?size=thumb", headers=sam).status_code == 200
    assert c.get(f"/v1/projects/leads/photos/{path}", headers={"X-Test-Google": "stranger@gmail.example"}).status_code == 404
    assert c.get(f"/v1/photos/{path}", headers=env.boss_h).status_code == 404
    assert c.get(f"/v1/projects/leads/photos/palmetto/x", headers=lee).status_code == 404
    # The person who added it or whoever runs the project may remove it.
    mine = c.post(f"{url}/photo", data=shot(), headers=lee, content_type="multipart/form-data").get_json()["photos"][1]["path"]
    assert c.delete(f"{url}/photos/{mine}", headers=sam).status_code == 403
    assert [x["path"] for x in c.delete(f"{url}/photos/{path}", headers=lee).get_json()["photos"]] == [mine]


def _second_store(env) -> dict:
    """Houston, set up as `admin` does: its config, Austin's tasks, and the owner added as a manager there."""
    cfg = json.loads((pathlib.Path(__file__).parent / "stores" / "houston.json").read_text())
    env.tasks.put_store(model.StoreConfig.from_dict(cfg))
    assert admin.copy_templates(env.tasks, "palmetto", "houston") == 5
    boss = env.tasks.save_staff("houston", {"name": "Lee Manager", "role": "manager"}, "test")
    env.tasks.add_store_access(OWNER, "houston", boss["id"], "test")
    return boss


def test_copy_templates_keeps_subtasks_under_their_copied_parent(env):
    _second_store(env)
    rows = {t.title: t for t in env.tasks.templates("houston")}
    assert rows["Thu: blender"].parent_id == rows["Deep Clean"].id != "t2"
    assert rows["Thu: blender"].weekdays == (3,) and rows["Thu: blender"].needs_photo
    assert env.tasks.store("houston").count_items == env.tasks.store("palmetto").count_items
    with pytest.raises(svc.Invalid):
        admin.copy_templates(env.tasks, "palmetto", "houston")


def test_person_in_two_stores_switches_between_them(env):
    hou_boss = _second_store(env)
    c, google = env.client, {"X-Test-Google": OWNER}
    stores = c.get("/v1/projects", headers=google).get_json()["stores"]
    assert [s["id"] for s in stores] == ["palmetto", "houston"]
    boot = c.get("/v1/bootstrap", headers={**google, "X-Store": "houston"}).get_json()
    assert boot["store"]["id"] == "houston" and boot["own"]["staff"]["id"] == hou_boss["id"]
    hou = {**google, "X-Store": "houston", "X-Staff-Session": boot["own"]["session"]}
    made = c.post("/v1/templates", json={"shift": "closing", "title": "Lock back door"}, headers=hou)
    assert made.status_code == 200
    assert "Lock back door" in {t.title for t in env.tasks.templates("houston")}
    assert "Lock back door" not in {t.title for t in env.tasks.templates("palmetto")}
    assert c.get("/v1/bootstrap", headers=google).get_json()["store"]["id"] == "palmetto"
    # A change queued while on Austin still lands in Austin after switching to Houston.
    aus = c.get("/v1/bootstrap", headers=google).get_json()["own"]["session"]
    c.post("/v1/templates", json={"shift": "closing", "title": "Queued on Austin"}, headers={**hou, "X-Staff-Session": aus})
    assert "Queued on Austin" in {t.title for t in env.tasks.templates("palmetto")}


def test_store_not_on_the_account_is_refused(env):
    _second_store(env)
    assert env.client.get("/v1/bootstrap", headers={"X-Test-Google": OWNER, "X-Store": "dallas"}).status_code == 403
    assert env.client.get("/v1/bootstrap", headers={**env.ipad, "X-Store": "houston"}).status_code == 403


def test_a_repeating_project_task_comes_back_due_on_its_next_day(env):
    lee, _ = _project(env)
    c = env.client
    item = c.post("/v1/projects/leads/items", json={"items": [{"title": "Weekly 1:1s", "owners": ["cu77"], "due": "2026-11-23"}]},
                  headers=lee).get_json()["items"][0]
    weekly = {"weekdays": [0], "every_weeks": 1, "month_days": [], "start_date": None, "end_date": None}
    item = c.patch(f"/v1/projects/leads/items/{item['id']}", json={"repeat": weekly, "priority": "high"}, headers=lee).get_json()
    assert item["due"] == "2026-11-23" and item["repeat"]["weekdays"] == [0]  # the clock is Thu Nov 19
    done = c.patch(f"/v1/projects/leads/items/{item['id']}", json={"status": "done"}, headers=lee).get_json()
    nxt = env.tasks.docs.get(st.TRACKER_ITEMS, done["next_id"])
    assert (nxt["title"], nxt["due"], nxt["status"], nxt["owners"], nxt["priority"], nxt["repeat_of"]) == (
        "Weekly 1:1s", "2026-11-30", "open", ["cu77"], "high", item["id"])
    assert nxt["updated_at"] == nxt["created_at"]
    # Undoing the tick takes back the untouched copy, so there is never a duplicate.
    c.patch(f"/v1/projects/leads/items/{item['id']}", json={"status": "open"}, headers=lee)
    assert env.tasks.docs.get(st.TRACKER_ITEMS, nxt["id"]) is None
    # Stopping the repeat leaves a one-off task: ticking it makes no copy.
    c.patch(f"/v1/projects/leads/items/{item['id']}", json={"repeat": None}, headers=lee)
    assert c.patch(f"/v1/projects/leads/items/{item['id']}", json={"status": "done"}, headers=lee).get_json().get("next_id") is None
    bad = {**weekly, "every_weeks": 13}
    assert c.patch(f"/v1/projects/leads/items/{item['id']}", json={"repeat": bad}, headers=lee).status_code == 400


def test_a_used_copy_stays_when_the_tick_is_undone(env):
    lee, _ = _project(env)
    c = env.client
    monthly = {"weekdays": [], "every_weeks": 1, "month_days": [1], "start_date": None, "end_date": None}
    item = c.post("/v1/projects/leads/items", json={"items": [{"title": "Rent", "repeat": monthly, "owners": ["cu77"]}]},
                  headers=lee).get_json()["items"][0]
    assert item["due"] == "2026-12-01"
    nxt = c.patch(f"/v1/projects/leads/items/{item['id']}", json={"status": "done"}, headers=lee).get_json()["next_id"]
    assert env.tasks.docs.get(st.TRACKER_ITEMS, nxt)["due"] == "2027-01-01"
    c.post(f"/v1/projects/leads/items/{nxt}/notes", json={"text": "paid early"}, headers=lee)
    c.patch(f"/v1/projects/leads/items/{item['id']}", json={"status": "open"}, headers=lee)
    assert env.tasks.docs.get(st.TRACKER_ITEMS, nxt) is not None


def test_a_project_task_has_one_of_four_priorities_or_none(env):
    lee, _ = _project(env)
    c = env.client
    item = c.post("/v1/projects/leads/items", json={"items": [{"title": "Fix the walk-in", "priority": "urgent", "due": "2026-11-26"}]},
                  headers=lee).get_json()["items"][0]
    assert item["priority"] == "urgent"
    url = f"/v1/projects/leads/items/{item['id']}"
    assert c.patch(url, json={"priority": "asap"}, headers=lee).status_code == 400
    item = c.patch(url, json={"priority": None}, headers=lee).get_json()
    assert item["priority"] is None and item["log"][-1]["was"] == {"priority": "urgent"}


def test_a_project_task_can_be_in_progress_before_it_is_done(env):
    lee, sam = _project(env)
    c = env.client
    item = c.post("/v1/projects/leads/items", json={"items": [{"title": "Hire a closer", "due": "2026-11-26"}]}, headers=lee).get_json()["items"][0]
    url = f"/v1/projects/leads/items/{item['id']}"
    assert c.patch(url, json={"status": "in_progress"}, headers=sam).status_code == 400
    c.patch(url, json={"owners": ["m2"]}, headers=sam)
    item = c.patch(url, json={"status": "in_progress"}, headers=sam).get_json()
    assert (item["status"], item["started_by"]) == ("in_progress", "m2")
    item = c.patch(url, json={"status": "done"}, headers=lee).get_json()
    assert (item["status"], item["done_by"], item["started_by"]) == ("done", "cu77", "m2")
    item = c.patch(url, json={"status": "in_progress"}, headers=lee).get_json()  # undo goes back to in progress
    assert (item["status"], item["done_by"], item["started_by"]) == ("in_progress", None, "m2")
    item = c.patch(url, json={"status": "open"}, headers=lee).get_json()
    assert item["started_by"] is None and item["log"][-1]["was"] == {"status": "in_progress"}


def test_a_manager_adds_a_person_whose_account_is_home_in_another_store(env):
    c = env.client
    houston = json.loads((pathlib.Path(__file__).parent / "stores" / "houston.json").read_text())
    env.tasks.put_store(model.StoreConfig.from_dict(houston))
    hou_dolce = env.tasks.save_staff("houston", {"name": "Dolce Johnson", "role": "manager"}, "test")
    env.tasks.save_account("houston", {"email": "dolce@gmail.example", "staff_id": hou_dolce["id"]}, "test")
    r = c.post("/v1/accounts", json={"email": "Dolce@gmail.example", "staff_id": env.crew["id"]}, headers=env.boss_h)
    assert r.status_code == 200 and r.get_json()["account"]["staff_id"] == env.crew["id"]
    listed = {a["email"]: a for a in c.get("/v1/accounts", headers=env.boss_h).get_json()["accounts"]}
    assert listed["dolce@gmail.example"]["staff_id"] == env.crew["id"]
    assert c.get("/v1/bootstrap", headers={"X-Test-Google": "dolce@gmail.example", "X-Store": "palmetto"}).get_json()["own"]["staff"]["id"] == env.crew["id"]
    # A shared iPad account elsewhere cannot be pulled in.
    env.tasks.save_account("houston", {"email": "hou-ipad@gmail.example", "label": "Houston iPad"}, "test")
    assert c.post("/v1/accounts", json={"email": "hou-ipad@gmail.example", "staff_id": env.crew["id"]}, headers=env.boss_h).status_code == 400
    # Removing it here keeps Houston, and Google sign-in.
    grants = len(env.grants)
    assert c.delete("/v1/accounts/dolce@gmail.example", headers=env.boss_h).status_code == 200
    assert env.tasks.docs.get(st.ACCOUNTS, "dolce@gmail.example")["also"] == {}
    assert len(env.grants) == grants
    assert c.get("/v1/bootstrap", headers={"X-Test-Google": "dolce@gmail.example"}).get_json()["store"]["id"] == "houston"


def test_removing_a_persons_home_store_promotes_their_other_store(env):
    c = env.client
    houston = json.loads((pathlib.Path(__file__).parent / "stores" / "houston.json").read_text())
    env.tasks.put_store(model.StoreConfig.from_dict(houston))
    hou_dolce = env.tasks.save_staff("houston", {"name": "Dolce Johnson", "role": "manager"}, "test")
    env.tasks.save_account("palmetto", {"email": "dolce@gmail.example", "staff_id": env.crew["id"]}, "test")
    env.tasks.add_store_access("dolce@gmail.example", "houston", hou_dolce["id"], "test")
    grants = len(env.grants)
    assert c.delete("/v1/accounts/dolce@gmail.example", headers=env.boss_h).status_code == 200
    a = env.tasks.docs.get(st.ACCOUNTS, "dolce@gmail.example")
    assert (a["store"], a["staff_id"], a["also"]) == ("houston", hou_dolce["id"], {})
    assert len(env.grants) == grants
    assert "dolce@gmail.example" not in {x["email"] for x in c.get("/v1/accounts", headers=env.boss_h).get_json()["accounts"]}
    assert c.get("/v1/bootstrap", headers={"X-Test-Google": "dolce@gmail.example"}).get_json()["own"]["staff"]["id"] == hou_dolce["id"]
    assert env.tasks.remove_account("houston", "dolce@gmail.example") is True


def test_manager_deletes_a_recurring_template_from_today_on(env):
    c = env.client
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    assert "Mop" in {t["title"] for t in c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]}
    assert c.delete("/v1/templates/t5", headers=env.crew_h).status_code == 403
    assert c.delete("/v1/templates/t5", headers=env.boss_h).status_code == 200
    tpl = env.tasks.docs.get(st.TEMPLATES, "t5")
    assert tpl["active"] is False and tpl["end_date"] == "2026-11-18"
    assert "Mop" not in {t["title"] for t in c.get("/v1/days/2026-11-19", headers=env.crew_h).get_json()["tasks"]}
    assert env.tasks.docs.query(st.TEMPLATE_HISTORY, template_id="t5")


def test_shop_tick_never_credits_shop_and_needs_an_assignee(env):
    c = env.client
    c.put("/v1/shop-code", json={"code": "482913"}, headers=env.boss_h)
    device = c.post("/v1/shop/enroll", json={"code": "482913"}).get_json()["device"]
    boot = c.get("/v1/bootstrap", headers={"X-Shop-Device": device}).get_json()
    h = {"X-Shop-Device": device, "X-Staff-Session": boot["own"]["session"]}
    c.get("/v1/days/2026-11-19", headers=h)
    tid = "palmetto_2026-11-19_t1"
    assert c.post(f"/v1/tasks/{tid}/complete", json={}, headers=h).status_code == 400
    c.post("/v1/assign", json={"task_ids": [tid], "assignee_id": env.crew["id"]}, headers=h)
    done = c.post(f"/v1/tasks/{tid}/complete", json={}, headers=h).get_json()
    assert done["completed_by"] == env.crew["id"] and done["ticked_by"] == auth.SHOP


def test_closing_count_shows_yesterday_and_shop_must_name_who(env):
    c = env.client
    env.client.put("/v1/counts/2026-11-19", json={"items": {FIELD: "38+20%"}}, headers=env.crew_h)
    got = c.get("/v1/counts/2026-11-20", headers=env.crew_h).get_json()
    assert got["yesterday"] == {FIELD: "38+20%"} and got["yesterday_date"] == "2026-11-19"
    c.put("/v1/shop-code", json={"code": "482913"}, headers=env.boss_h)
    device = c.post("/v1/shop/enroll", json={"code": "482913"}).get_json()["device"]
    boot = c.get("/v1/bootstrap", headers={"X-Shop-Device": device}).get_json()
    shop = {"X-Shop-Device": device, "X-Staff-Session": boot["own"]["session"]}
    assert c.put("/v1/counts/2026-11-20", json={"items": {FIELD: "40"}}, headers=shop).status_code == 400
    sent = c.put("/v1/counts/2026-11-20",
                 json={"items": {FIELD: "40"}, "assignee_id": env.crew["id"]}, headers=shop).get_json()["count"]
    assert sent["submitted_by"] == env.crew["id"] and sent["ticked_by"] == auth.SHOP


def test_manager_edits_count_items_with_units_and_houston_seeds_from_austin(env):
    c = env.client
    assert c.get("/v1/count-items", headers=env.crew_h).status_code == 403
    items = [{"id": FIELD, "name": "Açaí", "kind": "text", "section": "Bases", "unit": "tubs + %", "example": "38+20%"}]
    assert c.put("/v1/count-items", json={"items": items}, headers=env.boss_h).get_json()["items"][0]["unit"] == "tubs + %"
    houston = json.loads((pathlib.Path(__file__).parent / "stores" / "houston.json").read_text())
    houston["count_items"] = [{"id": FIELD, "name": "Açaí", "kind": "text", "section": "Bases"}]
    env.tasks.put_store(model.StoreConfig.from_dict(houston))
    env.tasks.save_staff("houston", {"name": "Lee Manager", "role": "manager", "id": "hou-boss"}, "test")
    env.tasks.set_pin("houston", "hou-boss", "123456")
    env.tasks.save_account("houston", {"email": "hou-boss@store.example", "staff_id": "hou-boss"}, "test")
    hou = {"X-Test-Google": "hou-boss@store.example"}
    session = c.post("/v1/sessions", json={"staff_id": "hou-boss", "pin": "123456"}, headers=hou).get_json()["session"]
    seeded = c.get("/v1/bootstrap", headers={**hou, "X-Staff-Session": session}).get_json()["store"]["count_items"]
    assert seeded[0]["unit"] == "tubs + %" and seeded[0]["example"] == "38+20%"


def test_count_items_fill_blank_units_from_section_defaults(env):
    """Staff form never asks them to type 'tubs' — blank units get Austin's section defaults."""
    cfg = env.tasks.store("palmetto")
    env.tasks.put_store(dataclasses.replace(cfg, count_items=(
        {"id": "b1", "name": "Açaí", "kind": "text", "section": "Bases"},
        {"id": "b2", "name": "Blade", "kind": "text", "section": "Bases"},
        {"id": "w1", "name": "Small bowls", "kind": "text", "section": "Bowls"},
    )))
    got = {i["id"]: i["unit"] for i in env.client.get("/v1/count-items", headers=env.boss_h).get_json()["items"]}
    assert got == {"b1": "tubs + %", "b2": "tubs", "w1": "boxes + stacks"}


def test_manager_updates_one_off_from_task_sheet(env):
    """Edit on the open task: photo / title / shift+due / assignee / instructions; guards for crew, recurring, history."""
    c = env.client
    added = env.tasks.add_one_off(
        "palmetto",
        {"title": "Wipe door", "date": "2026-11-19", "shift": "closing"},
        env.boss["id"],
    )
    tid = added["id"]
    assert c.patch(f"/v1/tasks/{tid}", json={"needs_photo": True, "title": "Wipe the door"}, headers=env.crew_h).status_code == 403
    got = c.patch(
        f"/v1/tasks/{tid}",
        json={
            "needs_photo": True,
            "title": "Wipe the door",
            "instructions": "Use the blue cloth",
            "shift": "opening",
            "assignee_id": env.crew["id"],
        },
        headers=env.boss_h,
    ).get_json()
    assert got["needs_photo"] is True and got["title"] == "Wipe the door"
    assert got["instructions"] == "Use the blue cloth" and got["assignee_id"] == env.crew["id"]
    assert got["shift"] == "opening"
    assert got["due_at"] == model.due_at(env.tasks.store("palmetto"), "opening", datetime.date(2026, 11, 19))
    assert c.patch(f"/v1/tasks/{tid}", json={"assignee_id": "no-such-person"}, headers=env.boss_h).status_code == 404
    # Recurring day task cannot be patched as a one-off.
    c.get("/v1/days/2026-11-19", headers=env.boss_h)
    assert c.patch("/v1/tasks/palmetto_2026-11-19_t1", json={"needs_photo": True}, headers=env.boss_h).status_code == 400
    # A task on a history day → 400
    env.tasks.docs.set(st.TASKS, tid, {"date": "2026-11-18"}, merge=True)
    assert c.patch(f"/v1/tasks/{tid}", json={"title": "Nope"}, headers=env.boss_h).status_code == 400


def test_manager_sets_photo_rule_on_several_tasks(env):
    """Bulk select → Needs photo: one-offs and recurring definitions; crew → 403."""
    c = env.client
    one = env.tasks.add_one_off(
        "palmetto", {"title": "Fix sign", "date": "2026-11-19", "shift": "closing"}, env.boss["id"])
    c.get("/v1/days/2026-11-19", headers=env.boss_h)
    tid = "palmetto_2026-11-19_t5"  # recurring Mop
    assert c.post("/v1/tasks/photo-rule", json={"task_ids": [one["id"], tid], "needs_photo": True},
                  headers=env.crew_h).status_code == 403
    got = c.post("/v1/tasks/photo-rule", json={"task_ids": [one["id"], tid], "needs_photo": True},
                 headers=env.boss_h).get_json()["tasks"]
    by_id = {t["id"]: t for t in got}
    assert by_id[one["id"]]["needs_photo"] is True
    assert by_id[tid]["needs_photo"] is True
    assert env.tasks.docs.get(st.TEMPLATES, "t5")["needs_photo"] is True
    c.post("/v1/tasks/photo-rule", json={"task_ids": [one["id"]], "needs_photo": False}, headers=env.boss_h)
    assert env.tasks.docs.get(st.TASKS, one["id"])["needs_photo"] is False


def test_promote_one_off_to_repeating_removes_the_day_copy(env):
    """TaskForm promote path: saveTemplate then DELETE one-off — template exists, one-off gone."""
    c = env.client
    one = env.tasks.add_one_off(
        "palmetto",
        {"title": "Restock lids", "date": "2026-11-19", "shift": "closing", "needs_photo": True},
        env.boss["id"],
    )
    saved = c.post(
        "/v1/templates",
        json={
            "title": "Restock lids",
            "shift": "closing",
            "needs_photo": True,
            "weekdays": [0, 1, 2, 3, 4, 5, 6],
            "every_weeks": 1,
        },
        headers=env.boss_h,
    ).get_json()["template"]
    assert saved["title"] == "Restock lids" and saved["needs_photo"] is True
    assert c.delete(f"/v1/tasks/{one['id']}", headers=env.boss_h).status_code == 200
    assert env.tasks.docs.get(st.TASKS, one["id"]) is None
    assert env.tasks.docs.get(st.TEMPLATES, saved["id"]) is not None


def test_a_project_task_must_have_a_due_date(env):
    lee, _ = _project(env)
    c = env.client  # the clock is Thu Nov 19
    add = lambda **f: c.post("/v1/projects/leads/items", json={"items": [{"title": "T", **f}]}, headers=lee)
    weekly = {"weekdays": [0], "every_weeks": 1, "month_days": [], "start_date": None, "end_date": None}
    assert add().status_code == add(due=None).status_code == add(due="").status_code == 400
    assert add(repeat=weekly).get_json()["items"][0]["due"] == "2026-11-23"  # a repeat's first day is its due date
    item = add(due="2026-12-02").get_json()["items"][0]
    assert (item["due"], item["priority"]) == ("2026-12-02", "normal")
    url = f"/v1/projects/leads/items/{item['id']}"
    assert c.patch(url, json={"due": None}, headers=lee).status_code == 400
    assert c.patch(url, json={"due": None, "repeat": weekly}, headers=lee).get_json()["due"] == "2026-12-02"
    # Moving the date or handing it over is kept with who did it, for the task's activity.
    c.patch(url, json={"due": "2026-12-05"}, headers=lee)
    log = c.patch(url, json={"owners": ["cu77"]}, headers=lee).get_json()["log"]
    assert [(e["by"], e["was"]) for e in log[-2:]] == [("cu77", {"due": "2026-12-02"}), ("cu77", {"owners": []})]


def test_filling_defaults_touches_only_open_items_missing_them(env):
    _project(env)
    t = tr.Tracker(env.tasks)
    base = {"project": "leads", "detail": "", "owners": [], "tags": [], "order": 1, "created_by": "cu77",
            "created_at": "2026-11-01T00:00:00+00:00", "updated_at": "2026-11-01T00:00:00+00:00", "notes": [], "log": []}
    rows = {"old": {"status": "open", "due": None, "priority": None}, "half": {"status": "in_progress", "due": "2026-12-01", "priority": None},
            "full": {"status": "open", "due": "2026-12-01", "priority": "low"}, "done": {"status": "done", "due": None, "priority": None}}
    for k, v in rows.items():
        env.tasks.docs.set(st.TRACKER_ITEMS, k, {**base, "id": k, "title": k, **v})
    assert sorted(i["id"] for i in t.fill_defaults("leads")) == ["half", "old"]
    assert env.tasks.docs.get(st.TRACKER_ITEMS, "old")["due"] is None  # a dry run writes nothing
    t.fill_defaults("leads", apply=True)
    old, half, done = (env.tasks.docs.get(st.TRACKER_ITEMS, k) for k in ("old", "half", "done"))
    assert (old["due"], old["priority"], old["updated_at"]) == ("2026-11-26", "normal", base["updated_at"])
    assert (half["due"], half["priority"]) == ("2026-12-01", "normal")
    assert (done["due"], done["priority"]) == (None, None)
    assert t.fill_defaults("leads") == []


def test_reassigning_a_done_task_moves_the_credit(env):
    """Austin, 2026-12-26: ticked on the shop iPad for one person, switched to another two seconds later."""
    tid, day = "palmetto_2026-11-19_t1", datetime.date(2026, 11, 19)
    env.client.get("/v1/days/2026-11-19", headers=env.crew_h)
    _give(env, tid)
    env.tasks.complete("palmetto", tid, {"sid": auth.SHOP, "role": "crew"})
    credited = lambda: [p["name"] for p in summaries.shift_summary(env.tasks, "palmetto", day, "opening")["people"]]
    assert credited() == ["Dolce Johnson"]
    _give(env, tid, env.boss["id"])
    t = env.tasks.docs.get(st.TASKS, tid)
    assert (t["assignee_id"], t["completed_by"], t["ticked_by"]) == (env.boss["id"], env.boss["id"], auth.SHOP)
    assert credited() == ["Lee Manager"]
    env.tasks.docs.set(st.TASKS, tid, {"completed_by": env.crew["id"]}, merge=True)  # a record from before this rule
    _give(env, tid, env.boss["id"])
    assert credited() == ["Lee Manager"]  # picking the same person again repairs it
    env.tasks.assign("palmetto", [tid], None, {"sid": auth.SHOP})
    assert credited() == ["Lee Manager"]  # nobody new to credit
    open_task = "palmetto_2026-11-19_t2"
    _give(env, open_task)
    assert env.tasks.docs.get(st.TASKS, open_task)["completed_by"] is None


def _member(uid, name, inside=True):
    return {"id": uid, "names": [name], "in_channel": inside}


def test_each_person_in_adp_gets_one_slack_account_and_no_two_share_one(env):
    tasks = env.tasks
    add = lambda store, name: tasks.save_staff(store, {"name": name}, "test")
    ann, twin, left = add("palmetto", "Ann Reyes"), add("palmetto", "Katherine Example"), add("palmetto", "Gone Person")
    for s in (env.crew, ann, twin):
        tasks.docs.set(st.STAFF, s["id"], {"adp_active": True}, merge=True)
    members = [_member("U1", "Dolce Johnson"), _member("U2", "Ann Reyes"), _member("U3", "Kat E."),
               _member("U4", "Gone Person", False), _member("U5", "Somebody Else", False)]
    assert slack_people.link(tasks, "palmetto", lambda s: members) == {"linked": 2, "unlinked": 1}
    saved = lambda s: tasks.docs.get(st.STAFF, s["id"]).get("slack_id")
    assert (saved(env.crew), saved(ann), saved(twin), saved(left)) == ("U1", "U2", None, None)  # only people ADP employs
    seen = slack_people.overview(tasks, "palmetto", members)
    assert seen["people"] == [twin["id"]] and seen["strangers"] == ["U3"]

    with pytest.raises(svc.Invalid, match="already Ann Reyes's"):
        tasks.save_staff("palmetto", {**twin, "slack_id": "U2"}, "test")
    tasks.save_staff("palmetto", {**twin, "slack_id": "U3"}, "test")
    seen = slack_people.overview(tasks, "palmetto", members)
    assert seen["people"] == [] and seen["strangers"] == []
    tasks.save_staff("palmetto", {"id": twin["id"], "name": "Katherine Example"}, "test")
    assert saved(twin) == "U3"  # an edit that does not mention Slack keeps it
    assert slack_people.overview(tasks, "palmetto", members[:2])["people"] == [twin["id"]]  # their account left Slack

    # The same person in a second store keeps their one account; anyone else there is refused.
    tasks.put_store(dataclasses.replace(tasks.store("palmetto"), id="houston", name="Houston"))
    tasks.save_staff("houston", {"name": "Ann Reyes", "slack_id": "U2"}, "test")
    with pytest.raises(svc.Invalid):
        tasks.save_staff("houston", {"name": "Bo Tran", "slack_id": "U2"}, "test")


def test_managers_see_slack_accounts_and_a_failed_read_says_so(env, monkeypatch):
    monkeypatch.setattr(slack_people, "read_members", lambda store: [_member("U1", "Dolce Johnson")])
    assert env.client.get("/v1/slack-people", headers=env.crew_h).status_code == 403
    assert env.client.get("/v1/slack-people", headers=env.boss_h).get_json()["accounts"] == [{"id": "U1", "name": "Dolce Johnson"}]

    def down(store):
        raise OSError("down")
    monkeypatch.setattr(slack_people, "read_members", down)
    r = env.client.get("/v1/slack-people", headers=env.boss_h)
    assert r.status_code == 400 and "Slack could not be read" in r.get_json()["error"]


def test_slack_accounts_lists_this_stores_people_first_with_the_internal_token(env):
    client, tasks = env.client, env.tasks
    tasks.save_staff("houston", {"name": "Ann Reyes", "slack_id": "U2"}, "test")
    tasks.save_staff("palmetto", {"name": "Kit Vale", "slack_id": "U3"}, "test")
    url = "/internal/stores/palmetto/slack-accounts"
    assert client.get(url).status_code == 401
    got = client.get(url, headers={"Authorization": f"Bearer {INTERNAL}"}).get_json()["accounts"]
    assert [a["slack_id"] for a in got if a["slack_id"] in ("U2", "U3")] == ["U3", "U2"]
