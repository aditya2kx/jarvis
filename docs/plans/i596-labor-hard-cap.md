# Labor: labor % of forecast sales is a hard cap (Issue #596)

Branch `feat/labor-hard-cap` · Operator jam 2026-12-06 10:36–10:48 PM ET · first live use: week of Mon 2026-12-14 (Austin).

Sources used: `CONTRIBUTING.md` (dev loop, §4 evidence), `.cursor/rules/bhaga-principles.mdc` (invariants), `docs/contributing/ui-polish.md` (D1–D10), `user-preferences.mdc` #27/#29/#31/#34/#37.

## Agreed behaviour (jam)

When `staffing.laborCapPct` is set and `staffing.hardCap` is on (Staffing basics › **Hard cap** switch; versions saved before it load off so Houston's saved 30% soft cap — $1.1k/week soft-opening forecast → 21h — keeps today's behaviour), the cap hours (`laborCapPct × forecast net sales ÷ labor $/paid hour`, `lib/labor/demand-trend.ts::weekCap`) are a **hard** ceiling on the week's paid hours (ADP existing + draft). Priority, highest first:

1. **Labor cost** — nothing past the cap except step 2.
2. **Coverage** — `minPeople` on the floor every staffed minute (Square hours − prep … + closeout). Always drafted, even past the cap; the week is flagged `over cap: coverage needs Xh vs Yh cap`.
3. **Team rules** — day rules + the optional solo rule, within what's left.
4. **Busy hours, only what's needed** — `need = ⌈orders ÷ ordersPerPerson⌉`, where `ordersPerPerson` defaults to **auto**: p90 of orders in hours one person worked fully alone over the last 8 weeks (Austin today: 7, from 88 solo hours). Unspent budget is reported (`Zh of cap unused`).
5. **Person rules** (soft): targets, max/day, shift windows, min/max week hours, first-month cap, min shifts/week, training. Misses listed, never hidden.
6. **Fairness** — spare and coverage shifts go to the person with the lowest `weekHours ÷ target` (target = `target_week_hours` rule, else `maxWeekHours`).

Published weeks: when ADP already has more than the cap, suggest **cuts on assigned shifts** (shorten / delete), per person, staged into the existing change tray; nothing touches ADP until the operator applies. Never touches a started shift or a past day.

No cap set → today's behaviour unchanged (hours goal as soft ceiling). Cap set with `hardCap` off → the pre-#596 soft cap (floor + solo rule always drafted, cap limits only busy-hour shifts).

## Milestone 1 — pure logic + tests (Model: Opus; one chat)

### 1a. `apps/operator-console/lib/labor/schedule-inputs.ts`
- `StaffingBasics` (line ~66) add:
  ```ts
  /** Orders one person handles alone, from history (p90 of solo hours); false = use `ordersPerPerson`. */
  autoOrdersPerPerson: boolean;
  /** Fewest paid hours anyone is drafted to in a week (soft; 0 = off). */
  minWeekHours: number;
  ```
  `DEFAULT_STAFFING` (line ~203): `autoOrdersPerPerson: false` (legacy rules keep their number), `minWeekHours: 0`. Validation in `validateStaffing` (~line 560): boolean; integer 0–60.
- `StaffRuleKind` add `"min_week_hours"`; `StaffLimits.minWeekHours?: number`; `staffLimits()` (~line 374) maps it; allowed-kinds list (~line 421) includes it.
- Old saved versions (v37) parse with defaults — test.

### 1b. `apps/operator-console/lib/labor/shift-draft.ts`
- `Availability` add `minWeekHours?: number`.
- `DraftPreference` add `"fair"`. `byPriority(weekOf, shiftsOf, prefer)` (line 138):
  ```ts
  const fill = (a) => weekOf(a) / Math.max(1, weekCap(a));
  const belowMinHours = (a) => Math.max(0, (a.minWeekHours ?? 0) - weekOf(a));
  // "fair": belowMin shifts → belowMinHours → lowest fill → recentHours → name
  ```
  `"coverage"` / `"regulars"` unchanged.
- `draftDay` / `fillOpenShift` / `draftTrainingDay` accept `prefer` already or get it threaded (no behaviour change when absent).

### 1c. New `apps/operator-console/lib/labor/hard-cap.ts`
```ts
export type CapReport = {
  capHours: number; coverageHours: number; usedHours: number;
  overCap: boolean;          // existing + coverage > cap
  unusedHours: number;       // cap − used when ≥ 0
  softMisses: { employee: string; rule: "target" | "min_week_hours" | "min_shifts" | "training"; want: number; got: number }[];
};
export function capReport(args: {...}): CapReport;

export type CutShift = { date: string; employee: string; startMin: number; endMin: number };
export type CapCut = { shift: CutShift; to: { startMin: number; endMin: number } | null; hours: number };
/** Greedy 30-min trims from shift ends in the quietest hours, most-over-target person first, keeping
 *  ≥ minPeople every staffed minute and every kept shift ≥ minShiftMin; delete when a shift would fall
 *  below it and coverage holds without it. Stops at ≤ cap or when nothing more can go. */
export function capCuts(args: {
  capHours: number; existingHours: number;
  days: { iso: string; mins: number[]; cover: number[]; floor: number[]; orders: number[] }[];
  shifts: CutShift[]; target: (employee: string) => number;
  minShiftMin: number; meal?: MealRule; todayIso: string; nowMin: number;
}): { cuts: CapCut[]; savedHours: number; leftOverHours: number };
export function cutsToChanges(cuts: CapCut[]): ShiftChange[]; // shift-edit | shift-delete
```

### Tests (M1)
`apps/operator-console/__tests__/hard-cap.test.ts` + extend `__tests__/shift-draft*.test.ts`, `__tests__/schedule-inputs*.test.ts`:
- fair order: targets 30/20, both at 10h → the 20h person (fill 0.5) is behind the 30h one (0.33)? → 30h person picked first; at 15/10 equal fill → recentHours tie-break.
- capCuts: over by 6h → cuts ≤ needed, never below minPeople, never < minShift, quiet hours first, started shift untouched, past day untouched; cap unreachable → `leftOverHours > 0`.
- capReport: coverage > cap → `overCap`, unused = 0; cap > used → unused.
- legacy v37 rules parse; `min_week_hours` round-trips.
Command: `cd apps/operator-console && npx vitest run __tests__/hard-cap.test.ts __tests__/schedule-inputs*.test.ts __tests__/shift-draft*.test.ts` → all pass.

## Milestone 2 — wire into the week draft (Model: Opus)

### 2a. Auto orders/person — `apps/operator-console/lib/bq/queries.ts`
```ts
/** p90 Payment orders in hours exactly one person worked the whole hour, `weeks` before asOf; null if < 20 such hours. */
export function soloOrdersHandled(asOfIso: string, weeks = 8): Promise<{ p90: number | null; hours: number }>;
```
SQL = the prototype run 2026-12-06 (adp_punches full-hour occupancy × square_transactions Payment per ops hour). `app/labor/page.tsx` (~line 386) fetches it next to `laborTrendDays(todayIso)` (`.catch(() => null)`) and passes `soloOrders` into `LaborCoveragePanel`.

### 2b. `components/labor/LaborCoveragePanel.tsx::draftWeek` (lines 1543–1841)
When `cap?.kind === "labor"` (`hard = true`):
- `opp = staffing.autoOrdersPerPerson && soloOrders?.p90 ? soloOrders.p90 : staffing.ordersPerPerson` — used for `cov.need` (via `dayCoverage` ctx) — line 203 `needSeries(...)`.
- Pass 1 (line 1676): mandatory need = `floorSeries(..., solo = null)` (coverage only), `prefer: "fair"`.
- New pass 1b: team rules (`applyDayRules(floorOnly with solo)`) one shift at a time, biggest gap first, only if `next.hours ≤ budget` (same loop shape as pass 2, lines 1711–1744).
- `budget = cap.hours − existingHours − drafted` (line 1703) computed after pass 1, can be negative.
- Pass 2: `prefer: "fair"` instead of `"regulars"`.
- Pass 3 training (line 1750): add a training day only while `Σ shifts ≤ budget`; skipped → `softMisses` `training`.
- Return `capReport` and, when `existingHours > cap.hours`, `capCuts(...)` over that week's assigned ADP shifts (`adpShifts(...)` in `adp-changes.ts:443`).
Non-hard path: byte-for-byte the current passes (guarded by `if (!hard)`).

### Tests (M2)
- `__tests__/labor-coverage-hard-cap.test.tsx` (RTL, mocked data like existing panel tests): cap 30% Austin-shaped week → draft + existing ≤ cap; every staffed minute ≥ 1; cap 10% → overCap flag, coverage still drafted; goal mode (cap null) snapshot of today's totals unchanged.
Command: `npx vitest run __tests__/labor-coverage-hard-cap.test.tsx __tests__/demand-trend.test.ts` → pass.

## Milestone 3 — UI + docs (Model: Sonnet)

Reuse existing primitives only (D1, D2): `Section`, `NumberField`, `Switch`, `Badge`, muted text, the existing change tray.
- `components/labor/ScheduleInputsPanel.tsx` Weekly cap section (lines 980–1013): hint → "A hard cap: nothing drafts past it except the minimum on the floor." Under it: "Second person when an hour has more than **N** orders per person" with `Switch` "Auto from history (p90 of solo hours: 7, 88 hours)" / `NumberField` override (`autoOrdersPerPerson`). Orders/person + solo fields labelled "optional with a cap". New `NumberField` "At least … h / week each (soft)" (`minWeekHours`). Staff rule kind option `{ value: "min_week_hours", label: "At least … hours / week", unit: "h / week", initial: 10 }` (~line 299). `staffingSummary` (line 386) mentions both.
- `components/labor/ShiftDraftSummary.tsx`: one compact line (D9): `Cap 128h · used 121h · 7h unused` or amber `Over cap: coverage needs 140h vs 107h cap`; soft misses as a muted list; for an over-cap published week a **Suggested cuts** table (Employee · Shift · Now → To · −h · Week h / target) + one button "Add N cuts to changes" (stages `cutsToChanges` via the existing `stageAdp`). Focus/hover states from `Button`; iPhone: table scrolls horizontally like the existing draft table (D3).
- Docs lock-step: `RUNBOOK.md` Labor › Staffing coverage (hard cap, priority, auto orders/person, cuts); `agents/bhaga/knowledge-base/DOMAIN.md` labor section; `docs/FEATURE_FLAGS.md` not needed (see below); `PROGRESS.md` entry. Run `python3 scripts/check_doc_freshness.py`.

## Milestone 4 — evidence + PR (Model: Sonnet)

Evidence tier: sandbox-live
scenario: Operator Console PR preview (`CONSOLE_PREVIEW=1`, prod data read-only) — Austin weeks of Dec 14 and Dec 7 (published, over cap) at 30% and 25% via `?rules=` links; Houston week of Dec 14 for isolation.

Model routing: M1 Opus, M2 Opus, M3 Sonnet, M4 Sonnet (cost playbook; one chat per PR).

Per-scenario evidence (§4 contract approved 2026-12-06 10:48 PM ET) — happy path 1–2, failure / edge cases 3–4 and 8, legacy 7, isolation 10; pass criterion for each is the number on screen matching the unit-tested value:
1. Dec 14, cap 30%: used ≤ cap (number shown with formula); coverage 8:30–19:30 every day ≥ 1; breakdown.
2. Dec 14, cap 25%: same, lower total.
3. Cap 10% (edit): coverage drafted, `Over cap` flag; unit test `capReport`.
4. Quiet stretch: no 2nd person below guard; `Zh unused`; guard value shown.
5. Dolce ~30h, Hillary ~20h, Danielle inside windows, nobody over max; soft misses listed.
6. Fairness: per-person hours ÷ target table; unit test exact numbers.
7. v37 loads/drafts; save → new version (append-only history).
8. Dec 7 (published, 160.5h vs ~128h): per-person cuts table on the preview link; "Add cuts" stages to tray; nothing written to ADP.
9. `#jarvis-drafts` preview DM only, announced first; Shift Coverage post is operator's after merge.
10. Houston drafts with its own rules/cap, unaffected.
Screenshots desktop + iPhone via `apps/operator-console/scripts/capture_evidence.py` (GitHub release URLs).

## Invariants

- ADP read-only from the draft; writes only via the existing tray apply (operator action). Idempotent tray keys (`shiftKey`).
- America/Chicago dates; integer-minute shift times on the 30-min grid; paid hours via `paidHours` (meal rule).
- Rules history append-only (`labor_schedule_rules` new version per save; #31).
- Stores independent: Houston/Austin each read their own rules, Square hours and dataset.
- No money arithmetic changes (labor $/h only feeds the cap, as today).

## Feature flag

"Can it silently produce wrong numbers?" — No: it changes only suggested draft shifts and suggested cuts, every one shown and operator-applied; the cap is opt-in (`laborCapPct` null → unchanged path). No flag; no `FEATURE_FLAGS.md` entry.

## Branch / PR mechanics

One branch `feat/labor-hard-cap`, one PR `--base main`, commits as `jarvis-agent-bot328`, push `--no-verify` after `python3 scripts/verify.py --full`, never self-merge, reply on every review thread, babysit with `scripts/pr_triage.py`. Demo on the PR preview link before asking for approval (#34).
