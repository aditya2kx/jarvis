import { describe, expect, it } from "vitest";
import { capCuts, capSummary, cutsToChanges, softMisses, withOrdersFromHistory, type CutDay } from "@/lib/labor/hard-cap";
import { DEFAULT_STAFFING } from "@/lib/labor/schedule-inputs";
import type { Availability } from "@/lib/labor/shift-draft";

const MEAL = { afterMin: 360, unpaidMin: 30 };
const all = (w: [number, number] | null): ([number, number] | null)[] => Array(7).fill(w);

/** 8:30–19:30 staffed, 15-min steps; `shifts` set the cover; quiet mornings, busy lunch. */
function day(iso: string, shifts: [number, number][], floor = 1): CutDay {
  const mins: number[] = [];
  for (let t = 510; t < 1170; t += 15) mins.push(t);
  return {
    iso,
    mins,
    cover: mins.map((t) => shifts.filter(([s, e]) => t >= s && t < e).length),
    floor: mins.map(() => floor),
    orders: mins.map((t) => (t >= 690 && t < 840 ? 10 : t < 600 ? 1 : 4)),
  };
}

describe("withOrdersFromHistory", () => {
  it("uses the solo-hours p90 only when on and history has it", () => {
    const on = { ...DEFAULT_STAFFING, ordersPerPerson: 5, autoOrdersPerPerson: true };
    expect(withOrdersFromHistory(on, { p90: 7, hours: 88 }).ordersPerPerson).toBe(7);
    expect(withOrdersFromHistory(on, { p90: null, hours: 12 }).ordersPerPerson).toBe(5);
    expect(withOrdersFromHistory({ ...on, autoOrdersPerPerson: false }, { p90: 7, hours: 88 }).ordersPerPerson).toBe(5);
  });
});

describe("capSummary", () => {
  it("flags the week when the minimum alone is over the cap, and reports what's left", () => {
    expect(capSummary(107, 120, 120)).toMatchObject({ overCap: true, unusedHours: 0 });
    expect(capSummary(128, 90, 121)).toMatchObject({ overCap: false, unusedHours: 7 });
  });
});

describe("softMisses", () => {
  const roster: Availability[] = [
    { employee: "Dolce", maxWeekHours: 20, targetWeekHours: 30, windows: all([480, 1200]) },
    { employee: "Hillary", maxWeekHours: 20, minWeekHours: 12, minWeekShifts: 3, windows: all([480, 1200]) },
    { employee: "Away", maxWeekHours: 20, targetWeekHours: 20, windows: all(null) },
  ];
  it("lists every person rule the week falls short of, not people who can't work", () => {
    const misses = softMisses(
      roster,
      new Map([["Dolce", 22], ["Hillary", 9]]),
      new Map([["Dolce", 4], ["Hillary", 2]]),
      (who) => who !== "Away",
    );
    expect(misses).toEqual([
      { employee: "Dolce", rule: "target", want: 30, got: 22 },
      { employee: "Hillary", rule: "min_shifts", want: 3, got: 2 },
      { employee: "Hillary", rule: "min_week_hours", want: 12, got: 9 },
    ]);
  });
});

describe("capCuts", () => {
  const iso = "2026-12-15";
  // Two people all day: A 8:30–15:00, B 13:00–19:30 and C 8:30–19:30 (11h, 10.5 paid).
  const shifts = [
    { date: iso, employee: "A", startMin: 510, endMin: 900 },
    { date: iso, employee: "B", startMin: 780, endMin: 1170 },
    { date: iso, employee: "C", startMin: 510, endMin: 1170 },
  ];
  const base = {
    days: [day(iso, shifts.map((s) => [s.startMin, s.endMin]))],
    shifts,
    weekHours: new Map([["A", 6], ["B", 6], ["C", 10.5]]),
    target: (who: string) => (who === "C" ? 20 : 10),
    minShiftMin: 240,
    meal: MEAL,
    todayIso: "2026-12-14",
  };

  it("cuts only what's needed, quiet hours first, from whoever is furthest over their share", () => {
    const out = capCuts({ ...base, capHours: 21.5, existingHours: 22.5 });
    expect(out.savedHours).toBe(1);
    expect(out.leftOverHours).toBe(0);
    // A and B are at 6/10 = 0.6 share vs C 10.5/20; A's quiet 8:30 start goes first.
    expect(out.cuts[0]).toMatchObject({ employee: "A", to: { startMin: 570, endMin: 900 } });
  });

  it("trims someone with their own hours target only once nobody else can be trimmed", () => {
    const held = (who: string) => (who === "A" ? 10 : null);
    const one = capCuts({ ...base, held, capHours: 21.5, existingHours: 22.5 });
    expect(one.cuts.map((c) => c.employee)).not.toContain("A");
    const all = capCuts({ ...base, held, capHours: 0, existingHours: 22.5 });
    expect(all.cuts.map((c) => c.employee)).toContain("A");
  });

  it("never cuts anyone below their weekly minimum, leaving the rest over the cap", () => {
    // A at 6h with a 6h minimum: none of A's hours can go, even with a cap of 0.
    const out = capCuts({ ...base, keep: (who) => (who === "A" ? 6 : 0), capHours: 0, existingHours: 22.5 });
    expect(out.cuts.map((c) => c.employee)).not.toContain("A");
    expect(out.leftOverHours).toBeGreaterThan(0);
    // C at 10.5h with a 9h minimum loses at most 1.5h.
    const c = capCuts({ ...base, keep: (who) => (who === "C" ? 9 : 0), capHours: 0, existingHours: 22.5 });
    expect(c.people.find((p) => p.employee === "C")?.after ?? 10.5).toBeGreaterThanOrEqual(9);
  });

  it("never leaves the floor below the minimum and never shortens past the shortest shift", () => {
    const out = capCuts({ ...base, capHours: 0, existingHours: 22.5 });
    const d = base.days[0]!;
    const after = shifts.flatMap((s) => {
      const c = out.cuts.find((x) => x.employee === s.employee);
      return c ? (c.to ? [c.to] : []) : [s];
    });
    const cover = d.mins.map((t) => after.filter((s) => t >= s.startMin && t < s.endMin).length);
    expect(cover.every((c) => c >= 1)).toBe(true);
    for (const c of out.cuts) if (c.to) expect(c.to.endMin - c.to.startMin).toBeGreaterThanOrEqual(240);
    expect(out.leftOverHours).toBeGreaterThan(0);
    expect(out.people.map((p) => p.employee).sort()).toEqual(expect.arrayContaining(["A", "B"]));
  });

  it("deletes a shift that can't get shorter when coverage holds without it", () => {
    const short = [
      { date: iso, employee: "A", startMin: 600, endMin: 840 },
      { date: iso, employee: "C", startMin: 510, endMin: 1170 },
    ];
    const out = capCuts({
      ...base,
      days: [day(iso, short.map((s) => [s.startMin, s.endMin]))],
      shifts: short,
      weekHours: new Map([["A", 4], ["C", 10.5]]),
      target: () => 4,
      capHours: 10.5,
      existingHours: 14.5,
    });
    expect(out.cuts).toEqual([expect.objectContaining({ employee: "A", to: null, savedHours: 4 })]);
    expect(cutsToChanges(out.cuts)).toEqual([
      { kind: "shift-delete", date: iso, employee: "A", startMin: 600, endMin: 840 },
    ]);
  });

  it("trims every shift it can before deleting one", () => {
    // A (far over target) has a 4h shift that can only go whole; C and D, both on all day, can trim.
    const three = [
      { date: iso, employee: "A", startMin: 600, endMin: 840 },
      { date: iso, employee: "C", startMin: 510, endMin: 1170 },
      { date: iso, employee: "D", startMin: 510, endMin: 1170 },
    ];
    const out = capCuts({
      ...base,
      days: [day(iso, three.map((s) => [s.startMin, s.endMin]))],
      shifts: three,
      weekHours: new Map([["A", 4], ["C", 10.5], ["D", 10.5]]),
      target: (who) => (who === "A" ? 2 : 40),
      capHours: 24.5,
      existingHours: 25,
    });
    expect(out.cuts).toEqual([expect.objectContaining({ employee: "C", to: { startMin: 540, endMin: 1170 } })]);
    expect(out.cuts.some((c) => c.to == null)).toBe(false);
  });

  it("leaves today's and past shifts alone", () => {
    const out = capCuts({ ...base, todayIso: iso, capHours: 0, existingHours: 22.5 });
    expect(out.cuts).toEqual([]);
    expect(out.leftOverHours).toBe(22.5);
  });

  it("trims an hour where a half hour saves nothing under the meal rule", () => {
    // 6:30 shift = 6.0 paid; 6:00 = 6.0 paid; 5:30 = 5.5 paid.
    const one = [
      { date: iso, employee: "A", startMin: 510, endMin: 900 },
      { date: iso, employee: "C", startMin: 510, endMin: 1170 },
    ];
    const out = capCuts({
      ...base,
      days: [day(iso, one.map((s) => [s.startMin, s.endMin]))],
      shifts: one,
      weekHours: new Map([["A", 6], ["C", 10.5]]),
      target: (who) => (who === "A" ? 5 : 40),
      capHours: 16,
      existingHours: 16.5,
    });
    expect(out.cuts[0]).toMatchObject({ employee: "A", to: { startMin: 570, endMin: 900 }, savedHours: 0.5 });
  });
});
