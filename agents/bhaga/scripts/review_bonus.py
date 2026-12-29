"""Staff review bonus: each review's dollars are split equally among everyone clocked in when it was posted.

Worked out again from the current timecards on every run, until payday: a punch filled in or fixed later changes the
split. A period past its payday is never touched. Runs in the nightly, after every ADP sync, and before a payroll
draft is keyed or checked.

    python3 -m agents.bhaga.scripts.review_bonus --store palmetto [--dry-run]
"""

from __future__ import annotations

import argparse
import datetime
import json
import pathlib
import sys
from zoneinfo import ZoneInfo

from agents.bhaga.scripts import review_source
from agents.bhaga.scripts.materialize_model_bq import load_model_rows
from agents.bhaga.scripts.model_inputs import read_punches_bq
from agents.bhaga.scripts.process_reviews import REVIEW_PERIOD_HEADER_ROW, split_pool_equally
from agents.bhaga.scripts.update_model_sheet import append_open_period, discover_periods
from core.datastore import fq, load_rows, read_query

CT = ZoneInfo("America/Chicago")
PROFILES = pathlib.Path(__file__).resolve().parents[1] / "knowledge-base" / "store-profiles"


def unpaid_periods(profile: dict, today: datetime.date, last_day: str) -> list[dict]:
    """Closed periods whose payday has not passed, and the open one."""
    adp = profile["adp_run"]
    lag = datetime.timedelta(days=adp.get("check_date_lag_days", 5))
    every = append_open_period(discover_periods(
        anchor_end_date=adp["pay_periods_anchor_end_date"], pay_frequency=adp.get("pay_frequency", ""),
        data_start=profile["calibration"]["first_data_window"]["start"], last_data_date=last_day), last_data_date=last_day)
    return [p for p in every if p.get("is_open") or datetime.date.fromisoformat(p["end"]) + lag >= today]


def split(review: dict, punches: list[dict]) -> dict[str, float]:
    at = datetime.datetime.fromisoformat(review["posted_at"].replace("Z", "+00:00")).astimezone(CT)
    day, minute = at.date().isoformat(), at.strftime("%H:%M")
    here = [p["employee_name"] for p in punches if p["date"] == day and p["in_time"] <= minute <= (p["out_time"] or "")]
    return split_pool_equally(review["bonus"], here) if review["bonus"] else {}


def work_out(reviews: list[dict], punches: list[dict], periods: list[dict], now: datetime.datetime) -> tuple[list[dict], list[list]]:
    """The reviews to save and each period's rows per person. A review on a day with no timecards yet waits."""
    days, saved, grid = {p["date"] for p in punches}, [], {}
    for r in reviews:
        at = datetime.datetime.fromisoformat(r["posted_at"].replace("Z", "+00:00")).astimezone(CT)
        day = at.date().isoformat()
        period = next((p for p in periods if p["start"] <= day <= p["end"]), None)
        if period is None or day not in days:
            continue
        shares = split(r, punches)
        saved.append({
            "review_id": r["id"], "post_ts_ct": at.isoformat(timespec="seconds"), "post_date_ct": at.date(), "rating": r["rating"] or 0,
            "reviewer": r["reviewer"], "comment": r["comment"], "named_baristas": "", "named_status": "ok",
            "shift_date_credited": day if shares else "", "shift_assignment_reason": "in_hours" if shares else "no_one_clocked_in" if r["bonus"] else "earns_none",
            "shift_members": "; ".join(sorted(shares)), "trainees_on_shift": "", "named_credit_each": None,
            "base_credit_each": round(r["bonus"] / len(shares), 2) if shares else None,
            "total_bonus": float(r["bonus"]) if shares else 0.0, "review_url": r.get("url") or "", "ingested_at_utc": now})
        for who, dollars in shares.items():
            slot = grid.setdefault((period["start"], who), {"period": period, "reviews": 0, "cents": 0})
            slot["reviews"] += 1
            slot["cents"] += round(dollars * 100)
    rows = [[start, s["period"]["end"], "yes" if s["period"].get("is_open") else "no", who, s["reviews"], 0,
             s["cents"] / 100, 0, s["cents"] / 100, "Review pool"] for (start, who), s in sorted(grid.items())]
    return saved, [REVIEW_PERIOD_HEADER_ROW, *rows]


def model_end() -> str | None:
    """Where the payroll tables' open period ends now. The payroll page joins on it, so newer sales alone must not move ours."""
    return read_query(f"SELECT CAST(MAX(period_end) AS STRING) AS d FROM {fq('model_tip_alloc_period')}")[0]["d"]


def refresh(store: str, *, dry_run: bool = False, now: datetime.datetime | None = None) -> dict:
    now = now or datetime.datetime.now(datetime.timezone.utc)
    reviews = review_source.fetch(store)
    punches = read_punches_bq(store)
    last_day = model_end()
    if not punches or not last_day:  # also what a failed read looks like: never wipe bonuses over it
        raise RuntimeError("no timecards or no pay periods could be read")
    profile = json.loads((PROFILES / f"{store}.json").read_text())
    periods = unpaid_periods(profile, now.astimezone(CT).date(), last_day)
    saved, rows = work_out(reviews, punches, periods, now)
    if dry_run:
        for r in saved:
            print(f"  {r['post_ts_ct']} {r['rating']}★ {r['reviewer']}: ${r['total_bonus']:.2f} → {r['shift_members'] or r['shift_assignment_reason']}")
        for r in rows[1:]:
            print(f"  period {r[0]}: {r[3]} ${r[8]:.2f} for {r[4]}")
    else:
        if saved:
            load_rows("google_reviews", saved, merge_keys=["review_id"], column_bq_types={"ingested_at_utc": "TIMESTAMP"})
        # Replaces the whole period, Dec 28 to Jan 10 included: reviews before January pay nothing, so nothing is lost there.
        load_model_rows("model_review_bonus_period", rows, replace_scope=True)
        paying = {r[0] for r in rows[1:]}
        for p in periods:  # a period whose last bonus went away has no row to replace the old ones
            # No reviews at all: nothing was ever written here. Periods from before the bonus started are not ours to clear.
            if p["start"] not in paying and reviews and p["end"] >= min(r["posted_at"][:10] for r in reviews):
                read_query(f"DELETE FROM {fq('model_review_bonus_period')} WHERE period_start = DATE '{p['start']}'")
    out = {"reviews": len(saved), "paying": sum(1 for r in saved if r["total_bonus"]), "dollars": round(sum(r[8] for r in rows[1:]), 2)}
    print(f"[review_bonus] store={store} {out}")
    return out


def refresh_quietly(store: str) -> None:
    """Before a payroll draft: a problem here must not stop payroll; the nightly step reports it."""
    try:
        refresh(store)
    except Exception as exc:  # noqa: BLE001
        print(f"[review_bonus] BREADCRUMB refresh_failed store={store} err={exc!r}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--store", default="palmetto")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    refresh(a.store, dry_run=a.dry_run)
    return 0


if __name__ == "__main__":
    sys.exit(main())
