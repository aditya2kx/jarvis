# Plan — Premium pay windows (holiday rates, configurable from /payroll)

- **Branch:** `fix/want-to-add-a-flexible-and`
- **Tracking issue:** #642 (`approved:jam`, `approved:define-evidence` — 2026-12-25)
- **Evidence tier: sandbox-live** · **scenario: full-live** (date `2026-12-24`)
- **Consulted:** `CONTRIBUTING.md` (dev loop = success criteria), `docs/WORKFLOW.md`,
  `.cursor/rules/bhaga.mdc` (invariants 3/4/7/9/10/11/12), `.cursor/rules/bhaga-principles.mdc`
  (tunables in BQ, sandbox isolation), `docs/plans/solo-shift-pay.md` (the pattern this generalizes),
  `docs/plans/i623-wage-advances.md` (insert-only versions + console drawer + pre-draft ADP write),
  `RUNBOOK.md` § Solo-shift premium (lines 296–540), `docs/contributing/ui-polish.md` (D1–D10).

## Requirement (agreed at jam)

Operator told staff that anyone working **2026-12-24 and 2026-12-25** earns a higher wage:
**Austin (`palmetto`) $18.25/h, Houston (`houston`) $17.25/h**. Build it so future windows are a
console edit, not a deploy, and payroll math + ADP keying follow the rule automatically.

| # | Decision |
|---|---|
| D1 | A **premium pay rule** = store, label, start date, end date (inclusive, America/Chicago), hourly rate |
| D2 | **Rate floor:** every hour worked on a rule date is paid `max(base, rule rate)`. Staff already at/above the rule rate are unchanged. Salaried staff never get it |
| D3 | **Highest rate wins, no stacking.** On a rule date the solo premium ($16.25) does not also apply; if a future rule rate were below the solo rate, solo minutes keep solo and only team minutes get the rule rate |
| D4 | Overlapping rules on one date → the highest rate applies |
| D5 | Rules are edited from a **Premium pay** panel on `/payroll` (D1 of ui-polish: enhance an existing view); every edit is a new version row — append-only history (user-preferences #31) |
| D6 | ADP: the premium is a **rate line** (same mechanism as solo). The rule rate is added to each affected employee's ADP profile (People → Payroll info → Add Pay Rate) by a flagged pre-draft write, then the draft splits their Regular hours across base / solo / rule-rate lines |
| D7 | Out of scope: FLSA weighted-average OT (#315) |

Prod baseline (read-only, 2026-12-25): Austin 2026-12-24 punches — Balan 7.38h @15.25, Williams
6.02h @15.25, Huynh 1.00h @18.00, Johnson 0.67h @18.00 → **$40.62** uplift. Houston 12-24 punches
not loaded yet (latest 12-23). Pay period 2026-12-14..12-27 → Monday 2026-12-28 draft.

## Invariants preserved

1. **Purity** — `skills/bhaga_labor/premium_pay.py` has no IO/clock (bhaga.mdc invariant 1 contract).
2. **Integer cents** — `rate_cents`, `premium_cents` INT64; dollars only at the console/ADP boundary (inv. 4).
3. **Idempotent, no ghost rows** — `model_premium_pay_daily` merge key `(date, employee)` ⇒
   `replace_scope=True` (inv. 3, 9); the meta-guard in `test_materialize_model_bq.py` enforces it.
4. **America/Chicago** dates (inv. 7) — punch `date` is already store-local.
5. **Alias-resolved names** (inv. 10) — premium rows are built from the same `SoloDay` list as solo.
6. **Base rate never raised by a premium** (inv. 12) — `pay_info_backend.parse_pay_rate_cards` already
   picks the `Default rate` card; `_base_rate_from_history` takes the lowest rate on the newest check.
   A new test asserts an added $18.25 card leaves a $15.25 default as base.
7. **`solo + team == total`** untouched (inv. 11) — superseded days keep their minutes; only
   `eligible`/`premium_cents` change.
8. **Sandbox isolation** — `BHAGA_BQ_DATASET=bhaga_sandbox`; `datastore._assert_sandbox_write_isolation`.
9. **ADP safety** — never Approve/Submit/Save payroll; rate-line edits follow "decreases first, then
   increases" so a stalled run leaves the draft short, never overstated; each employee attempted once.

## Feature flags

"Can it silently produce wrong numbers?" — the model only pays when an operator creates a rule, so
no flag on the math. Two kill switches, both default **on**, documented in `docs/FEATURE_FLAGS.md`:
- `CONSOLE_PREMIUM_PAY_WRITE` → `FEATURES.writePremiumPay` (console editor).
- `BHAGA_ADP_PAY_RATE_WRITE=0` disables the ADP Add-Pay-Rate write (mirrors `BHAGA_ADP_ADVANCE_WRITE`).
  Rate-line keying stays under the existing `BHAGA_ADP_SOLO_RATE2` kill switch.

---

## M1 — Rule store + model (Sonnet 5 medium)

### M1.1 Migration `core/migrations/109_premium_pay_rules.sql`

```sql
-- 109_premium_pay_rules.sql — Issue #642: premium pay windows.
-- Apply: BHAGA_DATASTORE=bigquery python3 -c
--   "from core.datastore import ensure_schema; print(ensure_schema())"
-- (and again with BHAGA_BQ_DATASET=bhaga_houston for Houston).

-- One row per version; latest created_at per rule_id wins; deleted=TRUE ends it. Insert-only.
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.premium_pay_rules` (
  store STRING NOT NULL, rule_id STRING NOT NULL, label STRING NOT NULL,
  start_date DATE NOT NULL, end_date DATE NOT NULL, rate_cents INT64 NOT NULL,
  note STRING, created_by STRING, created_at TIMESTAMP NOT NULL, deleted BOOL
);

CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_premium_pay_rules_current` AS
SELECT * EXCEPT(rn) FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY store, rule_id ORDER BY created_at DESC) AS rn
  FROM `jarvis-bhaga-prod.bhaga.premium_pay_rules`) WHERE rn = 1 AND NOT IFNULL(deleted, FALSE);

-- Employee x day hours paid at a rule rate (from punches, after solo attribution).
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.model_premium_pay_daily` (
  date DATE NOT NULL, employee STRING NOT NULL, rule_id STRING, label STRING,
  base_rate_cents INT64, rate_cents INT64, minutes INT64, hours FLOAT64,
  premium_cents INT64, materialized_at TIMESTAMP
) PARTITION BY date;

-- Pay-period rollup, one row per (period, employee, rate) = one ADP rate line.
CREATE OR REPLACE VIEW `jarvis-bhaga-prod.bhaga.vw_premium_pay_period` AS ...  -- same
-- period_start assignment as vw_solo_hours_period (latest pay_period_start <= date).

-- vw_solo_hours_period gains premium_solo_minutes / premium_solo_hours =
-- SUM(IF(eligible, solo_minutes, 0)): only premium-bearing solo time is keyed as rate-2.
```

Add `premium_pay_rules` to `scripts/check_append_only_history.py` (next to `employee_advances`).

### M1.2 Pure module `skills/bhaga_labor/premium_pay.py`

```python
class PremiumRule(NamedTuple):
    rule_id: str; label: str; start_date: str; end_date: str; rate_cents: int
class PremiumDay(NamedTuple):
    date: str; employee: str; rule_id: str; label: str
    base_rate_cents: int; rate_cents: int; minutes: int; premium_cents: int
def rule_for(date: str, rules: Sequence[PremiumRule]) -> PremiumRule | None   # D4
def attribute_premium(solo_days, base_rate_cents: dict[str, int], rules, *,
                      solo_rate_cents: int, salaried: frozenset[str] = frozenset()
                      ) -> tuple[list[PremiumDay], frozenset[tuple[str, str]]]
    # returns (premium days, superseded (date, employee) solo keys)  — D2/D3
```

### M1.3 Wire into `agents/bhaga/scripts/materialize_model_bq.py`

- `load_premium_rules(store) -> list[PremiumRule]` reads `vw_premium_pay_rules_current`
  (missing table → `[]` + `BREADCRUMB premium_rules_unavailable`).
- Refactor `build_solo_hours_rows` (`:389`) to take precomputed `SoloDay`s; add
  `build_premium_pay_rows(...)`; superseded solo days get `eligible=False, premium_cents=0`.
- `_MERGE_KEYS["model_premium_pay_daily"] = ["date", "employee"]` (`:~110`), write with
  `replace_scope=True` next to the solo load (`:850`).

### M1 tests — `skills/bhaga_labor/test_premium_pay.py`

| Scenario | Expectation |
|---|---|
| Happy path: $15.25 @ $18.25 rule, 6h | minutes=360, premium_cents=1800 |
| $18.00 employee | premium = 25¢/h |
| $24.00 employee / salaried | no row |
| Date outside rule | no row |
| Solo on rule date, rule ≥ solo rate | whole day at rule rate; (date, emp) superseded |
| Rule rate < solo rate | only team minutes at rule rate; solo not superseded |
| Overlapping rules | highest rate |
| Unknown base rate | no row (breadcrumb at caller) |
| Store separation | rules come per store dataset; loader filters `store` |

```bash
python3 -m pytest skills/bhaga_labor/test_premium_pay.py skills/bhaga_labor/test_solo_shift.py -q
python3 -m pytest agents/bhaga/scripts/test_materialize_model_bq.py core/test_migration_109_premium_pay_rules.py -q
```
**Pass:** green, and a prod dry-run (`materialize_model_bq --dry-run --dates 2026-12-24`) with the
seeded rule prints Austin 12-24 premium = 4062¢ and 0 superseded-solo leaks.

## M2 — Console Premium pay panel + payroll math (Sonnet 5 medium)

- `apps/operator-console/app/api/payroll/premium-pay/route.ts` — POST create/update/delete, pattern
  of `app/api/payroll/advances/route.ts`; validation in `lib/payroll/premium-pay.ts`
  (`ruleProblems(details)`: label, start ≤ end, rate 1–100 $/h); writes via
  `lib/bq/writes.ts::addPremiumPayRule`; after write, queue a model recompute for rule dates
  ≤ yesterday CT (`lib/bhaga/recompute`).
- `lib/bq/queries.ts`: `premiumPayRules(store)`, `premiumPayRuleHistory(store)`,
  `payrollPremiumPay(periodStart)` (reads `vw_premium_pay_period`); `payrollSoloPremium` reads
  `premium_solo_minutes`.
- `components/payroll/PremiumPayTable.tsx` + `components/drawers/PremiumPayDrawer.tsx` — reuse
  `DataTable`, `Badge` (Active / Upcoming / Ended), drawer/sheet primitives from `AdvanceDrawer`;
  states: hover, focus ring, pending (disabled submit + spinner), ≥44px tap targets, muted empty state.
- `lib/payroll/solo-premium.ts::mergeSoloPremium` → also merges premium-pay lines: new row fields
  `premium_pay_hours`, `premium_pay_wages`; `primary_wages` excludes them; `est_total_pay` includes the
  uplift. New stat "Premium pay wages" with labels in the hint. Unit tests in
  `__tests__/payroll-premium-pay.test.ts`.

```bash
cd apps/operator-console && npm run lint && npm run test && npm run build
```
**Pass:** green; localhost demo of `/payroll` (period 12-14) showing the two rules and Austin rows
approved by the operator before `gh pr create`.

## M3 — ADP: Add Pay Rate + N-rate-line keying (Opus 4.8 thinking medium)

1. **Read-only spike** (user-playwright, announced OTP via BHAGA bot): People → Payroll info →
   Add Pay Rate form selectors; confirm an added rate appears in Enter payroll's
   *Select Available Rates*. Record selectors in `agents/bhaga/knowledge-base/selectors/`.
2. `skills/adp_run_automation/pay_rate_backend.py` — `needed_rates(store, period) -> dict[emp, set[cents]]`,
   `sync_pay_rates(page, *, store, needed, apply) -> dict[str, str]`, insert-only
   `premium_pay_rate_adp_sync` log; called next to `_sync_advance_deductions` (`payroll_draft_backend.py:3348`).
3. `payroll_draft_backend.py`: `PayrollPacketRow.rate_lines: dict[float, float]` (premium rate →
   hours, solo + rules merged, clamped to regular hours); one reconciler
   `plan_rate_lines(lines, *, want, want_total) -> RateLinesPlan` replacing the 2-row-only
   `classify_rate2_state` / `classify_unowed_rate2`; `_apply_rate_lines` (decreases first, then
   increases; verify by re-read; once per employee); `expected_gross_dollars` sums every line's uplift.

```bash
python3 -m pytest skills/adp_run_automation/ -q
python3 scripts/verify.py --full
python3 scripts/check_doc_freshness.py --base origin/main
```
**Pass:** green; sandbox `full-live` on 2026-12-24 green (`.github/sandbox-live.yml` + `sandbox-live`
label, reset to `scenarios: []` before merge).

## PR §4 evidence (approved contract)

1. Happy path — prod table for 12-24 (and 12-25 / Houston once loaded): per employee base, rule rate,
   hours, uplift cents; Austin 12-24 = $40.62.
2. Edge cases — the M1 test table, test → result.
3. Legacy unchanged — non-window date (2026-12-22): solo premium, `total_labor_cost`, tip allocation
   identical before/after.
4. Payroll — draft breadcrumb per employee rate lines; expected gross = base + lines + tips + bonus.
5. UI — `capture_evidence.py` screenshots (https) + operator localhost OK.
6. Sandbox `full-live` green; `verify.py --full` green.
7. Post-merge — Monday 2026-12-28 draft keys the lines; ADP Preview gross matches console Total pay.

## Docs lock-step

`RUNBOOK.md` (premium pay section next to Solo-shift premium; flags), `agents/bhaga/knowledge-base/DOMAIN.md`
(glossary + tables), `agents/bhaga/scripts/README.md` (materialize step), `.cursor/rules/bhaga.mdc`
(D2/D3 as an invariant), `docs/FEATURE_FLAGS.md`, `PROGRESS.md` via follow-up PR.
`python3 scripts/check_doc_freshness.py --base origin/main` clean.

## Branch / PR mechanics

One branch; `bash scripts/install-git-hooks.sh`; `gh pr list --state open` first;
`gh pr create --base main --head fix/want-to-add-a-flexible-and`; bot account `jarvis-agent-bot328`;
`--no-verify` push only after `verify.py --full` is green; reply on every thread; never self-merge or
arm auto-merge. Cost: `pr_cost_ledger.py bind-pr` + `sync`.

## Model routing

| Milestone | Model |
|---|---|
| M1 model + tests | Sonnet 5 medium thinking |
| M2 console | Sonnet 5 medium thinking |
| M3 ADP spike + reconciler | Opus 4.8 thinking medium |
| Docs | Composer 2.5 |
