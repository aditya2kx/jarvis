# Accounting categories cleanup — Milestone 1 of Issue #593

Issue #593 · Branch `fix/want-to-work-on-new-requirements` · bot account `jarvis-agent-bot328` · one branch = one coherent change · never self-merge · reply to every review comment · babysit after `gh pr create --base main` · push with `--no-verify` after `scripts/verify.py --full` passes locally.

Consulted: `CONTRIBUTING.md` (dev loop, evidence tiers), `docs/WORKFLOW.md`, `docs/contributing/ui-polish.md` (D1, D8, D10), `.cursor/rules/user-preferences.mdc` (#19, #29, #31, #34), `skills/plaid_api/taxonomy_seed.py` (merchant patterns must not live in git), `apps/operator-console/app/accounting/actions.ts`, `apps/operator-console/components/accounting/AccountingLedger.tsx:1041-1046`, `apps/operator-console/lib/bq/editLog.ts:34` (`logInventoryEdit` pattern), `scripts/check_append_only_history.py:21` (`APPEND_ONLY`).

## Jam + evidence contract (approved 2026-12-06)

Clean categories and rules for **both stores over their full history** (Austin `bhaga` from 2025-05-05, Houston `bhaga_houston` from 2026-03-02) so uncategorized + miscellaneous is under $100 per store, fix the category picker so it cannot mis-assign a subcategory, add the missing categories, and keep history of rule edits. Milestones 2 (Houston inventory + Texas pool) and 3 (monthly cash flow forecast) are separate PRs.

Evidence tier: sandbox-e2e

## Baseline (prod, 2026-12-06)

| Store | Uncategorized | One-off / review | Wrong-subcategory overrides |
|---|---|---|---|
| Austin | 153 txns, $21.3k gross | 10 txns, $1.3k | to audit |
| Houston | 59 txns, $374k gross | 13 txns, $2.3k | ~80 txns: $23.9k as "Frozen freight", $32.5k as "Apple Mac / equipment", $4.6k as "ADP wage pay", $2.3k as "Paid digital ads" |

## Invariants

- Operator overrides are never cleared silently: an override keeps its parent category; only a subcategory that the picker auto-assigned is corrected.
- Rule evaluation semantics stay identical between `apps/operator-console/lib/plaid/category-rules.ts` and `skills/plaid_api/category_rules.py`.
- Amounts stay as stored (Plaid sign: positive = money out); integer cents and America/Chicago are not touched by this change; ADP stays read-only; sandbox isolation unchanged (`BHAGA_BQ_DATASET`).
- Idempotent upserts: taxonomy and rule loads are `MERGE` on id; re-running the load or the reapply changes nothing.
- Merchant and person match patterns stay out of git (private seed dir, gitignored `local/i593-seed/`).
- History tables are append-only (preference #31).

## Feature flag

No flag. Can it silently produce wrong numbers? Categories only regroup existing bank rows on `/accounting`; totals, tips and payroll are untouched, every change is visible in the ledger and reversible from the edit log and the table snapshots. No `FEATURE_FLAGS.md` entry.

## Milestone 1 — Picker fix + category edit log (Sonnet)

1. `apps/operator-console/components/accounting/AccountingLedger.tsx:1041-1046` — the parent `<select>` `onChange` stops computing `firstChild`; it calls `applyOverride(explain.transaction_id, catId, null)`. The subcategory `<select>` below it already offers "(no subcategory)". The "Mark as Personal (excluded)" button and `ensurePersonalAndAssign` are removed (jam: no personal bucket).
2. New migration `core/migrations/102_plaid_category_edit_log.sql`:

```sql
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.plaid_category_edit_log` (
  event_id STRING NOT NULL,
  entity STRING NOT NULL,        -- rule | taxonomy | txn_override
  entity_id STRING NOT NULL,
  action STRING NOT NULL,        -- create | update | enable | disable | set | clear
  old_value JSON,
  new_value JSON,
  edited_by STRING,
  edited_at TIMESTAMP NOT NULL,
  source STRING
)
PARTITION BY DATE(edited_at);
```

3. New `apps/operator-console/lib/bq/categoryEditLog.ts`:

```ts
export type CategoryEdit = {
  entity: "rule" | "taxonomy" | "txn_override";
  entityId: string;
  action: "create" | "update" | "enable" | "disable" | "set" | "clear";
  oldValue?: unknown;
  newValue?: unknown;
  by: string;
};
export async function logCategoryEdit(e: CategoryEdit): Promise<void>;
export async function snapshotCategoryEntity(entity: CategoryEditEntity, id: string): Promise<unknown>;
export async function logCategoryChange(edit: Omit<CategoryEdit, "oldValue" | "newValue">, oldValue: unknown): Promise<void>;
```

   Best effort like `logInventoryEdit`: a failed log write leaves a `plaid_category_edit_log_failed entity=… id=…` breadcrumb and never fails the edit.
4. `apps/operator-console/app/accounting/actions.ts` — call `snapshotCategoryEntity` before and `logCategoryChange` after the write in `setTxnCategoryOverrideAction` (L269), `upsertTaxonomyNodeAction` (L310), `setTaxonomyNodeEnabledAction` (L361), `setCategoryRuleEnabledAction` (L381), `commitRuleFromTxnAction` (L612), `revertRuleEvidenceAction` (L744), `setTaxonomyExcludeAction` (L777).
5. `scripts/check_append_only_history.py:21` — add `"plaid_category_edit_log"` to `APPEND_ONLY`.

Verify:
```bash
cd apps/operator-console && npx vitest run __tests__/category-edit-log.test.ts
python3 -m pytest scripts/test_check_append_only_history.py -q
```
Pass: picker test proves a parent pick sends `subcategoryId: null`; log test proves each action writes one row with old and new value; append-only gate still green.

## Milestone 2 — Batch changes per store + catch-all rules (Sonnet)

1. New `skills/plaid_api/category_changes.py` (the Copilot seed loader `taxonomy_seed.py` re-sorts and re-enables every node it loads, so it is left alone):

```python
def plan_upserts(existing: dict[str, dict], wanted: list[dict], defaults: dict) -> list[tuple[dict | None, dict]]: ...
def apply_changes(bq, changes: dict, *, by: str, source: str, dry_run: bool = True) -> dict[str, int]: ...
```
   CLI: `BHAGA_BQ_DATASET=<ds> python3 -m skills.plaid_api.category_changes FILE [--apply]`. Nodes, rules and overrides in one JSON file; every change is logged to `plaid_category_edit_log`; a second run is a no-op.
2. Catch-all rules: `match_field = "pfc_detailed"` in `skills/plaid_api/category_rules.py:82` (`_haystack`) and `apps/operator-console/lib/plaid/category-rules.ts:52` (`haystack`); both reapply queries select `t.pfc_detailed`. Catch-alls use priority 90000+ and the card account mask; `commitRuleFromTxnAction` takes its next priority from rules below 90000 so operator rules always win.

Verify:
```bash
python3 -m pytest skills/plaid_api -q
cd apps/operator-console && npx vitest run __tests__/plaid-category-rules.test.ts
```
Pass: unchanged rows are skipped, updates keep fields they do not name, a merchant rule beats a catch-all in both evaluators.

## Milestone 3 — Data cleanup on prod, both stores (Opus for rule design)

Per dataset (`bhaga`, then `bhaga_houston`); the changes file is built by the private `local/i593-seed/build_changes.py` (merchant names stay out of git):

```bash
for t in plaid_transactions plaid_category_rules plaid_taxonomy_nodes; do
  bq cp -f jarvis-bhaga-prod:$DS.$t jarvis-bhaga-prod:$DS.${t}_bak_i593; done
BHAGA_BQ_DATASET=$DS PYTHONPATH=. python3 local/i593-seed/build_changes.py
BHAGA_BQ_DATASET=$DS python3 -m skills.plaid_api.category_changes local/i593-seed/$DS.json --apply
BHAGA_BQ_DATASET=$DS python3 -c "from google.cloud import bigquery; from skills.plaid_api.categorize import reapply_categories; print(reapply_categories(bigquery.Client(project='jarvis-bhaga-prod')))"
```

Overrides whose subcategory is the first child of their category (what the old picker set): cleared when a rule now gives the answer (same category, or a rule this change adds or re-points); otherwise the category stays and the subcategory is emptied. Deliberate overrides are not touched.

Verify (E1.1):
```bash
bq query --use_legacy_sql=false "SELECT COUNT(*) n, ROUND(SUM(ABS(amount)),2) gross FROM \`jarvis-bhaga-prod.$DS.plaid_transactions\` WHERE NOT pending AND (COALESCE(override_category_id, category_id) IS NULL OR COALESCE(override_category_id, category_id) IN ('one_off_review','review_possible_owner_purchase'))"
```
Pass: gross < 100 for each store.

## Evidence per scenario (PR §4)

| # | Scenario | Evidence |
|---|---|---|
| E1.1 | Happy path: full-history cleanup | before/after table per store from the query above; after < $100 |
| E1.2a | Picker: parent pick | vitest output + screenshot of the drawer showing "(no subcategory)" after picking a parent |
| E1.2b | Recovery: mis-assigned lines | `category_changes` dry-run counts, apply counts, second run = 0; before/after of the "Frozen freight" and "Apple Mac / equipment" totals |
| E1.3 | New categories filled by rules | per-store totals for each new node; Penske, fuel and run payments under "Houston → Austin runs" |
| E1.4 | History | `plaid_category_edit_log` rows for a rule disable/enable and an override set/clear done in the console |
| E1.5 | Legacy: Austin totals unchanged for already-categorized lines | category totals before vs after for rows that had a category on 2026-12-06 (diff only where a picker override was corrected) |
| E1.6 | Failure: edit-log write fails | unit test — the edit still succeeds and the breadcrumb is logged |

Screenshots via `apps/operator-console/scripts/capture_evidence.py`; live demo of `/accounting` for both stores to the operator before `gh pr create`.

## Docs lock-step

`docs/operator-console/ARCHITECTURE.md` (accounting edit log), `RUNBOOK.md` §17 (how to load a seed per store, how to read the edit log, how to restore from `_bak_i593`), `PROGRESS.md` (dated entry), then `python3 scripts/check_doc_freshness.py`.

## Model routing

Milestone 1 and 2: Sonnet. Milestone 3 rule design and audit: Opus. One chat for this PR.
