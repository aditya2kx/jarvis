# Issue #650 — Retire ClickUp: automations on Slack, reviews behind one seam

Operator decisions (approved 2026-12-26): ClickUp is retired; nothing that runs or gives instructions
references it. History stays (`docs/plans/`, `PROGRESS.md`, old `core/migrations/` and their tests,
stored data). Recognition moves to Slack: one thread per store per month in one common Texas channel.
Austin's reminder and team pulse post to Slack the way Houston's do. Google Business Profile comes
later, separately.

Note: the first code edits preceded this document; it records the design they follow.

## Scope

In: Python nightly and automations, Operator Console, Store Tasks, Slack bridge, webhook, deploy
workflows, docs and agent rules. Out: Google Business Profile integration, any prod write, deletion of
secrets / jobs / schedulers / webhooks / buckets / tables, Houston gift cards.

## What prod holds (read 2026-12-26, read-only)

- `bhaga.automations`: Austin team pulse enabled, Monday 09:00, destination `dm`; Austin reminder
  enabled, days `[2,3]` (Wed, Thu), 10:00, `drafts`, lead 4. Houston pulse off, reminder on.
- `google_reviews`: 138 rows, 2026-05-11 to 2026-10-30, `total_bonus` sum 4480.
- `recognition_gift_cards`: 2026-09 `external` x6, 2026-10 `emailed` x6.
- Store Tasks cutover: Houston 2026-11-22, Austin 2026-12-07; no generated tasks before cutover.

## Design

1. **Destinations** (`agents/bhaga/scripts/team_pulse.py:437` `resolve_target_channel(cfg, store)`,
   `chat_defaults` at `:57`): `slack_drafts` | `slack_dm` | `slack_channel`. Only `slack_channel`
   reaches a crew. `dm`, `drafts`, `channel` and unknown values resolve to drafts. A crew post with no
   bonuses is skipped. Channel ids come from the store profile `slack` block, never from saved rows.
2. **Mentions**: `skills/slack_chat/match.py` (`match_member`, `mention_for`), mirrored by
   `apps/operator-console/lib/slack/match.ts`. No unique match renders `@First Last`.
3. **Schedule note**: `adp_schedule_write.py:1370` `notify_published(store, weeks, fresh=True, to="dm")`
   posts through the bot; `to="dm"` goes to the drafts channel.
4. **Reviews**: `agents/bhaga/scripts/review_source.py`
   `fetch_new_reviews(store: str, since_ts_ms: int) -> list[dict]`, `CONNECTED = False`.
   `process_reviews.py:211` `review_from_record`, `:245` `drop_stored`, `--rebuild`. No new reviews:
   return 0, no write. `google_reviews.source_message_id` is the existing column name in BQ.
   Doc: `docs/google-reviews-source.md`.
5. **Store Tasks history** (`cloud/store_tasks/model.py:84` `generated(day)`):
   `cutover_date is None or day >= cutover_date`. Earlier days are read-only
   (`service.py:698` `_writable`), and `service.py:36` `LISTED` is an allowlist of returned fields, so
   old source values and fields are stored but never interpreted. Closing counts come from the app
   only (`service.py:1147`).
6. **Recognition**: console only. The channel is one `automations` row (store `texas`, id
   `monthly-recognition`; `lib/recognition/channel.ts:20`). Unset: nothing reads or posts, and the page
   says so. Thread per store per month; results read only from people's replies. A month whose ledger
   rows carry pre-Slack recipient ids (`lib/recognition/issue.ts:61` `issuedBeforeSlack`) is never
   issued again.
   Operator follow-up: each month's missing threads open automatically on the daily 08:00 CT
   team-pulse kick (`agents/bhaga/scripts/recognition_threads.py`); a failed channel read posts nothing.
7. **Console to Slack** goes through the Store Tasks bridge (`cloud/store_tasks_slack/app.py:315-336`):
   `GET /internal/users`, `GET /internal/messages`, `POST /internal/message`, internal-token auth
   (`STORE_TASKS_SLACK_URL`, `STORE_TASKS_INTERNAL_TOKEN`). No new IAM grant. The token reaches only
   the channels `internal_access` lists (recognition plus the store profiles' own).
8. **Migration** `core/migrations/110_recognition_slack.sql` (additive): `CREATE TABLE IF NOT EXISTS`
   `chat_messages`, `chat_members`, `chat_sync_runs`;
   `ALTER TABLE recognition_gift_cards ADD COLUMN IF NOT EXISTS recipient_id STRING`;
   `ALTER COLUMN clickup_user_id DROP NOT NULL`; `UPDATE ... SET recipient_id = clickup_user_id WHERE
   recipient_id IS NULL`. No drops, no renames. Applied by `core/datastore.ensure_schema()` on deploy.
9. **Deploy wiring**: `deploy.yml` removes the old token from the job and webhook
   (`--remove-secrets`) and mounts `PALMETTO_SLACK_BOT_TOKEN` on the webhook; console and Store Tasks
   workflows drop the old token; `cloud/webhook/Dockerfile` copies `skills/slack_chat` and the store
   profiles.
10. **Follow-ups**: migration 111 seeds the recognition channel when none is set; hand-started and
    relayed nomination messages are read (`lib/recognition/parse.ts`); people are tagged with the Slack
    account saved in Store Tasks (`skills/slack_chat/accounts.py`, `lib/slack/accounts.ts`), so the
    webhook now gets the Tasks API URL and internal token; an empty leaderboard is never posted; the
    post claims emailed gift cards only when the ledger shows it.

## Invariants

- Idempotent upserts (`google_reviews` MERGE on `review_id`; automation posts once per CT day, the
  recognition thread post once per store and month).
- Past bonuses, stored reviews and the gift-card ledger are never zeroed, rewritten or dropped.
- Money in integer cents where it already is; America/Chicago dates; ADP reads unchanged.
- Payroll (#646) untouched. Sandbox runs write only sandbox datasets.

## Feature flag

No new flag. The risk is a post reaching a crew, not a wrong number: that is prevented by the
destination rule (only an explicit `slack_channel`) and confirm dialogs on recognition posts. Gift
cards stay behind the existing `CONSOLE_RECOGNITION_GIFT_CARDS`.

## Milestones

Model routing: M1 Sonnet, M2 Sonnet, M3 Composer (docs sweep), M4 Sonnet (evidence).

### Milestone 1 — Python, webhook, Store Tasks, migration

**Verify:**
```bash
python3 -m pytest -q -p no:cacheprovider agents/bhaga/scripts core cloud skills
(cd apps/store-tasks && npm test && npm run build)
```
Pass: all green.

### Milestone 2 — Operator Console

**Verify:**
```bash
(cd apps/operator-console && node_modules/.bin/vitest run && npm run build)
```
Pass: all green.

### Milestone 3 — Workflows and docs

**Verify:**
```bash
rg -in clickup --hidden -g '!.git' -g '!node_modules' -g '!docs/plans' -g '!PROGRESS.md' \
  -g '!core/migrations' -g '!core/test_migration_*' -g '!metrics' .
python3 scripts/check_doc_freshness.py --base origin/main
python3 scripts/verify.py --full
```
Pass: the only hits are the two `--remove-secrets` lines in `deploy.yml`; checks green.

### Milestone 4 — Evidence

**Verify:**
```bash
BHAGA_DATASTORE=bigquery BHAGA_BQ_DATASET=bhaga_sandbox \
  python3 -m agents.bhaga.scripts.process_reviews --store palmetto --dry-run
```
Pass: the drafts, screenshots and sandbox nightly below.

## Evidence

Evidence tier: sandbox-live
scenario: full-live

The `Sandbox live run` workflow needs a PR, which the operator opens after seeing the drafts and
screenshots. Before that, the nightly runs locally against the sandbox dataset.

| Scenario | Expected | Proof |
|---|---|---|
| Happy path: reminder, team pulse, recognition | drafts in `#palmetto-app-drafts`, people tagged | Slack drafts |
| Legacy saved `dm` / `drafts` | resolves to drafts | unit tests |
| Leaderboard with no bonuses | skipped, reason logged | unit tests |
| Recognition channel unset | nothing read or posted, page says so | unit test, screenshot |
| No review source | exit 0, nothing written | unit test, sandbox nightly |
| Month issued before Slack | refused | unit tests |
| History day write (failure path) | refused as read-only | Store Tasks tests |
| Slack failure | error shown, breadcrumb logged, no retry to another channel | unit tests |

Changed console pages (`/automations`, team pulse, reminder, monthly recognition) are screenshotted
from localhost. They reuse the existing shadcn components and confirm dialogs.

## Docs lock-step

`RUNBOOK.md`, `agents/bhaga/scripts/README.md`, `agents/bhaga/knowledge-base/DOMAIN.md`,
`.cursor/rules/bhaga.mdc`, `docs/operator-console/ARCHITECTURE.md`, `docs/google-reviews-source.md`,
`cloud/store_tasks/README.md`, `AGENTS.md`, `README.md`, AKSHAYA docs, `PROGRESS.md`; checked by
`scripts/check_doc_freshness.py`.

## Branch and PR mechanics

One branch `feat/remove-clickup` (pr-workflow), bot account `jarvis-agent-bot328`, never push `main`,
never self-merge, reply to every review comment. `gh pr create` waits for the operator.

## After merge (each needs operator confirmation)

Invite the bot to the recognition channel and choose it in the console. Delete: the
`store-tasks-clickup-backfill` job, the ClickUp PAT secret and its bindings, ClickUp webhooks and the
Firestore webhook collections, `_session/clickup-*` objects, old preview services. Later, drop the
`--remove-secrets` lines. The `clickup_*` BigQuery tables are history and stay.
