import { describe, expect, it } from "vitest";
import {
  adpRoster,
  availableCount,
  canWorkDay,
  draftDay,
  fillOpenShift,
  paidHours,
  shiftSpans,
  type Availability,
  type DraftPreference,
  type DraftShift,
  type DraftTraining,
  draftTrainingDay,
  fillClearedTrainees,
  TRAINING_MID,
  TRAINING_ON_TOP,
  trimCoveredByTraining,
} from "@/lib/labor/shift-draft";

const mins: number[] = [];
for (let t = 6 * 60; t < 21 * 60; t += 15) mins.push(t);
const floorNeed = mins.map((t) => (t < 390 ? 0 : t < 450 ? 1 : t < 1230 ? 2 : 0));
const zeros = mins.map(() => 0);
const all = (w: [number, number] | null): ([number, number] | null)[] => Array(7).fill(w);

describe("draftDay", () => {
  it("covers an empty day with open + close blocks, all unassigned when no roster", () => {
    const out = draftDay({
      iso: "2026-09-28", mins, onFloor: zeros, need: floorNeed,
      roster: [], weekHours: new Map(), busy: new Set(),
    });
    expect(out.every((s) => s.employee === null)).toBe(true);
    const cover = mins.map((t) => out.filter((s) => t >= s.startMin && t < s.endMin).length);
    expect(cover.every((c, i) => c >= floorNeed[i]!)).toBe(true);
    expect(out.map((s) => s.kind).sort()).toEqual(["close", "close", "open", "open"]);
  });

  it("gives first pick to people below their hour target and trims to availability", () => {
    const roster: Availability[] = [
      { employee: "Casual", maxWeekHours: 40, windows: all([360, 1260]) },
      { employee: "Target", maxWeekHours: 40, targetWeekHours: 25, windows: all([360, 720]) },
    ];
    const out = draftDay({
      iso: "2026-09-28", mins, onFloor: zeros, need: floorNeed,
      roster, weekHours: new Map([["Casual", 10]]), busy: new Set(),
    });
    const t = out.find((s) => s.employee === "Target")!;
    expect(t.kind).toBe("open");
    expect(t.endMin).toBe(720);
    expect(t.trimmed).toBe(true);
  });

  it("won't trim a shift below the shortest-shift setting", () => {
    // Free 6:30–10:30 = 4 h of the opener: fine at a 4 h minimum, too short at 4.5 h.
    const roster: Availability[] = [{ employee: "Early", maxWeekHours: 40, windows: all([390, 630]) }];
    const run = (minShiftMin: number) =>
      draftDay({
        iso: "2026-09-28", mins, onFloor: zeros, need: floorNeed,
        roster, weekHours: new Map(), busy: new Set(), minShiftMin,
      });
    expect(run(240).some((s) => s.employee === "Early")).toBe(true);
    const strict = run(270);
    expect(strict.some((s) => s.employee === "Early")).toBe(false);
    expect(strict.every((s) => s.endMin - s.startMin >= 270)).toBe(true);
  });

  it("never schedules past the hour target", () => {
    const roster: Availability[] = [
      { employee: "Target", maxWeekHours: 40, targetWeekHours: 25, windows: all([360, 1260]) },
    ];
    const out = draftDay({
      iso: "2026-09-28", mins, onFloor: zeros, need: floorNeed,
      roster, weekHours: new Map([["Target", 22]]), busy: new Set(),
    });
    expect(out.some((s) => s.employee)).toBe(false);
  });

  it("caps shifts per pay period and counts new ones", () => {
    const roster: Availability[] = [
      { employee: "Once", maxWeekHours: 40, maxShiftsPerPeriod: 1, windows: all([360, 1260]) },
    ];
    const periodShifts = new Map<string, number>();
    const day1 = draftDay({
      iso: "2026-09-28", mins, onFloor: zeros, need: floorNeed,
      roster, weekHours: new Map(), busy: new Set(), periodShifts,
    });
    expect(day1.filter((s) => s.employee === "Once")).toHaveLength(1);
    expect(periodShifts.get("Once")).toBe(1);
    const day2 = draftDay({
      iso: "2026-09-29", mins, onFloor: zeros, need: floorNeed,
      roster, weekHours: new Map(), busy: new Set(), periodShifts,
    });
    expect(day2.some((s) => s.employee)).toBe(false);
  });

  it("respects weekly max hours and people already working that day", () => {
    const roster: Availability[] = [
      { employee: "Full", maxWeekHours: 30, windows: all([360, 1260]) },
      { employee: "Busy", maxWeekHours: 40, windows: all([360, 1260]) },
    ];
    const out = draftDay({
      iso: "2026-09-28", mins, onFloor: zeros, need: floorNeed,
      roster, weekHours: new Map([["Full", 28]]), busy: new Set(["Busy"]),
    });
    expect(out.some((s) => s.employee)).toBe(false);
  });

  it("starts a shift when someone is first short, not at the template's earlier start", () => {
    // Day rules: 1 person 6:30–8:00, 2 from 8:00 — the second opener starts at 8:00, not 7:30.
    const need = mins.map((t) => (t < 390 ? 0 : t < 480 ? 1 : t < 1230 ? 2 : 0));
    const out = draftDay({
      iso: "2026-10-12", mins, onFloor: zeros, need, roster: [], weekHours: new Map(), busy: new Set(),
    });
    expect(out.filter((s) => s.kind === "open").map((s) => s.startMin)).toEqual([390, 480]);
  });

  it("keeps a late-starting shift at least the shortest-shift length", () => {
    // Short only 13:00–14:00: the Monday mid (10:00–17:00) from 13:00 is 4 h, so it starts at 12:30 (4.5 h).
    const need = mins.map((t) => (t >= 780 && t < 840 ? 1 : 0));
    const [s] = draftDay({
      iso: "2026-10-12", mins, onFloor: zeros, need, roster: [], weekHours: new Map(), busy: new Set(),
      minShiftMin: 270,
    });
    expect([s!.startMin, s!.endMin]).toEqual([750, 1020]);
  });

  it("overlaps a handover by at most one over the need when two leave together", () => {
    // Two scheduled until 16:30, 2 needed to 20:30: one closer arrives 16:00, the other 16:30.
    const need = mins.map((t) => (t >= 390 && t < 1230 ? 2 : 0));
    const onFloor = mins.map((t) => (t >= 390 && t < 990 ? 2 : 0));
    const out = draftDay({
      iso: "2026-10-14", mins, onFloor, need, roster: [], weekHours: new Map(), busy: new Set(),
      minShiftMin: 240, maxShiftMin: 450, handoverOverlapMin: 30, shiftTimes: "need",
    });
    const cover = mins.map((t, i) => onFloor[i]! + out.filter((s) => t >= s.startMin && t < s.endMin).length);
    expect(Math.max(...cover)).toBe(3);
    expect(out.map((s) => s.startMin).sort()).toEqual([960, 990]);
  });

  it("on a scarce day gives a paced target their longest shift when it shrinks the open shift", () => {
    // Only three free (like Oct 13): pacing would hold Kenya to 8 h; 9 h trims the open close.
    const need = mins.map((t) => (t < 390 ? 0 : t < 510 ? 1 : t < 1230 ? 2 : 0));
    const roster: Availability[] = [
      { employee: "Kenya", maxWeekHours: 40, targetWeekHours: 40, maxShiftMin: 540, windows: all([360, 1260]) },
      { employee: "Hillary", maxWeekHours: 40, windows: all([360, 1260]) },
      { employee: "Perales", maxWeekHours: 40, windows: all([360, 1260]) },
    ];
    const out = draftDay({
      iso: "2026-10-13", mins, onFloor: zeros, need, roster, weekHours: new Map(), busy: new Set(),
      minShiftMin: 240, maxShiftMin: 450, handoverOverlapMin: 30, shiftTimes: "need", daysLeft: () => 5,
      unavailable: new Map([["Perales", [{ fromMin: 360, toMin: 959, status: "approved" as const }]]]),
    });
    expect(out.find((s) => s.employee === "Kenya")!.hours).toBe(9);
    expect(out.filter((s) => s.employee === null).reduce((h, s) => h + s.hours, 0)).toBeLessThanOrEqual(5.5);
  });

  it("stretches a drafted neighbour over a gap shorter than the shortest shift instead of overstaffing", () => {
    // 2 needed 8:30–20:30. Mid leaves 14:30; Late is unavailable until 15:59. The 14:30–16:00
    // gap goes to Mid (→ 7.5 h), not a fresh 4 h shift that makes three on the floor till 18:30.
    const need = mins.map((t) => (t < 390 ? 0 : t < 510 ? 1 : t < 1230 ? 2 : 0));
    const roster: Availability[] = [
      { employee: "Opener", maxWeekHours: 40, maxShiftMin: 480, windows: all([390, 870]) },
      { employee: "Mid", maxWeekHours: 40, windows: all([510, 1260]) },
      { employee: "Late", maxWeekHours: 40, windows: all([360, 1260]) },
    ];
    const out = draftDay({
      iso: "2026-10-13", mins, onFloor: zeros, need, roster, weekHours: new Map(), busy: new Set(),
      minShiftMin: 240, maxShiftMin: 450, handoverOverlapMin: 30, shiftTimes: "need",
      unavailable: new Map([["Late", [{ fromMin: 360, toMin: 959, status: "approved" as const }]]]),
    });
    const cover = mins.map((t) => out.filter((s) => t >= s.startMin && t < s.endMin).length);
    expect(Math.max(...cover.filter((_, i) => mins[i]! >= 960))).toBe(2);
    expect(out.find((s) => s.employee === "Mid")!.endMin).toBe(960);
    expect(out.every((s) => s.startMin % 30 === 0 && s.endMin % 30 === 0)).toBe(true);
  });

  it("ends a shift after the last short step, not at the template's later end", () => {
    // Tuesday's close template ends 20:45; need stops at 20:30.
    const need = mins.map((t) => (t >= 840 && t < 1230 ? 1 : 0));
    const [s] = draftDay({
      iso: "2026-10-13", mins, onFloor: zeros, need, roster: [], weekHours: new Map(), busy: new Set(),
    });
    expect([s!.startMin, s!.endMin]).toEqual([840, 1230]);
  });

  it("follow the need: one shift per short run, split evenly past the longest shift", () => {
    // 1 person 6:30–20:30 (14 h) → two 7 h shifts; a 2nd person 8:00–13:00 → one 5 h shift.
    const need = mins.map((t) => (t < 390 || t >= 1230 ? 0 : t >= 480 && t < 780 ? 2 : 1));
    const out = draftDay({
      iso: "2026-10-12", mins, onFloor: zeros, need, roster: [], weekHours: new Map(), busy: new Set(),
      minShiftMin: 270, maxShiftMin: 480, shiftTimes: "need",
    });
    expect(out.map((s) => [s.kind, s.startMin, s.endMin])).toEqual([
      ["open", 390, 810],
      ["mid", 480, 780],
      ["close", 810, 1230],
    ]);
  });

  it("follow the need: pads a short run to the shortest shift inside staffed hours", () => {
    // Short 19:30–20:30 only, staffed until 20:30 → 16:00–20:30 (4.5 h).
    const need = mins.map((t) => (t < 390 || t >= 1230 ? 0 : 1));
    const onFloor = mins.map((t) => (t < 1170 ? 1 : 0));
    const [s] = draftDay({
      iso: "2026-10-12", mins, onFloor, need, roster: [], weekHours: new Map(), busy: new Set(),
      minShiftMin: 270, shiftTimes: "need",
    });
    expect([s!.startMin, s!.endMin]).toEqual([960, 1230]);
  });

  it("staggers handovers by the overlap setting", () => {
    // 1 person all day: opener 6:30–14:00, closer from 14:00 → with 60 min overlap the closer starts 13:00.
    const need = mins.map((t) => (t < 390 || t >= 1230 ? 0 : 1));
    const run = (handoverOverlapMin: number) =>
      draftDay({
        iso: "2026-10-12", mins, onFloor: zeros, need, roster: [], weekHours: new Map(), busy: new Set(),
        handoverOverlapMin,
      }).map((s) => [s.startMin, s.endMin]);
    expect(run(0)).toEqual([[390, 840], [840, 1230]]);
    expect(run(60)).toEqual([[390, 840], [780, 1230]]);
  });

  it("keeps the leaver on for the overlap when the arrival is unavailable until the handover", () => {
    // Jan 4 Austin: Late is unavailable until 14:10, so can't start before 14:30 → Early stays to 15:00.
    const need = mins.map((t) => (t >= 510 && t < 1170 ? 1 : 0));
    const roster: Availability[] = [
      { employee: "Early", maxWeekHours: 20, windows: all([360, 1260]) },
      { employee: "Late", maxWeekHours: 20, windows: all([360, 1260]) },
    ];
    const run = (handoverOverlapMin: number) =>
      draftDay({
        iso: "2027-01-04", mins, onFloor: zeros, need, roster, weekHours: new Map(), busy: new Set(),
        minShiftMin: 240, maxShiftMin: 540, handoverOverlapMin, shiftTimes: "need", daysLeft: () => 5,
        unavailable: new Map([["Late", [{ fromMin: 0, toMin: 850, status: "approved" as const }]]]),
      }).map((s) => [s.employee, s.startMin, s.endMin]);
    expect(run(30)).toEqual([["Early", 510, 900], ["Late", 870, 1170]]);
    expect(run(0)).toEqual([["Early", 510, 870], ["Late", 870, 1170]]);
  });

  it("extends a shift that would end as an existing shift starts", () => {
    // ADP already has someone 14:00–20:30; the drafted opener stays until 15:00.
    const need = mins.map((t) => (t < 390 || t >= 1230 ? 0 : 1));
    const onFloor = mins.map((t) => (t >= 840 && t < 1230 ? 1 : 0));
    const [s] = draftDay({
      iso: "2026-10-12", mins, onFloor, need, roster: [], weekHours: new Map(), busy: new Set(),
      handoverOverlapMin: 60,
    });
    expect([s!.startMin, s!.endMin]).toEqual([390, 900]);
  });

  describe("who gets a spare shift", () => {
    const need = mins.map((t) => (t >= 390 && t < 810 ? 1 : 0));
    const pick = (
      roster: Availability[],
      weekHours: [string, number][],
      weekShifts?: [string, number][],
      prefer: DraftPreference = "regulars",
    ) =>
      draftDay({
        iso: "2026-10-12", mins, onFloor: zeros, need, roster, prefer,
        weekHours: new Map(weekHours), weekShifts: weekShifts && new Map(weekShifts), busy: new Set(),
      })[0]!.employee;
    const regular: Availability = { employee: "Regular", maxWeekHours: 30, recentHours: 60, windows: all([360, 1260]) };
    const newer: Availability = { employee: "Newer", maxWeekHours: 30, recentHours: 12, windows: all([360, 1260]) };

    it("regulars (most recent hours) first, up to their weekly cap", () => {
      expect(pick([newer, regular], [["Regular", 20], ["Newer", 6]])).toBe("Regular");
      expect(pick([newer, regular], [["Regular", 28], ["Newer", 6]])).toBe("Newer");
    });

    it("required shifts keep caps lasting the week (most hours left), regulars break ties", () => {
      expect(pick([newer, regular], [["Regular", 20], ["Newer", 6]], undefined, "coverage")).toBe("Newer");
      expect(pick([newer, regular], [["Regular", 6], ["Newer", 6]], undefined, "coverage")).toBe("Regular");
    });

    it("anyone under the weekly minimum shifts goes before regulars", () => {
      const min = (a: Availability) => ({ ...a, minWeekShifts: 2 });
      const roster = [min(newer), min(regular)];
      expect(pick(roster, [["Regular", 20], ["Newer", 6]], [["Regular", 3], ["Newer", 1]])).toBe("Newer");
      expect(pick(roster, [["Regular", 20], ["Newer", 12]], [["Regular", 3], ["Newer", 2]])).toBe("Regular");
    });

    it("fair (labor cap): lowest share of target first, then anyone under their weekly minimum hours", () => {
      const thirty: Availability = { employee: "Thirty", maxWeekHours: 20, targetWeekHours: 30, recentHours: 60, windows: all([360, 1260]) };
      const twenty: Availability = { employee: "Twenty", maxWeekHours: 20, recentHours: 10, windows: all([360, 1260]) };
      // 12/30 = 0.4 vs 10/20 = 0.5 → the 30h target is further behind in proportion.
      expect(pick([twenty, thirty], [["Thirty", 12], ["Twenty", 10]], undefined, "fair")).toBe("Thirty");
      // 18/30 = 0.6 vs 10/20 = 0.5.
      expect(pick([twenty, thirty], [["Thirty", 18], ["Twenty", 10]], undefined, "fair")).toBe("Twenty");
      // Equal share (15/30, 10/20): regulars break the tie.
      expect(pick([twenty, thirty], [["Thirty", 15], ["Twenty", 10]], undefined, "fair")).toBe("Thirty");
      // 6/30 = 0.2 vs 8/20 = 0.4, but Twenty is under their 12h minimum.
      const min = { ...twenty, minWeekHours: 12 };
      expect(pick([min, thirty], [["Thirty", 6], ["Twenty", 8]], undefined, "fair")).toBe("Twenty");
    });

    it("an hour target still comes first", () => {
      const target: Availability = { employee: "Target", maxWeekHours: 30, targetWeekHours: 40, windows: all([360, 1260]) };
      const roster = [{ ...newer, minWeekShifts: 3 }, regular, target];
      expect(pick(roster, [["Target", 30]], [["Newer", 0]])).toBe("Target");
    });

    it("counts the shifts it drafts toward the minimum", () => {
      const weekShifts = new Map<string, number>();
      draftDay({
        iso: "2026-10-12", mins, onFloor: zeros, need, roster: [{ ...newer, minWeekShifts: 2 }],
        weekHours: new Map(), weekShifts, busy: new Set(),
      });
      expect(weekShifts.get("Newer")).toBe(1);
    });
  });

  it("lets someone free for only part of a gap take that part", () => {
    // Close needed 12:30–20:30; the only person is free from 16:00 → they take 16:00–20:30.
    const roster: Availability[] = [{ employee: "Late", maxWeekHours: 30, windows: all([960, 1260]) }];
    const need = mins.map((t) => (t >= 750 && t < 1230 ? 1 : 0));
    const out = draftDay({
      iso: "2026-10-13", mins, onFloor: zeros, need, roster, weekHours: new Map(), busy: new Set(),
      minShiftMin: 270, maxShiftMin: 480, shiftTimes: "need",
    });
    const late = out.find((x) => x.employee === "Late")!;
    expect([late.startMin, late.endMin]).toEqual([960, 1230]);
    expect(out.some((x) => x.employee === null && x.startMin === 750)).toBe(true);
  });

  it("a person's own longest shift lets them stay longer — or caps them shorter", () => {
    // 1 person 6:30–20:30 at a 7 h store longest shift; Dolce may work 9 h, Short at most 5 h.
    const need = mins.map((t) => (t < 390 || t >= 1230 ? 0 : 1));
    const run = (a: Availability) =>
      draftDay({
        iso: "2026-10-12", mins, onFloor: zeros, need, roster: [a], weekHours: new Map(), busy: new Set(),
        minShiftMin: 270, maxShiftMin: 420, shiftTimes: "need", maxShifts: 1,
      })[0]!;
    const long = run({ employee: "Dolce", maxWeekHours: 30, targetWeekHours: 40, maxShiftMin: 540, windows: all([360, 1260]) });
    expect([long.startMin, long.endMin, long.trimmed]).toEqual([390, 930, false]);
    const short = run({ employee: "Short", maxWeekHours: 30, maxShiftMin: 300, windows: all([360, 1260]) });
    expect([short.startMin, short.endMin]).toEqual([390, 690]);
  });

  it("adds nothing when the day already meets need", () => {
    const out = draftDay({
      iso: "2026-09-28", mins, onFloor: floorNeed, need: floorNeed,
      roster: [], weekHours: new Map(), busy: new Set(),
    });
    expect(out).toEqual([]);
  });
});

describe("hour target pacing", () => {
  const need = mins.map((t) => (t < 390 || t >= 1230 ? 0 : 1));
  const dolce: Availability = { employee: "Dolce", maxWeekHours: 30, targetWeekHours: 40, maxShiftMin: 540, windows: all([360, 1260]) };
  // A backup covers the rest of the day, so pacing Dolce costs no coverage.
  const backup: Availability = { employee: "Backup", maxWeekHours: 40, windows: all([360, 1260]) };
  const run = (weekHours: number, daysLeft: number) =>
    draftDay({
      iso: "2026-10-12", mins, onFloor: zeros, need, roster: [dolce, backup], weekHours: new Map([["Dolce", weekHours]]),
      busy: new Set(), minShiftMin: 270, maxShiftMin: 420, shiftTimes: "need", maxShifts: 2, daysLeft: () => daysLeft,
    }).find((s) => s.employee === "Dolce")!;

  it("spreads the target over as few days as the longest shift allows (40 h at 9 h → 8 h)", () => {
    expect(run(0, 7).hours).toBe(8);
    expect(run(0, 5).hours).toBe(8);
  });

  it("packs into the days left when there are fewer than needed", () => {
    expect(run(22, 2).hours).toBe(9);
  });

  it("ends a last shift early to land on the target instead of skipping it", () => {
    expect(run(35, 1).hours).toBe(5);
  });
});

describe("availableCount", () => {
  it("counts people free for a minimum shift that day", () => {
    const roster: Availability[] = [
      { employee: "A", maxWeekHours: 30, windows: all([360, 1260]) },
      { employee: "B", maxWeekHours: 30, windows: all([360, 1260]) },
      { employee: "C", maxWeekHours: 30, windows: all([360, 1260]), lastDay: "2026-10-10" },
    ];
    const unavailable = new Map([["B", [{ fromMin: 0, toMin: 1440, status: "approved" as const }]]]);
    expect(availableCount({ iso: "2026-10-13", roster, unavailable, minShiftMin: 270 })).toBe(1);
  });
});

describe("adpRoster", () => {
  it("makes everyone available store hours, most hours first", () => {
    const r = adpRoster(new Map([["A", 5], ["B", 30]]));
    expect(r.map((a) => a.employee)).toEqual(["B", "A"]);
    expect(r[0]!.windows.every((w) => w?.[0] === 360 && w?.[1] === 1260)).toBe(true);
  });
});

describe("draftDay with ADP unavailability", () => {
  it("trims a shift around a blocked window and skips an all-day block", () => {
    const roster: Availability[] = [
      { employee: "Morning off", maxWeekHours: 40, windows: all([360, 1260]) },
      { employee: "Away", maxWeekHours: 40, windows: all([360, 1260]) },
    ];
    const out = draftDay({
      iso: "2026-10-03", mins, onFloor: zeros, need: floorNeed,
      roster, weekHours: new Map(), busy: new Set(),
      unavailable: new Map([
        ["Morning off", [{ fromMin: 360, toMin: 600, status: "pending" as const }]],
        ["Away", [{ fromMin: 0, toMin: 1440, status: "approved" as const }]],
      ]),
    });
    expect(out.some((s) => s.employee === "Away")).toBe(false);
    const m = out.filter((s) => s.employee === "Morning off");
    expect(m.length).toBeGreaterThan(0);
    expect(m.every((s) => s.startMin >= 600)).toBe(true);
  });
});

describe("fillOpenShift", () => {
  const slot = { iso: "2026-09-29", startMin: 540, endMin: 960 };

  it("suggests someone free for the whole slot, below-target first, and books their hours", () => {
    const roster: Availability[] = [
      { employee: "Busy", maxWeekHours: 40, windows: all([360, 1260]) },
      { employee: "Partial", maxWeekHours: 40, targetWeekHours: 30, windows: all([540, 720]) },
      { employee: "Blocked", maxWeekHours: 40, targetWeekHours: 30, windows: all([360, 1260]) },
      { employee: "Casual", maxWeekHours: 40, windows: all([360, 1260]) },
      { employee: "Target", maxWeekHours: 40, targetWeekHours: 30, windows: all([360, 1260]) },
    ];
    const weekHours = new Map([["Casual", 20]]);
    const busy = new Set(["Busy"]);
    const out = fillOpenShift({
      ...slot, roster, weekHours, busy,
      unavailable: new Map([["Blocked", [{ fromMin: 780, toMin: 840, status: "pending" as const }]]]),
    });
    expect(out).toMatchObject({ employee: "Target", kind: "mid", hours: 7, fillsOpen: true, trimmed: false });
    expect(weekHours.get("Target")).toBe(7);
    expect(busy.has("Target")).toBe(true);
  });

  it("returns null rather than trimming or breaking an hours cap", () => {
    const roster: Availability[] = [
      { employee: "Capped", maxWeekHours: 40, targetWeekHours: 20, windows: all([360, 1260]) },
    ];
    expect(
      fillOpenShift({ ...slot, roster, weekHours: new Map([["Capped", 15]]), busy: new Set() }),
    ).toBeNull();
  });
});

describe("shift options and operator picks", () => {
  const iso = "2026-09-28";
  const roster: Availability[] = [
    { employee: "Ann", maxWeekHours: 40, windows: all([360, 1260]) },
    { employee: "Ben", maxWeekHours: 40, windows: all([360, 1260]) },
    { employee: "Cy", maxWeekHours: 40, targetWeekHours: 20, windows: all([360, 720]) },
    { employee: "Working", maxWeekHours: 40, windows: all([360, 1260]) },
    { employee: "Capped", maxWeekHours: 30, windows: all([360, 1260]) },
    { employee: "Away", maxWeekHours: 40, windows: all([360, 1260]) },
    { employee: "Gone", maxWeekHours: 40, lastDay: "2026-09-27", windows: all([360, 1260]) },
  ];
  const day = (pins?: Map<string, string | null>, weekHours = new Map([["Capped", 28]])) =>
    draftDay({
      iso, mins, onFloor: zeros, need: floorNeed, roster, weekHours, busy: new Set(["Working"]), pins,
      unavailable: new Map([["Away", [{ fromMin: 0, toMin: 1440, status: "approved" as const }]]]),
    });
  const coverOk = (out: ReturnType<typeof day>) =>
    mins.every((t, i) => out.filter((s) => t >= s.startMin && t < s.endMin).length >= floorNeed[i]!);

  it("lists everyone who could take a shift, the suggestion first, then leave open", () => {
    const [first] = day();
    const names = first!.options!.map((o) => o.employee);
    expect(names[0]).toBe(first!.employee);
    expect(names.at(-1)).toBeNull();
    expect(new Set(names)).toEqual(new Set(["Ann", "Ben", "Cy", null]));
    const cy = first!.options!.find((o) => o.employee === "Cy")!;
    expect(cy).toMatchObject({ endMin: 720, weekHours: 0, cap: 20, target: 20 });
    expect(first!.picked).toBeUndefined();
  });

  it("gives a picked person the shift and drafts the rest of the day around them", () => {
    const base = day();
    const first = base[0]!;
    const other = first.options!.find((o) => o.employee && o.employee !== first.employee)!.employee!;
    const weekHours = new Map([["Capped", 28]]);
    const out = day(new Map([[first.slot!, other]]), weekHours);
    const shift = out.find((s) => s.slot === first.slot)!;
    expect(shift).toMatchObject({ employee: other, picked: true });
    expect(out.filter((s) => s.employee === other)).toHaveLength(1);
    expect(coverOk(out)).toBe(true);
    for (const a of roster) expect(weekHours.get(a.employee) ?? 0).toBeLessThanOrEqual(a.targetWeekHours ?? a.maxWeekHours);
  });

  it("leaves a shift open when picked open — it still counts as coverage", () => {
    const first = day()[0]!;
    const out = day(new Map([[first.slot!, null]]));
    expect(out.find((s) => s.slot === first.slot)).toMatchObject({ employee: null, picked: true });
    expect(coverOk(out)).toBe(true);
  });

  it("ignores a pick that no longer fits instead of dropping the shift", () => {
    const first = day()[0]!;
    const out = day(new Map([[first.slot!, "Away"]]));
    const shift = out.find((s) => s.slot === first.slot)!;
    expect(shift.employee).not.toBe("Away");
    expect(shift.picked).toBeUndefined();
    expect(coverOk(out)).toBe(true);
  });

  it("drafts the same day with no picks as before", () => {
    const strip = (out: ReturnType<typeof day>) => out.map(({ employee, startMin, endMin }) => ({ employee, startMin, endMin }));
    expect(strip(day(new Map()))).toEqual(strip(day()));
  });

  it("offers and honours picks for ADP open shifts", () => {
    const slot = { iso: "2026-09-29", startMin: 540, endMin: 960 };
    const fill = (pins?: Map<string, string | null>) =>
      fillOpenShift({ ...slot, roster: roster.slice(0, 2), weekHours: new Map([["Ann", 10]]), busy: new Set(), pins });
    const auto = fill()!;
    expect(auto.options!.map((o) => o.employee)).toEqual(["Ben", "Ann"]);
    expect(fill(new Map([[auto.slot!, "Ann"]]))).toMatchObject({ employee: "Ann", picked: true });
    expect(fill(new Map([[auto.slot!, "Nobody"]]))).toMatchObject({ employee: "Ben" });
  });
});

describe("last working day", () => {
  const leaving: Availability = { employee: "Leaving", maxWeekHours: 40, lastDay: "2026-09-30", windows: all([360, 1260]) };
  const fill = (iso: string) =>
    fillOpenShift({ iso, startMin: 540, endMin: 960, roster: [leaving], weekHours: new Map(), busy: new Set() });
  const draft = (iso: string) =>
    draftDay({ iso, mins, onFloor: zeros, need: floorNeed, roster: [leaving], weekHours: new Map(), busy: new Set() });

  it("is suggested through the last day and never after", () => {
    expect(fill("2026-09-30")?.employee).toBe("Leaving");
    expect(fill("2026-10-01")).toBeNull();
    expect(draft("2026-09-30").some((s) => s.employee === "Leaving")).toBe(true);
    expect(draft("2026-10-01").some((s) => s.employee === "Leaving")).toBe(false);
  });
});

describe("paidHours", () => {
  const meal = { afterMin: 6 * 60, unpaidMin: 30 };
  it("removes the unpaid meal only on shifts longer than the threshold, like ADP", () => {
    expect(paidHours(9 * 60, 15 * 60 + 30, meal)).toBe(6);
    expect(paidHours(9 * 60, 15 * 60, meal)).toBe(6);
    expect(paidHours(7 * 60, 16 * 60, meal)).toBe(8.5);
    expect(paidHours(7 * 60, 16 * 60)).toBe(9);
  });
});

describe("new-hire training (Issue #450)", () => {
  const iso = "2026-09-28";
  const kai: Availability = { employee: "Kai", maxWeekHours: 40, windows: all([360, 1260]) };
  const lee: Availability = { employee: "Lee", maxWeekHours: 40, windows: all([360, 1260]) };
  const sam: Availability = { employee: "Sam", maxWeekHours: 40, recentHours: 10, windows: all([360, 1260]) };
  const training = (
    left: Record<string, [number, number] | [number, number, number]>,
    experiencedOn: [number, number][] = [],
    midTrainers: [number, number][] = [],
  ): DraftTraining => ({
    overlapMin: 180,
    left: new Map(Object.entries(left).map(([n, [open, close, mid = 1]]) => [n, { open, close, mid }])),
    experiencedOn,
    midTrainers,
  });
  const draft = (roster: Availability[], t?: DraftTraining) =>
    draftDay({ iso, mins, onFloor: zeros, need: floorNeed, roster, weekHours: new Map(), busy: new Set(), training: t });

  it("never counts a new hire toward need for a kind still in training, and says why", () => {
    const out = draft([kai, sam], training({ Kai: [1, 1] }, [[390, 1230]]));
    expect(out.some((s) => s.employee === "Kai")).toBe(false);
    const reasons = out.flatMap((s) => s.blocked ?? []);
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.every((b) => b.employee === "Kai" && b.reason === TRAINING_ON_TOP)).toBe(true);
  });

  it("lets a new hire who has done a kind's supervised shifts work it toward need", () => {
    const out = draft([kai], training({ Kai: [1, 0] }));
    const k = out.filter((s) => s.employee === "Kai");
    expect(k.map((s) => s.kind)).toEqual(["close"]);
    expect(out.find((s) => s.kind === "open")?.blocked?.[0]).toEqual({ employee: "Kai", reason: TRAINING_ON_TOP });
  });

  it("drafts exactly as before when nobody is in training", () => {
    const strip = (out: ReturnType<typeof draft>) => out.map(({ employee, startMin, endMin }) => ({ employee, startMin, endMin }));
    expect(strip(draft([kai, sam], training({})))).toEqual(strip(draft([kai, sam])));
    expect(draft([kai]).some((s) => s.employee === "Kai")).toBe(true);
  });

  it("puts experienced staff on the kind a new hire can shadow today, so they train sooner", () => {
    const pro: Availability = { employee: "Pro", maxWeekHours: 40, experienced: true, recentHours: 90, windows: all([390, 1230]) };
    const crew = ["Ann", "Bo", "Cy"].map((employee, i): Availability => ({
      employee, maxWeekHours: 40, recentHours: 50 - i * 10, windows: all([390, 1230]),
    }));
    const late: Availability = { employee: "Kai", maxWeekHours: 40, windows: all([960, 1230]) };
    const proOn = (t?: DraftTraining) => draft([pro, ...crew, late], t).find((s) => s.employee === "Pro")?.kind;
    expect(proOn()).toBe("open");
    const t = training({ Kai: [0, 2] });
    const out = draft([pro, ...crew, late], t);
    const close = out.find((s) => s.employee === "Pro")!;
    expect(close.kind).toBe("close");
    const [shadow] = draftTrainingDay({
      iso, roster: [late], weekHours: new Map(), busy: new Set(out.flatMap((s) => (s.employee ? [s.employee] : []))),
      training: { ...t, experiencedOn: [[close.startMin, close.endMin]] },
    });
    expect(shadow).toMatchObject({ employee: "Kai", kind: "close", startMin: 960, endMin: 1230, training: true });
  });

  it("only steers a one-kind trainer toward the kind they train", () => {
    const pro: Availability = { employee: "Pro", maxWeekHours: 40, experienced: true, trainsOnly: "open", recentHours: 90, windows: all([390, 1230]) };
    const crew = ["Ann", "Bo", "Cy"].map((employee, i): Availability => ({
      employee, maxWeekHours: 40, recentHours: 50 - i * 10, windows: all([390, 1230]),
    }));
    const late: Availability = { employee: "Kai", maxWeekHours: 40, windows: all([960, 1230]) };
    const kindOf = (p: Availability) => draft([p, ...crew, late], training({ Kai: [0, 2] })).find((s) => s.employee === "Pro")?.kind;
    expect(kindOf({ ...pro, trainsOnly: undefined })).toBe("close");
    expect(kindOf(pro)).toBe("open");
    expect(kindOf({ ...pro, trainsOnly: "close" })).toBe("close");
  });

  it("keeps a new hire still training off a cleared kind when someone else can take it", () => {
    const opener: Availability = { employee: "Kai", maxWeekHours: 40, recentHours: 90, windows: all([390, 1230]) };
    const crew = ["Tia", "Uma", "Vic"].map((employee, i): Availability => ({ ...sam, employee, recentHours: 5 - i }));
    const both = draft([opener, sam, ...crew], training({ Kai: [0, 1] }));
    expect(draft([opener, sam, ...crew]).some((s) => s.employee === "Kai")).toBe(true);
    expect(both.some((s) => s.employee === "Kai")).toBe(false);
    // Nobody else free: they still cover the cleared kind rather than leave it open.
    expect(draft([opener], training({ Kai: [0, 1] })).filter((s) => s.employee === "Kai").map((s) => s.kind)).toEqual(["open"]);
  });

  describe("draftTrainingDay", () => {
    const run = (roster: Availability[], t: DraftTraining, weekHours = new Map<string, number>(), busy = new Set<string>()) =>
      draftTrainingDay({ iso, roster, weekHours, busy, training: t, minShiftMin: 240, maxShiftMin: 450, meal: { afterMin: 360, unpaidMin: 30 } });

    it("adds a mid beside experienced staff when training is extra to a cap and no opener or closer fits", () => {
      const midday: Availability = { ...kai, windows: all([600, 900]) };
      const go = (midsOnTop: boolean, mid = { startMin: 630, endMin: 870 }) => {
        const t = { ...training({ Kai: [2, 2] }, [[390, 840]], [[390, 840]]), midsOnTop };
        const out = draftTrainingDay({ iso, roster: [midday], weekHours: new Map(), busy: new Set(), training: t, minShiftMin: 240, mids: [mid] });
        return { out, left: t.left.get("Kai") };
      };
      const { out, left } = go(true);
      expect(out).toEqual([expect.objectContaining({ employee: "Kai", kind: "mid", startMin: 630, endMin: 870, training: true, hours: 4 })]);
      expect(left).toEqual({ open: 2, close: 2, mid: 0 });
      expect(go(false).out).toEqual([]);
      expect(go(true, { startMin: 660, endMin: 900 }).out).toHaveLength(1);
      expect(go(true, { startMin: 690, endMin: 900 }).out).toEqual([]);
    });

    it("shadows an experienced opener on top of need and counts it", () => {
      const t = training({ Kai: [2, 1] }, [[390, 840], [810, 1230]]);
      const weekHours = new Map<string, number>();
      const busy = new Set<string>();
      const out = run([kai], t, weekHours, busy);
      expect(out).toEqual([
        expect.objectContaining({ employee: "Kai", kind: "open", startMin: 390, endMin: 840, training: true, hours: 7 }),
      ]);
      expect(t.left.get("Kai")).toEqual({ open: 1, close: 1, mid: 1 });
      expect(weekHours.get("Kai")).toBe(7);
      expect(busy.has("Kai")).toBe(true);
    });

    it("gives each new hire their own experienced shift, closers finishing with the trainer", () => {
      const t = training({ Kai: [1, 1], Lee: [0, 2] }, [[390, 840], [810, 1230]]);
      const out = run([kai, lee], t);
      expect(out.map((s) => [s.employee, s.kind, s.startMin, s.endMin])).toEqual([
        ["Lee", "close", 810, 1230],
        ["Kai", "open", 390, 840],
      ]);
    });

    it("lets several new hires shadow one experienced shift up to perTrainer", () => {
      const opener = (): DraftTraining => training({ Kai: [1, 0], Lee: [1, 0] }, [[390, 840]]);
      expect(run([kai, lee], opener()).map((s) => s.employee)).toEqual(["Kai"]);
      const two = run([kai, lee], { ...opener(), perTrainer: 2 });
      expect(two.map((s) => [s.employee, s.kind, s.startMin])).toEqual([
        ["Kai", "open", 390],
        ["Lee", "open", 390],
      ]);
    });

    it("adds nothing without an experienced opener or closer, or past the weekly cap", () => {
      expect(run([kai], training({ Kai: [1, 1] }, [[600, 1020]]))).toEqual([]);
      expect(run([kai], training({ Kai: [1, 1] }))).toEqual([]);
      expect(run([kai], training({ Kai: [1, 1] }, [[390, 840]]), new Map([["Kai", 38]]))).toEqual([]);
      expect(run([kai], training({ Kai: [1, 1] }, [[390, 840]]), new Map(), new Set(["Kai"]))).toEqual([]);
    });

    it("fits the trainee's own availability while keeping the overlap", () => {
      const late: Availability = { employee: "Kai", maxWeekHours: 40, windows: all([900, 1260]) };
      const [s] = run([late], training({ Kai: [1, 1] }, [[390, 840], [810, 1230]]));
      expect(s).toMatchObject({ kind: "close", startMin: 900, endMin: 1230 });
    });
  });

  it("never suggests a new hire for an ADP open shift of a kind still in training", () => {
    const fill = fillOpenShift({
      iso, startMin: 810, endMin: 1230, roster: [kai, sam], weekHours: new Map(), busy: new Set(),
      training: training({ Kai: [0, 1] }, [[600, 1020]]),
    })!;
    expect(fill.employee).toBe("Sam");
    expect(fill.blocked).toEqual([{ employee: "Kai", reason: TRAINING_ON_TOP }]);
    const done = fillOpenShift({
      iso, startMin: 810, endMin: 1230, roster: [kai], weekHours: new Map(), busy: new Set(), training: training({ Kai: [1, 0] }),
    })!;
    expect(done.employee).toBe("Kai");
  });

  describe("supervised mid", () => {
    // Nov 12: an experienced opener 6:30 AM – 3:30 PM, an ADP open mid 8:30 AM – 2:30 PM.
    const mid = (t: DraftTraining, roster = [kai]) =>
      fillOpenShift({ iso, startMin: 510, endMin: 870, roster, weekHours: new Map(), busy: new Set(), training: t });

    it("gives a new hire their first mid beside experienced staff and counts it", () => {
      const t = training({ Kai: [1, 1, 1] }, [], [[390, 930]]);
      expect(mid(t)).toMatchObject({ employee: "Kai", kind: "mid" });
      expect(t.left.get("Kai")).toEqual({ open: 1, close: 1, mid: 0 });
    });

    it("keeps the first mid off a new hire with nobody experienced on long enough", () => {
      const alone = mid(training({ Kai: [1, 1, 1] }));
      expect(alone).toMatchObject({ employee: null, blocked: [{ employee: "Kai", reason: TRAINING_MID }] });
      // 2 h together (12:30–2:30) is short of the 3 h overlap.
      expect(mid(training({ Kai: [1, 1, 1] }, [], [[750, 1230]]))?.employee).toBeNull();
    });

    it("lets them take mids with anyone once their mid is done; openers and closers still train", () => {
      const t = training({ Kai: [1, 1, 0] });
      expect(mid(t)?.employee).toBe("Kai");
      expect(fillOpenShift({
        iso, startMin: 390, endMin: 840, roster: [kai], weekHours: new Map(), busy: new Set(), training: t,
      })?.blocked).toEqual([{ employee: "Kai", reason: TRAINING_ON_TOP }]);
    });

    it("drafts a new hire onto a mid toward need beside an experienced person drafted earlier", () => {
      const pro: Availability = { employee: "Pro", maxWeekHours: 40, experienced: true, recentHours: 90, windows: all([390, 930]) };
      const midOnly: Availability = { employee: "Kai", maxWeekHours: 40, windows: all([600, 1020]) };
      const need = mins.map((t) => (t < 390 ? 0 : t < 600 ? 1 : t < 930 ? 2 : t < 1230 ? 1 : 0));
      const t = training({ Kai: [1, 1, 1] });
      const out = draftDay({ iso, mins, onFloor: zeros, need, roster: [pro, midOnly], weekHours: new Map(), busy: new Set(), training: t });
      expect(out.find((s) => s.employee === "Kai")).toMatchObject({ kind: "mid" });
      expect(t.left.get("Kai")?.mid).toBe(0);
    });

    it("refills a mid left open for training once experienced staff are on", () => {
      const blockedMid: DraftShift = {
        date: iso, kind: "mid", startMin: 510, endMin: 870, hours: 6, employee: null, trimmed: false,
        slot: `${iso}|f|510|0`, blocked: [{ employee: "Kai", reason: TRAINING_MID }],
      };
      const refill = (midTrainers: [number, number][]) =>
        fillClearedTrainees({
          iso, shifts: [blockedMid], roster: [kai], weekHours: new Map(), busy: new Set(),
          training: training({ Kai: [1, 1, 1] }, [], midTrainers),
        })[0]!;
      expect(refill([])).toBe(blockedMid);
      expect(refill([[390, 930]])).toMatchObject({ employee: "Kai", startMin: 510, endMin: 870 });
    });
  });

  describe("fillClearedTrainees", () => {
    const blockedOpen: DraftShift = {
      date: iso, kind: "open", startMin: 390, endMin: 840, hours: 7.5, employee: null, trimmed: false,
      slot: `${iso}|f|390|0`, blocked: [{ employee: "Kai", reason: TRAINING_ON_TOP }],
    };
    const fill = (left: Record<string, [number, number]>, pins?: Map<string, string | null>, busy = new Set<string>()) => {
      const weekHours = new Map<string, number>();
      const shifts = fillClearedTrainees({
        iso, shifts: [blockedOpen], roster: [kai], weekHours, busy, pins, training: training(left),
      });
      return { shift: shifts[0]!, weekHours };
    };

    it("gives a shift left open for training to the new hire once that kind is cleared", () => {
      const { shift, weekHours } = fill({ Kai: [0, 1] });
      expect(shift).toMatchObject({ employee: "Kai", kind: "open", startMin: 390, endMin: 840, slot: blockedOpen.slot });
      expect(shift.options?.at(-1)?.employee).toBeNull();
      expect(weekHours.get("Kai")).toBe(7.5);
    });

    it("leaves it open while still training, when busy, or when the operator left it open", () => {
      expect(fill({ Kai: [1, 1] }).shift).toBe(blockedOpen);
      expect(fill({ Kai: [0, 1] }, undefined, new Set(["Kai"])).shift).toBe(blockedOpen);
      expect(fill({ Kai: [0, 1] }, new Map([[blockedOpen.slot!, null]])).shift).toBe(blockedOpen);
    });

    it("offers every open shift again once hours are freed", () => {
      const open: DraftShift = { ...blockedOpen, blocked: undefined };
      const offer = (retryOpen: boolean) =>
        fillClearedTrainees({ iso, shifts: [open], roster: [sam], weekHours: new Map(), busy: new Set(), retryOpen })[0]!;
      expect(offer(false)).toBe(open);
      expect(offer(true)).toMatchObject({ employee: "Sam", startMin: 390, endMin: 840, slot: open.slot });
    });
  });

  describe("trimCoveredByTraining", () => {
    // Nov 9: 2 on until 11, 3 until 5, 2 to close.
    const need = mins.map((t) => (t < 390 ? 0 : t < 660 ? 2 : t < 1020 ? 3 : t < 1230 ? 2 : 0));
    const at = (employee: string | null, startMin: number, endMin: number, extra: Partial<DraftShift> = {}): DraftShift => ({
      date: iso, kind: startMin <= 420 ? "open" : endMin >= 1200 ? "close" : "mid", startMin, endMin,
      hours: (endMin - startMin) / 60, employee, trimmed: false, slot: `${iso}|${employee}|${startMin}`, ...extra,
    });
    const dayOf = (shifts: DraftShift[]) => {
      const weekHours = new Map(shifts.flatMap((s) => (s.employee ? [[s.employee, s.hours] as [string, number]] : [])));
      const busy = new Set(weekHours.keys());
      const onFloor = mins.map((t) => shifts.filter((s) => !s.training && t >= s.startMin && t < s.endMin).length);
      const out = trimCoveredByTraining({
        mins, onFloor, need, shifts, minShiftMin: 240, overlapMin: 180,
        trains: (who) => who === "Dolce" || who === "Wing", weekHours, busy,
      });
      return { out, weekHours, busy };
    };
    const nov9 = [
      at("Dolce", 390, 900),
      at("Eileen", 390, 840, { training: true, countsTowardNeed: true }),
      at("Hillary", 510, 1020),
      at("Wing", 870, 1230),
      at("Quyen", 990, 1230),
    ];

    it("starts the mid later where the new hire opening beside the trainer covers", () => {
      const { out, weekHours } = dayOf(nov9);
      expect(out.find((s) => s.employee === "Hillary")).toMatchObject({ startMin: 660, endMin: 1020, hours: 6 });
      expect(weekHours.get("Hillary")).toBe(6);
      expect(out.find((s) => s.employee === "Dolce")).toMatchObject({ startMin: 390, endMin: 900 });
      expect(out.filter((s) => s.employee !== "Hillary")).toEqual(nov9.filter((s) => s.employee !== "Hillary"));
    });

    it("drops a shift the training wholly covers, open ones first; picks and the trainer stay", () => {
      const spare = at(null, 390, 660);
      const { out } = dayOf([...nov9, spare]);
      expect(out).not.toContain(spare);
      expect(out.find((s) => s.employee === "Hillary")).toMatchObject({ startMin: 660 });
      const picked = dayOf(nov9.map((s) => (s.employee === "Hillary" ? { ...s, picked: true } : s))).out;
      expect(picked.find((s) => s.employee === "Hillary")).toMatchObject({ startMin: 510, endMin: 1020 });
    });

    it("frees a dropped person for the rest of the week and leaves days without training alone", () => {
      const extra = at("Ann", 390, 660);
      const { out, weekHours, busy } = dayOf([...nov9, extra]);
      expect(out.some((s) => s.employee === "Ann")).toBe(false);
      expect(weekHours.get("Ann")).toBe(0);
      expect(busy.has("Ann")).toBe(false);
      const plain = nov9.filter((s) => !s.training);
      expect(dayOf(plain).out).toBe(plain);
    });
  });
});

describe("shift windows (each shift fits inside one window)", () => {
  // 9 AM–5 PM or 4–8:30 PM; 2:30–8:30 PM crosses from one into the other.
  const dee = (rule = true): Availability => ({
    employee: "Dee",
    maxWeekHours: 40,
    windows: all([360, 1260]),
    ...(rule ? { shiftWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], windows: [[540, 1020], [960, 1230]] as [number, number][] }] } : {}),
  });
  const MON = "2026-09-28";
  const lateNeed = mins.map((t) => (t >= 840 && t < 1230 ? 1 : 0));
  const inOne = (s: number, e: number) => (s >= 540 && e <= 1020) || (s >= 960 && e <= 1230);

  it("spans are the windows clipped to the day window; other weekdays keep the day window", () => {
    expect(shiftSpans(dee(), 0)).toEqual([[540, 1020], [960, 1230]]);
    const weekdays: Availability = { ...dee(), windows: all([600, 1200]), shiftWindows: [{ days: [0], windows: [[540, 1020], [960, 1230]] }] };
    expect(shiftSpans(weekdays, 0)).toEqual([[600, 1020], [960, 1200]]);
    expect(shiftSpans(weekdays, 1)).toEqual([[600, 1200]]);
  });

  it("draft keeps her shift inside one window instead of 2–8:30 PM", () => {
    const run = (a: Availability) =>
      draftDay({ iso: MON, mins, onFloor: zeros, need: lateNeed, roster: [a], weekHours: new Map(), busy: new Set() })
        .filter((s) => s.employee === "Dee");
    expect(run(dee(false)).some((s) => !inOne(s.startMin, s.endMin))).toBe(true);
    const mine = run(dee());
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ startMin: 960, endMin: 1230 });
  });

  it("open shifts: offered only when the slot fits one window", () => {
    const fill = (startMin: number, endMin: number) =>
      fillOpenShift({ iso: MON, startMin, endMin, roster: [dee()], weekHours: new Map(), busy: new Set() });
    expect(fill(870, 1230)).toBeNull();
    expect(fill(960, 1230)?.employee).toBe("Dee");
    expect(fill(540, 1020)?.employee).toBe("Dee");
  });

  it("a day counts as workable only if one window has a long enough free stretch", () => {
    const blocks = [{ fromMin: 720, toMin: 840, status: "approved" as const }];
    expect(canWorkDay(dee(false), MON, blocks, 300)).toBe(true);
    expect(canWorkDay(dee(), MON, blocks, 270)).toBe(true);
    expect(canWorkDay(dee(), MON, blocks, 300)).toBe(false);
  });
});
