# Issue #674 — Tasks from Slack

Approved in chat 2026-12-29: upgrade the existing "Make this a task" and `/task` into one form that AI fills in and the
person reviews. One message can become up to 10 tasks, each with its own list, location and people. Store tasks keep one
assignee; Leadership tasks take several. Consulted: `CONTRIBUTING.md`, `cloud/store_tasks/README.md`, `plan-execution-readiness.mdc`.

## Design

1. **Rules in the API**: `cloud/store_tasks/slack_tasks.py:29` `SlackTasks.options / create / open / save / made / describe`, over
   `POST /internal/slack/options | tasks | task` in `cloud/store_tasks/app.py` (internal token).
   `Tracker.new_fields(p, data)` and `Tracker.add(..., ids=None)` in `cloud/store_tasks/tracker.py:226`.
2. **Form in the bridge**: `cloud/store_tasks_slack/task_flow.py:47` `Flow`, `task_views.py`, `task_ai.py`
   `suggest(chat, me, options, home=None, made=(), ask=ask_model)`; wired in `app.py` (`/slack/commands`, `/slack/interactions`, `/internal/slack/work`).
3. **Storage** (Firestore `storetasks`): `slack_tasks` (task ref → message), `slack_forms` (open forms, deleted when sent or closed). No SQL migration.
4. **Deploy**: `.github/workflows/store-tasks-deploy.yml` bridge `--min-instances 1 --memory 512Mi --timeout 60`,
   env `STORE_TASKS_SLACK_URL`, secret `STORE_TASKS_GEMINI_TOKEN=operator-console-gemini-token`; grant in `cloud/store_tasks/provision.sh`.
   `slack-app-manifest.yaml` changes wording only, no new permission.

## Invariants

Idempotent creates (ids from form and draft key); checked before any write; same permissions as the app; private projects never
announced in a channel; America/Chicago dates from the store config; BHAGA, payroll, ADP and money untouched; tests use memory storage.

## Feature flag

No feature flag needed: it cannot silently produce wrong numbers, and a person confirms every task. No `FEATURE_FLAGS.md` entry.

## Milestones

Model routing: M1 Sonnet, M2 Opus, M3 Sonnet.

### Milestone 1 — API rules (Sonnet)
**Verify:** `python3 -m pytest cloud/store_tasks -q`. Pass: all green.

### Milestone 2 — Form, suggestions, wiring (Opus)
**Verify:** `python3 -m pytest cloud/store_tasks cloud/store_tasks_slack -q`. Pass: all green.

### Milestone 3 — Live demo and docs (Sonnet)
**Verify:** `python3 scripts/verify.py --full && python3 scripts/check_doc_freshness.py --base origin/main`. Pass: green, and the
operator approves the form in the Jarvis workspace test app.

## Evidence

Evidence tier: unit-only
waiver: the BHAGA sandbox does not run Store Tasks; a live demo in a test Slack app with test data stands in for it.

| # | Scenario | Proof |
|---|---|---|
| 1, 10 | Happy path: one message → an Austin task for two people and a Houston task for one | screenshots, saved tasks, test |
| 2 | Store task with every setting | screenshot, test |
| 3 | Repeat: manager can, crew refused | screenshot, test |
| 4 | Suggestion changed, then edited after creating | screenshots, test |
| 5 | Failure: Slack retry or double press; same message again | tests |
| 6 | Failure: AI down, bot not in channel, unknown person, API unreachable | tests |
| 7 | 15 real messages, list / people / split judged by the operator | table |
| 8 | Form opens within 3 seconds | timings |
| 9 | Legacy: summaries, reviews, existing tasks | full suite |
| 11, 12 | Edit / remove / add drafts; one invalid saves none | tests, screenshot |

## UI

Slack Block Kit inputs only, in the app's field names and order (`docs/contributing/ui-polish.md` D2, D6, D8): one form for new and
edit, one way in from a message or `/task`. Loading, error, empty and sent states each have a view; works on Slack mobile.

## Docs lock-step

`cloud/store_tasks/README.md` § Slack and § Cost, `RUNBOOK.md` § Store Tasks, `PROGRESS.md`; checked by `scripts/check_doc_freshness.py`.
`DOMAIN.md` and `bhaga.mdc` are unaffected.

## Branch and PR mechanics

One branch `fix/want-to-work-on-a-new-4`, bot account `jarvis-agent-bot328`, `--base main`, `Refs #674`, never self-merge, reply to every
comment. The PR opens after the operator approves the demo.

## After merge

Run `provision.sh`'s new grant **before** merging (the deploy mounts that secret). After: push the manifest wording, make one real task from a
Slack message and remove it, check the bridge log.
