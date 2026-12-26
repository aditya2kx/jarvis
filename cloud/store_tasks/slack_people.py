"""One Slack account per person ADP employs, and one person per Slack account.

The link is kept on the staff record (``slack_id``). People nobody has linked yet are linked by name
when exactly one free Slack account fits; anyone left is listed in Manage → People, as are accounts in
the store's channel that belong to nobody in ADP. The Slack bridge owns the Slack token, so the
accounts are read through it.
"""

from __future__ import annotations

import json
import os
import urllib.parse
import urllib.request

from cloud.store_tasks import service as svc, store as st
from cloud.store_tasks.slack_names import match


def read_members(store_id: str) -> list[dict]:
    """Everyone in the workspace, from the bridge: ``{"id", "names", "in_channel"}``."""
    base = os.environ["STORE_TASKS_SLACK_URL"].rstrip("/")
    req = urllib.request.Request(f"{base}/internal/members?" + urllib.parse.urlencode({"store": store_id}),
                                 headers={"Authorization": f"Bearer {os.environ['STORE_TASKS_INTERNAL_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode())["members"]


def employed(s: dict) -> bool:
    return bool(s.get("active", True) and s.get("adp_active"))


def link(tasks: svc.Tasks, store_id: str, read=read_members) -> dict:
    """Link everyone employed who has no Slack account yet and has exactly one free match."""
    members = read(store_id)
    linked = 0
    everyone = tasks.docs.query(st.STAFF)
    for s in tasks.staff(store_id):
        if not employed(s) or s.get("slack_id"):
            continue
        taken = {o["slack_id"] for o in everyone if o.get("slack_id") and not svc.same_person(o, s)}
        uid = match(s, [m for m in members if m["id"] not in taken])
        if uid:
            tasks.docs.set(st.STAFF, s["id"], {"slack_id": uid}, merge=True)
            everyone = [{**o, "slack_id": uid} if o["id"] == s["id"] else o for o in everyone]
            linked += 1
    return {"linked": linked, "unlinked": len(overview(tasks, store_id, members)["people"])}


def overview(tasks: svc.Tasks, store_id: str, members: list[dict]) -> dict:
    """Who is left on each side, and every account to choose from."""
    staff = tasks.staff(store_id, include_inactive=True)
    known = {m["id"] for m in members}
    linked = {s["slack_id"] for s in tasks.docs.query(st.STAFF) if s.get("slack_id")}  # any store: some work in both
    return {
        "accounts": sorted(({"id": m["id"], "name": m["names"][0] if m["names"] else m["id"]} for m in members),
                           key=lambda m: m["name"].lower()),
        # No account, or one that has left Slack.
        "people": [s["id"] for s in staff if employed(s) and s.get("slack_id") not in known],
        "strangers": [m["id"] for m in members if m.get("in_channel") and m["id"] not in linked],
    }
