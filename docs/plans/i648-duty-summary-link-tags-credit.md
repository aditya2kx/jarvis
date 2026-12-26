# Duty summaries: link to the list, one Slack account per person, credit follows the assignee

Issue #648 · Branch `fix/duty-summary-link-tags-credit`

Consulted: `CONTRIBUTING.md` (dev loop, §4 evidence), `docs/WORKFLOW.md`, `.cursor/rules/bhaga-principles.mdc`,
`.cursor/rules/self-drive.mdc`, `RUNBOOK.md` § Store Tasks, `cloud/store_tasks/README.md`, `docs/plans/i645-slack-duty-summaries.md`.

## Jam + §4 (approved in chat 2026-12-26)
- Every post links to that store, day and list, through Google sign-in.
- Every person in ADP has exactly one Slack account and the reverse.
- Reassigning a done task always credits the new assignee; correct the 2026-12-26 Austin opening so one person has all 26.

Evidence tier: sandbox-live
scenario: duty-summary-fixes (prod task data, posted to `#palmetto-app-drafts`)

## Diagnosis
- `cloud/store_tasks_slack/app.py` `format_summary`: link only when tasks were left, and to the front page.
- Same file, `slack_id`: 6 of 25 employed people have a different name in Slack.
- `cloud/store_tasks/service.py` `Tasks.assign`: changed `assignee_id`, left `completed_by`.

## Invariants
America/Chicago day boundaries; one post per store, day and shift; ADP read-only; the Tasks API never holds the
bridge's Slack token; a wrong tag is worse than none; idempotent writes.

## Feature flag decision
No feature flag needed (scope: Slack wording, staff links and task credit; can it silently produce wrong numbers? no, money and inventory are untouched).

## Milestone 1 — Credit and link (Sonnet)
- `cloud/store_tasks/service.py` `Tasks.assign`; `apps/store-tasks/src/queue.ts` `apply`.
- `cloud/store_tasks_slack/app.py` `list_link(app_url: str, event: dict) -> str`; `apps/store-tasks/src/App.tsx` `takeTarget() -> Target`; `Day.tsx` `target`.
Verify: `cd apps/store-tasks && npm test && npm run build`; pass: all green.

## Milestone 2 — Slack accounts (Sonnet)
- `cloud/store_tasks/slack_names.py` `match`; `slack_people.py` `link`, `overview`; `service.py` `slack_owner`, `same_person`.
- `GET /v1/slack-people` (manager); bridge `GET /internal/members?store=`; `Manage.tsx` `SlackGaps`, Slack account field.
- `.github/workflows/store-tasks-deploy.yml`: `STORE_TASKS_SLACK_URL`.
Verify: `python3 -m pytest cloud/store_tasks cloud/store_tasks_slack -q`; pass: all green.

## Milestone 3 — Demo, docs, ship (Sonnet)
Docs: `cloud/store_tasks/README.md`, `PROGRESS.md`; `python3 scripts/check_doc_freshness.py`; `python3 scripts/verify.py --full`; pass: green.

## Go-live (after merge)
Save the six accounts names cannot settle, then confirm the hourly job reports `unlinked: 0` in both stores.
Rollback: redeploy the previous revision; `slack_id` is ignored by it.

## Per-scenario evidence (PR §4)
1. Happy: both 2026-12-26 opening posts from prod data in the drafts channel: one person has all 26 in Austin; both Houston people tagged.
2. Link: both stores, signed in and signed out, land on the right day and list; a reload shows today.
3. Failure: a Slack account already taken is refused; Slack unreadable shows a message and people stay editable.
4. Legacy: unlinked people still match by name; clearing the assignee keeps the credit; `verify.py --full` green.

## Mechanics
One branch, one PR to `main` with `Closes #648`, bot account, operator merges; reply to every review comment.
Model routing: Sonnet for code and docs, Opus only for a hard bug.
