import {
  payrollPeriod,
  reviewBonusDetail,
  recognitionBonuses,
  adpHoursScrapedAt,
  adpShiftsForPeriod,
  tipExemptions,
  listCanonicalEmployees,
  listPayPeriodsWithPaidStatus,
  payrollDraftRun,
  payrollSoloPremium,
  punchFixesNotInHours,
  laborActualShiftDays,
  laborPunchDays,
  laborPunchGaps,
  soloCoverageGap,
  soloPremiumDeltaDollars,
  employeeAdvances,
  payrollPremiumPay,
  premiumPayRuleVersions,
} from "@/lib/bq/queries";
import { formatCents, formatDate, formatDollars, formatHours } from "@/lib/format";
import { storeDisplayName } from "@/lib/config/stores";
import { DataTable } from "@/components/tables/DataTable";
import { PageHeader } from "@/components/shell/PageHeader";
import { ManageAccess } from "@/components/access/ManageAccess";
import { pageDenied, sectionAccess } from "@/components/access/guards";
import { InfoNote } from "@/components/shell/InfoNote";
import { FilterSelect } from "@/components/filters/FilterSelect";
import { FilterMultiSelect } from "@/components/filters/FilterMultiSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { TrainingQuickAdd } from "@/components/drawers/TrainingQuickAdd";
import { RecognitionDrawer } from "@/components/drawers/RecognitionDrawer";
import { PerkDrawer } from "@/components/drawers/PerkDrawer";
import { AdvanceDrawer } from "@/components/drawers/AdvanceDrawer";
import { AdvancesTable } from "@/components/payroll/AdvancesTable";
import { PremiumPayDrawer } from "@/components/drawers/PremiumPayDrawer";
import { PremiumPayTable } from "@/components/payroll/PremiumPayTable";
import { TipExemptionsEditor } from "@/components/drawers/TipExemptionsEditor";
import { FEATURES } from "@/lib/config/features";
import { currentStore } from "@/lib/config/current-store";
import { payPeriodKey } from "@/lib/payroll/periodKey";
import { rowMatchesLaborType } from "@/lib/payroll/laborBucket";
import { PayrollDraftButton } from "@/components/payroll/PayrollDraftButton";
import { SyncAdpButton } from "@/components/labor/SyncAdpButton";
import { PunchFixesNotInHoursNotice } from "@/components/labor/PunchFixesNotInHoursNotice";
import { chicagoTodayIso } from "@/lib/filters/range";
import { hasRunningBhagaJob } from "@/lib/bhaga/recompute";
import { clockedHoursTargetDate } from "@/lib/labor/actual-schedule-windows";
import { adpPayrollDetailsUrl } from "@/lib/payroll/adpLink";
import { payrollReadiness, openPunchCounts } from "@/lib/payroll/readiness";
import { buildPunchGaps, mergePunchDays, type PunchGap } from "@/lib/labor/punch-gaps";
import { PayrollReadinessCard } from "@/components/payroll/PayrollReadinessCard";
import { mergeSoloPremium } from "@/lib/payroll/solo-premium";
import {
  currentRules,
  mergePremiumPay,
  type PayrollRowWithPremium,
} from "@/lib/payroll/premium-pay";
import {
  LABOR_TYPE_OPTIONS,
  parseLaborTypes,
  serializeLaborTypes,
} from "@/lib/filters/labor-type";
import type { ColumnDef } from "@tanstack/react-table";
import type {
  PayrollPeriodRow,
  ReviewBonusDetailRow,
  RecognitionBonusRow,
  AdpShiftRow,
  TipExemptionRow,
  PayPeriodOption,
  PayrollSoloPremiumRow,
  PunchFixNotInHoursRow,
  EmployeeAdvanceRow,
  PayrollPremiumPayRow,
  PremiumPayRuleVersionRow,
} from "@/lib/bq/queries";
import { advancesForPeriod } from "@/lib/payroll/advances";

type PayrollTableRow = PayrollRowWithPremium & {
  advance_cents: number | null;
  after_advance: number | null;
};

export const dynamic = "force-dynamic";

function HeadlineStat({
  label,
  display,
  hint,
  hintWarn,
}: {
  label: string;
  display: string;
  hint?: string;
  hintWarn?: boolean;
}) {
  return (
    <Card className="max-md:gap-1 max-md:py-3">
      <CardHeader className="max-md:px-3.5">
        <CardTitle className="text-sm font-medium text-muted-foreground max-md:text-xs">
          {label}
        </CardTitle>
      </CardHeader>
      <CardContent className="max-md:px-3.5">
        <p className="text-2xl font-semibold tabular-nums max-md:text-xl">{display}</p>
        {hint ? (
          <p
            className={
              hintWarn
                ? "mt-1 text-[11px] leading-tight text-amber-700 dark:text-amber-400"
                : "mt-1 text-[11px] leading-tight text-muted-foreground"
            }
          >
            {hint}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function parsePeriodStart(
  value: string | string[] | undefined,
  options: PayPeriodOption[],
): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw && options.some((o) => o.period_start === raw)) return raw;
  // Default: current in-progress unpaid, else latest unpaid closed.
  const current = options.find((o) => o.is_current && o.unpaid);
  if (current) return current.period_start;
  const unpaid = options.find((o) => o.unpaid);
  return unpaid?.period_start ?? options[0]?.period_start ?? null;
}

export default async function PayrollPage({
  searchParams,
}: {
  searchParams: Promise<{ period?: string; labor_type?: string }>;
}) {
  const store = await currentStore();
  const denied = await pageDenied("payroll");
  if (denied) return denied;
  const can = await sectionAccess("payroll");
  const sp = await searchParams;
  const laborTypes = parseLaborTypes(sp.labor_type);
  const laborTypeParam = serializeLaborTypes(laborTypes);
  const laborTypeExtra: Record<string, string> = laborTypeParam
    ? { labor_type: laborTypeParam }
    : {};

  let periods: PayrollPeriodRow[] = [];
  let periodOptions: PayPeriodOption[] = [];
  let reviews: ReviewBonusDetailRow[] = [];
  let recognitions: RecognitionBonusRow[] = [];
  let advances: EmployeeAdvanceRow[] = [];
  let premiumVersions: PremiumPayRuleVersionRow[] = [];
  let premiumRows: PayrollPremiumPayRow[] = [];
  let shifts: AdpShiftRow[] = [];
  let exemptions: TipExemptionRow[] = [];
  let employees: string[] = [];
  let draftRun: Awaited<ReturnType<typeof payrollDraftRun>> = null;
  let soloRows: PayrollSoloPremiumRow[] = [];
  let soloDelta: number | null = null;
  let soloGap: string[] = [];
  let hoursScrapedAt: string | null = null;
  let fixesNotInHours: PunchFixNotInHoursRow[] = [];
  let punchGaps: PunchGap[] = [];
  let error: string | undefined;
  try {
    const settled = await Promise.all([
      listPayPeriodsWithPaidStatus(6),
      reviewBonusDetail(30),
      recognitionBonuses(store, 6),
      can("advances") ? employeeAdvances(store) : Promise.resolve([]),
      // Before migration 109 lands the table is missing; the panel just reads empty.
      can("premium-pay") ? premiumPayRuleVersions(store).catch(() => []) : Promise.resolve([]),
    ]);
    periodOptions = settled[0];
    reviews = settled[1];
    recognitions = settled[2];
    advances = settled[3];
    premiumVersions = settled[4];
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const selectedPeriodStart = parsePeriodStart(sp.period, periodOptions);
  const selectedOpt = periodOptions.find((o) => o.period_start === selectedPeriodStart);
  const periodEnd = selectedOpt?.period_end;
  const selectedUnpaid = Boolean(selectedOpt?.unpaid);
  const selectedSubmitted = Boolean(selectedOpt?.submitted);
  const showPreviewHints = selectedUnpaid && !selectedSubmitted;

  if (!error && selectedPeriodStart && periodEnd) {
    try {
      const [periodRowsAll, run, solo, delta, gap, premium] = await Promise.all([
        payrollPeriod(6),
        FEATURES.adpPayrollDraft
          ? payrollDraftRun(store, selectedPeriodStart, periodEnd)
          : Promise.resolve(null),
        // A missing solo table must never blank the payroll table — base hours
        // and wages are correct without it (same contract as the draft backend).
        payrollSoloPremium(selectedPeriodStart).catch(() => []),
        soloPremiumDeltaDollars(store).catch(() => null),
        // An unreadable coverage check counts as stale, not as clean: the point is
        // to refuse to vouch for a premium we cannot verify.
        soloCoverageGap(selectedPeriodStart, periodEnd).catch(() => ["unknown"]),
        payrollPremiumPay(selectedPeriodStart).catch(() => []),
      ]);
      periods = periodRowsAll;
      draftRun = run;
      soloRows = solo;
      soloDelta = delta;
      soloGap = gap;
      premiumRows = premium;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  const periodRows =
    selectedPeriodStart && periods.length
      ? periods.filter(
          (p) =>
            p.period_start === selectedPeriodStart &&
            rowMatchesLaborType(p.labor_type, laborTypes),
        )
      : [];
  // Solo premium (#309) is merged after the labor-type filter so the stat and
  // the table always describe the same set of people.
  const solo = mergeSoloPremium(periodRows, soloRows, soloDelta);
  // Premium pay rules (#642) go on top: their hours come out of the base line.
  const premium = mergePremiumPay(solo.rows, premiumRows);
  const displayRows: PayrollRowWithPremium[] = premium.rows;
  const showSolo = soloRows.length > 0;
  const showPremium = premium.people > 0;
  const showLines = showSolo || showPremium;
  const wagesTotal = showLines ? displayRows.reduce((s, p) => s + p.total_wages, 0) : null;
  const premiumRules = currentRules(premiumVersions, chicagoTodayIso());
  // Remote is annotated per shift in store_config, so most periods have none and
  // the column would be a wall of 0.00. Show it only when it carries information.
  const showRemote = solo.remoteHours > 0;

  const hasAdpEarnings = periodRows.some(
    (p) => p.adp_wages_paid != null || p.adp_total_paid != null,
  );
  const compareToAdp = hasAdpEarnings;
  const awaitingEarnings = selectedSubmitted && !hasAdpEarnings;

  const tipStart = selectedPeriodStart;
  const tipEnd = periodEnd;
  const editable = FEATURES.writeTipExemptions && selectedUnpaid;
  let refreshRunning = false;

  if (!error && tipStart && tipEnd) {
    try {
      const punchWin = { start: tipStart, end: tipEnd, label: "Pay period", preset: "custom" as const };
      const [s, e, empRows, hoursScraped, running, notInHours, gapRows, coworkers, punchDays] = await Promise.all([
        adpShiftsForPeriod(store, tipStart, tipEnd),
        tipExemptions(store, tipStart, tipEnd),
        listCanonicalEmployees(store),
        adpHoursScrapedAt().catch(() => null),
        // Applying exemptions queues a model recompute, which the server will
        // refuse while a run is live. Ask up front so the button is disabled
        // instead of accepting a click it cannot honour.
        hasRunningBhagaJob().catch(() => false),
        punchFixesNotInHours(store, tipStart, tipEnd).catch(() => []),
        showPreviewHints ? laborPunchGaps(punchWin, store).catch(() => []) : Promise.resolve([]),
        showPreviewHints ? laborActualShiftDays(punchWin).catch(() => []) : Promise.resolve([]),
        showPreviewHints ? laborPunchDays(punchWin, store).catch(() => []) : Promise.resolve([]),
      ]);
      fixesNotInHours = notInHours;
      punchGaps = mergePunchDays(buildPunchGaps(gapRows, coworkers), punchDays, coworkers);
      shifts = s;
      exemptions = e;
      employees = empRows.map((r) => r.employee_name);
      hoursScrapedAt = hoursScraped;
      refreshRunning = running;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  const totalHours = displayRows.reduce((s, p) => s + (p.hours_worked ?? 0), 0);
  // est_total_pay already carries the solo premium (mergeSoloPremium), so Total
  // pay stays comparable to the ADP Preview gross once rate-2 lines are keyed.
  const totalPay = displayRows.reduce((s, p) => s + (p.est_total_pay ?? 0), 0);
  const totalWages = displayRows.reduce((s, p) => s + (p.est_gross_pay ?? 0), 0);
  const totalTips = displayRows.reduce((s, p) => s + (p.tips_allocated ?? 0), 0);
  const totalBonus = displayRows.reduce((s, p) => s + (p.review_bonus ?? 0), 0);
  const totalRecognition = displayRows.reduce(
    (s, p) => s + (Number(p.recognition_bonus) || 0),
    0,
  );
  const totalPerks = displayRows.reduce((s, p) => s + (Number(p.perks) || 0), 0);
  // Unpaid, not yet submitted: the only time "is it safe to run payroll" has an answer.
  const readiness =
    FEATURES.adpPayrollDraft && showPreviewHints && tipStart && tipEnd
      ? payrollReadiness({
          ...openPunchCounts(punchGaps),
          consoleHours: totalHours,
          consolePay: totalPay,
          run: draftRun,
          hoursReadAt: hoursScrapedAt,
          periodOpen: Boolean(selectedOpt?.is_current),
          periodEnd: tipEnd,
        })
      : null;
  const punchesHref =
    tipStart && tipEnd
      ? `/labor?range=custom&from=${tipStart}&to=${tipEnd}#punch-gaps`
      : "/labor#punch-gaps";

  const periodLabel =
    selectedPeriodStart && periodEnd
      ? `${formatDate(selectedPeriodStart)} – ${formatDate(periodEnd)}`
      : "—";

  const recognitionPayPeriod =
    selectedPeriodStart && periodEnd
      ? payPeriodKey(selectedPeriodStart, periodEnd)
      : "";

  // Wage advances recovered on this payroll (#623): a deduction after gross, so
  // Est. total stays comparable to the ADP Preview gross.
  const periodAdvances = selectedPeriodStart
    ? advancesForPeriod(advances, periodOptions, selectedPeriodStart)
    : new Map<string, number>();
  const tableRows: PayrollTableRow[] = displayRows.map((r) => {
    const cents = periodAdvances.get(r.employee);
    return {
      ...r,
      advance_cents: cents ? -cents : null,
      after_advance: r.est_total_pay == null ? null : r.est_total_pay - (cents ?? 0) / 100,
    };
  });

  const periodColumns: ColumnDef<PayrollTableRow>[] = [
    { accessorKey: "employee", header: "Employee" },
    { accessorKey: "wage_rate_dollars", header: "Rate", meta: { format: { kind: "dollars" } } },
    // OT and solo are slices of Total hours, not additions to it. Labelled
    // "of which" because the bare headers read as separate buckets to add up.
    { accessorKey: "hours_worked", header: "Total hours", meta: { format: { kind: "number", digits: 2, minDigits: 2 } } },
    { accessorKey: "ot_hours", header: "of which OT", meta: { format: { kind: "number", digits: 2, minDigits: 2 } } },
    ...(showRemote
      ? [
          {
            accessorKey: "remote_hours",
            header: "of which remote",
            meta: { format: { kind: "number" as const, digits: 2, minDigits: 2 } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    ...(showSolo
      ? [
          {
            accessorKey: "solo_hours",
            header: "of which solo",
            meta: { format: { kind: "number" as const, digits: 2, minDigits: 2 } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    ...(showPremium
      ? [
          {
            accessorKey: "premium_pay_hours",
            header: "of which premium",
            meta: { format: { kind: "number" as const, digits: 2, minDigits: 2 } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    ...(showLines
      ? [
          {
            accessorKey: "primary_wages",
            header: "Primary wages",
            meta: { format: { kind: "dollars" as const } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    ...(showSolo
      ? [
          {
            accessorKey: "solo_wages",
            header: "Solo wages",
            meta: { format: { kind: "dollars" as const } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    ...(showPremium
      ? [
          {
            accessorKey: "premium_pay_wages",
            header: "Premium wages",
            meta: { format: { kind: "dollars" as const } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    {
      // Blended once a solo or premium rate is in play: the rate lines ADP will
      // carry, added up. Otherwise this is the view's hours x base figure.
      accessorKey: showLines ? "total_wages" : "est_gross_pay",
      header: "Est. wages",
      meta: { format: { kind: "dollars" } },
    },
    { accessorKey: "tips_allocated", header: "Tips", meta: { format: { kind: "dollars" } } },
    { accessorKey: "review_bonus", header: "Review bonus", meta: { format: { kind: "dollars" } } },
    {
      accessorKey: "recognition_bonus",
      header: "Recognition bonus",
      meta: { format: { kind: "dollars" } },
    },
    { accessorKey: "recognition_reason", header: "Bonus reason" },
    {
      accessorKey: "perks",
      header: "Perks",
      meta: { format: { kind: "perks" }, wrap: true },
    },
    { accessorKey: "est_total_pay", header: "Est. total", meta: { format: { kind: "dollars" } } },
    ...(compareToAdp
      ? [
          {
            accessorKey: "wage_diff",
            header: "Wage vs ADP",
            meta: {
              format: { kind: "adp_diff" as const, paidKey: "adp_wages_paid" },
            },
          } satisfies ColumnDef<PayrollTableRow>,
          {
            accessorKey: "bonus_diff",
            header: "Bonus vs ADP",
            meta: {
              format: { kind: "adp_diff" as const, paidKey: "adp_bonus_paid" },
            },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
    ...(periodAdvances.size
      ? [
          {
            accessorKey: "advance_cents",
            header: "Advance (deducted)",
            meta: { format: { kind: "cents" as const } },
          } satisfies ColumnDef<PayrollTableRow>,
          {
            accessorKey: "after_advance",
            header: "After advance",
            meta: { format: { kind: "dollars" as const } },
          } satisfies ColumnDef<PayrollTableRow>,
        ]
      : []),
  ];

  const reviewColumns: ColumnDef<ReviewBonusDetailRow>[] = [
    { accessorKey: "post_date_ct", header: "Posted", meta: { format: { kind: "date" } } },
    { accessorKey: "reviewer", header: "Reviewer" },
    { accessorKey: "rating", header: "Rating" },
    { accessorKey: "total_bonus", header: "Total bonus", meta: { format: { kind: "dollars" } } },
    { accessorKey: "employees_considered", header: "Employees" },
  ];

  const recognitionColumns: ColumnDef<RecognitionBonusRow>[] = [
    { accessorKey: "award_type", header: "Award" },
    { accessorKey: "award_month", header: "Award month" },
    { accessorKey: "pay_period", header: "Pay period" },
    { accessorKey: "employee", header: "Employee" },
    { accessorKey: "amount_cents", header: "Amount", meta: { format: { kind: "cents" } } },
    { accessorKey: "reason", header: "Reason" },
  ];

  const periodSelectOptions = periodOptions.map((o) => ({
    value: o.period_start,
    label: `${formatDate(o.period_start)} – ${formatDate(o.period_end)} · ${
      o.is_current ? "Current · " : ""
    }${
      o.unpaid ? (o.submitted ? "Submitted" : "Unpaid") : "Paid (ADP)"
    }`,
  }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Payroll & People"
        subtitle={`Wages, tips, bonuses, and tip exemptions · ${storeDisplayName(store)}`}
        right={
          <>
            {periodSelectOptions.length ? (
              <FilterSelect
                label="Period"
                param="period"
                value={selectedPeriodStart ?? periodSelectOptions[0].value}
                options={periodSelectOptions}
                basePath="/payroll"
                extraParams={laborTypeExtra}
              />
            ) : null}
            <FilterMultiSelect
              label="Labor type"
              param="labor_type"
              selected={laborTypes}
              options={[...LABOR_TYPE_OPTIONS]}
              basePath="/payroll"
              extraParams={{
                ...(selectedPeriodStart ? { period: selectedPeriodStart } : {}),
              }}
            />
          </>
        }
        actions={
          <>
            {FEATURES.adpPayrollDraft && can("adp-draft") && selectedPeriodStart && periodEnd ? (
              <PayrollDraftButton
                periodStart={selectedPeriodStart}
                periodEnd={periodEnd}
                unpaid={selectedUnpaid}
                isCurrent={Boolean(selectedOpt?.is_current)}
                submitted={selectedSubmitted}
                historicPayrollUrl={
                  selectedUnpaid && !selectedSubmitted
                    ? null
                    : adpPayrollDetailsUrl()
                }
                initialHasPreview={draftRun?.status === "ok"}
                initialStatus={
                  draftRun?.status === "running" ||
                  draftRun?.status === "ok" ||
                  draftRun?.status === "fail"
                    ? draftRun.status
                    : null
                }
              />
            ) : null}
            {periodEnd ? (
              <SyncAdpButton
                lastScrapedAt={hoursScrapedAt}
                targetDate={clockedHoursTargetDate({
                  todayIso: chicagoTodayIso(),
                  periodEnd,
                })}
              />
            ) : null}
            {FEATURES.writeTraining && can("tip-exemptions") ? <TrainingQuickAdd /> : null}
            {FEATURES.writeRecognition && can("recognition") ? (
              <RecognitionDrawer
                existing={recognitions.filter(r => r.pay_period === recognitionPayPeriod)}
                defaultPayPeriod={recognitionPayPeriod}
                employees={employees}
              />
            ) : null}
            {FEATURES.writePerks && can("perks") ? (
              <PerkDrawer
                defaultPayPeriod={recognitionPayPeriod}
                employees={employees}
              />
            ) : null}
            {FEATURES.writeAdvances && can("advances") ? (
              <AdvanceDrawer employees={employees} today={chicagoTodayIso()} />
            ) : null}
            <ManageAccess page="payroll" />
          </>
        }
      />

      {error ? (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}</p>
      ) : (
        <>
          {readiness ? (
            <PayrollReadinessCard readiness={readiness} punchesHref={punchesHref} />
          ) : (
            <PunchFixesNotInHoursNotice rows={fixesNotInHours} />
          )}
          {can("summary") ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                Pay period {periodLabel}
                {selectedOpt?.is_current ? " · Current" : ""}
                {selectedUnpaid
                  ? selectedSubmitted
                    ? " · Submitted (ADP)"
                    : " · Unpaid (ADP)"
                  : " · Paid (ADP)"}
                {editable ? " · tip exemptions editable" : ""}
              </p>
              <div
                className={
                  showSolo && showPremium
                    ? "grid grid-cols-2 gap-4 max-sm:gap-2.5 sm:grid-cols-3 lg:grid-cols-5"
                    : showSolo || showPremium
                    ? "grid grid-cols-2 gap-4 max-sm:gap-2.5 max-sm:[&>*:last-child:nth-child(odd)]:col-span-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-9"
                    : "grid grid-cols-2 gap-4 max-sm:gap-2.5 max-sm:[&>*:last-child:nth-child(odd)]:col-span-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7"
                }
              >
                <HeadlineStat
                  label="Total hours"
                  display={`${formatHours(totalHours)}h`}
                />
                <HeadlineStat
                  label="Wages"
                  display={formatDollars(wagesTotal ?? totalWages)}
                  hint={
                    wagesTotal != null && totalHours > 0
                      ? `${formatDollars(wagesTotal / totalHours)}/h blended`
                      : undefined
                  }
                />
                {showLines ? (
                  <HeadlineStat
                    label="Primary wages"
                    display={formatDollars(displayRows.reduce((s, p) => s + p.primary_wages, 0))}
                    hint="base rate + OT"
                  />
                ) : null}
                {showPremium ? (
                  <HeadlineStat
                    label="Premium wages"
                    display={formatDollars(premium.wages)}
                    hint={`${formatHours(premium.hours)}h · ${formatCents(premium.upliftCents)} over base · ${premium.labels.join(", ")}`}
                  />
                ) : null}
                {showSolo ? (
                  <>
                    <HeadlineStat
                      label="Solo wages"
                      display={formatDollars(solo.soloWages)}
                      hint={
                        soloGap.length
                          ? `stale — ${soloGap.length} ${
                              soloGap.length === 1 ? "day" : "days"
                            } of solo hours behind punches`
                          : solo.people
                            ? `${formatHours(solo.soloHours)}h · ${formatCents(
                                solo.premiumCents,
                              )} over base`
                            : "no eligible solo hours this period"
                      }
                      // Stale solo hours understate this, they do not blank it, so
                      // it has to warn rather than just read low — a low number
                      // looks like a quiet fortnight (2026-09-20: 12.24h vs 20.16h).
                      hintWarn={soloGap.length > 0}
                    />
                  </>
                ) : null}
                <HeadlineStat label="Tips" display={formatDollars(totalTips)} />
                <HeadlineStat
                  label="Review bonus"
                  display={formatDollars(totalBonus)}
                />
                <HeadlineStat
                  label="Recognition"
                  display={formatDollars(totalRecognition)}
                />
                <HeadlineStat label="Perks" display={formatDollars(totalPerks)} />
                <HeadlineStat
                  label="Total pay"
                  display={formatDollars(totalPay)}
                />
              </div>
              <InfoNote summary="How these totals compare to ADP">
                {showPreviewHints
                  ? "Against last ADP Preview: Hours → Total hours, Total pay → Gross (wages + tips + bonus + perks). Total hours includes OT and solo hours — the OT and solo columns are slices of it, not extras to add. ADP's Enter-payroll Regular Hours column excludes OT, so it reads lower than Total hours by the OT figure. Preview URLs are not shown — they are session hashes. People and hours are 1:1 with Enter payroll. Open-biweek hours run through yesterday CT (not today). Zero-hour rows are people ADP still lists this run with no punches in that window. Wages is hours × rate only (blended across rate lines when solo hours exist). Taxes, Net pay, and Cash required are ADP-only."
                  : awaitingEarnings
                    ? "Submitted in ADP. Earnings & Hours is not in BigQuery yet, so there is nothing to compare — Hours / Wages / Total pay are our estimate only. Wage vs ADP appears once that scrape lands."
                    : "People and hours are 1:1 with Enter payroll. Total hours includes OT and solo hours — the OT and solo columns are slices of it, not extras to add. Open-biweek hours run through yesterday CT (not today). Zero-hour rows are people ADP still lists this run with no punches in that window. Wages is hours × rate only (blended across rate lines when solo hours exist). Taxes, Net pay, and Cash required are ADP-only."}
              </InfoNote>
            </div>
          ) : null}

          {can("per-employee") ? (
            <div className="flex flex-col gap-2">
              <h2 className="text-sm font-semibold text-foreground">
                Per-employee, per-period
              </h2>
              <DataTable
                columns={periodColumns}
                data={tableRows}
                pinLeft={["employee"]}
              />
              <p className="text-xs text-muted-foreground">
                {showPreviewHints
                  ? "Wage vs ADP / Bonus vs ADP appear after Earnings & Hours lands for a paid period."
                  : awaitingEarnings
                    ? "No Earnings & Hours rows yet — ADP paycheck diffs are hidden until that scrape, not shown as Not on ADP."
                    : "Wage vs ADP and Bonus vs ADP compare our estimate to Earnings & Hours. $0.00 = match. “Not on ADP” means they punched here but had no paycheck line that period (not a rate bug)."}
              </p>
              {periodAdvances.size ? (
                <p className="text-xs text-muted-foreground">
                  Advance (deducted) is a wage advance coming out of this check through
                  ADP&apos;s Advance deduction. It is taken after gross, so Est. total still
                  matches the ADP Preview gross; After advance is Est. total less the
                  advance (ADP carries any part the check can&apos;t cover to the next one).
                </p>
              ) : null}
              {showSolo ? (
                <p className="text-xs text-muted-foreground">
                  Solo hrs are hours worked as the only person <em>in the shop</em> (a
                  manager on the clock counts, but a shift worked remote does not, and
                  runs under the minimum block do not), shown only for employees at
                  the eligible base rate on or after the effective date. Solo wages are those hours at the solo rate — the
                  whole rate-2 line, not the uplift — and Primary wages are everything
                  else at base rate, including overtime. The two add up to Est. wages,
                  so Est. wages is a blended-rate figure whenever solo hours exist.
                  Each is keyed into ADP as its own rate line per employee — see
                  RUNBOOK § Solo-shift premium.
                </p>
              ) : null}
              {showRemote ? (
                <p className="text-xs text-muted-foreground">
                  Remote hrs are shifts worked away from the shop
                  ({formatHours(solo.remoteHours)}h this period). They are a slice of
                  Total hours and paid normally — they simply are not floor coverage,
                  so they never earn solo and they do not stop a coworker from being
                  solo. A shift is remote only if annotated in{" "}
                  <code className="font-mono">solo_shift_remote_days</code>; anything
                  unannotated counts as on the floor.
                </p>
              ) : null}
              {soloGap.length ? (
                <p className="text-xs text-amber-600 dark:text-amber-500">
                  Solo hours are behind the punch data for{" "}
                  {soloGap.includes("unknown")
                    ? "an unknown number of days"
                    : `${soloGap.join(", ")}`}
                  , so the premium above is understated. Re-run{" "}
                  <code className="font-mono">materialize_model_bq</code> before
                  keying rate-2 into ADP.
                </p>
              ) : null}
              {showSolo ? (
                <p className="text-xs text-amber-600 dark:text-amber-500">
                  Opening the ADP draft re-imports timecards — <span className="font-medium">
                  even if you choose “Skip import”</span> — which restores every base
                  row to its full total while leaving the solo rate-2 lines in place,
                  overstating the draft by the solo hours above. Review the numbers
                  here, then in ADP reduce each eligible base row by that person’s
                  solo hours before Approve. Compare against the Preview gross, not
                  the grid’s Totals cell: that column excludes OT.
                </p>
              ) : null}
            </div>
          ) : null}

          {can("tip-exemptions") && (FEATURES.writeTipExemptions || shifts.length || exemptions.length) ? (
            <TipExemptionsEditor
              shifts={shifts}
              exemptions={exemptions}
              employees={employees}
              editable={editable}
              periodLabel={periodLabel}
              refreshRunning={refreshRunning}
            />
          ) : null}

          {can("premium-pay") && (FEATURES.writePremiumPay || premiumRules.length) ? (
            <div className="flex flex-col gap-2" data-testid="premium-pay">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">Premium pay</h2>
                {FEATURES.writePremiumPay ? (
                  <PremiumPayDrawer today={chicagoTodayIso()} storeName={storeDisplayName(store)} />
                ) : null}
              </div>
              <PremiumPayTable
                rules={premiumRules}
                today={chicagoTodayIso()}
                canEdit={FEATURES.writePremiumPay}
                storeName={storeDisplayName(store)}
              />
              <p className="text-xs text-muted-foreground">
                Everyone who works a rule&apos;s dates is paid at least its rate for those
                hours. Anyone already paid more keeps their rate, and the
                solo rate does not stack on top. The next ADP draft keys the hours as their own
                rate line. Changing a past date recalculates that pay; dates in a
                paid pay period can&apos;t be changed.
              </p>
            </div>
          ) : null}

          {can("advances") && (FEATURES.writeAdvances || advances.length) ? (
            <div className="flex flex-col gap-2" data-testid="wage-advances">
              <h2 className="text-sm font-semibold text-foreground">Wage advances</h2>
              <AdvancesTable
                rows={advances}
                employees={employees}
                today={chicagoTodayIso()}
                canEdit={FEATURES.writeAdvances}
              />
              <p className="text-xs text-muted-foreground">
                Paid outside ADP and recovered through each person&apos;s ADP Advance
                deduction: the next draft sets it to their total, it comes out of their
                next paycheck, and ADP stops once it is repaid.
              </p>
            </div>
          ) : null}

          {can("review-bonuses") ? (
            <div>
              <h2 className="mb-2 text-sm font-semibold text-foreground">
                Google review bonuses — last 30 days
              </h2>
              <DataTable columns={reviewColumns} data={reviews} />
            </div>
          ) : null}

          {can("recognition") ? (
            <div className="flex flex-col gap-2">
              <h2 className="text-sm font-semibold text-foreground">
                Recognition bonuses — last 6 periods with bonuses
              </h2>
              <DataTable columns={recognitionColumns} data={recognitions} />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
