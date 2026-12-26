"""Premium pay windows: hours paid at an operator-set rate on specific dates.

A rule says "on these dates at this store, hours are paid at least $X/h" (Issue
#642: $18.25 Austin / $17.25 Houston for 2026-12-24..25). Rules live in
``bhaga.premium_pay_rules`` and are edited from /payroll, so no rate or date is
ever a literal here.

Pure module — no network, no IO, no clock (bhaga.mdc invariant 1). It runs
after solo attribution and consumes its :class:`SoloDay` rows, so names are
already alias-resolved and minutes already reconcile.

Rules that are easy to get backwards:

  * It is a floor, not an uplift. Pay is ``max(base, rule rate)``; someone
    already paid at or above the rule earns nothing extra, and salaried staff
    never do.
  * Highest rate wins, nothing stacks. When the rule rate is at least the solo
    premium, the whole day moves to the rule rate and that day's solo premium
    is superseded — paying both would pay the solo uplift twice for the same
    hour. A rule below the solo rate leaves solo minutes on solo and lifts only
    the team minutes.
  * Remote hours are paid hours, so they earn the rule rate too. Being off the
    floor matters for coverage, not for a "working that day" promise.
"""

from __future__ import annotations

from typing import Iterable, NamedTuple, Sequence

from skills.bhaga_labor.solo_shift import MINUTES_PER_HOUR, SoloDay


class PremiumRule(NamedTuple):
    """One active rule version from ``vw_premium_pay_rules_current``."""

    rule_id: str
    label: str
    start_date: str  # ISO, inclusive
    end_date: str  # ISO, inclusive
    rate_cents: int


class PremiumDay(NamedTuple):
    """Hours one employee is paid at a rule rate on one date."""

    date: str
    employee: str
    rule_id: str
    label: str
    base_rate_cents: int
    rate_cents: int
    minutes: int
    premium_cents: int


def rule_for(date: str, rules: Sequence[PremiumRule]) -> PremiumRule | None:
    """The rule covering ``date``; the highest rate when several overlap.

    Ties break on rule_id so a rerun always picks the same rule.
    """
    covering = [r for r in rules if r.start_date <= date <= r.end_date]
    if not covering:
        return None
    return max(covering, key=lambda r: (r.rate_cents, r.rule_id))


def attribute_premium(
    solo_days: Iterable[SoloDay],
    base_rate_cents: dict[str, int],
    rules: Sequence[PremiumRule],
    *,
    solo_rate_cents: int,
    salaried: frozenset[str] = frozenset(),
) -> tuple[list[PremiumDay], frozenset[tuple[str, str]]]:
    """Premium-rate minutes per (date, employee), plus the solo days they supersede.

    Employees with no known base rate get no row: a premium computed against a
    guessed base would key a wrong rate line, and the caller breadcrumbs them.
    """
    out: list[PremiumDay] = []
    superseded: set[tuple[str, str]] = set()
    for day in solo_days:
        rule = rule_for(day.date, rules)
        if rule is None or day.employee in salaried:
            continue
        base = base_rate_cents.get(day.employee)
        if base is None or base >= rule.rate_cents:
            continue
        minutes = day.total_minutes
        if day.eligible and day.solo_minutes:
            if solo_rate_cents > rule.rate_cents:
                minutes -= day.solo_minutes
            else:
                superseded.add((day.date, day.employee))
        if minutes <= 0:
            continue
        out.append(
            PremiumDay(
                date=day.date,
                employee=day.employee,
                rule_id=rule.rule_id,
                label=rule.label,
                base_rate_cents=base,
                rate_cents=rule.rate_cents,
                minutes=minutes,
                premium_cents=round(minutes * (rule.rate_cents - base) / MINUTES_PER_HOUR),
            )
        )
    return out, frozenset(superseded)


def supersede_solo(
    solo_days: Iterable[SoloDay], superseded: frozenset[tuple[str, str]]
) -> list[SoloDay]:
    """Solo days with the superseded ones made premium-free.

    Minutes are kept as they are: the day was still worked alone, and
    ``solo + team == total`` (bhaga.mdc invariant 11) must keep holding.
    """
    return [
        d._replace(eligible=False, premium_cents=0)
        if (d.date, d.employee) in superseded
        else d
        for d in solo_days
    ]
