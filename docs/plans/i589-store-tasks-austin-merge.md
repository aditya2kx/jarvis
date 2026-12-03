# Store Tasks — Austin usable in the app while ClickUp still runs it

Issue #589 · Branch `feat/store-tasks-austin-merge`

Consulted: `CONTRIBUTING.md`, `docs/WORKFLOW.md`, `cloud/store_tasks/README.md` § Moving off ClickUp,
`cloud/store_tasks/service.py` (`clickup_view` L111, `_stored` L605, `ensure_day` L614, `_trial` L700,
`reset_trials`, `check_shifts`), `cloud/store_tasks/clickup_import.py` (`to_task` L145, `write_tasks` L363),
`cloud/store_tasks/summaries.py:61`, `cloud/store_tasks/app.py` tick, `cloud/store_tasks/admin.py` cutover,
`apps/store-tasks/src/{Day,TaskDetail}.tsx`, `docs/contributing/ui-polish.md` (D2, D3, D8).

## Jam (approved 2026-12-03 09:41 CT)
- Merge rule: ClickUp's tick / assignee flow in only when ClickUp has a value; an empty ClickUp
  never resets the app. No end-of-day reset.
- Add / Edit / Delete on Austin days (today and later); app tasks never go to ClickUp.
- No more edits in ClickUp: definitions live here.
- Unchanged: shift summaries / alerts read ClickUp only; inventory count stays ClickUp-only.

Evidence tier: sandbox-e2e
Screenshots: real Austin data (read-only prod copy) in a local in-memory API, iPhone 14 viewport.

## Invariants
- America/Chicago day boundaries; earlier ClickUp days read-only (`_trial` raises).
- Summaries/alerts = ClickUp's state only (`clickup_only` → `clickup_view`).
- Count on a ClickUp day stays `tryout` (never inventory).
- Shop cannot add; assign-before-done unchanged. Upserts idempotent (`cu_<id>`, merge=True).
- Cutover later keeps one-day tasks (admin `cutover` skips `template_id` None).

## Feature flag
Not flagged — no tip/payroll/inventory numbers change; summaries and counts keep ClickUp's source.

## Milestone 1 — API (Composer)
```python
def clickup_only(cfg: model.StoreConfig, day: datetime.date, tasks: list[dict]) -> list[dict]: ...
def merge_clickup(cur: dict, mirrored: dict) -> dict: ...
def Tasks._as_defined(self, cfg, day, tasks, templates) -> list[dict]: ...
```
`to_task` always sets `clickup_state`; `write_tasks` merges `trial` docs per date; `_stored` keeps
one-day tasks on mirrored days; `reset_trials` + tick call removed.

Verify: `python3 -m pytest cloud/store_tasks -q` — pass: all green.
Happy: app tick survives empty sync. Failure/recovery: ClickUp tick/assignee wins; stopped definition hidden
but its summary unchanged; one-off absent from summary.

## Milestone 2 — App (Composer)
`Day.tsx`: `canAdd = !shop && !readOnly`; header Add `hidden sm:flex`; phone **Add task** button
(fixed bottom-right, hidden while a sheet/form is open, `pb-24` on the list); ClickUp-day banner text.
`TaskDetail.tsx`: Edit when `definition` exists on ClickUp tasks; Delete hidden for ClickUp tasks.

Verify: `cd apps/store-tasks && npx tsc --noEmit -p . && npx vitest run && npm run build` — pass: clean.

## Milestone 3 — Docs + PR (Composer; Opus review)
README § Moving off ClickUp, RUNBOOK § Store Tasks, PROGRESS. `python3 scripts/verify.py --full`.
Push as `jarvis-agent-bot328`, `gh pr create --base main`, babysit, never self-merge, `Closes #589`.

Model routing: M1 Composer · M2 Composer · M3 Composer (+ Opus PR review).

## Live Firestore evidence (2026-12-03, prod `storetasks`, branch code via ADC)

Austin `cu_1dg3gr5a8k1` (Marking Doordash…), cutover=None. App tick as manager → `write_tasks` empty ClickUp → ClickUp done+assigned → restore.

```
after app tick: status=done trial=true clickup_state.status=open
write_tasks empty ClickUp: 1
firestore trial query today: 1 contains pick: True
AFTER EMPTY MIRROR: status=done assignee=cu101179576 trial=true clickup_state.status=open
AFTER CLICKUP DONE+ASSIGNED: status=done assignee=cu_evidence clickup_state.status=done
RESTORED: status=open assignee=null trial=null
EVIDENCE_OK
```
