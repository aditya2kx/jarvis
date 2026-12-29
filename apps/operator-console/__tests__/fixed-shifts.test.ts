import { describe, expect, it } from "vitest";
import { assignFixedWeek, extraTrainees, openSlots, resolveShiftSet, starterSet, type FixedSlot, type FixedWeekArgs } from "@/lib/labor/fixed-shifts";
import { DEFAULT_RULES, DEFAULT_STAFFING, parseScheduleRules, staffLimits, withOwnLimits, type ShiftSet } from "@/lib/labor/schedule-inputs";
import { draftDay, type Availability } from "@/lib/labor/shift-draft";

const SET: ShiftSet = {
  openMin: 540,
  closeMin: 1140,
  shifts: [[510, 810], [630, 870], [840, 1170], [930, 1170]].map(([startMin, endMin]) => ({ startMin: startMin!, endMin: endMin! })),
};
const DAYS = Array.from({ length: 7 }, (_, i) => `2027-01-${String(4 + i).padStart(2, "0")}`);
const SLOTS: FixedSlot[] = DAYS.flatMap((iso) => SET.shifts.map((s, i) => ({ ...s, iso, slot: `${iso}|x|${i}` })));
const person = (employee: string, over: Partial<Availability> = {}): Availability => ({
  employee, maxWeekHours: 30, minWeekHours: 6, windows: Array(7).fill([360, 1260]), ...over,
});
const TEAM = ["A", "B", "C", "D", "E", "F", "G"].map((x) => person(x));
const week = (over: Partial<FixedWeekArgs> = {}) =>
  assignFixedWeek({
    slots: SLOTS, roster: TEAM, ownMinimum: new Set(), weekHours: new Map(), weekShifts: new Map(),
    periodShifts: () => new Map(), busy: () => new Set(), unavailable: () => new Map(),
    staffedOn: () => [510, 1170], meal: { afterMin: 360, unpaidMin: 30 }, minShiftMin: 240, ...over,
  });
const hours = (out: ReturnType<typeof week>, who: string) => out.filter((s) => s.employee === who).reduce((h, s) => h + s.hours, 0);

describe("shift sets", () => {
  it("uses the exact set, and keeps every shift when the store closes earlier, so nobody closes alone", () => {
    expect(resolveShiftSet([SET], 540, 1140, [510, 1170], 240)).toEqual({ shifts: SET.shifts, exact: true });
    const early = resolveShiftSet([SET], 540, 1080, [510, 1110], 240)!;
    expect(early.exact).toBe(false);
    expect(early.shifts.map((s) => [s.startMin, s.endMin])).toEqual([[510, 810], [630, 870], [840, 1110], [870, 1110]]);
    expect(resolveShiftSet([], 540, 1140, [510, 1170], 240)).toBeNull();
  });

  it("only drafts slots ADP doesn't already cover", () => {
    expect(openSlots(SET.shifts, [{ startMin: 510, endMin: 780 }])).toEqual(SET.shifts.slice(1));
    expect(openSlots(SET.shifts, [{ startMin: 360, endMin: 540 }])).toHaveLength(4);
  });
});

describe("extraTrainees", () => {
  const closer = { startMin: 930, endMin: 1170 };
  it("is whoever trains beyond a set the others already cover", () => {
    expect([...extraTrainees(SET.shifts, SET.shifts, [{ employee: "New", ...closer }])]).toEqual(["New"]);
  });
  it("leaves out a new hire who is filling one of the set's shifts", () => {
    expect(extraTrainees(SET.shifts, SET.shifts.slice(0, 3), [{ employee: "New", ...closer }]).size).toBe(0);
  });
  it("is every training shift when there's no set", () => {
    expect([...extraTrainees([], SET.shifts, [{ employee: "New", ...closer }])]).toEqual(["New"]);
  });
});

describe("starterSet", () => {
  it.each([[540, 1140], [540, 1080], [420, 1200], [360, 1320], [660, 900]])("covers %i–%i without a gap", (openMin, closeMin) => {
    const { shifts } = starterSet({ openMin, closeMin }, { prepMin: 30, closeoutMin: 30 });
    for (let t = openMin - 30; t < closeMin + 30; t += 15) expect(shifts.some((s) => s.startMin <= t && t < s.endMin)).toBe(true);
    for (const s of shifts) expect(s.endMin).toBeGreaterThan(s.startMin);
  });
});

describe("assignFixedWeek", () => {
  it("fills every slot, one shift a day each, everyone at the minimum", () => {
    const out = week();
    expect(out.every((s) => s.employee)).toBe(true);
    for (const iso of DAYS) expect(new Set(out.filter((s) => s.date === iso).map((s) => s.employee)).size).toBe(4);
    for (const a of TEAM) expect(hours(out, a.employee)).toBeGreaterThanOrEqual(5.5);
  });

  it("gets a manager to their own minimum and no further than needed", () => {
    const out = week({ roster: [person("Mgr", { minWeekHours: 30, maxWeekHours: 40 }), ...TEAM], ownMinimum: new Set(["Mgr"]) });
    expect(hours(out, "Mgr")).toBe(30);
    expect(out.filter((s) => s.employee === "Mgr")).toHaveLength(5);
  });

  it("respects unavailability and the weekly shift limit", () => {
    const off = [{ fromMin: 900, toMin: 1440, status: "approved" as const }];
    const out = week({
      roster: [person("Days"), person("Two", { maxShiftsPerWeek: 2, minWeekHours: 20 }), ...TEAM],
      unavailable: () => new Map([["Days", off]]),
    });
    expect(out.filter((s) => s.employee === "Days").every((s) => s.endMin <= 900)).toBe(true);
    expect(out.filter((s) => s.employee === "Two").length).toBeLessThanOrEqual(2);
  });

  it("leaves a slot open rather than breaking a limit", () => {
    const out = week({ roster: [person("Solo")] });
    expect(out.filter((s) => s.employee === "Solo")).toHaveLength(5);
    expect(out.filter((s) => !s.employee)).toHaveLength(23);
  });

  it("keeps people near the hours ADP already gives them", () => {
    const had = DAYS.slice(0, 4).map((iso) => ({ iso, startMin: 510, endMin: 810 }));
    expect(hours(week({ previous: new Map([["C", had]]) }), "C")).toBeGreaterThanOrEqual(19);
  });

  it("keeps to the weekly hours when a manager's shifts are lengthened, and never leaves the floor empty", () => {
    const roster = [person("Mgr", { minWeekHours: 30, maxWeekHours: 40 }), ...TEAM];
    const total = (out: ReturnType<typeof week>) => out.reduce((h, x) => h + x.hours, 0);
    const base = SLOTS.reduce((h, x) => h + (x.endMin - x.startMin) / 60, 0);
    expect(total(week({ roster, ownMinimum: new Set(["Mgr"]) }))).toBeGreaterThan(base + 1);
    const out = week({ roster, ownMinimum: new Set(["Mgr"]), budgetHours: base + 1 });
    expect(hours(out, "Mgr")).toBe(30);
    expect(total(out)).toBeLessThanOrEqual(base + 1);
    for (const iso of DAYS) {
      let alone = 0;
      for (let t = 510; t < 1170; t += 15) {
        const on = out.filter((x) => x.date === iso && x.startMin <= t && t < x.endMin).length;
        expect(on).toBeGreaterThan(0);
        alone = on === 1 && t >= 630 ? alone + 15 : 0;
        expect(alone).toBeLessThanOrEqual(60);
      }
    }
  });

  it("meets everyone's minimum before one person's own target", () => {
    const roster = [person("Aims", { targetWeekHours: 28 }), ...TEAM, ...["H", "I", "J", "K", "L", "M"].map((x) => person(x))];
    const out = week({ roster });
    for (const a of roster) expect(hours(out, a.employee)).toBeGreaterThanOrEqual(5.5);
    expect(hours(out, "Aims")).toBeGreaterThan(8);
  });

  it("honours an operator pick", () => {
    const slot = SLOTS[2]!.slot;
    expect(week({ pins: new Map([[slot, "G"]]) }).find((s) => s.slot === slot)).toMatchObject({ employee: "G", picked: true });
    expect(week({ pins: new Map([[slot, null]]) }).find((s) => s.slot === slot)?.employee).toBeNull();
  });
});

describe("rules", () => {
  const parse = (staffing: object, staffRules: object[] = []) =>
    parseScheduleRules({ ...DEFAULT_RULES, staffRules, staffing: { ...DEFAULT_STAFFING, ...staffing } });
  it("validates shift sets and loads older versions without them", () => {
    expect(parse({ shiftTimes: "fixed", shiftSets: [SET] }).staffing.shiftSets).toEqual([SET]);
    expect(parse({ shiftSets: undefined }).staffing.shiftSets).toEqual([]);
    expect(() => parse({ shiftTimes: "fixed" })).toThrow(/at least one shift set/);
    expect(() => parse({ shiftSets: [SET, SET] })).toThrow(/same store hours/);
  });
  it("caps shifts a week in the day-by-day draft too", () => {
    const rules = parse({}, [{ id: "1", employee: "J", kind: "max_shifts_per_week", value: 2 }]);
    const limits = staffLimits(rules.staffRules).get("J")!;
    expect(limits).toEqual({ maxShiftsPerWeek: 2 });
    const mins = Array.from({ length: 20 }, (_, i) => 540 + i * 15);
    const draft = (done: number) =>
      draftDay({
        iso: DAYS[0]!, mins, onFloor: mins.map(() => 0), need: mins.map(() => 1), shiftTimes: "need", minShiftMin: 240,
        roster: [person("J", limits)], weekHours: new Map(), weekShifts: new Map([["J", done]]), busy: new Set(),
      })[0]?.employee;
    expect([draft(1), draft(2)]).toEqual(["J", null]);
  });
  it("lets someone's own minimum lift the common weekly max", () => {
    const common = { maxWeekHours: 20, minWeekShifts: 0, minWeekHours: 6 };
    expect(withOwnLimits(common, undefined)).toEqual({ maxWeekHours: 20, minWeekShifts: 0, minWeekHours: 6 });
    expect(withOwnLimits(common, { minWeekHours: 30 })).toMatchObject({ maxWeekHours: 30, minWeekHours: 30 });
    expect(withOwnLimits(common, { minWeekHours: 10 }).maxWeekHours).toBe(20);
  });
  it("lets someone's own shift limit go past the usual five days", () => {
    const out = week({ roster: [person("Solo", { maxShiftsPerWeek: 7, maxWeekHours: 60 })] });
    expect(out.filter((s) => s.employee === "Solo")).toHaveLength(7);
  });
});
