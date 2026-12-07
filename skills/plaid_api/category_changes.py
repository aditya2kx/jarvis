"""Apply a batch of accounting category changes to one store, with history (Issue #593).

Taxonomy nodes, category rules and per-transaction overrides are updated in
place, so every change made here is also appended to ``plaid_category_edit_log``
with the state before and after it (same log the Operator Console writes).

The changes file is JSON and lives outside git (merchant and person names must
not be committed)::

    {"nodes":     [{"id": "travel", "parent_id": null, "label": "Travel"}],
     "rules":     [{"id": "i593_x", "priority": 300, "match_operator": "contains_any",
                    "match_pattern": "a|b", "category_id": "travel"}],
     "overrides": [{"transaction_id": "…", "category_id": null}]}

An override entry with a null category clears the override (rules take over).

Usage (dry run unless ``--apply``)::

    BHAGA_BQ_DATASET=bhaga_houston python3 -m skills.plaid_api.category_changes FILE [--apply]

Run ``skills.plaid_api.categorize.reapply_categories`` afterwards so rule results
catch up. Every step is idempotent: a second run changes nothing.
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import Any, Optional

from google.cloud import bigquery

from skills.plaid_api.categorize import _DATASET, _PROJECT, _fq

NODE_DEFAULTS: dict[str, Any] = {
    "parent_id": None,
    "slug": None,
    "label": None,
    "definition": None,
    "default_pnl_treatment": None,
    "sort_order": 999,
    "enabled": True,
    "exclude_from_accounting": None,
}
RULE_DEFAULTS: dict[str, Any] = {
    "priority": 9999,
    "match_field": "name_or_merchant",
    "match_operator": "contains",
    "match_pattern": "",
    "amount_sign": "any",
    "category_id": None,
    "subcategory_id": None,
    "confidence": "medium",
    "enabled": True,
    "notes": None,
    "account_mask": None,
    "from_mask": None,
    "to_mask": None,
}
_OVERRIDE_FIELDS = ("override_category_id", "override_subcategory_id")


def plan_upserts(
    existing: dict[str, dict[str, Any]],
    wanted: list[dict[str, Any]],
    defaults: dict[str, Any],
) -> list[tuple[Optional[dict[str, Any]], dict[str, Any]]]:
    """(old, new) for each wanted row that differs from what is stored.

    A wanted row only overrides the fields it names; the rest keep their stored
    value (or the default for a new row).
    """
    out = []
    for w in wanted:
        old = existing.get(w["id"])
        base = {k: (old or {}).get(k, v) for k, v in defaults.items()}
        new = {"id": w["id"], **base, **{k: v for k, v in w.items() if k in defaults}}
        if "slug" in defaults and not new["slug"]:
            new["slug"] = w["id"].split("__")[-1]
        if old is None or any(old.get(k) != new[k] for k in defaults):
            out.append((old, new))
    return out


def _rows(bq, sql: str, params: Optional[list] = None) -> list[dict[str, Any]]:
    cfg = bigquery.QueryJobConfig(query_parameters=params or [])
    return [dict(r) for r in bq.query(sql, job_config=cfg).result()]


def _run_json(bq, sql: str, rows: list[dict[str, Any]]) -> None:
    """Run ``sql`` with ``@rows`` bound to the rows as one JSON array string."""
    _rows(bq, sql, [bigquery.ScalarQueryParameter("rows", "STRING", json.dumps(rows))])


def _log(bq, entries: list[dict[str, Any]], *, by: str, source: str) -> None:
    if not entries:
        return
    for e in entries:
        e["old_value"] = None if e["old_value"] is None else json.dumps(e["old_value"])
        e["new_value"] = None if e["new_value"] is None else json.dumps(e["new_value"])
    cfg = bigquery.QueryJobConfig(
        query_parameters=[
            bigquery.ScalarQueryParameter("rows", "STRING", json.dumps(entries)),
            bigquery.ScalarQueryParameter("by", "STRING", by),
            bigquery.ScalarQueryParameter("source", "STRING", source),
        ]
    )
    bq.query(
        f"""
        INSERT INTO {_fq("plaid_category_edit_log")}
          (event_id, entity, entity_id, action, old_value, new_value, edited_by, edited_at, source)
        SELECT GENERATE_UUID(), JSON_VALUE(j, '$.entity'), JSON_VALUE(j, '$.entity_id'),
               JSON_VALUE(j, '$.action'), SAFE.PARSE_JSON(JSON_VALUE(j, '$.old_value')),
               SAFE.PARSE_JSON(JSON_VALUE(j, '$.new_value')), @by, CURRENT_TIMESTAMP(), @source
        FROM UNNEST(JSON_QUERY_ARRAY(@rows)) j
        """,
        job_config=cfg,
    ).result()


def _existing(bq, table: str, fields: dict[str, Any]) -> dict[str, dict[str, Any]]:
    cols = ", ".join(["id", *fields])
    return {r["id"]: r for r in _rows(bq, f"SELECT {cols} FROM {_fq(table)}")}


def _entry(entity: str, old: Optional[dict], new: Optional[dict], key: str = "id") -> dict:
    return {
        "entity": entity,
        "entity_id": (new or old)[key],
        "action": "create" if old is None else "update",
        "old_value": old,
        "new_value": new,
    }


def _merge_nodes(bq, rows: list[dict[str, Any]]) -> None:
    _run_json(
        bq,
        f"""
        MERGE {_fq("plaid_taxonomy_nodes")} T
        USING (
          SELECT JSON_VALUE(j, '$.id') AS id, JSON_VALUE(j, '$.parent_id') AS parent_id,
                 JSON_VALUE(j, '$.slug') AS slug, JSON_VALUE(j, '$.label') AS label,
                 JSON_VALUE(j, '$.definition') AS definition,
                 JSON_VALUE(j, '$.default_pnl_treatment') AS default_pnl_treatment,
                 CAST(JSON_VALUE(j, '$.sort_order') AS INT64) AS sort_order,
                 CAST(JSON_VALUE(j, '$.enabled') AS BOOL) AS enabled,
                 CAST(JSON_VALUE(j, '$.exclude_from_accounting') AS BOOL) AS exclude_from_accounting
          FROM UNNEST(JSON_QUERY_ARRAY(@rows)) j
        ) S ON T.id = S.id
        WHEN MATCHED THEN UPDATE SET
          parent_id = S.parent_id, slug = S.slug, label = S.label, definition = S.definition,
          default_pnl_treatment = S.default_pnl_treatment, sort_order = S.sort_order,
          enabled = S.enabled, exclude_from_accounting = S.exclude_from_accounting,
          updated_at = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED THEN INSERT (
          id, parent_id, slug, label, definition, default_pnl_treatment, sort_order,
          enabled, exclude_from_accounting, updated_at
        ) VALUES (
          S.id, S.parent_id, S.slug, S.label, S.definition, S.default_pnl_treatment,
          S.sort_order, S.enabled, S.exclude_from_accounting, CURRENT_TIMESTAMP()
        )
        """,
        rows,
    )


def _merge_rules(bq, rows: list[dict[str, Any]]) -> None:
    text = [k for k in RULE_DEFAULTS if k not in ("priority", "enabled")]
    select = ", ".join(f"JSON_VALUE(j, '$.{k}') AS {k}" for k in ["id", *text])
    cols = ["id", "priority", "enabled", *text]
    _run_json(
        bq,
        f"""
        MERGE {_fq("plaid_category_rules")} T
        USING (
          SELECT {select},
                 CAST(JSON_VALUE(j, '$.priority') AS INT64) AS priority,
                 CAST(JSON_VALUE(j, '$.enabled') AS BOOL) AS enabled
          FROM UNNEST(JSON_QUERY_ARRAY(@rows)) j
        ) S ON T.id = S.id
        WHEN MATCHED THEN UPDATE SET
          {", ".join(f"{c} = S.{c}" for c in cols[1:])}, updated_at = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED THEN INSERT ({", ".join(cols)}, updated_at)
          VALUES ({", ".join(f"S.{c}" for c in cols)}, CURRENT_TIMESTAMP())
        """,
        rows,
    )


def _set_overrides(bq, rows: list[dict[str, Any]]) -> None:
    """rows: transaction_id + the two override fields. Display columns follow a
    set override; a cleared one is left for reapply_categories to fill."""
    _run_json(
        bq,
        f"""
        MERGE {_fq("plaid_transactions")} T
        USING (
          SELECT JSON_VALUE(j, '$.transaction_id') AS transaction_id,
                 JSON_VALUE(j, '$.override_category_id') AS c,
                 JSON_VALUE(j, '$.override_subcategory_id') AS s
          FROM UNNEST(JSON_QUERY_ARRAY(@rows)) j
        ) S ON T.transaction_id = S.transaction_id
        WHEN MATCHED THEN UPDATE SET
          override_category_id = S.c,
          override_subcategory_id = S.s,
          category_id = IF(S.c IS NULL, T.category_id, S.c),
          subcategory_id = IF(S.c IS NULL, T.subcategory_id, S.s),
          rule_id = IF(S.c IS NULL, T.rule_id, NULL),
          is_internal = IF(S.c = 'internal_transfers', TRUE, T.is_internal),
          updated_at = CURRENT_TIMESTAMP()
        """,
        rows,
    )


def _override_pairs(bq, wanted: list[dict[str, Any]]) -> list[tuple[dict, dict]]:
    ids = [w["transaction_id"] for w in wanted]
    current = {
        r["transaction_id"]: r
        for r in _rows(
            bq,
            f"""SELECT DISTINCT transaction_id, {", ".join(_OVERRIDE_FIELDS)}
                FROM {_fq("plaid_transactions")} WHERE transaction_id IN UNNEST(@ids)""",
            [bigquery.ArrayQueryParameter("ids", "STRING", ids)],
        )
    }
    pairs = []
    for w in wanted:
        old = current.get(w["transaction_id"])
        if old is None:
            raise ValueError(f"override for unknown transaction {w['transaction_id']}")
        new = {
            "transaction_id": w["transaction_id"],
            "override_category_id": w.get("category_id"),
            "override_subcategory_id": w.get("subcategory_id") if w.get("category_id") else None,
        }
        if any(old[k] != new[k] for k in _OVERRIDE_FIELDS):
            pairs.append((old, new))
    return pairs


def apply_changes(
    bq, changes: dict[str, Any], *, by: str, source: str, dry_run: bool = True
) -> dict[str, int]:
    nodes = plan_upserts(
        _existing(bq, "plaid_taxonomy_nodes", NODE_DEFAULTS), changes.get("nodes", []), NODE_DEFAULTS
    )
    rules = plan_upserts(
        _existing(bq, "plaid_category_rules", RULE_DEFAULTS), changes.get("rules", []), RULE_DEFAULTS
    )
    overrides = _override_pairs(bq, changes["overrides"]) if changes.get("overrides") else []
    counts = {"nodes": len(nodes), "rules": len(rules), "overrides": len(overrides)}
    if dry_run:
        return counts
    if nodes:
        _merge_nodes(bq, [n for _, n in nodes])
    if rules:
        _merge_rules(bq, [r for _, r in rules])
    if overrides:
        _set_overrides(bq, [n for _, n in overrides])
    _log(
        bq,
        [_entry("taxonomy", o, n) for o, n in nodes]
        + [_entry("rule", o, n) for o, n in rules]
        + [_entry("txn_override", o, n, "transaction_id") for o, n in overrides],
        by=by,
        source=source,
    )
    return counts


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("file")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--by", default="jarvis-agent")
    ap.add_argument("--source", default="agent-i593")
    args = ap.parse_args(argv)
    with open(args.file, encoding="utf-8") as fh:
        changes = json.load(fh)
    counts = apply_changes(
        bigquery.Client(project=_PROJECT), changes, by=args.by, source=args.source, dry_run=not args.apply
    )
    print(f"dataset={_DATASET} applied={args.apply} {counts}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
