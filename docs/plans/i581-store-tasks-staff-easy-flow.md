# Store Tasks — staff-easy flow (CRUD, assign-before-done, closing count)

Issue #581 · Branch `feat/store-tasks-staff-easy-flow`

Consulted: `CONTRIBUTING.md` (dev loop, §4 evidence), `docs/WORKFLOW.md`,
`cloud/store_tasks/README.md`, `apps/store-tasks/src/{Day,TaskDetail,Manage,Count,Tracker,People,parts}.tsx`,
`cloud/store_tasks/{service,app,tracker,model}.py`, `docs/contributing/ui-polish.md` (D1–D10).

## Jam (approved 2026-12-02)

1. **1C** Managers/admins: full CRUD including hard-delete recurring (from today on; history kept). Crew: add one-day + assign + tick.
2. **2B** Hard block Start/Done until a person is assigned; shop tick opens Who picker then completes for that person — never Shop.
3. **3B** Task sheet checklist: Who → photo (if needed) → Start/Done.
4. Easy photo-needed on create/edit; closing count units + yesterday; Manage-editable `count_items`; count as normal list row with who + photo.

Evidence tier: sandbox-e2e  
Screenshots required for every key change area (PR §4).

## Invariants preserved

- Idempotent day/task ids; America/Chicago store days; ClickUp tryout days unchanged.
- `closing-counts` → `ingest_inventory` shape must not break (items stay free-text strings).
- Shop never appears as assignable; PINs/shop codes unchanged.
- No feature flag — additive API rules + UI; old clients get clear 400s. Flag decision: not needed (cannot silently produce wrong tip/payroll numbers).

## Out of scope

BHAGA inventory parser changes; ClickUp cutover; shop-code (#569).

## Milestone 1 — API rules (Composer)

Files: `cloud/store_tasks/service.py` (`complete` ~685, `remove_one_off` ~901, `submit_count` ~916, `save_template` ~469),
`cloud/store_tasks/tracker.py` (`update` ~225), `cloud/store_tasks/app.py` (routes), `cloud/store_tasks/model.py` (`StoreConfig.count_items`).

Stubs / signatures:

```python
# service.py
def delete_template(self, store_id: str, template_id: str, by: str) -> None:
    """Manager: history row + active=False + end_date=yesterday; drop open untouched tasks from today on."""

def save_count_items(self, store_id: str, items: list[dict], by: str) -> list[dict]:
    """Manager: replace store count_items; each {id,name,kind,section?,unit?,example?}; append history on store doc."""

def complete(...):
    # raise Invalid("pick who is doing it first") if not assignee_id
    # shop: done_by = assignee_id only (never auth.SHOP)

def submit_count(..., data, staff):
    # person = data.get("assignee_id") or staff["sid"]
    # if person == auth.SHOP or missing: Invalid("pick who is doing the count")
    # GET count also returns yesterday: {count, yesterday}

# tracker.py update():
# if status in (in_progress, done) and not owners: Invalid("pick who is doing it first")
```

Routes: `DELETE /v1/templates/<id>`, `GET|PUT /v1/count-items`, extend `GET /v1/counts/<date>` with `yesterday`.

Verify: `python3 -m pytest cloud/store_tasks/test_store_tasks.py -q -k 'assign or complete or count or template or project_task'`  
Pass criterion: new tests green; existing complete/count tests updated for assign-required.

Happy path: assign → complete; shop assign then tick credits person.  
Failure: complete/start/count without person → 400; crew DELETE template → 403; delete recurring leaves done history.

## Milestone 2 — Staff app UX (Composer)

Files: `apps/store-tasks/src/{api,Day,TaskDetail,TaskForm,Manage,Count,Tracker,parts}.tsx`.

- Checklist strip on task detail + project detail (Who → photo → done); blocked Mark done opens Who picker when unassigned.
- List tick: if unassigned → open picker (pendingComplete); after pick, complete.
- Manage → Tasks: Delete on template (confirm); keep Add/Edit + needs_photo.
- Manage → Counts tab: edit unit/example/name/section; add field; save via `PUT /v1/count-items`. Seed Houston empty units from Austin once in API when houston units all blank and palmetto has units.
- CountForm: show unit + example under label; yesterday value beside input; Who picker before Send; photos unchanged.
- Day: closing count as normal `TaskRow`-like row inside the list (not pinned card above).

Verify: `cd apps/store-tasks && npm test && npm run build`  
Pass criterion: unit/RTL tests for checklist gate + count yesterday display; build clean.

## Milestone 3 — Docs, screenshots, PR (Composer; Opus review on PR)

Docs lock-step: `cloud/store_tasks/README.md` (assign-before-done, template delete, count units/yesterday, Manage Counts); `check_doc_freshness.py`.

Screenshots (upload to GitHub; cite https URLs in §4): Manage CRUD/delete; checklist blocked/unblocked; shop assign-before-tick; count units+yesterday; Manage Counts; count as list row.

PR mechanics: one branch `feat/store-tasks-staff-easy-flow` → `gh pr create --base main` as `jarvis-agent-bot328`; babysit; never self-merge; operator squash-merge. `Closes #581`.

Verify: `python3 scripts/verify.py --full`; `python3 scripts/check_evidence_readiness.py --pr N`  
Pass criterion: CI green; §4 screenshots render; evidence confidence ≥95%.

Model routing: M1 Composer · M2 Composer · M3 Composer (+ Opus PR review).
