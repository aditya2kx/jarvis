"""patchright never resolves ``Locator.last`` for an action (locators.py) — keep it out."""
from __future__ import annotations

import pathlib
import re

ROOTS = [pathlib.Path(__file__).parent, pathlib.Path(__file__).parents[2] / "agents" / "bhaga"]
LAST = re.compile(r"\)\.last\b|\b\w+\.last\.(click|fill|press|focus|scroll_into_view_if_needed|evaluate|"
                  r"input_value|check|hover|type|select_option|text_content|inner_text)\b")
# Issue #578: the schedule delete's nested-pane wait never matches today; prod relies on the
# inline fallback, so switching it needs its own live proof.
ALLOWED = {("schedule_write_backend.py", 'confirm_pane = frame.locator("sdf-focus-pane").filter(has_text=DELETE_CONFIRM_RE).last')}


def test_no_locator_last_in_browser_code():
    hits = [
        f"{p}:{i}: {line.strip()}"
        for root in ROOTS for p in root.rglob("*.py") if not p.name.startswith("test_")
        for i, line in enumerate(p.read_text().splitlines(), 1) if LAST.search(line) and (p.name, line.strip()) not in ALLOWED
    ]
    assert not hits, "use skills.adp_run_automation.locators.last() instead:\n" + "\n".join(hits)
