# Monthly recognition from Payroll

Evidence tier: sandbox-e2e

Recovery note: the operator approved the workflow and evidence in chat before implementation.
Tracking and this plan were recorded after local implementation on the existing branch.
See CONTRIBUTING.md:52 for the evidence contract and RUNBOOK.md:666 for store operations.
Model routing: current agent for M1–M3; no additional Sonnet or Opus session.

## M1 — Tag existing and new bonuses
Migration 112 adds nullable award month and type to the existing ledger. Preserve the store,
employee and pay period key (core/migrations/033_recognition_bonuses.sql, line 7).
Invariant: tag-only UPDATE must not change integer cents or create a duplicate row.
**Verify** from apps/operator-console: `npx vitest run recognition-payroll`.

## M2 — Resolve winners and compose the draft
Only positive monthly awards for this store qualify. Default to the preceding America/Chicago
month. Use Slack for nominations and mentions. No new flag: retain existing gift-card and
payroll write flags. Live issuance and automatic payment changes are out of scope.
**Verify** `npx vitest run recognition`. Happy path: December awards show Dec 28–Jan 10
and inbox instructions before and after delivery. Failure cases: conflicting Slack winner,
ambiguous account or stale recipient. PR §4 pass criterion: correct recipient only and
unchanged original payment after repeated tagging, with no external sends.

## M3 — Document rollout and check regressions
Update RUNBOOK.md in lock-step. Apply the additive schema before console deployment;
rollback the console first, leaving columns intact.
**Verify** from repository root:
```bash
python3 scripts/check_doc_freshness.py
python3 scripts/verify.py --full
```
PR mechanics: push `feat/payroll-monthly-recognition`, `gh pr create` with the tracking
issue and sandbox-e2e label, follow CI and review; operator merges.
