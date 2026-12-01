"""Locator helpers for the ADP automation.

patchright 1.59 never resolves ``Locator.last`` (``nth=-1``) for an action — the
call waits for the element until it times out, while ``.first`` / ``.nth(i)``
work (found live on Issue #576, 2026-11-30). Use ``last()`` instead;
``test_no_locator_last.py`` keeps ``.last`` out of this code.
"""

from __future__ import annotations


def last(locator):
    """The final match of ``locator`` (the locator itself when nothing matches)."""
    n = locator.count()
    return locator.nth(n - 1) if n else locator
