#!/usr/bin/env python3
"""Add, change or delete a premium pay rule without the console (Issue #642).

A rule pays everyone at least ``rate`` an hour on its dates (``/payroll`` → Premium pay
edits the same table). Every change is a new row in ``premium_pay_rules``; the latest
version of a rule wins, so history is kept (user-preferences #31). Past dates take effect
on the next model recompute; future dates on their own nightly.

    python3 -m agents.bhaga.scripts.set_premium_pay_rule --store houston add 2026-12-24 2026-12-25 17.25 "Holiday 2026"
    python3 -m agents.bhaga.scripts.set_premium_pay_rule --store palmetto delete <rule_id>
    python3 -m agents.bhaga.scripts.set_premium_pay_rule --store palmetto list
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import sys
import uuid
from decimal import Decimal, InvalidOperation

from google.cloud import bigquery

from core.datastore import get_client

PROJECT = "jarvis-bhaga-prod"
STORES = ("palmetto", "houston")
PROFILES = pathlib.Path(__file__).resolve().parents[1] / "knowledge-base" / "store-profiles"
# Same sanity bounds as the console (lib/payroll/premium-pay.ts): a typo like 1825 must not pay.
MIN_RATE_CENTS, MAX_RATE_CENTS, MAX_RULE_DAYS = 100, 10_000, 366


def table(store: str) -> str:
    """The store's own dataset, from its profile — never the process's BHAGA_BQ_DATASET."""
    ds = json.loads((PROFILES / f"{store}.json").read_text()).get("bq_dataset") or "bhaga"
    return f"`{PROJECT}.{ds}.premium_pay_rules`"


def rate_cents(rate: str) -> int:
    try:
        cents = int((Decimal(rate) * 100).to_integral_value())
    except InvalidOperation as exc:
        raise ValueError(f"rate {rate!r} is not a number") from exc
    if not MIN_RATE_CENTS <= cents <= MAX_RATE_CENTS:
        raise ValueError(f"rate {rate} must be between $1.00 and $100.00")
    return cents


def check_dates(first: str, last: str) -> tuple[dt.date, dt.date]:
    a, b = dt.date.fromisoformat(first), dt.date.fromisoformat(last)
    if b < a:
        raise ValueError("last date is before first date")
    if (b - a).days + 1 > MAX_RULE_DAYS:
        raise ValueError("a rule can cover at most a year")
    return a, b


def _client() -> bigquery.Client:
    client = get_client()
    if client is None:
        raise RuntimeError("BigQuery datastore is not enabled (BHAGA_DATASTORE=bigquery)")
    return client


def current(store: str) -> list[dict]:
    rows = _client().query(
        f"""SELECT * EXCEPT (rn) FROM (
              SELECT rule_id, label, CAST(start_date AS STRING) AS start_date,
                CAST(end_date AS STRING) AS end_date, rate_cents, note, deleted,
                ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY created_at DESC) AS rn
              FROM {table(store)} WHERE store = @store)
            WHERE rn = 1 AND NOT IFNULL(deleted, FALSE) ORDER BY start_date""",
        job_config=bigquery.QueryJobConfig(
            query_parameters=[bigquery.ScalarQueryParameter("store", "STRING", store)]
        ),
    ).result()
    return [dict(r) for r in rows]


def write_version(store: str, row: dict, by: str) -> None:
    params = [
        bigquery.ScalarQueryParameter("store", "STRING", store),
        bigquery.ScalarQueryParameter("rule_id", "STRING", row["rule_id"]),
        bigquery.ScalarQueryParameter("label", "STRING", row["label"]),
        bigquery.ScalarQueryParameter("start_date", "DATE", row["start_date"]),
        bigquery.ScalarQueryParameter("end_date", "DATE", row["end_date"]),
        bigquery.ScalarQueryParameter("cents", "INT64", row["rate_cents"]),
        bigquery.ScalarQueryParameter("note", "STRING", row.get("note") or ""),
        bigquery.ScalarQueryParameter("by", "STRING", by),
        bigquery.ScalarQueryParameter("deleted", "BOOL", bool(row.get("deleted"))),
    ]
    _client().query(
        f"""INSERT INTO {table(store)}
              (store, rule_id, label, start_date, end_date, rate_cents, note, created_by,
               created_at, deleted)
            VALUES (@store, @rule_id, @label, @start_date, @end_date, @cents, @note, @by,
              CURRENT_TIMESTAMP(), @deleted)""",
        job_config=bigquery.QueryJobConfig(query_parameters=params),
    ).result()
    verb = "deleted" if row.get("deleted") else "saved"
    print(
        f"[premium_pay] BREADCRUMB rule_{verb} store={store} rule_id={row['rule_id']} "
        f"{row['start_date']}..{row['end_date']} rate_cents={row['rate_cents']} by={by}"
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--store", choices=STORES, required=True)
    ap.add_argument("--by", default="prod-ops")
    sub = ap.add_subparsers(dest="cmd", required=True)
    add = sub.add_parser("add", help="new rule")
    add.add_argument("first")
    add.add_argument("last")
    add.add_argument("rate", help="dollars an hour, e.g. 18.25")
    add.add_argument("label")
    add.add_argument("--note", default="")
    rm = sub.add_parser("delete", help="delete a rule (kept in history)")
    rm.add_argument("rule_id")
    sub.add_parser("list", help="current rules")
    a = ap.parse_args(argv)

    if a.cmd == "list":
        for r in current(a.store):
            print(json.dumps(r, default=str))
        return 0
    if a.cmd == "add":
        first, last = check_dates(a.first, a.last)
        if not a.label.strip():
            raise ValueError("label is required")
        write_version(a.store, {
            "rule_id": str(uuid.uuid4()), "label": a.label.strip(), "start_date": first,
            "end_date": last, "rate_cents": rate_cents(a.rate), "note": a.note.strip(),
        }, a.by)
        return 0
    match = next((r for r in current(a.store) if r["rule_id"] == a.rule_id), None)
    if match is None:
        print(f"[premium_pay] BREADCRUMB rule_not_found store={a.store} rule_id={a.rule_id}")
        return 1
    match.update(
        deleted=True,
        start_date=dt.date.fromisoformat(match["start_date"]),
        end_date=dt.date.fromisoformat(match["end_date"]),
    )
    write_version(a.store, match, a.by)
    return 0


if __name__ == "__main__":
    sys.exit(main())
