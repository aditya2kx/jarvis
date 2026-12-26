"""Payroll name → Slack @mention."""

from __future__ import annotations

from skills.slack_chat.match import match_member, mention_for

MEMBERS = [
    {"id": "U1", "username": "Dana Lee"}, {"id": "U2", "username": "Liz O'Rourke"},
    {"id": "U3", "username": "Sam Roe"}, {"id": "U4", "username": "Sam Park"}, {"id": "U5", "username": "Bo"},
]


def test_full_name_first_name_and_nickname():
    assert mention_for("Lee, Dana M", MEMBERS) == "<@U1>"
    assert mention_for("Orourke, Elizabeth", MEMBERS) == "<@U2>"
    assert mention_for("Ng, Bo", MEMBERS) == "<@U5>"


def test_never_guesses_between_two_people():
    assert match_member("Kim, Sam", MEMBERS) is None
    assert mention_for("Kim, Sam", MEMBERS) == "@Sam Kim"
    assert mention_for("Nobody, Here", MEMBERS) == "@Here Nobody"
