# Monthly recognition: choose where the team post goes

Evidence tier: unit-only (waiver: console, Slack routing of two reminder jobs and one bridge check, with no BHAGA refresh pipeline, sheet or ADP path; operator approved captured Slack sends, a BigQuery session run and screenshots, with no live posts)

Operator approved the requirements and this evidence in chat on 2027-01-01, before implementation.
See CONTRIBUTING.md:52 for the evidence contract and RUNBOOK.md:666 for store operations.
Model routing: current agent for M1–M3; no additional Sonnet or Opus session.

## M1 — Destination and saved choice
Two destinations: the store's running channel (default) and its thread in the recognition channel.
Save the choice as the store's own `automations` row `monthly-recognition`
(core/migrations/054_automations.sql:5); the shared channel setting stays in the `texas` row. No
migration and no new flag.
Invariant: channel ids come from the store profile or the saved shared setting, never from the browser.
**Verify** from apps/operator-console: `npx vitest run recognition`.

## M2 — Page
"Where to post" card (dropdown, see M2b). The post button and confirmation name the exact channel.
Happy path: Austin opens on #running-austin-mueller-palmetto and the post is a new top-level message.
Failure cases: same destination twice in a month is refused; thread chosen with no thread is refused;
an unknown destination is refused. Live posts are out of scope.
**Verify** with Playwright captures of both choices. PR §4 pass criterion: each store posts only
to its own running channel, or as a reply in its own thread, and the saved choice survives a reload.

## M2b — One dropdown on every automation page (operator request, 2027-01-01, same PR)
Operator approved in chat: same PR, and list every channel the bot is in with this location's first.
`ChannelField` replaces the buttons and the two existing dropdowns. Pick, Save, "Now in #channel".
Team pulse and the reminder honour the saved Slack channel id (`resolve_target_channel`), else the
store profile's. `/internal/message` also accepts channels the bot is in; reading history is unchanged.
Invariants: no saved setting moves; a server check refuses a channel the bot is not in.
**Verify**: save and read back on each page for both stores, both jobs with Slack captured, screenshots.

## M3 — Document and ship
Update RUNBOOK.md and the action list in lock-step. Rollback: revert the console; the extra row is ignored.
**Verify** from repository root:
```bash
python3 scripts/check_doc_freshness.py
python3 scripts/verify.py --full
```
PR mechanics: push `feat/recognition-post-channel`, `gh pr create` with the tracking issue, no
sandbox label, follow CI and review; operator merges.
