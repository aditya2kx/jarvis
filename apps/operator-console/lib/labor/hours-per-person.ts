import type { LaborHoursChartRow } from "@/components/labor/LaborHoursChart";
import { LABOR_CHART_COLORS } from "@/lib/charts/palette";
import { showsFullTime, showsPartTime } from "@/lib/filters/labor-type";
import {
  enumerateBucketStarts,
  formatBucket,
  truncateToGrain,
  type DateWindow,
  type Grain,
} from "@/lib/filters/range";

/**
 * One person's hours on one day. The page already loads these for Staffing
 * coverage — clocked shifts over the actual window, schedule over the window
 * after the handoff — so both per-person charts are built from them rather
 * than from separate queries that could drift from the coverage view.
 */
export type PersonDayHours = {
  date: string;
  employee: string;
  labor_bucket: string;
  hours: number;
};

export type HoursPerPersonTooltipEntry = { label: string; value: string; color?: string };

export type HoursPerPersonChartRow = {
  employee: string;
  parttime: number | null;
  fulltime: number | null;
  parttime_sched: number | null;
  fulltime_sched: number | null;
  /** ADP open (unassigned) shift hours — only on the "Open shifts" row. */
  open?: number | null;
  /** Suggested draft shift hours (not yet in ADP). */
  suggested?: number | null;
  /** Scheduled hours the suggested cuts (hard labor cap) take off; drawn as an outline above what stays. */
  cut?: number | null;
  combined: number;
  tooltipEntries: HoursPerPersonTooltipEntry[];
};

export type HoursPerPersonSeries = { key: string; label: string; color: string; pattern?: "hatch" | "outline" };

export const OPEN_ROW = "Open shifts (ADP)";
export const UNASSIGNED_ROW = "Unassigned (draft)";

type Bucket = "parttime" | "fulltime";

const ACTUAL_COLOR: Record<Bucket, string> = {
  parttime: LABOR_CHART_COLORS.parttimeActual,
  fulltime: LABOR_CHART_COLORS.fulltimeActual,
};
const SCHED_COLOR: Record<Bucket, string> = {
  parttime: LABOR_CHART_COLORS.parttimeScheduled,
  fulltime: LABOR_CHART_COLORS.fulltimeScheduled,
};

/** Labels match "Labor hours by …" so the charts read as one legend. */
const SERIES: HoursPerPersonSeries[] = [
  { key: "parttime", label: "Part-time", color: ACTUAL_COLOR.parttime },
  { key: "fulltime", label: "Full-time", color: ACTUAL_COLOR.fulltime },
  { key: "parttime_sched", label: "Part-time (scheduled)", color: SCHED_COLOR.parttime },
  { key: "fulltime_sched", label: "Full-time (scheduled)", color: SCHED_COLOR.fulltime },
];

function bucketOf(labor_bucket: string): Bucket {
  return labor_bucket === "fulltime" ? "fulltime" : "parttime";
}

/**
 * Half-up to 0.1 h. ADP hours are minutes / 60, so day sums land exactly on
 * .x5 (62.15) and float addition order can leave them a hair under — the
 * epsilon keeps a total from rounding differently depending on how it was summed.
 */
function round1(n: number): number {
  return Math.round(n * 10 + 1e-6) / 10;
}

function orNull(n: number): number | null {
  return n > 0 ? round1(n) : null;
}

function formatHours(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

type Split = { actual: Record<Bucket, number>; sched: Record<Bucket, number> };

function emptySplit(): Split {
  return { actual: { parttime: 0, fulltime: 0 }, sched: { parttime: 0, fulltime: 0 } };
}

function addRows(
  into: (row: PersonDayHours) => Split | null,
  rows: PersonDayHours[],
  kind: "actual" | "sched",
  allowed: Record<Bucket, boolean>,
): void {
  for (const r of rows) {
    const h = Number(r.hours) || 0;
    const bucket = bucketOf(r.labor_bucket);
    if (!(h > 0) || !allowed[bucket]) continue;
    const split = into(r);
    if (split) split[kind][bucket] += h;
  }
}

/**
 * Period total per person: clocked in the PT/FT actual colour, the
 * not-yet-clocked schedule stacked on top in the matching slate.
 *
 * Scheduled days after `periodEnd` are dropped. The page fetches the schedule
 * through the ADP horizon so the dated charts can show the days beyond the
 * Period, but a total with no date axis would silently count them.
 */
export function mergeHoursPerPerson(
  actual: PersonDayHours[],
  scheduled: PersonDayHours[],
  laborTypes: string[] | null,
  periodEnd: string,
): { rows: HoursPerPersonChartRow[]; series: HoursPerPersonSeries[] } {
  const allowed = { parttime: showsPartTime(laborTypes), fulltime: showsFullTime(laborTypes) };
  const people = new Map<string, Split>();
  const person = (r: PersonDayHours) => {
    let s = people.get(r.employee);
    if (!s) people.set(r.employee, (s = emptySplit()));
    return s;
  };
  addRows(person, actual, "actual", allowed);
  addRows(person, scheduled.filter((r) => r.date.slice(0, 10) <= periodEnd), "sched", allowed);

  const rows: HoursPerPersonChartRow[] = [...people.entries()].map(([employee, s]) => {
    const rawActual = s.actual.parttime + s.actual.fulltime;
    const rawSched = s.sched.parttime + s.sched.fulltime;
    const actualHrs = round1(rawActual);
    const schedHrs = round1(rawSched);
    const combined = round1(rawActual + rawSched);
    // A person has one bucket, but a mid-Period wage change could give two;
    // colour the tooltip by whichever holds more of their hours.
    const bucket: Bucket =
      s.actual.fulltime + s.sched.fulltime > s.actual.parttime + s.sched.parttime
        ? "fulltime"
        : "parttime";
    const tooltipEntries: HoursPerPersonTooltipEntry[] = [];
    if (actualHrs > 0) {
      tooltipEntries.push({ label: "Actual", value: formatHours(actualHrs), color: ACTUAL_COLOR[bucket] });
    }
    if (schedHrs > 0) {
      tooltipEntries.push({ label: "Scheduled", value: formatHours(schedHrs), color: SCHED_COLOR[bucket] });
    }
    if (actualHrs > 0 && schedHrs > 0) {
      tooltipEntries.push({ label: "Total (combined)", value: formatHours(combined) });
    }
    return {
      employee,
      parttime: orNull(s.actual.parttime),
      fulltime: orNull(s.actual.fulltime),
      parttime_sched: orNull(s.sched.parttime),
      fulltime_sched: orNull(s.sched.fulltime),
      combined,
      tooltipEntries,
    };
  });
  rows.sort((a, b) => b.combined - a.combined || a.employee.localeCompare(b.employee));

  const series = SERIES.filter((sr) =>
    rows.some((r) => r[sr.key as "parttime" | "fulltime" | "parttime_sched" | "fulltime_sched"] != null),
  );
  return { rows, series };
}

/** Hour of day needs clock-hour allocation of each shift; not built per person. */
export function personChartSupportsGrain(grain: Grain): boolean {
  return grain !== "hour";
}

/** Count of each weekday bucket in `win` — the divisor for Stat = Average. */
function weekdayCounts(win: DateWindow): Map<string, number> {
  const counts = new Map<string, number>();
  for (const day of enumerateBucketStarts(win, "day")) {
    const key = truncateToGrain(day, "weekday");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * One person's hours per Aggregation bucket, shaped for `LaborHoursChart` so
 * the single-person chart reads exactly like "Labor hours by …": same spine
 * (`win` = the page's chart window), same actual/scheduled handoff, same
 * stacks. Labor % is store-level, so it is always null here.
 */
export function personHoursByGrain(opts: {
  actual: PersonDayHours[];
  scheduled: PersonDayHours[];
  employee: string;
  grain: Grain;
  stat: "total" | "avg";
  win: DateWindow;
}): LaborHoursChartRow[] {
  const { grain, win } = opts;
  const all = { parttime: true, fulltime: true };
  const buckets = new Map<string, Split>();
  const bucket = (r: PersonDayHours) => {
    const day = r.date.slice(0, 10);
    if (r.employee !== opts.employee || day < win.start || day > win.end) return null;
    const key = truncateToGrain(day, grain);
    let s = buckets.get(key);
    if (!s) buckets.set(key, (s = emptySplit()));
    return s;
  };
  addRows(bucket, opts.actual, "actual", all);
  addRows(bucket, opts.scheduled, "sched", all);

  const divisors = opts.stat === "avg" && grain === "weekday" ? weekdayCounts(win) : null;
  return enumerateBucketStarts(win, grain).map((iso) => {
    const s = buckets.get(iso) ?? emptySplit();
    const div = divisors?.get(iso) || 1;
    const pt = orNull(s.actual.parttime / div);
    const ft = orNull(s.actual.fulltime / div);
    return {
      date: formatBucket(iso, grain, grain === "day" ? { weekday: true } : undefined),
      bucket_iso: iso,
      total_hours: orNull((s.actual.parttime + s.actual.fulltime) / div),
      parttime_hours: pt,
      fulltime_hours: ft,
      labor_pct: null,
      hourly_pct: null,
      fulltime_pct: null,
      net_sales: null,
      parttime_scheduled_hours: orNull(s.sched.parttime / div),
      fulltime_scheduled_hours: orNull(s.sched.fulltime / div),
    };
  });
}

/**
 * Stack ADP open shifts and suggested draft shifts on the per-person chart the
 * way "Labor hours by …" stacks them: open (violet hatch) on its own row,
 * drafts (teal hatch) on the person they're suggested for, unassigned drafts
 * on their own row. Rows re-sort by the new total.
 */
export function withOpenAndDraft(
  chart: { rows: HoursPerPersonChartRow[]; series: HoursPerPersonSeries[] },
  draftByPerson: ReadonlyMap<string, number>,
  openHours: number,
  cutByPerson: ReadonlyMap<string, number> = new Map(),
): { rows: HoursPerPersonChartRow[]; series: HoursPerPersonSeries[] } {
  const rows = chart.rows.map((r) => ({ ...r, tooltipEntries: [...r.tooltipEntries] }));
  const byName = new Map(rows.map((r) => [r.employee, r]));
  const row = (employee: string) => {
    let r = byName.get(employee);
    if (!r) {
      r = { employee, parttime: null, fulltime: null, parttime_sched: null, fulltime_sched: null, combined: 0, tooltipEntries: [] };
      byName.set(employee, r);
      rows.push(r);
    }
    return r;
  };
  if (openHours > 0) {
    const r = row(OPEN_ROW);
    r.open = round1(openHours);
    r.tooltipEntries.push({ label: "Open (unassigned)", value: formatHours(r.open), color: LABOR_CHART_COLORS.openShift });
  }
  for (const [name, hours] of draftByPerson) {
    if (!(hours > 0)) continue;
    const r = row(name || UNASSIGNED_ROW);
    r.suggested = round1((r.suggested ?? 0) + hours);
  }
  for (const [name, hours] of cutByPerson) {
    const r = byName.get(name);
    if (!r || !(hours > 0)) continue;
    let left = hours;
    for (const k of ["parttime_sched", "fulltime_sched"] as const) {
      const take = Math.min(left, r[k] ?? 0);
      if (take > 0) r[k] = round1((r[k] ?? 0) - take);
      left -= take;
    }
    r.cut = round1(hours - left);
    if (!r.cut) continue;
    r.combined = round1(r.combined - r.cut);
    r.tooltipEntries.push(
      { label: "Suggested cut", value: `−${formatHours(r.cut)}`, color: LABOR_CHART_COLORS.cutShift },
      { label: "After cuts", value: formatHours(round1(r.combined + (r.suggested ?? 0))) },
    );
  }
  for (const r of rows) {
    if (!r.suggested) continue;
    r.tooltipEntries.push({ label: "Suggested (draft)", value: formatHours(r.suggested), color: LABOR_CHART_COLORS.draftShift });
    if (r.combined > 0) r.tooltipEntries.push({ label: "Total with suggested", value: formatHours(round1(r.combined + r.suggested)) });
  }
  const total = (r: HoursPerPersonChartRow) => r.combined + (r.open ?? 0) + (r.suggested ?? 0) + (r.cut ?? 0);
  rows.sort((a, b) => total(b) - total(a) || a.employee.localeCompare(b.employee));
  const series = [...chart.series];
  if (rows.some((r) => r.open)) series.push({ key: "open", label: "Open (unassigned)", color: LABOR_CHART_COLORS.openShift, pattern: "hatch" });
  if (rows.some((r) => r.suggested)) series.push({ key: "suggested", label: "Suggested (draft)", color: LABOR_CHART_COLORS.draftShift, pattern: "hatch" });
  if (rows.some((r) => r.cut)) series.push({ key: "cut", label: "Suggested cut", color: LABOR_CHART_COLORS.cutShift, pattern: "outline" });
  return { rows, series };
}
