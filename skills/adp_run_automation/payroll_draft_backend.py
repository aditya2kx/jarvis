"""ADP RUN payroll draft: Start → fill Preview; leave In Progress. Never Approve.

Issue #251. Default is dry-run (print packet, no ADP writes). Live Start requires
``--allow-prod-draft`` and will refuse Approve/Submit/Save locators. The operator
reviews in ADP and submits if it looks right. ``--delete-after`` is cleanup only.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import pathlib
import re
import sys
from dataclasses import dataclass, asdict, field
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

from core.datastore import dataset as datastore_dataset

_APPROVE_DENY = (
    "approve",
    "submit payroll",
    "impound",
    "finish later",
)


HOURS_TOLERANCE_HOURS = 0.5  # 30 minutes
WAGE_TOLERANCE_DOLLARS = 1.0
# Same bars as /payroll's "ADP matches /payroll" (apps/operator-console/lib/payroll/previewDiff.ts).
PREVIEW_HOURS_TOLERANCE = 0.5
PREVIEW_PAY_TOLERANCE = 1.0


def preview_matches(
    packet_hours: float | None,
    packet_pay: float | None,
    preview_hours: float | None,
    preview_gross: float | None,
) -> bool:
    """Whether ADP's Preview agrees with the totals the run keyed.

    An unknown side counts as a match: a missing reading is not evidence that
    ADP is wrong, and re-running on it would loop.
    """
    if None in (packet_hours, packet_pay, preview_hours, preview_gross):
        return True
    return (
        abs(float(packet_hours) - float(preview_hours)) <= PREVIEW_HOURS_TOLERANCE
        and abs(float(packet_pay) - float(preview_gross)) <= PREVIEW_PAY_TOLERANCE
    )


@dataclass
class PayrollPacketRow:
    employee: str
    labor_type: str
    regular_hours: float
    ot_hours: float
    wage_rate: float | None
    bonus_dollars: float
    misc_reimbursement_dollars: float
    tips_dollars: float = 0.0
    est_wages_dollars: float | None = None
    # Hours to pay at the solo-shift premium rate rather than the base rate
    # (#309). A subset of regular_hours, not an addition to them: it is 0 for
    # anyone ineligible, so it is always exactly what belongs on an ADP rate-2
    # line item.
    solo_premium_hours: float = 0.0
    # Premium pay rule lines (#642): rule rate in dollars -> hours, each its own
    # ADP rate line. Also a subset of regular_hours, never overlapping solo.
    rule_lines: dict[float, float] = field(default_factory=dict)


def abort_if_forbidden_label(label: str) -> None:
    """Hard stop if a control looks like Approve/Submit/Finish Later/Save-as-keep."""
    import re

    low = (label or "").strip().lower()
    if "save and continue" in low or "save & continue" in low:
        return
    if "don't save" in low or "dont save" in low:
        return
    for needle in _APPROVE_DENY:
        if needle in low:
            raise RuntimeError(
                f"[adp_payroll_draft] BREADCRUMB forbid_click label={label!r} "
                "never Approve/Submit/Save"
            )
    if re.search(r"\bsave\b", low):
        raise RuntimeError(
            f"[adp_payroll_draft] BREADCRUMB forbid_click label={label!r} "
            "never Approve/Submit/Save"
        )


def solo_rate2_enabled() -> bool:
    """Whether the draft keys the solo premium itself instead of printing it.

    On by default: the premium is part of the payroll, so every draft — the
    Monday run, the /payroll button and the stale-draft re-run — keys it, and the
    per-employee Preview gross check catches a split that landed on the wrong
    row. ``BHAGA_ADP_SOLO_RATE2=0`` on the job is the kill switch; see
    ``docs/FEATURE_FLAGS.md``.
    """
    return os.environ.get("BHAGA_ADP_SOLO_RATE2", "").strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }


def rate2_split(
    *, adp_regular_hours: float, solo_hours: float
) -> tuple[float, float]:
    """Split ADP's Regular hours into (base hours, premium hours).

    The premium is not extra hours — it is the same hours paid at a higher rate,
    so the two legs must always re-sum to what the timecard imported. The clamp
    is against ADP's Regular figure rather than the model's, because that is the
    number actually in the cell being rewritten; if punches moved after the model
    ran, keying more premium hours than ADP shows would inflate total hours and
    trip the guardrail (or worse, pass and overpay).
    """
    reg = round(max(float(adp_regular_hours or 0), 0.0), 2)
    solo = round(max(float(solo_hours or 0), 0.0), 2)
    if solo <= 0 or reg <= 0:
        return reg, 0.0
    premium = min(solo, reg)
    return round(reg - premium, 2), round(premium, 2)


def _solo_premium_rate(store: str) -> float:
    """The premium hourly rate from ``store_config`` (never hardcoded, pref #29).

    Raises rather than defaulting: picking a rate for a live payroll draft off a
    fallback constant is how a stale policy silently keeps getting paid.
    """
    from core.datastore import fq, read_query

    rows = read_query(
        f"SELECT SAFE_CAST(value AS FLOAT64) AS v FROM {fq('store_config')} "
        f"WHERE store = '{store}' AND key = 'solo_shift_premium_rate_dollars'"
    )
    rate = float((rows or [{}])[0].get("v") or 0)
    if rate <= 0:
        raise RuntimeError(
            "[adp_payroll_draft] BREADCRUMB solo_premium_rate_missing "
            f"store={store} key=solo_shift_premium_rate_dollars"
        )
    return rate


def solo_premium_keying_lines(packet: list["PayrollPacketRow"]) -> list[str]:
    """The rate-2 line items to key into ADP Enter payroll (#309).

    Printed as the handoff when ``BHAGA_ADP_SOLO_RATE2`` is off: for each
    eligible employee, how many of their regular hours move from the base rate to
    the premium rate. Base hours shrink by exactly the premium hours, which is
    what keeps total paid hours equal to the imported timecard.
    """
    lines: list[str] = []
    for row in packet:
        solo = round(float(row.solo_premium_hours or 0), 2)
        rules = {rate: h for rate, h in row.rule_lines.items() if h > 0}
        if solo <= 0 and not rules:
            continue
        base = round(row.regular_hours - solo - sum(rules.values()), 2)
        parts = [f"rate-1 {base}h"]
        if solo > 0:
            parts.append(f"rate-2 {solo}h")
        parts += [f"${rate:.2f} {h}h" for rate, h in sorted(rules.items())]
        lines.append(f"{row.employee}: {', '.join(parts)}")
    return lines


def _print_solo_premium_keying(packet: list["PayrollPacketRow"]) -> None:
    lines = solo_premium_keying_lines(packet)
    if not lines:
        print("[adp_payroll_draft] solo_premium none eligible this period")
        return
    total = round(sum(float(r.solo_premium_hours or 0) for r in packet), 2)
    print(
        f"[adp_payroll_draft] BREADCRUMB solo_premium_keying n={len(lines)} "
        f"hours={total} (split each employee's Regular hours across two rates)"
    )
    for line in lines:
        print(f"  {line}")


def _solo_premium_hours(row: dict[str, Any], *, regular_hours: float) -> float:
    """Eligible solo hours for one employee-period, clamped to regular hours.

    ``solo_eligible`` is decided upstream in the model, so a false value here
    means no premium at all rather than a zero-hour premium line.

    The clamp matters because solo hours and paid hours come from different
    places: solo minutes are punch-derived, while regular hours come from the
    payroll view after OT is split out. Rounding or a late punch edit could make
    solo exceed regular, and keying more premium hours than the employee is paid
    for would overstate the paycheck.
    """
    if not row.get("solo_eligible"):
        return 0.0
    solo = float(row.get("solo_hours") or 0)
    return round(min(solo, regular_hours), 2)


def solo_premium_uplift_dollars(
    *, solo_hours: float, wage_rate: float | None, premium_rate: float
) -> float:
    """What the premium adds to a paycheck over pricing every hour at base.

    The expected-Gross figure prices all regular hours at the base rate, so once
    the premium is keyed it reads low by exactly this much — live 2026-09-21 that
    was five "gross_mismatch" lines whose deltas were the five premiums, ADP being
    right in every one. Reporting a known difference as a discrepancy is worse
    than not reporting it: it trains the operator to scroll past the summary.
    """
    if not solo_hours or wage_rate is None or premium_rate <= wage_rate:
        return 0.0
    uplift = Decimal(str(solo_hours)) * (
        Decimal(str(premium_rate)) - Decimal(str(wage_rate))
    )
    return float(uplift.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def expected_gross_dollars(row: "PayrollPacketRow", *, premium_rate: float) -> float:
    """ADP Preview Gross we expect for one employee: wages + premium + additions.

    ``premium_rate`` 0 means rate lines are not keyed (``BHAGA_ADP_SOLO_RATE2=0``),
    so neither the solo nor the premium-rule uplift is expected.

    One definition for both the per-employee line and the summary tally, which
    had drifted into two copies of the same sum.
    """
    uplift = (
        solo_premium_uplift_dollars(
            solo_hours=row.solo_premium_hours or 0,
            wage_rate=row.wage_rate,
            premium_rate=premium_rate,
        )
        if premium_rate > 0
        else 0.0
    )
    if premium_rate > 0:
        uplift += rule_lines_uplift_dollars(row)
    return round(
        (row.est_wages_dollars or 0)
        + uplift
        + row.tips_dollars
        + row.bonus_dollars
        + row.misc_reimbursement_dollars,
        2,
    )


def draft_packet_totals(
    store: str, rows: list[dict[str, Any]]
) -> tuple[float, float]:
    """(hours, gross incl. solo premium) a draft keys from these view rows.

    Stored on each ok run; when a later load moves either, the In Progress
    draft no longer matches the console and is re-run (#358).
    """
    packet = packet_from_view_rows(rows)
    try:
        rate = _solo_premium_rate(store) if solo_rate2_enabled() else 0.0
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB packet_totals_no_premium_rate {exc!r}")
        rate = 0.0
    hours = round(sum(float(r.get("hours_worked") or 0) for r in rows), 2)
    gross = round(
        sum(expected_gross_dollars(row, premium_rate=rate) for row in packet), 2
    )
    return hours, gross


def packet_from_view_rows(rows: list[dict[str, Any]]) -> list[PayrollPacketRow]:
    out: list[PayrollPacketRow] = []
    for r in rows:
        hours = float(r.get("hours_worked") or 0)
        ot = float(r.get("ot_hours") or 0)
        rate = (
            float(r["wage_rate_dollars"])
            if r.get("wage_rate_dollars") is not None
            else None
        )
        ot_rate = r.get("ot_rate_dollars")
        if r.get("est_gross_pay") is not None:
            est = round(float(r["est_gross_pay"]), 2)
        else:
            est = est_wages_dollars(
                regular_hours=max(hours - ot, 0),
                ot_hours=ot,
                wage_rate=rate,
                ot_rate=(float(ot_rate) if ot_rate is not None else None),
            )
        out.append(
            PayrollPacketRow(
                employee=str(r.get("employee") or ""),
                labor_type=str(r.get("labor_type") or ""),
                regular_hours=round(max(hours - ot, 0), 2),
                ot_hours=round(ot, 2),
                wage_rate=rate,
                bonus_dollars=round(
                    float(r.get("review_bonus") or 0)
                    + float(r.get("recognition_bonus") or 0),
                    2,
                ),
                misc_reimbursement_dollars=round(float(r.get("perks") or 0), 2),
                tips_dollars=round(float(r.get("tips_allocated") or 0), 2),
                est_wages_dollars=est,
                solo_premium_hours=_solo_premium_hours(r, regular_hours=max(hours - ot, 0)),
            )
        )
        row = out[-1]
        row.rule_lines = _rule_lines(
            r, room=row.regular_hours - row.solo_premium_hours, wage_rate=rate
        )
    return out


def _rule_lines(
    row: dict[str, Any], *, room: float, wage_rate: float | None
) -> dict[float, float]:
    """Premium pay rule lines for one employee-period, clamped like solo hours.

    The model already skips anyone whose base meets the rate; re-checking against
    the view's rate keeps a mid-period raise from keying a line that pays less.
    """
    out: dict[float, float] = {}
    room = round(max(room, 0.0), 2)
    for rate, hours in sorted((row.get("premium_lines") or {}).items(), reverse=True):
        rate = round(float(rate), 2)
        h = round(min(float(hours or 0), room), 2)
        if h <= 0 or (wage_rate is not None and rate <= wage_rate):
            continue
        out[rate] = round(out.get(rate, 0.0) + h, 2)
        room = round(room - h, 2)
    return out


def rate_line_passes(
    packet: list[PayrollPacketRow], *, solo_rate: float
) -> list[tuple[float, dict[str, float]]]:
    """(premium rate, hours by employee) for every premium rate line the draft keys.

    Solo first, then rule rates ascending. A rule paying exactly the solo rate
    shares the solo line: ADP pays one line per rate.
    """
    by_rate: dict[float, dict[str, float]] = {}
    for r in packet:
        lines = dict(r.rule_lines)
        if solo_rate > 0 and r.solo_premium_hours > 0:
            lines[solo_rate] = round(lines.get(solo_rate, 0.0) + r.solo_premium_hours, 2)
        for rate, hours in lines.items():
            if hours > 0:
                by_rate.setdefault(round(rate, 2), {})[r.employee] = round(hours, 2)
    order = sorted(by_rate, key=lambda rate: (rate != solo_rate, rate))
    return [(rate, by_rate[rate]) for rate in order]


def stale_line_rates(
    detail: dict[str, dict], packet: list[PayrollPacketRow], *, known: set[float]
) -> list[float]:
    """Rates on extra grid lines that no pass keys any more (#642).

    A rule edited from $18.25 to $19.00 after a draft keyed it leaves an $18.25
    line nobody is owed; folding it back needs its rate named. A line at the
    employee's own base rate is a failed rate pick, not a stale rate.
    """
    base = {name_key(r.employee): r.wage_rate for r in packet}
    out: set[float] = set()
    for name, rec in detail.items():
        own = base.get(name_key(name))
        for row in (rec.get("rows") or [])[1:]:
            rate = round(float(row.get("rate") or 0), 2)
            if _row_is_empty(row) or rate <= 0:
                continue
            if own is not None and abs(rate - own) < 0.005:
                continue
            if not any(abs(rate - k) < 0.005 for k in known):
                out.add(rate)
    return sorted(out)


def rule_lines_uplift_dollars(row: PayrollPacketRow) -> float:
    """What premium pay rule lines add over pricing their hours at base."""
    if row.wage_rate is None:
        return 0.0
    total = Decimal("0")
    for rate, hours in row.rule_lines.items():
        if rate > row.wage_rate:
            total += Decimal(str(hours)) * (Decimal(str(rate)) - Decimal(str(row.wage_rate)))
    return float(total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def est_wages_dollars(
    *,
    regular_hours: float,
    ot_hours: float,
    wage_rate: float | None,
    ot_rate: float | None = None,
) -> float | None:
    """Match ADP Preview Gross: hours×rate half-up to cents (not IEEE ROUND)."""
    if wage_rate is None:
        return None
    ot_r = wage_rate * 1.5 if ot_rate is None else ot_rate
    total = (
        Decimal(str(regular_hours)) * Decimal(str(wage_rate))
        + Decimal(str(ot_hours)) * Decimal(str(ot_r))
    )
    return float(total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def header_index(headers: list[str], needles: tuple[str, ...]) -> int | None:
    """First header whose lowercase text contains any needle."""
    for i, h in enumerate(headers):
        low = (h or "").lower()
        if any(n in low for n in needles):
            return i
    return None


FILL_COLUMNS = (
    ("tip", ("nqcc", "tips owed", "credit card tip")),
    ("bonus", ("bonus",)),
    ("misc", ("misc reimb", "misc reimburs")),
)


def name_key(name: str) -> str:
    import re

    s = re.sub(r"\s+", " ", (name or "").strip().lower())
    s = re.sub(r"\$[\d.]+\s*/\s*hr.*$", "", s)
    s = re.sub(r"\b[a-z]\.?\b", "", s)
    return re.sub(r"\s+", " ", s).strip()


def hours_guardrail_failures(
    ours: dict[str, float],
    adp: dict[str, float],
    *,
    missing_punch_names: list[str] | None = None,
    tolerance: float = HOURS_TOLERANCE_HOURS,
) -> list[str]:
    """Fail if |our−ADP| paid hours > 30 min, we have hours and ADP is blank,
    or ADP has extra paid hours for someone we do not (1:1 roster)."""
    fails: list[str] = []
    for raw in missing_punch_names or []:
        fails.append(f"missing_punch {raw}")
    ours_k = {name_key(k): (k, v) for k, v in ours.items()}
    adp_k = {name_key(k): (k, v) for k, v in adp.items()}
    for key, (label, oh) in ours_k.items():
        if oh <= 0:
            continue
        if key not in adp_k or adp_k[key][1] <= 0:
            fails.append(f"hours_missing_on_adp {label} our={oh}")
            continue
        ah = adp_k[key][1]
        if abs(oh - ah) > tolerance:
            fails.append(f"hours_mismatch {label} our={oh} adp={ah} delta={round(oh-ah, 2)}")
    for key, (label, ah) in adp_k.items():
        if ah <= 0:
            continue
        if key not in ours_k or ours_k[key][1] <= 0:
            fails.append(f"hours_extra_on_adp {label} adp={ah}")
    return fails


def wage_guardrail_failures(
    ours: dict[str, float | None],
    adp: dict[str, float],
    *,
    tolerance: float = WAGE_TOLERANCE_DOLLARS,
) -> list[str]:
    fails: list[str] = []
    adp_k = {name_key(k): (k, v) for k, v in adp.items()}
    for label, ow in ours.items():
        if ow is None:
            continue
        key = name_key(label)
        if key not in adp_k:
            fails.append(f"wages_missing_on_adp {label} our={ow}")
            continue
        ah = adp_k[key][1]
        if abs(ow - ah) > tolerance:
            fails.append(
                f"wages_mismatch {label} our={ow} adp={ah} delta={round(ow-ah, 2)}"
            )
    return fails


def _slack_guardrail(period: str, fails: list[str], *, strict: bool) -> None:
    if not fails:
        return
    verb = "STOPPED (period-end)" if strict else "WARN (mid-period; still Preview, leave draft)"
    body = (
        f"ADP payroll draft guardrail {verb} {period}\n"
        + "\n".join(f"• {f}" for f in fails[:30])
    )
    print(f"[adp_payroll_draft] BREADCRUMB guardrail n={len(fails)} strict={strict}")
    try:
        from agents.bhaga.notify import info_ping

        info_ping(body)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB slack_failed {exc}")


def run_draft(
    *,
    store: str,
    period_start: str,
    period_end: str,
    dry_run: bool = True,
    allow_prod_draft: bool = False,
    keep_draft: bool = True,
    view_rows: list[dict[str, Any]] | None = None,
    hold_seconds: int = 180,
    allow_start: bool = False,
    resume_only: bool = False,
    attempt: int = 1,
) -> dict[str, Any]:
    """Build the payroll packet. Live ADP Start is gated; dry-run never Starts.

    Default leaves the In Progress worksheet for the operator to review/submit.
    Never Approve/Save. ``keep_draft=False`` Deletes (cleanup only).
    ``resume_only`` refreshes an existing In Progress draft and never starts a
    payroll — with none to resume it records ``no_draft`` and stops.
    ``attempt`` is this run's position among consecutive tries of the same
    totals; a failure records it as ``fail_count``.
    """
    rows = view_rows if view_rows is not None else _load_view_rows(
        period_start, period_end
    )
    packet = packet_from_view_rows(rows)
    result = {
        "store": store,
        "period_start": period_start,
        "period_end": period_end,
        "dry_run": dry_run,
        "started": False,
        "deleted": False,
        "packet": [asdict(p) for p in packet],
    }
    print("[adp_payroll_draft] packet (compare to /payroll):")
    for row in result["packet"]:
        solo = float(row.get("solo_premium_hours") or 0)
        print(
            f"  {row['employee']}: reg={row['regular_hours']} ot={row['ot_hours']} "
            f"rate={row['wage_rate']} wages={row.get('est_wages_dollars')} "
            f"tips={row.get('tips_dollars')} bonus={row['bonus_dollars']} "
            f"perk={row['misc_reimbursement_dollars']}"
            + (f" solo_premium_hours={solo}" if solo > 0 else "")
        )
    overlaps = punch_self_overlaps(period_start, period_end)
    result["punch_overlaps"] = overlaps
    solo_gap = (
        solo_coverage_gap(period_start, period_end, overlaps=overlaps)
        if any(float(p.solo_premium_hours or 0) > 0 for p in packet)
        else []
    )
    result["solo_coverage_gap"] = solo_gap
    if solo_gap:
        print(
            "[adp_payroll_draft] BREADCRUMB solo_hours_stale "
            f"missing={','.join(solo_gap)} — premium understated; re-run "
            "materialize_model_bq before keying rate-2"
        )
    _print_solo_premium_keying(packet)
    if dry_run:
        print(
            f"[adp_payroll_draft] dry_run store={store} "
            f"period={period_start}..{period_end} n={len(packet)}"
        )
        return result
    if not allow_prod_draft:
        raise RuntimeError(
            "[adp_payroll_draft] BREADCRUMB refused_start need --allow-prod-draft"
        )
    packet_hours, packet_pay = draft_packet_totals(store, rows)
    _slack_punch_overlaps(f"{period_start}..{period_end}", overlaps)
    record_payroll_draft_run(
        store=store,
        period_start=period_start,
        period_end=period_end,
        status="running",
    )
    try:
        live = run_live_preview(
            store=store,
            hold_seconds=hold_seconds,
            allow_start=allow_start,
            packet=packet,
            period_start=period_start,
            period_end=period_end,
            delete_after=not keep_draft,
            solo_gap=solo_gap,
            resume_only=resume_only,
        )
    except Exception as exc:
        record_payroll_draft_run(
            store=store,
            period_start=period_start,
            period_end=period_end,
            status="fail",
            error=repr(exc),
            attempt_hours=packet_hours,
            attempt_pay=packet_pay,
            fail_count=attempt,
        )
        raise
    if live.get("skipped"):
        result["skipped"] = live["skipped"]
        record_payroll_draft_run(
            store=store,
            period_start=period_start,
            period_end=period_end,
            status="no_draft",
            error=live["skipped"],
        )
        return result
    result["started"] = live.get("started", False)
    result["deleted"] = live.get("deleted", False)
    result["guardrail_fails"] = live.get("guardrail_fails", [])
    result["screenshots"] = live.get("screenshots", [])
    result["preview_url"] = live.get("preview_url") or ""
    result["preview_hours"] = live.get("preview_hours")
    result["preview_gross"] = live.get("preview_gross")
    result["saved"] = False
    result["approved"] = False
    if result["preview_hours"] is None:
        # No Preview reached: the keyed totals are unknown, so storing them
        # would mark a broken draft current and stop every re-run.
        record_payroll_draft_run(
            store=store,
            period_start=period_start,
            period_end=period_end,
            status="fail",
            error="no_preview",
            attempt_hours=packet_hours,
            attempt_pay=packet_pay,
            fail_count=attempt,
        )
        return result
    # Reaching Preview is not success: a Preview that disagrees with the keyed
    # totals counts as a failed attempt, so the stale-draft re-run tries again
    # (2026-12-14: both stores sat at "ok" with ADP off by $147 / $199).
    matched = preview_matches(
        packet_hours, packet_pay, result["preview_hours"], result["preview_gross"]
    )
    if not matched:
        print(
            f"[adp_payroll_draft] BREADCRUMB preview_mismatch store={store} "
            f"period={period_start}..{period_end} keyed={packet_hours}h/${packet_pay} "
            f"preview={result['preview_hours']}h/${result['preview_gross']} "
            f"attempt={attempt}/{DRAFT_ATTEMPTS}"
        )
    record_payroll_draft_run(
        store=store,
        period_start=period_start,
        period_end=period_end,
        status="ok",
        preview_hours=result["preview_hours"],
        preview_gross=result["preview_gross"],
        packet_hours=packet_hours,
        packet_pay=packet_pay,
        attempt_hours=packet_hours,
        attempt_pay=packet_pay,
        fail_count=0 if matched else attempt,
    )
    return result


DRAFT_ATTEMPTS = 3


def _stopped_before_preview(result: dict[str, Any]) -> bool:
    return (
        not result.get("dry_run")
        and not result.get("skipped")
        and result.get("preview_hours") is None
    )


def run_draft_until_preview(*, prior_fails: int = 0, **kw: Any) -> dict[str, Any]:
    """``run_draft`` with up to ``DRAFT_ATTEMPTS`` tries of the same totals.

    Only a run that logged in and opened the draft but never reached Preview
    is retried (ADP's Preview intermittently hangs). Retries resume the draft
    the first try opened and never start a payroll. An exception — login,
    OTP, a missing draft — is never retried here: a second login can fire
    another OTP. ``prior_fails`` counts earlier jobs' failures of these totals.
    """
    attempt = prior_fails + 1
    result = run_draft(**kw, attempt=attempt)
    while _stopped_before_preview(result) and attempt < DRAFT_ATTEMPTS:
        attempt += 1
        print(
            f"[adp_payroll_draft] BREADCRUMB draft_retry store={kw.get('store')} "
            f"period={kw.get('period_start')}..{kw.get('period_end')} "
            f"attempt={attempt}/{DRAFT_ATTEMPTS} — no Preview last try"
        )
        kw = {**kw, "allow_start": False, "resume_only": True}
        result = run_draft(**kw, attempt=attempt)
    if _stopped_before_preview(result):
        print(
            f"[adp_payroll_draft] BREADCRUMB draft_gave_up store={kw.get('store')} "
            f"period={kw.get('period_start')}..{kw.get('period_end')} "
            f"attempts={attempt}/{DRAFT_ATTEMPTS} — ADP still differs from /payroll"
        )
    result["attempts"] = attempt
    return result


def _adp_headed() -> bool:
    """Visible Chromium only when BHAGA_ADP_HEADED=1. Default is headless."""
    return os.environ.get("BHAGA_ADP_HEADED", "").strip().lower() in {
        "1", "true", "yes", "on",
    }


def operator_adp_preview_url(page_url: str, payroll_home_url: str = "") -> str:
    """URL the operator opens in their own browser (login as themselves)."""
    for candidate in (page_url, payroll_home_url):
        u = (candidate or "").strip()
        if u.startswith("http") and "adp.com" in u.lower():
            return u
    return "https://runpayroll.adp.com/enrollment.aspx"


def record_payroll_draft_run(
    *,
    store: str,
    period_start: str,
    period_end: str,
    status: str,
    preview_url: str = "",
    preview_hours: float | None = None,
    preview_gross: float | None = None,
    packet_hours: float | None = None,
    packet_pay: float | None = None,
    error: str = "",
    attempt_hours: float | None = None,
    attempt_pay: float | None = None,
    fail_count: int | None = None,
) -> None:
    """MERGE latest draft status for a period. Best-effort; never raises.

    ``packet_*`` are the console totals the run keyed from; a later load that
    moves them is what makes the draft out of date (migration 086).
    ``attempt_*`` are the totals the latest finished run tried to key and
    ``fail_count`` its consecutive failures of them; ``ok`` stamps
    ``preview_at_utc`` so a later failure never passes the old reading off as
    current (migration 101).

    ``running`` omits totals so a prior Preview snapshot stays until the new
    run finishes. Preview URLs are session hashes and are not stored for UI.
    """
    from datetime import datetime, timezone

    try:
        from core.datastore import load_rows  # noqa: PLC0415

        now = datetime.now(timezone.utc).isoformat()
        row: dict[str, Any] = {
            "store": store,
            "period_start": period_start,
            "period_end": period_end,
            "status": status,
        }
        types = {
            "period_start": "DATE",
            "period_end": "DATE",
            "started_at_utc": "TIMESTAMP",
            "finished_at_utc": "TIMESTAMP",
            "preview_hours": "FLOAT64",
            "preview_gross": "FLOAT64",
            "packet_hours": "FLOAT64",
            "packet_pay": "FLOAT64",
            "preview_at_utc": "TIMESTAMP",
            "attempt_hours": "FLOAT64",
            "attempt_pay": "FLOAT64",
            "fail_count": "INT64",
        }
        if status == "running":
            row["started_at_utc"] = now
        else:
            row["finished_at_utc"] = now
            row["error"] = error or None
            if status == "ok":
                row["preview_at_utc"] = now
            if attempt_hours is not None:
                row["attempt_hours"] = float(attempt_hours)
            if attempt_pay is not None:
                row["attempt_pay"] = float(attempt_pay)
            if fail_count is not None:
                row["fail_count"] = int(fail_count)
            if preview_hours is not None:
                row["preview_hours"] = float(preview_hours)
            if preview_gross is not None:
                row["preview_gross"] = float(preview_gross)
            if packet_hours is not None:
                row["packet_hours"] = float(packet_hours)
            if packet_pay is not None:
                row["packet_pay"] = float(packet_pay)
            if preview_url:
                row["preview_url"] = preview_url
        load_rows(
            "payroll_draft_runs",
            [row],
            merge_keys=["store", "period_start", "period_end"],
            column_bq_types=types,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB record_run_failed {exc}")


def _load_view_rows(period_start: str, period_end: str) -> list[dict[str, Any]]:
    from core.datastore import fq, read_query

    if not _iso(period_start) or not _iso(period_end):
        raise ValueError("period_start/end must be YYYY-MM-DD")
    sql = (
        f"SELECT * FROM {fq('vw_model_payroll_period')} "
        f"WHERE period_start = DATE '{period_start}' "
        f"AND period_end = DATE '{period_end}' "
        "ORDER BY employee"
    )
    rows = read_query(sql)
    if not rows:
        # Open-period view often ends before the ADP biweek Sunday.
        rows = read_query(
            f"SELECT * FROM {fq('vw_model_payroll_period')} "
            f"WHERE period_start = DATE '{period_start}' "
            "ORDER BY employee"
        )
    return _merge_premium_lines(_merge_solo_hours(rows, period_start), period_start)


def _merge_premium_lines(
    rows: list[dict[str, Any]], period_start: str
) -> list[dict[str, Any]]:
    """Attach premium pay rule lines (#642) as ``premium_lines`` {rate $: hours}.

    Same contract as solo: an unreadable view leaves base hours untouched. It
    does not block the draft, but it is loud, because those hours are then
    keyed at base.
    """
    from core.datastore import fq, read_query

    try:
        lines = read_query(
            f"SELECT employee, rate_cents, hours FROM {fq('vw_premium_pay_period')} "
            f"WHERE period_start = DATE '{period_start}'"
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB premium_pay_lines_unavailable {exc}")
        return rows
    by_name: dict[str, dict[float, float]] = {}
    for line in lines or []:
        key = name_key(str(line.get("employee") or ""))
        rate = round(int(line.get("rate_cents") or 0) / 100, 2)
        bucket = by_name.setdefault(key, {})
        bucket[rate] = round(bucket.get(rate, 0.0) + float(line.get("hours") or 0), 2)
    for row in rows:
        match = by_name.get(name_key(str(row.get("employee") or "")))
        if match:
            row["premium_lines"] = match
    return rows


def _merge_solo_hours(
    rows: list[dict[str, Any]], period_start: str
) -> list[dict[str, Any]]:
    """Attach solo-shift hours (#309) to payroll rows, keyed on canonical name.

    Joined in Python rather than folded into ``vw_model_payroll_period`` so the
    payroll view keeps one owner. A missing or empty solo view leaves every row
    untouched: no solo data must never block a payroll draft, since the base
    hours are correct without it.
    """
    from core.datastore import fq, read_query

    where = f"FROM {fq('vw_solo_hours_period')} WHERE period_start = DATE '{period_start}'"
    try:
        # Eligible days only (migration 109): a day a premium pay rule
        # supersedes still counts as solo time but is paid on the rule's line.
        solo = read_query(
            f"SELECT employee, premium_solo_hours AS solo_hours, eligible {where}"
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB solo_premium_hours_unavailable {exc}")
        try:
            solo = read_query(f"SELECT employee, solo_hours, eligible {where}")
        except Exception as exc2:  # noqa: BLE001
            print(f"[adp_payroll_draft] BREADCRUMB solo_hours_unavailable {exc2}")
            return rows

    by_name = {name_key(str(s.get("employee") or "")): s for s in solo or []}
    for row in rows:
        match = by_name.get(name_key(str(row.get("employee") or "")))
        if not match:
            continue
        row["solo_hours"] = match.get("solo_hours")
        row["solo_eligible"] = match.get("eligible")
    return rows


def solo_coverage_gap(
    period_start: str,
    period_end: str,
    *,
    overlaps: list[dict[str, Any]] | None = None,
) -> list[str]:
    """Period dates whose solo hours do not reflect the current punches (#309).

    Solo hours are a separate materialization from the punches they derive from,
    so the two drift whenever that step is skipped, a nightly fails after ingest,
    or punches are edited afterwards. A drifted premium does not look like an
    error — it simply comes out smaller, which is indistinguishable from a quiet
    fortnight.

    Two ways to drift, and both matter:

    - **Missing** — the date has punches and no solo row at all. Caught live
      2026-09-20, understating the closing cycle as 12.24h/$12.24 against an
      actual 20.16h, one employee ~$8 short.
    - **Disagreeing** — the date's solo rows account for a different number of
      worked minutes than its punches do. This is the operator-edit case: fixing
      a forgotten punch-out in ADP and pressing **Sync clocked hours** rewrites
      `adp_punches` but never runs the materialize, and a restored coworker punch
      is exactly what flips minutes from solo to team.

    Compared on minutes rather than on timestamps: ``scraped_at_utc`` is only
    stamped by the Sync-clocked-hours path, so it is NULL for everything the
    nightly ingested and a ``built_at < scraped_at`` test silently passes on the
    majority of dates. Minutes are exact — every date in the 09-07..09-20 cycle
    reconciles to 0 — because invariant 11 makes ``solo + team`` the same quantity
    the punches describe.

    In-scope only for BQ: this proves solo hours match the punches *in BQ*. It
    cannot know whether BQ matches ADP — that is what the Timecard scrape is for.

    ``overlaps`` (from :func:`punch_self_overlaps`) are minutes the punches pay
    twice but attribution rightly counts once; without subtracting them a date
    with one person's overlapping entries reads stale forever, and no rebuild
    can clear it (live 2026-09-22: Dolce's Admin half-hour inside her shift
    blocked the premium for every eligible employee).
    """
    from core.datastore import fq, read_query

    try:
        rows = read_query(
            "WITH p AS ("
            "  SELECT date, ROUND(SUM(total_hours) * 60) AS punch_min"
            f"  FROM {fq('adp_punches')}"
            f"  WHERE date BETWEEN DATE '{period_start}' AND DATE '{period_end}'"
            "   GROUP BY date"
            "), s AS ("
            "  SELECT date, SUM(total_minutes) AS solo_min"
            f"  FROM {fq('model_solo_hours_daily')} GROUP BY date"
            ") "
            "SELECT FORMAT_DATE('%Y-%m-%d', p.date) AS d, p.punch_min, s.solo_min "
            "FROM p LEFT JOIN s USING (date) "
            "WHERE s.date IS NULL OR ABS(s.solo_min - p.punch_min) > 1 "
            "ORDER BY 1"
        )
    except Exception as exc:  # noqa: BLE001
        # An unreadable check must not be silently treated as "no gap": the whole
        # point is to refuse to key money we cannot vouch for.
        print(f"[adp_payroll_draft] BREADCRUMB solo_coverage_unknown {exc}")
        return ["unknown"]
    twice: dict[str, int] = {}
    for o in overlaps or []:
        twice[o["date"]] = twice.get(o["date"], 0) + int(o["minutes"])
    gap = []
    for r in rows or []:
        d = str(r.get("d"))
        pm, sm = r.get("punch_min"), r.get("solo_min")
        if pm is not None and sm is not None and twice.get(d):
            if abs(float(sm) - (float(pm) - twice[d])) <= 1:
                continue
        gap.append(d)
    return gap


def punch_self_overlaps(period_start: str, period_end: str) -> list[dict[str, Any]]:
    """``{date, employee, minutes}`` where one person's punches overlap each other.

    ADP pays both entries, so this is paid time nobody worked — surfaced for the
    operator to correct in ADP Timecards, never silently netted out of pay.
    """
    from core.datastore import fq, read_query
    from skills.bhaga_labor.solo_shift import intervals_from_punches, overlap_minutes

    try:
        rows = read_query(
            "SELECT FORMAT_DATE('%Y-%m-%d', date) AS date, "
            "COALESCE(canonical_name, employee_id) AS canonical_name, in_time, out_time "
            f"FROM {fq('adp_punches')} "
            f"WHERE date BETWEEN DATE '{period_start}' AND DATE '{period_end}'"
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB punch_overlap_unknown {exc}")
        return []
    out: list[dict[str, Any]] = []
    for date, by_emp in sorted(intervals_from_punches(rows or []).items()):
        for employee, intervals in sorted(by_emp.items()):
            minutes = overlap_minutes(intervals)
            if minutes > 0:
                out.append({"date": date, "employee": employee, "minutes": minutes})
    return out


def _slack_punch_overlaps(period: str, overlaps: list[dict[str, Any]]) -> None:
    if not overlaps:
        return
    lines = [
        f"• {o['employee']} {o['date']}: {o['minutes']} min paid twice"
        for o in overlaps
    ]
    print(f"[adp_payroll_draft] BREADCRUMB punch_overlap n={len(overlaps)} {lines}")
    try:
        from agents.bhaga.notify import info_ping

        info_ping(
            f"ADP payroll draft {period}: overlapping punches — ADP pays the "
            "same minutes twice. Fix the entry in ADP Timecards, then Sync ADP "
            "and re-run the draft.\n" + "\n".join(lines)
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB slack_failed {exc}")


def _iso(s: str) -> bool:
    import re

    return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", s))


def _shot_dir():
    import pathlib

    d = pathlib.Path.home() / ".bhaga" / "state" / "screenshots"
    d.mkdir(parents=True, exist_ok=True)
    return d


def screenshot_preview(page, label: str) -> str:
    import datetime

    path = _shot_dir() / f"adp-payroll-{label}-{datetime.datetime.now():%Y%m%d-%H%M%S}.png"
    page.screenshot(path=str(path), full_page=True)
    print(f"[adp_payroll_draft] screenshot {path}")
    return str(path)


def _upload_no_preview_evidence(local_path: str) -> None:
    """Keep the stuck-Preview screenshot past the job's container. Never raises."""
    try:
        from agents.bhaga.scripts.gcs_cache import upload_evidence  # noqa: PLC0415

        uri = upload_evidence(
            pathlib.Path(local_path),
            refresh_date=datetime.datetime.now(ZoneInfo("America/Chicago")).date(),
        )
        print(f"[adp_payroll_draft] BREADCRUMB no_preview_evidence {uri}")
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB no_preview_evidence_failed {exc!r}")


def _visible_action_labels(page) -> list[str]:
    labels: list[str] = []
    for loc in (
        page.get_by_role("button"),
        page.get_by_role("link"),
        page.locator("[data-test-id$='-btn']"),
    ):
        try:
            n = loc.count()
        except Exception:  # noqa: BLE001
            continue
        for i in range(min(n, 80)):
            try:
                el = loc.nth(i)
                if not el.is_visible():
                    continue
                text = (el.inner_text() or "").strip().replace("\n", " ")
                test_id = el.get_attribute("data-test-id") or ""
                if text or test_id:
                    labels.append(f"{text or '(no text)'} [{test_id}]")
            except Exception:  # noqa: BLE001
                continue
    # de-dupe preserve order
    seen: set[str] = set()
    out: list[str] = []
    for x in labels:
        if x not in seen:
            seen.add(x)
            out.append(x)
    return out


def _open_payroll_home(page) -> None:
    import re

    from skills.adp_run_automation.runner import POST_LOGIN_URL_RE

    page.locator('[data-test-id="Payroll-btn"]').first.click(timeout=15_000)
    page.wait_for_timeout(1_500)
    print(f"[adp_payroll_draft] payroll_home url={page.url}")
    home_ready = page.locator(
        "[data-test-id='PAYRUN_REGULAR-tile'], [data-test-id^='active-payroll-']"
    ).first
    try:
        home_ready.wait_for(state="visible", timeout=20_000)
    except Exception:  # noqa: BLE001
        print("[adp_payroll_draft] WARN payroll home tiles not visible yet")
    if not POST_LOGIN_URL_RE.search(page.url):
        print("[adp_payroll_draft] WARN still not on v2 dashboard after Payroll click")
    for lab in _visible_action_labels(page):
        print(f"[adp_payroll_draft] control {lab!r}")


_PAYROLL_HOME_DUMP_JS = """() => {
  const items = [];
  const seen = new Set();
  const els = document.querySelectorAll(
    "a, button, [role='link'], [role='button'], [data-test-id]"
  );
  for (const el of els) {
    const id = el.getAttribute("data-test-id") || "";
    const href = el.getAttribute("href") || "";
    const text = (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 240);
    const blob = (id + " " + href + " " + text).toLowerCase();
    if (!/(pay|payroll|history|complete|check|regular)/.test(blob)) continue;
    const key = [id, href, text].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ tag: el.tagName, id, href, text });
  }
  return { url: location.href, n: items.length, items: items.slice(0, 150) };
}"""


def collect_payroll_home_dump(page) -> dict[str, Any]:
    """Read-only snapshot of Payroll Home links/tiles (no Start/Approve)."""
    return page.evaluate(_PAYROLL_HOME_DUMP_JS)


def dump_payroll_home_history(*, store: str = "palmetto") -> dict[str, Any]:
    """Login → Payroll Home → print tiles/links. Never Start or Approve."""
    from skills.adp_run_automation.runner import adp_session  # noqa: PLC0415

    headed = _adp_headed()
    with adp_session(store=store, headed=headed, slow_mo_ms=0) as (_ctx, page):
        _open_payroll_home(page)
        page.wait_for_timeout(2_000)
        dump = collect_payroll_home_dump(page)
        print(f"[adp_payroll_draft] BREADCRUMB list_history url={dump.get('url')}")
        import json

        print(json.dumps(dump, indent=2)[:24_000])
        shot = screenshot_preview(page, "payroll-home-history")
        dump["screenshot"] = shot

        details = page.locator(
            "[data-test-id='latest-payroll-view-payrolls-details']"
        ).first
        try:
            details.wait_for(state="visible", timeout=8_000)
            abort_if_forbidden_label(details.inner_text() or "Payroll details")
            print("[adp_payroll_draft] BREADCRUMB click latest-payroll-view-payrolls-details")
            details.click()
            page.wait_for_timeout(3_500)
            dump["details_url"] = page.url
            dump["details"] = collect_payroll_home_dump(page)
            print(f"[adp_payroll_draft] BREADCRUMB details_url={page.url}")
            print(json.dumps(dump["details"], indent=2)[:24_000])
            dump["details_screenshot"] = screenshot_preview(page, "payroll-details")
        except Exception as exc:  # noqa: BLE001
            print(f"[adp_payroll_draft] BREADCRUMB details_click_failed {exc}")
        return dump


def _wait_wizard_ready(page) -> None:
    """Run payroll lands on a spinner, timecard, or in-progress import modal."""
    import re

    page.wait_for_timeout(1_000)
    for _ in range(45):
        try:
            if page.get_by_role("button", name="Finish later").first.is_visible():
                print(f"[adp_payroll_draft] wizard_ready url={page.url}")
                return
        except Exception:  # noqa: BLE001
            pass
        try:
            if page.get_by_role(
                "button", name=re.compile(r"Import latest timecards", re.I)
            ).first.is_visible():
                print("[adp_payroll_draft] wizard_ready in-progress-import-modal")
                return
        except Exception:  # noqa: BLE001
            pass
        try:
            if page.get_by_role("button", name="Preview payroll").first.is_visible():
                print("[adp_payroll_draft] wizard_ready enter-payroll")
                return
        except Exception:  # noqa: BLE001
            pass
        page.wait_for_timeout(2_000)
    raise TimeoutError("payroll wizard not ready")


def _click_visible_text(page, text: str) -> bool:
    loc = page.get_by_text(text, exact=True)
    try:
        n = loc.count()
    except Exception:  # noqa: BLE001
        return False
    for i in range(n):
        el = loc.nth(i)
        try:
            if el.is_visible():
                abort_if_forbidden_label(text)
                el.click()
                return True
        except Exception:  # noqa: BLE001
            continue
    return False


def _click_resume_if_present(page) -> bool:
    """Open the In Progress payroll (Resume / active row). Never starts one."""
    import re

    resume = page.get_by_role("button", name=re.compile(r"Resume", re.I)).first
    try:
        resume.wait_for(state="visible", timeout=3_000)
        abort_if_forbidden_label(resume.inner_text() or "Resume")
        print("[adp_payroll_draft] BREADCRUMB clicking Resume payroll (no Save/Approve)")
        resume.click()
        return True
    except Exception:
        pass

    active = page.locator("[data-test-id^='active-payroll-']").first
    try:
        active.wait_for(state="visible", timeout=4_000)
        abort_if_forbidden_label(active.inner_text() or "active payroll")
        print("[adp_payroll_draft] BREADCRUMB clicking active-payroll row")
        active.click()
        return True
    except Exception:
        pass
    return False


def home_period_label(iso_date: str) -> str:
    """How Payroll Home's Upcoming payroll row prints a date: ``10/04/2026``."""
    from datetime import date

    return date.fromisoformat(iso_date).strftime("%m/%d/%Y")


def _active_payroll_is_period(page, period_start: str, period_end: str) -> bool:
    """True when Payroll Home's In Progress row is this pay period.

    Read before Resume: once opened, ADP's import prompt covers the wizard's
    period header, and the prompt's choice is itself a write.
    """
    if not _iso(period_start) or not _iso(period_end):
        return False
    try:
        # The Upcoming payroll table renders seconds after the tiles.
        active = page.locator("[data-test-id^='active-payroll-']").first
        active.wait_for(state="visible", timeout=20_000)
        text = f"{active.get_attribute('aria-label') or ''} {active.inner_text()}"
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] active_payroll_row unreadable {exc!r}")
        return False
    text = " ".join(str(text or "").split())
    print(f"[adp_payroll_draft] active_payroll_row {text!r}")
    return home_period_label(period_start) in text and home_period_label(period_end) in text


def _click_start_if_present(page) -> bool:
    """Click Payroll Home 'Run payroll' or Resume (ADP RUN v2)."""
    import re

    if _click_resume_if_present(page):
        return True

    tile = page.locator("[data-test-id='PAYRUN_REGULAR-tile']").first
    try:
        tile.wait_for(state="visible", timeout=5_000)
        abort_if_forbidden_label("Run payroll")
        print("[adp_payroll_draft] BREADCRUMB clicking PAYRUN_REGULAR-tile")
        tile.click()
        return True
    except Exception:
        pass

    run = page.locator("[data-test-id='run-payroll-btn']").first
    try:
        run.wait_for(state="visible", timeout=8_000)
    except Exception:
        run = page.get_by_role("button", name=re.compile(r"Run payroll", re.I)).first
        try:
            run.wait_for(state="visible", timeout=5_000)
        except Exception:
            print("[adp_payroll_draft] no Run payroll / Resume on Payroll Home")
            return False
    abort_if_forbidden_label(run.inner_text() or "Run payroll")
    print("[adp_payroll_draft] BREADCRUMB clicking Run payroll (preview-only; no Save/Approve)")
    run.click()
    return True


def _attribute_grid_rows(raw: list[dict]) -> list[dict]:
    """Name every grid row, including an employee's unnamed continuation lines.

    ADP prints the employee name on their *first* line item only, so a second
    rate line (#309) comes back with an empty pinned-left cell. Skipping nameless
    rows — which this reader used to do — made the row we had just added
    invisible, and the "the index that is not the base index" fallback then
    resolved to the employee's own renumbered original row. Live 2026-09-21: the
    premium landed on the original row and the reduced base hours landed on a
    different employee's row, twice reported as `no_new_row` / `total_changed`.

    Attribution is carry-forward in grid order, which is exactly how the grid
    reads on screen: a nameless row belongs to the nearest named row above it.
    Rows before any named row are dropped — they are headers or filler, not pay.
    """
    out: list[dict] = []
    current = ""
    for row in sorted(raw, key=lambda r: int(r.get("row_index") or -1)):
        name = (row.get("name_text") or "").strip()
        if "," in name:
            current = name.split("\n")[0].strip()
            continuation = False
        elif current and row.get("has_body"):
            continuation = True
        else:
            continue
        out.append({
            "employee": current,
            "row_index": str(row.get("row_index")),
            "rate": float(row.get("rate") or 0),
            "reg": float(row.get("reg") or 0),
            "pers": float(row.get("pers") or 0),
            "hol": float(row.get("hol") or 0),
            "ot": float(row.get("ot") or 0),
            "continuation": continuation,
        })
    return out


def _ag_grid_rows(page) -> list[dict]:
    """One entry per visible Enter-payroll grid row, in grid order.

    Deliberately does not collapse by employee: solo-shift pay (#309) gives one
    employee two rows on the same check, and the caller needs each row's
    ``row_index`` to address it.
    """
    raw = page.evaluate(
        """() => {
          const num = (t) => {
            const s = (t || '').replace(/[$,]/g, '').trim();
            const n = parseFloat(s);
            return Number.isFinite(n) ? n : 0;
          };
          const out = [];
          for (const row of document.querySelectorAll(
            '.ag-pinned-left-cols-container [role="row"]'
          )) {
            const idx = row.getAttribute('row-index');
            if (idx === null) continue;
            const text = (row.innerText || '').replace(/\\s+/g, ' ').trim()
              .replace(/\\s*\\$[\\d.]+\\s*\\/\\s*hr.*$/i, '')
              .trim();
            const body = document.querySelector(
              '.ag-center-cols-container [role="row"][row-index="' + idx + '"]'
            );
            const cell = (id) => {
              const el = body && body.querySelector('[col-id="' + id + '"]');
              return el ? num(el.innerText) : 0;
            };
            // A continuation row carries no name, so its rate lives in the body's
            // rate cell rather than in the pinned text.
            // The pinned text starts with the Available Rates selector, which
            // keeps showing the default after a rate is typed into the Rate cell.
            const rateText = (body
              && body.querySelector('[col-id="rate_employee"]')
              || row.querySelector('[col-id="rate_employee"]')
              || {}).innerText || row.innerText || '';
            const rateM = (rateText || '').match(/\\$?([0-9]+\\.[0-9]+)/);
            out.push({
              name_text: text,
              row_index: idx,
              has_body: Boolean(body),
              rate: rateM ? parseFloat(rateM[1]) : 0,
              reg: cell('REGH'),
              pers: cell('PERSH'),
              hol: cell('HOLH'),
              ot: cell('OVTH') + cell('NQOVTH'),
            });
          }
          return out;
        }"""
    )
    return _attribute_grid_rows(raw or [])


def _aggregate_grid_rows(rows: list[dict]) -> dict[str, dict]:
    """Fold grid rows into one paid-hours record per employee.

    An employee owns more than one row once they are paid at two rates: solo
    hours at $16.25 sit on their own line item next to team hours at $15.25.
    Keying by name and assigning kept only the last row, which understated
    hours for the guardrail comparison and hid stale rows from the zeroing pass.

    ``rate`` reports the lowest rate seen so it stays the base rate rather than
    drifting up to the premium; ``rows`` keeps every line item for diagnosis and
    for addressing cells by ``row_index``.
    """
    out: dict[str, dict] = {}
    for row in rows:
        employee = row.get("employee") or ""
        if not employee:
            continue
        rec = out.setdefault(
            employee,
            {"hours": 0.0, "reg": 0.0, "pers": 0.0, "hol": 0.0, "ot": 0.0,
             "rate": 0.0, "rows": []},
        )
        for key in ("reg", "pers", "hol", "ot"):
            rec[key] = round(rec[key] + float(row.get(key) or 0), 2)
        rec["hours"] = round(rec["reg"] + rec["pers"] + rec["hol"] + rec["ot"], 2)
        rate = float(row.get("rate") or 0)
        if rate > 0 and (rec["rate"] <= 0 or rate < rec["rate"]):
            rec["rate"] = rate
        rec["rows"].append(row)
    return out


def _ag_enter_page_hours(page) -> dict[str, dict]:
    """Paid hours on Enter payroll AG Grid: Regular + Personal + Holiday + OT."""
    return _aggregate_grid_rows(_ag_grid_rows(page))


def _grid_rewind(page) -> None:
    """Page the Enter-payroll grid back to the first page."""
    prev = page.locator("[data-test-id='pagination-chevron-left']").first
    for _ in range(6):
        try:
            if prev.is_visible() and prev.is_enabled():
                prev.click()
                page.wait_for_timeout(400)
            else:
                return
        except Exception:  # noqa: BLE001
            return


def _grid_goto_page(page, page_no: int) -> bool:
    """Display grid page ``page_no`` (0-based), so its row indices are clickable."""
    _grid_rewind(page)
    for _ in range(int(page_no)):
        nxt = page.locator("[data-test-id='pagination-chevron-right']").first
        try:
            if not (nxt.is_visible() and nxt.is_enabled()):
                return False
            nxt.click()
            page.wait_for_timeout(1_000)
        except Exception:  # noqa: BLE001
            return False
    return True


def _paginate_timecard_detail(page) -> dict[str, dict]:
    # Collect by (page ordinal, row-index). AG Grid restarts `row-index` at 0 on
    # every page, so row-index alone is NOT a stable key across pages: page 2's
    # rows silently overwrite page 1's first N. Caught 2026-09-21 on a 15-person
    # roster at 10/page — the 4 rows of page 2 displaced Alvarez/Browning/Garcia/
    # Guerrero, and the 3 of them with hours read as absent, failing the hours
    # guardrail with n=3 and blocking the rate-2 split. ADP itself was correct:
    # every one of the three reconciled exactly at Preview.
    #
    # The page ordinal keeps the two properties this key needs: re-reading the
    # same page cannot double-count (same keys overwrite), and a two-rate
    # employee's separate line items stay separate.
    # Paging is what makes the ordinal safe, so a page that does not actually
    # advance must stop the walk: otherwise the same rows are banked again under
    # a fresh ordinal and every hour on them counts twice. Overstated hours would
    # pass nothing downstream but they would fail the guardrail for the wrong
    # reason, hiding a selector drift behind a plausible-looking mismatch.
    # Rewind first, not only afterwards: this is called again after the rate-2
    # split, which leaves the grid on the last page. Starting there banked only
    # that page and reported 3 of 15 employees as the whole roster (live
    # 2026-09-21), turning a clean grid into 10 guardrail failures.
    _grid_rewind(page)
    seen: dict[tuple[int, str], dict] = {}
    last_sig: tuple | None = None
    for page_no in range(6):
        rows = _ag_grid_rows(page)
        sig = tuple(
            (r.get("employee"), str(r.get("row_index")), r.get("reg")) for r in rows
        )
        if sig == last_sig:
            print(
                "[adp_payroll_draft] BREADCRUMB grid_page_did_not_advance "
                f"page={page_no} rows={len(rows)} (stopping; hours read so far kept)"
            )
            break
        last_sig = sig
        for row in rows:
            # Stamp the page: a row-index alone cannot be clicked, because it is
            # only addressable while its own page is displayed.
            row["page_no"] = page_no
            seen[(page_no, str(row.get("row_index")))] = row
        nxt = page.locator("[data-test-id='pagination-chevron-right']").first
        try:
            if nxt.is_visible() and nxt.is_enabled():
                nxt.click()
                page.wait_for_timeout(1_000)
                continue
        except Exception:  # noqa: BLE001
            break
        break
    _grid_rewind(page)
    detail = _aggregate_grid_rows(list(seen.values()))
    print(f"[adp_payroll_draft] ag_enter_hours {detail}")
    return detail


def _paginate_timecard_hours(page) -> dict[str, float]:
    """Total paid hours per employee, summed across their rate lines."""
    detail = _paginate_timecard_detail(page)
    return {name: float(rec.get("hours") or 0) for name, rec in detail.items()}


def extra_rate_line_hours(
    detail: dict[str, dict], *, premium_rate: float
) -> dict[str, float]:
    """Hours parked on each employee's premium-rated line(s).

    This is what a mis-keyed split contributes to their total, and it is not the
    same as the premium they are *owed*: an operator punch edit can change what
    they are owed while leaving the old number on the line (live 2026-09-21,
    Garcia owed 5.25h with 11.48h still on the rate-2 row).

    Hours count wherever they sit past the employee's first line, at the premium
    rate or not. Filtering on the rate hid Alvarez live 2026-09-21: his split was
    half-applied *and* his rate pick had failed, so 1.37h sat on a second line at
    $15.25. Unrecognised, his inflation looked like a real data disagreement, and
    because the gate was all-or-nothing that verdict also blocked the four
    employees whose splits were cleanly repairable.
    """
    out: dict[str, float] = {}
    for name, rec in detail.items():
        rows = rec.get("rows") or []
        if len(rows) < 2:
            continue
        extra = sum(float(r.get("reg") or 0) for r in rows[1:])
        if extra > 0:
            out[name] = round(extra, 2)
    return out


def _open_row_action_menu(page, *, row_index: str) -> bool:
    """Open one Enter-payroll row's "Employee Options" overflow menu.

    The trigger is an ``sdf-action-menu`` custom element, not a ``button`` or
    ``sdf-button`` — querying those found nothing and the first live proof failed
    ``no_row_menu`` on all six employees (2026-09-16). It lives in the pinned-left
    Name cell alongside the employee-warning icon.
    """
    return bool(
        page.evaluate(
            """(idx) => {
              const row = document.querySelector(
                '.ag-pinned-left-cols-container [role="row"][row-index="' + idx + '"]'
              );
              if (!row) return false;
              const menu = row.querySelector(
                'sdf-action-menu[aria-label="Employee Options"], '
                + 'sdf-action-menu.ee-menu-wrapper, sdf-action-menu'
              );
              if (!menu) return false;
              menu.scrollIntoView({ block: 'center' });
              menu.click();
              return true;
            }""",
            row_index,
        )
    )


# A closed row menu still has its items in the DOM, so "exists" is never enough
# to identify the menu we just opened — only "rendered" is.
_JS_VISIBLE = """
  const visible = (el) => {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    for (let n = el; n; n = n.parentElement) {
      if (n.hasAttribute && n.hasAttribute('hidden')) return false;
    }
    return true;
  };
"""


def _click_menu_item(
    page, label: str, *, test_id: str = "", row_index: str = ""
) -> bool:
    """Click a row-menu item belonging to ``row_index``, not merely one that matches.

    ADP renders an action menu for *every* grid row, so a document-wide
    ``querySelector('[data-test-id="optionsAddRowButton"]')`` returns the first
    row's item regardless of which menu is open. That is what it used to do, and
    it is why "Add row" always landed on the first row of the page — live
    2026-09-21 the empty rows piled up on Alvarez (page 1, index 0) and Krause
    (page 2, index 0) while the employees we targeted never got one.

    So it walks a ladder, most specific first. Inside the opened row's subtree,
    a match is correct by construction. Away from it, the element must be
    *rendered*: a closed menu's items are present but have no client rects, which
    is what tells them apart from the menu just opened. A miss logs what it saw,
    so diagnosing the next drift costs no extra ADP login.
    """
    abort_if_forbidden_label(label)
    out = page.evaluate(
        """({ label, testId, rowIndex }) => {
              %s
              const want = label.toLowerCase();
              const sel = 'sdf-menu-item, [role="menuitem"], [role="option"], '
                + 'li, button, sdf-button';
              const hit = (el) => {
                if (testId && el.getAttribute
                    && el.getAttribute('data-test-id') === testId) return true;
                const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                return t.toLowerCase() === want;
              };
              const find = (root) => {
                const pool = [...root.querySelectorAll(sel)];
                if (testId) {
                  for (const el of root.querySelectorAll(
                    '[data-test-id="' + testId + '"]'
                  )) pool.unshift(el);
                }
                return pool.filter(hit);
              };
              const rowOf = (el) => {
                const r = el.closest('[role="row"]');
                return r ? r.getAttribute('row-index') : null;
              };
              const row = rowIndex === '' ? null : document.querySelector(
                '.ag-pinned-left-cols-container [role="row"][row-index="'
                + rowIndex + '"]'
              );
              // Strategy ladder, most specific first. Scoping to the row is
              // already proof of correctness, so visibility is not required
              // there; away from the row it is the only thing that tells the
              // open menu apart from the 14 closed ones.
              const ladder = [];
              if (row) {
                ladder.push(['row_visible', find(row).filter(visible)]);
                ladder.push(['row_any', find(row)]);
              }
              const all = find(document);
              if (rowIndex !== '') {
                ladder.push([
                  'doc_by_row', all.filter((el) => rowOf(el) === rowIndex),
                ]);
              }
              ladder.push(['doc_visible', all.filter(visible)]);
              for (const [how, found] of ladder) {
                if (found.length) {
                  found[0].scrollIntoView({ block: 'center' });
                  found[0].click();
                  return { clicked: true, how, n: found.length };
                }
              }
              // Nothing clicked: describe what is there so the next run does not
              // need another login to find out.
              return {
                clicked: false,
                how: 'none',
                candidates: all.slice(0, 6).map((el) => ({
                  tag: el.tagName,
                  testId: el.getAttribute && el.getAttribute('data-test-id'),
                  row: rowOf(el),
                  rects: el.getClientRects().length,
                  ariaHidden: el.getAttribute && el.getAttribute('aria-hidden'),
                  display: getComputedStyle(el).display,
                  text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
                })),
                rowFound: Boolean(row),
                openMenus: [...document.querySelectorAll(
                  'sdf-menu, [role="menu"], sdf-action-menu'
                )].filter(visible).length,
              };
            }""" % _JS_VISIBLE,
        {"label": label, "testId": test_id, "rowIndex": row_index},
    )
    if not (out or {}).get("clicked"):
        print(f"[adp_payroll_draft] menu_item_miss {label!r} row={row_index} {out}")
        return False
    if out.get("how") != "row_visible":
        print(
            f"[adp_payroll_draft] menu_item_hit {label!r} row={row_index} "
            f"via={out.get('how')} n={out.get('n')}"
        )
    return True


def _select_available_rate(page, *, row_index: str, rate_dollars: float) -> bool:
    """Pick a rate on one grid row via its "Select Available Rates" control.

    The collapsed cell shows only the primary rate even when a second exists on
    the employee's profile (verified live 2026-09-16: Willingham's cell read
    ``$15.2500 / hr`` twice while the opened selector listed both $15.25 and
    $16.25), so the rate must be chosen through the selector, never read off the
    cell. Matching is on the dollars-and-cents prefix because ADP renders four
    decimals (``$16.2500 / hr``).
    """
    opened = page.evaluate(
        """(idx) => {
          const row = document.querySelector(
            '.ag-pinned-left-cols-container [role="row"][row-index="' + idx + '"]'
          );
          const cell = row && row.querySelector('[col-id="availableRates"]');
          const btn = cell && cell.querySelector('sdf-button, button');
          if (!btn) return false;
          btn.scrollIntoView({ block: 'center' });
          btn.click();
          return true;
        }""",
        row_index,
    )
    if not opened:
        print(f"[adp_payroll_draft] no_rate_selector row={row_index}")
        return False
    page.wait_for_timeout(600)
    want = f"${rate_dollars:.2f}"
    # Only rendered options: every row's collapsed selector has its rates in the
    # DOM, so an unguarded document scan can pick another employee's rate.
    picked = page.evaluate(
        """({ want }) => {
          %s
          // Options live in an overlay, never inside a grid row. Scanning the
          // document and trusting visible() clicked *another employee's rate
          // cell*: live 2026-09-21 Alvarez's pick returned '$16.2500 / hr' from
          // Garcia's already-keyed row on the same page, reported success, and
          // left Alvarez at $15.25 — his premium hours priced at base.
          const inGrid = (el) =>
            el.closest('[role="row"]') !== null || el.closest('.ag-cell') !== null;
          const panels = [...document.querySelectorAll(
            'sdf-menu, [role="listbox"], [role="menu"], .ag-popup, .sdf-overlay'
          )].filter((p) => visible(p) && !inGrid(p));

          const scan = (root, guard) => {
            const nodes = [...root.querySelectorAll(
              'sdf-menu-item, [role="menuitem"], [role="option"], li, button, div'
            )];
            for (const el of nodes.reverse()) {
              const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
              if (!/\\/\\s*hr/i.test(t)) continue;
              if (!visible(el)) continue;
              if (guard && inGrid(el)) continue;
              if (t.split('/')[0].trim().startsWith(want)) {
                el.scrollIntoView({ block: 'center' });
                el.click();
                return t;
              }
            }
            return '';
          };

          for (const p of panels) {
            const hit = scan(p, false);
            if (hit) return hit;
          }
          // No recognisable overlay: still refuse anything sitting in the grid.
          return scan(document, true);
        }""" % _JS_VISIBLE,
        {"want": want},
    )
    if not picked:
        # Which rates the selector actually offers. A rate that is not on the
        # employee's ADP profile can never be picked here, so this distinguishes
        # "our selector drifted" from "this employee has no second rate yet".
        offered = page.evaluate(
            """() => {
              %s
              const inGrid = (el) =>
                el.closest('[role="row"]') !== null || el.closest('.ag-cell') !== null;
              const out = [];
              for (const el of document.querySelectorAll(
                'sdf-menu-item, [role="menuitem"], [role="option"], li, button, div'
              )) {
                const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                if (!/\\/\\s*hr/i.test(t)) continue;
                if (t.length > 40) continue;
                // Tag provenance: a rate found in the grid is another row's cell,
                // not something this employee can be paid at.
                out.push({ text: t, rects: el.getClientRects().length,
                           shown: visible(el), in_grid: inGrid(el) });
              }
              return out.slice(0, 12);
            }""" % _JS_VISIBLE
        )
        print(
            f"[adp_payroll_draft] rate_pick_miss row={row_index} want={want} "
            f"offered={offered}",
            flush=True,
        )
    print(
        f"[adp_payroll_draft] rate_pick row={row_index} want={want} got={picked!r}",
        flush=True,
    )
    return bool(picked)


def unrepairable_hours_fails(
    ours: dict[str, float],
    adp: dict[str, float],
    solo: dict[str, float],
    *,
    on_rate2_line: dict[str, float] | None = None,
    tolerance: float = HOURS_TOLERANCE_HOURS,
) -> list[str]:
    """Guardrail failures that a rate-2 repair would *not* explain.

    The hours guardrail blocks the split, and a half-applied split breaks the
    hours guardrail — so a failed earlier run leaves a state that can never be
    fixed by rerunning. That deadlock is why this exists.

    A half-applied split shows up as ADP exceeding the console by exactly the
    hours parked on that employee's premium-rated line, because the line was
    added without reducing the base row. Pass ``on_rate2_line`` to compare
    against the grid; without it we fall back to the premium *owed*, which is
    only the same number until an operator edits punches. Anything else is a real
    disagreement and must keep blocking.

    Returns the failures that remain unexplained; empty means the repair is safe
    to run, and the hours are re-checked afterwards regardless.
    """
    on_line_k = {name_key(k): v for k, v in (on_rate2_line or {}).items()}
    solo_k = {name_key(k): v for k, v in solo.items()}
    ours_k = {name_key(k): v for k, v in ours.items()}
    remaining: list[str] = []
    for fail in hours_guardrail_failures(ours, adp):
        if not fail.startswith("hours_mismatch "):
            remaining.append(fail)
            continue
        label = fail.split("hours_mismatch ", 1)[1].split(" our=")[0]
        key = name_key(label)
        premium = float(on_line_k.get(key) or solo_k.get(key) or 0)
        oh = float(ours_k.get(key) or 0)
        ah = next(
            (v for k, v in adp.items() if name_key(k) == key), None
        )
        if premium <= 0 or ah is None:
            remaining.append(fail)
            continue
        if abs((ah - oh) - premium) > tolerance:
            remaining.append(fail)
    return remaining


def _select_rate_checked(
    page, *, employee: str, row_index: str, rate_dollars: float, attempts: int = 3
) -> bool:
    """Pick a row's rate and confirm the grid took it, retrying if it did not.

    The picker reports what it clicked, not what the row ended up on, and those
    came apart live 2026-09-21: Alvarez's pick logged ``got='$16.2500 / hr'`` while
    the row stayed at $15.25. Since the hours are moved onto that row either way,
    an unverified pick pays the premium hours at base.
    """
    for attempt in range(attempts):
        if not _select_available_rate(
            page, row_index=row_index, rate_dollars=rate_dollars
        ):
            # A draft keeps the rates its employees had when it was started, so a
            # rate added to the profile afterwards is never offered (Cruz,
            # 2026-12-16). The Rate cell itself takes a typed rate.
            page.keyboard.press("Escape")
            page.wait_for_timeout(400)
            print(
                f"[adp_payroll_draft] BREADCRUMB rate_typed {employee!r} "
                f"row={row_index} rate={rate_dollars} (not offered in this draft)"
            )
            if not _fill_grid_amount(
                page, employee=employee, col_id="rate_employee",
                amount=rate_dollars, row_index=row_index,
            ):
                return False
        page.keyboard.press("Escape")
        page.wait_for_timeout(600)
        got = next(
            (
                float(r.get("rate") or 0)
                for r in _employee_rows(page, employee)
                if str(r.get("row_index")) == str(row_index)
            ),
            None,
        )
        if got is not None and abs(got - rate_dollars) < 0.005:
            return True
        print(
            f"[adp_payroll_draft] BREADCRUMB rate_pick_did_not_stick "
            f"{employee!r} row={row_index} want={rate_dollars} got={got} "
            f"attempt={attempt + 1}/{attempts}"
        )
        page.wait_for_timeout(900)
    return False


def _fill_checked(
    page, *, employee: str, amount: float, row_index: str, attempts: int = 3
) -> bool:
    """Write one Regular-hours cell and confirm it took, retrying transient misses.

    ``_fill_grid_amount`` already reads the cell back, but its caller used to
    discard the answer. A single dblclick timeout behind an open dropdown was
    therefore enough to leave a premium row added and its base row unreduced.
    """
    for attempt in range(attempts):
        if _fill_grid_amount(
            page, employee=employee, col_id="REGH",
            amount=amount, row_index=row_index,
        ):
            return True
        print(
            f"[adp_payroll_draft] fill_retry {employee!r} row={row_index} "
            f"want={amount} attempt={attempt + 1}/{attempts}"
        )
        _dismiss_adp_error_dialog(page)
        try:
            page.keyboard.press("Escape")
        except Exception:  # noqa: BLE001
            pass
        page.wait_for_timeout(900)
    return False


class Rate2Plan(NamedTuple):
    """What to do about one employee's existing grid rows.

    ``verdict`` is one of ``split`` (go ahead), ``repair`` (a half-applied split
    to finish), ``already_split`` (leave it), ``suspect`` (report, touch nothing).
    """

    verdict: str
    base_index: str = ""
    base_hours: float = 0.0
    #: An existing empty rate line to reuse rather than adding another.
    reuse_index: str | None = None
    why: str = ""


def _row_is_empty(row: dict) -> bool:
    return all(
        abs(float(row.get(k) or 0)) < 0.005 for k in ("reg", "pers", "hol", "ot")
    )


def _is_foreign_line(row: dict, foreign_rates: frozenset[float]) -> bool:
    """A funded row at another premium rate: another pass's line, not this one's."""
    if not foreign_rates or _row_is_empty(row):
        return False
    rate = float(row.get("rate") or 0)
    return any(abs(rate - f) < 0.005 for f in foreign_rates)


def split_foreign_lines(
    rows: list[dict], foreign_rates: frozenset[float]
) -> tuple[list[dict], float]:
    """(rows this pass owns, Regular hours on other premium lines)."""
    own = [r for r in rows if not _is_foreign_line(r, foreign_rates)]
    foreign = round(
        sum(float(r.get("reg") or 0) for r in rows if _is_foreign_line(r, foreign_rates)), 2
    )
    return own, foreign


def classify_rate2_state(
    lines: list[dict],
    *,
    solo_hours: float,
    want_total: float | None,
    premium_rate: float = 0.0,
    full_total: float | None = None,
) -> Rate2Plan:
    """Decide whether an employee still needs the premium split, from their rows.

    ``lines`` exclude rows already carrying one of the employee's *other*
    premium rates (#642), and ``want_total`` excludes their hours. ``full_total``
    is all their regular hours: re-importing timecards puts that back on the base
    row while every premium line stays, which is a half-applied split too.

    Three things can be true of a live draft, and conflating them is how money
    goes wrong:

    * one funded row carrying all the hours — split it;
    * two funded rows that already reproduce the split — leave it alone, since
      re-splitting pays the uplift twice;
    * anything else — report it. A failed run can leave rows that are present but
      wrong, and "more than one row" is not evidence of a *correct* one.

    Empty rate lines are debris from a failed attempt, not pay. They are reused
    rather than deleted or added to, so repeated attempts cannot make the mess
    grow and no destructive delete path is needed.
    """
    funded = [r for r in lines if not _row_is_empty(r)]
    empty = [r for r in lines if _row_is_empty(r)]
    total = round(sum(float(r.get("reg") or 0) for r in funded), 2)

    def reg(row) -> float:
        return float(row.get("reg") or 0)

    if want_total is None:
        return Rate2Plan("suspect", why=f"no_expected_total lines={len(lines)}")

    if len(funded) == 2:
        # Identify the premium line by its *rate*, not its hours. Hours go stale
        # whenever punches are edited — live 2026-09-21 an operator punch fix cut
        # Garcia's solo time from 11.48h to 5.25h, leaving a correctly-rated line
        # carrying the old number. Matching on hours called that unrecognisable
        # and refused to touch it, which is precisely the row that needs fixing.
        solo_row = None
        if premium_rate > 0:
            rated = [
                r for r in funded
                if abs(float(r.get("rate") or 0) - premium_rate) < 0.005
            ]
            if len(rated) == 1:
                solo_row = rated[0]
        if solo_row is None:
            solo_row = next(
                (r for r in funded if abs(reg(r) - solo_hours) < 0.011), None
            )
        if solo_row is None:
            return Rate2Plan(
                "suspect",
                why=f"two_funded_rows_without_solo_line solo={solo_hours} "
                    f"total={total} want_total={want_total}",
            )
        base_row = next(r for r in funded if r is not solo_row)
        premium_ok = abs(reg(solo_row) - solo_hours) < 0.011
        # A split is only done if the premium line is actually *at* the premium.
        # Live 2026-09-21 Alvarez's rate pick silently failed, leaving 1.37h on
        # its own line at $15.25 — hours in the right shape, paid at base. Judging
        # "already split" on hours alone would mark him done forever.
        rate_ok = premium_rate <= 0 or (
            abs(float(solo_row.get("rate") or 0) - premium_rate) < 0.005
        )
        if abs(total - want_total) < 0.011 and premium_ok and rate_ok:
            return Rate2Plan("already_split")
        if abs(total - want_total) < 0.011:
            # Total is right but the premium line is wrong — either the hours on
            # it are stale or its rate never took. Re-pick the rate and rewrite.
            return Rate2Plan(
                "repair",
                base_index=str(base_row.get("row_index")),
                base_hours=want_total,
                reuse_index=str(solo_row.get("row_index")),
                why=(
                    f"premium_line_wrong on_line={reg(solo_row)} owed={solo_hours} "
                    f"rate={solo_row.get('rate')} want_rate={premium_rate}"
                ),
            )
        if abs(reg(base_row) - want_total) < 0.011 or (
            full_total is not None and abs(reg(base_row) - full_total) < 0.011
        ):
            # Half-applied: the premium row was added but the base row was never
            # reduced, so the employee gained `solo_hours` instead of having them
            # repriced. Live 2026-09-21 this inflated Huynh by 0.97h and Perales
            # by 1.98h. Repairable by writing both rows: the premium row already
            # holds the right hours at the right rate, the base one does not.
            return Rate2Plan(
                "repair",
                base_index=str(base_row.get("row_index")),
                base_hours=want_total,
                reuse_index=str(solo_row.get("row_index")),
                why=f"base_not_reduced base={reg(base_row)} total={total}",
            )
        return Rate2Plan(
            "suspect",
            why=f"total={total} want_total={want_total} lines={len(lines)}",
        )

    if (
        len(funded) == 1
        and full_total is not None
        and abs(total - full_total) < 0.011
        and abs(total - want_total) >= 0.011
    ):
        # Re-imported base row next to another rate's line, and no line at this
        # rate yet: split it down to what is left after the other line.
        return Rate2Plan(
            "split",
            base_index=str(funded[0].get("row_index")),
            base_hours=want_total,
            reuse_index=str(empty[0].get("row_index")) if empty else None,
            why=f"base_reimported total={total} want_total={want_total}",
        )
    if abs(total - want_total) >= 0.011:
        return Rate2Plan(
            "suspect",
            why=f"total={total} want_total={want_total} lines={len(lines)}",
        )
    if len(funded) != 1:
        return Rate2Plan(
            "suspect", why=f"funded_rows={len(funded)} lines={len(lines)}"
        )
    base = funded[0]
    return Rate2Plan(
        "split",
        base_index=str(base.get("row_index")),
        base_hours=reg(base),
        reuse_index=str(empty[0].get("row_index")) if empty else None,
    )


def classify_unowed_rate2(
    lines: list[dict],
    *,
    want_total: float | None,
    premium_rate: float,
    full_total: float | None = None,
) -> Rate2Plan:
    """An employee owed no premium who still has a funded premium-rated line.

    ``unsplit`` (empty the premium line, base row back to ``base_hours``),
    ``clean`` (nothing to undo) or ``suspect`` (report, touch nothing).

    Import resets every base row and leaves rate-2 lines in place, so when a
    punch fix takes someone's solo time to zero their old line is left
    stacked on top (2026-12-14 Austin: Vu +5.82h and Padron +3.32h at $16.25).
    The split repair only visits employees still owed a premium.
    """
    funded = [r for r in lines if not _row_is_empty(r)]
    if len(funded) < 2:
        return Rate2Plan("clean")
    if want_total is None or premium_rate <= 0 or len(funded) != 2:
        return Rate2Plan(
            "suspect", why=f"funded_rows={len(funded)} want_total={want_total}"
        )
    rated = [
        r for r in funded if abs(float(r.get("rate") or 0) - premium_rate) < 0.005
    ]
    if len(rated) != 1:
        return Rate2Plan("suspect", why=f"premium_rated_rows={len(rated)}")
    premium_row = rated[0]
    base_row = next(r for r in funded if r is not premium_row)
    base = float(base_row.get("reg") or 0)
    total = round(base + float(premium_row.get("reg") or 0), 2)
    reimported = full_total is not None and abs(base - full_total) < 0.011
    if abs(base - want_total) >= 0.011 and abs(total - want_total) >= 0.011 and not reimported:
        return Rate2Plan(
            "suspect", why=f"base={base} total={total} want_total={want_total}"
        )
    return Rate2Plan(
        "unsplit",
        base_index=str(base_row.get("row_index")),
        base_hours=want_total,
        reuse_index=str(premium_row.get("row_index")),
        why=f"unowed_premium_line on_line={premium_row.get('reg')} base={base}",
    )


def _fold_back_unowed_rate2(
    page,
    packet: list[PayrollPacketRow],
    *,
    premium_rate: float,
    on_rate2_line: dict[str, float],
    skip: set[str] | None = None,
    hours: dict[str, float] | None = None,
    foreign_rates: frozenset[float] = frozenset(),
) -> dict:
    """Empty premium lines for employees now owed no premium (see ``classify_unowed_rate2``).

    The premium line is emptied before the base row is raised, so a stall
    leaves the draft short rather than overstated. Each employee is tried once.

    ``hours`` is who is owed this rate (default: solo hours); lines at
    ``foreign_rates`` belong to other passes and are left as they are.
    """
    skip_k = {name_key(s) for s in (skip or set())}
    on_line_k = {name_key(k) for k, v in on_rate2_line.items() if v > 0}
    owed = (
        {name_key(k): v for k, v in hours.items()}
        if hours is not None
        else {name_key(r.employee): float(r.solo_premium_hours or 0) for r in packet}
    )
    want = {
        name_key(r.employee): round(float(r.regular_hours or 0), 2)
        for r in packet
        if float(owed.get(name_key(r.employee)) or 0) <= 0
        and name_key(r.employee) in on_line_k
        and name_key(r.employee) not in skip_k
    }
    folded: list[str] = []
    failed: list[str] = []
    for key, want_total in want.items():
        _dismiss_adp_error_dialog(page)
        page_map = _paginate_timecard_detail(page)
        name, rec = next(
            ((n, r) for n, r in page_map.items() if name_key(n) == key),
            (None, None),
        )
        if name is None:
            continue
        lines, foreign = split_foreign_lines(rec.get("rows") or [], foreign_rates)
        full_total = want_total
        want_total = round(want_total - foreign, 2)
        plan = classify_unowed_rate2(
            lines,
            want_total=want_total,
            premium_rate=premium_rate,
            full_total=full_total if foreign else None,
        )
        if plan.verdict == "clean":
            continue
        if plan.verdict == "suspect":
            failed.append(f"{name}: unowed_premium_line {plan.why}")
            print(
                f"[adp_payroll_draft] BREADCRUMB solo_rate2_unsplit_failed {name!r} "
                f"{plan.why} — CHECK THE DRAFT IN ADP",
                flush=True,
            )
            continue
        row_page = {str(r.get("row_index")): int(r.get("page_no") or 0) for r in lines}
        try:
            _grid_goto_page(page, row_page.get(str(plan.reuse_index), 0))
            if not _fill_checked(
                page, employee=name, amount=0.0, row_index=plan.reuse_index
            ):
                raise RuntimeError("premium_clear_failed")
            base_now = next(
                (
                    float(r.get("reg") or 0)
                    for r in lines
                    if str(r.get("row_index")) == plan.base_index
                ),
                0.0,
            )
            if abs(base_now - want_total) >= 0.011:
                _grid_goto_page(page, row_page.get(plan.base_index, 0))
                if not _fill_checked(
                    page, employee=name, amount=want_total, row_index=plan.base_index
                ):
                    raise RuntimeError(f"base_fill_failed want={want_total}")
            page.wait_for_timeout(600)
            after = [
                r for r in _employee_rows_all_pages(page, name)
                if not _row_is_empty(r) and not _is_foreign_line(r, foreign_rates)
            ]
            after_total = round(sum(float(r.get("reg") or 0) for r in after), 2)
            if len(after) != 1 or abs(after_total - want_total) >= 0.011:
                raise RuntimeError(
                    f"after_unsplit funded={len(after)} total={after_total} "
                    f"want={want_total}"
                )
            folded.append(name)
            print(
                f"[adp_payroll_draft] BREADCRUMB solo_rate2_unsplit {name!r} "
                f"{plan.why} total={want_total}",
                flush=True,
            )
        except Exception as exc:  # noqa: BLE001
            failed.append(f"{name}: {exc}")
            print(
                f"[adp_payroll_draft] BREADCRUMB solo_rate2_unsplit_failed {name!r} "
                f"{type(exc).__name__}: {exc} — CHECK THE DRAFT IN ADP",
                flush=True,
            )
    return {"folded": folded, "failed": failed}


def _apply_solo_rate2(
    page,
    packet: list[PayrollPacketRow],
    *,
    premium_rate: float,
    skip: set[str] | None = None,
    hours: dict[str, float] | None = None,
    foreign_rates: frozenset[float] = frozenset(),
) -> dict:
    """Key each eligible employee's premium hours onto a second rate line.

    One pass per premium rate (#642): ``hours`` is who is owed ``premium_rate``
    (default: solo hours). Rows at ``foreign_rates`` are the other passes'
    lines; this pass neither counts nor touches them.

    Sequence per employee, from the live grid probe: the row's overflow menu ->
    "Add row" creates a second line item, its "Select Available Rates" control
    picks the premium rate, the premium hours go in that row's Regular cell, and
    the original row's Regular cell is reduced by the same amount.

    Reducing the original row last matters: if the run dies mid-employee, total
    paid hours are too high and the guardrail catches it, whereas reducing first
    would leave hours missing and a short paycheck that still looks self
    consistent.

    Every employee is verified by re-reading the grid, and any mismatch is
    reported rather than retried — a retry on a half-applied split would double
    the premium line.

    ``skip`` names employees whose grid hours disagree with the console for a
    reason a split does not explain — a punch edited after our last refresh, say.
    They are left untouched and reported, while everyone else is still keyed:
    gating all of them together deadlocked the whole cycle live 2026-09-21, when
    one employee's 0.75h data difference stranded five correct splits.
    """
    applied: list[str] = []
    failed: list[str] = []
    skip_k = {name_key(s) for s in (skip or set())}
    owed = (
        {name_key(k): round(float(v or 0), 2) for k, v in hours.items()}
        if hours is not None
        else {
            name_key(r.employee): round(float(r.solo_premium_hours or 0), 2)
            for r in packet
        }
    )
    wanted = {
        k: v for k, v in owed.items() if v > 0 and k not in skip_k
    }
    for r in packet:
        key = name_key(r.employee)
        if float(owed.get(key) or 0) > 0 and key in skip_k:
            failed.append(f"{r.employee}:hours_disagree_not_a_split")
            print(
                f"[adp_payroll_draft] BREADCRUMB solo_rate2_employee_skipped "
                f"{r.employee!r} premium={owed[key]} rate={premium_rate} "
                f"reason=hours_disagree_not_a_split"
            )
    if not wanted:
        return {"applied": [], "failed": failed, "premium_hours": 0.0}

    # Regular hours we expect each employee's rate lines to add back up to, used
    # to audit a split that already exists rather than assuming it is ours.
    expected_total = {
        name_key(r.employee): round(float(r.regular_hours or 0), 2)
        for r in packet
    }

    done: set[str] = set()
    for _ in range(6):
        # One employee per *fresh* grid read. "Add row" renumbers every row below
        # the insert, so a snapshot taken before the first insert addresses the
        # wrong rows for everyone after it. Live 2026-09-21: Alvarez's insert
        # shifted the grid, Garcia's stale base index then pointed at another
        # employee's row, and the run wrote 41.65 h somewhere it did not belong.
        # Re-reading before every mutation is the only index that stays true.
        while True:
            _dismiss_adp_error_dialog(page)
            # Read every page, not just the displayed one. An employee's two rate
            # lines can straddle a page boundary, and a page-local read then sees
            # only the fragment on screen: live 2026-09-21 Huynh's base row sat on
            # one page and her 0.97h premium row on the next, so she read as a
            # 0.97h employee against an expected 42.68h and was refused as
            # "unexpected_existing_split" — the one row that needed repairing.
            page_map = _paginate_timecard_detail(page)
            todo = [
                (n, r)
                for n, r in page_map.items()
                if name_key(n) in wanted and name_key(n) not in done
            ]
            if not todo:
                break
            name, rec = todo[0]
            key = name_key(name)
            done.add(key)  # one attempt each, success or not: never retry a
            # half-applied split, which would double the premium line.
            solo = wanted[key]
            lines, foreign = split_foreign_lines(rec.get("rows") or [], foreign_rates)
            full_total = expected_total.get(key)
            want_total = (
                round(full_total - foreign, 2) if full_total is not None else None
            )
            plan = classify_rate2_state(
                lines,
                solo_hours=solo,
                want_total=want_total,
                premium_rate=premium_rate,
                full_total=full_total if foreign else None,
            )
            if plan.verdict == "already_split":
                print(
                    f"[adp_payroll_draft] BREADCRUMB solo_rate2_skip_existing "
                    f"{name!r} line_items={len(lines)} solo={solo}"
                )
                applied.append(name)
                continue
            if plan.verdict == "repair":
                print(
                    f"[adp_payroll_draft] BREADCRUMB solo_rate2_repairing "
                    f"{name!r} {plan.why}"
                )
            if plan.verdict == "suspect":
                failed.append(f"{name}: unexpected_existing_split {plan.why}")
                print(
                    "[adp_payroll_draft] BREADCRUMB solo_rate2_failed "
                    f"{name!r} unexpected_existing_split {plan.why} "
                    "— CHECK THE DRAFT IN ADP",
                    flush=True,
                )
                continue
            base_idx = plan.base_index
            base_reg = plan.base_hours
            keep, premium = rate2_split(
                adp_regular_hours=base_reg, solo_hours=solo
            )
            if premium <= 0:
                continue
            # A row index is only clickable while its own page is displayed, and
            # the two rows of a straddling employee live on different pages.
            row_page = {
                str(r.get("row_index")): int(r.get("page_no") or 0) for r in lines
            }
            base_page = row_page.get(str(base_idx), 0)

            def _show(idx: str | None) -> None:
                # Fall back to the base row's page, never page 0: a row added by
                # "Add row" is not in `row_page` yet, and it lands next to the base
                # row. Defaulting to 0 would drive the fill at whichever unrelated
                # row happens to hold that index on the first page.
                if idx is not None:
                    _grid_goto_page(page, row_page.get(str(idx), base_page))

            try:
                _show(base_idx)
                if plan.reuse_index is not None:
                    # An earlier failed run can leave empty rate lines behind.
                    # Reuse one instead of adding another: deleting rows is a
                    # destructive path we do not need, and adding more would let
                    # the debris grow on every attempt.
                    print(
                        f"[adp_payroll_draft] BREADCRUMB solo_rate2_reusing_empty_row "
                        f"{name!r} row={plan.reuse_index}"
                    )
                    base_now, new_now = base_idx, plan.reuse_index
                else:
                    rows_before = len(_ag_grid_rows(page))
                    if not _open_row_action_menu(page, row_index=base_idx):
                        raise RuntimeError("no_row_menu")
                    page.wait_for_timeout(600)
                    if not _click_menu_item(
                        page,
                        "Add row",
                        test_id="optionsAddRowButton",
                        row_index=base_idx,
                    ):
                        raise RuntimeError("no_add_row")
                    page.wait_for_timeout(1_500)
                    _dismiss_adp_error_dialog(page)
                    # Distinguish "no row appeared" from "a row appeared on
                    # someone else", which is what a document-wide menu lookup
                    # used to do and which otherwise reads identically from this
                    # employee's side.
                    grew = len(_ag_grid_rows(page)) - rows_before
                    mine = (
                        len(split_foreign_lines(_employee_rows(page, name), foreign_rates)[0])
                        if foreign_rates
                        else _employee_line_count(page, name)
                    )
                    if grew > 0 and mine < 2:
                        raise RuntimeError(
                            f"add_row_landed_elsewhere grew={grew} mine={mine}"
                        )

                    # Re-resolve BOTH indices from the post-insert grid. The
                    # original row can move too, so neither the remembered base
                    # index nor "whatever is not the base index" is trustworthy.
                    base_now, new_now = _rate2_row_indices(
                        page, employee=name, base_reg=base_reg,
                        foreign_rates=foreign_rates,
                    )
                    if new_now is None or base_now is None:
                        raise RuntimeError(
                            f"no_new_row lines={_employee_line_count(page, name)}"
                        )
                _show(new_now)
                # Verified pick: the row must end up on the premium, not merely
                # have the premium clicked at it. `_select_rate_checked` presses
                # Escape after each try, which also closes the dropdown before we
                # type — left open it overlays the grid and the base-row dblclick
                # times out behind it, which is how Garcia ended up at
                # 53.13 + 11.48 = 64.61 live on 2026-09-21.
                if not _select_rate_checked(
                    page,
                    employee=name,
                    row_index=new_now,
                    rate_dollars=premium_rate,
                ):
                    raise RuntimeError("no_rate_pick")

                # Reduce the base row FIRST, then add the premium. Both fills are
                # checked and the base is restored if the second fails, so an
                # aborted split can never leave the draft paying *more* than the
                # console. An overstated draft is the dangerous one: it is
                # self-consistent enough for a human to approve.
                _show(base_now)
                if not _fill_checked(
                    page, employee=name, amount=keep, row_index=base_now
                ):
                    raise RuntimeError(f"base_fill_failed want={keep}")
                _show(new_now)
                if not _fill_checked(
                    page, employee=name, amount=premium, row_index=new_now
                ):
                    _show(base_now)
                    restored = _fill_checked(
                        page, employee=name, amount=base_reg, row_index=base_now
                    )
                    raise RuntimeError(
                        f"premium_fill_failed want={premium} "
                        f"base_restored={restored}"
                    )
                page.wait_for_timeout(600)
                # Count only rows that carry hours. Leftover empty rate lines are
                # debris, and counting them failed Perales at exactly the moment
                # her split had in fact landed correctly (live 2026-09-21).
                #
                # Read more than once: AG Grid repaints asynchronously after a
                # cell edit, and a continuation row mid-repaint has no body cells,
                # so it reads as absent. That is what failed Huynh with
                # "total_changed before=29.52 after=28.55" on a split that had
                # actually landed — the 0.97 row simply had not painted yet.
                after_rows: list[dict] = []
                after_total = 0.0
                for attempt in range(3):
                    after_rows = [
                        r for r in _employee_rows_all_pages(page, name)
                        if not _row_is_empty(r)
                        and not _is_foreign_line(r, foreign_rates)
                    ]
                    after_total = round(
                        sum(float(r.get("reg") or 0) for r in after_rows), 2
                    )
                    if len(after_rows) == 2 and abs(after_total - base_reg) < 0.011:
                        break
                    if attempt < 2:
                        page.wait_for_timeout(900)
                if len(after_rows) != 2:
                    raise RuntimeError(
                        f"expected_2_funded_lines got={len(after_rows)} "
                        f"total={after_total}"
                    )
                if abs(after_total - base_reg) >= 0.011:
                    raise RuntimeError(
                        f"total_changed before={base_reg} after={after_total}"
                    )
                # Hours in the right places prove nothing about the *rate* they
                # are paid at, and the rate is the entire point. Live 2026-09-21
                # Alvarez's pick reported success ("got='$16.2500 / hr'") while the
                # row stayed at $15.25, so his 1.37h were split off and then paid
                # at base — a silent $1.37 shortfall the hours check waved through.
                if not any(
                    abs(float(r.get("rate") or 0) - premium_rate) < 0.005
                    for r in after_rows
                ):
                    raise RuntimeError(
                        f"premium_rate_not_set want={premium_rate} "
                        f"rates={[r.get('rate') for r in after_rows]}"
                    )
                applied.append(name)
                print(
                    f"[adp_payroll_draft] BREADCRUMB solo_rate2_applied {name!r} "
                    f"rate1={keep} rate2={premium} total={base_reg} "
                    f"rate={premium_rate}",
                    flush=True,
                )
            except Exception as exc:  # noqa: BLE001
                failed.append(f"{name}: {exc}")
                print(
                    f"[adp_payroll_draft] BREADCRUMB solo_rate2_failed {name!r} "
                    f"{type(exc).__name__}: {exc} — CHECK THE DRAFT IN ADP",
                    flush=True,
                )
        nxt = page.locator("[data-test-id='pagination-chevron-right']").first
        try:
            if nxt.is_visible() and nxt.is_enabled():
                nxt.click()
                page.wait_for_timeout(1_000)
                continue
        except Exception:  # noqa: BLE001
            break
        break

    return {
        "applied": applied,
        "failed": failed,
        "premium_hours": round(sum(wanted.values()), 2),
    }


def _employee_rows(page, employee: str) -> list[dict]:
    """Every line item currently on screen for one employee, from a fresh read."""
    want = name_key(employee)
    return [
        r for r in _ag_grid_rows(page)
        if name_key(r.get("employee") or "") == want
    ]


def _employee_rows_all_pages(page, employee: str) -> list[dict]:
    """Every line item for one employee, across all grid pages.

    Verifying a split from the displayed page alone under-reads a straddling
    employee, and the split then looks like it lost hours it never lost.
    """
    want = name_key(employee)
    for name, rec in _paginate_timecard_detail(page).items():
        if name_key(name) == want:
            return list(rec.get("rows") or [])
    return []


def _employee_line_count(page, employee: str) -> int:
    return len(_employee_rows(page, employee))


def _rate2_row_indices(
    page, *, employee: str, base_reg: float,
    foreign_rates: frozenset[float] = frozenset(),
) -> tuple[str | None, str | None]:
    """Locate (original, newly-added) row indices after an "Add row".

    Identified by content, not position: the original is the row still carrying
    the pre-split Regular hours, the new one is the empty row. Position is not
    usable because the insert renumbers rows, and "the index that is not the old
    base index" silently resolves to the original when the insert lands above it.
    """
    rows, _foreign = split_foreign_lines(_employee_rows(page, employee), foreign_rates)
    if len(rows) != 2:
        return (None, None)
    base = next(
        (r for r in rows if abs(float(r.get("reg") or 0) - base_reg) < 0.011), None
    )
    if base is None:
        return (None, None)
    new = next((r for r in rows if r is not base), None)
    if new is None:
        return (None, None)
    return (str(base.get("row_index")), str(new.get("row_index")))


def _new_row_index_for(page, *, employee: str, exclude: str) -> str | None:
    """The row-index of an employee's newly added line item."""
    for row in _ag_grid_rows(page):
        if name_key(row.get("employee") or "") != name_key(employee):
            continue
        idx = str(row.get("row_index"))
        if idx != exclude:
            return idx
    return None


def _preview_pay_rows(page, *, log: bool = True) -> dict[str, dict[str, float]]:
    raw = page.evaluate(
        """() => {
          const num = (t) => {
            const s = (t || '').replace(/[$,]/g, '').trim();
            const n = parseFloat(s);
            return Number.isFinite(n) ? n : 0;
          };
          const headers = [...document.querySelectorAll(
            '[role="columnheader"], th'
          )].map(h => (h.innerText || '').replace(/\\s+/g, ' ').trim().toLowerCase());
          const hi = (needles) => {
            for (let i = 0; i < headers.length; i++) {
              if (needles.some(n => headers[i].includes(n))) return i;
            }
            return -1;
          };
          const iHrs = hi(['total hours', 'hours']);
          const iGross = hi(['gross']);
          const out = {};
          const rows = document.querySelectorAll(
            '.ag-pinned-left-cols-container [role="row"], table tbody tr, [role="row"]'
          );
          /* Prefer preview grid: name pinned, hours/gross in center. */
          for (const row of document.querySelectorAll(
            '.ag-pinned-left-cols-container [role="row"]'
          )) {
            const idx = row.getAttribute('row-index');
            const name = (row.innerText || '').replace(/\\s+/g, ' ').trim();
            if (!name.includes(',')) continue;
            const body = document.querySelector(
              '.ag-center-cols-container [role="row"][row-index="' + idx + '"]'
            );
            const cells = body
              ? [...body.querySelectorAll('[role="gridcell"]')].map(c => (c.innerText || '').trim())
              : [];
            out[name.split('\\n')[0].trim()] = {
              hours: iHrs >= 0 && cells[iHrs] != null ? num(cells[iHrs]) : num(cells[0] || ''),
              gross: iGross >= 0 && cells[iGross] != null ? num(cells[iGross]) : 0,
            };
          }
          if (Object.keys(out).length) return { headers, rows: out };
          for (const tr of document.querySelectorAll('table tr')) {
            const cells = [...tr.querySelectorAll('td, th, [role="gridcell"]')]
              .map(td => (td.innerText || '').trim());
            const blob = (tr.innerText || '').replace(/\\s+/g, ' ').trim();
            const nameCell = (cells[0] || blob).split('\\n')[0].trim();
            if (!nameCell.includes(',')) continue;
            const name = nameCell.replace(/\\s*regular\\b.*$/i, '').trim();
            out[name] = {
              hours: iHrs >= 0 && cells[iHrs] ? num(cells[iHrs]) : num(cells[2] || ''),
              gross: iGross >= 0 && cells[iGross] ? num(cells[iGross]) : num(cells[3] || ''),
            };
          }
          return { headers, rows: out };
        }"""
    )
    if log:
        print(f"[adp_payroll_draft] preview_rows {raw}")
    if not isinstance(raw, dict):
        return {}
    return raw.get("rows") or {}


def _read_preview_pages(page) -> dict[str, dict[str, float]]:
    """Every Preview page, waiting for each page turn to show new rows.

    A fixed 800ms wait after the click sometimes read page 1 twice and never page 2.
    """
    rows: dict[str, dict[str, float]] = {}
    for _ in range(6):
        shown = _preview_pay_rows(page)
        rows.update(shown)
        nxt = page.locator("[data-test-id='pagination-chevron-right']").first
        try:
            if not (nxt.is_visible() and nxt.is_enabled()):
                break
            nxt.click()
        except Exception:  # noqa: BLE001
            break
        for _ in range(20):
            page.wait_for_timeout(250)
            if set(_preview_pay_rows(page, log=False)) != set(shown):
                break
        else:
            break
    return rows


def missing_preview_rows(
    rows: dict[str, dict[str, float]], packet: list[Any]
) -> list[str]:
    """Employees the console pays for hours who have no Preview row."""
    shown = {name_key(k) for k in rows}
    return sorted(
        r.employee
        for r in packet
        if (r.regular_hours + r.ot_hours) > 0 and name_key(r.employee) not in shown
    )


def combine_preview_totals(
    rows: dict[str, dict[str, float]],
    footer: dict[str, float | None] | None = None,
) -> tuple[float | None, float | None]:
    """Prefer Preview footer Total hours / Gross pay; else sum grid rows."""
    footer = footer or {}
    row_h = round(sum(float(r.get("hours") or 0) for r in rows.values()), 2)
    row_g = round(sum(float(r.get("gross") or 0) for r in rows.values()), 2)
    fh = footer.get("hours")
    fg = footer.get("gross")
    if fh not in (None,) and float(fh or 0) > 0:
        hours = round(float(fh), 2)
    elif row_h:
        hours = row_h
    else:
        hours = None
    if fg not in (None,) and float(fg or 0) > 0:
        gross = round(float(fg), 2)
    elif row_g:
        gross = row_g
    else:
        gross = None
    return hours, gross


def _preview_footer_totals(page) -> dict[str, float | None]:
    raw = page.evaluate(
        """() => {
          const num = (t) => {
            const s = (t || '').replace(/[$,]/g, '').trim();
            const n = parseFloat(s);
            return Number.isFinite(n) ? n : null;
          };
          const text = document.body.innerText || '';
          const hours = text.match(/Total hours\\s+([0-9,.]+)/i);
          const gross = text.match(/Gross pay\\s+\\$?([0-9,.]+)/i);
          return {
            hours: hours ? num(hours[1]) : null,
            gross: gross ? num(gross[1]) : null,
          };
        }"""
    )
    print(f"[adp_payroll_draft] preview_footer {raw}")
    if not isinstance(raw, dict):
        return {"hours": None, "gross": None}
    return {
        "hours": raw.get("hours"),
        "gross": raw.get("gross"),
    }


def _print_hours_wages_compare(
    packet: list[PayrollPacketRow],
    adp_hours: dict[str, float],
    preview: dict[str, dict[str, float]],
    *,
    premium_rate: float = 0.0,
) -> None:
    print("[adp_payroll_draft] COMPARE hours (console vs ADP Enter) and wages vs Preview Gross")
    print(
        "[adp_payroll_draft] NOTE wages≠Gross: Gross = wages + tips + bonus + perks"
    )
    adp_h = {name_key(k): (k, v) for k, v in adp_hours.items()}
    prev_k = {name_key(k): (k, v) for k, v in preview.items()}
    for row in packet:
        key = name_key(row.employee)
        ours_h = round(row.regular_hours + row.ot_hours, 2)
        ah = adp_h.get(key, (None, None))[1]
        pr = prev_k.get(key, (None, {}))[1] or {}
        ph = pr.get("hours")
        pg = pr.get("gross")
        # Expected Gross must price the premium hours at the premium, exactly as
        # the keyed rate-2 line does, or every premium reads as a discrepancy.
        ours_total = expected_gross_dollars(row, premium_rate=premium_rate)
        h_ok = ah is not None and abs(ours_h - ah) <= HOURS_TOLERANCE_HOURS
        w_ok = (
            pg is not None
            and abs(ours_total - pg) <= WAGE_TOLERANCE_DOLLARS
        )
        print(
            f"[adp_payroll_draft] COMPARE {row.employee}: "
            f"hours our={ours_h} adp={ah} {'OK' if h_ok else 'DIFF'} | "
            f"wages={row.est_wages_dollars} tips={row.tips_dollars} "
            f"bonus={row.bonus_dollars} perk={row.misc_reimbursement_dollars} | "
            f"total_pay our={ours_total} preview_gross={pg} {'OK' if w_ok else 'DIFF'}"
        )
    n_h = sum(
        1
        for row in packet
        if abs(
            (adp_h.get(name_key(row.employee), (None, None))[1] or -999)
            - round(row.regular_hours + row.ot_hours, 2)
        )
        <= HOURS_TOLERANCE_HOURS
    )
    n_g = sum(
        1
        for row in packet
        if (prev_k.get(name_key(row.employee), (None, {}))[1] or {}).get("gross")
        is not None
        and abs(
            expected_gross_dollars(row, premium_rate=premium_rate)
            - float((prev_k.get(name_key(row.employee), (None, {}))[1] or {}).get("gross"))
        )
        <= WAGE_TOLERANCE_DOLLARS
    )
    print(
        f"[adp_payroll_draft] COMPARE_SUMMARY hours_ok={n_h}/{len(packet)} "
        f"gross_ok={n_g}/{len(packet)}"
    )


def _dismiss_early_run_modal(page) -> None:
    """Mid-period: ADP asks Off-cycle vs continue regular. Never Off-cycle."""
    no = page.get_by_role(
        "button", name="No, Continue with this Regular Payroll"
    ).first
    try:
        no.wait_for(state="visible", timeout=8_000)
    except Exception:  # noqa: BLE001
        return
    abort_if_forbidden_label(no.inner_text() or "No, Continue")
    print("[adp_payroll_draft] BREADCRUMB continue regular (not Off-cycle)")
    no.click()
    page.wait_for_timeout(2_000)


_ADP_NOTICE_HEADINGS = (
    "Something isn't quite right",
    # Informational, e.g. "Hours entered for X are more than their standard 30";
    # it covers the grid until acknowledged (live 2026-10-06).
    "Something you should be aware of",
)


def _dismiss_adp_error_dialog(page) -> bool:
    """OK/Close on an ADP error or notice pane. Never Save."""
    heading = ""
    for text in _ADP_NOTICE_HEADINGS:
        try:
            if page.get_by_text(text).first.is_visible():
                heading = text
                break
        except Exception:  # noqa: BLE001
            continue
    if not heading:
        return False
    for name in (r"^OK$", r"^Close$", r"^Got it$"):
        btn = page.get_by_role("button", name=re.compile(name, re.I)).first
        try:
            if btn.is_visible():
                abort_if_forbidden_label(btn.inner_text() or "OK")
                print(f"[adp_payroll_draft] BREADCRUMB dismiss ADP dialog {heading!r}")
                btn.click()
                page.wait_for_timeout(1_500)
                return True
        except Exception:  # noqa: BLE001
            continue
    page.keyboard.press("Escape")
    page.wait_for_timeout(500)
    return True


def _import_with_cancel_retry(page, *, allow_start: bool, resume_only: bool = False) -> None:
    """If Import is blocked (error modal / stuck wizard), Cancel and Start again.

    ``resume_only`` never Deletes: the draft is the operator's, so a retry only
    reopens it from Payroll Home.
    """
    last: Exception | None = None
    for attempt in range(1, 4):
        try:
            _dismiss_adp_error_dialog(page)
            _click_import_not_finish(page)
            return
        except Exception as exc:  # noqa: BLE001
            last = exc
            print(
                f"[adp_payroll_draft] BREADCRUMB import_fail attempt={attempt}/3 "
                f"({exc}); cancel and retry"
            )
            if not resume_only:
                _click_delete_in_progress(page)
            _open_payroll_home(page)
            if resume_only or allow_start:
                (_click_resume_if_present if resume_only else _click_start_if_present)(page)
                try:
                    _wait_wizard_ready(page)
                except Exception as wait_exc:  # noqa: BLE001
                    print(f"[adp_payroll_draft] wizard wait after retry ({wait_exc})")
            page.wait_for_timeout(1_000)
    raise RuntimeError(f"import_retry_exhausted {last}") from last


def _zero_hours_not_on_console(page, ours: dict[str, float]) -> int:
    """Clear REGH/PERSH/HOLH/OT for ADP names with hours we do not have (1:1)."""
    ours_k = {name_key(k): v for k, v in ours.items()}
    zeroed = 0
    for _ in range(6):
        page_map = _ag_enter_page_hours(page)
        for name, rec in page_map.items():
            ah = float(rec.get("hours") or 0)
            oh = float(ours_k.get(name_key(name), 0.0) or 0.0)
            if ah <= 0 or oh > 0:
                continue
            print(
                f"[adp_payroll_draft] BREADCRUMB zero_stale_hours {name!r} "
                f"adp={ah} our={oh} line_items={len(rec.get('rows') or [])}"
            )
            # Every line item, not just the first: a two-rate employee's premium
            # row would otherwise survive the clear and still get paid.
            for line in rec.get("rows") or []:
                idx = line.get("row_index")
                for col_id, key in (
                    ("REGH", "reg"),
                    ("PERSH", "pers"),
                    ("HOLH", "hol"),
                ):
                    if float(line.get(key) or 0) > 0:
                        _fill_grid_amount(
                            page, employee=name, col_id=col_id,
                            amount=0.0, row_index=idx,
                        )
                if float(line.get("ot") or 0) > 0:
                    for col_id in ("OVTH", "NQOVTH"):
                        _fill_grid_amount(
                            page, employee=name, col_id=col_id,
                            amount=0.0, row_index=idx,
                        )
            zeroed += 1
        nxt = page.locator("[data-test-id='pagination-chevron-right']").first
        try:
            if nxt.is_visible() and nxt.is_enabled():
                nxt.click()
                page.wait_for_timeout(800)
                continue
        except Exception:  # noqa: BLE001
            break
        break
    prev = page.locator("[data-test-id='pagination-chevron-left']").first
    for _ in range(6):
        try:
            if prev.is_visible() and prev.is_enabled():
                prev.click()
                page.wait_for_timeout(400)
            else:
                break
        except Exception:  # noqa: BLE001
            break
    return zeroed


def _click_import_not_finish(page) -> None:
    import re

    latest = page.get_by_role(
        "button", name=re.compile(r"Import latest timecards", re.I)
    ).first
    try:
        if latest.is_visible():
            abort_if_forbidden_label(latest.inner_text() or "Import latest timecards")
            print("[adp_payroll_draft] BREADCRUMB Import latest timecards (not Skip)")
            latest.click()
            page.wait_for_timeout(3_000)
            _dismiss_early_run_modal(page)
            page.get_by_role("button", name="Preview payroll").wait_for(
                state="visible", timeout=60_000
            )
            return
    except Exception:  # noqa: BLE001
        pass
    imp = page.locator("[data-test-id='timeImportButton']").first
    imp.wait_for(state="visible", timeout=15_000)
    abort_if_forbidden_label(imp.inner_text() or "Import")
    print("[adp_payroll_draft] BREADCRUMB clicking Import (not Finish later)")
    imp.click()
    page.wait_for_timeout(3_000)
    _dismiss_early_run_modal(page)
    page.get_by_role("button", name="Preview payroll").wait_for(
        state="visible", timeout=60_000
    )


def _click_preview_only(page) -> None:
    """Preview payroll button on Enter payroll. Never Save / Finish Later / Approve."""
    _dismiss_adp_error_dialog(page)
    _dismiss_early_run_modal(page)
    btn = page.locator("[data-test-id='pdeNextButton']").first
    try:
        btn.wait_for(state="visible", timeout=15_000)
    except Exception:
        btn = page.get_by_role("button", name="Preview payroll").first
        btn.wait_for(state="visible", timeout=15_000)
    abort_if_forbidden_label(btn.inner_text() or "Preview payroll")
    page.keyboard.press("Escape")
    page.wait_for_timeout(400)
    print("[adp_payroll_draft] BREADCRUMB clicking Preview payroll")
    btn.click()
    if _wait_preview_ready(page):
        return
    # Preview normally renders in 9-18s; the hangs seen in prod never recovered
    # by waiting longer, so press it once more before giving up.
    try:
        if btn.is_visible():
            print("[adp_payroll_draft] BREADCRUMB preview_reclick")
            btn.click()
            if _wait_preview_ready(page):
                return
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] BREADCRUMB preview_reclick_failed {exc!r}")
    raise RuntimeError("preview_wait_timeout")


def _wait_preview_ready(page) -> bool:
    for _ in range(45):
        try:
            if page.get_by_text("Processing", exact=True).first.is_visible():
                page.wait_for_timeout(1_000)
                continue
        except Exception:  # noqa: BLE001
            pass
        try:
            if (
                page.get_by_text("Does this look right?").first.is_visible()
                or page.get_by_text("Payrun Total").first.is_visible()
                or page.get_by_text("Gross pay").first.is_visible()
            ):
                print(f"[adp_payroll_draft] preview_ready url={page.url}")
                return True
        except Exception:  # noqa: BLE001
            pass
        page.wait_for_timeout(1_000)
    print("[adp_payroll_draft] BREADCRUMB preview_wait_timeout")
    return False


def _dismiss_looks_right_for_screenshot(page) -> None:
    """Close ADP's issues modal so the Preview table is visible. Never Approve."""
    modal = page.get_by_text("Does this look right?").first
    try:
        if not modal.is_visible():
            return
    except Exception:  # noqa: BLE001
        return
    ignore = page.get_by_role("button", name="Ignore issues").first
    try:
        ignore.wait_for(state="visible", timeout=5_000)
        abort_if_forbidden_label(ignore.inner_text() or "Ignore issues")
        print("[adp_payroll_draft] BREADCRUMB Ignore issues (not Approve)")
        ignore.click()
        page.wait_for_timeout(2_000)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] ignore_issues skip ({exc})")


def _grid_headers(page) -> list[str]:
    return page.evaluate(
        """() => [...document.querySelectorAll('[role="columnheader"], th')]
          .map(h => (h.innerText || '').trim())
          .filter(Boolean)"""
    ) or []


def _row_index_for_employee(page, employee: str) -> str | None:
    last = employee.split(",")[0].strip().lower()
    return page.evaluate(
        """(last) => {
          for (const row of document.querySelectorAll(
            '.ag-pinned-left-cols-container [role="row"]'
          )) {
            const txt = (row.innerText || '').replace(/\\s+/g, ' ').toLowerCase();
            if (txt.includes(last)) return row.getAttribute('row-index');
          }
          return null;
        }""",
        last,
    )


def _read_grid_cell(page, *, row_index: str, col_id: str) -> str:
    return (
        page.evaluate(
            """({ idx, colId }) => {
              // Rate is pinned left; money columns live in the center container.
              const cell = document.querySelector(
                '.ag-center-cols-container [role="row"][row-index="' + idx + '"] [col-id="' + colId + '"], ' +
                '.ag-pinned-left-cols-container [role="row"][row-index="' + idx + '"] [col-id="' + colId + '"]'
              );
              return cell ? (cell.innerText || '').trim() : '';
            }""",
            {"idx": row_index, "colId": col_id},
        )
        or ""
    )


def _ensure_ag_col_visible(page, col_id: str) -> bool:
    """Scroll the Enter-payroll AG Grid until col_id is in the DOM. Never Customize/Save.

    Each step waits a frame: the grid renders newly scrolled-in columns
    asynchronously, so a synchronous loop never sees them (2026-12-02: BONA /
    ADVNTA reported not-in-grid and two carried bonuses were not cleared).
    """
    info = page.evaluate(
        """async (colId) => {
          const headerIds = () => [...document.querySelectorAll('.ag-header-cell')]
            .map(h => h.getAttribute('col-id') || '');
          const hit = () => document.querySelector('[col-id="' + colId + '"]');
          if (hit()) {
            hit().scrollIntoView({ inline: 'center', block: 'nearest' });
            return { ok: true, how: 'already', ids: headerIds() };
          }
          const root = document.querySelector('.ag-root');
          const api = root && (root.__agComponent && root.__agComponent.api
            || root.__agGridInstance && root.__agGridInstance.api);
          if (api && typeof api.ensureColumnVisible === 'function') {
            try { api.ensureColumnVisible(colId); } catch (e) {}
            await new Promise((r) => setTimeout(r, 60));
            if (hit()) {
              hit().scrollIntoView({ inline: 'center', block: 'nearest' });
              return { ok: true, how: 'ensureColumnVisible', ids: headerIds() };
            }
          }
          const vp = document.querySelector('.ag-center-cols-viewport')
            || document.querySelector('.ag-body-horizontal-scroll-viewport');
          if (!vp) return { ok: false, how: 'no-viewport', ids: headerIds() };
          vp.scrollLeft = 0;
          for (let i = 0; i < 80; i++) {
            vp.scrollLeft += 140;
            await new Promise((r) => setTimeout(r, 60));
            if (hit()) {
              hit().scrollIntoView({ inline: 'center', block: 'nearest' });
              return { ok: true, how: 'scroll-' + i, ids: headerIds() };
            }
          }
          return {
            ok: false, how: 'not-in-grid', ids: headerIds(),
            scrollLeft: vp.scrollLeft, scrollWidth: vp.scrollWidth,
          };
        }""",
        col_id,
    )
    print(f"[adp_payroll_draft] ensure_col {col_id} {info}", flush=True)
    return bool(isinstance(info, dict) and info.get("ok"))


def _fill_grid_amount(
    page,
    *,
    employee: str,
    col_id: str,
    amount: float,
    row_index: str | None = None,
) -> bool:
    """Playwright-dblclick the AG Grid body cell (pinned names, center money).

    ``row_index`` addresses one specific line item. Without it the name lookup
    returns the employee's first row, which is wrong for anyone paid at two
    rates.
    """
    _dismiss_adp_error_dialog(page)
    idx = row_index if row_index is not None else _row_index_for_employee(page, employee)
    if idx is None:
        print(f"[adp_payroll_draft] no_cell {employee} {col_id} {{'ok': False, 'why': 'no_name'}}")
        return False
    cell = page.locator(
        f'.ag-center-cols-container [role="row"][row-index="{idx}"] [col-id="{col_id}"], '
        f'.ag-pinned-left-cols-container [role="row"][row-index="{idx}"] [col-id="{col_id}"]'
    ).first
    try:
        _ensure_ag_col_visible(page, col_id)
        cell.scroll_into_view_if_needed(timeout=8_000)
        cell.dblclick(timeout=5_000)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_payroll_draft] no_cell {employee} {col_id} dblclick {exc}")
        return False
    page.wait_for_timeout(250)
    typed = f"{amount:.2f}"
    page.keyboard.press("Meta+A")
    page.keyboard.type(typed, delay=20)
    page.keyboard.press("Enter")
    page.wait_for_timeout(250)
    shown = _read_grid_cell(page, row_index=idx, col_id=col_id)
    print(
        f"[adp_payroll_draft] cell_after {employee} {col_id} typed={typed} shown={shown!r}",
        flush=True,
    )
    digits = "".join(ch for ch in shown if ch.isdigit() or ch in ".-")
    try:
        return abs(float(digits or "0") - amount) < 0.02
    except ValueError:
        return False


def _fill_col_ids(page) -> dict[str, str]:
    headers = page.evaluate(
        """() => [...document.querySelectorAll('.ag-header-cell')].map(h => ({
          id: h.getAttribute('col-id') || '',
          text: (h.innerText || '').trim(),
        }))"""
    ) or []
    print(f"[adp_payroll_draft] ag_headers {headers}", flush=True)
    out: dict[str, str] = {}
    for h in headers:
        hid, text = (h.get("id") or "", h.get("text") or "")
        blob = f"{hid} {text}"
        if header_index([blob], ("nqcc", "tips owed", "nqcredtp")) is not None:
            out["tip"] = hid
        if header_index([blob], ("misc reimb", "advnta")) is not None:
            out["misc"] = hid
        if (
            header_index([blob], ("bonus",)) is not None
            and "ovrtm" not in blob.lower()
        ):
            out["bonus"] = hid
    out.setdefault("tip", "NQCREDTPPA")
    out.setdefault("misc", "ADVNTA")
    out.setdefault("bonus", "BONA")
    return out


def _shown_amount(shown: str) -> float:
    digits = "".join(ch for ch in (shown or "") if ch.isdigit() or ch in ".-")
    try:
        return float(digits or "0")
    except ValueError:
        return 0.0


def _clear_carried_amount(page, *, employee: str, col_id: str) -> bool | None:
    """Zero a cell the console has nothing for.

    True when a value was cleared, False when the cell already reads $0, None
    when the cell could not be read on this grid page (row on another page, or
    the column never rendered), so the caller can report it unchecked.

    ADP starts a payroll from the previous run's earnings, so last period's
    bonus stays in the grid unless something clears it (2026-11-30: $115 /
    $115 / $50 bonuses carried into Nov 16-29).
    """
    idx = _row_index_for_employee(page, employee)
    if idx is None:
        return None
    # An unrendered cell reads blank, which must not pass for $0.
    _ensure_ag_col_visible(page, col_id)
    cell = f'.ag-center-cols-container [role="row"][row-index="{idx}"] [col-id="{col_id}"]'
    if page.locator(cell).count() == 0:
        return None
    shown = _read_grid_cell(page, row_index=idx, col_id=col_id)
    if abs(_shown_amount(shown)) < 0.005:
        return False
    print(
        f"[adp_payroll_draft] BREADCRUMB cleared_carried {employee!r} {col_id} was={shown!r}",
        flush=True,
    )
    if _fill_grid_amount(page, employee=employee, col_id=col_id, amount=0.0, row_index=idx):
        return True
    return None


def _fill_money_lines(page, packet: list[PayrollPacketRow]) -> int:
    """Type tips / Bonus / Misc Reimb on the Enter payroll grid. Never hours.

    Amounts the console has as zero are cleared when ADP shows one. Anyone
    whose amount could not be typed, or whose $0 cell could not be checked, on
    any grid page is breadcrumbed (``money_fill_missed``); Preview gross then
    differs and /payroll says so. Only people with hours are checked for
    carried amounts: anyone without hours has no row in the grid.
    """
    page.keyboard.press("Escape")
    page.wait_for_timeout(300)
    filled = 0
    pending = {
        (row.employee, kind)
        for row in packet
        for kind, amt in (
            ("tip", row.tips_dollars),
            ("bonus", row.bonus_dollars),
            ("misc", row.misc_reimbursement_dollars),
        )
        if amt > 0 or (row.regular_hours or 0) + (row.ot_hours or 0) > 0
    }
    # Same page cap as the hours read: rate-2 lines add rows, so 18 people can
    # span 3 pages of 10 (2026-12-02: Kiara Williams alone on page 3).
    for page_i in range(6):
        ids = _fill_col_ids(page)
        print(f"[adp_payroll_draft] fill_col_ids {ids}", flush=True)
        bonus_id = ids.get("bonus") or "BONA"
        _ensure_ag_col_visible(page, bonus_id)
        ids = _fill_col_ids(page)
        print(f"[adp_payroll_draft] fill_col_ids_after_bonus_scroll {ids}", flush=True)
        for row in packet:
            amounts = {
                "tip": row.tips_dollars,
                "bonus": row.bonus_dollars,
                "misc": row.misc_reimbursement_dollars,
            }
            for kind, amt in amounts.items():
                col_id = ids.get(kind)
                if not col_id:
                    continue
                try:
                    abort_if_forbidden_label(kind)
                    if (row.employee, kind) not in pending:
                        continue
                    if amt <= 0:
                        cleared = _clear_carried_amount(
                            page, employee=row.employee, col_id=col_id
                        )
                        if cleared is not None:
                            pending.discard((row.employee, kind))
                            filled += int(cleared)
                        continue
                    if _fill_grid_amount(
                        page, employee=row.employee, col_id=col_id, amount=amt
                    ):
                        filled += 1
                        pending.discard((row.employee, kind))
                        print(
                            f"[adp_payroll_draft] filled {row.employee!r} {kind}={amt:.2f}",
                            flush=True,
                        )
                except Exception as exc:  # noqa: BLE001
                    print(f"[adp_payroll_draft] fill_skip {row.employee} {kind}: {exc}")
        nxt = page.locator("[data-test-id='pagination-chevron-right']").first
        try:
            if nxt.is_visible() and nxt.is_enabled():
                nxt.click()
                page.wait_for_timeout(1_000)
                continue
        except Exception:  # noqa: BLE001
            break
        break
    prev = page.locator("[data-test-id='pagination-chevron-left']").first
    for _ in range(6):
        try:
            if prev.is_visible() and prev.is_enabled():
                prev.click()
                page.wait_for_timeout(400)
            else:
                break
        except Exception:  # noqa: BLE001
            break
    if pending:
        print(
            "[adp_payroll_draft] BREADCRUMB money_fill_missed "
            + ", ".join(f"{emp}:{kind}" for emp, kind in sorted(pending)),
            flush=True,
        )
    return filled


def _click_delete_in_progress(page) -> bool:
    import re

    _dismiss_early_run_modal(page)
    prev = page.locator("[data-test-id='previousPDEButton']").first
    try:
        if prev.is_visible():
            abort_if_forbidden_label(prev.inner_text() or "Previous")
            print("[adp_payroll_draft] BREADCRUMB Previous from Preview (not Approve)")
            prev.click()
            page.wait_for_timeout(2_000)
    except Exception:  # noqa: BLE001
        pass
    cancel = page.locator("[data-test-id='cancelPDEButton']").first
    try:
        if cancel.is_visible():
            abort_if_forbidden_label(cancel.inner_text() or "Cancel")
            print("[adp_payroll_draft] BREADCRUMB clicking Cancel (discard; not Save)")
            cancel.click()
            page.wait_for_timeout(1_000)
            for conf in (
                r"^(Yes|Discard|Don't save|Delete)$",
                r"discard",
            ):
                yes = page.get_by_role("button", name=re.compile(conf, re.I)).first
                try:
                    if yes.is_visible():
                        abort_if_forbidden_label(yes.inner_text() or "Yes")
                        yes.click()
                        page.wait_for_timeout(2_000)
                        return True
                except Exception:  # noqa: BLE001
                    continue
            return True
    except Exception:  # noqa: BLE001
        pass
    for name in (r"^Delete$", r"Delete payroll", r"Cancel payroll"):
        btn = page.get_by_role("button", name=re.compile(name, re.I)).first
        try:
            if not btn.is_visible():
                continue
            label = btn.inner_text() or "Delete"
            abort_if_forbidden_label(label)
            print(f"[adp_payroll_draft] BREADCRUMB clicking Delete {label!r}")
            btn.click()
            page.wait_for_timeout(1_000)
            yes = page.get_by_role("button", name=re.compile(r"^(Yes|Delete|Confirm)$", re.I)).first
            try:
                if yes.is_visible():
                    abort_if_forbidden_label(yes.inner_text() or "Yes")
                    yes.click()
            except Exception:  # noqa: BLE001
                pass
            page.wait_for_timeout(2_000)
            return True
        except Exception:  # noqa: BLE001
            continue
    print("[adp_payroll_draft] BREADCRUMB delete_not_found — closing without Finish later")
    return False


def _sync_advance_deductions(page, *, store: str) -> dict[str, str]:
    """Set ADP Advance goals from /payroll advances before payroll reads profiles (#623).

    Profile deductions are copied into a payroll when it starts, so this runs
    first. A failure is breadcrumbed and never blocks the draft.
    """
    from skills.adp_run_automation import advance_deduction_backend as adv  # noqa: PLC0415

    if not adv.advance_write_enabled():
        print("[adp_advance] SKIPPED — BHAGA_ADP_ADVANCE_WRITE=0")
        return {}
    try:
        goals = adv.pending_goals(adv.advance_goals(store), adv.last_synced_goals(store))
        if not goals:
            return {}
        statuses = adv.sync_advances(page, store=store, goals=goals, apply=True)
        adv.close_profile(page)
    except Exception as exc:  # noqa: BLE001
        print(f"[adp_advance] BREADCRUMB advance_sync_failed store={store} {exc!r}")
        return {"_error": repr(exc)}
    print(f"[adp_advance] BREADCRUMB advance_sync store={store} {statuses}")
    return statuses


def run_live_preview(
    *,
    store: str,
    hold_seconds: int = 180,
    allow_start: bool = False,
    packet: list[PayrollPacketRow] | None = None,
    period_start: str = "",
    period_end: str = "",
    delete_after: bool = False,
    solo_gap: list[str] | None = None,
    resume_only: bool = False,
) -> dict[str, Any]:
    """Login → Run payroll → hours guardrail → Import/fill → Preview → leave draft.

    Mid-period (as-of before period_end): Slack mismatches as WARN and still Preview.
    Period-end: Slack and skip fill. Never Finish Later / Approve / Submit / Save.
    ``delete_after`` is optional cleanup; default is leave In Progress for the operator.
    """
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from skills.adp_run_automation.runner import adp_session  # noqa: PLC0415

    packet = packet or []
    today = datetime.now(ZoneInfo("America/Chicago")).date().isoformat()
    strict = bool(period_end) and today >= period_end
    shots: list[str] = []
    guardrail_fails: list[str] = []
    deleted = False
    headed = _adp_headed()
    preview_url = ""
    payroll_home_url = ""
    preview_hours: float | None = None
    preview_gross: float | None = None
    started = False
    print(
        f"[adp_payroll_draft] headed={headed} "
        "(set BHAGA_ADP_HEADED=1 for a visible browser)"
    )

    with adp_session(
        store=store,
        headed=headed,
        slow_mo_ms=50 if headed else 0,
    ) as (_ctx, page):
        advances = _sync_advance_deductions(page, store=store)
        _open_payroll_home(page)
        payroll_home_url = page.url
        shots.append(screenshot_preview(page, "home"))
        _dismiss_adp_error_dialog(page)
        if resume_only:
            # ADP sometimes lands on another page first; reopen before deciding
            # that nothing is In Progress.
            period_ok = False
            for attempt in range(3):
                if attempt:
                    _open_payroll_home(page)
                    _dismiss_adp_error_dialog(page)
                period_ok = _active_payroll_is_period(page, period_start, period_end)
                if period_ok:
                    break
            if not period_ok:
                print(
                    "[adp_payroll_draft] BREADCRUMB resume_only_wrong_period "
                    f"store={store} want={period_start}..{period_end} — no In "
                    "Progress payroll for this period; left untouched"
                )
                return {"skipped": "no_in_progress_draft", "screenshots": shots}
            if not _click_resume_if_present(page):
                print(
                    "[adp_payroll_draft] BREADCRUMB resume_only_no_draft "
                    f"store={store} period={period_start}..{period_end} — "
                    "nothing In Progress (submitted?); not starting a payroll"
                )
                return {"skipped": "no_in_progress_draft", "screenshots": shots}
            try:
                _wait_wizard_ready(page)
            except Exception as exc:  # noqa: BLE001
                print(f"[adp_payroll_draft] wizard wait ({exc}); continuing")
        elif allow_start:
            started = _click_start_if_present(page)
            if started:
                try:
                    _wait_wizard_ready(page)
                except Exception as exc:  # noqa: BLE001
                    print(f"[adp_payroll_draft] wizard wait ({exc}); continuing")
                shots.append(screenshot_preview(page, "after-start"))
                for lab in _visible_action_labels(page):
                    print(f"[adp_payroll_draft] after_start control {lab!r}")
        fill_ok = True
        try:
            _dismiss_adp_error_dialog(page)
            _import_with_cancel_retry(
                page, allow_start=allow_start, resume_only=resume_only
            )
            shots.append(screenshot_preview(page, "after-import"))
            ours = {
                r.employee: round(r.regular_hours + r.ot_hours, 2) for r in packet
            }
            nzero = _zero_hours_not_on_console(page, ours)
            print(f"[adp_payroll_draft] zeroed_stale_hour_rows={nzero}")
            adp_detail = _paginate_timecard_detail(page)
            adp_hours = {
                n: float(r.get("hours") or 0) for n, r in adp_detail.items()
            }
            print(f"[adp_payroll_draft] adp_enter_hours {adp_hours}")
            if not adp_hours:
                guardrail_fails = ["timecard_parse_empty"]
            else:
                guardrail_fails = hours_guardrail_failures(ours, adp_hours)
            # No Slack yet. Re-importing timecards resets every base row while
            # leaving the premium lines in place, so with the split enabled this
            # check is mismatched *by construction* on any cycle already keyed —
            # and the repair below clears it seconds later. Alerting here paged
            # the operator about six mismatches that the same run then fixed
            # (live 2026-09-21), with no follow-up to say so. The alert is sent
            # once, after the final state is known.
            fill_ok = True
            if guardrail_fails:
                print(
                    "[adp_payroll_draft] BREADCRUMB hours_guardrail still filling "
                    "tips/bonus/perks (hours not overwritten)"
                )
            for lab in _visible_action_labels(page):
                print(f"[adp_payroll_draft] after_import control {lab!r}")
            solo_rate = _solo_premium_rate(store)
            passes = rate_line_passes(packet, solo_rate=solo_rate)
            # Every rate line an employee is owed, solo and premium pay rules (#642).
            solo_by_name = {
                r.employee: round(
                    float(r.solo_premium_hours or 0) + sum(r.rule_lines.values()), 2
                )
                for r in packet
            }
            on_rate2_line = extra_rate_line_hours(adp_detail, premium_rate=solo_rate)
            if on_rate2_line:
                print(
                    f"[adp_payroll_draft] existing_rate2_lines {on_rate2_line}"
                )
            blocking = (
                unrepairable_hours_fails(
                    ours, adp_hours, solo_by_name,
                    on_rate2_line=on_rate2_line,
                )
                if guardrail_fails and adp_hours
                else guardrail_fails
            )
            if guardrail_fails and not blocking:
                print(
                    "[adp_payroll_draft] BREADCRUMB hours_guardrail_repairable "
                    f"n={len(guardrail_fails)} every mismatch is a half-applied "
                    "rate-2 split; running the repair and re-checking hours"
                )
            # Employees the repair must not touch, by name, derived from the
            # failures a split does not explain.
            blocked_names = {
                f.split("hours_mismatch ", 1)[1].split(" our=")[0]
                for f in blocking
                if f.startswith("hours_mismatch ")
            }
            # A non-hours failure is not attributable to one employee, so it still
            # stops everything.
            unattributable = [
                f for f in blocking if not f.startswith("hours_mismatch ")
            ]
            if blocked_names:
                print(
                    "[adp_payroll_draft] BREADCRUMB solo_rate2_partial "
                    f"skipping={sorted(blocked_names)} — their grid hours differ "
                    "from the console by something a split does not explain"
                )
            if fill_ok and not unattributable and not solo_gap and solo_rate2_enabled():
                # `fill_ok` stays True through a guardrail failure on purpose —
                # money columns are still safe to fill. The hours split is not, so
                # it needs its own gate: rewriting the Regular cell on a grid we
                # already know disagrees with the console compounds one wrong
                # number with another. The first live proof ran with 7 guardrail
                # failures outstanding because this read `fill_ok` alone.
                #
                # The one exception is a mismatch that *is* a half-applied split:
                # blocking on it deadlocks, since the broken state can then only
                # ever be fixed by hand. Hours are re-read below either way.
                # The solo rate always gets a fold-back pass, owed or not, so a
                # line left by a punch fix is emptied even in a no-solo period.
                rates = [rate for rate, _h in passes]
                if solo_rate not in rates:
                    rates.insert(0, solo_rate)
                stale = stale_line_rates(adp_detail, packet, known=set(rates))
                if stale:
                    print(f"[adp_payroll_draft] BREADCRUMB stale_rate_lines rates={stale}")
                rates += stale
                owed_at = dict(passes)
                unsplit = {"folded": [], "failed": []}
                for rate in rates:
                    res = _fold_back_unowed_rate2(
                        page,
                        packet,
                        premium_rate=rate,
                        on_rate2_line=on_rate2_line,
                        skip=blocked_names,
                        hours=owed_at.get(rate, {}),
                        foreign_rates=frozenset(r for r in rates if r != rate),
                    )
                    unsplit["folded"] += res["folded"]
                    unsplit["failed"] += res["failed"]
                if unsplit["folded"] or unsplit["failed"]:
                    print(
                        f"[adp_payroll_draft] BREADCRUMB solo_rate2_unsplit_done "
                        f"folded={len(unsplit['folded'])} failed={len(unsplit['failed'])}"
                    )
                # A line that could not be emptied is still on the grid: keying
                # the other rates around it would price those hours twice.
                not_folded = {f.split(": ", 1)[0] for f in unsplit["failed"]}
                rate2 = {"applied": [], "failed": [], "premium_hours": 0.0}
                for rate, owed in passes:
                    res = _apply_solo_rate2(
                        page,
                        packet,
                        premium_rate=rate,
                        skip=blocked_names | not_folded,
                        hours=owed,
                        foreign_rates=frozenset(r for r in rates if r != rate),
                    )
                    print(
                        f"[adp_payroll_draft] BREADCRUMB rate_line_pass rate={rate} "
                        f"applied={len(res['applied'])} failed={len(res['failed'])} "
                        f"hours={res['premium_hours']}"
                    )
                    rate2["applied"] += res["applied"]
                    rate2["failed"] += res["failed"]
                    rate2["premium_hours"] = round(
                        rate2["premium_hours"] + res["premium_hours"], 2
                    )
                print(
                    f"[adp_payroll_draft] BREADCRUMB solo_rate2 "
                    f"applied={len(rate2['applied'])} failed={len(rate2['failed'])} "
                    f"hours={rate2['premium_hours']}"
                )
                # Re-read the hours: a correct split never changes an employee's
                # total, so the guardrail is the check that the split landed
                # right — and the one that clears a repaired mismatch.
                adp_hours = _paginate_timecard_hours(page) or adp_hours
                guardrail_fails = hours_guardrail_failures(ours, adp_hours)
                print(
                    "[adp_payroll_draft] BREADCRUMB post_rate2_guardrail "
                    f"n={len(guardrail_fails)} hours={adp_hours}"
                )
                if rate2["failed"] or unsplit["failed"]:
                    guardrail_fails = guardrail_fails + [
                        f"solo_rate2:{f}" for f in rate2["failed"] + unsplit["failed"]
                    ]
                shots.append(screenshot_preview(page, "after-solo-rate2"))
            elif passes:
                why = (
                    "hours_disagree_not_a_split" if unattributable
                    else "solo_hours_stale" if solo_gap
                    else "flag_off" if not solo_rate2_enabled()
                    else "fill_not_ok"
                )
                print(
                    f"[adp_payroll_draft] BREADCRUMB solo_rate2_skipped why={why} "
                    "the rate-1/rate-2 lines are printed above for manual keying"
                )
            # One alert, describing the state the run is actually leaving behind.
            if guardrail_fails:
                _slack_guardrail(
                    f"{period_start}..{period_end}",
                    guardrail_fails,
                    strict=strict,
                )
            if fill_ok:
                nfill = _fill_money_lines(page, packet)
                print(f"[adp_payroll_draft] filled_fields={nfill}")
                shots.append(screenshot_preview(page, "filled-enter"))
            else:
                print("[adp_payroll_draft] BREADCRUMB skip_fill hours_guardrail strict")
            _click_preview_only(page)
            shots.append(screenshot_preview(page, "preview-modal"))
            _dismiss_looks_right_for_screenshot(page)
            shots.append(screenshot_preview(page, "preview"))
            preview_url = operator_adp_preview_url(page.url, payroll_home_url)
            print(f"[adp_payroll_draft] preview_url {preview_url}")
            preview_rows = _read_preview_pages(page)
            missing = missing_preview_rows(preview_rows, packet)
            if missing:
                print(
                    "[adp_payroll_draft] BREADCRUMB preview_rows_incomplete "
                    f"missing={missing} — re-reading from page 1"
                )
                _grid_rewind(page)
                preview_rows.update(_read_preview_pages(page))
                missing = missing_preview_rows(preview_rows, packet)
            _print_hours_wages_compare(
                packet, adp_hours, preview_rows,
                premium_rate=(
                    _solo_premium_rate(store) if solo_rate2_enabled() else 0.0
                ),
            )
            footer = _preview_footer_totals(page)
            ph, pg = combine_preview_totals(preview_rows, footer)
            print(
                f"[adp_payroll_draft] BREADCRUMB preview_totals "
                f"hours={ph} gross={pg}"
            )
            if missing and footer.get("hours") is None:
                # Summing a partial read would record a false mismatch (2026-12-15
                # Houston: page 2 unread, Preview "344.77h" vs 453.50h keyed). With
                # no reading the run is a failed attempt and the re-run reads again.
                print(
                    "[adp_payroll_draft] BREADCRUMB preview_unread "
                    f"missing={missing} (not recording a Preview reading)"
                )
            else:
                preview_hours, preview_gross = ph, pg
        except Exception as exc:  # noqa: BLE001
            print(f"[adp_payroll_draft] Preview path ({exc})")
            shots.append(screenshot_preview(page, "no-preview"))
            _upload_no_preview_evidence(shots[-1])
        print(
            f"[adp_payroll_draft] BREADCRUMB preview_hold store={store} "
            f"secs={hold_seconds} headed={headed} no_save no_approve strict={strict}"
        )
        if headed and hold_seconds > 0:
            page.wait_for_timeout(hold_seconds * 1000)
        if delete_after:
            deleted = _click_delete_in_progress(page)
            shots.append(screenshot_preview(page, "after-delete"))
        else:
            print(
                "[adp_payroll_draft] BREADCRUMB leave_draft "
                "no Delete/Cancel/Save/Approve — operator reviews in ADP"
            )
    if not preview_url:
        preview_url = operator_adp_preview_url("", payroll_home_url)
    return {
        "started": started,
        "screenshots": shots,
        "saved": False,
        "approved": False,
        "deleted": deleted,
        "guardrail_fails": guardrail_fails,
        "preview_url": preview_url,
        "preview_hours": preview_hours,
        "preview_gross": preview_gross,
        "advances": advances,
    }


_STORE_PROFILES = (
    pathlib.Path(__file__).resolve().parents[2]
    / "agents" / "bhaga" / "knowledge-base" / "store-profiles"
)


def store_dataset_mismatch(store: str, active_dataset: str) -> str | None:
    """Why ``--store`` and the BQ dataset disagree, or None when they match.

    The packet comes from ``BHAGA_BQ_DATASET``, not from ``--store``: a manual
    Houston run without it keyed Austin's hours into Houston's ADP (2026-12-16).
    """
    profile = json.loads((_STORE_PROFILES / f"{store}.json").read_text())
    want = profile.get("bq_dataset") or "bhaga"
    if want == active_dataset:
        return None
    return (
        f"--store {store} reads BQ dataset {want!r} but BHAGA_BQ_DATASET is "
        f"{active_dataset!r}; set BHAGA_BQ_DATASET={want}"
    )


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--store", default="palmetto")
    p.add_argument("--period-start", default="")
    p.add_argument("--period-end", default="")
    p.add_argument(
        "--list-history",
        action="store_true",
        help="Read-only: dump Payroll Home completed-payrun tiles/links.",
    )
    p.add_argument("--dry-run", action="store_true", default=True)
    p.add_argument("--no-dry-run", action="store_true")
    p.add_argument("--allow-prod-draft", action="store_true")
    p.add_argument(
        "--hold-seconds",
        type=int,
        default=180,
        help="Pause after Preview only when BHAGA_ADP_HEADED=1 (debug).",
    )
    p.add_argument(
        "--allow-start",
        action="store_true",
        help="Click Start after Payroll Home (still never Save/Approve).",
    )
    p.add_argument(
        "--delete-after",
        action="store_true",
        help="Delete the In Progress worksheet after Preview (cleanup only).",
    )
    args = p.parse_args(argv)
    os.environ.setdefault("BHAGA_DATASTORE", "bigquery")
    if args.list_history:
        dump_payroll_home_history(store=args.store)
        return 0
    if not args.period_start or not args.period_end:
        p.error("--period-start and --period-end are required unless --list-history")
    mismatch = store_dataset_mismatch(args.store, datastore_dataset())
    if mismatch:
        p.error(mismatch)
    dry = not args.no_dry_run
    out = run_draft(
        store=args.store,
        period_start=args.period_start,
        period_end=args.period_end,
        dry_run=dry,
        allow_prod_draft=args.allow_prod_draft,
        hold_seconds=args.hold_seconds,
        allow_start=args.allow_start,
        keep_draft=not args.delete_after,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
