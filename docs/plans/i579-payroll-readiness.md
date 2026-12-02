# Issue #579 — Payroll readiness on /payroll (Austin + Houston)

Consulted: `CONTRIBUTING.md` (dev loop, evidence step), `.cursor/rules/bhaga-principles.mdc`
(idempotent upserts, America/Chicago, read-only ADP except the draft path, breadcrumbs),
`RUNBOOK.md` lines 261-335 (payroll draft, "Out-of-date drafts re-run themselves").

Evidence tier: sandbox-live
scenario: full-live (prod ADP draft re-run for Austin 2026-11-16..2026-11-29; Houston card read-only)

## Root cause (prod, 2026-12-01)

ADP showed 383.79h vs console 390.19h. The 14:52 UTC re-run keyed 390.19h (`post_rate2_guardrail n=0`)
then `preview_wait_timeout` after 57s; nothing saved. `payroll_draft_runs` MERGE kept the old
`preview_hours` 383.79 under `status=fail`, and `_open_payroll_drafts`
(`agents/bhaga/scripts/daily_refresh.py:544`) filters `status='ok'`, so it is never retried.

## Milestone 1 — backend retries + tracking (Sonnet)

1. Migration `core/migrations/101_payroll_draft_attempts.sql`:
   ```sql
   ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs` ADD COLUMN IF NOT EXISTS preview_at_utc TIMESTAMP;
   ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs` ADD COLUMN IF NOT EXISTS attempt_hours FLOAT64;
   ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs` ADD COLUMN IF NOT EXISTS attempt_pay FLOAT64;
   ALTER TABLE `jarvis-bhaga-prod.bhaga.payroll_draft_runs` ADD COLUMN IF NOT EXISTS fail_count INT64;
   ```
2. `skills/adp_run_automation/payroll_draft_backend.py`:
   - `record_payroll_draft_run` (line 556): new kwargs `attempt_hours`, `attempt_pay`, `fail_count`;
     `ok` also sets `preview_at_utc` and `fail_count=0`.
   - `run_draft` (line 400): new kwarg `attempt: int = 1`; every finished attempt records
     `attempt_hours/attempt_pay`; fail records `fail_count=attempt`.
   - New `DRAFT_ATTEMPTS = 3` and `run_draft_until_preview(*, prior_fails: int = 0, **kw) -> dict`:
     retries only `no_preview` (login and draft reached); later attempts force `allow_start=False,
     resume_only=True`; exceptions (login / OTP) are never retried. Breadcrumb `draft_retry`.
   - `_wait_preview_ready` (line 2550) returns bool; `_click_preview_only` (line 2532) re-clicks
     Preview once on timeout and raises `RuntimeError("preview_wait_timeout")` if still not ready.
   - No-preview screenshot uploaded via `agents/bhaga/scripts/gcs_cache.py:140 upload_evidence`; breadcrumb `no_preview_evidence`.
3. `agents/bhaga/scripts/daily_refresh.py`:
   - `_open_payroll_drafts` (line 544): `status IN ('ok','fail')` plus `running` older than 2h;
     returns `status, attempt_hours, attempt_pay, fail_count`.
   - `_refresh_stale_payroll_drafts(store, *, materialize_first=True)` (line 564): fail rows retry
     with `prior_fails = fail_count` when `attempt_*` == now, else 0; gives up (`draft_gave_up`) at 3.
   - `_maybe_run_period_end_payroll_draft` (line 636) uses `run_draft_until_preview` (button = fresh 3).
   - New `BHAGA_PAYROLL_RECONCILE=1` mode in `main` next to `BHAGA_PAYROLL_DRAFT_ONLY` (line 3191):
     skips when another `bhaga-daily-refresh` execution is running (`adp_schedule_write.fetch_job_executions`),
     else `_refresh_stale_payroll_drafts(store, materialize_first=False)`.
4. `agents/bhaga/scripts/provision_store.py`: `--payroll-reconcile` creates
   `bhaga-payroll-reconcile-<store>` (cron `35 8-20 * * *` CT, env `BHAGA_PAYROLL_RECONCILE=1`), any store.

Test: `python3 -m pytest skills/adp_run_automation/test_payroll_draft_backend.py agents/bhaga/scripts/test_daily_refresh.py agents/bhaga/scripts/test_provision_store.py -q` — pass.

## Milestone 2 — console readiness card (Sonnet)

- `apps/operator-console/lib/payroll/readiness.ts` (new): `payrollReadiness(input): Readiness`
  with three checks (`punches`, `adpMatch`, `lastRun`) each `ok | warn | bad | pending` and a verdict.
- `apps/operator-console/lib/bq/queries.ts:2293 payrollDraftRun` selects the new columns.
- `apps/operator-console/components/payroll/PayrollReadinessCard.tsx` (new) reusing `Card`, `Badge`,
  muted text; rendered in `app/payroll/page.tsx` (line 372) above the table when the period is unpaid.
- Open punches = `buildPunchGaps` + `mergePunchDays` + `isOpenGap` (`lib/labor/punch-gaps.ts:406`).

Test: `cd apps/operator-console && npx vitest run lib/payroll && npx tsc --noEmit` — pass.

## Milestone 3 — live evidence + docs

- Apply migration (Austin `bhaga`, Houston `bhaga_houston`) before merge (additive columns only).
  ADP never runs on the laptop, so the live run is the Cloud Run job: pre-merge the card is demoed
  against prod BQ on localhost; post-merge Run ADP preview (Austin) → Preview 390.19h, card
  "Safe to run payroll".
Per-scenario evidence:
- Happy path: Austin Preview 390.19h, gross within $1 → card "Safe to run payroll" (screenshot).
- No draft yet: Houston card shows "No ADP draft yet" (screenshot).
- Failure: failed-at-Preview row → card red "Last ADP run stopped before Preview" (unit + fixture).
- Recovery: 2× no_preview then ok → 3 calls, attempts 2-3 resume_only (unit).
- Gave up: fail_count 3 for unchanged totals → skipped with `draft_gave_up` (unit).
- Legacy: row without the new columns → card falls back to `status` (unit).
- Docs: `RUNBOOK.md` payroll draft section, `apps/operator-console/lib/actions/MUTATING_ACTIONS.md`
  (no new action), `PROGRESS.md`; run `python3 scripts/check_doc_freshness.py`.

Invariants: idempotent MERGE upserts, integer-cent comparisons within $1/0.5h, America/Chicago dates,
ADP resume-only on retries (never a second Start, never Save/Approve), sandbox writes isolated.
Feature flag: none — the card only reads; retries cannot produce wrong numbers (Preview is the check).
Branch/PR: `feat/payroll-readiness`, `gh pr create --base main` as jarvis-agent-bot328, `--no-verify`
push after `verify.py --full`, never self-merge, reply to every comment.
Model routing: one chat per PR; Opus for the backend retry milestone, Sonnet for the card.
UX: reuse Operator Console `Card`, `Badge` and muted text; states for running / pending / mobile wrap;
D4 each fact once (card replaces the "vs last Preview" hint), D8 plain wording (`docs/contributing/ui-polish.md`).
