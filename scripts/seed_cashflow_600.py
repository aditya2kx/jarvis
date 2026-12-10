#!/usr/bin/env python3
"""Seed the cash flow forecast (Issue #600) with what is already agreed with HQ.

The remaining installments for the November HQ invoices (three monthly installments,
agreed with Charles; the first went out 2026-12-09) and the monthly HQ admin fee for
both stores. Idempotent: an id already in the table is skipped, so re-running adds
nothing. Tables are append-only (migration 107).

    python3 scripts/seed_cashflow_600.py [--dry-run]
"""

from __future__ import annotations

import argparse

from google.cloud import bigquery

PROJECT = "jarvis-bhaga-prod"
DATASET = "bhaga"
BY = "seed_cashflow_600"

INSTALLMENTS = [
    # id, store, date, cents (money out), category, subcategory, name
    ("hq-atx-nov26-nonacai", "palmetto", "2027-01-09", -657800, "inventory_food_supplies",
     "inventory_food_supplies__hq_frozen_tubs", "HQ ATXNov2026NonAcai (installment 2 of 3)"),
    ("hq-atx-1126-drygoods", "palmetto", "2027-02-09", -392000, "inventory_food_supplies",
     "inventory_food_supplies__hq_dry_goods", "HQ ATX1126DryGoodsOrder (installment 3 of 3)"),
    ("hq-htx-nov26-acai", "houston", "2027-01-09", -252000, "inventory_food_supplies",
     "inventory_food_supplies__hq_frozen_tubs", "HQ HTXNov2026Acai (installment 2 of 3)"),
    ("hq-htx-1126-drygoods", "houston", "2027-02-09", -580600, "inventory_food_supplies",
     "inventory_food_supplies__hq_dry_goods", "HQ HTX1126DryGoodsOrder (installment 3 of 3)"),
]

ADMIN_FEE = [
    ("hq-admin-fee-palmetto", "palmetto"),
    ("hq-admin-fee-houston", "houston"),
]


def _ids(client: bigquery.Client, table: str) -> set[str]:
    rows = client.query(f"SELECT DISTINCT id FROM `{PROJECT}.{DATASET}.{table}`").result()
    return {r["id"] for r in rows}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    client = bigquery.Client(project=PROJECT)

    have = _ids(client, "cashflow_estimates")
    for id_, store, date, cents, cat, sub, name in INSTALLMENTS:
        if id_ in have:
            print(f"skip estimate {id_} (already seeded)")
            continue
        print(f"estimate {id_} {store} {date} {cents / 100:.2f}")
        if not args.dry_run:
            client.query(
                f"""INSERT INTO `{PROJECT}.{DATASET}.cashflow_estimates`
                  (id, store, date, amount_cents, category_id, subcategory_id, name, note, status, recorded_by, recorded_at)
                VALUES (@id, @store, @date, @cents, @cat, @sub, @name,
                  'Three monthly installments agreed with HQ (Charles), 2026-12-09', 'active', @by, CURRENT_TIMESTAMP())""",
                job_config=bigquery.QueryJobConfig(query_parameters=[
                    bigquery.ScalarQueryParameter("id", "STRING", id_),
                    bigquery.ScalarQueryParameter("store", "STRING", store),
                    bigquery.ScalarQueryParameter("date", "DATE", date),
                    bigquery.ScalarQueryParameter("cents", "INT64", cents),
                    bigquery.ScalarQueryParameter("cat", "STRING", cat),
                    bigquery.ScalarQueryParameter("sub", "STRING", sub),
                    bigquery.ScalarQueryParameter("name", "STRING", name),
                    bigquery.ScalarQueryParameter("by", "STRING", BY),
                ]),
            ).result()

    have = _ids(client, "cashflow_rules")
    for id_, store in ADMIN_FEE:
        if id_ in have:
            print(f"skip rule {id_} (already seeded)")
            continue
        print(f"rule {id_} {store} -345.20 monthly")
        if not args.dry_run:
            client.query(
                f"""INSERT INTO `{PROJECT}.{DATASET}.cashflow_rules`
                  (id, store, name, category_id, subcategory_id, counterparty, amount_cents, every_months,
                   day_of_month, start_date, end_date, enabled, recorded_by, recorded_at)
                VALUES (@id, @store, 'HQ admin fee', 'logistics_facilities_store_ops',
                  'logistics_facilities_store_ops__hq_admin_charges', 'SuperFoods', -34520, 1, 9,
                  DATE '2027-01-01', NULL, TRUE, @by, CURRENT_TIMESTAMP())""",
                job_config=bigquery.QueryJobConfig(query_parameters=[
                    bigquery.ScalarQueryParameter("id", "STRING", id_),
                    bigquery.ScalarQueryParameter("store", "STRING", store),
                    bigquery.ScalarQueryParameter("by", "STRING", BY),
                ]),
            ).result()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
