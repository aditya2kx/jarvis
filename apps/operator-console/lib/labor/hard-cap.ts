/**
 * Labor % of forecast sales as a hard weekly cap (Issue #596). Priority: stay under the cap, then
 * `minPeople` on the floor every staffed minute (drafted even past the cap, flagged), then team
 * and person rules (soft — misses are listed), then fairness in proportion to each target.
 */

import type { ShiftChange, WeekShift } from "@/lib/labor/adp-changes";
import type { StaffingBasics } from "@/lib/labor/schedule-inputs";
import { paidHours, type Availability, type MealRule } from "@/lib/labor/shift-draft";

export type SoloHistory = { p90: number | null; hours: number };

/** Staffing with orders per person from history when the operator chose it and history has enough solo hours. */
export function withOrdersFromHistory(s: StaffingBasics, solo: SoloHistory | null | undefined): StaffingBasics {
  return s.autoOrdersPerPerson && solo?.p90 ? { ...s, ordersPerPerson: solo.p90 } : s;
}

export type CapSummary = {
  capHours: number;
  /** The least the week can cost: hours already worked plus the minimum on the floor for the rest. */
  coverageHours: number;
  usedHours: number;
  /** The minimum on the floor alone is over the cap. */
  overCap: boolean;
  /** Cap left after everything needed was drafted. */
  unusedHours: number;
};

export function capSummary(capHours: number, coverageHours: number, usedHours: number): CapSummary {
  return {
    capHours,
    coverageHours,
    usedHours,
    overCap: coverageHours > capHours + 0.01,
    unusedHours: Math.max(0, capHours - usedHours),
  };
}

export type SoftMiss = {
  employee: string;
  rule: "target" | "min_week_hours" | "min_shifts" | "training";
  want: number;
  got: number;
};

/** Person rules the week falls short of (`canWork`: free for at least one shift that week). Half an hour of slack on hours. */
export function softMisses(
  roster: readonly Availability[],
  weekHours: ReadonlyMap<string, number>,
  weekShifts: ReadonlyMap<string, number>,
  canWork: (employee: string) => boolean,
): SoftMiss[] {
  const out: SoftMiss[] = [];
  for (const a of roster) {
    if (!canWork(a.employee)) continue;
    const got = weekHours.get(a.employee) ?? 0;
    const shifts = weekShifts.get(a.employee) ?? 0;
    if (a.targetWeekHours != null && got < a.targetWeekHours - 0.5) {
      out.push({ employee: a.employee, rule: "target", want: a.targetWeekHours, got });
    }
    if (a.minWeekHours && got < a.minWeekHours - 0.5) {
      out.push({ employee: a.employee, rule: "min_week_hours", want: a.minWeekHours, got });
    }
    if (a.minWeekShifts && shifts < a.minWeekShifts) {
      out.push({ employee: a.employee, rule: "min_shifts", want: a.minWeekShifts, got: shifts });
    }
  }
  return out.sort((x, y) => x.employee.localeCompare(y.employee) || x.rule.localeCompare(y.rule));
}

/** One day of the published week: 15-min steps, people on the floor, the minimum, typical orders per step. */
export type CutDay = { iso: string; mins: number[]; cover: number[]; floor: number[]; orders: number[] };

export type CapCut = WeekShift & { to: { startMin: number; endMin: number } | null; savedHours: number };

export type CutPerson = { employee: string; before: number; after: number; target: number };

const STEP = 30;

/**
 * Cuts on assigned shifts that bring the week toward the cap: 30-minute trims off either end, the
 * quietest stretch first, from whoever is furthest over their share of target. People `held` by a
 * person rule (their own hours target or minimum, not yet over it) are trimmed only once nobody
 * else can be — person rules rank above fairness. Only once no shift can get shorter
 * (`minShiftMin`) is a whole shift deleted, where coverage holds without it, since a delete costs
 * someone a shift. Never drops anyone below the floor, nor anyone below their `keep` hours (an
 * "At least … hours / week" minimum); what that leaves over the cap shows as left over. Only shifts
 * after `todayIso` are touched.
 */
export function capCuts(args: {
  capHours: number;
  existingHours: number;
  days: readonly CutDay[];
  shifts: readonly WeekShift[];
  weekHours: ReadonlyMap<string, number>;
  target: (employee: string) => number;
  /** Hours this person's own rules ask for (target or minimum); null = no rule of their own. */
  held?: (employee: string) => number | null;
  /** Hours a cut may never take this person below (their weekly minimum); 0 = none. */
  keep?: (employee: string) => number;
  minShiftMin: number;
  meal?: MealRule;
  todayIso: string;
}): { cuts: CapCut[]; people: CutPerson[]; savedHours: number; leftOverHours: number } {
  const days = new Map(args.days.map((d) => [d.iso, { ...d, cover: [...d.cover] }]));
  const hours = new Map(args.weekHours);
  const live = args.shifts
    .filter((s) => s.date > args.todayIso && days.has(s.date))
    .map((s) => ({ orig: s, startMin: s.startMin, endMin: s.endMin, gone: false }));
  let over = args.existingHours - args.capHours;

  const range = (d: CutDay, from: number, to: number) =>
    d.mins.flatMap((t, i) => (t >= from && t < to ? [i] : []));
  const canDrop = (d: CutDay, idx: number[]) => idx.every((i) => d.cover[i]! - 1 >= d.floor[i]!);
  const quiet = (d: CutDay, idx: number[]) => idx.reduce((a, i) => a + (d.orders[i] ?? 0), 0) / Math.max(1, idx.length);
  const keeps = (who: string, saved: number) => (hours.get(who) ?? 0) - saved >= (args.keep?.(who) ?? 0) - 0.01;
  const share = (who: string) => (hours.get(who) ?? 0) / Math.max(1, args.target(who));
  const isHeld = (who: string) => {
    const want = args.held?.(who);
    return want != null && (hours.get(who) ?? 0) <= want + 0.01;
  };

  type Move = { s: (typeof live)[number]; from: number; to: number; del: boolean; saved: number; idx: number[]; quiet: number };
  while (over > 0.01) {
    const moves: Move[] = [];
    for (const s of live) {
      if (s.gone) continue;
      const d = days.get(s.orig.date)!;
      const was = paidHours(s.startMin, s.endMin, args.meal);
      let trimmed = false;
      for (const by of [STEP, 2 * STEP]) {
        for (const side of ["start", "end"] as const) {
          const from = side === "start" ? s.startMin + by : s.startMin;
          const to = side === "end" ? s.endMin - by : s.endMin;
          if (to - from < args.minShiftMin) continue;
          const saved = was - paidHours(from, to, args.meal);
          const idx = side === "start" ? range(d, s.startMin, from) : range(d, to, s.endMin);
          if (saved <= 0 || !canDrop(d, idx) || !keeps(s.orig.employee, saved)) continue;
          moves.push({ s, from, to, del: false, saved, idx, quiet: quiet(d, idx) });
          trimmed = true;
        }
        if (trimmed) break;
      }
      if (!trimmed && s.endMin - s.startMin - STEP < args.minShiftMin) {
        const idx = range(d, s.startMin, s.endMin);
        if (canDrop(d, idx) && keeps(s.orig.employee, was)) moves.push({ s, from: s.startMin, to: s.endMin, del: true, saved: was, idx, quiet: quiet(d, idx) });
      }
    }
    if (!moves.length) break;
    moves.sort(
      (a, b) =>
        Number(a.del) - Number(b.del) ||
        Number(isHeld(a.s.orig.employee)) - Number(isHeld(b.s.orig.employee)) ||
        share(b.s.orig.employee) - share(a.s.orig.employee) ||
        a.quiet - b.quiet ||
        a.s.orig.date.localeCompare(b.s.orig.date) ||
        a.s.orig.employee.localeCompare(b.s.orig.employee),
    );
    const m = moves[0]!;
    const d = days.get(m.s.orig.date)!;
    for (const i of m.idx) d.cover[i]! -= 1;
    if (m.del) m.s.gone = true;
    else {
      m.s.startMin = m.from;
      m.s.endMin = m.to;
    }
    hours.set(m.s.orig.employee, (hours.get(m.s.orig.employee) ?? 0) - m.saved);
    over -= m.saved;
  }

  const cuts: CapCut[] = live
    .filter((s) => s.gone || s.startMin !== s.orig.startMin || s.endMin !== s.orig.endMin)
    .map((s) => ({
      ...s.orig,
      to: s.gone ? null : { startMin: s.startMin, endMin: s.endMin },
      savedHours:
        paidHours(s.orig.startMin, s.orig.endMin, args.meal) - (s.gone ? 0 : paidHours(s.startMin, s.endMin, args.meal)),
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
  const savedHours = cuts.reduce((a, c) => a + c.savedHours, 0);
  const cutWho = new Set(cuts.map((c) => c.employee));
  const people = [...cutWho]
    .map((employee) => ({
      employee,
      before: args.weekHours.get(employee) ?? 0,
      after: hours.get(employee) ?? 0,
      target: args.target(employee),
    }))
    .sort((a, b) => b.before - b.after - (a.before - a.after) || a.employee.localeCompare(b.employee));
  return { cuts, people, savedHours, leftOverHours: Math.max(0, over) };
}

/** Hours the cuts take off, per day per person (for the hours charts). */
export function cutHoursByDayPerson(cuts: readonly CapCut[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const c of cuts) {
    const day = out.get(c.date) ?? new Map<string, number>();
    day.set(c.employee, (day.get(c.employee) ?? 0) + c.savedHours);
    out.set(c.date, day);
  }
  return out;
}

/** The parts of a scheduled shift a cut takes off: both trimmed ends, or the whole shift. */
export function cutPieces(c: CapCut): { startMin: number; endMin: number }[] {
  if (!c.to) return [{ startMin: c.startMin, endMin: c.endMin }];
  return [
    { startMin: c.startMin, endMin: c.to.startMin },
    { startMin: c.to.endMin, endMin: c.endMin },
  ].filter((p) => p.endMin > p.startMin);
}

export function cutsToChanges(cuts: readonly CapCut[]): ShiftChange[] {
  return cuts.map((c): ShiftChange => {
    const base = { date: c.date, employee: c.employee, startMin: c.startMin, endMin: c.endMin };
    return c.to ? { kind: "shift-edit", ...base, to: c.to } : { kind: "shift-delete", ...base };
  });
}
