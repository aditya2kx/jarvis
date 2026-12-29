# Goals & bonus tracker in Store Tasks

Issue #643 · Branch `feat/store-goals` · Decisions: `docs/plans/i643-goals-bonus-decisions.md`

Consulted: `CONTRIBUTING.md` (dev loop, §4 evidence), `docs/WORKFLOW.md`, `.cursor/rules/bhaga-principles.mdc`,
`.cursor/rules/self-drive.mdc`, `docs/contributing/ui-polish.md` (D1–D10), `RUNBOOK.md` § Store Tasks.

## Jam + §4 (go-ahead in chat 2026-12-28)
- Five goals for the managers of both stores, in the Store Tasks app. The Instagram goal is a follow-up PR.
- Only the owner excuses, counts, awards and approves. Managers comment and see only their own goals.

Evidence tier: sandbox-live
scenario: store-goals-trial (the real screen, API and jobs on December data, behind the owner's sign-in)

## Design
- `cloud/store_tasks/goals.py:129` (`view`) and the rest of that file: goals, access, decisions, comments, awards, events; permissions are enforced here.
- `cloud/store_tasks/goal_job.py:69` with `goal_shifts.py`, `goal_stock.py`, `goal_buys.py`, `goal_orders.py`, `goal_own.py`:
  `watch` every 10 minutes (sold-outs, hours), `facts` twice a day (shifts, purchases, tasks, reviews).
- `apps/store-tasks/src/Goals.tsx`, `goalRules.ts`, `goalsData.ts`: the screen, on the app's existing components.
- `cloud/store_tasks/provision.sh` creates `store-tasks-goals@` with read access to named tables and secrets only.

## Invariants
America/Chicago days; integer cents; facts are replaced one part at a time and never touch decisions; read-only on ADP,
Square and Gmail; approving a bonus records it and never writes to ADP; no names in git.

## Feature flag decision
No feature flag needed: scope is limited by access. Nobody but the owner sees it until he turns a person on. Can it
silently produce wrong numbers? Every number lists the items behind it, and money moves only when the owner approves.

Model routing: Opus for every milestone.

## Milestone 1 — API and jobs (model: Opus)
Verify: `python3 -m pytest cloud/store_tasks -q`; pass: green.

## Milestone 2 — Screen (model: Opus)
Verify: `npm test --prefix apps/store-tasks`; pass: green.

## Milestone 3 — Trial, then ship (model: Opus)
Trial on December data, owner's OK, PR, merge deploy.
Verify: `python3 scripts/verify.py --full`; pass: green.

## Go-live
Before merge: set the program start to January 2027 and clear December's trial decisions, because the managers already
have access. After merge: both jobs point at the real API and get schedules (`store-tasks-deploy.yml`); remove the weekly
budget tasks; delete the three trial services.
Rollback: pause `store-tasks-goals-watch` and `store-tasks-goals-facts`, revert the PR. Other projects are unaffected.

## Per-scenario evidence (PR §4)
1. Happy: December purchases match the approved list to the cent; excuse and undo saved on the live service.
2. Permissions: a manager gets only their own goals and can't excuse; a person without access gets "nothing here".
3. Failure: an unreadable inbox is logged and charges count in full; other facts still save.
4. Repeat run: running a job twice leaves the same items and keeps decisions.
5. Legacy: store lists and leadership tasks work as before.

## Docs
`RUNBOOK.md`, `cloud/store_tasks/README.md`, the decisions file; `python3 scripts/check_doc_freshness.py`.

## Mechanics
One branch, one PR to `main` with `Closes #643`, bot account, owner merges; reply to every review comment.
