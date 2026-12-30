"use client";

import { ShiftPersonPicker } from "@/components/labor/ShiftPersonPicker";
import { StaffTagBadge, TRAINING_TEXT_CLASS } from "@/components/labor/StaffTag";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { LABOR_CHART_COLORS } from "@/lib/charts/palette";
import { shiftCalendarDate } from "@/lib/filters/range";
import { formatClockMin } from "@/lib/labor/coverage-model";
import { capLabel, type WeekCap } from "@/lib/labor/demand-trend";
import type { HoursBreakdown } from "@/lib/labor/draft-breakdown";
import type { CapCut, CapSummary, CutPerson, SoftMiss } from "@/lib/labor/hard-cap";
import { DAY_NAMES, daysLabel, type DayRule } from "@/lib/labor/schedule-inputs";
import { isoWeekdayMon0 } from "@/lib/labor/staffing-need";
import type { Availability, DraftShift } from "@/lib/labor/shift-draft";
import { cn } from "@/lib/utils";

export const DRAFT_COLOR = LABOR_CHART_COLORS.draftShift;
const OPEN_COLOR = LABOR_CHART_COLORS.openShift;

const KIND_LABEL = { open: "Open", mid: "Mid", close: "Close" } as const;

function weekLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const capWord = (cap?: WeekCap | null) => (cap?.kind === "goal" ? "goal" : "cap");

const fmtH = (h: number) => `${h < 0 ? "−" : ""}${Math.abs(h).toFixed(1)}h`;

/** Where the week's hours come from, largest lever first after what's already in ADP. */
function HoursBreakdownList({
  breakdown: b,
  dayRules,
  cap,
  cutsAbove = false,
}: {
  breakdown: HoursBreakdown;
  dayRules: DayRule[];
  cap?: WeekCap | null;
  /** Suggested cuts are shown above, so point there instead of at the rules. */
  cutsAbove?: boolean;
}) {
  const word = capWord(cap);
  const rules = dayRules
    .map((r, i) => ({ r, i, hours: b.rules.find((x) => x.id === r.id)?.hours ?? 0 }))
    .filter((x) => Math.abs(x.hours) >= 0.25);
  const lines: { key: string; label: string; hint?: string; hours: number }[] = [
    { key: "existing", label: "Already in ADP", hint: "clocked or scheduled", hours: b.existing },
    { key: "floor", label: "Minimum on the floor", hint: "Staffing basics", hours: b.floor },
    ...rules.map(({ r, i, hours }) => ({
      key: r.id,
      label: `Day rule ${i + 1} · ${daysLabel(r.days)} ${formatClockMin(r.fromMin)}–${formatClockMin(r.toMin)} · ${r.people} ${r.people === 1 ? "person" : "people"}`,
      hint: hours < 0 ? "lowers need" : undefined,
      hours,
    })),
    {
      key: "shape",
      label: "Shift length & handovers",
      hint: "shortest shift, shift times, overlap",
      hours: b.shape,
    },
    { key: "peak", label: "Busy-order shifts", hint: `only while under the ${word}`, hours: b.peak },
    ...(b.training >= 0.25
      ? [
          {
            key: "training",
            label: "New-hire training",
            hint: b.trainingExtra ? `on top of the ${word}, beside experienced staff` : b.trainingCover < 0 ? "beside experienced staff, counts toward need" : "on top of need, beside experienced staff",
            hours: b.training,
          },
        ]
      : []),
    ...(b.trainingCover <= -0.25
      ? [{ key: "trainingCover", label: "Covered by new hires", hint: "need shifts shortened beside training", hours: b.trainingCover }]
      : []),
  ];
  const total = lines.reduce((a, l) => a + l.hours, 0) - (b.trainingExtra ? b.training : 0);
  const max = Math.max(...lines.map((l) => Math.abs(l.hours)), 1);
  const over = cap ? total - cap.hours : 0;
  return (
    <div
      data-testid="hours-breakdown"
      className="flex max-w-2xl flex-col gap-2.5 rounded-md border bg-background/60 px-4 py-3"
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium text-foreground">Where the week&apos;s hours come from</span>
        <span className="text-sm tabular-nums">
          <span className={cn("font-semibold", over > 0.5 ? "text-rose-600 dark:text-rose-400" : "text-foreground")}>
            {total.toFixed(0)}h
          </span>
          {cap ? <span className="text-muted-foreground"> of {capLabel(cap)}</span> : null}
          {b.trainingExtra && b.training >= 0.25 ? <span className="text-muted-foreground"> + {fmtH(b.training)} training</span> : null}
        </span>
      </div>
      <ul className="flex flex-col gap-2">
        {lines.map((l) => (
          <li key={l.key} className="grid grid-cols-[minmax(0,1fr)_140px_56px] items-center gap-3 text-sm">
            <span className="min-w-0" title={l.label}>
              <span className="block truncate text-foreground">{l.label}</span>
              {l.hint ? <span className="block truncate text-xs text-muted-foreground">{l.hint}</span> : null}
            </span>
            <span className="h-2.5 overflow-hidden rounded-full bg-muted">
              <span
                className="block h-full rounded-full"
                style={{
                  width: `${(Math.abs(l.hours) / max) * 100}%`,
                  backgroundColor: l.key === "existing" ? "var(--muted-foreground)" : DRAFT_COLOR,
                  opacity: l.hours < 0 ? 0.4 : 1,
                }}
              />
            </span>
            <span
              className={cn(
                "text-right font-medium tabular-nums",
                Math.abs(l.hours) < 0.05 ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {fmtH(l.hours)}
            </span>
          </li>
        ))}
      </ul>
      {over > 0.5 ? (
        <p className="border-t pt-2 text-xs text-muted-foreground">
          <span className="font-medium text-rose-600 dark:text-rose-400">{over.toFixed(0)}h over the {word}.</span>{" "}
          {cutsAbove
            ? "ADP already has these shifts — the suggested cuts above bring the week down."
            : "Loosen the biggest lines in Scheduling rules above — the draft and this list update as you edit, before you save."}
        </p>
      ) : null}
    </div>
  );
}

/** What the labor cap did to the week (Issue #596). */
export type CappedWeek = {
  summary: CapSummary;
  misses: SoftMiss[];
  cuts: CapCut[];
  cutPeople: CutPerson[];
  cutLeftHours: number;
};

const MISS_TEXT: Record<SoftMiss["rule"], (m: SoftMiss) => string> = {
  target: (m) => `${m.got.toFixed(1)}h of ${m.want}h target`,
  min_week_hours: (m) => `${m.got.toFixed(1)}h of at least ${m.want}h`,
  min_shifts: (m) => `${m.got} of at least ${m.want} shifts`,
};

const dayName = (iso: string) => DAY_NAMES[isoWeekdayMon0(iso)];
const span = (s: number, e: number) => `${formatClockMin(s)}–${formatClockMin(e)}`;

/** Cap status line, person rules the cap left unmet, and cuts for a week ADP already has over the cap. */
function CapDetails({
  capped,
  peakLeftHours,
  rulesLeftHours,
  stagedCuts,
  onStageCuts,
}: {
  capped: CappedWeek;
  peakLeftHours: number;
  rulesLeftHours: number;
  stagedCuts: number;
  onStageCuts?: () => void;
}) {
  const { summary: c, misses, cuts, cutPeople, cutLeftHours } = capped;
  const cutsBy = new Map<string, CapCut[]>();
  for (const x of cuts) cutsBy.set(x.employee, [...(cutsBy.get(x.employee) ?? []), x]);
  const saved = cuts.reduce((a, x) => a + x.savedHours, 0);
  const left = rulesLeftHours + peakLeftHours;
  return (
    <div data-testid="cap-details" className="flex min-w-0 flex-col gap-2 text-xs">
      {c.overCap ? (
        <p className="text-rose-600 dark:text-rose-400">
          <span className="font-medium">Over cap:</span> the minimum on the floor needs {c.coverageHours.toFixed(0)}h vs the{" "}
          {c.capHours.toFixed(0)}h cap — drafted anyway, nothing else added.
        </p>
      ) : left > 0.25 ? (
        <p className="text-muted-foreground">
          Cap reached — {rulesLeftHours > 0.25 ? `${rulesLeftHours.toFixed(1)}h of day & solo rules` : ""}
          {rulesLeftHours > 0.25 && peakLeftHours > 0.25 ? " and " : ""}
          {peakLeftHours > 0.25 ? `${peakLeftHours.toFixed(1)}h of busy-hour demand` : ""} left uncovered.
        </p>
      ) : c.unusedHours >= 0.5 ? (
        <p className="text-muted-foreground">
          <span className="font-medium text-foreground tabular-nums">{c.unusedHours.toFixed(1)}h</span> of the cap unused —
          everything needed is covered.
        </p>
      ) : null}
      {misses.length ? (
        <p className="text-muted-foreground">
          <span className="font-medium text-amber-700 dark:text-amber-400">Person rules not met:</span>{" "}
          {misses.map((m, i) => (
            <span key={`${m.employee}-${m.rule}`}>
              {i ? " · " : ""}
              <span className="text-foreground">{m.employee}</span> {MISS_TEXT[m.rule](m)}
            </span>
          ))}
        </p>
      ) : null}
      {cuts.length ? (
        <div data-testid="cap-cuts" className="flex min-w-0 flex-col gap-2 rounded-md border bg-background/60 px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-foreground">
              <span className="font-medium">Suggested cuts</span>{" "}
              <span className="text-muted-foreground">
                — ADP has {(c.usedHours - c.capHours).toFixed(1)}h over the cap; these save {saved.toFixed(1)}h
                {cutLeftHours > 0.25 ? `, still ${cutLeftHours.toFixed(1)}h over without dropping below the minimum` : ""}.
              </span>
            </p>
            {onStageCuts ? (
              <Button size="sm" variant="outline" className="h-7" onClick={onStageCuts} disabled={stagedCuts >= cuts.length}>
                {stagedCuts >= cuts.length ? "Cuts in changes" : `Add ${cuts.length - stagedCuts} cuts to changes`}
              </Button>
            ) : null}
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="h-8">Who</TableHead>
                  <TableHead className="hidden h-8 text-right sm:table-cell">Week</TableHead>
                  <TableHead className="h-8">Shifts</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {cutPeople.map((p) => (
                  <TableRow key={p.employee}>
                    <TableCell className="py-1.5 align-top whitespace-normal">
                      <span className="font-medium">{p.employee}</span>
                      <span className="block text-muted-foreground tabular-nums whitespace-nowrap sm:hidden">
                        {p.before.toFixed(1)} → {p.after.toFixed(1)}h
                      </span>
                      <span className="block text-muted-foreground whitespace-nowrap sm:hidden">target {p.target}h</span>
                    </TableCell>
                    <TableCell className="hidden py-1.5 text-right align-top tabular-nums whitespace-nowrap sm:table-cell">
                      {p.before.toFixed(1)} → {p.after.toFixed(1)}h
                      <span className="block text-muted-foreground">target {p.target}h</span>
                    </TableCell>
                    <TableCell className="py-1.5 whitespace-normal">
                      <span className="flex flex-col gap-0.5 tabular-nums">
                        {cutsBy.get(p.employee)!.map((x) => (
                          <span key={`${x.date}-${x.startMin}`} className="flex flex-wrap gap-x-1 [&>span]:whitespace-nowrap">
                            <span>
                              {dayName(x.date)} {span(x.startMin, x.endMin)}
                            </span>
                            <span>
                              →{" "}
                              {x.to ? span(x.to.startMin, x.to.endMin) : <span className="text-rose-600 dark:text-rose-400">delete</span>}
                            </span>
                            <span className="text-muted-foreground">−{x.savedHours.toFixed(1)}h</span>
                          </span>
                        ))}
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="text-muted-foreground">
            Trims the quietest half-hours first, from whoever is furthest over their target. Nothing changes in ADP until you
            apply the changes.
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function ShiftDraftSummary({
  dayLabel,
  shifts,
  roster,
  weekStart,
  existingHours,
  trainingExtraHours = 0,
  draftHours,
  draftCount,
  peakLeftHours,
  breakdown,
  dayRules,
  cap,
  locked = false,
  pickCount = 0,
  droppedPicks = 0,
  onPick,
  onResetPicks,
  capped = null,
  rulesLeftHours = 0,
  stagedCuts = 0,
  onStageCuts,
}: {
  /** Labor cap set: coverage, unused budget, unmet person rules and cuts for the week. */
  capped?: CappedWeek | null;
  /** Day & solo rule person-hours the labor cap left uncovered. */
  rulesLeftHours?: number;
  stagedCuts?: number;
  onStageCuts?: () => void;
  dayLabel: string;
  /** This week's operator picks that the draft applied / skipped (person no longer fits). */
  pickCount?: number;
  droppedPicks?: number;
  /** Choose who takes a shift (null = leave open, undefined = back to the suggestion). */
  onPick?: (slot: string, employee: string | null | undefined) => void;
  onResetPicks?: () => void;
  /** The week was saved to ADP: these are the saved shifts, not a fresh draft. */
  locked?: boolean;
  shifts: DraftShift[];
  roster: Availability[];
  weekStart: string;
  existingHours: number;
  /** New hires' training hours that sit on top of the cap (part of the scheduled and draft hours). */
  trainingExtraHours?: number;
  draftHours: number;
  draftCount: number;
  /** Order-driven person-hours left uncovered once the goal is spent. */
  peakLeftHours: number;
  breakdown?: HoursBreakdown;
  dayRules?: DayRule[];
  /** Ceiling on drafted hours: labor % of forecast sales, else the weekly hours goal. */
  cap?: WeekCap | null;
}) {
  const total = existingHours + draftHours - trainingExtraHours;
  const over = cap != null && total > cap.hours;
  const word = capWord(cap);
  const byName = new Map(roster.map((a) => [a.employee, a]));
  // The coverage chart already draws every shift ADP has; list only what needs a pick or ADP fix.
  // An ADP open shift nobody can take stays in the open-shift list above, with its reasons.
  const rows = shifts.filter((s) => (!s.inAdp || s.adpOpen) && !(s.fillsOpen && !s.employee));

  const weekLine = (
    <>
      Week of {weekLabel(weekStart)}: {existingHours.toFixed(0)}h scheduled
      {draftCount ? ` + ${draftHours.toFixed(1)}h draft (${draftCount} shifts)` : ""} ={" "}
      <span className={cn("font-medium tabular-nums", over ? "text-rose-600 dark:text-rose-400" : "text-foreground")}>
        {total.toFixed(0)}h
      </span>
      {cap ? ` of ${capLabel(cap)}` : ""}
      {trainingExtraHours >= 0.25 ? ` + ${fmtH(trainingExtraHours)} training on top` : ""}
    </>
  );
  if (!rows.length && !breakdown && !over && !(peakLeftHours > 0) && !pickCount && !droppedPicks && !capped?.cuts.length) {
    return (
      <p data-testid="shift-draft" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {locked ? (
          <Badge variant="outline" className="h-4 px-1.5 text-[11px] font-normal">
            Locked — saved to ADP
          </Badge>
        ) : null}
        <span>{weekLine}</span>
      </p>
    );
  }

  return (
    <div
      data-testid="shift-draft"
      className="flex flex-col gap-3 rounded-lg border px-3 py-3"
      style={{ borderColor: `${DRAFT_COLOR}55`, backgroundColor: `${DRAFT_COLOR}0d` }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <h4 className="text-sm font-medium text-foreground">
              {locked ? "Saved shifts" : "Draft open shifts"} — {dayLabel}
            </h4>
            <Badge variant="outline" className="h-4 px-1.5 text-[11px] font-normal">
              {locked ? "Locked — saved to ADP" : "Works around ADP unavailability"}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{weekLine}</p>
          {capped ? (
            <CapDetails
              capped={capped}
              peakLeftHours={peakLeftHours}
              rulesLeftHours={rulesLeftHours}
              stagedCuts={stagedCuts}
              onStageCuts={onStageCuts}
            />
          ) : over ? (
            <p className="text-xs text-rose-600 dark:text-rose-400">
              Over the {word}: the staffing minimum{dayRules?.length ? " and your day rules need" : " needs"} these shifts, so no
              peak-order shifts were added
              {peakLeftHours > 0 ? ` (${peakLeftHours.toFixed(1)}h of peak demand uncovered)` : ""}.
            </p>
          ) : peakLeftHours > 0 ? (
            <p className="text-xs text-muted-foreground">
              {word === "goal" ? "Goal" : "Cap"} reached — {peakLeftHours.toFixed(1)}h of peak-order demand left uncovered. Raise
              {word === "goal" ? " the weekly hours goal" : " the labor cap in Scheduling rules"} to draft more.
            </p>
          ) : null}
          {!locked && (pickCount > 0 || droppedPicks > 0) ? (
            <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
              {pickCount > 0 ? (
                <span>
                  <span className="font-medium" style={{ color: DRAFT_COLOR }}>
                    {pickCount} {pickCount === 1 ? "pick" : "picks"}
                  </span>{" "}
                  this week — the rest of the draft fits around {pickCount === 1 ? "it" : "them"}.
                </span>
              ) : null}
              {droppedPicks > 0 ? (
                <span className="text-amber-700 dark:text-amber-400">
                  {droppedPicks} {droppedPicks === 1 ? "pick no longer fits" : "picks no longer fit"} and{" "}
                  {droppedPicks === 1 ? "was" : "were"} skipped.
                </span>
              ) : null}
              {onResetPicks ? (
                <Button variant="link" size="xs" className="h-6 px-0 text-xs" onClick={onResetPicks}>
                  Reset all
                </Button>
              ) : null}
            </p>
          ) : null}
        </div>
      </div>

      {breakdown ? (
        <HoursBreakdownList breakdown={breakdown} dayRules={dayRules ?? []} cap={cap} cutsAbove={!!capped?.cuts.length} />
      ) : null}

      {rows.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="h-8">Shift</TableHead>
              <TableHead className="hidden h-8 sm:table-cell">Time</TableHead>
              <TableHead className="hidden h-8 text-right sm:table-cell">Hours</TableHead>
              <TableHead className="h-8">Who</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((s, i) => {
              const a = s.employee ? byName.get(s.employee) : undefined;
              const choosable =
                !locked && onPick && s.slot && !s.inAdp && !s.adpOpen && (s.options?.length ?? 0) > 1;
              return (
                <TableRow key={`${s.kind}-${s.startMin}-${i}`}>
                  <TableCell className="py-1.5">
                    <span className="flex flex-wrap items-center gap-1">
                      <Badge variant="secondary" className="h-5 px-1.5 text-[11px] font-normal">
                        {KIND_LABEL[s.kind]}
                      </Badge>
                      {s.adpOpen ? (
                        <Badge
                          variant="outline"
                          className="h-4 px-1.5 text-[11px] font-normal"
                          style={{ borderColor: OPEN_COLOR, color: OPEN_COLOR }}
                          title="Saved for this person, but ADP now shows it unassigned (for example, their unavailability was approved). Assign someone in ADP."
                        >
                          now an open shift in ADP
                        </Badge>
                      ) : null}
                    </span>
                    <span className="mt-1 block text-xs tabular-nums text-muted-foreground sm:hidden">
                      {formatClockMin(s.startMin)}–{formatClockMin(s.endMin)} · {s.hours.toFixed(1)}h
                    </span>
                  </TableCell>
                  <TableCell className="hidden py-1.5 tabular-nums sm:table-cell">
                    {formatClockMin(s.startMin)}–{formatClockMin(s.endMin)}
                  </TableCell>
                  <TableCell className="hidden py-1.5 text-right tabular-nums sm:table-cell">
                    {s.hours.toFixed(1)}
                  </TableCell>
                  <TableCell className="py-1.5 whitespace-normal">
                    {s.employee || choosable ? (
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        {choosable ? (
                          <ShiftPersonPicker shift={s} onPick={(employee) => onPick!(s.slot!, employee)} />
                        ) : (
                          <>
                            <span className="font-medium">{s.employee}</span>
                            <StaffTagBadge employee={s.employee!} />
                          </>
                        )}
                        {a?.firstMonthCap != null && (a.targetWeekHours ?? a.firstMonthCap) >= a.firstMonthCap ? (
                          <span className="text-xs text-muted-foreground">
                            first month · ≤{a.maxWeekHours}h/week
                            {a.firstMonthUntil ? ` through ${weekLabel(shiftCalendarDate(a.firstMonthUntil, "day", -1))}` : ""}
                          </span>
                        ) : a?.targetWeekHours != null ? (
                          <span className="text-xs text-muted-foreground">
                            target {a.targetWeekHours}h/week
                          </span>
                        ) : null}
                        {s.trimmed ? (
                          <span className="text-xs text-muted-foreground">shortened to availability</span>
                        ) : null}
                        {s.training ? (
                          <span className={cn("text-xs", TRAINING_TEXT_CLASS)}>
                            {s.countsTowardNeed ? "training · counts toward need" : "training · on top of need"}
                          </span>
                        ) : null}
                        {s.fillsOpen ? (
                          <Badge
                            variant="outline"
                            className="h-4 px-1.5 text-[11px] font-normal"
                            style={{ borderColor: OPEN_COLOR, color: OPEN_COLOR }}
                            title="Already an open shift in ADP — tick it under Open shifts in ADP above to write this person to ADP. Not included in Save to ADP."
                          >
                            fills ADP open shift
                          </Badge>
                        ) : null}
                      </span>
                    ) : (
                      <span className="flex flex-col gap-0.5">
                        <span className="text-muted-foreground">Unassigned — posts as an open shift</span>
                        {s.blocked?.map((b) => (
                          <span key={b.employee} className={cn("text-xs", TRAINING_TEXT_CLASS)}>
                            {b.employee} · {b.reason}
                          </span>
                        ))}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}
    </div>
  );
}
