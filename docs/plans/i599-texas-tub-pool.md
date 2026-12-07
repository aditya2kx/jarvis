# Houston closing ingest + Texas frozen-tub pool — Milestone 2 of Issue #593

Issue #599 · Branch `feat/texas-tub-pool` · bot account `jarvis-agent-bot328` · one branch = one coherent change · never self-merge · reply to every review comment · babysit after `gh pr create --base main` · push with `--no-verify` after `scripts/verify.py --full` passes locally.

Consulted: `CONTRIBUTING.md` (dev loop, evidence tiers), `docs/WORKFLOW.md`, `docs/contributing/ui-polish.md` (D1, D2, D4, D7, D9), `.cursor/rules/user-preferences.mdc` (#27, #29, #31, #34, #37), `local/i593-jam-log.md` (M2 contract + "Inventory structure" amendment), `core/migrations/093_*.sql` (Order Assistant usage), `core/migrations/042_inventory_prefer_tub_over_packaging.sql` (two Mango fields), `apps/operator-console/lib/bq/bigquery.ts:16` (`SHARED_TABLE_PREFIXES`), `apps/operator-console/lib/bq/client.ts` (`q`, `forStore`), `apps/operator-console/app/inventory/page.tsx`, `apps/operator-console/components/drawers/CapacityEdit.tsx`, `apps/operator-console/components/drawers/PerkDrawer.tsx` (Sheet pattern), `scripts/check_append_only_history.py:21`, `.github/workflows/deploy.yml` (`bhaga-daily-refresh` job update).

## Jam + evidence contract (approved 2026-12-06)

- E2.1 `bhaga_houston.inventory_closing_daily` has Dec 1..latest matching Firestore (12-05: Açaí 75.02, Mango 38.02…); "73+2%" parsed; rising-without-delivery days flagged.
- E2.2 Texas view: on hand per flavor (Houston + Austin), combined daily use, days of cover, "order now" at 20 days (runtime config), proposed order quantities.
- E2.3 Split panel: per-store measured use, proposed split for next order, correction vs 75/25 on the 300 tubs (Austin share left 159–160 as of 12-05).
- E2.4 HQ deliveries record to the pool; Houston → Austin runs stay Austin restock actuals (11-14 = 37, 11-27 = 31 shown).

Structure (operator amendment): HQ frozen orders live at the Texas pool level, not on the Houston page; one shared pool, no physical labels; future HQ orders are invoiced per store from the console's proposed split.

Evidence tier: sandbox-e2e

## Invariants

- Austin's Order Assistant, reco and restock flow are unchanged; Houston → Austin runs stay in `bhaga.inventory_restock_orders` (store `palmetto`).
- Pool tables are append-only (preference #31): a correction is a new row; the latest per key wins. Registered in `scripts/check_append_only_history.py`.
- Pool settings are runtime config (preference #29), edited in the console; no deploy to change the 20-day trigger.
- Idempotent ingest: `ingest_inventory` keys a Store Tasks count on its `business_date`, so a count sent after midnight stays on the day it counts and a re-run rewrites the same day.
- America/Chicago for "today"; money in integer cents (`unit_price_cents INT64`); ADP untouched; sandbox isolation unchanged (`BHAGA_BQ_DATASET`).

## Feature flag

No flag. Can it silently produce wrong numbers? The pool is a new read-only planning view plus operator-entered deliveries; it writes nothing the nightly, the Order Assistant or payroll reads. Writes sit behind the existing `FEATURES.writeRestock` and the new `inventory:texas-pool` section grant. No `FEATURE_FLAGS.md` entry.

## Milestone 1 — Houston closing ingest from Store Tasks (Sonnet)

1. `agents/bhaga/knowledge-base/store-profiles/houston.json` — `"closing_source": "store_tasks"`.
2. `cloud/store_tasks/service.py` `counts_as_clickup` — add `"business_date": c["date"]`; `agents/bhaga/scripts/ingest_inventory.py` `rows_from_task` uses it before the submit-time date.
3. `.github/workflows/deploy.yml` `bhaga-daily-refresh` update — `STORE_TASKS_API_URL=https://store-tasks-api-887772634501.us-central1.run.app` in `--update-env-vars`, `--update-secrets STORE_TASKS_INTERNAL_TOKEN=store-tasks-internal-token:latest` (`bhaga-orchestrator@` already holds project-level `secretAccessor`).

Verify:
```bash
python3 -m pytest cloud/store_tasks -q
```
Pass: `test_closing_count_sent_after_midnight_stays_on_its_day` green; prod `bhaga_houston.inventory_closing_daily` has one count per day Dec 1–7.

## Milestone 2 — Pool tables + pool math (Sonnet)

1. `core/migrations/103_inventory_pool.sql`: `inventory_pool_deliveries (pool, delivery_date DATE, item, austin_tubs FLOAT64, houston_tubs FLOAT64, unit_price_cents INT64, note, recorded_by, recorded_at)` and `inventory_pool_settings (pool, key, value, recorded_by, recorded_at)`. Read from the default dataset for both stores (`"inventory_pool_"` in `SHARED_TABLE_PREFIXES`).
2. `apps/operator-console/lib/inventory/texasPool.ts` (pure):

```ts
export function texasPool(input: {
  closings: PoolClosing[]; runs: PoolRun[]; deliveries: PoolDelivery[];
  settings: PoolSettings; today: string; austinAvgPerDay?: Record<string, number | null>;
}): TexasPool;
export function poolSettings(rows: { key: string; value: string }[]): PoolSettings;
```
   On hand = Houston + Austin latest counts. Houston use = 14-day end-to-end drawdown net of HQ deliveries and runs (Houston's whole-tub counts sit flat for days, so the Order Assistant's zero-day filter reads it as 2.0/day for every flavor). Austin use = Austin's Order Assistant Avg/day (D4: the same figure the Austin order table shows; its outlier filter and per-day overrides handle Austin's one-day miscounts — measured end to end, Austin Coconut came out 0.04/day vs 0.41). Days of cover = on hand ÷ combined use; order by = first trigger flavor reaching `reorder_days_of_cover`. Order today = `max(0, ceil(target × use − max(0, on hand − lead × use)))`, split by use share. Ownership: Austin's left = Σ Austin invoiced − runs since the first delivery; Houston's own = Houston count − Austin's left. Correction = (delivered × Houston use share − Houston invoiced) × price. Rise flags = count − (previous + in − out) ≥ 1.
3. `apps/operator-console/lib/bq/client.ts` `qStore(store, sql, params)`; queries `poolDeliveries`, `poolSettingRows`, `poolClosings(store, since)` (same tub-over-packaging dedupe as migration 042/093), `poolRuns(since)`; writes `recordPoolDelivery`, `setPoolSetting`.

Verify:
```bash
cd apps/operator-console && npx vitest run __tests__/texas-pool.test.ts
python3 scripts/check_append_only_history.py
```
Pass: 8 tests (pooling, runs not use/rise, rise flag, order size + split, ownership + correction, Austin OA source, single closing, settings fallback); append-only gate lists both pool tables.

## Milestone 3 — /inventory Texas tub pool section (Sonnet; UI polish bar)

1. `components/inventory/TexasPoolSection.tsx` — `DataTable` (pool, who-pays, movements), `Badge` status ("Order now" destructive / "Order by …" outline), `InfoNote` for the math, cover thresholds red ≤ reorder days, amber ≤ +7. Same section whichever store is selected (pool level, D1: extends the existing Inventory page).
2. `components/inventory/PoolDeliveryDrawer.tsx` — one Sheet, every flavor (Austin / Houston / $ per tub), opens on the proposed order, loads a date already recorded; one save (D7). `components/inventory/PoolSettingsSheet.tsx` — reorder days, lead days, target days, trigger flavors.
3. `app/inventory/actions.ts` `recordPoolDeliveryAction`, `setPoolSettingsAction` → `lib/actions/registry.ts` (`inventory:texas-pool`); `lib/access/registry.ts` section `texas-pool`.
4. Touch: buttons `min-h-11` on phone; tables scroll sideways with Flavor pinned.

Verify:
```bash
cd apps/operator-console && npx tsc --noEmit -p . && npx eslint components/inventory app/inventory lib/inventory
python3 scripts/verify.py --full
```
Pass: no new type or lint errors; verify green apart from failures already on main.

## Evidence per scenario (PR §4)

| # | Scenario | Evidence |
|---|---|---|
| E2.1 | Happy path: Houston closings Dec 1–7 | BQ query output, one count per day, 12-05 Açaí 75.02 / Mango 38.02; flags list in the section |
| E2.1b | Recovery: count sent after midnight | store_tasks test + prod re-ingest moved Dec 4 off Dec 5 |
| E2.2 | Texas view | localhost screenshot (desktop + phone) against prod BQ: on hand, use, cover, order by, order today |
| E2.3 | Split | "Who pays for what" screenshot: Austin's left 160, correction per flavor and net |
| E2.4 | Deliveries + runs | delivery recorded through the drawer (BQ rows, 300 tubs = 228 / 72) and movements table with 11-14 = 37, 11-27 = 31 |
| E2.5 | Legacy: Austin Order Assistant unchanged | Austin order table identical before/after; no change to views or reco |
| E2.6 | Settings history | settings change in the sheet → two rows in `inventory_pool_settings`, latest wins |

Live demo to the operator (screenshots in chat) before `gh pr create`.

## Docs lock-step

`RUNBOOK.md` (Texas pool + Houston closing source), `cloud/store_tasks/README.md` (`business_date`), `docs/operator-console/ARCHITECTURE.md` (shared pool tables, `qStore`), `agents/bhaga/scripts/README.md` (migration 103), `PROGRESS.md` (dated entry), then `python3 scripts/check_doc_freshness.py`.

## Model routing

All milestones Sonnet-class; pool math design reviewed on Opus in this chat. One chat for this PR.
