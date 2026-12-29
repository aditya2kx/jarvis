/**
 * Fixed shift sets: the same shifts every day for a given set of store hours, assigned across the
 * whole week at once. A day-by-day draft can't hold a manager's weekly minimum, because by the time
 * the week runs short the earlier days are already given away.
 */

import { isTrainingShift, shiftKindOf, type Staffed, type TrainingLeft } from "@/lib/labor/new-hire-training";
import type { ShiftSet, ShiftSlot } from "@/lib/labor/schedule-inputs";
import {
  paidHours,
  shiftSpans,
  weekCap,
  type Availability,
  type DraftPins,
  type DraftShift,
  type MealRule,
  type ShiftOption,
} from "@/lib/labor/shift-draft";
import { isoWeekdayMon0 } from "@/lib/labor/staffing-need";
import { freeSegment, type Block } from "@/lib/labor/unavailability";

/** Days a week for anyone without their own "At most … shifts / week" rule. */
const DEFAULT_MAX_DAYS = 5;
const GRID = 30;
const STEP = 15;
/** Longest stretch alone a trim may cause while keeping the week to its hours. */
const MAX_ALONE = 60;
/** Hours under everyone's minimum that still count as meeting it (as `softMisses`): one 5.5 h shift is enough for 6. */
const MINIMUM_SLACK = 0.5;

export type ResolvedShiftSet = { shifts: ShiftSlot[]; /** A saved set matches these hours exactly. */ exact: boolean };

/**
 * The shifts for a day open `open`–`close` and staffed `staffed`. Without a set for exactly those
 * hours, the nearest one is used: start times stay put, except that the opener follows the staffed
 * open and closers finish at the staffed close. A shift left under `minShiftMin` is kept at that
 * length (closers come in earlier, others stay later): dropping it would leave someone alone.
 */
export function resolveShiftSet(
  sets: readonly ShiftSet[],
  open: number,
  close: number,
  staffed: [number, number],
  minShiftMin: number,
): ResolvedShiftSet | null {
  const exact = sets.find((s) => s.openMin === open && s.closeMin === close);
  if (exact) return { shifts: exact.shifts, exact: true };
  const away = (s: ShiftSet) => Math.abs(s.openMin - open) + Math.abs(s.closeMin - close);
  const near = [...sets].sort((a, b) => away(a) - away(b))[0];
  if (!near) return null;
  const first = Math.min(...near.shifts.map((s) => s.startMin));
  const last = Math.max(...near.shifts.map((s) => s.endMin));
  const shifts = near.shifts
    .map((s) => {
      const startMin = s.startMin === first ? staffed[0] : Math.max(s.startMin, staffed[0]);
      const endMin = s.endMin === last ? staffed[1] : Math.min(s.endMin, staffed[1]);
      if (endMin - startMin >= minShiftMin) return { startMin, endMin };
      return endMin === staffed[1]
        ? { startMin: Math.max(staffed[0], endMin - minShiftMin), endMin }
        : { startMin, endMin: Math.min(staffed[1], startMin + minShiftMin) };
    })
    .filter((s) => s.endMin - s.startMin >= minShiftMin);
  return { shifts, exact: false };
}

/**
 * A first set to edit for the given store hours: opener, second, long closer and closer, plus a
 * midday shift when the day is too long for those to meet.
 */
export function starterSet(
  hours: { openMin: number; closeMin: number },
  staffing: { prepMin: number; closeoutMin: number },
): ShiftSet {
  const from = hours.openMin - staffing.prepMin;
  const to = hours.closeMin + staffing.closeoutMin;
  const shift = (startMin: number, endMin: number): ShiftSlot => ({ startMin: Math.max(from, startMin), endMin: Math.min(to, endMin) });
  const second = shift(from + 120, from + 360);
  const longCloser = shift(to - 330, to);
  const mid = second.endMin < longCloser.startMin ? [shift(from + 300, Math.max(from + 540, longCloser.startMin))] : [];
  return {
    openMin: hours.openMin,
    closeMin: hours.closeMin,
    shifts: [shift(from, from + 300), second, ...mid, longCloser, shift(to - 240, to)],
  };
}

/** The set's shifts nobody in `taken` already covers; each existing shift uses up the one it overlaps most (at least half). */
export function openSlots(shifts: readonly ShiftSlot[], taken: readonly ShiftSlot[]): ShiftSlot[] {
  const left = [...shifts];
  for (const t of taken) {
    const overlap = (s: ShiftSlot) => Math.min(s.endMin, t.endMin) - Math.max(s.startMin, t.startMin);
    const best = [...left].sort((a, b) => overlap(b) - overlap(a))[0];
    if (best && overlap(best) * 2 >= best.endMin - best.startMin) left.splice(left.indexOf(best), 1);
  }
  return left;
}

/**
 * Whose training shifts that day are extra to the set: what's left once everyone else, then the new
 * hires themselves, have covered its shifts. Without a set every training shift is extra.
 */
export function extraTrainees(
  set: readonly ShiftSlot[],
  regular: readonly ShiftSlot[],
  training: readonly (ShiftSlot & { employee: string })[],
): Set<string> {
  const out = new Set<string>();
  let left = openSlots(set, regular);
  for (const t of training) {
    const after = openSlots(left, [t]);
    if (after.length === left.length) out.add(t.employee);
    left = after;
  }
  return out;
}

export type FixedSlot = ShiftSlot & { iso: string; slot: string };

export type FixedWeekArgs = {
  slots: readonly FixedSlot[];
  roster: readonly Availability[];
  /** People with their own "At least … hours / week" (managers): met before everyone else's minimum. */
  ownMinimum: ReadonlySet<string>;
  /** Already committed this week. */
  weekHours: ReadonlyMap<string, number>;
  weekShifts: ReadonlyMap<string, number>;
  periodShifts: (iso: string) => ReadonlyMap<string, number>;
  busy: (iso: string) => ReadonlySet<string>;
  unavailable: (iso: string) => ReadonlyMap<string, Block[]>;
  /** What each person has in ADP that week, so a redraft takes as little as it can from anyone. */
  previous?: ReadonlyMap<string, readonly (ShiftSlot & { iso: string })[]>;
  staffedOn: (iso: string) => Staffed;
  meal: MealRule;
  /** Paid hours these shifts may add up to; lengthened shifts are paid for by trimming overlaps. */
  budgetHours?: number;
  minShiftMin: number;
  pins?: DraftPins;
  trainingLeft?: ReadonlyMap<string, TrainingLeft>;
};

type Span = ShiftSlot;

/**
 * Assigns every slot, in this order of importance: slots filled, people's own weekly minimums,
 * no more hours than the set has, everyone's minimum, people's own "About" targets, hours nobody
 * loses against ADP, then an even share. Starts greedy and improves by moving or swapping people
 * until nothing helps. Deterministic.
 */
export function assignFixedWeek(args: FixedWeekArgs): DraftShift[] {
  const { slots, meal } = args;
  const people = [...args.roster].sort((a, b) => a.employee.localeCompare(b.employee));
  const paid = (s: Span) => paidHours(s.startMin, s.endMin, meal);
  const kindOf = (s: FixedSlot) => shiftKindOf(s.startMin, s.endMin, args.staffedOn(s.iso));

  const free = (a: Availability, iso: string, s: Span) => {
    if (a.lastDay != null && iso > a.lastDay) return false;
    const [from, to] = freeSegment(s.startMin, s.endMin, args.unavailable(iso).get(a.employee));
    return (
      from === s.startMin && to === s.endMin &&
      shiftSpans(a, isoWeekdayMon0(iso)).some(([ws, we]) => ws <= s.startMin && s.endMin <= we)
    );
  };
  /** Longest version of a slot someone short of their own minimum can work without an unpaid meal. */
  const longest = (a: Availability, s: FixedSlot): Span => {
    const len = Math.min(meal.afterMin, a.maxShiftMin ?? Infinity);
    if (!args.ownMinimum.has(a.employee) || len <= s.endMin - s.startMin) return s;
    const staffed = args.staffedOn(s.iso);
    // The start is what staff plan around, so stretch the end; only a closer has to come in earlier.
    const later = { startMin: s.startMin, endMin: s.startMin + len };
    if (staffed && later.endMin <= staffed[1] && free(a, s.iso, later)) return later;
    const earlier = { startMin: s.endMin - len, endMin: s.endMin };
    return staffed && earlier.startMin >= staffed[0] && free(a, s.iso, earlier) ? earlier : s;
  };

  const can = people.map((a) =>
    slots.map(
      (s) =>
        !args.busy(s.iso).has(a.employee) &&
        s.endMin - s.startMin <= (a.maxShiftMin ?? Infinity) &&
        !isTrainingShift(args.trainingLeft?.get(a.employee), kindOf(s)) &&
        free(a, s.iso, s),
    ),
  );
  const base = slots.map(paid);
  const long = people.map((a) => slots.map((s) => paid(longest(a, s))));
  /** Hours a slot can grow without moving its fixed start. */
  const grows = people.map((a, p) => slots.map((s, i) => (longest(a, s).startMin === s.startMin ? long[p]![i]! - base[i]! : 0)));
  const before = people.map((a) => args.previous?.get(a.employee) ?? []);
  const beforeHours = before.map((list) => list.reduce((h, s) => h + paid(s), 0));

  /** Cost of one person's week, or null when it breaks a limit. */
  const personCost = (p: number, mine: number[]): number | null => {
    const a = people[p]!;
    if (new Set(mine.map((i) => slots[i]!.iso)).size < mine.length) return null;
    const had = args.weekHours.get(a.employee) ?? 0;
    const hours = had + mine.reduce((h, i) => h + base[i]!, 0);
    const count = (args.weekShifts.get(a.employee) ?? 0) + mine.length;
    if (mine.length) {
      if (hours > weekCap(a) + 0.01 || count > (a.maxShiftsPerWeek ?? DEFAULT_MAX_DAYS)) return null;
      const limit = a.maxShiftsPerPeriod;
      if (limit != null && mine.some((i) => (args.periodShifts(slots[i]!.iso).get(a.employee) ?? 0) + mine.length > limit)) return null;
    }
    const want = a.minWeekHours ?? 0;
    const reach = args.ownMinimum.has(a.employee) ? had + mine.reduce((h, i) => h + long[p]![i]!, 0) : hours;
    const got = Math.max(hours, Math.min(reach, want));
    const own = args.ownMinimum.has(a.employee);
    const early = Math.max(0, got - hours - mine.reduce((h, i) => h + grows[p]![i]!, 0));
    const short = Math.max(0, want - got - (own ? 0 : MINIMUM_SLACK));
    const lost = Math.max(0, beforeHours[p]! - got);
    const lostDays = before[p]!.filter((s) => !mine.some((i) => slots[i]!.iso === s.iso)).length;
    const moved = mine.reduce((m, i) => {
      const s = slots[i]!;
      const was = before[p]!.find((x) => x.iso === s.iso);
      return m + (was ? Math.abs(was.startMin - s.startMin) / 60 : 0);
    }, 0);
    return (
      short * (own ? 300_000 : 10_000) +
      early * 40 +
      // Stretched hours come on top of the set, so they count against the weekly cap.
      (got - hours) * 30_000 +
      (own ? 0 : Math.max(0, (a.targetWeekHours ?? 0) - got) * 400) +
      // Past their own minimum a manager's extra hours come out of someone else's week.
      (own ? Math.max(0, got - want) * 60 : 0) +
      // Squared, so one person never takes a big cut to spare others a small one.
      (own ? 0 : lost * 60 + lost ** 2 * 40) +
      lostDays * 10 +
      moved +
      (got / Math.max(1, weekCap(a))) ** 2 * 20
    );
  };

  const owner: number[] = slots.map(() => -1);
  const pinned = slots.map((s) => {
    const pin = args.pins?.get(s.slot);
    if (pin === undefined) return false;
    return pin === null || people.some((a) => a.employee === pin);
  });
  const weekOf = (p: number, own = owner) => own.flatMap((o, i) => (o === p ? [i] : []));
  slots.forEach((s, i) => {
    const pin = args.pins?.get(s.slot);
    const p = pin ? people.findIndex((a) => a.employee === pin) : -1;
    if (p < 0) return;
    if (can[p]![i] && personCost(p, [...weekOf(p), i]) != null) owner[i] = p;
    else pinned[i] = false;
  });

  const OPEN = 100_000_000;
  const costOf = (ps: number[], own: number[]): number | null => {
    let sum = 0;
    for (const p of new Set(ps)) {
      if (p < 0) continue;
      const c = personCost(p, weekOf(p, own));
      if (c == null) return null;
      sum += c;
    }
    return sum;
  };
  /** Applies the changes when they lower the total cost. */
  const attempt = (changes: [number, number][]): boolean => {
    if (changes.some(([i, p]) => pinned[i] || (p >= 0 && !can[p]![i]))) return false;
    const next = [...owner];
    for (const [i, p] of changes) next[i] = p;
    const touched = changes.flatMap(([i, p]) => [owner[i]!, p]);
    const was = costOf(touched, owner)! + changes.filter(([i]) => owner[i]! < 0).length * OPEN;
    const now = costOf(touched, next);
    if (now == null || now + changes.filter(([, p]) => p < 0).length * OPEN >= was - 1e-6) return false;
    changes.forEach(([i, p]) => (owner[i] = p));
    return true;
  };

  // Hardest slots first, so scarce people aren't spent on slots anyone could take.
  const order = slots.map((_, i) => i).sort((x, y) => can.filter((c) => c[x]).length - can.filter((c) => c[y]).length || x - y);
  for (const i of order) {
    if (pinned[i] || owner[i]! >= 0) continue;
    const best = people
      .flatMap((_, p) => {
        if (!can[p]![i]) return [];
        const now = personCost(p, [...weekOf(p), i]);
        return now == null ? [] : [{ p, add: now - personCost(p, weekOf(p))! }];
      })
      .sort((x, y) => x.add - y.add || x.p - y.p)[0];
    if (best) owner[i] = best.p;
  }
  const pairs = (): boolean => {
    let better = false;
    for (let i = 0; i < slots.length; i++) {
      for (let p = 0; p < people.length; p++) if (p !== owner[i] && attempt([[i, p]])) better = true;
      for (let j = 0; j < slots.length; j++) {
        if (i === j) continue;
        if (owner[i] !== owner[j] && attempt([[i, owner[j]!], [j, owner[i]!]])) better = true;
        // Someone new takes j while j's person moves to i.
        for (let p = 0; p < people.length; p++) if (p !== owner[j] && attempt([[i, owner[j]!], [j, p]])) better = true;
      }
    }
    return better;
  };
  /** Three people pass slots around: finds what no single move or swap can. */
  const rotations = (): boolean => {
    for (let i = 0; i < slots.length; i++) {
      for (let j = 0; j < slots.length; j++) {
        const pj = owner[j]!;
        if (j === i || pj < 0 || pj === owner[i] || !can[pj]![i]) continue;
        for (let k = 0; k < slots.length; k++) {
          const pk = owner[k]!;
          if (k === i || k === j || pk < 0 || pk === pj || !can[pk]![j]) continue;
          for (let p = 0; p < people.length; p++) {
            if (p !== pk && can[p]![k] && attempt([[i, pj], [j, pk], [k, p]])) return true;
          }
        }
      }
    }
    return false;
  };
  for (let round = 0; round < 200 && (pairs() || rotations()); round++);

  const spans: Span[] = slots.map((s) => ({ startMin: s.startMin, endMin: s.endMin }));
  people.forEach((a, p) => {
    if (!args.ownMinimum.has(a.employee)) return;
    let hours = (args.weekHours.get(a.employee) ?? 0) + weekOf(p).reduce((h, i) => h + base[i]!, 0);
    const want = Math.min(a.minWeekHours ?? 0, weekCap(a));
    for (const i of weekOf(p).sort((x, y) => grows[p]![y]! - grows[p]![x]! || x - y)) {
      const short = want - hours;
      if (short <= 0.01) break;
      const max = longest(a, slots[i]!);
      const add = Math.min(Math.ceil((short * 60) / GRID) * GRID, max.endMin - max.startMin - (slots[i]!.endMin - slots[i]!.startMin));
      if (add <= 0) continue;
      spans[i] =
        max.startMin < slots[i]!.startMin
          ? { startMin: slots[i]!.startMin - add, endMin: slots[i]!.endMin }
          : { startMin: slots[i]!.startMin, endMin: slots[i]!.endMin + add };
      hours += paid(spans[i]!) - base[i]!;
    }
  });

  const hoursOf = (p: number) => (args.weekHours.get(people[p]!.employee) ?? 0) + weekOf(p).reduce((h, i) => h + paid(spans[i]!), 0);
  const onAt = (i: number, m: number) => slots.filter((s, k) => s.iso === slots[i]!.iso && spans[k]!.startMin <= m && m < spans[k]!.endMin).length;
  /** Minutes someone would be alone in a row if slot `i` gave up the half hour from `t`; null when nobody would be left. */
  const aloneAfter = (i: number, t: number): number | null => {
    const left = Math.min(onAt(i, t), onAt(i, t + STEP)) - 1;
    if (left < 1) return null;
    if (left > 1) return 0;
    let [from, to] = [t, t + GRID];
    while (onAt(i, from - STEP) === 1) from -= STEP;
    while (onAt(i, to) === 1) to += STEP;
    return to - from;
  };
  let over = spans.reduce((h, s) => h + paid(s), 0) - (args.budgetHours ?? Infinity);
  while (over > 0.01) {
    const best = spans
      .flatMap((s, i) => {
        const p = owner[i]!;
        if (pinned[i] || (p >= 0 && args.ownMinimum.has(people[p]!.employee)) || s.endMin - s.startMin - GRID < args.minShiftMin) return [];
        const spare = p < 0 ? Infinity : hoursOf(p) - Math.max(people[p]!.minWeekHours ?? 0, people[p]!.targetWeekHours ?? 0);
        return [
          { i, spare, alone: aloneAfter(i, s.endMin - GRID), to: { startMin: s.startMin, endMin: s.endMin - GRID } },
          { i, spare, alone: aloneAfter(i, s.startMin), to: { startMin: s.startMin + GRID, endMin: s.endMin } },
        ].flatMap((x) => (x.alone != null && x.alone <= MAX_ALONE ? [{ ...x, alone: x.alone }] : []));
      })
      .sort((x, y) => x.alone - y.alone || y.spare - x.spare || x.i - y.i)[0];
    if (!best) break;
    over -= paid(spans[best.i]!) - paid(best.to);
    spans[best.i] = best.to;
  }

  return slots.map((s, i): DraftShift => {
    const p = owner[i]!;
    const others = people.flatMap((a, q): ShiftOption[] => {
      if (q === p || !can[q]![i] || personCost(q, [...weekOf(q), i]) == null) return [];
      const weekHours = (args.weekHours.get(a.employee) ?? 0) + weekOf(q).reduce((h, k) => h + paid(spans[k]!), 0);
      return [{ employee: a.employee, startMin: s.startMin, endMin: s.endMin, hours: base[i]!, trimmed: false, weekHours, cap: weekCap(a), target: a.targetWeekHours }];
    });
    const hours = paid(spans[i]!);
    const mine: ShiftOption[] = p < 0 ? [] : [{ employee: people[p]!.employee, ...spans[i]!, hours, trimmed: false, cap: weekCap(people[p]!), target: people[p]!.targetWeekHours }];
    return {
      date: s.iso,
      kind: kindOf(s),
      ...spans[i]!,
      hours,
      employee: p < 0 ? null : people[p]!.employee,
      trimmed: false,
      slot: s.slot,
      options: [...mine, ...others.sort((x, y) => (x.weekHours ?? 0) - (y.weekHours ?? 0)), { employee: null, startMin: s.startMin, endMin: s.endMin, hours: base[i]!, trimmed: false }],
      ...(pinned[i] ? { picked: true } : {}),
    };
  });
}
