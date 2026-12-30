"""The Slack task form, step by step: open → AI fills it → the person reviews → tasks are made.

Slack gives three seconds to open a form or answer a press, so slow work (reading the thread, the model,
the Tasks API) runs in a request of its own (``later``) and then updates the form that is already open.
What is on a form is kept in ``slack_forms`` while it is open: Slack's own hidden field is too small.
"""

from __future__ import annotations

import json
import logging
import re
import uuid
from typing import Callable

from cloud.store_tasks import store as st
from cloud.store_tasks_slack import task_ai, task_views as tv

log = logging.getLogger("store_tasks_slack")

READING, OPEN, SENDING = "reading", "open", "sending"
NOT_HERE = "Store Tasks doesn't know this Slack account yet. Ask a manager to link it in Manage → People."
TRY_AGAIN = "Store Tasks could not be reached. Try again; nothing is added twice."
AI_FAILED = "Suggestions weren't available, so this is just the message text."
ONLY_MESSAGE = "I'm not in this conversation, so only the message you picked was read."
MAX_CHAT = 12000
# Slack answers that mean the bot cannot post there; the person is told directly instead.
CANNOT_POST = {"not_in_channel", "channel_not_found", "is_archived", "restricted_action"}
_MENTION = re.compile(r"<@([UW][A-Z0-9]+)(?:\|[^>]*)?>")
_LINK = re.compile(r"<((?:https?|mailto):[^|>]+)(?:\|([^>]*))?>")
_OTHER = re.compile(r"<[#!][^|>]*(?:\|([^>]*))?>")


def permalink(domain: str, channel: str, ts: str, thread_ts: str | None) -> str:
    link = f"https://{domain}.slack.com/archives/{channel}/p{ts.replace('.', '')}"
    return f"{link}?thread_ts={thread_ts}&cid={channel}" if thread_ts and thread_ts != ts else link


def readable(text: str, names: dict[str, str]) -> str:
    """Slack's markup as plain text."""
    text = _MENTION.sub(lambda m: "@" + names.get(m[1], "someone"), text or "")
    text = _LINK.sub(lambda m: m[1] if not m[2] or m[2] in m[1] else f"{m[2]} ({m[1]})", text)
    text = _OTHER.sub(lambda m: m[1] or "", text)
    return text.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").strip()


class Flow:
    """``call(method, payload)`` posts to Slack and ``get(method, query)`` reads; both raise on a Slack error.
    ``api(path, payload)`` is the Tasks API. ``users()`` lists people with their email. ``later(kind, **what)``
    runs ``work`` in another request; ``home(channel)`` is the store whose channel it is, if any."""

    def __init__(self, docs: st.DocStore, call: Callable, get: Callable, api: Callable, users: Callable,
                 later: Callable, app_url: str, home: Callable = lambda channel: None, suggest: Callable = task_ai.suggest) -> None:
        self.docs, self.call, self.get, self.api, self.users = docs, call, get, api, users
        self.later, self.app_url, self.home, self.suggest = later, app_url, home, suggest

    # ── forms ───────────────────────────────────────────────────────────────

    def _form(self, form_id: str) -> dict | None:
        return self.docs.get(st.SLACK_FORMS, form_id)

    def _keep(self, form: dict) -> None:
        self.docs.set(st.SLACK_FORMS, form["id"], form)

    def _show(self, form: dict, view: dict | None = None) -> None:
        try:
            self.call("views.update", {"view_id": form["root"], "view": view or tv.root(form, self.app_url)})
        except Exception as e:
            if getattr(e, "code", "") != "not_found":  # closed meanwhile: nobody to show it to
                raise

    def _start(self, trigger_id: str, kind: str, title: str, waiting: str, form: dict) -> None:
        opened = self.call("views.open", {"trigger_id": trigger_id, "view": tv.note(title, waiting)})
        form.update(id=uuid.uuid4().hex, root=opened["view"]["id"], state=READING)
        self._keep(form)
        self.later(kind, form=form["id"])

    def from_message(self, payload: dict) -> None:
        m, channel = payload.get("message") or {}, (payload.get("channel") or {}).get("id", "")
        ts, thread = m.get("ts", ""), m.get("thread_ts")
        self._start(payload["trigger_id"], "fill", "New task", ":hourglass_flowing_sand: Reading the conversation…", {
            "user": payload["user"]["id"], "channel": channel, "ts": ts, "thread": thread or ts,
            "source": f"{channel}-{ts}", "text": (m.get("text") or "")[:MAX_CHAT], "author": m.get("user") or "",
            "link": permalink((payload.get("team") or {}).get("domain", ""), channel, ts, thread)})

    def from_command(self, trigger_id: str, user: str, channel: str, text: str) -> None:
        self._start(trigger_id, "fill", "New task", ":hourglass_flowing_sand: One moment…", {
            "user": user, "channel": channel, "ts": "", "thread": None, "source": "", "text": text[:MAX_CHAT], "author": user, "link": ""})

    def from_receipt(self, payload: dict, ref: str) -> None:
        """Edit on a confirmation."""
        box = payload.get("container") or {}
        self._start(payload["trigger_id"], "load", "Edit task", ":hourglass_flowing_sand: Opening the task…", {
            "user": payload["user"]["id"], "ref": ref, "receipt": {
                "channel": box.get("channel_id"), "ts": box.get("message_ts"), "text": (payload.get("message") or {}).get("text", ""),
                "blocks": (payload.get("message") or {}).get("blocks") or []}})

    # ── slow work, in its own request ───────────────────────────────────────

    def work(self, kind: str, form_id: str) -> None:
        form = self._form(form_id)
        if form is None:
            return
        try:
            {"fill": self._fill, "load": self._load, "create": self._create, "save": self._save}[kind](form)
        except Exception as e:
            log.error("store-tasks-slack fail reason=task_%s form=%s user=%s err=%r", kind, form_id, form["user"], e)
            if form.get("drafts"):
                form.update(state=OPEN, problem=TRY_AGAIN)
                self._keep(form)
                self._show(form)
            else:
                self._show(form, tv.note("Something went wrong", TRY_AGAIN))
                self.docs.delete(st.SLACK_FORMS, form_id)

    def _who(self, form: dict) -> dict[str, str]:
        """Everyone's name by Slack id; the person's own email goes on the form for the Tasks API."""
        people = self.users()
        form["email"] = next((u["email"] for u in people if u["id"] == form["user"]), "")
        return {u["id"]: u["username"] for u in people}

    def _options(self, form: dict) -> bool:
        got = self.api("/internal/slack/options", {"user": form["user"], "email": form["email"], "source": form.get("source", "")})
        for p in got["projects"]:
            for person in p["people"]:
                person.pop("emails", None)  # not kept on the form
        form["options"] = {"projects": got["projects"], "stores": got["stores"]}
        form["made"] = got["made"]
        return bool(got["projects"] or got["stores"])

    def _fill(self, form: dict) -> None:
        names = self._who(form)
        if not self._options(form):
            self._show(form, tv.note("New task", NOT_HERE))
            self.docs.delete(st.SLACK_FORMS, form["id"])
            return
        chat, whole = self._chat(form, names)
        text = readable(form["text"], names)
        drafts, notices = [], [] if whole else [ONLY_MESSAGE]
        home = self.home(form["channel"])
        if text:
            try:
                drafts = self.suggest(chat, names.get(form["user"], "Someone"), form["options"], home, [t["title"] for t in form["made"]])
            except Exception as e:
                log.error("store-tasks-slack fail reason=task_ai form=%s err=%r", form["id"], e)
                notices.append(AI_FAILED)
        if not drafts and form["made"] and not notices:
            drafts = [task_ai.blank("d1", form["options"], f"store:{home}")]  # all of it is made: an empty form to add more
        if not drafts:
            line = " ".join(text.split())
            drafts = [task_ai.blank("d1", form["options"], f"store:{home}", title=line[:120], detail=text if len(line) > 120 else "")]
        for d in drafts:
            d["detail"] = "\n\n".join(x for x in (d["detail"], form["link"]) if x)
        form.update(drafts=drafts, notice=" ".join(notices), state=OPEN, text="")
        self._keep(form)
        self._show(form)

    def _chat(self, form: dict, names: dict[str, str]) -> tuple[str, bool]:
        """The thread as text, and whether all of it could be read."""
        rows, whole = [], True
        if form["thread"]:
            try:
                rows = self.get("conversations.replies", {"channel": form["channel"], "ts": form["thread"], "limit": 100}).get("messages") or []
            except Exception as e:
                log.info("store-tasks-slack thread not read channel=%s err=%r", form["channel"], e)
                whole = False
        if not any(m.get("ts") == form["ts"] for m in rows):
            rows.append({"ts": form["ts"], "user": form["author"], "text": form["text"]})
        lines = [f"{'PICKED ' if m.get('ts') == form['ts'] else ''}{names.get(m.get('user', ''), 'someone')}: {readable(m.get('text', ''), names)}"
                 for m in rows if m.get("text")]
        chat = "\n".join(lines)
        if len(chat) > MAX_CHAT:  # a very long thread: the picked message, and the latest replies
            picked = next(x for x in lines if x.startswith("PICKED "))
            chat = f"{picked[:MAX_CHAT // 2]}\n…\n{chat[-MAX_CHAT // 2:]}"
        return chat, whole

    def _load(self, form: dict) -> None:
        self._who(form)
        self._options(form)
        try:
            draft = self.api("/internal/slack/task", {"user": form["user"], "email": form["email"], "ref": form["ref"]})["draft"]
        except ApiRefused as e:
            self._show(form, tv.note("Edit task", str(e)))
            self.docs.delete(st.SLACK_FORMS, form["id"])
            return
        form.update(drafts=[{**task_ai.blank("edit", form["options"], draft["list"]), **draft}], state=OPEN)
        self._keep(form)
        self._show(form)

    def _create(self, form: dict) -> None:
        got = self.api("/internal/slack/tasks", {"user": form["user"], "email": form["email"], "form": form["id"],
                                                 "source": form["source"], "drafts": form["drafts"]})
        if self._refused(form, got):
            return
        self.docs.delete(st.SLACK_FORMS, form["id"])
        log.info("store-tasks-slack tasks made=%d user=%s source=%s", len(got["tasks"]), form["user"], form["source"])
        self._confirm(form, got["tasks"])
        self._show(form, tv.done(got["tasks"], self.app_url))

    def _save(self, form: dict) -> None:
        got = self.api("/internal/slack/task", {"user": form["user"], "email": form["email"], "ref": form["ref"], "draft": form["drafts"][0]})
        if self._refused(form, got):
            return
        self.docs.delete(st.SLACK_FORMS, form["id"])
        box = form["receipt"]
        if box["channel"] and box["ts"]:
            try:
                self.call("chat.update", {"channel": box["channel"], "ts": box["ts"], "text": box["text"],
                                          "blocks": tv.replace_in_receipt(box["blocks"], got["tasks"][0], self.app_url)})
            except Exception as e:  # the task is saved; only the old message still reads as before
                log.error("store-tasks-slack fail reason=receipt_update ref=%s err=%r", form["ref"], e)
        self._show(form, tv.done(got["tasks"], self.app_url, saved=True))

    def _refused(self, form: dict, got: dict) -> bool:
        if not got.get("errors"):
            return False
        form.update(state=OPEN, errors=got["errors"], problem="Nothing was saved. Fix the task marked below." if len(form["drafts"]) > 1 else None)
        self._keep(form)
        self._show(form)
        return True

    def _confirm(self, form: dict, tasks: list[dict]) -> None:
        """Store tasks are announced where they came from; a private project's only to the person who made them."""
        for private in (False, True):
            some = [t for t in tasks if t["private"] is private]
            if not some:
                continue
            text, blocks = tv.receipt(some, form["user"], self.app_url)
            places = [form["user"]] if private else [form["channel"], form["user"]]
            for n, channel in enumerate(places):
                try:
                    self.call("chat.postMessage", {"channel": channel, "text": text, "blocks": blocks, "unfurl_links": False,
                                                   **({"thread_ts": form["thread"]} if channel == form["channel"] and form["thread"] else {})})
                    break
                except Exception as e:
                    if getattr(e, "code", "") not in CANNOT_POST or n == len(places) - 1:
                        # The tasks exist and the form says so; only the message is missing. Never sent twice.
                        log.error("store-tasks-slack fail reason=task_receipt user=%s err=%r", form["user"], e)
                        break

    # ── presses and sends ───────────────────────────────────────────────────

    def pressed(self, payload: dict) -> None:
        action = (payload.get("actions") or [{}])[0]
        name, value = action.get("action_id"), action.get("value") or ""
        if name == "edit_task":
            return self.from_receipt(payload, value)
        shown = payload.get("view") or {}
        form, meta = self._of(shown)
        if form is None or form["state"] != OPEN:
            return
        if name in ("list", "repeat"):
            d = self._take(form, meta["key"], shown)
            self._keep(form)
            self.call("views.update", {"view_id": shown["id"], "view": tv.editor(form, d, meta["mode"], self.app_url)})
        elif name == "edit_draft":
            self._push(payload, form, value)
        elif name == "remove_draft" and len(form["drafts"]) > 1:
            form["drafts"] = [d for d in form["drafts"] if d["key"] != value]
            form["errors"] = {k: v for k, v in (form.get("errors") or {}).items() if k != value}
            self._keep(form)
            self._show(form)
        elif name in ("add_draft", "copy_draft") and len(form["drafts"]) < task_ai.MAX_DRAFTS:
            if meta["mode"] == tv.SINGLE:
                self._take(form, meta["key"], shown)
            drafts = form["drafts"]
            key = f"d{max(int(d['key'][1:]) for d in drafts) + 1}"
            if name == "copy_draft":
                n = next((n for n, d in enumerate(drafts) if d["key"] == value), None)
                if n is None:  # removed meanwhile
                    return
                drafts[n:n + 1] = tv.copy(drafts[n], key, form["options"])
            else:
                drafts.append(task_ai.blank(key, form["options"], drafts[-1]["list"], detail=form["link"]))
            form["listed"] = True
            self._keep(form)
            self._push(payload, form, key)  # first: the trigger is only good for three seconds
            self._show(form)

    def _push(self, payload: dict, form: dict, key: str) -> None:
        d = next((d for d in form["drafts"] if d["key"] == key), None)
        if d:
            self.call("views.push", {"trigger_id": payload["trigger_id"], "view": tv.editor(form, d, tv.PUSHED, self.app_url)})

    def sent(self, payload: dict) -> dict | None:
        """The form's button. What is returned is Slack's answer: None closes the top view."""
        shown = payload["view"]
        form, meta = self._of(shown)
        if form is None:
            return {"response_action": "update", "view": tv.note("New task", "This form was already sent or has expired.")}
        if form["state"] != OPEN:
            return {"response_action": "update", "view": tv.note("One moment", ":hourglass_flowing_sand: Already on it…")}
        if meta["mode"] != tv.LIST:
            self._take(form, meta["key"], shown)
        if meta["mode"] == tv.PUSHED:
            (form.get("errors") or {}).pop(meta["key"], None)
            self._keep(form)
            self._show(form)
            return None
        form.update(state=SENDING, errors={}, problem=None)
        self._keep(form)
        self.later("save" if form.get("ref") else "create", form=form["id"])
        return {"response_action": "update", "view": tv.note("One moment", ":hourglass_flowing_sand: Saving…")}

    def closed(self, payload: dict) -> None:
        form, meta = self._of(payload.get("view") or {})
        if form and form["state"] == OPEN and meta["mode"] != tv.PUSHED:
            self.docs.delete(st.SLACK_FORMS, form["id"])

    def _of(self, shown: dict) -> tuple[dict | None, dict]:
        meta = json.loads(shown.get("private_metadata") or "{}")
        return (self._form(meta["form"]) if meta.get("form") else None), meta

    def _take(self, form: dict, key: str, shown: dict) -> dict:
        """What is typed on screen, put on the draft."""
        n = next(i for i, d in enumerate(form["drafts"]) if d["key"] == key)
        form["drafts"][n] = tv.read(form["drafts"][n], (shown.get("state") or {}).get("values") or {}, form["options"])
        return form["drafts"][n]


class ApiRefused(RuntimeError):
    """The Tasks API said no, with a reason meant for the person."""
