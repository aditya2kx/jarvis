from skills.slack_chat import accounts
from skills.slack_chat.match import mention_for, saved_account

MEMBERS = [{"id": "U1", "username": "Sam Rivers"}, {"id": "U2", "username": "Jo Park"}]
SAVED = [
    {"name": "Kit Vale", "adp_name": "Vale, Katherine", "slack_id": "U9"},
    {"name": "Sammy Rivers", "adp_name": "", "slack_id": "U1"},
]


def test_saved_account_wins_over_a_name_that_no_longer_matches():
    assert mention_for("Vale, Katherine", MEMBERS, SAVED) == "<@U9>"
    assert saved_account("Rivers, Sammy", SAVED) == "U1"


def test_name_matching_is_the_fallback_and_never_takes_somebody_elses_account():
    assert mention_for("Park, Jo", MEMBERS, SAVED) == "<@U2>"
    assert mention_for("Rivers, Sam", MEMBERS, []) == "<@U1>"
    assert mention_for("Rivers, Sam", MEMBERS, SAVED) == "@Sam Rivers"


def test_saved_accounts_fail_open_when_store_tasks_is_not_configured(monkeypatch):
    monkeypatch.delenv("STORE_TASKS_API_URL", raising=False)
    assert accounts.saved_accounts("palmetto") == []
