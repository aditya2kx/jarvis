import { describe, expect, it } from "vitest";
import {
  applyDayRules,
  dayRuleConflicts,
  daysLabel,
  moveItem,
  uncoveredWindows,
  DEFAULT_RULES,
  DEFAULT_STAFFING,
  DEFAULT_TRAINING,
  dropInactiveStaff,
  pastLastDay,
  parseScheduleRules,
  rulesFromPatch,
  minToTime,
  ruleUnavailability,
  staffLimits,
  timeToMin,
  type DayRule,
} from "@/lib/labor/schedule-inputs";
import { payPeriodStartFor } from "@/lib/payroll/openPeriod";

const mins = [390, 420, 450, 480, 510];
const need = [1, 1, 2, 2, 2];
const deliveries = new Set(["2026-10-02"]);
const weekdayOpen: DayRule = {
  id: "a",
  days: [0, 1, 2, 3, 4],
  delivery: "skip",
  fromMin: 390,
  toMin: 510,
  people: 1,
};

describe("applyDayRules", () => {
  it("replaces need on weekdays but skips delivery days and weekends", () => {
    expect(
      applyDayRules("2026-10-01", mins, need, [weekdayOpen], deliveries),
    ).toEqual([1, 1, 1, 1, 2]);
    expect(
      applyDayRules("2026-10-02", mins, need, [weekdayOpen], deliveries),
    ).toEqual(need);
    expect(
      applyDayRules("2026-10-03", mins, need, [weekdayOpen], deliveries),
    ).toEqual(need);
  });

  it("targets delivery days and lets later rules win", () => {
    const delivery: DayRule = {
      ...weekdayOpen,
      id: "b",
      days: [0, 1, 2, 3, 4, 5, 6],
      delivery: "only",
      people: 3,
    };
    const fri: DayRule = {
      ...weekdayOpen,
      id: "c",
      days: [4],
      delivery: "any",
      fromMin: 450,
      people: 4,
    };
    expect(
      applyDayRules("2026-10-02", mins, need, [delivery, fri], deliveries),
    ).toEqual([3, 3, 4, 4, 2]);
  });

  it("covers any set of days with one rule", () => {
    const tueThuSat: DayRule = {
      ...weekdayOpen,
      days: [1, 3, 5],
      delivery: "any",
      people: 5,
    };
    expect(
      applyDayRules("2026-09-29", mins, need, [tueThuSat], deliveries),
    ).toEqual([5, 5, 5, 5, 2]);
    expect(
      applyDayRules("2026-09-30", mins, need, [tueThuSat], deliveries),
    ).toEqual(need);
    expect(
      applyDayRules("2026-10-03", mins, need, [tueThuSat], deliveries),
    ).toEqual([5, 5, 5, 5, 2]);
  });
});

describe("daysLabel", () => {
  it("names common sets and lists the rest", () => {
    expect(daysLabel([0, 1, 2, 3, 4, 5, 6])).toBe("Every day");
    expect(daysLabel([4, 0, 1, 2, 3])).toBe("Weekdays");
    expect(daysLabel([5, 6])).toBe("Weekends");
    expect(daysLabel([3, 1])).toBe("Tue, Thu");
  });
});

describe("parseScheduleRules day rules", () => {
  const base = { fromMin: 1170, toMin: 1230, people: 2 };
  const parse = (r: object) =>
    parseScheduleRules({
      dayRules: [{ id: "x", ...base, ...r }],
      staffRules: [],
    }).dayRules[0];

  it("loads versions saved with a single scope", () => {
    expect(parse({ scope: "all", exceptDelivery: false })).toMatchObject({
      days: [0, 1, 2, 3, 4, 5, 6],
      delivery: "any",
    });
    expect(parse({ scope: "weekdays", exceptDelivery: true })).toMatchObject({
      days: [0, 1, 2, 3, 4],
      delivery: "skip",
    });
    expect(parse({ scope: "delivery", exceptDelivery: false })).toMatchObject({
      delivery: "only",
    });
    expect(parse({ scope: "0", exceptDelivery: false })).toMatchObject({
      days: [0],
    });
  });

  it("sorts days and rejects an empty or invalid set", () => {
    expect(parse({ days: [5, 1], delivery: "any" })).toMatchObject({
      days: [1, 5],
    });
    expect(() => parse({ days: [], delivery: "any" })).toThrow(
      /at least one day/,
    );
    expect(() => parse({ days: [7], delivery: "any" })).toThrow(
      /at least one day/,
    );
    expect(() => parse({ days: [1], delivery: "sometimes" })).toThrow(
      /at least one day/,
    );
  });
});

describe("staffLimits", () => {
  it("merges rule kinds per person", () => {
    const m = staffLimits([
      { id: "1", employee: "D", kind: "target_week_hours", value: 40 },
      { id: "2", employee: "J", kind: "max_shifts_per_period", value: 1 },
      { id: "3", employee: "", kind: "target_week_hours", value: 25 },
    ]);
    expect(m.get("D")).toEqual({ targetWeekHours: 40 });
    expect(m.get("J")).toEqual({ maxShiftsPerPeriod: 1 });
    expect(m.size).toBe(2);
  });
});

describe("payPeriodStartFor", () => {
  it("maps dates onto the biweekly Palmetto calendar", () => {
    expect(payPeriodStartFor("2026-09-21")).toBe("2026-09-21");
    expect(payPeriodStartFor("2026-10-04")).toBe("2026-09-21");
    expect(payPeriodStartFor("2026-10-05")).toBe("2026-10-05");
  });
});

describe("time helpers", () => {
  it("round-trips HH:MM", () => {
    expect(timeToMin("06:30")).toBe(390);
    expect(minToTime(390)).toBe("06:30");
    expect(timeToMin("")).toBeNull();
  });
});

describe("parseScheduleRules", () => {
  it("round-trips the defaults from JSON", () => {
    expect(parseScheduleRules(JSON.stringify(DEFAULT_RULES))).toEqual(
      DEFAULT_RULES,
    );
  });

  it("rejects a window that ends before it starts", () => {
    const bad = {
      dayRules: [{ ...DEFAULT_RULES.dayRules[0], fromMin: 600, toMin: 500 }],
      staffRules: [],
    };
    expect(() => parseScheduleRules(bad)).toThrow(/Day rule 1/);
  });

  it("rejects a staff rule without an employee", () => {
    const bad = {
      dayRules: [],
      staffRules: [
        { id: "x", employee: "", kind: "target_week_hours", value: 40 },
      ],
    };
    expect(() => parseScheduleRules(bad)).toThrow(/Staff rule 1/);
  });

  it("rejects a missing list", () => {
    expect(() => parseScheduleRules({ dayRules: [] })).toThrow();
  });

  it("loads versions saved before staffing basics with the defaults", () => {
    expect(
      parseScheduleRules({ dayRules: [], staffRules: [] }).staffing,
    ).toEqual(DEFAULT_STAFFING);
  });

  it("validates staffing basics", () => {
    const withStaffing = (patch: object) => ({
      dayRules: [],
      staffRules: [],
      staffing: { ...DEFAULT_STAFFING, ...patch },
    });
    expect(
      parseScheduleRules(withStaffing({ ordersPerPerson: 4.5 })).staffing
        .ordersPerPerson,
    ).toBe(4.5);
    expect(() =>
      parseScheduleRules(withStaffing({ ordersPerPerson: 0 })),
    ).toThrow(/Orders per person/);
    expect(() => parseScheduleRules(withStaffing({ minPeople: 1.5 }))).toThrow(
      /Minimum people/,
    );
    expect(() => parseScheduleRules(withStaffing({ closeMin: 300 }))).toThrow(
      /Staffed hours/,
    );
    expect(() => parseScheduleRules(withStaffing({ minShiftMin: 30 }))).toThrow(
      /Shortest shift/,
    );
    expect(() => parseScheduleRules(withStaffing({ maxShiftMin: 240 }))).toThrow(/Longest shift/);
    expect(() => parseScheduleRules(withStaffing({ shiftTimes: "random" }))).toThrow(/Shift times/);
  });

  it("loads staffing saved before shift times existed with history + 8 h", () => {
    const { maxShiftMin: _m, shiftTimes: _s, ...v7 } = DEFAULT_STAFFING;
    const staffing = parseScheduleRules({ dayRules: [], staffRules: [], staffing: v7 }).staffing;
    expect([staffing.shiftTimes, staffing.maxShiftMin]).toEqual(["history", 480]);
  });
});

describe("last working day staff rule", () => {
  it("parses a dated rule, rejects a missing date, and surfaces lastDay in limits", () => {
    const rule = {
      id: "l",
      employee: "Krause, Lindsay",
      kind: "last_day",
      value: 0,
      date: "2026-09-30",
    };
    const parsed = parseScheduleRules({ dayRules: [], staffRules: [rule] });
    expect(parsed.staffRules[0]).toMatchObject({
      kind: "last_day",
      date: "2026-09-30",
    });
    expect(staffLimits(parsed.staffRules).get("Krause, Lindsay")).toEqual({
      lastDay: "2026-09-30",
    });
    expect(() =>
      parseScheduleRules({ dayRules: [], staffRules: [{ ...rule, date: "" }] }),
    ).toThrow(/last day needs a date/);
  });
});

describe("dayRuleConflicts", () => {
  const rule = (
    id: string,
    days: number[],
    fromMin: number,
    toMin: number,
    delivery: DayRule["delivery"] = "any",
  ): DayRule => ({
    id,
    days,
    delivery,
    fromMin,
    toMin,
    people: 2,
  });

  it("flags rules sharing a day and minute", () => {
    expect(
      dayRuleConflicts([
        rule("a", [0, 1], 1170, 1230),
        rule("b", [1, 2], 1200, 1260),
      ]),
    ).toEqual([{ a: "a", b: "b", days: [1], fromMin: 1200, toMin: 1230 }]);
  });

  it("allows back-to-back windows, different days, and only/skip delivery pairs", () => {
    expect(
      dayRuleConflicts([rule("a", [0], 600, 720), rule("b", [0], 720, 780)]),
    ).toEqual([]);
    expect(
      dayRuleConflicts([rule("a", [0], 600, 720), rule("b", [1], 600, 720)]),
    ).toEqual([]);
    expect(
      dayRuleConflicts([
        rule("a", [0], 600, 720, "only"),
        rule("b", [0], 600, 720, "skip"),
      ]),
    ).toEqual([]);
    expect(
      dayRuleConflicts([
        rule("a", [0], 600, 720, "only"),
        rule("b", [0], 600, 720, "any"),
      ]),
    ).toHaveLength(1);
  });
});

describe("uncoveredWindows", () => {
  const closing: DayRule = {
    id: "c",
    days: [0],
    delivery: "any",
    fromMin: 1170,
    toMin: 1230,
    people: 2,
  };

  it("groups weekdays with the same gaps inside staffed hours", () => {
    expect(uncoveredWindows([closing], DEFAULT_STAFFING)).toEqual([
      {
        deliveryDays: false,
        groups: [
          { days: [0], windows: [[390, 1170]] },
          { days: [1, 2, 3, 4, 5, 6], windows: [[390, 1230]] },
        ],
      },
    ]);
  });

  it("lists delivery days separately only when a rule treats them differently", () => {
    const deliveryOnly: DayRule = {
      ...closing,
      id: "d",
      days: [0, 1, 2, 3, 4, 5, 6],
      delivery: "only",
      fromMin: 390,
      toMin: 480,
    };
    const out = uncoveredWindows([closing, deliveryOnly], DEFAULT_STAFFING);
    expect(out.map((u) => u.deliveryDays)).toEqual([false, true]);
    expect(out[1]!.groups[0]).toEqual({ days: [0], windows: [[480, 1170]] });
  });
});

describe("moveItem", () => {
  it("moves an item up or down and clamps the target", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 1, 9)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });
});

describe("most hours per person", () => {
  it("defaults to 40 for older versions and validates the range", async () => {
    const { parseScheduleRules, DEFAULT_STAFFING } = await import("@/lib/labor/schedule-inputs");
    const base = { dayRules: [], staffRules: [], staffing: { ...DEFAULT_STAFFING } } as Record<string, unknown>;
    const { maxWeekHours: _drop, ...older } = DEFAULT_STAFFING;
    expect(parseScheduleRules({ ...base, staffing: older }).staffing.maxWeekHours).toBe(40);
    expect(parseScheduleRules({ ...base, staffing: { ...DEFAULT_STAFFING, maxWeekHours: 30 } }).staffing.maxWeekHours).toBe(30);
    expect(() => parseScheduleRules({ ...base, staffing: { ...DEFAULT_STAFFING, maxWeekHours: 0 } })).toThrow();
  });
});

describe("labor cap fields (Issue #596)", () => {
  const base = { dayRules: [], staffRules: [] };
  it("loads versions saved before them with a soft cap, auto orders off and no minimum hours", () => {
    const { autoOrdersPerPerson: _a, minWeekHours: _m, hardCap: _h, ...older } = DEFAULT_STAFFING;
    const s = parseScheduleRules({ ...base, staffing: { ...older, ordersPerPerson: 5, laborCapPct: 0.3 } }).staffing;
    expect(s).toMatchObject({ autoOrdersPerPerson: false, minWeekHours: 0, hardCap: false, ordersPerPerson: 5, laborCapPct: 0.3 });
  });
  it("validates them and round-trips a per-person minimum", () => {
    const ok = parseScheduleRules({
      ...base,
      staffing: { ...DEFAULT_STAFFING, autoOrdersPerPerson: true, minWeekHours: 12 },
      staffRules: [{ id: "m", employee: "Dolce", kind: "min_week_hours", value: 16 }],
    });
    expect(ok.staffing).toMatchObject({ autoOrdersPerPerson: true, minWeekHours: 12 });
    expect(staffLimits(ok.staffRules).get("Dolce")).toEqual({ minWeekHours: 16 });
    expect(() => parseScheduleRules({ ...base, staffing: { ...DEFAULT_STAFFING, minWeekHours: 61 } })).toThrow();
    expect(() => parseScheduleRules({ ...base, staffing: { ...DEFAULT_STAFFING, autoOrdersPerPerson: "yes" } })).toThrow();
  });
});

describe("unavailable staff rule", () => {
  const rule = { id: "k", employee: "Berding, Kenya N", kind: "unavailable" as const, value: 0, date: "2026-10-17", endDate: "2026-10-18" };

  it("parses a date range and rejects a reversed one", () => {
    const ok = parseScheduleRules({ dayRules: [], staffRules: [rule] });
    expect(ok.staffRules[0]).toMatchObject({ date: "2026-10-17", endDate: "2026-10-18" });
    const single = parseScheduleRules({ dayRules: [], staffRules: [{ ...rule, endDate: undefined }] });
    expect(single.staffRules[0]!.endDate).toBe("2026-10-17");
    expect(() =>
      parseScheduleRules({ dayRules: [], staffRules: [{ ...rule, endDate: "2026-10-16" }] }),
    ).toThrow(/from date on or before/);
  });

  it("becomes one all-day approved block per date and sets no limits", () => {
    const rows = ruleUnavailability([rule]);
    expect(rows.map((r) => r.first_date)).toEqual(["2026-10-17", "2026-10-18"]);
    expect(rows.every((r) => r.all_day && r.status === "approved" && r.row_key.startsWith("rule|"))).toBe(true);
    expect(staffLimits([rule]).size).toBe(0);
  });
});

describe("new-hire training rules (Issue #450)", () => {
  const withTraining = (training: unknown) => ({
    dayRules: [],
    staffRules: [],
    staffing: { ...DEFAULT_STAFFING, training },
  });

  it("loads versions saved before training with the defaults (2 + 2, 3 h)", () => {
    const { training: _t, ...older } = DEFAULT_STAFFING;
    const t = parseScheduleRules({ dayRules: [], staffRules: [], staffing: older }).staffing.training;
    expect(t).toEqual(DEFAULT_TRAINING);
    expect(t).toMatchObject({ openShifts: 2, closeShifts: 2, overlapMin: 180, traineesPerTrainer: 2 });
  });

  it("loads training saved before trainees-per-trainer with 2, and keeps a saved value", () => {
    const { traineesPerTrainer: _p, ...older } = DEFAULT_TRAINING;
    expect(parseScheduleRules(withTraining(older)).staffing.training.traineesPerTrainer).toBe(2);
    expect(parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, traineesPerTrainer: 3 })).staffing.training.traineesPerTrainer).toBe(3);
  });

  it("ignores the retired new-hire window on versions that saved one", () => {
    const t = parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, newHireDays: 90 })).staffing.training;
    expect(t).toEqual(DEFAULT_TRAINING);
  });

  it("keeps 3 + 3 and a trimmed, de-duplicated, sorted experienced list", () => {
    const t = parseScheduleRules(
      withTraining({ ...DEFAULT_TRAINING, openShifts: 3, closeShifts: 3, overlapMin: 240, experienced: ["Ortiz, Ximena ", "Johnson, Dolce", "Ortiz, Ximena"] }),
    ).staffing.training;
    expect(t).toMatchObject({ openShifts: 3, closeShifts: 3, overlapMin: 240 });
    expect(t.experienced).toEqual(["Johnson, Dolce", "Ortiz, Ximena"]);
  });

  it("rejects out-of-range values", () => {
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, openShifts: 1.5 }))).toThrow(/openers and closers/);
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, overlapMin: 100 }))).toThrow(/overlap/);
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, traineesPerTrainer: 0 }))).toThrow(/per trainer/);
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, experienced: [""] }))).toThrow(/Experienced/);
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, trained: [" "] }))).toThrow(/Trained/);
  });

  it("keeps per-kind trainers and marks, dropping stale names; older versions load none", () => {
    const t = parseScheduleRules(
      withTraining({
        ...DEFAULT_TRAINING,
        experienced: ["Pro, Dolce", "Hire, Wing"],
        trainsOnly: { "Hire, Wing": "close", "Gone, Ana": "open" },
        trained: ["Hire, Sam"],
        trainedOnly: { "Hire, Kai": "open", "Hire, Sam": "close" },
      }),
    ).staffing.training;
    expect(t.trainsOnly).toEqual({ "Hire, Wing": "close" });
    expect(t.trainedOnly).toEqual({ "Hire, Kai": "open" });
    const { trainsOnly: _a, trainedOnly: _b, ...older } = DEFAULT_TRAINING;
    expect(parseScheduleRules(withTraining(older)).staffing.training).toMatchObject({ trainsOnly: {}, trainedOnly: {} });
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, trainsOnly: { "Pro, Dolce": "mid" } }))).toThrow(/Trains only/);
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, trainedOnly: ["x"] }))).toThrow(/Trained only/);
  });

  it("keeps the marked-trained list; versions saved before it load an empty one", () => {
    const t = parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, trained: ["Hire, Sam ", "Hire, Sam"] })).staffing.training;
    expect(t.trained).toEqual(["Hire, Sam"]);
    const { trained: _, ...before } = DEFAULT_TRAINING;
    expect(parseScheduleRules(withTraining(before)).staffing.training.trained).toEqual([]);
  });

  it("counts training toward need unless switched off; versions saved before the switch count it", () => {
    const { countTowardNeed: _, ...before } = DEFAULT_TRAINING;
    expect(parseScheduleRules(withTraining(before)).staffing.training.countTowardNeed).toBe(true);
    expect(parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, countTowardNeed: false })).staffing.training.countTowardNeed).toBe(false);
    expect(() => parseScheduleRules(withTraining({ ...DEFAULT_TRAINING, countTowardNeed: "yes" }))).toThrow(/toward need/);
  });
});

describe("shift_windows staff rule", () => {
  const rule = {
    id: "w",
    employee: "Dee",
    kind: "shift_windows" as const,
    value: 0,
    days: [0, 1, 2, 3, 4, 5, 6],
    windows: [{ fromMin: 960, toMin: 1230 }, { fromMin: 540, toMin: 1020 }],
  };
  const parse = (r: object) => parseScheduleRules({ dayRules: [], staffRules: [r] }).staffRules[0];

  it("round-trips with windows sorted by start", () => {
    expect(parse(rule)).toEqual({ ...rule, windows: [{ fromMin: 540, toMin: 1020 }, { fromMin: 960, toMin: 1230 }] });
  });

  it("rejects no days, no windows, or a window that ends before it starts", () => {
    expect(() => parse({ ...rule, days: [] })).toThrow(/at least one day/);
    expect(() => parse({ ...rule, windows: [] })).toThrow(/1–4 windows/);
    expect(() => parse({ ...rule, windows: [{ fromMin: 600, toMin: 540 }] })).toThrow(/from time before/);
  });

  it("becomes the person's shift windows, one entry per rule", () => {
    const weekend = { ...rule, id: "w2", days: [5, 6], windows: [{ fromMin: 600, toMin: 960 }] };
    expect(staffLimits([rule, weekend]).get("Dee")?.shiftWindows).toEqual([
      { days: rule.days, windows: [[960, 1230], [540, 1020]] },
      { days: [5, 6], windows: [[600, 960]] },
    ]);
  });
});

describe("parseScheduleRules guardrails (Issue #512)", () => {
  const withStaffing = (patch: object) =>
    parseScheduleRules({ dayRules: [], staffRules: [], staffing: { ...DEFAULT_STAFFING, ...patch } }).staffing;

  it("loads versions saved before the guardrails with them off", () => {
    const { soloMaxOrders, soloMinMin, laborCapPct, trendWeights, ...legacy } = DEFAULT_STAFFING;
    void soloMaxOrders;
    void soloMinMin;
    void laborCapPct;
    void trendWeights;
    const s = withStaffing({});
    const old = parseScheduleRules({ dayRules: [], staffRules: [], staffing: legacy }).staffing;
    expect(old).toEqual(s);
    expect([old.soloMaxOrders, old.soloMinMin, old.laborCapPct, old.trendWeights]).toEqual([null, 60, null, null]);
  });

  it("keeps the solo rule, labor cap and recent-week weights", () => {
    const s = withStaffing({ soloMaxOrders: 2, soloMinMin: 60, laborCapPct: 0.4, trendWeights: [0.4, 0.3, 0.2, 0.1] });
    expect([s.soloMaxOrders, s.soloMinMin, s.laborCapPct, s.trendWeights]).toEqual([2, 60, 0.4, [0.4, 0.3, 0.2, 0.1]]);
  });

  it("rejects out-of-range values", () => {
    expect(() => withStaffing({ laborCapPct: 1.5 })).toThrow(/Labor cap/);
    expect(() => withStaffing({ laborCapPct: 0 })).toThrow(/Labor cap/);
    expect(() => withStaffing({ soloMaxOrders: 40 })).toThrow(/alone/);
    expect(() => withStaffing({ soloMinMin: 50 })).toThrow(/alone/);
    expect(() => withStaffing({ trendWeights: [0, 0] })).toThrow(/weights/);
    expect(() => withStaffing({ trendWeights: [] })).toThrow(/weights/);
  });
});

describe("rulesFromPatch (preview ?rules= link)", () => {
  const enc = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_");

  it("layers staffing fields and rule lists on the saved rules", () => {
    const r = rulesFromPatch(DEFAULT_RULES, enc({ staffing: { ordersPerPerson: 5, laborCapPct: 0.4 }, dayRules: [] }))!;
    expect(r.staffing.ordersPerPerson).toBe(5);
    expect(r.staffing.laborCapPct).toBe(0.4);
    expect(r.staffing.minPeople).toBe(DEFAULT_RULES.staffing.minPeople);
    expect(r.dayRules).toEqual([]);
    expect(r.staffRules).toEqual(DEFAULT_RULES.staffRules);
  });

  it("upserts staff rules by id so a short link can change one person", () => {
    const base = {
      ...DEFAULT_RULES,
      staffRules: [
        { id: "dolce", employee: "Johnson, Dolce", kind: "target_week_hours" as const, value: 40 },
        { id: "other", employee: "Someone, Else", kind: "target_week_hours" as const, value: 25 },
      ],
    };
    const r = rulesFromPatch(
      base,
      enc({
        staffRules: [
          { id: "dolce", employee: "Johnson, Dolce", kind: "target_week_hours", value: 35 },
          { id: "ximena-last", employee: "Ortiz, Ximena", kind: "last_day", value: 0, date: "2026-11-20" },
        ],
      }),
    )!;
    expect(r.staffRules).toEqual([
      { id: "dolce", employee: "Johnson, Dolce", kind: "target_week_hours", value: 35 },
      { id: "other", employee: "Someone, Else", kind: "target_week_hours", value: 25 },
      { id: "ximena-last", employee: "Ortiz, Ximena", kind: "last_day", value: 0, date: "2026-11-20" },
    ]);
  });

  it("ignores links that don't decode or would fail a save", () => {
    expect(rulesFromPatch(DEFAULT_RULES, "not-json")).toBeNull();
    expect(rulesFromPatch(DEFAULT_RULES, enc({ staffing: { laborCapPct: 3 } }))).toBeNull();
  });
});

describe("dropInactiveStaff", () => {
  const rules = {
    ...DEFAULT_RULES,
    staffing: {
      ...DEFAULT_STAFFING,
      training: {
        ...DEFAULT_TRAINING,
        experienced: ["Amy", "Ximena", "Kenya"],
        trained: ["Kenya"],
        trainsOnly: { Ximena: "open" as const, Amy: "close" as const },
      },
    },
    staffRules: [
      { id: "a", employee: "Amy", kind: "target_week_hours" as const, value: 30 },
      { id: "k", employee: "Kenya", kind: "last_day" as const, value: 0, date: "2026-10-19" },
      { id: "x1", employee: "Ximena", kind: "target_week_hours" as const, value: 25 },
      { id: "x2", employee: "Ximena", kind: "last_day" as const, value: 0, date: "2026-11-20" },
      { id: "e", employee: "Eileen", kind: "last_day" as const, value: 0, date: "2026-11-26" },
      { id: "new", employee: "", kind: "target_week_hours" as const, value: 30 },
    ],
  };
  const adpActive = new Set(["Amy", "Ximena", "Eileen"]);

  it("past last day = gone; today's last day still works", () => {
    expect([...pastLastDay(rules.staffRules, "2026-11-26")].sort()).toEqual(["Kenya", "Ximena"]);
  });

  it("drops everything for people ADP terminated; keeps only the last day of people past it", () => {
    const out = dropInactiveStaff(rules, adpActive, "2026-11-26");
    expect(out.staffRules.map((r) => r.id)).toEqual(["a", "x2", "e", "new"]);
    expect(out.staffing.training.experienced).toEqual(["Amy"]);
    expect(out.staffing.training.trained).toEqual([]);
    expect(out.staffing.training.trainsOnly).toEqual({ Amy: "close" });
  });

  it("returns the same rules when everyone is active", () => {
    const active = new Set(["Amy", "Ximena", "Eileen", "Kenya"]);
    expect(dropInactiveStaff(rules, active, "2026-10-01")).toBe(rules);
  });
});
