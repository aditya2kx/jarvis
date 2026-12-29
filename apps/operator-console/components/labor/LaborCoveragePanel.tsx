"use client";

import { assignFixedWeek, extraTrainees, openSlots as openFixedSlots, resolveShiftSet, type FixedSlot } from "@/lib/labor/fixed-shifts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { LABOR_CHART_COLORS } from "@/lib/charts/palette";
import {
  axisBounds,
  buildOpenLanesForDate,
  buildPersonDaysForDate,
  coverageStripDates,
  dayChipSummary,
  filterScheduledForCoverage,
  formatClockMin,
  isOpenLane,
  occupancySeries,
  peopleActiveAt,
  defaultCoverageDay,
  segmentLeftPct,
  segmentWidthPct,
  snapMinute,
  type ActualShiftInput,
  type CoverageDayChip,
  type CoverageKind,
  type CoveragePersonDay,
  type OccupancyPoint,
  type OpenShiftInput,
  type ScheduledShiftInput,
} from "@/lib/labor/coverage-model";
import {
  isoWeekdayMon0,
  needSeries,
  onFloor,
  shortNarrative,
  shortPersonHours,
  shortWindows,
  floorSeries,
  type DemandCell,
  type SoloRule,
} from "@/lib/labor/staffing-need";
import { forecastWeek, scaleDemand, trendFactor, weekCap, type TrendDay } from "@/lib/labor/demand-trend";
import { addDay, emptyBreakdown, requiredByRule } from "@/lib/labor/draft-breakdown";
import { newShifts } from "@/lib/labor/day-strip";
import { DayStripTags } from "@/components/labor/DayStripTags";
import {
  adpRoster,
  availableCount,
  canWorkDay,
  draftDay,
  draftTrainingDay,
  fillClearedTrainees,
  fillOpenShift,
  isOpenShiftSlot,
  openShiftSlot,
  paidHours,
  shiftSpans,
  trimCoveredByTraining,
  type DraftPreference,
  type DraftShift,
  type DraftTraining,
  type MealRule,
} from "@/lib/labor/shift-draft";
import {
  isTraining,
  shiftKindOf,
  staffTags,
  trainingLeftOf,
  trainingProgress,
  trainsKind,
  type TrainingLeft,
} from "@/lib/labor/new-hire-training";
import { capFirstMonth, firstMonths, startDraftedMonths } from "@/lib/labor/first-month";
import {
  capCuts,
  capSummary,
  cutHoursByDayPerson,
  cutPieces,
  cutsToChanges,
  softMisses,
  withOrdersFromHistory,
  type CapCut,
  type CapSummary,
  type CutPerson,
  type SoftMiss,
  type SoloHistory,
} from "@/lib/labor/hard-cap";
import { StaffTagsContext, TRAINING_TEXT_CLASS, useStaffTag } from "@/components/labor/StaffTag";
import { savedPlan, type PushRow } from "@/lib/labor/schedule-push";
import { planShift } from "@/lib/labor/saved-plan-shift";
import {
  blocksOn,
  collapseWeekly,
  coversDate,
  dayRequestCount,
  hitsBlock,
  laneBlocks,
  scheduleConflicts,
  type LaneBlock,
  type ScheduledShift,
} from "@/lib/labor/unavailability";
import { hoursText } from "@/lib/labor/unavailability-format";
import type { ApplyBlock, StagedChange } from "@/lib/labor/availability-changes";
import {
  adpChangeKey,
  adpDrafts,
  clearChanges,
  adpShifts,
  pruneQueue,
  readStoredQueue,
  replanChanges,
  stageAdp,
  stagedShift as stagedShiftIn,
  suggestedChanges,
  unstageAdp,
  type AdpChange,
  type ShiftChange,
  type WeekShift,
} from "@/lib/labor/adp-changes";
import { parseShiftRangesJson } from "@/lib/labor/shift-ranges";
import { AdpChangesTray } from "@/components/labor/AdpChangesTray";
import type { UnavailabilityEventRow, UnavailabilityRow } from "@/lib/bq/queries";
import { EntrySheet, type SheetTarget } from "@/components/labor/availability/EntrySheet";
import {
  REQUEST_COLOR,
  UnavailabilityHistorySheet,
  UnavailabilityRequests,
} from "@/components/labor/availability/UnavailabilityRequests";
import {
  applyDayRules,
  DEFAULT_RULES,
  ruleUnavailability,
  rulesFromPatch,
  staffLimits,
  type DayRule,
  type RulesVersion,
  type ScheduleRules,
  hoursChangeOn,
  openHoursOn,
  staffedOn as staffedOnDate,
  type StaffingBasics,
  type StoreHours,
  type TrainingRules,
  dropInactiveStaff,
  pastLastDay,
  withOwnLimits,
} from "@/lib/labor/schedule-inputs";
import { payPeriodStartFor } from "@/lib/payroll/openPeriod";
import { AdpScheduleFinalize, type UpdateWeek } from "@/components/labor/AdpScheduleFinalize";
import { DRAFT_COLOR, ShiftDraftSummary } from "@/components/labor/ShiftDraftSummary";
import {
  OpenShiftDayList,
  type AssignSelection,
  type DayOpenShift,
} from "@/components/labor/OpenShiftAssign";
import { useSuggestedHours } from "@/components/labor/SuggestedHoursContext";
import type { OpenShift } from "@/lib/labor/open-shifts-insight";
import { ScheduleInputsPanel } from "@/components/labor/ScheduleInputsPanel";
import { Switch } from "@/components/ui/switch";
import { chicagoTodayIso, shiftCalendarDate, type DateWindow } from "@/lib/filters/range";
import { cn } from "@/lib/utils";

const PT = LABOR_CHART_COLORS.parttimeActual;
const FT = LABOR_CHART_COLORS.fulltimeActual;
const SCHED = LABOR_CHART_COLORS.parttimeScheduled;
const OPEN = LABOR_CHART_COLORS.openShift;
const OPEN_FILL = `${OPEN}2e`;
const NEED = LABOR_CHART_COLORS.goalLine;
const SHORT_TINT = "rgb(244 63 94 / 0.16)";
const CUT = LABOR_CHART_COLORS.cutShift;
const CUT_FILL = `repeating-linear-gradient(135deg, ${CUT}55 0 2px, transparent 2px 5px)`;
// Hatching means unavailable and nothing else; shifts are outlines with a flat tint.
const hatch = (rgb: string) => `repeating-linear-gradient(45deg, ${rgb}, ${rgb} 2px, transparent 2px, transparent 6px)`;
const OFF_HATCH = hatch("rgb(100 116 139 / 0.35)");
const REQUEST_HATCH = hatch(`${REQUEST_COLOR}73`);

type LaneOff = LaneBlock<UnavailabilityRow>;
const isRuleRow = (r: UnavailabilityRow) => r.row_key.startsWith("rule|");

/** Axis must span open hours so the need line isn't clipped on sparse days. */
function withOpenHours(b: { startMin: number; endMin: number }, w: [number, number] | null) {
  if (!w) return b;
  return {
    startMin: Math.min(b.startMin, Math.floor(w[0] / 60) * 60),
    endMin: Math.max(b.endMin, Math.ceil(w[1] / 60) * 60),
  };
}

type NeedCtx = {
  staffing: StaffingBasics;
  hours: StoreHours | null;
  dayRules: DayRule[];
  deliveries: ReadonlySet<string>;
};

const windowOn = (ctx: Pick<NeedCtx, "staffing" | "hours">, iso: string) =>
  staffedOnDate(ctx.staffing, ctx.hours, iso);
const floorOf = (ctx: Pick<NeedCtx, "staffing" | "hours">, iso: string) => {
  const w = windowOn(ctx, iso);
  return w ? [{ fromMin: w[0], toMin: w[1], min: ctx.staffing.minPeople }] : [];
};
const soloOf = (s: StaffingBasics): SoloRule | null =>
  s.soloMaxOrders == null ? null : { maxOrders: s.soloMaxOrders, minMin: s.soloMinMin };

function dayCoverage(
  iso: string,
  people: CoveragePersonDay[],
  demand: DemandCell[] | undefined,
  ctx: NeedCtx,
) {
  const base = axisBounds(people);
  const bounds = demand?.length ? withOpenHours(base, windowOn(ctx, iso)) : base;
  const points = occupancySeries(people, bounds.startMin, bounds.endMin, 15);
  const need = demand?.length
    ? applyDayRules(
        iso,
        points.map((p) => p.min),
        needSeries(iso, points, demand, ctx.staffing.ordersPerPerson, floorOf(ctx, iso), soloOf(ctx.staffing)),
        ctx.dayRules,
        ctx.deliveries,
      )
    : null;
  return { bounds, points, need };
}

/** Person-day hours, clocked when punched, else scheduled. */
function personDayHours(p: CoveragePersonDay): number {
  const actual = p.segments.filter((s) => s.kind === "actual");
  return (actual.length ? actual : p.segments).reduce((a, s) => a + s.hours, 0);
}


/** Drafted headcount toward need — new hires' training shifts sit on top of it. */
function draftCountSeries(points: OccupancyPoint[], shifts: DraftShift[]): number[] {
  const added = newShifts(shifts).filter((s) => !s.training || s.countsTowardNeed);
  return points.map((p) => added.filter((s) => p.min >= s.startMin && p.min < s.endMin).length);
}

const GUTTER = "w-[7rem] sm:w-32";
const NO_OPEN: OpenShiftInput[] = [];
const NO_RULES_HISTORY: RulesVersion[] = [];
const NO_UNAVAILABILITY: UnavailabilityRow[] = [];
const NO_CLEARED: WeekShift[] = [];
const NO_BLOCKS: LaneOff[] = [];
const NO_PUSH_ROWS: PushRow[] = [];
const NO_TREND: TrendDay[] = [];

function chipLabel(iso: string): { weekday: string; monthDay: string } {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y!, m! - 1, d!);
  return {
    weekday: dt.toLocaleDateString("en-US", { weekday: "short" }),
    monthDay: dt.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
  };
}

function barColor(bucket: string, kind: CoverageKind): string {
  if (kind === "open") return OPEN;
  if (kind === "scheduled") return SCHED;
  return bucket === "fulltime" ? FT : PT;
}

function syncDayInUrl(day: string) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.set("day", day);
  window.history.replaceState(window.history.state, "", url.toString());
}

function DayStrip({
  chips,
  selected,
  onSelect,
  todayIso,
  shortHours,
  draftShifts,
  cutHours,
  requestCounts,
  clashCounts,
}: {
  chips: CoverageDayChip[];
  selected: string;
  onSelect: (day: string) => void;
  todayIso: string;
  shortHours?: Map<string, number>;
  draftShifts?: Map<string, DraftShift[]>;
  /** Hours the suggested cuts take off each day. */
  cutHours?: Map<string, number>;
  requestCounts?: Map<string, number>;
  clashCounts?: Map<string, number>;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);

  // Keep the active chip in view when selection / Period changes. Scroll the chip strip
  // only — scrollIntoView also scrolls the page, which jumped Labor to this panel on load.
  useEffect(() => {
    const strip = scrollerRef.current;
    const chip = selectedRef.current;
    if (!strip || !chip) return;
    strip.scrollTo({
      left: chip.offsetLeft - (strip.clientWidth - chip.offsetWidth) / 2,
      behavior: "smooth",
    });
  }, [selected, chips.length]);

  if (!chips.length) return null;

  return (
    <div className="relative">
      <div
        ref={scrollerRef}
        className={cn(
          "-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-2 pt-0.5",
          "scroll-smooth snap-x snap-mandatory",
          // Subtle edge fade so overflow reads as scrollable, not clipped.
          "[mask-image:linear-gradient(90deg,transparent,black_12px,black_calc(100%-12px),transparent)]",
          "sm:[mask-image:none]",
        )}
        role="listbox"
        aria-label="Coverage day"
      >
        {chips.map((chip) => {
          const active = chip.date === selected;
          const isToday = chip.date === todayIso;
          const label = chipLabel(chip.date);
          const suffix =
            chip.kind === "scheduled"
              ? "sched"
              : chip.kind === "empty"
                ? "—"
                : "people";
          return (
            <button
              key={chip.date}
              ref={active ? selectedRef : undefined}
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => onSelect(chip.date)}
              className={cn(
                "flex min-h-12 w-[4.5rem] shrink-0 snap-start flex-col items-center justify-center rounded-xl border px-2 py-1.5 text-center transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "border-primary bg-primary/10 text-foreground shadow-sm"
                  : "border-border/80 bg-card/80 text-muted-foreground hover:border-border hover:bg-muted/50 hover:text-foreground",
                isToday && !active && "ring-1 ring-inset ring-primary/30",
              )}
            >
              <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {label.weekday}
                {isToday ? (
                  <span className="text-primary"> · Today</span>
                ) : null}
              </span>
              <span className="text-sm font-semibold tabular-nums text-foreground">
                {label.monthDay}
              </span>
              <Badge
                variant={active ? "default" : "secondary"}
                className="mt-1 h-4 max-w-full truncate px-1.5 text-[11px] font-normal"
              >
                {chip.headcount} {suffix}
              </Badge>
              <DayStripTags open={chip.open} drafts={draftShifts?.get(chip.date) ?? []} shortHours={shortHours?.get(chip.date)} />
              {cutHours?.get(chip.date) ? (
                <span className="mt-0.5 text-[11px] font-medium tabular-nums" style={{ color: CUT }}>
                  −{Number(cutHours.get(chip.date)!.toFixed(1))}h cut
                </span>
              ) : null}
              {requestCounts?.get(chip.date) ? (
                <span className="mt-0.5 text-[11px] font-medium tabular-nums" style={{ color: REQUEST_COLOR }}>
                  {requestCounts.get(chip.date)} request{requestCounts.get(chip.date) === 1 ? "" : "s"}
                </span>
              ) : null}
              {clashCounts?.get(chip.date) ? (
                <span className="mt-0.5 text-[11px] font-medium tabular-nums text-destructive">
                  {clashCounts.get(chip.date)} clash{clashCounts.get(chip.date) === 1 ? "" : "es"}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {chips.length > 7 ? (
        <p className="px-1 text-xs text-muted-foreground">
          {chips.length} days in range · scroll for more
        </p>
      ) : null}
    </div>
  );
}

function CoverageRibbonBars({
  points,
  axisStart,
  axisEnd,
  need,
  draft,
  cut,
}: {
  points: OccupancyPoint[];
  axisStart: number;
  axisEnd: number;
  need: number[] | null;
  draft: number[] | null;
  /** Scheduled people the suggested cuts take off the floor, per point. */
  cut?: number[] | null;
}) {
  const maxH = Math.max(
    1,
    ...points.map((p, i) => Math.max(p.actual, p.scheduled) + p.open + (draft?.[i] ?? 0)),
    ...(need ?? []),
  );
  const span = axisEnd - axisStart;
  const bucketPct = (15 / span) * 100;
  // Thin stems (~30% of bucket, capped) so height reads clearly without a brick wall.
  const barPct = Math.min(0.55, Math.max(0.25, bucketPct * 0.28));

  return (
    <div className="relative h-14 w-full">
      {need
        ? points.map((p, i) => {
            const n = need[i] ?? 0;
            if (n <= 0) return null;
            const short = onFloor(p) + (draft?.[i] ?? 0) - (cut?.[i] ?? 0) < n;
            return (
              <div
                key={`need-${p.min}`}
                aria-hidden
                className="absolute bottom-0"
                style={{
                  left: `${((p.min - axisStart) / span) * 100}%`,
                  width: `${bucketPct}%`,
                  height: `${(n / maxH) * 100}%`,
                  borderTop: `1.5px solid ${NEED}`,
                  backgroundColor: short ? SHORT_TINT : undefined,
                }}
              />
            );
          })
        : null}
      {points.map((p, i) => {
        const bucketLeft = ((p.min - axisStart) / span) * 100;
        const left = bucketLeft + (bucketPct - barPct) / 2;
        const aH = (p.actual / maxH) * 100;
        const cutN = Math.min(p.scheduled, cut?.[i] ?? 0);
        const sH = ((p.scheduled - cutN) / maxH) * 100;
        const cH = (cutN / maxH) * 100;
        const oH = (p.open / maxH) * 100;
        const dH = ((draft?.[i] ?? 0) / maxH) * 100;
        return (
          <div
            key={p.min}
            className="absolute bottom-0 flex flex-col justify-end gap-px"
            style={{ left: `${left}%`, width: `${barPct}%`, height: "100%" }}
          >
            {dH > 0 ? (
              <div
                className="mx-auto w-full max-w-[2.5px] rounded-[1px]"
                style={{ height: `${dH}%`, backgroundColor: DRAFT_COLOR }}
              />
            ) : null}
            {cutN > 0 ? (
              <div
                className="mx-auto w-full max-w-[2.5px] rounded-[1px] border border-dashed"
                style={{ height: `${cH}%`, borderColor: CUT }}
              />
            ) : null}
            {p.open > 0 ? (
              <div
                className="mx-auto w-full max-w-[2.5px] rounded-[1px] border border-dashed"
                style={{ height: `${oH}%`, borderColor: OPEN, background: OPEN_FILL }}
              />
            ) : null}
            {p.scheduled - cutN > 0 ? (
              <div
                className="mx-auto w-full max-w-[2.5px] rounded-[1px] opacity-80"
                style={{
                  height: `${sH}%`,
                  background: `repeating-linear-gradient(
                    -45deg,
                    ${SCHED},
                    ${SCHED} 1px,
                    transparent 1px,
                    transparent 3px
                  )`,
                  border: `1px solid ${SCHED}`,
                }}
              />
            ) : null}
            {p.actual > 0 ? (
              <div
                className="mx-auto w-full max-w-[2.5px] rounded-[1px]"
                style={{
                  height: `${aH}%`,
                  backgroundColor: PT,
                  opacity: 0.9,
                }}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function AxisTicks({ axisStart, axisEnd }: { axisStart: number; axisEnd: number }) {
  const ticks: number[] = [];
  for (let t = axisStart; t <= axisEnd; t += 60) ticks.push(t);
  return (
    <div className="flex justify-between pt-1 text-[11px] text-muted-foreground">
      {ticks.map((t) => (
        <span key={t}>{formatClockMin(t)}</span>
      ))}
    </div>
  );
}

const outsideSpans = (spans: [number, number][] | undefined, g: { startMin: number; endMin: number }) =>
  !!spans && !spans.some(([s, e]) => s <= g.startMin && g.endMin <= e);

export function PersonLaneTrack({
  person,
  axisStart,
  axisSpan,
  blocks = NO_BLOCKS,
  flagClash = false,
  spans,
  cuts,
}: {
  person: CoveragePersonDay;
  axisStart: number;
  axisSpan: number;
  /** This person's unavailability on the day (ADP + scheduling rules). */
  blocks?: LaneOff[];
  /** Ring scheduled shifts that overlap a block (today and ahead). */
  flagClash?: boolean;
  /** Their shift windows on the day; a scheduled shift outside every one is ringed too. */
  spans?: [number, number][];
  /** Parts of their scheduled shifts the suggested cuts take off. */
  cuts?: { startMin: number; endMin: number }[];
}) {
  const end = axisStart + axisSpan;
  return (
    <div className="relative h-9 w-full shrink-0 overflow-hidden rounded-md bg-muted/40" data-lane={person.employee}>
      {blocks.map((b, i) => {
        const s = Math.max(b.fromMin, axisStart);
        const e = Math.min(b.toMin, end);
        if (e <= s) return null;
        const pending = b.row.status === "pending";
        const label = `${pending ? "Requested unavailable" : isRuleRow(b.row) ? "Unavailable (scheduling rule)" : "Unavailable"} · ${hoursText(b.row)}`;
        const width = ((e - s) / axisSpan) * 100;
        return (
          // Shading only: a tap falls through to the timeline tooltip like a shift; edits go via the name.
          <div
            key={`off-${b.row.row_key}-${i}`}
            role="img"
            data-off={pending ? "pending" : "approved"}
            aria-label={`${person.employee} · ${label}`}
            className="absolute inset-y-0 rounded-sm"
            style={{
              left: `${((s - axisStart) / axisSpan) * 100}%`,
              width: `${Math.max(width, 0.8)}%`,
              background: pending ? REQUEST_HATCH : OFF_HATCH,
            }}
          />
        );
      })}
      {person.segments.map((seg, i) => {
        const left = segmentLeftPct(seg, axisStart, axisSpan);
        const width = segmentWidthPct(seg, axisStart, axisSpan);
        const color = barColor(person.labor_bucket, seg.kind);
        const isSched = seg.kind === "scheduled";
        if (seg.kind === "open") {
          return (
            <div
              key={`open-${seg.startMin}-${i}`}
              className="absolute inset-y-1.5 flex items-center justify-center overflow-hidden rounded-sm border border-dashed text-[11px] font-semibold"
              style={{
                left: `${left}%`,
                width: `${Math.max(width, 0.8)}%`,
                borderColor: OPEN,
                color: OPEN,
                background: OPEN_FILL,
              }}
            >
              {width > 8 ? `${seg.hours}h` : null}
            </div>
          );
        }
        const clash =
          flagClash && (hitsBlock(seg.startMin, seg.endMin, blocks) || (isSched && outsideSpans(spans, seg)));
        return (
          <div
            key={`${seg.kind}-${seg.startMin}-${i}`}
            data-clash={clash || undefined}
            className={cn(
              "absolute flex items-center justify-center overflow-hidden rounded-sm text-[11px] font-medium text-white",
              isSched ? "top-[18px] h-3 border border-dashed opacity-90" : "top-1.5 h-3.5",
              clash && "ring-2 ring-destructive",
            )}
            style={{
              left: `${left}%`,
              width: `${Math.max(width, 0.8)}%`,
              backgroundColor: isSched ? `${color}33` : color,
              borderColor: isSched ? color : undefined,
            }}
          >
            {width > 8 ? `${seg.hours}h` : null}
          </div>
        );
      })}
      {(cuts ?? []).map((c) => (
        <div
          key={`cut-${c.startMin}`}
          data-cut
          role="img"
          aria-label={`${person.employee} · suggested cut ${formatClockMin(c.startMin)}–${formatClockMin(c.endMin)}`}
          className="absolute top-[16px] h-4 rounded-sm border border-dashed"
          style={{
            left: `${((c.startMin - axisStart) / axisSpan) * 100}%`,
            width: `${Math.max(((c.endMin - c.startMin) / axisSpan) * 100, 0.8)}%`,
            borderColor: CUT,
            background: CUT_FILL,
          }}
        />
      ))}
    </div>
  );
}

export function PersonName({
  name,
  italic,
  muted,
  color,
  onPerson,
}: {
  name: string;
  italic?: boolean;
  muted?: boolean;
  color?: string;
  onPerson?: (employee: string) => void;
}) {
  const cls = cn("block max-w-full truncate text-left text-sm font-medium", italic && "italic", muted && "text-muted-foreground");
  if (!onPerson) {
    return (
      <span className={cls} style={color ? { color } : undefined} title={name}>
        {name}
      </span>
    );
  }
  return (
    <button
      type="button"
      title={`${name}: shifts and unavailability`}
      onClick={() => onPerson(name)}
      className={cn(
        "flex max-w-full items-center gap-0.5 rounded-sm text-left text-sm font-medium hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        italic && "italic",
        muted && "text-muted-foreground",
      )}
    >
      <span className="truncate underline decoration-muted-foreground/50 decoration-dotted underline-offset-4">{name}</span>
      <ChevronRightIcon aria-hidden data-affordance="opens" className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
}

/** New hire still training: their progress, or a warning when ADP has them on without experienced staff. */
function TrainingLine({ employee, day }: { employee: string; day: string }) {
  const tag = useStaffTag(employee);
  if (tag?.kind !== "training") return null;
  if (tag.unsupervised.has(day)) {
    return (
      <span
        className="block truncate text-xs font-medium text-amber-700 dark:text-amber-400"
        title={`No experienced person on long enough with them on this ADP shift. ${tag.detail}`}
      >
        new hire · no experienced overlap
      </span>
    );
  }
  return (
    <span className={cn("block truncate text-xs", TRAINING_TEXT_CLASS)} title={tag.detail}>
      {tag.label.toLowerCase()}
    </span>
  );
}

function CoverageTimeline({
  people,
  points,
  axisStart,
  axisEnd,
  scheduled,
  activeDay,
  todayIso,
  need,
  draftShifts,
  cuts = [],
  off,
  spans,
  activeStaff,
  onPerson,
}: {
  people: CoveragePersonDay[];
  points: OccupancyPoint[];
  axisStart: number;
  axisEnd: number;
  scheduled: ScheduledShiftInput[];
  activeDay: string;
  todayIso: string;
  need: number[] | null;
  draftShifts: DraftShift[];
  /** Suggested cuts (hard labor cap) on this day's scheduled shifts. */
  cuts?: CapCut[];
  /** Unavailability per person on this day. */
  off: Map<string, LaneOff[]>;
  /** Shift windows on this day, for people with a shift-windows rule. */
  spans?: ReadonlyMap<string, [number, number][]>;
  /** Directory-active people; null when unknown. */
  activeStaff?: ReadonlySet<string> | null;
  /** Tap a name → that person's unavailability drawer. */
  onPerson?: (employee: string) => void;
}) {
  const draft = useMemo(
    () => (draftShifts.length ? draftCountSeries(points, draftShifts) : null),
    [points, draftShifts],
  );
  const cutsBy = useMemo(() => {
    const m = new Map<string, { startMin: number; endMin: number }[]>();
    for (const c of cuts) m.set(c.employee, [...(m.get(c.employee) ?? []), ...cutPieces(c)]);
    return m;
  }, [cuts]);
  const cutSeries = useMemo(
    () =>
      cuts.length
        ? points.map((p) => [...cutsBy.values()].flat().filter((c) => p.min >= c.startMin && p.min < c.endMin).length)
        : null,
    [points, cuts.length, cutsBy],
  );
  const trackRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ minute: number; pct: number } | null>(null);
  const span = axisEnd - axisStart;

  const rootRef = useRef<HTMLDivElement>(null);
  const onMove = useCallback(
    (e: React.PointerEvent) => {
      const el = trackRef.current;
      if (!el || !(span > 0)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct01 = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const minute = snapMinute(axisStart + pct01 * span, axisStart, 15);
      const pct = ((minute - axisStart) / span) * 100;
      setHover({ minute, pct });
    },
    [axisStart, span],
  );

  useEffect(() => {
    if (!hover) return;
    const away = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setHover(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [hover]);

  const active = hover ? peopleActiveAt(people, hover.minute) : [];
  const offAt = hover
    ? [...off.entries()].flatMap(([employee, blocks]) => {
        const b = blocks.find((x) => hover.minute >= x.fromMin && hover.minute < x.toMin);
        return b ? [{ employee, pending: b.row.status === "pending", when: hoursText(b.row) }] : [];
      })
    : [];
  const flagClash = activeDay >= todayIso;
  const [showOff, setShowOff] = useState(false);
  const onLane = new Set([
    ...people.filter((p) => !isOpenLane(p)).map((p) => p.employee),
    ...newShifts(draftShifts).flatMap((s) => (s.employee ? [s.employee] : [])),
  ]);
  const byName = (a: string, b: string) => a.localeCompare(b);
  const offOnly = [...off.keys()].filter((employee) => !onLane.has(employee)).sort(byName);
  // Free = Directory-active, no shift and no unavailability; only worth showing from today on.
  const free =
    flagClash && activeStaff
      ? [...activeStaff].filter((employee) => !onLane.has(employee) && !off.has(employee)).sort(byName)
      : [];
  const notOn = [...free, ...offOnly];
  const occ = hover
    ? (points.find((p) => p.min === hover.minute) ?? {
        actual: 0,
        scheduled: 0,
        open: 0,
        min: hover.minute,
      })
    : null;
  const shownCount = occ ? (occ.actual > 0 ? occ.actual : occ.scheduled) : 0;
  const openCount = occ?.open ?? 0;
  const hoverIdx = hover ? points.findIndex((p) => p.min === hover.minute) : -1;
  const neededCount = need && hoverIdx >= 0 ? (need[hoverIdx] ?? 0) : null;
  const draftAt = draft && hoverIdx >= 0 ? (draft[hoverIdx] ?? 0) : 0;
  const activeDraft = hover
    ? newShifts(draftShifts).filter((s) => hover.minute >= s.startMin && hover.minute < s.endMin)
    : [];
  const activeCuts = hover
    ? [...cutsBy].flatMap(([employee, pieces]) =>
        pieces.filter((c) => hover.minute >= c.startMin && hover.minute < c.endMin).map((c) => ({ employee, ...c })),
      )
    : [];

  const crosshair = hover ? (
    <div
      className="pointer-events-none absolute inset-y-0 z-10 w-px bg-foreground/60"
      style={{ left: `${hover.pct}%` }}
      aria-hidden
    />
  ) : null;

  const tooltip = hover ? (
    <div
      className="pointer-events-none absolute top-1 z-20 w-64 max-w-[min(16rem,100%)]"
      style={{
        left: `clamp(0px, calc(${hover.pct}% - 8rem), calc(100% - 16rem))`,
      }}
    >
      <div
        className="rounded-md border border-border px-2.5 py-2 text-xs shadow-md"
        style={{
          background: "var(--popover)",
          color: "var(--popover-foreground)",
        }}
      >
        <p className="mb-1.5 font-medium">
          {formatClockMin(hover.minute)} · {shownCount} on floor
          {openCount > 0 ? (
            <span style={{ color: OPEN }}> · {openCount} open</span>
          ) : null}
          {neededCount ? (
            <span
              className={cn(
                "font-normal",
                shownCount + openCount + draftAt < neededCount
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-muted-foreground",
              )}
            >
              {" "}
              · {neededCount} needed
            </span>
          ) : null}
          {draftAt ? (
            <span className="font-normal" style={{ color: DRAFT_COLOR }}>
              {" "}
              · +{draftAt} draft
            </span>
          ) : null}
          {activeCuts.length ? (
            <span className="font-normal" style={{ color: CUT }}>
              {" "}
              · −{activeCuts.length} cut
            </span>
          ) : null}
        </p>
        {activeCuts.length ? (
          <ul className="mb-1 flex flex-col gap-1">
            {activeCuts.map((c) => (
              <li key={`cut-${c.employee}-${c.startMin}`} className="flex items-start justify-between gap-3">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="mt-0.5 inline-block size-2.5 shrink-0 rounded-sm border border-dashed"
                    style={{ borderColor: CUT, background: CUT_FILL }}
                  />
                  <span className="truncate">{c.employee}</span>
                </span>
                <span className="shrink-0 tabular-nums" style={{ color: CUT }}>
                  cut {formatClockMin(c.startMin)}–{formatClockMin(c.endMin)}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {activeDraft.length ? (
          <ul className="mb-1 flex flex-col gap-1">
            {activeDraft.map((s, i) => (
              <li
                key={`draft-${s.startMin}-${i}`}
                className="flex items-start justify-between gap-3"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="mt-0.5 inline-block size-2.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: DRAFT_COLOR }}
                  />
                  <span className="truncate">{s.employee ?? "Open shift"}</span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {formatClockMin(s.startMin)}–{formatClockMin(s.endMin)} · {s.hours}h
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {active.length ? (
          <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
            {active.map((p) => (
              <li
                key={`${p.employee}-${p.kind}`}
                className="flex items-start justify-between gap-3"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      "mt-0.5 inline-block size-2.5 shrink-0 rounded-sm",
                      p.kind === "open" && "border border-dashed",
                    )}
                    style={
                      p.kind === "open"
                        ? { borderColor: OPEN, background: OPEN_FILL }
                        : {
                            backgroundColor: barColor(p.labor_bucket, p.kind),
                            opacity: p.kind === "scheduled" ? 0.7 : 1,
                          }
                    }
                  />
                  <span className={cn("truncate", p.kind === "open" && "italic")}>
                    {p.kind === "open" ? "Open (unassigned)" : p.employee}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {formatClockMin(p.startMin)}–{formatClockMin(p.endMin)}
                </span>
              </li>
            ))}
          </ul>
        ) : activeDraft.length ? null : (
          <p className="text-muted-foreground">Nobody on at this time.</p>
        )}
        {offAt.length ? (
          <ul
            className="mt-1.5 flex max-h-40 flex-col gap-1 overflow-y-auto border-t border-border pt-1.5"
            aria-label="Unavailable at this time"
          >
            <li className="text-[11px] font-medium text-muted-foreground">Unavailable · their hours that day</li>
            {offAt.map((o) => (
              <li key={o.employee} className="flex items-start justify-between gap-3">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="mt-0.5 inline-block size-2.5 shrink-0 rounded-sm"
                    style={{ background: o.pending ? REQUEST_HATCH : OFF_HATCH }}
                  />
                  <span className="truncate text-muted-foreground">{o.employee}</span>
                </span>
                <span
                  className={cn("shrink-0 tabular-nums", !o.pending && "text-muted-foreground")}
                  style={o.pending ? { color: REQUEST_COLOR } : undefined}
                >
                  {o.pending ? `Requested · ${o.when}` : o.when}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  ) : null;

  return (
    <div
      className="flex flex-col gap-3"
      ref={rootRef}
      // Pointer events, not mouse events: iOS Safari only sends emulated mouse events to elements it
      // deems clickable, so a tap on a lane never opened the tooltip. A tap pins it until a tap elsewhere.
      onPointerMove={(e) => e.pointerType === "mouse" && onMove(e)}
      onPointerDown={onMove}
      onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}
    >
      {/* Headcount ribbon — label | track */}
      <div className="flex items-end gap-2">
        <div
          className={cn(
            GUTTER,
            "shrink-0 pb-5 text-[11px] leading-none text-muted-foreground",
          )}
        >
          Headcount
        </div>
        <div ref={trackRef} className="relative min-w-0 flex-1 cursor-crosshair">
          <div className="rounded-md border border-border bg-muted/30 px-1 pt-2 pb-1">
            <CoverageRibbonBars
              points={points}
              axisStart={axisStart}
              axisEnd={axisEnd}
              need={need}
              draft={draft}
              cut={cutSeries}
            />
            <AxisTicks axisStart={axisStart} axisEnd={axisEnd} />
          </div>
          {crosshair}
          {tooltip}
        </div>
      </div>

      {/* One flex row per person — name + bar share the same row (can't overlap). */}
      <div className="relative flex flex-col gap-2">
        {people.length ? (
          people.map((p) => {
            const totalHrs = p.segments.reduce((sum, s) => sum + s.hours, 0);
            const open = isOpenLane(p);
            const cutHrs = open ? 0 : cuts.filter((c) => c.employee === p.employee).reduce((a, c) => a + c.savedHours, 0);
            const blocks = open ? NO_BLOCKS : (off.get(p.employee) ?? NO_BLOCKS);
            const clash =
              flagClash && p.segments.some((g) => g.kind !== "open" && hitsBlock(g.startMin, g.endMin, blocks));
            const outside =
              flagClash && !open && p.segments.some((g) => g.kind === "scheduled" && outsideSpans(spans?.get(p.employee), g));
            const departed = flagClash && !open && activeStaff != null && !activeStaff.has(p.employee);
            const takers = open
              ? draftShifts
                  .filter((s) => s.fillsOpen && p.segments.some((g) => g.startMin === s.startMin && g.endMin === s.endMin))
                  .flatMap((s) => (s.employee ? [s.employee] : []))
              : [];
            return (
              <div key={p.employee} className="flex items-center gap-2">
                <div className={cn(GUTTER, "shrink-0 truncate")}>
                  <PersonName name={p.employee} italic={open} color={open ? OPEN : undefined} onPerson={open ? undefined : onPerson} />
                  <span className="text-xs text-muted-foreground">
                    {totalHrs.toFixed(1)}h
                    {cutHrs > 0 ? (
                      <span style={{ color: CUT }}>
                        {" "}
                        → {(totalHrs - cutHrs).toFixed(1)}h
                      </span>
                    ) : null}
                    {open ? (activeDay < todayIso ? " · unfilled" : " · unassigned") : ""}
                    {clash ? <span className="font-medium text-destructive"> · clash</span> : null}
                    {outside ? <span className="font-medium text-destructive"> · outside shift windows</span> : null}
                  </span>
                  {departed ? (
                    <span className="block truncate text-xs font-medium text-destructive" title="Still on the ADP schedule, but not Active in the ADP Directory">
                      not active in ADP
                    </span>
                  ) : null}
                  {open ? null : <TrainingLine employee={p.employee} day={activeDay} />}
                  {takers.length ? (
                    <span
                      className="block truncate text-xs"
                      style={{ color: DRAFT_COLOR }}
                      title={`Suggested: ${takers.join(", ")}`}
                    >
                      suggest {takers.join(", ")}
                    </span>
                  ) : null}
                </div>
                <div className="relative min-w-0 flex-1 cursor-crosshair">
                  <PersonLaneTrack
                    person={p}
                    axisStart={axisStart}
                    axisSpan={span}
                    blocks={blocks}
                    flagClash={flagClash}
                    spans={spans?.get(p.employee)}
                    cuts={open ? undefined : cutsBy.get(p.employee)}
                  />
                </div>
              </div>
            );
          })
        ) : draftShifts.length ? null : (
          <p className="text-sm text-muted-foreground">
            No clocked ADP punches for this day
            {scheduled.some((s) => s.date.slice(0, 10) === activeDay)
              ? " — Team Schedule had no usable shift ranges to draw."
              : " — if the store was open, Timecard may not have included this date yet."}
          </p>
        )}
        {newShifts(draftShifts).map((s, i) => {
          const left = ((s.startMin - axisStart) / span) * 100;
          const width = ((s.endMin - s.startMin) / span) * 100;
          return (
            <div key={`draft-${s.startMin}-${i}`} className="flex items-center gap-2">
              <div className={cn(GUTTER, "shrink-0 truncate")}>
                <span
                  className={cn(
                    "block truncate text-sm font-medium",
                    !s.employee && "italic text-muted-foreground",
                  )}
                  title={s.employee ?? "Open shift"}
                >
                  {s.employee ?? "Open shift"}
                </span>
                <span className="text-xs" style={{ color: DRAFT_COLOR }}>
                  draft · {s.hours.toFixed(1)}h
                </span>
              </div>
              <div className="relative min-w-0 flex-1 cursor-crosshair">
                <div className="relative h-9 w-full overflow-hidden rounded-md bg-muted/40">
                  <div
                    className="absolute top-1.5 flex h-6 items-center justify-center overflow-hidden rounded-sm border border-dashed text-[11px] font-medium"
                    style={{
                      left: `${left}%`,
                      width: `${Math.max(width, 0.8)}%`,
                      borderColor: DRAFT_COLOR,
                      backgroundColor: `${DRAFT_COLOR}26`,
                      color: DRAFT_COLOR,
                    }}
                  >
                    {width > 14
                      ? `${s.kind === "open" ? "Open" : s.kind === "mid" ? "Mid" : "Close"} · ${formatClockMin(s.startMin)}–${formatClockMin(s.endMin)} · ${s.hours}h`
                      : `${s.hours}h`}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
        {notOn.length ? (
          <button
            type="button"
            aria-expanded={showOff}
            onClick={() => setShowOff((v) => !v)}
            className="flex w-fit items-center gap-1 rounded-sm pt-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRightIcon className={cn("size-3.5 transition-transform", showOff && "rotate-90")} />
            {notOn.length} not scheduled{free.length ? ` · ${free.length} free` : ""}
          </button>
        ) : null}
        {(showOff ? notOn : []).map((employee) => {
          const blocks = off.get(employee) ?? NO_BLOCKS;
          return (
            <div key={`off-${employee}`} className="flex items-center gap-2">
              <div className={cn(GUTTER, "shrink-0 truncate")}>
                <PersonName name={employee} muted={blocks.length > 0} onPerson={onPerson} />
              </div>
              <div className="relative min-w-0 flex-1 cursor-crosshair">
                <PersonLaneTrack
                  person={{ employee, labor_bucket: "", segments: [] }}
                  axisStart={axisStart}
                  axisSpan={span}
                  blocks={blocks}
                />
              </div>
            </div>
          );
        })}
        {/* Crosshair over track column only (past name gutter + gap). */}
        {hover ? (
          <div
            className="pointer-events-none absolute inset-y-0 left-[calc(7rem+0.5rem)] right-0 z-10 sm:left-[calc(8rem+0.5rem)]"
            aria-hidden
          >
            <div
              className="absolute inset-y-0 w-px bg-foreground/60"
              style={{ left: `${hover.pct}%` }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Operator picks per week (Monday) → slot → person (null = leave open); kept in this browser until Save to ADP. */
type WeekPicks = Record<string, Record<string, string | null>>;

const picksKey = (store: string) => `labor-draft-picks:v1:${store}`;
/** ADP open-shift slots ticked for Write to ADP, across days. */
const assignKey = (store: string) => `labor-open-assign:v1:${store}`;
const changesKey = (store: string) => `labor-adp-changes:v1:${store}`;
const suggestionsKey = (store: string) => `labor-show-suggestions:v1:${store}`;

const weekOf = (iso: string) => shiftCalendarDate(iso, "day", -isoWeekdayMon0(iso));

/** A saved week's own shifts are fixed, but who takes its ADP open shifts is still the operator's pick. */
function openShiftPicks(p: Record<string, string | null> | undefined): Record<string, string | null> {
  return Object.fromEntries(Object.entries(p ?? {}).filter(([slot]) => isOpenShiftSlot(slot)));
}

/** A day's ADP open segments with their slot ids (identical times numbered in order). */
function openSlotsOn(iso: string, lanes: readonly CoveragePersonDay[]) {
  const seen = new Map<string, number>();
  return lanes
    .filter(isOpenLane)
    .flatMap((p) => p.segments)
    .map((seg) => {
      const k = `${seg.startMin}|${seg.endMin}`;
      const nth = seen.get(k) ?? 0;
      seen.set(k, nth + 1);
      return { seg, nth, slot: openShiftSlot(iso, seg.startMin, seg.endMin, nth) };
    });
}

export function LaborCoveragePanel({
  store,
  win,
  actuals,
  scheduled,
  open = NO_OPEN,
  laborTypes,
  todayIso = chicagoTodayIso(),
  demand,
  trendDays = NO_TREND,
  soloOrders = null,
  clearedShifts = NO_CLEARED,
  goalHoursWeek,
  deliveryDates,
  rulesHistory = NO_RULES_HISTORY,
  storeHours = null,
  unavailability = NO_UNAVAILABILITY,
  activeStaff,
  savedPushRows = NO_PUSH_ROWS,
  adpWriteEnabled = false,
  shiftApplyBlock = "off",
  availability,
  trainingHistory,
}: {
  /** Scopes the operator's draft picks in local storage. */
  store: string;
  win: DateWindow;
  actuals: ActualShiftInput[];
  scheduled: ScheduledShiftInput[];
  /** ADP open (unassigned) slots — shown on past days too, as unfilled gaps. */
  open?: OpenShiftInput[];
  laborTypes: string[] | null;
  todayIso?: string;
  /** Median orders per weekday × hour (last 8 weeks); enables the Needed line. */
  demand?: DemandCell[];
  /** Daily orders / sales / labor for the last 8 weeks — trend and labor % cap. */
  trendDays?: TrendDay[];
  /** Orders one person handled alone (p90 of solo hours, last 8 weeks) — the labor cap's auto orders per person. */
  soloOrders?: SoloHistory | null;
  /** Shifts the last clear of each upcoming week took out of ADP. */
  clearedShifts?: WeekShift[];
  goalHoursWeek?: number;
  /** Upcoming frozen delivery dates (restock schedule). */
  deliveryDates?: string[];
  /** Saved scheduling-rules versions, newest (live) first. */
  rulesHistory?: RulesVersion[];
  /** Opening hours from Square (or its nightly copy); null = the saved fixed staffed window. */
  storeHours?: StoreHours | null;
  /** ADP unavailability (pending + approved); drawn on the lanes, and the draft works around it. */
  unavailability?: UnavailabilityRow[];
  /** People on the ADP schedule ahead — the only ones the draft suggests (drops departed staff). */
  activeStaff?: string[];
  /** labor_schedule_pushes rows for upcoming weeks; a week with any is locked to that saved plan. */
  savedPushRows?: PushRow[];
  /** FEATURES.adpScheduleWrite, evaluated on the server. */
  adpWriteEnabled?: boolean;
  /** Why shift changes can't be applied to ADP here (preview / CONSOLE_ADP_SCHEDULE_WRITE off), or null. */
  shiftApplyBlock?: ApplyBlock;
  /** Managing ADP unavailability from the chart (Issue #427); omitted = view only. */
  availability?: {
    canManage: boolean;
    applyBlock: ApplyBlock;
    events: UnavailabilityEventRow[];
    /** Scheduled ADP shifts from today on — the requests' clash lines. */
    upcoming: ScheduledShift[];
  };
  /** New-hire training (Issue #450): ADP hire dates, clocked shifts back past the widest window, ADP schedule ahead. */
  trainingHistory?: {
    hireDates: { employee: string; hire_date: string }[];
    actuals: ActualShiftInput[];
    upcoming: ScheduledShiftInput[];
  };
}) {
  const strip = useMemo(
    () => coverageStripDates(win),
    [win.start, win.end],
  );
  const initial = useMemo(
    () => defaultCoverageDay(strip, todayIso),
    [strip, todayIso],
  );
  const [day, setDay] = useState<string | null>(initial);
  const dayKey = `${initial ?? ""}|${strip.join(",")}`;
  const [prevKey, setPrevKey] = useState(dayKey);
  if (dayKey !== prevKey) {
    setPrevKey(dayKey);
    setDay(initial);
  }

  const scheduledForCoverage = useMemo(
    () => filterScheduledForCoverage(actuals, scheduled, todayIso),
    [actuals, scheduled, todayIso],
  );

  // Open lanes lead so unfilled capacity is the first thing read for a day.
  const lanesFor = useCallback(
    (iso: string) => [
      ...buildOpenLanesForDate(iso, open),
      ...buildPersonDaysForDate(iso, actuals, scheduledForCoverage, laborTypes),
    ],
    [open, actuals, scheduledForCoverage, laborTypes],
  );

  const saved = rulesHistory[0];
  const savedVersion = saved?.version ?? 0;
  // Directory-active people not past their last working day; null when the roster reads failed (then nobody is dropped).
  const active = useMemo(() => {
    if (!activeStaff) return null;
    const gone = pastLastDay(saved?.rules.staffRules ?? [], todayIso);
    return new Set(activeStaff.filter((name) => !gone.has(name)));
  }, [activeStaff, saved, todayIso]);
  // Rules for people who have left are dropped here, and so from the next save too.
  const savedRules = useMemo(() => {
    const raw = saved?.rules ?? DEFAULT_RULES;
    return activeStaff ? dropInactiveStaff(raw, new Set(activeStaff), todayIso) : raw;
  }, [saved, activeStaff, todayIso]);

  const baseRoster = useMemo(() => {
    const hours = new Map<string, number>();
    for (const r of actuals)
      hours.set(r.employee, (hours.get(r.employee) ?? 0) + (r.total_hours || 0));
    for (const r of scheduled) {
      hours.set(r.employee, (hours.get(r.employee) ?? 0) + (r.scheduled_hours || 0));
    }
    if (active) {
      for (const name of hours.keys()) if (!active.has(name)) hours.delete(name);
      for (const name of active) if (!hours.has(name)) hours.set(name, 0);
    }
    return adpRoster(hours);
  }, [actuals, scheduled, active]);
  // Unsaved edits preview in the draft immediately; null = showing the saved version.
  const [editedRules, setEditedRules] = useState<ScheduleRules | null>(null);
  const [rulesBase, setRulesBase] = useState(savedVersion);
  if (rulesBase !== savedVersion) {
    setRulesBase(savedVersion);
    setEditedRules(null);
  }
  // Read-only previews can't save, so a `?rules=` link opens with proposed rules as unsaved edits.
  useEffect(() => {
    if (shiftApplyBlock !== "preview") return;
    const encoded = new URLSearchParams(window.location.search).get("rules");
    const proposed = encoded ? rulesFromPatch(savedRules, encoded) : null;
    if (proposed) setEditedRules(proposed);
  }, [shiftApplyBlock, savedRules]);
  const rules = editedRules ?? savedRules;
  // Each rules version brings its own trend weights and cap, so saved vs edited drafts compare fairly.
  const forecastFor = useCallback(
    (s: StaffingBasics) => {
      const factor = trendFactor(trendDays, todayIso, s.trendWeights);
      const week = forecastWeek(trendDays, todayIso, factor);
      return {
        factor,
        demand: demand && scaleDemand(demand, factor),
        week,
        cap: weekCap(s.laborCapPct, week, goalHoursWeek, s.capHoursWeek),
      };
    },
    [demand, trendDays, todayIso, goalHoursWeek],
  );
  const forecast = useMemo(() => forecastFor(rules.staffing), [forecastFor, rules.staffing]);
  const needDemand = forecast.demand;
  const inputs = useMemo<NeedCtx>(
    () => ({
      staffing: withOrdersFromHistory(rules.staffing, soloOrders),
      hours: storeHours,
      dayRules: rules.dayRules,
      deliveries: new Set(deliveryDates ?? []),
    }),
    [rules.staffing, soloOrders, storeHours, rules.dayRules, deliveryDates],
  );
  const staffUnavailability = useMemo(
    () => (active ? unavailability.filter((r) => active.has(r.employee)) : unavailability),
    [unavailability, active],
  );
  const offRows = useMemo(
    () => [
      ...staffUnavailability,
      ...ruleUnavailability(rules.staffRules).map(
        (r): UnavailabilityRow => ({ ...r, expires_at_ct: null, hours_left: null, scraped_at: null }),
      ),
    ],
    [staffUnavailability, rules.staffRules],
  );
  const requestCounts = useMemo(
    () => new Map(strip.map((iso) => [iso, dayRequestCount(staffUnavailability, iso)])),
    [strip, staffUnavailability],
  );
  const clashCounts = useMemo(() => {
    const people = new Map<string, Set<string>>();
    for (const c of scheduleConflicts(offRows, availability?.upcoming ?? [])) {
      if (c.date >= todayIso) people.set(c.date, (people.get(c.date) ?? new Set()).add(c.employee));
    }
    return new Map([...people].map(([d, s]) => [d, s.size]));
  }, [offRows, availability?.upcoming, todayIso]);
  const pending = useMemo(
    () =>
      collapseWeekly(staffUnavailability.filter((r) => r.status === "pending")).sort(
        (a, b) => (a.hours_left ?? 1e9) - (b.hours_left ?? 1e9) || a.first_date.localeCompare(b.first_date),
      ),
    [staffUnavailability],
  );
  // Staged changes for ADP (shifts + unavailability) survive a reload until applied or discarded.
  const [queue, setQueueState] = useState<AdpChange[]>([]);
  const [queueLoaded, setQueueLoaded] = useState(false);
  const setQueue = useCallback(
    (fn: (q: AdpChange[]) => AdpChange[]) =>
      setQueueState((prev) => {
        const next = fn(prev);
        try {
          window.localStorage.setItem(changesKey(store), JSON.stringify(next));
        } catch {
          // Storage full or blocked: changes still apply for this visit.
        }
        return next;
      }),
    [store],
  );
  useEffect(() => {
    try {
      setQueueState(readStoredQueue(window.localStorage.getItem(changesKey(store))));
    } catch {
      setQueueState([]);
    }
    setQueueLoaded(true);
  }, [store]);
  const unavailQueue = useMemo(
    () => queue.flatMap((a) => (a.area === "unavailability" ? [a.c] : [])),
    [queue],
  );
  const setUnavailQueue = useCallback(
    (fn: (q: StagedChange[]) => StagedChange[]) =>
      setQueue((q) => [
        ...q.filter((a) => a.area === "shift"),
        ...fn(q.flatMap((a) => (a.area === "unavailability" ? [a.c] : []))).map((c) => ({ area: "unavailability" as const, c })),
      ]),
    [setQueue],
  );
  const [target, setTarget] = useState<SheetTarget | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const canManage = availability?.canManage ?? false;
  const onStage = useCallback((c: StagedChange) => setQueue((q) => stageAdp(q, { area: "unavailability", c })), [setQueue]);
  const stagedShift = useCallback((key: string) => stagedShiftIn(queue, key), [queue]);
  const roster = useMemo(() => {
    const limits = staffLimits(rules.staffRules);
    return baseRoster.map((a) => ({
      ...a,
      ...withOwnLimits(rules.staffing, limits.get(a.employee)),
    }));
  }, [baseRoster, rules.staffRules, rules.staffing]);

  // Every ADP day a new hire could have trained on — clocked before today, scheduled from today —
  // across all labor types (a salaried manager on shift still counts as experienced staff).
  const trainingDays = useMemo(() => {
    const byDate = new Map<string, { a: ActualShiftInput[]; s: ScheduledShiftInput[] }>();
    const at = (iso: string) => {
      let g = byDate.get(iso);
      if (!g) byDate.set(iso, (g = { a: [], s: [] }));
      return g;
    };
    for (const r of trainingHistory?.actuals ?? []) if (r.date.slice(0, 10) < todayIso) at(r.date.slice(0, 10)).a.push(r);
    for (const r of trainingHistory?.upcoming ?? []) if (r.date.slice(0, 10) >= todayIso) at(r.date.slice(0, 10)).s.push(r);
    return new Map([...byDate].map(([iso, g]) => [iso, buildPersonDaysForDate(iso, g.a, g.s, null)]));
  }, [trainingHistory, todayIso]);
  const hireDates = useMemo(
    () => new Map((trainingHistory?.hireDates ?? []).map((h) => [h.employee, h.hire_date])),
    [trainingHistory],
  );
  const progressFor = useCallback(
    (t: TrainingRules, days: ReadonlyMap<string, CoveragePersonDay[]> = trainingDays) =>
      trainingProgress({
        todayIso,
        rules: t,
        employees: baseRoster.map((a) => a.employee),
        hireDates,
        days,
        staffedOn: (iso) => windowOn({ staffing: rules.staffing, hours: storeHours }, iso),
      }),
    [todayIso, baseRoster, hireDates, trainingDays, rules.staffing, storeHours],
  );
  const training = rules.staffing.training;
  const progress = useMemo(() => progressFor(training), [progressFor, training]);
  const tags = useMemo(() => staffTags(training, progress), [training, progress]);
  const firstMonth = useMemo(
    () => firstMonths({ todayIso, employees: baseRoster.map((a) => a.employee), days: trainingDays }),
    [todayIso, baseRoster, trainingDays],
  );

  const { chips, shortHours } = useMemo(() => {
    const short = new Map<string, number>();
    const summaries = strip.map((iso) => {
      const lanes = lanesFor(iso);
      if (iso >= todayIso) {
        const cov = dayCoverage(iso, lanes, needDemand, inputs);
        if (cov.need) short.set(iso, shortPersonHours(cov.points, cov.need));
      }
      return dayChipSummary(iso, lanes);
    });
    return { chips: summaries, shortHours: short };
  }, [strip, lanesFor, needDemand, inputs, todayIso]);

  const activeDay = day ?? initial;
  const dayHours = activeDay ? hoursChangeOn(rules.staffing.hoursChanges, activeDay) : null;

  const people = useMemo(
    () => (activeDay ? lanesFor(activeDay) : []),
    [activeDay, lanesFor],
  );

  const { bounds, points, need } = useMemo(
    () =>
      dayCoverage(
        activeDay ?? "",
        people,
        activeDay && activeDay >= todayIso ? needDemand : undefined,
        inputs,
      ),
    [activeDay, people, needDemand, inputs, todayIso],
  );
  const dayOff = useMemo(() => (activeDay ? laneBlocks(offRows, activeDay) : new Map<string, LaneOff[]>()), [offRows, activeDay]);
  const daySpans = useMemo(() => {
    if (!activeDay) return undefined;
    const dow = isoWeekdayMon0(activeDay);
    return new Map(roster.filter((a) => a.shiftWindows?.some((r) => r.days.includes(dow))).map((a) => [a.employee, shiftSpans(a, dow)]));
  }, [roster, activeDay]);

  // "Suggestions" (draft shifts, fill names, Finalize) — on unless the operator turned it off.
  const [showDraft, setShowDraftState] = useState(true);
  useEffect(() => {
    try {
      setShowDraftState(window.localStorage.getItem(suggestionsKey(store)) !== "0");
    } catch {
      setShowDraftState(true);
    }
  }, [store]);
  const toggleSuggestions = useCallback(() => {
    setShowDraftState((v) => {
      try {
        window.localStorage.setItem(suggestionsKey(store), v ? "0" : "1");
      } catch {
        // Storage blocked: the switch still applies for this visit.
      }
      return !v;
    });
  }, [store]);

  // Draft each Mon–Sun week from tomorrow through the strip horizon (today's
  // shifts are already under way). Each week
  // has its own hours budget; weekly hours are shared within a week so hour
  // targets and caps span it. Shift counts carry across weeks per pay period.
  const plans = useMemo(() => {
    const byWeek = new Map<string, ReturnType<typeof savedPlan>>();
    for (const s of savedPlan(savedPushRows)) {
      const week = shiftCalendarDate(s.date, "day", -isoWeekdayMon0(s.date));
      byWeek.set(week, [...(byWeek.get(week) ?? []), s]);
    }
    return byWeek;
  }, [savedPushRows]);

  const [picks, setPicks] = useState<WeekPicks>({});
  useEffect(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(picksKey(store)) ?? "{}") as WeekPicks;
      const thisWeek = shiftCalendarDate(todayIso, "day", -isoWeekdayMon0(todayIso));
      setPicks(Object.fromEntries(Object.entries(stored).filter(([w]) => w >= thisWeek)));
    } catch {
      setPicks({});
    }
  }, [store, todayIso]);
  const updatePicks = useCallback(
    (fn: (prev: WeekPicks) => WeekPicks) =>
      setPicks((prev) => {
        const next = Object.fromEntries(Object.entries(fn(prev)).filter(([, p]) => Object.keys(p).length));
        try {
          window.localStorage.setItem(picksKey(store), JSON.stringify(next));
        } catch {
          // Storage full or blocked: picks still apply for this visit.
        }
        return next;
      }),
    [store],
  );
  // A saved week shows exactly what was saved; only its open-shift picks still apply.
  useEffect(() => {
    const stale = Object.entries(picks).some(
      ([w, p]) => plans.has(w) && Object.keys(p).some((slot) => !isOpenShiftSlot(slot)),
    );
    if (stale) {
      updatePicks((prev) =>
        Object.fromEntries(Object.entries(prev).map(([w, p]) => [w, plans.has(w) ? openShiftPicks(p) : p])),
      );
    }
  }, [picks, plans, updatePicks]);
  const pickShift = useCallback(
    (weekStart: string, slot: string, employee: string | null | undefined) =>
      updatePicks((prev) => {
        const week = { ...prev[weekStart] };
        if (employee === undefined) delete week[slot];
        else week[slot] = employee;
        return { ...prev, [weekStart]: week };
      }),
    [updatePicks],
  );
  const resetPicks = useCallback(
    (weekStart: string) =>
      updatePicks((prev) => ({ ...prev, [weekStart]: {} })),
    [updatePicks],
  );

  // `replan` (Update weeks): draft as if ADP had no shifts or saved plans from tomorrow on, so the
  // current rules decide every shift; the difference to ADP is what Update weeks stages.
  const buildDrafts = useCallback((r: ScheduleRules, replan = false) => {
    const { demand, cap } = forecastFor(r.staffing);
    if (!demand?.length) return null;
    const sched = replan ? scheduledForCoverage.filter((s) => s.date.slice(0, 10) <= todayIso) : scheduledForCoverage;
    const lanes = replan
      ? (iso: string) => (iso > todayIso ? buildPersonDaysForDate(iso, actuals, sched, laborTypes) : lanesFor(iso))
      : lanesFor;
    const savedPlans = replan ? new Map<string, ReturnType<typeof savedPlan>>() : plans;
    const pastDays = replan ? new Map([...trainingDays].filter(([iso]) => iso <= todayIso)) : trainingDays;
    const meal: MealRule = { afterMin: r.staffing.mealAfterMin, unpaidMin: r.staffing.unpaidMealMin };
    const unavail = [...unavailability, ...ruleUnavailability(r.staffRules)];
    const staffedOn = (iso: string) => windowOn({ staffing: r.staffing, hours: storeHours }, iso);
    const inputs: NeedCtx = {
      staffing: withOrdersFromHistory(r.staffing, soloOrders),
      hours: storeHours,
      dayRules: r.dayRules,
      deliveries: new Set(deliveryDates ?? []),
    };
    const limits = staffLimits(r.staffRules);
    const experienced = new Set(r.staffing.training.experienced);
    const fullRoster = baseRoster.map((a) => ({
      ...a,
      experienced: experienced.has(a.employee),
      trainsOnly: r.staffing.training.trainsOnly[a.employee],
      ...withOwnLimits(r.staffing, limits.get(a.employee)),
    }));
    // One-time requirement: what a new hire does in one week's draft counts toward the next.
    const progress = progressFor(r.staffing.training, pastDays);
    const trainingLeft = new Map<string, TrainingLeft>(
      [...progress.values()].filter(isTraining).map((t) => [t.employee, trainingLeftOf(t)]),
    );
    const trainingCounts = r.staffing.training.countTowardNeed;
    const countsTowardNeed = (iso: string) => (p: CoveragePersonDay) =>
      trainingCounts || isOpenLane(p) || !progress.get(p.employee)?.trainingDates.includes(iso);
    const weekStarts = [
      ...new Set(
        strip
          .filter((iso) => iso > todayIso)
          .map((iso) => shiftCalendarDate(iso, "day", -isoWeekdayMon0(iso))),
      ),
    ].sort();
    // Someone with no ADP shift yet starts their first month at their first drafted shift.
    const months = new Map(replan ? firstMonths({ todayIso, employees: baseRoster.map((a) => a.employee), days: pastDays }) : firstMonth);
    const periodShifts = new Map<string, Map<string, number>>();
    const shiftsInPeriod = (iso: string) => {
      const start = payPeriodStartFor(iso);
      let counts = periodShifts.get(start);
      if (!counts) {
        counts = new Map();
        for (let i = 0; i < 14; i++) {
          const d = shiftCalendarDate(start, "day", i);
          for (const p of buildPersonDaysForDate(d, actuals, sched, laborTypes))
            counts.set(p.employee, (counts.get(p.employee) ?? 0) + 1);
        }
        periodShifts.set(start, counts);
      }
      return counts;
    };
    const hard = cap != null && r.staffing.hardCap;
    const ordersAt = (iso: string, min: number) => {
      const dow = isoWeekdayMon0(iso);
      const hour = Math.floor(min / 60);
      return demand.find((c) => c.dow === dow && c.hour === hour)?.orders ?? 0;
    };
    const draftWeek = (weekStart: string) => {
      const weekPicks = savedPlans.has(weekStart) ? openShiftPicks(picks[weekStart]) : (picks[weekStart] ?? {});
      const pins = new Map(Object.entries(weekPicks));
      const roster = capFirstMonth(fullRoster, weekStart, months, r.staffing.firstMonthWeekHours);
      const days = Array.from({ length: 7 }, (_, i) => shiftCalendarDate(weekStart, "day", i));
      const peopleByDay = new Map(days.map((iso) => [iso, lanes(iso)]));
      // Cleared in an earlier week: no longer a new hire. A saved week's draft is discarded, so it counts nothing.
      for (const [name, l] of trainingLeft) if (!l.open && !l.close) trainingLeft.delete(name);
      // Nor does a week already under way: its suggestions may never reach ADP, and a new hire
      // must not open or close alone on the strength of training that didn't happen.
      const started = weekStart <= todayIso;
      const left = savedPlans.has(weekStart) || started ? new Map(trainingLeft) : trainingLeft;
      const trainingOn = (iso: string, drafted: DraftShift[]): DraftTraining | undefined => {
        if (!left.size) return undefined;
        const on = [
          ...buildPersonDaysForDate(iso, actuals, sched, null).flatMap((p) =>
            p.segments.map((g): [string, number, number] => [p.employee, g.startMin, g.endMin]),
          ),
          ...drafted.flatMap((s): [string, number, number][] => (s.employee ? [[s.employee, s.startMin, s.endMin]] : [])),
        ];
        return {
          overlapMin: r.staffing.training.overlapMin,
          perTrainer: r.staffing.training.traineesPerTrainer,
          left,
          midsOnTop: hard,
          experiencedOn: on.flatMap(([who, s, e]): [number, number][] =>
            trainsKind(r.staffing.training, who, shiftKindOf(s, e, staffedOn(iso))) ? [[s, e]] : [],
          ),
          midTrainers: on.flatMap(([who, s, e]): [number, number][] =>
            trainsKind(r.staffing.training, who, "mid") ? [[s, e]] : [],
          ),
        };
      };
      const setOn = (iso: string) => {
        const staffed = staffedOn(iso);
        if (r.staffing.shiftTimes !== "fixed" || !staffed) return [];
        const hours = openHoursOn(r.staffing, storeHours, iso);
        const open = hours?.openMin ?? staffed[0] + r.staffing.prepMin;
        const close = hours?.closeMin ?? staffed[1] - r.staffing.closeoutMin;
        return resolveShiftSet(r.staffing.shiftSets, open, close, staffed, r.staffing.minShiftMin)?.shifts ?? [];
      };
      // Under a cap, training is extra: these ADP shifts spend none of it and cover none of the need.
      const extraByDay = new Map(
        days.map((iso): [string, Set<string>] => {
          if (!hard) return [iso, new Set()];
          const isTrainee = (p: CoveragePersonDay) => {
            const t = isOpenLane(p) ? undefined : progress.get(p.employee);
            return !!t && t.trainingDates.includes(iso) && !t.unsupervised.includes(iso);
          };
          const spans = (p: CoveragePersonDay) => p.segments.map((g) => ({ employee: p.employee, startMin: g.startMin, endMin: g.endMin }));
          const people = peopleByDay.get(iso)!;
          return [iso, extraTrainees(setOn(iso), people.filter((p) => !isTrainee(p)).flatMap(spans), people.filter(isTrainee).flatMap(spans))];
        }),
      );
      const isExtra = (iso: string, p: CoveragePersonDay) => !isOpenLane(p) && extraByDay.get(iso)!.has(p.employee);
      const adpTrainingHours = days.reduce(
        (a, iso) => a + peopleByDay.get(iso)!.reduce((b, p) => b + (isExtra(iso, p) ? personDayHours(p) : 0), 0),
        0,
      );
      const weekHours = new Map<string, number>();
      const weekShifts = new Map<string, number>();
      let existingHours = 0;
      for (const dayPeople of peopleByDay.values()) {
        for (const p of dayPeople) {
          const h = personDayHours(p);
          existingHours += h;
          if (isOpenLane(p)) continue;
          weekHours.set(p.employee, (weekHours.get(p.employee) ?? 0) + h);
          weekShifts.set(p.employee, (weekShifts.get(p.employee) ?? 0) + 1);
        }
      }
      const state = days
        .filter((iso) => iso > todayIso)
        .map((iso) => {
          const dayPeople = peopleByDay.get(iso)!;
          const cov = dayCoverage(iso, dayPeople.filter(hard ? (p) => !isExtra(iso, p) : countsTowardNeed(iso)), demand, inputs);
          const mins = cov.points.map((p) => p.min);
          const floorOnly = floorSeries(iso, cov.points, demand, floorOf(inputs, iso), soloOf(inputs.staffing));
          return {
            iso,
            mins,
            cover: cov.points.map(onFloor),
            minOnly: hard ? floorSeries(iso, cov.points, demand, floorOf(inputs, iso), null) : floorOnly,
            floorOnly,
            floorNeed: applyDayRules(iso, mins, floorOnly, inputs.dayRules, inputs.deliveries),
            need: cov.need!,
            busy: new Set(dayPeople.filter((p) => !isOpenLane(p)).map((p) => p.employee)),
            shifts: [] as DraftShift[],
          };
        });
      const add = (d: (typeof state)[number], shifts: DraftShift[]) => {
        for (const s of shifts) {
          d.shifts.push(s);
          if (s.employee) d.busy.add(s.employee);
          d.mins.forEach((t, i) => {
            if (t >= s.startMin && t < s.endMin) d.cover[i]! += 1;
          });
        }
      };
      const done = new Set<string>();
      const daysLeft = (employee: string) => {
        const a = roster.find((x) => x.employee === employee);
        if (!a) return 0;
        return state.filter(
          (d) =>
            !done.has(d.iso) &&
            !d.busy.has(employee) &&
            canWorkDay(a, d.iso, blocksOn(unavail, d.iso).get(employee), r.staffing.minShiftMin),
        ).length;
      };
      const run = (
        d: (typeof state)[number],
        need: number[],
        slotPrefix: string,
        maxShifts?: number,
        prefer?: DraftPreference,
      ) =>
        draftDay({
          staffed: staffedOn(d.iso),
          prefer,
          daysLeft,
          pins,
          slotPrefix,
          iso: d.iso,
          mins: d.mins,
          onFloor: d.cover,
          need,
          roster,
          weekHours,
          weekShifts,
          busy: d.busy,
          periodShifts: shiftsInPeriod(d.iso),
          unavailable: blocksOn(unavail, d.iso),
          minShiftMin: r.staffing.minShiftMin,
          maxShiftMin: r.staffing.maxShiftMin,
          // Fixed sets are placed before this runs; anything on top follows the need.
          shiftTimes: r.staffing.shiftTimes === "fixed" ? "need" : r.staffing.shiftTimes,
          handoverOverlapMin: r.staffing.handoverOverlapMin,
          meal,
          maxShifts,
          training: trainingOn(d.iso, d.shifts),
        });

      // ADP open shifts already count as coverage and hours; only suggest who takes them.
      for (const d of state) {
        for (const { seg: slot, nth } of openSlotsOn(d.iso, peopleByDay.get(d.iso)!)) {
          const fill = fillOpenShift({
            staffed: staffedOn(d.iso),
            iso: d.iso,
            startMin: slot.startMin,
            endMin: slot.endMin,
            nth,
            roster,
            weekHours,
            weekShifts,
            busy: d.busy,
            periodShifts: shiftsInPeriod(d.iso),
            unavailable: blocksOn(unavail, d.iso),
            meal,
            pins,
            training: trainingOn(d.iso, d.shifts),
          });
          if (fill) d.shifts.push(fill);
        }
      }
      // Pass 1: the minimum on the floor is mandatory, even past a labor cap. Without a cap the day
      // rules are mandatory too. Days with the fewest people free (vs. headcount needed) go first so
      // their few people aren't capped out.
      const breakdown = emptyBreakdown(existingHours - adpTrainingHours, r.dayRules.map((x) => x.id));
      breakdown.training = adpTrainingHours;
      breakdown.trainingExtra = hard;
      const prefer: DraftPreference | undefined = hard ? "fair" : undefined;
      const slack = new Map(
        state.map((d) => [
          d.iso,
          availableCount({ iso: d.iso, roster, unavailable: blocksOn(unavail, d.iso), minShiftMin: r.staffing.minShiftMin }) -
            Math.max(0, ...(hard ? d.minOnly : d.floorNeed)),
        ]),
      );
      const fixed = r.staffing.shiftTimes === "fixed";
      if (fixed) {
        const slots = state.flatMap((d): FixedSlot[] => {
          const taken = peopleByDay.get(d.iso)!.filter((p) => !isExtra(d.iso, p)).flatMap((p) => p.segments);
          return openFixedSlots(setOn(d.iso), taken).map((s, i) => ({ ...s, iso: d.iso, slot: `${d.iso}|x|${s.startMin}|${s.endMin}|${i}` }));
        });
        const previous = new Map<string, { iso: string; startMin: number; endMin: number }[]>();
        for (const iso of days) {
          for (const p of buildPersonDaysForDate(iso, actuals, scheduledForCoverage, laborTypes)) {
            if (isOpenLane(p) || !p.segments.length) continue;
            const startMin = Math.min(...p.segments.map((g) => g.startMin));
            const endMin = Math.max(...p.segments.map((g) => g.endMin));
            previous.set(p.employee, [...(previous.get(p.employee) ?? []), { iso, startMin, endMin }]);
          }
        }
        // A week cleared to be re-planned: what people had is what the clear removed.
        if (!previous.size) {
          for (const { date: iso, employee, startMin, endMin } of clearedShifts) {
            if (days.includes(iso)) previous.set(employee, [...(previous.get(employee) ?? []), { iso, startMin, endMin }]);
          }
        }
        const byIso = new Map(state.map((d) => [d.iso, d]));
        const drafted = assignFixedWeek({
          slots,
          roster,
          ownMinimum: new Set(r.staffRules.filter((x) => x.kind === "min_week_hours").map((x) => x.employee)),
          weekHours,
          weekShifts,
          periodShifts: shiftsInPeriod,
          busy: (iso) => byIso.get(iso)!.busy,
          unavailable: (iso) => blocksOn(unavail, iso),
          previous,
          staffedOn,
          meal,
          ...(hard && cap ? { budgetHours: cap.hours - (existingHours - adpTrainingHours) } : {}),
          minShiftMin: r.staffing.minShiftMin,
          pins,
          trainingLeft: left,
        });
        for (const s of drafted) {
          add(byIso.get(s.date)!, [s]);
          breakdown.floor += s.hours;
          if (!s.employee) continue;
          weekHours.set(s.employee, (weekHours.get(s.employee) ?? 0) + s.hours);
          weekShifts.set(s.employee, (weekShifts.get(s.employee) ?? 0) + 1);
          const counts = shiftsInPeriod(s.date);
          counts.set(s.employee, (counts.get(s.employee) ?? 0) + 1);
        }
      }
      for (const d of fixed ? [] : [...state].sort((a, b) => slack.get(a.iso)! - slack.get(b.iso)! || a.iso.localeCompare(b.iso))) {
        const split = requiredByRule({
          iso: d.iso,
          mins: d.mins,
          floorOnly: d.minOnly,
          cover: [...d.cover],
          dayRules: hard ? [] : r.dayRules,
          deliveries: inputs.deliveries,
        });
        const drafted = run(d, hard ? d.minOnly : d.floorNeed, `${d.iso}|f`, undefined, prefer);
        add(d, drafted);
        done.add(d.iso);
        addDay(breakdown, hard ? { floor: split.floor, rules: breakdown.rules.map((x) => ({ ...x, hours: 0 })) } : split, drafted.reduce((a, s) => a + s.hours, 0));
      }
      done.clear();
      const draftedHours = () => state.reduce((a, d) => a + newShifts(d.shifts).reduce((b, s) => b + s.hours, 0), 0);
      const coverageHours = existingHours - adpTrainingHours + draftedHours();
      // The least the week can cost: what's already worked plus the minimum on the floor from tomorrow.
      const minimumHours =
        days.filter((iso) => iso <= todayIso).reduce((a, iso) => a + peopleByDay.get(iso)!.reduce((b, p) => b + (isExtra(iso, p) ? 0 : personDayHours(p)), 0), 0) +
        state.reduce((a, d) => a + d.minOnly.reduce((b, n) => b + n * 0.25, 0), 0);
      // Then spend what's left under the cap (labor % of forecast sales, else the hours goal): with a
      // labor cap, day rules and the solo rule first, then the largest order-driven gaps.
      let budget = cap != null ? cap.hours - coverageHours : Infinity;
      const spend = (needOf: (d: (typeof state)[number]) => number[], tag: string, prefer: DraftPreference, onPlace: (d: (typeof state)[number], hours: number) => void) => {
        const placedOn = new Map<string, number>();
        for (;;) {
          const gaps = state
            .map((d) => {
              const need = needOf(d);
              return { d, need, short: need.reduce((a, n, i) => a + Math.max(0, n - d.cover[i]!) * 0.25, 0) };
            })
            .filter((g) => g.short > 0)
            .sort((a, b) => b.short - a.short);
          if (!gaps.length) return 0;
          // Biggest gap first; if its shift doesn't fit the budget, a smaller gap's might.
          let placed = false;
          for (const g of gaps) {
            const n = placedOn.get(g.d.iso) ?? 0;
            const next = run(g.d, g.need, `${g.d.iso}|${tag}${n}`, 1, prefer)[0];
            if (next && next.hours <= budget) {
              add(g.d, [next]);
              placedOn.set(g.d.iso, n + 1);
              budget -= next.hours;
              onPlace(g.d, next.hours);
              placed = true;
              break;
            }
            if (next?.employee) {
              weekHours.set(next.employee, (weekHours.get(next.employee) ?? 0) - next.hours);
              weekShifts.set(next.employee, (weekShifts.get(next.employee) ?? 1) - 1);
              const counts = shiftsInPeriod(next.date);
              counts.set(next.employee, (counts.get(next.employee) ?? 1) - 1);
            }
          }
          if (!placed) return gaps.reduce((a, g) => a + g.short, 0);
        }
      };
      let rulesLeftHours = 0;
      if (hard) {
        // Rule hours split per day as if fully drafted, scaled down when the cap stops a day short.
        const splits = new Map(
          state.map((d) => [
            d.iso,
            requiredByRule({ iso: d.iso, mins: d.mins, floorOnly: d.floorOnly, cover: [...d.cover], dayRules: r.dayRules, deliveries: inputs.deliveries }),
          ]),
        );
        const placed = new Map<string, number>();
        rulesLeftHours = spend((d) => d.floorNeed, "r", "fair", (d, h) => placed.set(d.iso, (placed.get(d.iso) ?? 0) + h));
        for (const [iso, hours] of placed) {
          const split = splits.get(iso)!;
          const want = split.floor + split.rules.reduce((a, x) => a + Math.max(0, x.hours), 0);
          const k = want > 0 ? Math.min(1, hours / want) : 0;
          breakdown.floor += split.floor * k;
          split.rules.forEach((x, i) => (breakdown.rules[i]!.hours += x.hours * k));
          breakdown.shape += hours - (split.floor + split.rules.reduce((a, x) => a + x.hours, 0)) * k;
        }
      }
      const peakLeftHours = spend((d) => d.need, "p", hard ? "fair" : "regulars", (_d, h) => (breakdown.peak += h));
      // Pass 3, earliest day first. Need before training speed: from the day after a new hire's last
      // training shift of a kind, they first take that kind toward need where only training kept it
      // open; then new hires train beside whoever is opening / closing. When training counts toward
      // need, the need shifts it covers shorten and later open shifts get another try with the freed hours.
      // Under a labor cap training is extra to it, so new hires finish sooner and nobody's shift shrinks for it.
      let freed = false;
      for (const d of state) {
        const before = trainingOn(d.iso, d.shifts);
        if (!before && !freed) break;
        d.shifts = fillClearedTrainees({
          staffed: staffedOn(d.iso),
          iso: d.iso,
          shifts: d.shifts,
          roster,
          weekHours,
          weekShifts,
          busy: d.busy,
          periodShifts: shiftsInPeriod(d.iso),
          unavailable: blocksOn(unavail, d.iso),
          meal,
          pins,
          training: before && { ...before, left: new Map(left) },
          retryOpen: freed,
        });
        if (!before) continue;
        const training = trainingOn(d.iso, d.shifts)!;
        const shifts = draftTrainingDay({
          staffed: staffedOn(d.iso),
          iso: d.iso,
          roster,
          weekHours,
          weekShifts,
          busy: d.busy,
          periodShifts: shiftsInPeriod(d.iso),
          unavailable: blocksOn(unavail, d.iso),
          minShiftMin: r.staffing.minShiftMin,
          maxShiftMin: r.staffing.maxShiftMin,
          meal,
          training,
          mids: [
            ...d.shifts,
            ...peopleByDay.get(d.iso)!.filter((p) => !isOpenLane(p) && !isExtra(d.iso, p)).flatMap((p) => p.segments),
          ].filter((x) => shiftKindOf(x.startMin, x.endMin, staffedOn(d.iso)) === "mid"),
        });
        breakdown.training += shifts.reduce((a, s) => a + s.hours, 0);
        if (hard || !trainingCounts || !shifts.length) {
          d.shifts.push(...shifts);
          continue;
        }
        const needHours = () => d.shifts.reduce((a, s) => a + (s.training ? 0 : s.hours), 0);
        const was = needHours();
        d.shifts = trimCoveredByTraining({
          staffed: staffedOn(d.iso),
          mins: d.mins,
          onFloor: d.cover,
          need: d.need,
          shifts: [...d.shifts, ...shifts.map((s) => ({ ...s, countsTowardNeed: true }))],
          minShiftMin: r.staffing.minShiftMin,
          overlapMin: r.staffing.training.overlapMin,
          trains: (who, kind) => trainsKind(r.staffing.training, who, kind),
          meal,
          weekHours,
          weekShifts,
          periodShifts: shiftsInPeriod(d.iso),
          busy: d.busy,
        });
        const saved = was - needHours();
        breakdown.trainingCover -= saved;
        freed ||= saved > 0;
      }

      const plan = savedPlans.get(weekStart);
      const byDay = new Map<string, DraftShift[]>();
      for (const d of state) {
        const shifts = plan
          ? [...d.shifts.filter((s) => s.fillsOpen), ...plan
              .filter((s) => s.date === d.iso)
              .map((s, _i, day) => planShift(s, lanes(d.iso), meal, day))
              // Saved before the person left: their slot still needs covering, so it reads as open.
              .map((x) => (x.employee && active && !active.has(x.employee) && (!x.inAdp || x.adpOpen) ? { ...x, employee: null } : x))]
          : d.shifts;
        if (shifts.length) byDay.set(d.iso, [...shifts].sort((a, b) => a.startMin - b.startMin));
      }
      if (!started) startDraftedMonths(months, byDay);
      const all = newShifts([...byDay.values()].flat());
      const applied = new Set(
        [...byDay.values()].flat().flatMap((s) => (s.picked && s.slot ? [s.slot] : [])),
      );
      const draftHours = all.reduce((a, s) => a + s.hours, 0);
      const trainingExtraHours = hard ? adpTrainingHours + all.reduce((a, s) => a + (s.training ? s.hours : 0), 0) : 0;
      let capped: { summary: CapSummary; misses: SoftMiss[]; cuts: CapCut[]; cutPeople: CutPerson[]; cutLeftHours: number } | null = null;
      if (hard && cap) {
        const canWork = (who: string) => {
          const a = roster.find((x) => x.employee === who);
          return !!a && state.some((d) => canWorkDay(a, d.iso, blocksOn(unavail, d.iso).get(who), r.staffing.minShiftMin));
        };
        const total = existingHours + draftHours - trainingExtraHours;
        const target = (who: string) => {
          const a = roster.find((x) => x.employee === who);
          return a ? (a.targetWeekHours ?? a.maxWeekHours) : r.staffing.maxWeekHours;
        };
        const cut =
          total > cap.hours + 0.01
            ? capCuts({
                capHours: cap.hours,
                existingHours: total,
                days: state.map((d) => ({
                  iso: d.iso,
                  mins: d.mins,
                  cover: d.cover,
                  floor: d.minOnly,
                  orders: d.mins.map((t) => ordersAt(d.iso, t)),
                })),
                shifts: adpShifts(sched, todayIso, shiftCalendarDate(weekStart, "day", 6)).filter(
                  (x) => x.date >= weekStart && !extraByDay.get(x.date)!.has(x.employee),
                ),
                weekHours,
                target,
                held: (who) => {
                  const a = roster.find((x) => x.employee === who);
                  return a?.targetWeekHours ?? (a?.minWeekHours || null);
                },
                keep: (who) => roster.find((x) => x.employee === who)?.minWeekHours ?? 0,
                minShiftMin: r.staffing.minShiftMin,
                meal,
                todayIso,
              })
            : null;
        // Person rules as the week would stand after the suggested cuts.
        const hoursAfter = new Map(weekHours);
        const shiftsAfter = new Map(weekShifts);
        for (const p of cut?.people ?? []) hoursAfter.set(p.employee, p.after);
        for (const c of cut?.cuts ?? []) if (!c.to) shiftsAfter.set(c.employee, (shiftsAfter.get(c.employee) ?? 1) - 1);
        const misses = plan && !cut?.cuts.length
          ? []
          : [
              ...softMisses(roster, hoursAfter, shiftsAfter, canWork),
            ];
        capped = {
          summary: capSummary(cap.hours, minimumHours, total),
          misses,
          cuts: cut?.cuts ?? [],
          cutPeople: cut?.people ?? [],
          cutLeftHours: cut?.leftOverHours ?? 0,
        };
      }
      return {
        weekStart,
        byDay,
        pickCount: applied.size,
        droppedPicks: Object.keys(weekPicks).filter((k) => !applied.has(k)).length,
        existingHours,
        draftHours,
        trainingExtraHours,
        draftCount: all.length,
        capped,
        rulesLeftHours: plan ? 0 : rulesLeftHours,
        peakLeftHours: plan ? 0 : peakLeftHours,
        breakdown: plan ? undefined : breakdown,
        locked: plan != null,
        cap,
        roster,
      };
    };
    const weeks = new Map(weekStarts.map((w) => [w, draftWeek(w)]));
    const byDay = new Map<string, DraftShift[]>();
    for (const w of weeks.values()) for (const [iso, s] of w.byDay) byDay.set(iso, s);
    return { weeks, byDay };
  }, [
    forecastFor,
    strip,
    todayIso,
    lanesFor,
    actuals,
    scheduledForCoverage,
    laborTypes,
    deliveryDates,
    baseRoster,
    unavailability,
    plans,
    picks,
    active,
    progressFor,
    firstMonth,
    trainingDays,
    storeHours,
    soloOrders,
    clearedShifts,
  ]);
  const drafts = useMemo(() => buildDrafts(rules), [buildDrafts, rules]);
  const allCuts = useMemo(() => [...(drafts?.weeks.values() ?? [])].flatMap((w) => w.capped?.cuts ?? []), [drafts]);
  const savedDrafts = useMemo(
    () => (editedRules ? buildDrafts(savedRules) : drafts),
    [buildDrafts, editedRules, savedRules, drafts],
  );
  const weekForecast = useMemo(
    () =>
      [...(drafts?.weeks.values() ?? [])].map((w) => {
        const before = savedDrafts?.weeks.get(w.weekStart);
        return {
          weekStart: w.weekStart,
          before: before ? before.existingHours + before.draftHours - before.trainingExtraHours : null,
          after: w.existingHours + w.draftHours - w.trainingExtraHours,
        };
      }),
    [drafts, savedDrafts],
  );

  const { publish: publishSuggested } = useSuggestedHours();
  const staffedHours = useCallback(
    (iso: string) => {
      const w = windowOn({ staffing: rules.staffing, hours: storeHours }, iso);
      return Math.max(1, w ? (w[1] - w[0]) / 60 : 0);
    },
    [rules.staffing, storeHours],
  );
  useEffect(() => {
    const byDay = new Map<string, number>();
    const concurrent = new Map<string, number>();
    const perPerson = new Map<string, Map<string, number>>();
    if (showDraft && drafts) {
      const inStrip = new Set(strip);
      for (const [iso, shifts] of drafts.byDay) {
        if (!inStrip.has(iso)) continue;
        const added = newShifts(shifts);
        const h = added.reduce((a, s) => a + s.hours, 0);
        if (h > 0) {
          byDay.set(iso, h);
          concurrent.set(iso, h / staffedHours(iso));
          const people = new Map<string, number>();
          for (const s of added) people.set(s.employee ?? "", (people.get(s.employee ?? "") ?? 0) + s.hours);
          perPerson.set(iso, people);
        }
      }
    }
    publishSuggested(byDay, concurrent, perPerson, showDraft ? cutHoursByDayPerson(allCuts) : undefined);
  }, [showDraft, drafts, strip, staffedHours, publishSuggested, allCuts]);
  useEffect(() => () => publishSuggested(new Map(), new Map(), new Map()), [publishSuggested]);

  const { publishOpen } = useSuggestedHours();
  useEffect(() => {
    const rows: OpenShift[] = [];
    for (const iso of strip) {
      if (iso <= todayIso) continue;
      const day = drafts?.byDay.get(iso) ?? [];
      const staffed = windowOn({ staffing: rules.staffing, hours: storeHours }, iso);
      for (const seg of lanesFor(iso).filter(isOpenLane).flatMap((p) => p.segments)) {
        const taker = day.find((s) => s.fillsOpen && s.startMin === seg.startMin && s.endMin === seg.endMin);
        rows.push({ date: iso, startMin: seg.startMin, endMin: seg.endMin, hours: seg.hours, source: "adp", suggested: showDraft ? (taker?.employee ?? null) : null, kind: shiftKindOf(seg.startMin, seg.endMin, staffed) });
      }
      if (!showDraft) continue;
      for (const s of newShifts(day)) {
        if (!s.employee) rows.push({ date: iso, startMin: s.startMin, endMin: s.endMin, hours: s.hours, source: "draft", kind: shiftKindOf(s.startMin, s.endMin, staffed) });
      }
    }
    publishOpen(rows, rules.staffing.maxWeekHours);
  }, [strip, todayIso, drafts, lanesFor, showDraft, rules.staffing, storeHours, publishOpen]);

  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [dropped, setDropped] = useState(0);
  useEffect(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(assignKey(store)) ?? "[]") as string[];
      setSelected(new Set(stored.filter((slot) => slot.slice(0, 10) > todayIso)));
    } catch {
      setSelected(new Set());
    }
  }, [store, todayIso]);
  const updateSelected = useCallback(
    (fn: (prev: ReadonlySet<string>) => Set<string>) =>
      setSelected((prev) => {
        const next = fn(prev);
        try {
          window.localStorage.setItem(assignKey(store), JSON.stringify([...next]));
        } catch {
          // Storage full or blocked: the selection still applies for this visit.
        }
        return next;
      }),
    [store],
  );

  const openSlots = useMemo(() => {
    const bySlot = new Map<string, DayOpenShift>();
    for (const iso of strip) {
      if (iso <= todayIso) continue;
      const day = drafts?.byDay.get(iso) ?? [];
      for (const { seg, slot } of openSlotsOn(iso, lanesFor(iso))) {
        bySlot.set(slot, {
          slot,
          date: iso,
          startMin: seg.startMin,
          endMin: seg.endMin,
          hours: seg.hours,
          fill: day.find((s) => s.fillsOpen && s.slot === slot) ?? null,
        });
      }
    }
    return bySlot;
  }, [drafts, strip, todayIso, lanesFor]);

  // ADP may no longer list a selected shift (claimed or assigned elsewhere); days outside the strip are kept.
  useEffect(() => {
    if (!drafts) return;
    const inStrip = new Set(strip.filter((iso) => iso > todayIso));
    const gone = [...selected].filter((slot) => inStrip.has(slot.slice(0, 10)) && !openSlots.has(slot));
    const unfillable = [...selected].filter((slot) => openSlots.has(slot) && !openSlots.get(slot)!.fill?.employee);
    if (!gone.length && !unfillable.length) return;
    if (gone.length) setDropped((n) => n + gone.length);
    const drop = new Set([...gone, ...unfillable]);
    updateSelected((prev) => new Set([...prev].filter((slot) => !drop.has(slot))));
  }, [drafts, strip, todayIso, selected, openSlots, updateSelected]);

  const dayOpen = useMemo(
    () => [...openSlots.values()].filter((s) => s.date === activeDay),
    [openSlots, activeDay],
  );
  const dayAdds = useMemo(
    () =>
      queue.flatMap((a) =>
        a.area === "shift" && a.c.kind === "open-add" && a.c.date === activeDay ? [a.c] : [],
      ),
    [queue, activeDay],
  );
  const selectedItems = useMemo<AssignSelection[]>(
    () =>
      [...selected].flatMap((slot) => {
        const s = openSlots.get(slot);
        const employee = s?.fill?.employee;
        return s && employee ? [{ slot, date: s.date, startMin: s.startMin, endMin: s.endMin, employee }] : [];
      }),
    [selected, openSlots],
  );
  // Ticked open shifts are the tray's Assign lines; an open shift staged to change or go stays unassigned.
  const trayChanges = useMemo<AdpChange[]>(() => {
    const staged = new Set(queue.map(adpChangeKey));
    const assigns = selectedItems
      .map((s): AdpChange => ({ area: "shift", c: { kind: "open-assign", ...s } }))
      .filter((a) => !staged.has(adpChangeKey(a)));
    return [...queue, ...assigns];
  }, [queue, selectedItems]);
  // ADP is the source of truth: staged changes it has overtaken (or days now past) are dropped.
  const [stale, setStale] = useState(0);
  const upcoming = availability?.upcoming;
  useEffect(() => {
    if (!queueLoaded) return;
    const inStrip = new Set(strip.filter((iso) => iso > todayIso));
    const adpOpen = new Set(
      [...openSlots.keys(), ...queue.flatMap((a) => (a.area === "shift" && "slot" in a.c && !inStrip.has(a.c.date) ? [a.c.slot] : []))],
    );
    const unavailabilityKeys = new Set(unavailability.map((r) => r.row_key));
    const hasShift = (employee: string, date: string, t: { startMin: number; endMin: number }) =>
      !upcoming ||
      upcoming.some(
        (x) =>
          x.employee === employee &&
          x.date === date &&
          parseShiftRangesJson(x.shift_ranges_json).some((r) => r.startMin === t.startMin && r.endMin === t.endMin),
      );
    const kept = pruneQueue(queue, { todayIso, unavailabilityKeys, openSlots: adpOpen, hasShift });
    if (kept.length === queue.length) return;
    setStale((n) => n + queue.length - kept.length);
    setQueue(() => kept);
  }, [queueLoaded, queue, strip, todayIso, openSlots, unavailability, upcoming, setQueue]);
  const toggleOpen = useCallback(
    (slots: string[], on: boolean) =>
      updateSelected((prev) => {
        const next = new Set(prev);
        for (const slot of slots) {
          if (on) next.add(slot);
          else next.delete(slot);
        }
        return next;
      }),
    [updateSelected],
  );
  const stageShift = useCallback(
    (c: ShiftChange) => {
      // An open shift's assignment is the week's pick plus a tick, so the list and the tray stay in step.
      if (c.kind === "open-assign") {
        pickShift(weekOf(c.slot.slice(0, 10)), c.slot, c.employee);
        toggleOpen([c.slot], true);
        return;
      }
      setQueue((q) => stageAdp(q, { area: "shift", c }));
      if (c.kind === "open-edit" || c.kind === "open-delete") toggleOpen([c.slot], false);
    },
    [setQueue, toggleOpen, pickShift],
  );
  const openShiftTarget = useCallback(
    (s: DayOpenShift): SheetTarget => ({
      mode: "open-shift",
      slot: s.slot,
      date: s.date,
      startMin: s.startMin,
      endMin: s.endMin,
      options: s.fill?.options?.flatMap((o) => (o.employee ? [o.employee] : [])) ?? [],
      suggested: s.fill?.employee && (showDraft || s.fill.picked || selected.has(s.slot)) ? s.fill.employee : null,
    }),
    [showDraft, selected],
  );
  const undoChanges = useCallback(
    (keys: string[]) => {
      setQueue((q) => unstageAdp(q, keys));
      const slots = keys.flatMap((k) => (k.startsWith("s:open|") ? [k.slice("s:open|".length)] : []));
      if (slots.length) toggleOpen(slots, false);
    },
    [setQueue, toggleOpen],
  );

  const onApplied = useCallback(
    (keys: string[]) => {
      setQueue((q) => unstageAdp(q, keys));
      const done = new Set(keys.flatMap((k) => (k.startsWith("s:open|") ? [k.slice("s:open|".length)] : [])));
      updateSelected((prev) => new Set([...prev].filter((slot) => !done.has(slot))));
      updatePicks((prev) =>
        Object.fromEntries(
          Object.entries(prev).map(([w, p]) => [w, Object.fromEntries(Object.entries(p).filter(([slot]) => !done.has(slot)))]),
        ),
      );
    },
    [setQueue, updateSelected, updatePicks],
  );

  const weekDraft =
    drafts && activeDay && activeDay > todayIso
      ? (drafts.weeks.get(shiftCalendarDate(activeDay, "day", -isoWeekdayMon0(activeDay))) ?? null)
      : null;

  const draftShifts = useMemo(
    () => (showDraft && activeDay ? (weekDraft?.byDay.get(activeDay) ?? []) : []),
    [showDraft, activeDay, weekDraft],
  );
  // Every upcoming week's suggestions, so several weeks can be added (and announced) in one go.
  const suggestedWeeks = useMemo(() => {
    if (!drafts) return [];
    const staged = new Set(trayChanges.map(adpChangeKey));
    return [...drafts.weeks.values()]
      .filter((w) => shiftCalendarDate(w.weekStart, "day", 6) > todayIso)
      .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
      .map((w) => {
        const shifts = [...w.byDay.values()]
          .flat()
          .filter((s) => !s.fillsOpen)
          .map(({ date, employee, startMin, endMin, inAdp }) => ({ date, employee, startMin, endMin, inAdp }));
        const adp = adpDrafts(upcoming ?? [], todayIso, shiftCalendarDate(w.weekStart, "day", 6));
        const changes = suggestedChanges(shifts, adp.filter((d) => d.date >= w.weekStart), todayIso).filter(
          (c) => !staged.has(adpChangeKey({ area: "shift", c })),
        );
        return { weekStart: w.weekStart, changes };
      });
  }, [drafts, upcoming, todayIso, trayChanges]);
  const stageSuggestions = useCallback(
    (changes: ShiftChange[]) => setQueue((q) => changes.reduce((acc, c) => stageAdp(acc, { area: "shift", c }), q)),
    [setQueue],
  );
  const stageClear = useCallback(
    (changes: ShiftChange[]) => {
      stageSuggestions(changes);
      toggleOpen(changes.flatMap((c) => (c.kind === "open-delete" ? [c.slot] : [])), false);
    },
    [stageSuggestions, toggleOpen],
  );
  // Each upcoming week's ADP shifts (published, drafts and open), as the deletes that clear them.
  const clearWeeks = useMemo(
    () =>
      suggestedWeeks.map(({ weekStart }) => {
        const weekEnd = shiftCalendarDate(weekStart, "day", 6);
        const assigned = adpShifts(upcoming ?? [], todayIso, weekEnd).filter((d) => d.date >= weekStart);
        const open = strip
          .filter((iso) => iso >= weekStart && iso <= weekEnd)
          .flatMap((iso) => openSlotsOn(iso, lanesFor(iso)).map(({ seg, slot }) => ({ slot, date: iso, startMin: seg.startMin, endMin: seg.endMin })));
        const published = clearChanges(assigned.filter((d) => !d.draft), [], todayIso, trayChanges).length;
        const changes = clearChanges(assigned, open, todayIso, trayChanges);
        const inChanges = clearChanges(assigned, open, todayIso).length - changes.length;
        return { weekStart, changes, published, inChanges };
      }),
    [suggestedWeeks, upcoming, strip, lanesFor, todayIso, trayChanges],
  );

  // Update weeks: each upcoming week re-planned under the current rules, as the fewest ADP changes
  // that get there. Drafted only when the sheet opens — a second full draft is too slow per render.
  const planUpdates = useCallback((): UpdateWeek[] => {
    const replanned = buildDrafts(rules, true);
    if (!replanned) return [];
    const meal: MealRule = { afterMin: rules.staffing.mealAfterMin, unpaidMin: rules.staffing.unpaidMealMin };
    const unavail = [...unavailability, ...ruleUnavailability(rules.staffRules)];
    return suggestedWeeks.map(({ weekStart }) => {
      const staff = new Set(replanned.weeks.get(weekStart)?.roster.map((a) => a.employee) ?? []);
      // Still on staff and free then: who ADP has at those hours stays, whoever the plan picked.
      // A fixed set already weighed ADP against everyone's weekly hours, so its picks stand.
      const canKeep = (d: { date: string; employee: string } & { startMin: number; endMin: number }) =>
        rules.staffing.shiftTimes !== "fixed" &&
        staff.has(d.employee) &&
        !(blocksOn(unavail, d.date).get(d.employee) ?? []).some((x) => x.fromMin < d.endMin && x.toMin > d.startMin);
      const weekEnd = shiftCalendarDate(weekStart, "day", 6);
      const planned = [...(replanned.weeks.get(weekStart)?.byDay.values() ?? [])]
        .flat()
        .filter((s) => s.date > todayIso)
        .map(({ date, employee, startMin, endMin, hours }) => ({ date, employee, startMin, endMin, hours }));
      const all = adpShifts(upcoming ?? [], todayIso, weekEnd).filter((d) => d.date >= weekStart);
      const open = strip
        .filter((iso) => iso >= weekStart && iso <= weekEnd && iso > todayIso)
        .flatMap((iso) => openSlotsOn(iso, lanesFor(iso)).map(({ seg, slot }) => ({ slot, date: iso, startMin: seg.startMin, endMin: seg.endMin })));
      const changes = replanChanges(planned, all, open, todayIso, trayChanges, canKeep);
      const published = new Set(all.filter((d) => !d.draft).map((d) => `${d.employee}|${d.date}|${d.startMin}-${d.endMin}`));
      const before = [...all, ...open].reduce((a, d) => a + paidHours(d.startMin, d.endMin, meal), 0);
      return {
        weekStart,
        changes,
        published: changes.filter((c) => "employee" in c && c.kind !== "shift-add" && published.has(`${c.employee}|${c.date}|${c.startMin}-${c.endMin}`)).length,
        hoursDelta: planned.reduce((a, s) => a + s.hours, 0) - before,
      };
    });
  }, [buildDrafts, rules, unavailability, suggestedWeeks, upcoming, todayIso, strip, lanesFor, trayChanges]);
  const stageUpdates = useCallback((changes: ShiftChange[]) => changes.forEach(stageShift), [stageShift]);

  const cutChanges = useMemo(() => cutsToChanges(weekDraft?.capped?.cuts ?? []), [weekDraft]);
  const dayCuts = useMemo(
    () => (showDraft ? allCuts.filter((c) => c.date === activeDay) : []),
    [showDraft, allCuts, activeDay],
  );
  const cutDayHours = useMemo(() => {
    if (!showDraft || !allCuts.length) return undefined;
    const m = new Map<string, number>();
    for (const c of allCuts) m.set(c.date, (m.get(c.date) ?? 0) + c.savedHours);
    return m;
  }, [showDraft, allCuts]);
  const stagedKeys = useMemo(() => new Set(trayChanges.map(adpChangeKey)), [trayChanges]);

  const shortLine = useMemo(() => {
    if (!need) return null;
    const draft = draftCountSeries(points, draftShifts);
    const withDraft = points.map((p, i) => ({
      ...p,
      actual: 0,
      open: 0,
      scheduled: onFloor(p) + draft[i]!,
    }));
    const line = shortNarrative(shortWindows(withDraft, need));
    return newShifts(draftShifts).length ? `With draft — ${line}` : line;
  }, [points, need, draftShifts]);

  if (!activeDay) return null;

  const label = chipLabel(activeDay);

  return (
    <StaffTagsContext.Provider value={tags}>
      <Card>
        <CardHeader className="gap-1">
          <CardTitle className="text-sm font-semibold text-foreground">
            Staffing coverage
          </CardTitle>
          <CardDescription>
            Pick a day. Hover or tap the chart for who is on at that time; tap a name to change their shifts. On past days a
            violet open shift is a slot nobody filled.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {demand?.length ? (
            <ScheduleInputsPanel
              rules={rules}
              onChange={setEditedRules}
              dirty={editedRules != null}
              onDiscard={() => setEditedRules(null)}
              savedVersion={savedVersion}
              history={rulesHistory}
              storeHours={storeHours}
              employees={baseRoster.map((a) => a.employee).sort()}
              trainees={[...progress.values()]}
              firstMonth={[...firstMonth.values()]}
              deliveryDates={deliveryDates ?? []}
              cap={forecast.cap}
              trend={{ factor: forecast.factor, sales: forecast.week.sales, costPerHour: forecast.week.costPerHour }}
              forecast={weekForecast}
              soloOrders={soloOrders}
            />
          ) : null}

          <DayStrip
            chips={chips}
            selected={activeDay}
            todayIso={todayIso}
            shortHours={demand?.length ? shortHours : undefined}
            draftShifts={showDraft ? drafts?.byDay : undefined}
            cutHours={cutDayHours}
            requestCounts={requestCounts}
            clashCounts={clashCounts}
            onSelect={(next) => {
              setDay(next);
              syncDayInUrl(next);
            }}
          />

          {availability ? (
            <UnavailabilityRequests
              pending={pending}
              upcoming={availability.upcoming}
              queue={unavailQueue}
              canManage={canManage}
              lastReadAt={pending[0]?.scraped_at ?? unavailability[0]?.scraped_at ?? null}
              onStage={onStage}
              onQueue={setUnavailQueue}
              onOpen={(r) => {
                const first = strip.find((iso) => iso >= todayIso && coversDate(r, iso));
                if (first) {
                  setDay(first);
                  syncDayInUrl(first);
                } else setTarget({ mode: "entry", row: r, date: r.first_date });
              }}
              onAdd={() => setTarget({ mode: "add", employee: null, date: activeDay > todayIso ? activeDay : todayIso })}
              onHistory={() => setHistoryOpen(true)}
            />
          ) : null}

          {showDraft && weekDraft ? (
            <AdpScheduleFinalize
              weekStart={weekDraft.weekStart}
              weeks={suggestedWeeks}
              onStage={stageSuggestions}
              clearWeeks={clearWeeks}
              onClear={stageClear}
              planUpdates={planUpdates}
              onUpdate={stageUpdates}
              enabled={adpWriteEnabled}
              meal={{ afterMin: rules.staffing.mealAfterMin, unpaidMin: rules.staffing.unpaidMealMin }}
            />
          ) : null}

          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                Coverage — {label.weekday} {label.monthDay}
                {dayHours ? (
                  <Badge variant="secondary" className="font-normal" data-testid="day-hours">
                    {[dayHours.open ? `Open ${formatClockMin(dayHours.open.openMin)}–${formatClockMin(dayHours.open.closeMin)}` : "Closed", dayHours.note].filter(Boolean).join(" · ")}
                  </Badge>
                ) : null}
              </h3>
              <label
                className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
                title="Suggested shifts and who could fill open shifts. ADP's own shifts always show."
              >
                <Switch checked={showDraft} onCheckedChange={toggleSuggestions} aria-label="Show suggested shifts" />
                Show suggested shifts
              </label>
            </div>
            {shortLine ? (
              <p
                data-testid="coverage-short"
                className={cn(
                  "text-sm",
                  /short:/i.test(shortLine)
                    ? "text-rose-600 dark:text-rose-400"
                    : "text-muted-foreground",
                )}
              >
                {shortLine}
              </p>
            ) : null}
          </div>

          {activeDay > todayIso ? (
            <OpenShiftDayList
              dayLabel={`${label.weekday} ${label.monthDay}`}
              staffed={windowOn({ staffing: rules.staffing, hours: storeHours }, activeDay)}
              shifts={dayOpen}
              adds={dayAdds}
              selected={selected}
              staged={stagedShift}
              showSuggestions={showDraft}
              onToggle={toggleOpen}
              onPick={(slot, employee) => {
                pickShift(weekOf(slot.slice(0, 10)), slot, employee);
                if (employee) toggleOpen([slot], true);
              }}
              onAdd={() => setTarget({ mode: "open-add", date: activeDay })}
              onOpen={(x) => setTarget(openShiftTarget(x))}
              onUndo={(key) => undoChanges([`s:${key}`])}
            />
          ) : null}

          {showDraft && weekDraft ? (
            <ShiftDraftSummary
              dayLabel={`${label.weekday} ${label.monthDay}`}
              shifts={draftShifts}
              roster={weekDraft.roster}
              weekStart={weekDraft.weekStart}
              existingHours={weekDraft.existingHours}
              trainingExtraHours={weekDraft.trainingExtraHours}
              draftHours={weekDraft.draftHours}
              draftCount={weekDraft.draftCount}
              peakLeftHours={weekDraft.peakLeftHours}
              breakdown={weekDraft.breakdown}
              dayRules={rules.dayRules}
              cap={weekDraft.cap}
              locked={weekDraft.locked}
              pickCount={weekDraft.pickCount}
              droppedPicks={weekDraft.droppedPicks}
              onPick={(slot, employee) => pickShift(weekDraft.weekStart, slot, employee)}
              onResetPicks={() => resetPicks(weekDraft.weekStart)}
              capped={weekDraft.capped}
              rulesLeftHours={weekDraft.rulesLeftHours}
              stagedCuts={cutChanges.filter((c) => stagedKeys.has(adpChangeKey({ area: "shift", c }))).length}
              onStageCuts={cutChanges.length ? () => stageSuggestions(cutChanges) : undefined}
            />
          ) : null}

          <CoverageTimeline
            people={people}
            points={points}
            axisStart={bounds.startMin}
            axisEnd={bounds.endMin}
            scheduled={scheduledForCoverage}
            activeDay={activeDay}
            todayIso={todayIso}
            need={need}
            draftShifts={draftShifts}
            cuts={dayCuts}
            off={dayOff}
            spans={daySpans}
            activeStaff={active}
            onPerson={(employee) => setTarget({ mode: "person", employee })}
          />

          <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-sm" style={{ backgroundColor: PT }} />
              Actual PT
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-sm" style={{ backgroundColor: FT }} />
              Actual FT
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="inline-block size-2.5 rounded-sm border border-dashed"
                style={{ borderColor: SCHED, backgroundColor: `${SCHED}33` }}
              />
              Scheduled
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="inline-block size-2.5 rounded-sm border border-dashed"
                style={{ borderColor: OPEN, background: OPEN_FILL }}
              />
              Open (unassigned)
            </span>
            {need ? (
              <>
                <span
                  className="inline-flex items-center gap-1.5"
                  title={`Larger of the staffing minimum and typical (median) orders for this weekday+hour over the last 8 weeks${forecast.factor !== 1 ? ` × ${forecast.factor.toFixed(2)} recent trend` : ""} ÷ ${inputs.staffing.ordersPerPerson} per person, rounded up, then your day & time rules`}
                >
                  <span
                    className="inline-block h-0.5 w-3 rounded-full"
                    style={{ backgroundColor: NEED }}
                  />
                  Needed
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-block size-2.5 rounded-sm"
                    style={{ backgroundColor: SHORT_TINT }}
                  />
                  Short
                </span>
              </>
            ) : null}
            {newShifts(draftShifts).length ? (
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block size-2.5 rounded-sm border border-dashed"
                  style={{
                    borderColor: DRAFT_COLOR,
                    backgroundColor: `${DRAFT_COLOR}26`,
                  }}
                />
                Draft
              </span>
            ) : null}
            {dayCuts.length ? (
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-5 rounded-sm border border-dashed"
                  style={{ borderColor: CUT, background: CUT_FILL }}
                />
                Suggested cut
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-5 rounded-sm" style={{ background: OFF_HATCH }} />
              Unavailable
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-2.5 w-5 rounded-sm"
                style={{ background: REQUEST_HATCH }}
              />
              Requested
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-sm ring-2 ring-destructive ring-inset" />
              Clash
            </span>
          </div>

          <AdpChangesTray
            store={store}
            changes={trayChanges}
            blocks={{ shift: shiftApplyBlock, unavailability: availability?.applyBlock ?? "off" }}
            notice={
              dropped + stale
                ? `${dropped + stale} of your changes no longer match ADP (changed there, or the day has passed) and were removed.`
                : null
            }
            onUndo={undoChanges}
            onDiscard={() => {
              setQueue(() => []);
              updateSelected(() => new Set());
            }}
            onApplied={onApplied}
            onDismissNotice={() => {
              setDropped(0);
              setStale(0);
            }}
          />

          <EntrySheet
            target={target}
            roster={baseRoster.map((a) => a.employee).sort()}
            todayIso={todayIso}
            offRows={offRows}
            shifts={availability?.upcoming ?? []}
            canAvailability={canManage}
            stagedShift={stagedShift}
            onTarget={setTarget}
            onClose={() => setTarget(null)}
            onStage={onStage}
            onStageShift={stageShift}
          />
          {availability ? (
            <UnavailabilityHistorySheet open={historyOpen} events={availability.events} onClose={() => setHistoryOpen(false)} />
          ) : null}
        </CardContent>
      </Card>
    </StaffTagsContext.Provider>
  );
}
