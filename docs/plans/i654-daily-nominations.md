# Daily nominations from the store channels

Issue #654 · Branch `feat/daily-nominations`

Consulted: `CONTRIBUTING.md` (dev loop, §4 evidence), `docs/WORKFLOW.md`, `.cursor/rules/bhaga-principles.mdc`,
`.cursor/rules/self-drive.mdc`, `RUNBOOK.md` § Monthly recognition, `docs/plans/i650-remove-clickup.md`.

## Jam + §4 (approved in chat 2026-12-27)
- Every day, people who went beyond their job in the store channels are nominated without anyone typing it.
- Nominations go straight into the store's monthly thread, one reply each.
- The operator sees what it finds in December before anything is posted to a real thread.

Evidence tier: sandbox-live
scenario: daily-nominations (real December messages, posted to the private drafts channel, `bhaga_sandbox`)

## Design
- `agents/bhaga/scripts/recognition_nominations.py`, run by `_run_recognition_threads_job` after the threads are opened.
- The model only picks a person id, a message id, a kind and a reason; code checks each one and writes the reply.
- `NOMINATIONS_GEMINI_TOKEN` is its own variable: `GEMINI_TOKEN` on the webhook would switch on team pulse rewording.

## Invariants
America/Chicago days; each store and day scanned once (`automation_posts`); a failed read or model call posts nothing
and is retried for 3 days; one store failing leaves the other alone; no message mentions health or family reasons.

## Feature flag decision
No feature flag needed (scope: Slack replies in one channel; can it silently produce wrong numbers? no, winners are
still typed by a person and a reply can be deleted).

## Milestone 1 — Build and ship (Sonnet)
Code above, `skills/slack_chat` thread replies, tests, `RUNBOOK.md`, `skills/slack_chat/README.md`.
Verify: `python3 scripts/verify.py --full`; pass: green.

## Go-live
Before merge: `bhaga-orchestrator` gets `secretAccessor` on `operator-console-gemini-token`.
Rollback: revert the PR; replies already posted can be deleted in Slack.

## Per-scenario evidence (PR §4)
1. Happy: a covered shift becomes one linked reply in the drafts thread.
2. Repeat run: nothing is added twice.
3. Quality: all of December, show-only, checked against the nominations found by hand.
4. Failure: model or Slack error records nothing, so the day is retried.

## Mechanics
One branch, one PR to `main` with `Closes #654`, bot account, operator merges; reply to every review comment.
