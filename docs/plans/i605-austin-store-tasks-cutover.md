# Store Tasks — Austin cutover from ClickUp (names + closing count)

Issue #605 · Branch `fix/austin-store-tasks-is-only-showing`

Consulted: `CONTRIBUTING.md`, `docs/WORKFLOW.md`, `.cursor/rules/bhaga-principles.mdc`, `RUNBOOK.md` § Store Tasks,
`cloud/store_tasks/README.md` (§ Who is doing it, § Moving off ClickUp), `cloud/store_tasks/shared_sync.py`
(`shared_sync.py:44` read_roster, `shared_sync.py:65` mark_active), `cloud/store_tasks/admin.py` (`set_cutover` L37),
`agents/bhaga/scripts/ingest_inventory.py:57` (`_closing_source`) and `:63` (`_store_tasks_counts`),
`.github/workflows/deploy.yml:99` (job update).

## Jam (approved 2026-12-07 19:49 CT)
Austin closers only saw one name on ClickUp's "Daily Closing Update" form (ClickUp picker, not ADP). ClickUp
tasks + messaging are already disabled; Austin moves to Store Tasks today. ADP names already reach Store Tasks
hourly (13 Active, all matched; nicknames linked by `adp_name`).

Evidence tier: sandbox-live
scenario: full-live (prod Firestore `storetasks`, read-back of cutover + assignable staff + today's day list)

## Invariants
America/Chicago day boundaries; idempotent upserts; earlier ClickUp days stay read-only; read-only ADP;
integer-cent money untouched; no secrets in git (token stays in Secret Manager).

## Feature flag decision
No feature flag (flag rationale: can it silently produce wrong numbers? no). Per-store runtime config (`cutover_date`) plus profile key `closing_source` already exist; a wrong value
cannot silently change tip/payroll numbers (inventory counts only).

## Milestone 1 — Cutover + inventory source (Composer)
- Prod: `python3 -m cloud.store_tasks.admin cutover --store palmetto --date 2026-12-07` (done; read-back `2026-12-07`).
- `agents/bhaga/knowledge-base/store-profiles/palmetto.json`: add `"closing_source": "store_tasks"`.
- `.github/workflows/deploy.yml`: `bhaga-daily-refresh` gets `STORE_TASKS_API_URL` + secret `STORE_TASKS_INTERNAL_TOKEN`
  (also applied once: `gcloud run jobs update` + secretAccessor for `bhaga-orchestrator`).
Verify: `python3 -m pytest agents/bhaga -q -k "inventory or closing or profile"` — pass: all green.

## Milestone 3 — Prod read-back (Composer)
Read `stores/palmetto` and `staff` in Firestore `storetasks`; `Tasks.day('palmetto', today)` returns tasks.
Verify: `python3 -m cloud.store_tasks.admin seed --store palmetto` keeps `cutover_date` — pass: still `2026-12-07`.

## Milestone 2 — Docs lock-step
`RUNBOOK.md` § Store Tasks Austin bullet, `PROGRESS.md` entry; `python3 scripts/check_doc_freshness.py` — pass.

## Evidence (§4)
1. Happy: Austin `cutover_date == 2026-12-07`; 13 ADP Active people assignable; today's day list builds (8 tasks).
2. Failure/recovery: empty ADP roster is skipped (existing `mark_active` guard); admin `cutover --date` re-run is idempotent.
3. Legacy: Houston untouched; ClickUp days before cutover read-only.

## Mechanics
One branch, one PR to `main`, bot account, `--no-verify` not used, operator merges; reply to every review comment.
Model routing: Composer for config/docs, Sonnet for review fixes.
