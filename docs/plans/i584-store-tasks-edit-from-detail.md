# Store Tasks — Edit task from the open sheet

Issue #584 · Branch `feat/store-tasks-edit-from-detail`

Consulted: `CONTRIBUTING.md`, `docs/WORKFLOW.md`, `cloud/store_tasks/README.md`,
`apps/store-tasks/src/TaskDetail.tsx:115`, `TaskDetail.tsx:283`,
`apps/store-tasks/src/TaskForm.tsx:43`, `TaskForm.tsx:64`,
`apps/store-tasks/src/Day.tsx:595`,
`cloud/store_tasks/service.py:898`, `service.py:925`,
`cloud/store_tasks/app.py:231`,
`docs/contributing/ui-polish.md` (D1 enhance existing, D2 one way).

## Jam (approved 2026-12-02)
**A** — Managers: **Edit task** on the open task sheet → existing `TaskForm`
(title, how-to, shift, recurring, photo required, delete). Crew unchanged.
One-day and repeating. ClickUp-owned days stay read-only.

Evidence tier: sandbox-e2e  
Screenshots: Edit entry on sheet; form with photo/recurring; crew has no Edit.

## Invariants
- Assign-before-done / shop-never-credited unchanged.
- Shop still cannot add or edit tasks.
- ClickUp tasks: no Edit; instructions/delete stay ClickUp-owned.
- Idempotent task ids; America/Chicago day boundaries.

## Feature flag
Not flagged — cannot silently produce wrong tip/payroll numbers; additive UI + PATCH.

## Milestone 1 — API (Composer)
Files: `cloud/store_tasks/service.py` (`update_one_off` after `remove_one_off` ~L925),
`cloud/store_tasks/app.py` (`PATCH /v1/tasks/<id>`), `test_store_tasks.py`.

```python
def update_one_off(self, store_id: str, task_id: str, data: dict, staff: dict) -> dict:
    """Manager or creator: patch title, instructions, needs_photo, shift, assignee_id on a one-day task."""
```

Promote one-day → repeating: client `saveTemplate` then `DELETE` one-off (no new server route).

Verify: `python3 -m pytest cloud/store_tasks/test_store_tasks.py -q -k 'one_off or update_one or patch or template'`  
Pass: new tests green; existing remove/add still green.

Happy path: manager PATCH needs_photo true → task shows photo gate.  
Failure: crew PATCH another's one-off → 403; PATCH template_id task → 400; ClickUp → 400.

## Milestone 2 — App (Composer)
Files: `apps/store-tasks/src/{api,TaskDetail,TaskForm,Day}.tsx`.

- Manager **Edit task** on TaskDetail when `!readOnly` and source ≠ clickup.
- Repeating → `onEditDefinition(definition)`; one-day → draft `{ one_off_id, title, … }`.
- TaskForm save: PATCH one-off; if switched to repeat → saveTemplate + removeTask(one_off_id).
- Delete from form for one-off via `removeTask`.

Verify: `cd apps/store-tasks && npm test && npm run build`  
Pass: build clean; Edit visible only for managers in UI evidence.

Happy path: Edit → photo required → Save → sheet shows photo step.  
Failure: crew session has no Edit button.

## Milestone 3 — Docs + PR (Composer; Opus on PR)
Docs: `cloud/store_tasks/README.md`, `PROGRESS.md` (dated). Screenshots → evidence-screenshots.  
Branch `feat/store-tasks-edit-from-detail` → `gh pr create --base main` as `jarvis-agent-bot328`; babysit; never self-merge; `Closes #584`.

Verify: `python3 scripts/verify.py --full`  
Pass: CI green; §4 screenshots render; evidence ≥95%.

Model routing: M1 Composer · M2 Composer · M3 Composer (+ Opus PR review).
