"""Slack ↔ Store Tasks bridge. The Tasks API knows nothing about Slack; this service does.

    Tasks → Slack   POST /events             Pub/Sub push; a duty summary → a post in the store channel
    Slack → Tasks   POST /slack/commands     /task text                  → the task form (task_flow.py)
                    POST /slack/interactions message shortcut "Make this a task", and the form's presses
                    POST /internal/slack/work  the form's slow steps, sent by this service to itself
    Console → Slack /internal/{channels,members,summary,users,message,messages}  (internal token)
    Tasks → Slack   /internal/{reviews,social,owner}  customer reviews, Instagram posts and alerts; answers once Slack has the post

Config (env): SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, STORE_TASKS_API_URL,
STORE_TASKS_INTERNAL_TOKEN, STORE_TASKS_PUSH_TOKEN, STORE_TASKS_SLACK_CHANNELS
(JSON ``{"<store>": "<channel id>"}``), STORE_TASKS_APP_URL (link shown in posts),
STORE_TASKS_SLACK_URL (this service), STORE_TASKS_GEMINI_TOKEN (task suggestions).
"""

from __future__ import annotations

import base64
import datetime
import functools
import hashlib
import hmac
import http.client
import json
import logging
import os
import pathlib
import re
import threading
import time
import zlib
import urllib.error
import urllib.parse
import urllib.request

from flask import Flask, jsonify, request

from cloud.store_tasks import store as st
from cloud.store_tasks.slack_names import match
from cloud.store_tasks_slack import task_flow, task_views

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("store_tasks_slack")

# The Texas monthly-recognition channel (the value migration 111 seeds).
RECOGNITION_CHANNEL = "C0CMW6XM79P"
PROFILES = pathlib.Path(__file__).resolve().parents[2] / "agents/bhaga/knowledge-base/store-profiles"

MAX_SKEW_SECONDS = 300
SHORTCUT = "make_task"
# How long an event may wait in the queue. Separate from summaries.TOO_LATE, which is how late one may be sent.
STALE_SECONDS = 3600  # an event retried longer than this is old news: dropped, never posted late
MEMBERS_TTL_SECONDS = 3600
# Slack answers that a retry cannot fix (someone has to invite the bot or fix the config).
PERMANENT = {"channel_not_found", "not_in_channel", "is_archived", "invalid_auth", "account_inactive",
             "token_revoked", "missing_scope", "no_text", "msg_too_long"}

# One is picked per store, day and shift, by how far along the list is.
HEADLINES = {
    "all": ("all wrapped! 🎉", "nailed it! 🎉", "every box checked! 🙌", "outstanding work! 🌟"),
    "most": ("so close, final push! 💪", "big progress, nearly there! 🎉", "strong work, just a few to go! ✨"),
    "some": ("nice momentum, let's finish strong! 💪", "good progress, keep it rolling! ✨"),
    "none": ("let's build momentum! ✨", "time to get the first wins! 💪"),
}
SHIFT_EMOJI = {"opening": "🌅", "shift_change": "🔄", "closing": "🌙"}
THANKS = ("Way to go, team! 🎉 You made someone's day.", "Amazing work, team! 🙌 This is what it's all about.",
          "Thank you, team! 🌟 Guests notice the care you put in.")
MAX_QUOTE = 1500  # Slack refuses a section over 3,000 characters
MAX_CAPTION = 160
MAX_BLOCKS = 50
# Google's rules: ask, never push, and never ask for a particular rating.
NUDGE = "🌱 _Keep it a soft nudge, never a push: “We'd love to hear how it was on Google.” There's a script by the POS._"
CHEERS = ("Awesome work!", "Fantastic teamwork!", "Thank you, team!", "Way to go!")
MOST = 0.8
_members: dict = {"at": 0.0, "rows": []}
_people: dict = {"at": 0.0, "rows": []}
WORK_SECONDS = 60


class SlackError(RuntimeError):
    def __init__(self, method: str, code: str) -> None:
        super().__init__(f"slack {method}: {code}")
        self.code = code


def internal_access(kind: str) -> dict[str, str]:
    """The only places the internal token can read ("history") or post to ("post") through this
    bridge: the recognition channel and each store's crew channels; posting also reaches the
    drafts channel, the operator's DM and, in ``/internal/message``, any channel the bot is in. Crew ids come from the store profiles' ``slack`` block."""
    out, extra = {"recognition": RECOGNITION_CHANNEL}, {}
    for store in ("palmetto", "houston"):
        slack = json.loads((PROFILES / f"{store}.json").read_text())["slack"]
        out[f"{store}_running"] = slack["running_channel"]["id"]
        out[f"{store}_coverage"] = slack["shift_coverage_channel"]["id"]
        extra[f"{store}_drafts"] = slack["drafts_channel"]["id"]
        extra[f"{store}_operator_dm"] = slack["operator_user_id"]
    return {**out, **extra} if kind == "post" else out


def channels() -> dict[str, str]:
    return json.loads(os.environ.get("STORE_TASKS_SLACK_CHANNELS") or "{}")


def store_for_channel(channel_id: str) -> str | None:
    return next((s for s, c in channels().items() if c == channel_id), None)


def signed_by_slack(body: bytes, timestamp: str, signature: str, now: float | None = None) -> bool:
    secret = os.environ.get("SLACK_SIGNING_SECRET", "")
    if not secret or not timestamp.isdigit() or abs((now or time.time()) - int(timestamp)) > MAX_SKEW_SECONDS:
        return False
    want = "v0=" + hmac.new(secret.encode(), b"v0:" + timestamp.encode() + b":" + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(want, signature)


def _post_json(url: str, token: str, payload: dict) -> dict:
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=utf-8"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())


def slack_post(channel: str, text: str, thread_ts: str | None = None, blocks: list[dict] | None = None) -> str:
    """``blocks`` lay the message out; ``text`` is then what the notification shows."""
    out = _post_json("https://slack.com/api/chat.postMessage", os.environ["SLACK_BOT_TOKEN"],
                     {"channel": channel, "text": text, "thread_ts": thread_ts, "unfurl_links": False,
                      **({"blocks": blocks} if blocks else {})})
    if not out.get("ok"):
        raise SlackError("chat.postMessage", out.get("error") or "unknown")
    return out.get("ts", "")


def slack_members() -> list[dict]:
    """People in the workspace as ``{"id", "names"}``, read at most hourly."""
    if _members["rows"] and time.time() - _members["at"] < MEMBERS_TTL_SECONDS:
        return _members["rows"]
    rows, cursor = [], ""
    while True:
        req = urllib.request.Request(
            "https://slack.com/api/users.list?" + urllib.parse.urlencode({"limit": 200, "cursor": cursor}),
            headers={"Authorization": f"Bearer {os.environ['SLACK_BOT_TOKEN']}"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            page = json.loads(resp.read().decode())
        if not page.get("ok"):
            raise SlackError("users.list", page.get("error") or "unknown")
        for m in page.get("members") or []:
            if m.get("deleted") or m.get("is_bot") or m.get("id") == "USLACKBOT":
                continue
            prof = m.get("profile") or {}
            rows.append({"id": m["id"], "names": [n for n in (prof.get("real_name"), prof.get("display_name")) if n]})
        cursor = (page.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            break
    _members.update(at=time.time(), rows=rows)
    return rows


def _escape(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def list_link(app_url: str, event: dict) -> str:
    """The app opened on this summary's store, day and list."""
    query = urllib.parse.urlencode({"store": event["store"], "date": event["date"], "shift": event["shift"]})
    return f"{app_url.rstrip('/')}/?{query}"


def format_summary(event: dict, members: list[dict], app_url: str = "") -> str:
    """A shift's duties: how far along, who did them, what is left."""
    done, total = event["done"], event["total"]
    left = total - done
    stage = "all" if not left else "none" if not done else "most" if done / total >= MOST else "some"
    seed = zlib.crc32(f"{event['store']}{event['date']}{event['shift']}".encode())
    lines = [f"{SHIFT_EMOJI.get(event['shift'], '📋')} *{event['label']} Duties: {HEADLINES[stage][seed % len(HEADLINES[stage])]}*",
             f"✅ Checklist: {done}/{total} done today, {left} left."]
    people = []
    for p in event.get("people") or []:
        uid = p.get("slack_id") or match(p, members)  # the saved account; by name until there is one
        people.append(f"{f'<@{uid}>' if uid else _escape(p['name'])} {p['done']}")
    if people:
        lines.append(f"👏 Shoutouts: {', '.join(people)}. {CHEERS[seed % len(CHEERS)]}")
    elif not done:
        lines.append("⏳ No check-offs yet. Tick tasks as you go so the team gets the credit!")
    titles = event.get("left") or []
    if titles:
        more = left - len(titles)
        lines.append("📝 Still to do:\n" + "\n".join(f"• {_escape(t)}" for t in titles) + (f"\n…and {more} more" if more > 0 else ""))
    if app_url:
        lines.append(f"🔗 <{_escape(list_link(app_url, event))}|Open the {_escape(event['label'])} list>")
    return "\n".join(lines)


def channel_members(channel: str) -> set[str]:
    ids, cursor = set(), ""
    while True:
        req = urllib.request.Request(
            "https://slack.com/api/conversations.members?" + urllib.parse.urlencode({"channel": channel, "limit": 200, "cursor": cursor}),
            headers={"Authorization": f"Bearer {os.environ['SLACK_BOT_TOKEN']}"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            page = json.loads(resp.read().decode())
        if not page.get("ok"):
            raise SlackError("conversations.members", page.get("error") or "unknown")
        ids.update(page.get("members") or [])
        cursor = (page.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            return ids


def bot_channels() -> list[dict]:
    """Channels the bot is in, private ones included: the only places it can post."""
    rows, cursor = [], ""
    while True:
        req = urllib.request.Request("https://slack.com/api/users.conversations?" + urllib.parse.urlencode(
            {"types": "public_channel,private_channel", "exclude_archived": "true", "limit": 200, "cursor": cursor}),
            headers={"Authorization": f"Bearer {os.environ['SLACK_BOT_TOKEN']}"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            page = json.loads(resp.read().decode())
        if not page.get("ok"):
            raise SlackError("users.conversations", page.get("error") or "unknown")
        rows += [{"id": c["id"], "name": c["name"]} for c in page.get("channels") or []]
        cursor = (page.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            return sorted(rows, key=lambda c: c["name"])


def _slack_get(method: str, query: dict) -> dict:
    req = urllib.request.Request(
        f"https://slack.com/api/{method}?" + urllib.parse.urlencode({k: v for k, v in query.items() if v}),
        headers={"Authorization": f"Bearer {os.environ['SLACK_BOT_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        page = json.loads(resp.read().decode())
    if not page.get("ok"):
        raise SlackError(method, page.get("error") or "unknown")
    return page


def slack_users() -> list[dict]:
    """People in the workspace with the email the console matches gift-card recipients on."""
    rows, cursor = [], ""
    while True:
        page = _slack_get("users.list", {"limit": 200, "cursor": cursor})
        for m in page.get("members") or []:
            if m.get("deleted") or m.get("is_bot") or m.get("id") == "USLACKBOT":
                continue
            prof = m.get("profile") or {}
            rows.append({"id": m["id"], "username": prof.get("real_name") or prof.get("display_name") or m.get("name") or "",
                         "email": prof.get("email") or ""})
        cursor = (page.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            return rows


def channel_messages(channel: str, thread_ts: str, oldest: str, cursor: str) -> dict:
    """One page of a channel's messages, or of one thread when ``thread_ts`` is given."""
    query = {"channel": channel, "limit": 100, "cursor": cursor, "oldest": oldest}
    page = (_slack_get("conversations.replies", {**query, "ts": thread_ts}) if thread_ts
            else _slack_get("conversations.history", query))
    rows = [{"ts": m["ts"], "user": "" if m.get("bot_id") else m.get("user", ""), "text": m.get("text", ""),
             "thread_ts": m.get("thread_ts", ""), "reply_count": m.get("reply_count", 0)}
            for m in page.get("messages") or []]
    return {"messages": rows, "next_cursor": (page.get("response_metadata") or {}).get("next_cursor") or ""}


def written_since(channel: str, since: str) -> str:
    """Everything written in a channel since a time, as one text."""
    oldest, cursor, out = str(datetime.datetime.fromisoformat(since).timestamp()), "", []
    while True:
        page = channel_messages(channel, "", oldest, cursor)
        out += [m["text"] for m in page["messages"]]
        cursor = page["next_cursor"]
        if not cursor:
            return "\n".join(out)


def _age_seconds(message: dict) -> float:
    try:
        # Pub/Sub sends up to nanoseconds; seconds are enough here.
        at = datetime.datetime.fromisoformat(message["publishTime"][:19] + "+00:00")
    except (KeyError, TypeError, ValueError):
        return 0.0
    return time.time() - at.timestamp()


def slack_call(method: str, payload: dict) -> dict:
    out = _post_json(f"https://slack.com/api/{method}", os.environ["SLACK_BOT_TOKEN"], payload)
    if not out.get("ok"):
        detail = (out.get("response_metadata") or {}).get("messages")  # which field of a form Slack refused
        if detail:
            log.error("store-tasks-slack slack refused method=%s detail=%s", method, detail)
        raise SlackError(method, out.get("error") or "unknown")
    return out


def slack_people() -> list[dict]:
    """``slack_users``, read at most hourly."""
    if not _people["rows"] or time.time() - _people["at"] >= MEMBERS_TTL_SECONDS:
        _people.update(rows=slack_users(), at=time.time())
    return _people["rows"]


def tasks_api(path: str, payload: dict) -> dict:
    """The Tasks API. A refusal meant for the person comes back as ``ApiRefused`` with its words."""
    try:
        return _post_json(os.environ["STORE_TASKS_API_URL"].rstrip("/") + path, os.environ["STORE_TASKS_INTERNAL_TOKEN"], payload)
    except urllib.error.HTTPError as e:
        if e.code not in (403, 404):
            raise
        said = json.loads(e.read().decode() or "{}").get("error") or "not found"
        raise task_flow.ApiRefused(task_views.sentence(said.removeprefix("not found: "))) from e


def work_later(kind: str, **what) -> None:
    """Hand slow work to a request of its own: after answering, Cloud Run gives this one no more CPU.
    The request is on its way before this returns; a thread only waits for its answer."""
    url = urllib.parse.urlsplit(os.environ["STORE_TASKS_SLACK_URL"])
    kind_of = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    conn = kind_of(url.netloc, timeout=WORK_SECONDS)
    conn.request("POST", "/internal/slack/work", json.dumps({"kind": kind, **what}), {
        "Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}", "Content-Type": "application/json"})

    def wait():
        try:
            status = conn.getresponse().status
            if status != 200:
                log.error("store-tasks-slack fail reason=task_work kind=%s status=%s", kind, status)
        except Exception as e:
            log.error("store-tasks-slack fail reason=task_work kind=%s err=%r", kind, e)
        finally:
            conn.close()

    threading.Thread(target=wait, daemon=True).start()


def store_of(channel: str) -> str | None:
    """The store whose crew channel this is."""
    crew = {c: name.split("_")[0] for name, c in internal_access("history").items() if name != "recognition"}
    return store_for_channel(channel) or crew.get(channel)


def task_forms() -> task_flow.Flow:
    docs = st.MemoryStore() if os.environ.get("STORE_TASKS_BACKEND") == "memory" else st.FirestoreStore()
    return task_flow.Flow(docs, slack_call, _slack_get, tasks_api, slack_people, work_later, os.environ.get("STORE_TASKS_APP_URL", ""),
                          store_of)


def format_review(r: dict, store_name: str) -> str:
    """One customer review for the team. Never names staff and never blames anyone.

    Every post has the bonus: that this review earns it, or else how one does. It never says who was on
    shift: punches may still be fixed, and payroll splits it by the final ones."""
    stars = r.get("rating")
    head = f"{'⭐' * stars + ' ' if stars else ''}*New {_escape(r['source'].title())} review · {_escape(store_name)}*"
    said = " ".join((r.get("comment") or "").split())
    if len(said) > MAX_QUOTE:
        said = said[:MAX_QUOTE].rstrip() + "…"  # the link has all of it
    quote = f"> “{_escape(said)}” – {_escape(r['reviewer'])}" if said else f"> {_escape(r['reviewer'])} left a rating without a comment"
    seed = zlib.crc32(r["id"].encode())
    if stars == 5:
        note = THANKS[seed % len(THANKS)]
    elif stars == 4:
        note = "Thank you, team! So close to a 5. *What would have made it one?* Share ideas in the thread 💜"
    elif stars:
        note = ("Not the visit we want for our guests. Let's understand what happened and do better next time.\n"
                "*What could have caused this, and what would help?* Share ideas in the thread 💜")
    else:
        note = ""
    money = ""
    if r.get("bonus"):
        money = f"💵 If you were on shift when it was posted, you're sharing *${r['bonus']}*."
    elif r.get("pool"):
        start = r.get("pool_from")
        when = f"From {datetime.date.fromisoformat(start):%B %-d}, every" if start else "Every"
        money = f"💵 {when} 5-star review means *${r['pool']}* shared by the crew on shift."
    link = f"<{_escape(r['url'])}|See this review on Google Maps>" if r.get("url") else ""
    return "\n\n".join(part for part in (f"{head}\n{quote}", note, money, link) if part)


def review_texts(event: dict) -> tuple[list[str], str]:
    """Each review's text, and the reminder that closes the post ("" when every review in it is low)."""
    happy = any((r.get("rating") or 0) >= 4 for r in event["reviews"])
    return [format_review(r, event["store_name"]) for r in event["reviews"]], NUDGE if happy else ""


def review_blocks(event: dict) -> list[dict] | None:
    """A line after each review, so ones posted back to back stay apart. None when Slack would refuse that many."""
    texts, nudge = review_texts(event)
    blocks: list[dict] = []
    for i, text in enumerate(texts):
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": text}})
        if nudge and i == len(texts) - 1:
            blocks.append({"type": "context", "elements": [{"type": "mrkdwn", "text": nudge}]})
        blocks.append({"type": "divider"})
    return blocks if len(blocks) <= MAX_BLOCKS else None


SOCIAL_KINDS = {"reel": "Reel", "carousel": "Carousel", "image": "Photo", "story": "Story"}


def format_social(event: dict) -> str:
    """The new Instagram posts of one check, each with its creator, first words and link."""
    n = len(event["posts"])
    lines = [f"📸 *{f'{n} new posts' if n > 1 else 'New post'} on Instagram · {_escape(event['store_name'])}*"]
    for p in event["posts"]:
        said = " ".join((p.get("caption") or "").split())
        said = said[:MAX_CAPTION].rstrip() + "…" if len(said) > MAX_CAPTION else said
        numbers = " · ".join(f"{p[k]:,} {k}" for k in ("views", "likes") if p.get(k))
        kind = SOCIAL_KINDS[p["type"]]
        lines.append(f"*@{_escape(p['by'])}* · {f'<{_escape(p['url'])}|{kind}>' if p.get('url') else kind}{f' · {numbers}' if numbers else ''}"
                     + (f"\n> {_escape(said)}" if said else ""))
    return "\n\n".join(lines)


def review_channel(event: dict) -> str | None:
    """The channel picked in the console, else drafts: never the crew's by default."""
    return event.get("channel") or internal_access("post").get(f"{event.get('store')}_drafts")


def format_event(event: dict) -> str | None:
    """Slack text for an event. Only duty summaries and customer reviews post; every other event would be noise."""
    if event.get("type") == "reviews.new":
        texts, nudge = review_texts(event)
        return "\n\n\n".join(texts) + (f"\n\n{nudge}" if nudge else "")
    if event.get("type") != "shift.summary":
        return None
    try:
        members = slack_members()
    except Exception as e:  # names instead of tags; the summary still goes out
        log.error("store-tasks-slack fail reason=members err=%r", e)
        members = []
    return format_summary(event, members, os.environ.get("STORE_TASKS_APP_URL", ""))


def create_app(flow: task_flow.Flow | None = None) -> Flask:
    app = Flask(__name__)
    forms = functools.cache(lambda: flow or task_forms())  # opened on first use

    @app.get("/health")
    def health():
        return jsonify(ok=True, service="store-tasks-slack")

    @app.post("/events")
    def events():
        want = os.environ.get("STORE_TASKS_PUSH_TOKEN", "")
        if len(want) < 24 or not hmac.compare_digest(request.args.get("token", ""), want):
            return jsonify(error="unauthorized"), 401
        message = (request.get_json(silent=True) or {}).get("message") or {}
        try:
            event = json.loads(base64.b64decode(message.get("data") or "e30="))
        except ValueError:
            return jsonify(ok=True, skipped="bad payload")  # ack: a retry cannot fix it
        if _age_seconds(message) > STALE_SECONDS:
            return jsonify(ok=True, skipped="too old")
        channel = event.get("channel") or channels().get(event.get("store") or "")
        text = format_event(event) if channel and event.get("type") != "reviews.new" else None  # those come to /internal/reviews
        if not channel or not text:
            return jsonify(ok=True, skipped="no channel or nothing to post")
        try:
            slack_post(channel, text)
        except Exception as e:
            log.error("store-tasks-slack fail reason=post type=%s store=%s err=%r", event.get("type"), event.get("store"), e)
            if isinstance(e, SlackError) and e.code in PERMANENT:
                return jsonify(ok=True, skipped=e.code)  # ack: logged once, and never a pile of late posts
            return jsonify(error="post failed"), 502  # Pub/Sub retries
        return jsonify(ok=True)

    def internal() -> bool:
        want = os.environ.get("STORE_TASKS_INTERNAL_TOKEN", "")
        got = request.headers.get("Authorization", "").removeprefix("Bearer ")
        return len(want) >= 24 and hmac.compare_digest(got, want)

    @app.get("/internal/channels")
    def list_channels():
        if not internal():
            return jsonify(error="unauthorized"), 401
        return jsonify(channels=bot_channels(), defaults=channels(),
                       recognition=[internal_access("history")["recognition"]])

    @app.get("/internal/members")
    def list_members():
        """Everyone in Slack, and whether they are in the store's channel."""
        if not internal():
            return jsonify(error="unauthorized"), 401
        channel = channels().get(request.args.get("store", ""))
        inside = channel_members(channel) if channel else set()
        return jsonify(members=[{**m, "in_channel": m["id"] in inside} for m in slack_members()])

    @app.get("/internal/users")
    def list_users():
        if not internal():
            return jsonify(error="unauthorized"), 401
        try:
            return jsonify(users=slack_users())
        except SlackError as e:
            return jsonify(error=f"Slack said {e.code}"), 502

    @app.get("/internal/messages")
    def list_messages():
        if not internal():
            return jsonify(error="unauthorized"), 401
        a = request.args
        if not a.get("channel"):
            return jsonify(error="channel is required"), 400
        if a["channel"] not in internal_access("history").values():
            return jsonify(error="That channel's history is not available here."), 403
        try:
            return jsonify(channel_messages(a["channel"], a.get("thread_ts", ""), a.get("oldest", ""), a.get("cursor", "")))
        except SlackError as e:
            return jsonify(error=f"Slack said {e.code}"), 502

    @app.post("/internal/message")
    def send_message():
        """An automation post the operator asked for in the console; the console picks the channel."""
        if not internal():
            return jsonify(error="unauthorized"), 401
        b = request.get_json(silent=True) or {}
        if not b.get("channel") or not str(b.get("text") or "").strip():
            return jsonify(error="channel and text are required"), 400
        try:
            if b["channel"] not in internal_access("post").values() and b["channel"] not in {c["id"] for c in bot_channels()}:
                return jsonify(error="Posting to that channel is not allowed here."), 403
            return jsonify(ts=slack_post(b["channel"], b["text"], b.get("thread_ts") or None))
        except SlackError as e:
            return jsonify(error=f"Slack said {e.code}"), 502

    @app.post("/internal/reviews")
    def post_reviews():
        """Post new reviews; answers once Slack has them. On another try, ones already in the channel are left out."""
        if not internal():
            return jsonify(error="unauthorized"), 401
        event = {**(request.get_json(silent=True) or {}), "type": "reviews.new"}
        channel = review_channel(event)
        try:
            if event.get("again"):
                there = written_since(channel, event["since"])
                event["reviews"] = [r for r in event["reviews"] if not (r.get("url") and _escape(r["url"]) in there)]
            if event["reviews"]:
                slack_post(channel, format_event(event), blocks=review_blocks(event))
        except Exception as e:
            log.error("store-tasks-slack fail reason=review_post store=%s channel=%s err=%r", event.get("store"), channel, e)
            return jsonify(error=f"Slack said {e.code}" if isinstance(e, SlackError) else "Slack could not be reached"), 502
        return jsonify(ok=True)

    @app.post("/internal/social")
    def post_social():
        """Post new Instagram posts; answers once Slack has them. On another try, ones already in the channel are left out."""
        if not internal():
            return jsonify(error="unauthorized"), 401
        event = request.get_json(silent=True) or {}
        channel = review_channel(event)
        try:
            if event.get("again"):
                there = written_since(channel, event["since"])
                event["posts"] = [p for p in event["posts"] if not (p.get("url") and _escape(p["url"]) in there)]
            if event["posts"]:
                slack_post(channel, format_social(event))
        except Exception as e:
            log.error("store-tasks-slack fail reason=social_post store=%s channel=%s err=%r", event.get("store"), channel, e)
            return jsonify(error=f"Slack said {e.code}" if isinstance(e, SlackError) else "Slack could not be reached"), 502
        return jsonify(ok=True)

    @app.post("/internal/owner")
    def tell_owner():
        """A direct message to the owner: something stopped working, or works again."""
        if not internal():
            return jsonify(error="unauthorized"), 401
        text = str((request.get_json(silent=True) or {}).get("text") or "").strip()
        if not text:
            return jsonify(error="text is required"), 400
        try:
            return jsonify(ts=slack_post(internal_access("post")["palmetto_operator_dm"], text))
        except SlackError as e:
            log.error("store-tasks-slack fail reason=owner err=%r", e)
            return jsonify(error=f"Slack said {e.code}"), 502

    @app.post("/internal/summary")
    def summary():
        """The console's preview, and its test send when ``channel`` is given."""
        if not internal():
            return jsonify(error="unauthorized"), 401
        b = request.get_json(silent=True) or {}
        event = {**(b.get("event") or {}), "type": "shift.summary"}
        text = format_event(event)
        if b.get("channel") and b["channel"] != internal_access("post")["palmetto_drafts"]:
            return jsonify(error="Test sends go to the drafts channel only."), 403
        if b.get("channel"):
            try:
                slack_post(b["channel"], f"_Test of the {event['label']} summary_\n{text}")
            except SlackError as e:
                return jsonify(error=f"Slack said {e.code}"), 502
        names = {m["id"]: m["names"][0] for m in slack_members() if m["names"]}
        return jsonify(text=re.sub(r"<@(\w+)>", lambda m: "@" + names.get(m[1], m[1]), text))

    def verified() -> bool:
        return signed_by_slack(request.get_data(), request.headers.get("X-Slack-Request-Timestamp", ""),
                               request.headers.get("X-Slack-Signature", ""))

    @app.post("/slack/commands")
    def commands():
        if not verified():
            return jsonify(error="bad signature"), 401
        f = request.form
        try:
            forms().from_command(f.get("trigger_id", ""), f.get("user_id", ""), f.get("channel_id", ""), f.get("text", "").strip())
        except Exception as e:
            log.error("store-tasks-slack fail reason=task_open user=%s err=%r", f.get("user_id"), e)
            return jsonify(response_type="ephemeral", text="The task form did not open. Try again.")
        return "", 200

    @app.post("/slack/interactions")
    def interactions():
        if not verified():
            return jsonify(error="bad signature"), 401
        payload = json.loads(request.form.get("payload") or "{}")
        kind = payload.get("type")
        try:
            if kind == "message_action" and payload.get("callback_id") == SHORTCUT:
                forms().from_message(payload)
            elif kind == "block_actions":
                forms().pressed(payload)
            elif kind == "view_submission":
                answer = forms().sent(payload)
                return jsonify(answer) if answer else ("", 200)
            elif kind == "view_closed":
                forms().closed(payload)
        except Exception as e:
            log.error("store-tasks-slack fail reason=task_%s user=%s err=%r", kind, (payload.get("user") or {}).get("id"), e)
            if kind == "view_submission":
                return jsonify(error="try again"), 500  # Slack keeps the form open and says it had trouble
        return "", 200

    @app.post("/internal/slack/work")
    def work():
        if not internal():
            return jsonify(error="unauthorized"), 401
        b = request.get_json(silent=True) or {}
        forms().work(b["kind"], b["form"])
        return jsonify(ok=True)

    return app
