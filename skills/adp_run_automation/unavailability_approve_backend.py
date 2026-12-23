"""Approve or reject one pending ADP unavailability request — Issues #337, #431.

Team Schedule › Pending requests › Unavailability Requests lists one card per
request, each with its own APPROVE / REJECT (card shape: schedule_backend
§ Unavailability). The only commit button pressed is the matching card's
APPROVE or REJECT, as asked (plus a confirmation dialog's own button if ADP
shows one; never a button of another card).

Every call is an operator click behind ``FEATURES.adpUnavailabilityApprove``.
A card that cannot be matched to exactly one request is never clicked, and an
unconfirmed click is reported, not retried.
"""

from __future__ import annotations

import datetime as dt
import re

from skills.adp_run_automation import schedule_backend as sb

# Each APPROVE button's card: the largest ancestor that still holds only that
# one APPROVE button. Light DOM inside the requests pane.
CARDS_JS = r"""
() => {
  const isApprove = b => /^\s*approve\s*$/i.test(b.innerText || b.getAttribute('aria-label') || '');
  const pane = [...document.querySelectorAll('sdf-focus-pane')].find(p => {
    const r = p.getBoundingClientRect(); return r.width > 0 && r.height > 0;
  });
  if (!pane) return [];
  const buttons = [...pane.querySelectorAll('button, sdf-button')].filter(isApprove);
  return buttons.map((b, i) => {
    let card = b;
    while (card.parentElement && card.parentElement !== pane &&
           [...card.parentElement.querySelectorAll('button, sdf-button')].filter(isApprove).length === 1) {
      card = card.parentElement;
    }
    b.setAttribute('data-jarvis-approve', String(i));
    const no = [...card.querySelectorAll('button, sdf-button')]
      .filter(x => /^\s*reject\s*$/i.test(x.innerText || x.getAttribute('aria-label') || ''));
    if (no.length) no[0].setAttribute('data-jarvis-reject', String(i));
    return { index: i, text: card.innerText || '' };
  });
}
"""

KEY_FIELDS = ("raw_employee_name", "first_date", "from_time", "to_time")


class ApproveError(RuntimeError):
    """The request could not be approved; nothing was clicked unless stated."""


class UnconfirmedApprove(ApproveError):
    """APPROVE / REJECT was clicked but the card did not go away — check ADP before retrying."""


def _norm(name: str) -> str:
    return " ".join((name or "").split()).lower()


def card_key(text: str, *, scraped_on: dt.date) -> tuple | None:
    """One card's text → (name, first_date, from_time, to_time), or None if unparseable."""
    body = text if re.search(r"Unavailability\s+(update|request)", text, re.I) else f"Unavailability update\n{text}"
    rows = sb.parse_unavailability_requests(body, scraped_on=scraped_on)
    if len(rows) != 1:
        return None
    r = rows[0]
    return (_norm(r["raw_employee_name"]), r["first_date"], r["from_time"], r["to_time"])


def match_card(cards: list[dict], target: dict, *, scraped_on: dt.date) -> int:
    """Index of the one card matching ``target`` (a stored pending row).

    Raises ApproveError when zero or several cards match — never guesses.
    """
    want = (_norm(target["raw_employee_name"]), target["first_date"], target.get("from_time"), target.get("to_time"))
    hits = [c["index"] for c in cards if card_key(c["text"], scraped_on=scraped_on) == want]
    if len(hits) == 1:
        return hits[0]
    listed = "; ".join(" ".join(c["text"].split())[:80] for c in cards) or "no cards"
    if not hits:
        raise ApproveError(f"no pending ADP card matches {want} (cards: {listed})")
    raise ApproveError(f"{len(hits)} ADP cards match {want} — not approving an ambiguous request")


def _approve_count(frame) -> int:
    return len(frame.evaluate(CARDS_JS))


def decide(page, frame, target: dict, *, reject: bool = False, dry_run: bool = False) -> None:
    """Approve (or reject) the pending card for ``target``; ``dry_run`` matches it and stops."""
    from skills.adp_run_automation import runner as r

    action = "reject" if reject else "approve"
    _pane, _list_text, unavail_text = r._open_unavailability_requests(page, frame)
    if not unavail_text:
        raise ApproveError("ADP lists no unavailability requests")
    page.wait_for_timeout(1000)
    cards = frame.evaluate(CARDS_JS)
    idx = match_card(cards, target, scraped_on=dt.date.today())
    button = frame.locator(f"[data-jarvis-{action}='{idx}']")
    if not button.count():
        raise ApproveError(f"the matched card has no {action.upper()} button")
    print(f"[unavail_approve] matched card {idx + 1} of {len(cards)} action={action} dry_run={dry_run}")
    if dry_run:
        return
    before = len(cards)
    button.first.click(timeout=8000)
    page.wait_for_timeout(2000)
    if _approve_count(frame) == before:
        yes = re.compile(rf"^\s*({'reject|deny|decline' if reject else 'approve'}|yes|confirm|submit)\s*$", re.I)
        # A box holding request cards is the list itself: its first button is another person's.
        dialog = frame.locator("[role=dialog], sdf-modal, sdf-alert").filter(
            has=frame.get_by_role("button", name=yes)
        ).filter(has_not=frame.locator("[data-jarvis-approve]"))
        if dialog.count():
            print(f"[unavail_approve] confirmation: {' '.join(dialog.first.inner_text().split())[:200]!r}")
            dialog.first.get_by_role("button", name=yes).first.click(timeout=8000)
            page.wait_for_timeout(2500)
    for _ in range(10):
        if _approve_count(frame) < before:
            return
        page.wait_for_timeout(1000)
    raise UnconfirmedApprove(
        f"ADP still shows the request for {target['raw_employee_name']} on {target['first_date']} — check ADP before retrying"
    )


def approve(page, frame, target: dict, *, dry_run: bool = False) -> None:
    decide(page, frame, target, dry_run=dry_run)
