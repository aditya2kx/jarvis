/**
 * Operator rules that shape the needed headcount + draft (Issue #337).
 * Day rules replace the computed need inside their window (later rules win);
 * staff rules steer who gets draft shifts.
 */

import { isoWeekdayMon0 } from "@/lib/labor/staffing-need";
import type { UnavailabilityInput } from "@/lib/labor/unavailability";

/** How a day rule treats frozen delivery days. */
export type DeliveryMode = "any" | "only" | "skip";

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;

export type DayRule = {
  id: string;
  /** Weekdays the rule covers, Mon = 0 … Sun = 6 (sorted, at least one). */
  days: number[];
  delivery: DeliveryMode;
  fromMin: number;
  toMin: number;
  people: number;
};

export type StaffRuleKind =
  | "target_week_hours"
  | "max_day_hours"
  | "min_shifts_per_week"
  | "min_week_hours"
  | "max_shifts_per_week"
  | "max_shifts_per_period"
  | "last_day"
  | "unavailable"
  | "shift_windows";

export type TimeWindow = { fromMin: number; toMin: number };

export type StaffRule = {
  id: string;
  employee: string;
  kind: StaffRuleKind;
  value: number;
  /** `last_day`: final working day. `unavailable`: first day off. (YYYY-MM-DD) */
  date?: string;
  /** `unavailable` only: last day off, inclusive (defaults to `date`). */
  endDate?: string;
  /** `shift_windows` only: each shift must fit entirely inside one of these. */
  windows?: TimeWindow[];
  /** `shift_windows` only: weekdays it applies to, Mon = 0 (sorted, at least one). */
  days?: number[];
};

/** A person's shifts must fit inside one window on these weekdays (later rules win per weekday). */
export type ShiftWindowRule = { days: number[]; windows: [number, number][] };

export type StaffLimits = {
  targetWeekHours?: number;
  /** This person's longest shift in minutes (replaces the store-wide longest shift). */
  maxShiftMin?: number;
  /** Fewest shifts a week before regulars take more (replaces the store-wide minimum). */
  minWeekShifts?: number;
  /** Fewest paid hours a week before others take more (soft; replaces the store-wide minimum). */
  minWeekHours?: number;
  /** Most shifts a week. */
  maxShiftsPerWeek?: number;
  maxShiftsPerPeriod?: number;
  lastDay?: string;
  shiftWindows?: ShiftWindowRule[];
};

/** Store-wide basics behind the needed headcount and the draft. */
export type StaffingBasics = {
  /** Orders one person handles in an hour; need = ⌈typical orders ÷ this⌉. */
  ordersPerPerson: number;
  /** Use the orders one person handled alone in recent weeks instead of `ordersPerPerson` (when history has enough solo hours). */
  autoOrdersPerPerson: boolean;
  /** Fewest people on the floor while staffed. */
  minPeople: number;
  /**
   * Two on the floor unless that hour's typical orders are at most this (then `minPeople`);
   * null = off (the floor is just `minPeople`).
   */
  soloMaxOrders: number | null;
  /** Shortest stretch anyone works alone; shorter solo stretches get a second person. */
  soloMinMin: number;
  /** Weekly cap on labor cost as a share of forecast net sales; null = the weekly hours goal caps the draft. */
  laborCapPct: number | null;
  /** A fixed weekly hours cap, for a store with no sales history to take a % of. Used when no labor % cap is set. */
  capHoursWeek: number | null;
  /**
   * The labor cap is hard (Issue #596): nothing drafts past it except `minPeople` on the floor, and
   * weeks ADP has over it get suggested cuts. Off = day rules and the solo rule are always drafted.
   */
  hardCap: boolean;
  /**
   * Weights for the last N weeks' order volume (most recent first) vs the 8-week average —
   * scales the 8-week hourly pattern. null = the plain 8-week median.
   */
  trendWeights: number[] | null;
  /** Staffed window (first clock-in → end of closing duties), minute of day — only when Square hours are unavailable. */
  openMin: number;
  closeMin: number;
  /** Staff arrive this long before the store's Square opening time… */
  prepMin: number;
  /** …and stay this long after its closing time. */
  closeoutMin: number;
  /** Hours for given dates that replace Square's weekly hours: holidays, and new regular hours from a date. */
  hoursChanges: HoursChange[];
  /** Shortest shift the draft proposes. */
  minShiftMin: number;
  /** Longest shift the draft proposes ("need" shift times only). */
  maxShiftMin: number;
  /**
   * "history": shifts fit past ADP open/mid/close blocks (handover ~2 PM).
   * "need": shifts start when someone is first short and run until the need
   * ends, split evenly when longer than `maxShiftMin`.
   * "fixed": the same shifts every day from `shiftSets`, assigned across the whole week.
   */
  shiftTimes: ShiftTimes;
  /** "fixed" shift times: one set per store hours, so starts move only when the hours do. */
  shiftSets: ShiftSet[];
  /** Minutes someone arriving overlaps someone leaving, so handovers are staggered. */
  handoverOverlapMin: number;
  /** Most hours anyone is drafted to in a week (scheduled + draft); a person's target rule overrides it. */
  maxWeekHours: number;
  /** Most hours a week during someone's first month from their first ADP shift (Issue #539); null = off. */
  firstMonthWeekHours: number | null;
  /** Everyone available gets at least this many shifts a week before regulars take more (0 = off). */
  minWeekShifts: number;
  /** Everyone available is drafted to at least this many paid hours a week, when the cap allows (soft; 0 = off). */
  minWeekHours: number;
  /** ADP meal policy: shifts longer than `mealAfterMin` lose `unpaidMealMin` of paid time. */
  unpaidMealMin: number;
  mealAfterMin: number;
  training: TrainingRules;
};

/**
 * New hires work only beside experienced staff until they've done enough supervised openers and
 * closers (Issue #450). One-time, not per week.
 */
export type TrainingRules = {
  openShifts: number;
  closeShifts: number;
  /** Mids beside experienced staff before a new hire takes mids with anyone (done once openers and closers are). */
  midShifts: number;
  /** Minutes an experienced person must overlap each training shift. */
  overlapMin: number;
  /** New hires who may shadow the same experienced shift at once. */
  traineesPerTrainer: number;
  /** Canonical names of the people new hires train with. */
  experienced: string[];
  /** Experienced staff who train only openers or only closers (absent = both); trained on that kind themselves. */
  trainsOnly: Record<string, TrainKind>;
  /** New hires the operator marked as already trained — no supervision needed. */
  trained: string[];
  /** New hires marked trained on one kind only (`trained` covers both). */
  trainedOnly: Record<string, TrainKind>;
  /** Training shifts count toward need, so need shifts beside them shorten (off = on top of need). */
  countTowardNeed: boolean;
};

export type TrainKind = "open" | "close";

export type ShiftTimes = "history" | "need" | "fixed";

export type ShiftSlot = { startMin: number; endMin: number };

/** The shifts a store runs every day it is open `openMin`–`closeMin` — its minimum staffing. */
export type ShiftSet = { openMin: number; closeMin: number; shifts: ShiftSlot[] };

export type ScheduleRules = { staffing: StaffingBasics; dayRules: DayRule[]; staffRules: StaffRule[] };

/** One day's opening hours, minute of day; null = closed. */
export type OpenHours = { openMin: number; closeMin: number } | null;

/**
 * Store hours for a stretch of dates. Square holds one set of weekly hours and no dates, so a
 * holiday or a future change can't be read from it.
 */
export type HoursChange = {
  id: string;
  /** First and last date (YYYY-MM-DD, inclusive); `to` null = from then on. */
  from: string;
  to: string | null;
  /** Weekdays it covers, Mon = 0 (sorted, at least one). */
  days: number[];
  /** null = closed. */
  open: OpenHours;
  note: string;
};

/** The store's opening hours per weekday (Mon = 0) from Square. Read at page load, never saved in the rules. */
export type StoreHours = {
  days: OpenHours[];
  /** "square" = read live; "snapshot" = the nightly copy, because Square couldn't be reached. */
  source: "square" | "snapshot";
  /** When Square was read, or the date of the copy. */
  asOf: string;
  /** The latest change in the nightly copies (last 60 days): the day it was seen and the hours before. */
  changed: { on: string; before: OpenHours[] } | null;
};

/**
 * The dated hours that apply on `iso`, if any. The shortest stretch wins, so a holiday beats the
 * regular hours around it; between two open-ended changes, the later start.
 */
export function hoursChangeOn(changes: readonly HoursChange[], iso: string): HoursChange | null {
  const day = iso.slice(0, 10);
  const length = (c: HoursChange) => (c.to ? Date.parse(c.to) - Date.parse(c.from) : Infinity);
  return changes
    .filter((c) => ISO_DATE.test(c.from) && c.from <= day && (!c.to || day <= c.to) && c.days.includes(isoWeekdayMon0(day)))
    .reduce<HoursChange | null>((best, c) => {
      if (!best) return c;
      const [a, b] = [length(c), length(best)];
      return a < b || (a === b && c.from >= best.from) ? c : best;
    }, null);
}

/** Opening hours on a date: a dated change, else Square's for that weekday; null = closed, undefined = unknown. */
export function openHoursOn(s: StaffingBasics, hours: StoreHours | null | undefined, iso: string): OpenHours | undefined {
  const change = hoursChangeOn(s.hoursChanges, iso);
  return change ? change.open : hours?.days[isoWeekdayMon0(iso.slice(0, 10))];
}

const aroundOpen = (s: StaffingBasics, d: NonNullable<OpenHours>): [number, number] => [
  Math.max(0, d.openMin - s.prepMin),
  Math.min(24 * 60, d.closeMin + s.closeoutMin),
];

/** First clock-in → end of closing duties on a date; null when the store is closed. */
export function staffedOn(s: StaffingBasics, hours: StoreHours | null | undefined, iso: string): [number, number] | null {
  const d = openHoursOn(s, hours, iso);
  if (d === undefined) return [s.openMin, s.closeMin];
  return d && aroundOpen(s, d);
}

/** First clock-in → end of closing duties for a usual weekday (Square's hours); null when the store is closed. */
export function staffedWindow(
  s: StaffingBasics,
  hours: StoreHours | null | undefined,
  weekday: number,
): [number, number] | null {
  if (!hours) return [s.openMin, s.closeMin];
  const d = hours.days[weekday];
  if (!d) return null;
  return aroundOpen(s, d);
}

/** One saved, immutable version of a store's rules (labor_schedule_rules row). */
export type RulesVersion = {
  version: number;
  rules: ScheduleRules;
  /** False for versions saved before staffing basics existed (they load the defaults). */
  savedStaffing: boolean;
  note: string | null;
  createdBy: string;
  createdAt: string;
};

export const DEFAULT_TRAINING: TrainingRules = {
  openShifts: 2,
  closeShifts: 2,
  midShifts: 1,
  overlapMin: 180,
  traineesPerTrainer: 2,
  experienced: [],
  trainsOnly: {},
  trained: [],
  trainedOnly: {},
  countTowardNeed: true,
};

/** ADP's shortest regular shift is 4.5 h (4:00–8:30 PM closer). */
export const DEFAULT_STAFFING: StaffingBasics = {
  ordersPerPerson: 4,
  autoOrdersPerPerson: false,
  minPeople: 1,
  soloMaxOrders: null,
  soloMinMin: 60,
  laborCapPct: null,
  capHoursWeek: null,
  hardCap: false,
  trendWeights: null,
  openMin: 6 * 60 + 30,
  closeMin: 20 * 60 + 30,
  prepMin: 30,
  closeoutMin: 30,
  hoursChanges: [],
  minShiftMin: 270,
  maxShiftMin: 8 * 60,
  shiftTimes: "history",
  shiftSets: [],
  handoverOverlapMin: 0,
  maxWeekHours: 40,
  firstMonthWeekHours: 20,
  minWeekShifts: 0,
  minWeekHours: 0,
  unpaidMealMin: 30,
  mealAfterMin: 6 * 60,
  training: DEFAULT_TRAINING,
};

export const DEFAULT_RULES: ScheduleRules = {
  staffing: DEFAULT_STAFFING,
  dayRules: [
    {
      id: "closing-duties",
      days: [...ALL_DAYS],
      delivery: "any",
      fromMin: 19 * 60 + 30,
      toMin: 20 * 60 + 30,
      people: 2,
    },
  ],
  staffRules: [],
};

export function dayRuleApplies(rule: DayRule, iso: string, deliveryDates: ReadonlySet<string>): boolean {
  const day = iso.slice(0, 10);
  const isDelivery = deliveryDates.has(day);
  if (rule.delivery === "only" && !isDelivery) return false;
  if (rule.delivery === "skip" && isDelivery) return false;
  return rule.days.includes(isoWeekdayMon0(day));
}

export type DayRuleConflict = { a: string; b: string; days: number[]; fromMin: number; toMin: number };

/** Pairs of day rules that would both claim the same day and minute (an "only" and a "skip" delivery rule never share a day). */
export function dayRuleConflicts(rules: readonly DayRule[]): DayRuleConflict[] {
  const out: DayRuleConflict[] = [];
  rules.forEach((a, i) => {
    for (const b of rules.slice(i + 1)) {
      const modes = new Set([a.delivery, b.delivery]);
      if (modes.has("only") && modes.has("skip")) continue;
      const days = a.days.filter((d) => b.days.includes(d));
      const fromMin = Math.max(a.fromMin, b.fromMin);
      const toMin = Math.min(a.toMin, b.toMin);
      if (days.length && fromMin < toMin) out.push({ a: a.id, b: b.id, days, fromMin, toMin });
    }
  });
  return out;
}

export type UncoveredGroup = { days: number[]; windows: [number, number][] };
export type UncoveredWindows = { deliveryDays: boolean; groups: UncoveredGroup[] };

/**
 * Staffed time no day rule covers (the order-based need applies there), weekdays
 * with identical gaps grouped. Delivery days get their own list only when a rule
 * treats them differently.
 */
export function uncoveredWindows(
  rules: readonly DayRule[],
  staffing: StaffingBasics,
  hours?: StoreHours | null,
): UncoveredWindows[] {
  const forKind = (deliveryDays: boolean): UncoveredGroup[] => {
    const skip: DeliveryMode = deliveryDays ? "skip" : "only";
    const groups = new Map<string, UncoveredGroup>();
    for (const d of ALL_DAYS) {
      const covering = rules.filter((r) => r.delivery !== skip && r.days.includes(d));
      const staffed = staffedWindow(staffing, hours, d);
      let gaps: [number, number][] = staffed ? [staffed] : [];
      for (const r of covering) {
        gaps = gaps.flatMap(([s, e]): [number, number][] =>
          r.toMin <= s || r.fromMin >= e
            ? [[s, e]]
            : [
                ...(r.fromMin > s ? [[s, r.fromMin] as [number, number]] : []),
                ...(r.toMin < e ? [[r.toMin, e] as [number, number]] : []),
              ],
        );
      }
      const key = JSON.stringify(gaps);
      const g = groups.get(key) ?? groups.set(key, { days: [], windows: gaps }).get(key)!;
      g.days.push(d);
    }
    return [...groups.values()];
  };
  const regular = forKind(false);
  if (!rules.some((r) => r.delivery !== "any")) return [{ deliveryDays: false, groups: regular }];
  const delivery = forKind(true);
  const same = JSON.stringify(delivery) === JSON.stringify(regular);
  return same
    ? [{ deliveryDays: false, groups: regular }]
    : [
        { deliveryDays: false, groups: regular },
        { deliveryDays: true, groups: delivery },
      ];
}

/** "Every day", "Weekdays", "Weekends" or "Mon, Wed, Fri". */
export function daysLabel(days: readonly number[]): string {
  const key = [...days].sort().join("");
  if (key === "0123456") return "Every day";
  if (key === "01234") return "Weekdays";
  if (key === "56") return "Weekends";
  return [...days].sort().map((d) => DAY_NAMES[d]).join(", ");
}

export const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** Versions saved before multi-day rules stored one `scope` + `exceptDelivery`. */
const LEGACY_SCOPE_DAYS: Record<string, number[]> = {
  all: [...ALL_DAYS],
  delivery: [...ALL_DAYS],
  weekdays: [0, 1, 2, 3, 4],
  weekends: [5, 6],
  ...Object.fromEntries(ALL_DAYS.map((d) => [String(d), [d]])),
};

function parseDays(r: { days?: unknown; scope?: unknown }): number[] | null {
  if (Array.isArray(r.days)) {
    const days = [...new Set(r.days)].filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6);
    return days.length && days.length === r.days.length ? days.sort() : null;
  }
  return LEGACY_SCOPE_DAYS[String(r.scope)] ?? null;
}

function parseDelivery(r: { delivery?: unknown; scope?: unknown; exceptDelivery?: unknown }): DeliveryMode | null {
  if (r.delivery !== undefined) return DELIVERY_MODES.has(String(r.delivery)) ? (r.delivery as DeliveryMode) : null;
  if (r.scope === "delivery") return "only";
  return r.exceptDelivery ? "skip" : "any";
}

export function applyDayRules(
  iso: string,
  mins: number[],
  need: number[],
  dayRules: DayRule[],
  deliveryDates: ReadonlySet<string>,
): number[] {
  const rules = dayRules.filter((r) => r.toMin > r.fromMin && dayRuleApplies(r, iso, deliveryDates));
  return need.map((n, i) => {
    const t = mins[i]!;
    const r = rules.findLast((x) => t >= x.fromMin && t < x.toMin);
    return r ? Math.max(0, r.people) : n;
  });
}

/**
 * Everyone's limits with one person's own rules on top. Their own weekly minimum also lifts the
 * common weekly max when it is higher.
 */
export function withOwnLimits(
  common: Pick<StaffingBasics, "maxWeekHours" | "minWeekShifts" | "minWeekHours">,
  own: StaffLimits | undefined,
): StaffLimits & { maxWeekHours: number } {
  return {
    minWeekShifts: common.minWeekShifts,
    minWeekHours: common.minWeekHours,
    ...own,
    maxWeekHours: Math.max(common.maxWeekHours, own?.minWeekHours ?? 0),
  };
}

/** Per-employee limits derived from staff rules (last rule of a kind wins). */
export function staffLimits(rules: StaffRule[]): Map<string, StaffLimits> {
  const out = new Map<string, StaffLimits>();
  for (const r of rules) {
    if (!r.employee) continue;
    const cur = out.get(r.employee) ?? {};
    if (r.kind === "unavailable") continue;
    if (r.kind === "shift_windows") {
      if (r.windows?.length && r.days?.length) {
        const rule = { days: r.days, windows: r.windows.map((w): [number, number] => [w.fromMin, w.toMin]) };
        cur.shiftWindows = [...(cur.shiftWindows ?? []), rule];
      }
    } else if (r.kind === "last_day") {
      if (r.date && ISO_DATE.test(r.date)) cur.lastDay = r.date;
    } else if (!(r.value >= 0)) continue;
    else if (r.kind === "target_week_hours") cur.targetWeekHours = r.value;
    else if (r.kind === "max_day_hours") cur.maxShiftMin = Math.round(r.value * 60);
    else if (r.kind === "min_shifts_per_week") cur.minWeekShifts = r.value;
    else if (r.kind === "min_week_hours") cur.minWeekHours = r.value;
    else if (r.kind === "max_shifts_per_week") cur.maxShiftsPerWeek = r.value;
    else cur.maxShiftsPerPeriod = r.value;
    out.set(r.employee, cur);
  }
  return out;
}

/** People whose last working day is before `todayIso` — gone, even while ADP still lists them as Active. */
export function pastLastDay(rules: StaffRule[], todayIso: string): Set<string> {
  const lastDay = new Map<string, string>();
  for (const r of rules) if (r.kind === "last_day" && r.date) lastDay.set(r.employee, r.date);
  return new Set([...lastDay].filter(([, d]) => d < todayIso).map(([employee]) => employee));
}

/**
 * Rules without inactive people. Anyone ADP doesn't list as Active loses every staff rule and
 * training mention; anyone past their last day keeps only that rule, which holds them off until
 * ADP terminates them. Returns `rules` itself when nothing changes.
 */
export function dropInactiveStaff(rules: ScheduleRules, adpActive: ReadonlySet<string>, todayIso: string): ScheduleRules {
  const gone = pastLastDay(rules.staffRules, todayIso);
  const keep = (name: string) => adpActive.has(name) && !gone.has(name);
  const staffRules = rules.staffRules.filter(
    (r) => !r.employee || keep(r.employee) || (r.kind === "last_day" && adpActive.has(r.employee)),
  );
  const t = rules.staffing.training;
  const pick = <T>(rec: Record<string, T>) => Object.fromEntries(Object.entries(rec).filter(([name]) => keep(name)));
  const training: TrainingRules = {
    ...t,
    experienced: t.experienced.filter(keep),
    trained: t.trained.filter(keep),
    trainsOnly: pick(t.trainsOnly),
    trainedOnly: pick(t.trainedOnly),
  };
  const same =
    staffRules.length === rules.staffRules.length &&
    training.experienced.length === t.experienced.length &&
    training.trained.length === t.trained.length &&
    Object.keys(training.trainsOnly).length === Object.keys(t.trainsOnly).length &&
    Object.keys(training.trainedOnly).length === Object.keys(t.trainedOnly).length;
  return same ? rules : { ...rules, staffRules, staffing: { ...rules.staffing, training } };
}

const DELIVERY_MODES = new Set<string>(["any", "only", "skip"]);
const KINDS = new Set<string>([
  "target_week_hours",
  "max_day_hours",
  "min_shifts_per_week",
  "min_week_hours",
  "max_shifts_per_week",
  "max_shifts_per_period",
  "last_day",
  "unavailable",
  "shift_windows",
]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (v: string) => ISO_DATE.test(v) && !Number.isNaN(Date.parse(v));
const isMin = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 24 * 60;

/** Validate untrusted JSON (a saved version or a client save) into ScheduleRules; throws on bad shape. */
export function parseScheduleRules(raw: unknown): ScheduleRules {
  const obj = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<ScheduleRules> | null;
  if (!obj || !Array.isArray(obj.dayRules) || !Array.isArray(obj.staffRules)) {
    throw new Error("Rules must have dayRules and staffRules lists");
  }
  const dayRules = (obj.dayRules as unknown[]).map((raw, i): DayRule => {
    const r = (raw ?? {}) as Record<string, unknown> & Partial<DayRule>;
    const days = parseDays(r);
    const delivery = parseDelivery(r);
    if (!days || !delivery) throw new Error(`Day rule ${i + 1}: pick at least one day`);
    if (!isMin(r.fromMin) || !isMin(r.toMin) || r.toMin <= r.fromMin) {
      throw new Error(`Day rule ${i + 1}: needs a from time before the to time`);
    }
    if (!Number.isInteger(r.people) || r.people! < 0 || r.people! > 20) {
      throw new Error(`Day rule ${i + 1}: people must be a whole number 0–20`);
    }
    return {
      id: String(r.id || `day-${i}`),
      days,
      delivery,
      fromMin: r.fromMin,
      toMin: r.toMin,
      people: r.people!,
    };
  });
  const staffRules = obj.staffRules.map((r, i): StaffRule => {
    if (!r?.employee || !KINDS.has(String(r.kind))) {
      throw new Error(`Staff rule ${i + 1}: needs an employee and a rule type`);
    }
    const base = { id: String(r.id || `staff-${i}`), employee: String(r.employee), kind: r.kind };
    if (r.kind === "last_day") {
      if (!ISO_DATE.test(String(r.date ?? ""))) throw new Error(`Staff rule ${i + 1}: last day needs a date`);
      return { ...base, value: 0, date: String(r.date) };
    }
    if (r.kind === "unavailable") {
      const from = String(r.date ?? "");
      const to = String(r.endDate || from);
      if (!ISO_DATE.test(from) || !ISO_DATE.test(to) || to < from) {
        throw new Error(`Staff rule ${i + 1}: unavailable needs a from date on or before the to date`);
      }
      return { ...base, value: 0, date: from, endDate: to };
    }
    if (r.kind === "shift_windows") {
      const days = parseDays(r as Record<string, unknown>);
      const windows = Array.isArray(r.windows) ? r.windows : [];
      if (!days) throw new Error(`Staff rule ${i + 1}: shift windows need at least one day`);
      if (!windows.length || windows.length > 4 || windows.some((w) => !isMin(w?.fromMin) || !isMin(w?.toMin) || w.toMin <= w.fromMin)) {
        throw new Error(`Staff rule ${i + 1}: shift windows need 1–4 windows, each with a from time before the to time`);
      }
      return {
        ...base,
        value: 0,
        days,
        windows: windows.map((w) => ({ fromMin: w.fromMin, toMin: w.toMin })).sort((a, b) => a.fromMin - b.fromMin),
      };
    }
    if (!(Number(r.value) >= 0) || Number(r.value) > 80) {
      throw new Error(`Staff rule ${i + 1}: value must be 0–80`);
    }
    return { ...base, value: Number(r.value) };
  });
  return { staffing: parseStaffing(obj.staffing), dayRules, staffRules };
}

/**
 * A `?rules=` link (base64url JSON: staffing fields and/or rule lists) layered on `base` and
 * validated like a save; null when it doesn't decode or parse. Lets a read-only preview open with
 * proposed rules as unsaved edits. Staff rules in the patch upsert by `id` so the link can stay
 * short (IAP sign-in on phones drops very long query strings).
 */
export function rulesFromPatch(base: ScheduleRules, encoded: string): ScheduleRules | null {
  try {
    const json = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    const patch = JSON.parse(json) as Partial<Omit<ScheduleRules, "staffing">> & { staffing?: Partial<StaffingBasics> };
    let staffRules = base.staffRules;
    if (patch.staffRules) {
      const byId = new Map(base.staffRules.map((r) => [r.id, r]));
      for (const r of patch.staffRules) byId.set(r.id, r);
      staffRules = [...byId.values()];
    }
    return parseScheduleRules({
      dayRules: patch.dayRules ?? base.dayRules,
      staffRules,
      staffing: { ...base.staffing, ...patch.staffing },
    });
  } catch {
    return null;
  }
}

/** Versions saved before staffing basics existed load with the defaults. */
function parseStaffing(raw: unknown): StaffingBasics {
  if (raw == null) return DEFAULT_STAFFING;
  const s = raw as Partial<StaffingBasics>;
  const opp = Number(s.ordersPerPerson);
  if (!(opp >= 1 && opp <= 30)) throw new Error("Orders per person must be between 1 and 30");
  if (!Number.isInteger(s.minPeople) || s.minPeople! < 0 || s.minPeople! > 10) {
    throw new Error("Minimum people must be a whole number 0–10");
  }
  if (!isMin(s.openMin) || !isMin(s.closeMin) || s.closeMin <= s.openMin) {
    throw new Error("Staffed hours need a start before the end");
  }
  const prepMin = s.prepMin ?? DEFAULT_STAFFING.prepMin;
  const closeoutMin = s.closeoutMin ?? DEFAULT_STAFFING.closeoutMin;
  for (const v of [prepMin, closeoutMin]) {
    if (!Number.isInteger(v) || v < 0 || v > 180 || v % 15) {
      throw new Error("Time before open and after close must be 0–3 hours in 15-minute steps");
    }
  }
  if (!Number.isInteger(s.minShiftMin) || s.minShiftMin! < 60 || s.minShiftMin! > 12 * 60) {
    throw new Error("Shortest shift must be 1–12 hours");
  }
  // Both arrived after v7; older versions load the defaults.
  const maxShiftMin = s.maxShiftMin ?? DEFAULT_STAFFING.maxShiftMin;
  if (!Number.isInteger(maxShiftMin) || maxShiftMin < s.minShiftMin! || maxShiftMin > 16 * 60) {
    throw new Error("Longest shift must be at least the shortest shift and at most 16 hours");
  }
  const shiftTimes = s.shiftTimes ?? DEFAULT_STAFFING.shiftTimes;
  if (shiftTimes !== "history" && shiftTimes !== "need" && shiftTimes !== "fixed") {
    throw new Error("Shift times must be history, need or fixed");
  }
  const shiftSets = parseShiftSets(s.shiftSets);
  if (shiftTimes === "fixed" && !shiftSets.length) throw new Error("Fixed shifts need at least one shift set");
  const handoverOverlapMin = s.handoverOverlapMin ?? DEFAULT_STAFFING.handoverOverlapMin;
  if (!Number.isInteger(handoverOverlapMin) || handoverOverlapMin < 0 || handoverOverlapMin > 180 || handoverOverlapMin % 15) {
    throw new Error("Handover overlap must be 0–3 hours in 15-minute steps");
  }
  const maxWeekHours = s.maxWeekHours ?? DEFAULT_STAFFING.maxWeekHours;
  if (!(maxWeekHours >= 1 && maxWeekHours <= 80)) throw new Error("Most hours per person must be 1–80");
  // Issue #539: older versions get the 20h default (the rule applies from its start, not from a save).
  const firstMonthWeekHours = s.firstMonthWeekHours === undefined ? DEFAULT_STAFFING.firstMonthWeekHours : s.firstMonthWeekHours;
  if (firstMonthWeekHours != null && !(firstMonthWeekHours >= 1 && firstMonthWeekHours <= 80)) {
    throw new Error("First-month hours must be 1–80 a week");
  }
  const minWeekShifts = s.minWeekShifts ?? DEFAULT_STAFFING.minWeekShifts;
  if (!Number.isInteger(minWeekShifts) || minWeekShifts < 0 || minWeekShifts > 7) {
    throw new Error("Fewest shifts per person must be a whole number 0–7");
  }
  const minWeekHours = s.minWeekHours ?? DEFAULT_STAFFING.minWeekHours;
  if (!Number.isInteger(minWeekHours) || minWeekHours < 0 || minWeekHours > 60) {
    throw new Error("Fewest hours per person must be a whole number 0–60");
  }
  const hardCap = s.hardCap ?? DEFAULT_STAFFING.hardCap;
  if (typeof hardCap !== "boolean") throw new Error("Hard cap must be on or off");
  const autoOrdersPerPerson = s.autoOrdersPerPerson ?? DEFAULT_STAFFING.autoOrdersPerPerson;
  if (typeof autoOrdersPerPerson !== "boolean") throw new Error("Orders per person from history must be on or off");
  const unpaidMealMin = s.unpaidMealMin ?? DEFAULT_STAFFING.unpaidMealMin;
  if (!Number.isInteger(unpaidMealMin) || unpaidMealMin < 0 || unpaidMealMin > 90) {
    throw new Error("Unpaid meal must be 0–90 minutes");
  }
  const mealAfterMin = s.mealAfterMin ?? DEFAULT_STAFFING.mealAfterMin;
  if (!Number.isInteger(mealAfterMin) || mealAfterMin < 0 || mealAfterMin > 12 * 60) {
    throw new Error("Meal applies to shifts of 0–12 hours");
  }
  // Issue #512: absent in older versions, which keep the weekly hours goal and the plain 8-week median.
  const soloMaxOrders = s.soloMaxOrders ?? null;
  if (soloMaxOrders != null && !(soloMaxOrders >= 0 && soloMaxOrders <= 30)) {
    throw new Error("Working alone must allow 0–30 orders an hour");
  }
  const soloMinMin = s.soloMinMin ?? DEFAULT_STAFFING.soloMinMin;
  if (!Number.isInteger(soloMinMin) || soloMinMin < 0 || soloMinMin > 240 || soloMinMin % 15) {
    throw new Error("Shortest time alone must be 0–4 hours in 15-minute steps");
  }
  const laborCapPct = s.laborCapPct ?? null;
  if (laborCapPct != null && !(laborCapPct >= 0.05 && laborCapPct <= 1)) {
    throw new Error("Labor cap must be 5–100% of forecast sales");
  }
  const capHoursWeek = s.capHoursWeek ?? null;
  if (capHoursWeek != null && !(capHoursWeek >= 1 && capHoursWeek <= 2000)) {
    throw new Error("Weekly hours cap must be 1–2000");
  }
  const trendWeights = s.trendWeights ?? null;
  if (
    trendWeights != null &&
    (!Array.isArray(trendWeights) ||
      trendWeights.length < 1 ||
      trendWeights.length > 8 ||
      trendWeights.some((w) => !(Number(w) >= 0)) ||
      !(trendWeights.reduce((a, w) => a + Number(w), 0) > 0))
  ) {
    throw new Error("Recent-week weights must be 1–8 non-negative numbers, not all zero");
  }
  return {
    ordersPerPerson: opp,
    autoOrdersPerPerson,
    minPeople: s.minPeople!,
    soloMaxOrders,
    soloMinMin,
    laborCapPct,
    capHoursWeek,
    hardCap,
    trendWeights: trendWeights?.map(Number) ?? null,
    openMin: s.openMin,
    closeMin: s.closeMin,
    prepMin,
    closeoutMin,
    hoursChanges: parseHoursChanges(s.hoursChanges),
    minShiftMin: s.minShiftMin!,
    maxShiftMin,
    shiftTimes,
    shiftSets,
    handoverOverlapMin,
    maxWeekHours,
    firstMonthWeekHours,
    minWeekShifts,
    minWeekHours,
    unpaidMealMin,
    mealAfterMin,
    training: parseTraining(s.training),
  };
}

function parseHoursChanges(raw: unknown): HoursChange[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 200) throw new Error("Holiday and future hours must be a list of up to 200");
  return (raw as Partial<HoursChange>[]).map((c, i): HoursChange => {
    const from = String(c?.from ?? "");
    const to = c?.to ? String(c.to) : null;
    if (!isDate(from)) throw new Error("Holiday and future hours: each row needs a date");
    const at = `Hours for ${from}`;
    if (to && (!isDate(to) || to < from)) throw new Error(`${at}: the last date must be on or after the first`);
    const days = parseDays(c as Record<string, unknown>);
    if (!days) throw new Error(`${at}: pick at least one day`);
    const open = c.open ?? null;
    if (open && (!isMin(open.openMin) || !isMin(open.closeMin) || open.closeMin <= open.openMin)) {
      throw new Error(`${at}: opening time must be before closing time`);
    }
    return {
      id: String(c.id || `hours-${i}`),
      from,
      to,
      days,
      open: open && { openMin: open.openMin, closeMin: open.closeMin },
      note: String(c.note ?? "").trim().slice(0, 60),
    };
  }).sort((a, b) => a.from.localeCompare(b.from));
}

function parseShiftSets(raw: unknown): ShiftSet[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error("Shift sets must be a list");
  const sets = (raw as Partial<ShiftSet>[]).map((x): ShiftSet => {
    if (!isMin(x?.openMin) || !isMin(x?.closeMin) || x.closeMin <= x.openMin) {
      throw new Error("Each shift set needs an open time before its close time");
    }
    const shifts = Array.isArray(x.shifts) ? x.shifts : [];
    if (!shifts.length || shifts.length > 12 || shifts.some((s) => !isMin(s?.startMin) || !isMin(s?.endMin) || s.endMin <= s.startMin)) {
      throw new Error("Each shift set needs 1–12 shifts, each starting before it ends");
    }
    return {
      openMin: x.openMin,
      closeMin: x.closeMin,
      shifts: shifts
        .map((s) => ({ startMin: s.startMin, endMin: s.endMin }))
        .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin),
    };
  });
  if (new Set(sets.map((s) => `${s.openMin}-${s.closeMin}`)).size < sets.length) {
    throw new Error("Two shift sets have the same store hours");
  }
  return sets;
}

/** Versions saved before Issue #450 load the defaults. */
function parseTraining(raw: unknown): TrainingRules {
  if (raw == null) return DEFAULT_TRAINING;
  const t = raw as Partial<TrainingRules>;
  const whole = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  if (!whole(t.openShifts, 0, 10) || !whole(t.closeShifts, 0, 10)) {
    throw new Error("Training openers and closers must be whole numbers 0–10");
  }
  const midShifts = t.midShifts ?? DEFAULT_TRAINING.midShifts;
  if (!whole(midShifts, 0, 10)) throw new Error("Training mids must be a whole number 0–10");
  if (!whole(t.overlapMin, 15, 12 * 60) || t.overlapMin! % 15) {
    throw new Error("Training overlap must be 15 min–12 hours in 15-minute steps");
  }
  const perTrainer = t.traineesPerTrainer ?? DEFAULT_TRAINING.traineesPerTrainer;
  if (!whole(perTrainer, 1, 5)) {
    throw new Error("New hires per trainer must be a whole number 1–5");
  }
  const names = (v: unknown, what: string): string[] => {
    if (!Array.isArray(v) || v.some((n) => typeof n !== "string" || !n.trim())) {
      throw new Error(`${what} must be a list of names`);
    }
    return [...new Set(v.map((n: string) => n.trim()))].sort((a, b) => a.localeCompare(b));
  };
  const kinds = (v: unknown, what: string, keep: (n: string) => boolean): Record<string, TrainKind> => {
    if (v == null) return {};
    if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} must map names to openers or closers`);
    const out: Record<string, TrainKind> = {};
    for (const [n, k] of Object.entries(v as Record<string, unknown>)) {
      if (k !== "open" && k !== "close") throw new Error(`${what} must map names to openers or closers`);
      if (n.trim() && keep(n.trim())) out[n.trim()] = k;
    }
    return out;
  };
  const countTowardNeed = t.countTowardNeed ?? DEFAULT_TRAINING.countTowardNeed;
  if (typeof countTowardNeed !== "boolean") throw new Error("Training counts toward need must be on or off");
  const experienced = names(t.experienced, "Experienced staff");
  const trained = names(t.trained ?? [], "Trained new hires");
  return {
    openShifts: t.openShifts!,
    closeShifts: t.closeShifts!,
    midShifts,
    overlapMin: t.overlapMin!,
    traineesPerTrainer: perTrainer,
    experienced,
    trainsOnly: kinds(t.trainsOnly, "Trains only", (n) => experienced.includes(n)),
    trained,
    trainedOnly: kinds(t.trainedOnly, "Trained only", (n) => !trained.includes(n)),
    countTowardNeed,
  };
}

/** "HH:MM" (24h, from <input type="time">) ↔ minute-of-day. */
export function timeToMin(v: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function minToTime(min: number | null): string {
  if (min == null) return "";
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** `list` with the item at `from` moved to `to` (indices clamped; same list when nothing moves). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const t = Math.max(0, Math.min(list.length - 1, to));
  if (from === t || from < 0 || from >= list.length) return [...list];
  const out = [...list];
  const [item] = out.splice(from, 1);
  out.splice(t, 0, item!);
  return out;
}

/**
 * `unavailable` staff rules as all-day unavailability, one entry per date, so the
 * draft and the unavailability views treat them like an approved ADP entry.
 */
export function ruleUnavailability(rules: readonly StaffRule[]): (UnavailabilityInput & { row_key: string })[] {
  const out: (UnavailabilityInput & { row_key: string })[] = [];
  for (const r of rules) {
    if (r.kind !== "unavailable" || !r.employee || !r.date || !ISO_DATE.test(r.date)) continue;
    const end = r.endDate && r.endDate >= r.date ? r.endDate : r.date;
    for (let d = r.date; d <= end; d = addDays(d, 1)) {
      out.push({
        row_key: `rule|${r.id}|${d}`,
        employee: r.employee,
        status: "approved",
        first_date: d,
        from_time: null,
        to_time: null,
        all_day: true,
        repeat_weekday: null,
        repeat_until: null,
      });
    }
  }
  return out;
}

function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
