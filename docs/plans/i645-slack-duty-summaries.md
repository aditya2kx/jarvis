# Slack duty summaries for Austin and Houston, timed by task due times

Issue #645 · Branch `fix/sharing-few-screenshots-where-when-we`

Consulted: `CONTRIBUTING.md` (dev loop, §4 evidence), `docs/WORKFLOW.md`, `docs/contributing/sandbox-evidence.md`,
`.cursor/rules/bhaga-principles.mdc`, `.cursor/rules/self-drive.mdc`, `RUNBOOK.md` § Store Tasks,
`cloud/store_tasks/README.md` (§ ClickUp chat summaries, § Slack), `docs/plans/i605-austin-store-tasks-cutover.md`.

## Jam + §4 (approved in chat 2026-12-25)
ClickUp's AI agent posted Opening / Shift Change / Closing duty summaries in `running-austin-palmetto`
(progress, shoutouts, what is left). Rebuild that for each store's Slack running channel from Store Tasks data.

- Post 30 minutes after the last task in that shift is due (operator's rule), so a task added with a
  later due time moves the post.
- Replaces the `shift.incomplete` alert. People are @tagged; plain name when there is no sure match.
- Headlines come from a written set chosen by progress. No model writes them.

Evidence tier: sandbox-live
scenario: slack-duty-summaries (prod task data read-only, posted to `#palmetto-app-drafts`)

## Diagnosis
- `cloud/store_tasks/model.py:171` (`build_day`) stamps every task with its shift's due time; `Template` has no due time. ClickUp had one
  per task (Austin opening 07:00 / 07:30 / 08:00 / 11:00; closing 19:00 / 20:00 / 20:30), lost at the 2026-12-07 cutover.
- `cloud/store_tasks/summaries.py:120` (`_due`) and `:156` (`post_due`) post only to a ClickUp channel (`#jarvis-drafts`), 30 min after the crew window; Austin's opening
  post at 08:30 always reads 0 done.
- Houston bridge posts fail `channel_not_found` (bot not in `C0CLVRS97NC`) and answer 502 (`cloud/store_tasks_slack/app.py:128`), so Pub/Sub retries each
  event for 7 days. `palmetto` is missing from secret `store-tasks-slack-channels`.

## Invariants
America/Chicago day boundaries; one post per store, day and shift; summaries never build a day's list; ClickUp history
stays read-only; superseded definitions kept in `template_history`; no secrets in git; closing counts still reach inventory.

## Feature flag decision
No feature flag needed (scope: Slack posts only; flag rationale: can it silently produce wrong numbers? no, money and inventory are untouched). The per-store
kill switch already exists: a store absent from `store-tasks-slack-channels` gets no posts.

## Milestone 1 — Due time per task (Sonnet)
- `cloud/store_tasks/model.py`: `Template.due` (`HH:MM` or none = the shift's); `due_at(..., due)`; `build_day`.
- `cloud/store_tasks/service.py`: validate and save `due` on definitions and one-day tasks; `_follow_edit` moves open
  tasks from today on; a save that does not mention `due` keeps it.
- `cloud/store_tasks/admin.py`: `due-times --store <id> [--from <id>] [--apply]`: the latest ClickUp due time per
  definition; `--from` copies another store's by title, shifted by the difference in shift due times.
- `apps/store-tasks/src/{api.ts,TaskForm.tsx}`: optional "Due by" field.
Verify: `python3 -m pytest cloud/store_tasks -q` and `cd apps/store-tasks && npm test && npm run build`; pass: all green.

## Milestone 2 — Summaries as events, posted by the bridge (Sonnet)
- `cloud/store_tasks/events.py`: `shift.summary` replaces `shift.incomplete`; `publish` reports success.
- `cloud/store_tasks/summaries.py`: due = latest `due_at` of the shift's top-level tasks + 30 min; read stored tasks only
  (no list = no post); recorded in `posts` first, record removed when publishing fails; skipped when over 2 h late.
- `cloud/store_tasks/app.py`: tick publishes due summaries; ClickUp chat posts removed.
- `cloud/store_tasks_slack/app.py`: formats the summary, tags people by unambiguous full-name match, drops events older
  than 1 h, and acks permanent Slack errors after one log line (temporary ones still retry).
Verify: `python3 -m pytest cloud/store_tasks cloud/store_tasks_slack -q`; pass: all green.

## Milestone 2b — Settings in the console (operator's request after the demo)
- `cloud/store_tasks/summaries.py` + `app.py`: per-shift settings (`summary_settings`), `GET|PUT /internal/stores/<s>/duty-summaries`.
- `cloud/store_tasks_slack/app.py`: `GET /internal/channels`, `POST /internal/summary` (preview, and a test when given a channel).
- `apps/operator-console`: `/automations/duty-summaries` (page, editor, actions), `lib/storeTasks.ts`, access section, deploy env + secret.
Verify: `cd apps/operator-console && npx vitest run`; browser run of view, preview, edit, save, reload, test send; pass: all green.

## Milestone 3 — Live demo, docs, ship (Sonnet)
- Demo all 6 posts from real data in `#palmetto-app-drafts` plus the restored due-time table; operator OK before the PR.
- Docs lock-step: `cloud/store_tasks/README.md`, `RUNBOOK.md` § Store Tasks, `PROGRESS.md`; `python3 scripts/check_doc_freshness.py`.
- `python3 scripts/verify.py --full`; pass: green.

## Go-live (after merge, in this order)
0. Before the merge: `887772634501-compute@` gets `secretAccessor` on `store-tasks-internal-token` (the console deploy fails without it).
1. `admin due-times --apply` for palmetto, then houston `--from palmetto`.
2. Seek `store-tasks-slack-push` to now (clears Houston's retry backlog).
3. Add `palmetto: C0CMU7EC3JQ` to `store-tasks-slack-channels`; redeploy the bridge.
4. Operator invites the bot to `#running-houston-heights-palmetto`.
Rollback: remove the store from the channels secret; redeploy the previous revision.

## Per-scenario evidence (PR §4)
1. Happy: 3 posts x 2 stores from real data in the drafts channel, operator-approved.
2. Accuracy: done / left / shoutouts equal a direct Firestore count for all 6.
3. Variants: all done, partly done, none done, more than 5 left.
4. Idempotency: two ticks, one post.
5. Failure/recovery: missing channel logs once and is not retried; a failed publish is retried next tick; stale events drop.
6. Closed day: Houston 2026-12-22 gives no post and creates no tasks.
7. Legacy: `closing-counts` output and `/task` unchanged; `verify.py --full` green.
8. Console: desktop and phone screenshots; a saved time, channel and due time survive a reload; a test send reaches drafts.
9. Post-merge: first real post per channel matched against the database.

## Mechanics
One branch, one PR to `main` with `Closes #645`, bot account, operator merges; reply to every review comment; bind the cost ledger after opening.
Model routing: Sonnet for code and docs, Opus only for a hard bug.
