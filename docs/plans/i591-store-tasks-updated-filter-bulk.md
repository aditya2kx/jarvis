# Store Tasks — last-updated filter + select mode bulk actions

Issue #591 · Branch `feat/store-tasks-done-visibility-bulk` · bot account `jarvis-agent-bot328` · never self-merge · babysit after `gh pr create --base main`.

Consulted: `CONTRIBUTING.md`, `docs/contributing/ui-polish.md` D2/D7, `cloud/store_tasks/service.py:1010` `set_photo_rule`, `cloud/store_tasks/app.py:228` photo-rule route, `apps/store-tasks/src/parts.tsx` TaskRow (line 43), `apps/store-tasks/src/ui.tsx` (lines 167–176).

## Jam (approved 2026-12-04)
1. Show last updated on list rows; filter by `updated_at`: last 1 / 3 / 7 days or custom. Use with Hide done off to see done work that moved.
2. Select mode option 1: left control selects; title opens sheet; Mark done from sheet or bulk bar. Bulk: Assign, Mark done, Reopen, (managers) Needs photo / Photo optional.

Evidence tier: sandbox-e2e (UI screenshots + API tests for photo-rule bulk).

## Invariants
- Assign-before-done + photo gate unchanged.
- Shop cannot set needs_photo; America/Chicago for display/filter windows.
- Integer cents N/A; idempotent upserts N/A for this UI change.

## Feature flag
No flag. Mis-use cannot silently produce wrong tip/payroll numbers — list UX + manager photo rule only. Scope: store day list + `POST /v1/tasks/photo-rule`.

## Milestone 1 — API photo-rule bulk (Composer)
- `cloud/store_tasks/service.py` ~L1010: `def set_photo_rule(self, store_id: str, task_ids: list[str], needs_photo: bool, staff: dict) -> list[dict]:`
- `cloud/store_tasks/app.py` ~L228: `POST /v1/tasks/photo-rule`
- Stub:

```python
def set_photo_rule(self, store_id: str, task_ids: list[str], needs_photo: bool, staff: dict) -> list[dict]:
    ...
```

Verify:
```bash
python3 -m pytest cloud/store_tasks/test_store_tasks.py::test_manager_sets_photo_rule_on_several_tasks -q
```

## Milestone 2 — App select + Updated filter (Composer)
- `apps/store-tasks/src/api.ts` Task.`updated_at`; `api.setPhotoRule`
- `apps/store-tasks/src/ui.tsx` `chicagoDate` / `updatedLabel` (~L167)
- `apps/store-tasks/src/parts.tsx` TaskRow `onPick`/`picked` (~L43)
- `apps/store-tasks/src/Day.tsx` Updated FilterSelect, `updatedOk`, StoreRow meta, bulk bar

Verify:
```bash
cd apps/store-tasks && npm test -- --run && npm run build
```

## Milestone 3 — Closing count UX (Composer)
Operator follow-up same PR: responsive wide sheet (`Sheet wide`, fixed qty widths), decimal typing (`sanitizeQty` / trailing `.`), every stock field required (UI + `submit_count`).

Verify:
```bash
python3 -m pytest cloud/store_tasks/test_store_tasks.py::test_closing_count_requires_every_stock_field -q
cd apps/store-tasks && npm test -- --run
```

## Milestone 4 — Docs + evidence + PR (Composer)
Docs lock-step: `cloud/store_tasks/README.md`, `RUNBOOK.md`, `PROGRESS.md` (dated entry), plan kept.
Screenshots: Updated filter + select/bulk + closing count wide/phone.
`Closes #591`.

Verify:
```bash
python3 scripts/check_doc_freshness.py
python3 scripts/verify.py --full
```

## Per-scenario evidence (PR §4)
1. Happy path: row shows "Updated …"; filter last 1/3/7/custom narrows; Hide done off shows recent done.
2. Select: left box picks; title opens sheet; Mark done from sheet still works.
3. Bulk Assign / Mark done / Reopen on selected open/done tasks (assign-before-done + photo gate).
4. Failure: manager Needs photo / Photo optional → `POST /v1/tasks/photo-rule` 200; crew → 403.
5. Legacy: project Tracker list still one-tap done (no `onPick`).
6. Read-only past ClickUp day: no select/bulk.
7. Closing count wide: tubs+% boxes stay tappable; decimal `31.5` types; Send disabled until all fields filled. Pass criterion: pytest + vitest + build green; screenshots in PR.

## Model routing
All milestones Composer (UI + thin API). Escalate Sonnet only if photo-rule template merge fails tests.
