import { describe, expect, it } from "vitest";
import {
  adpChangeKey,
  adpDrafts,
  clearChanges,
  adpShifts,
  changePeople,
  paidHoursOfChanges,
  personShifts,
  pruneQueue,
  readStoredQueue,
  replanChanges,
  shiftError,
  shiftText,
  shiftsInChange,
  stageAdp,
  stagedShift,
  suggestedChanges,
  summarizeApply,
  applyErrorText,
  trayLines,
  unstageAdp,
  validateAdpChanges,
  type AdpChange,
  type ShiftChange,
} from "@/lib/labor/adp-changes";

const TODAY = "2026-10-28";
const T = { startMin: 420, endMin: 780 };
const shift = (c: ShiftChange): AdpChange => ({ area: "shift", c });
const del: ShiftChange = { kind: "shift-delete", date: "2026-10-31", employee: "Lee, Ana", ...T };
const edit: ShiftChange = { kind: "shift-edit", date: "2026-10-31", employee: "Lee, Ana", ...T, to: { startMin: 480, endMin: 780 } };

describe("keys and staging", () => {
  it("keeps one change per ADP shift: edit then delete leaves only the delete", () => {
    const q = stageAdp(stageAdp([], shift(edit)), shift(del));
    expect(q).toEqual([shift(del)]);
    expect(stagedShift(q, "shift|Lee, Ana|2026-10-31|420-780")).toEqual(del);
  });

  it("separates shift and unavailability keys, and unstages by key", () => {
    const u: AdpChange = { area: "unavailability", c: { kind: "approve", rowKey: "r1", employee: "Lee, Ana", summary: "x" } };
    const q = stageAdp(stageAdp([], shift(del)), u);
    expect(q.map(adpChangeKey)).toEqual(["s:shift|Lee, Ana|2026-10-31|420-780", "u:req|r1"]);
    expect(unstageAdp(q, ["u:req|r1"])).toEqual([shift(del)]);
    expect(changePeople(q)).toBe(1);
    const re = shift({ kind: "shift-reassign", date: "2026-10-31", employee: "Lee, Ana", toEmployee: "Roe, Sam", ...T });
    expect(changePeople([re])).toBe(2);
  });

  it("open shifts are keyed by slot, so two identical ones stay two", () => {
    const a = shift({ kind: "open-delete", slot: "d|adp|420|780", date: "2026-10-31", ...T });
    const b = shift({ kind: "open-delete", slot: "d|adp|420|780|1", date: "2026-10-31", ...T });
    expect(stageAdp([a], b)).toHaveLength(2);
  });
});

describe("shiftError", () => {
  it("only from tomorrow on", () => {
    expect(shiftError({ ...del, date: TODAY }, TODAY)).toMatch(/tomorrow/);
    expect(shiftError(del, TODAY)).toBeNull();
  });
  it("times, length, count, reassign target", () => {
    expect(shiftError({ ...del, endMin: 400 }, TODAY)).toMatch(/after the start/);
    expect(shiftError({ ...del, startMin: 0, endMin: 17 * 60 }, TODAY)).toMatch(/16 hours/);
    expect(shiftError({ ...edit, to: T }, TODAY)).toMatch(/Change the start or end/);
    expect(shiftError({ kind: "open-add", date: "2026-10-31", count: 0, ...T }, TODAY)).toMatch(/1 to 10/);
    expect(shiftError({ kind: "shift-reassign", date: "2026-10-31", employee: "A", toEmployee: "A", ...T }, TODAY)).toMatch(/someone else/);
    expect(shiftError({ kind: "shift-add", date: "2026-10-31", employee: " ", ...T }, TODAY)).toMatch(/Pick a person/);
  });
});

describe("validateAdpChanges", () => {
  it("rebuilds known fields only and drops the client slot", () => {
    const out = validateAdpChanges(
      [
        { area: "shift", c: { kind: "open-assign", slot: "x", date: "2026-10-31", employee: "Lee, Ana", ...T, extra: 1 } },
        { area: "unavailability", c: { kind: "add", employee: "Lee, Ana", summary: "s", date: "2026-10-30", allDay: true, from: null, to: null, weekly: false, until: null } },
      ],
      TODAY,
    );
    expect(out[0]).toEqual({ area: "shift", c: { kind: "open-assign", slot: "", date: "2026-10-31", employee: "Lee, Ana", ...T } });
    expect(out[1]!.area).toBe("unavailability");
  });

  it("names the bad change", () => {
    expect(() => validateAdpChanges([shift(del), shift({ ...del, date: TODAY })], TODAY)).toThrow(/Change 2: .*tomorrow/);
    expect(() => validateAdpChanges([shift(del), shift(del)], TODAY)).toThrow(/listed twice/);
    expect(() => validateAdpChanges([{ area: "nope", c: {} }], TODAY)).toThrow(/Unknown change/);
    expect(() => validateAdpChanges([{ area: "unavailability", c: { kind: "edit", employee: "A", summary: "" } }], TODAY)).toThrow(/ADP entry/);
    expect(() => validateAdpChanges([], TODAY)).toThrow(/Nothing to apply/);
  });

  it("unassign: keeps the person, replaces any other staged change on that shift, one tray line", () => {
    const open: ShiftChange = { kind: "shift-to-open", date: "2026-10-31", employee: "Lee, Ana", ...T };
    expect(validateAdpChanges([shift({ ...open, extra: 1 } as ShiftChange)], TODAY)).toEqual([shift(open)]);
    expect(() => validateAdpChanges([shift({ ...open, employee: " " })], TODAY)).toThrow(/Pick a person/);
    expect(() => validateAdpChanges([shift({ ...open, date: TODAY })], TODAY)).toThrow(/tomorrow/);
    const q = stageAdp(stageAdp([], shift(edit)), shift(open));
    expect(q).toEqual([shift(open)]);
    expect(trayLines(q).map((l) => [l.label, l.destructive])).toEqual([["Unassign", false]]);
    expect(changePeople(q)).toBe(1);
  });

  it("two identical open-shift changes on one day stay two rows", () => {
    const a = { kind: "open-delete", slot: "s0", date: "2026-10-31", ...T };
    expect(validateAdpChanges([shift(a as ShiftChange), shift({ ...a, slot: "s1" } as ShiftChange)], TODAY)).toHaveLength(2);
  });
});

describe("trayLines", () => {
  it("folds a person's same-hours adds across days, shifts by day then unavailability", () => {
    const add = (date: string): AdpChange => shift({ kind: "shift-add", date, employee: "Lee, Ana", ...T });
    const lines = trayLines([
      { area: "unavailability", c: { kind: "deny", rowKey: "r", employee: "Bo", summary: "Bo · Fri" } },
      add("2026-11-02"),
      add("2026-10-30"),
      shift(del),
    ]);
    expect(lines.map((l) => [l.area, l.label])).toEqual([
      ["shift", "Add"],
      ["shift", "Delete"],
      ["unavailability", "Deny"],
    ]);
    expect(lines[0]!.text).toMatch(/^Lee, Ana · 2 days · Oct 30, Nov 2 · 7 AM–1 PM$/);
    expect(lines[0]!.keys).toHaveLength(2);
    expect(lines[1]!.destructive).toBe(true);
  });

  it("describes each kind in plain words", () => {
    expect(shiftText({ kind: "shift-reassign", date: "2026-10-31", employee: "A", toEmployee: "B", ...T })).toMatch(/A → B$/);
    expect(shiftText({ kind: "shift-to-open", date: "2026-10-31", employee: "A", ...T })).toMatch(/· A → Open shift$/);
    expect(shiftText({ kind: "open-add", date: "2026-10-31", count: 2, ...T })).toMatch(/^Open shift · .* · 2 of them$/);
    expect(shiftText(edit)).toMatch(/→ 8 AM–1 PM$/);
  });
});

describe("pruneQueue + stored queue", () => {
  const now = {
    todayIso: TODAY,
    unavailabilityKeys: new Set(["r1"]),
    openSlots: new Set(["s1"]),
    hasShift: (e: string, d: string) => e === "Lee, Ana" && d === "2026-10-31",
  };
  it("drops changes ADP has overtaken or days now past", () => {
    const keep = [
      shift(del),
      shift({ kind: "open-delete", slot: "s1", date: "2026-10-31", ...T }),
      { area: "unavailability", c: { kind: "approve", rowKey: "r1", employee: "A", summary: "" } } as AdpChange,
    ];
    const drop = [
      shift({ ...del, employee: "Gone" }),
      shift({ ...del, date: TODAY }),
      shift({ kind: "open-edit", slot: "s9", date: "2026-10-31", ...T, to: { startMin: 480, endMin: 780 } }),
      { area: "unavailability", c: { kind: "deny", rowKey: "r9", employee: "A", summary: "" } } as AdpChange,
    ];
    expect(pruneQueue([...keep, ...drop], now)).toEqual(keep);
  });
  it("reads back only well-formed changes", () => {
    expect(readStoredQueue(JSON.stringify([shift(del), { area: "x" }, null]))).toEqual([shift(del)]);
    expect(readStoredQueue("{bad")).toEqual([]);
  });
});

describe("personShifts + summarizeApply", () => {
  it("parses a person's shifts with the draft tag, soonest first", () => {
    const out = personShifts(
      [
        { date: "2026-11-01", employee: "A", shift_ranges_json: JSON.stringify(["7:00 AM - 1:00 PM DRAFT"]) },
        { date: "2026-10-30", employee: "A", shift_ranges_json: JSON.stringify(["2:00 PM - 8:00 PM"]) },
        { date: "2026-10-27", employee: "A", shift_ranges_json: JSON.stringify(["2:00 PM - 8:00 PM"]) },
        { date: "2026-10-30", employee: "B", shift_ranges_json: JSON.stringify(["2:00 PM - 8:00 PM"]) },
      ],
      "A",
      "2026-10-29",
    );
    expect(out).toEqual([
      { date: "2026-10-30", startMin: 840, endMin: 1200, draft: false },
      { date: "2026-11-01", startMin: 420, endMin: 780, draft: true },
    ]);
  });
  it("counts outcomes and lists failures", () => {
    const s = summarizeApply([
      { change_id: "1", area: "shift", summary: "A", status: "applied", error: null },
      { change_id: "2", area: "shift", summary: "B", status: "failed", error: "not found" },
    ]);
    expect([s.applied, s.failed, s.errors]).toEqual([1, 1, ["B: not found"]]);
  });

  it("applyErrorText puts the ADP job's failure reasons in plain words", () => {
    expect(applyErrorText("not attempted: job stopped (RuntimeError: x)")).toBe("not tried — the ADP run stopped early");
    expect(applyErrorText("UnconfirmedSave: could not re-read ADP's open shifts (TimeoutError: t)")).toBe("ADP didn't load to confirm it");
    expect(applyErrorText("UnconfirmedSave: x — ADP still lists 1 open at these times; check ADP before deleting again")).toMatch(
      /identical open shifts are left — check ADP/,
    );
    expect(applyErrorText("UnconfirmedSave: ADP does not show Lee, Kim's 2027-01-26 shift live — check ADP before re-adding")).toMatch(
      /^ADP didn't add this shift/,
    );
    const off = "Lee, Kim is unavailable 8:00 AM–2:30 PM in ADP — change the time or pick another person";
    expect(applyErrorText(off)).toBe(off);
    expect(applyErrorText(null)).toBe("not confirmed in ADP");
    expect(applyErrorText("the shift is no longer in ADP")).toBe("the shift is no longer in ADP");
  });
});

describe("the suggested week as tray changes", () => {
  const ranges = (...r: string[]) => JSON.stringify(r);
  it("lists only ADP drafts after today through the week's end", () => {
    const out = adpDrafts(
      [
        { date: "2026-10-28", employee: "A", shift_ranges_json: ranges("7:00 AM - 1:00 PM DRAFT") },
        { date: "2026-10-30", employee: "A", shift_ranges_json: ranges("7:00 AM - 1:00 PM DRAFT", "2:00 PM - 8:00 PM") },
        { date: "2026-11-01", employee: "B", shift_ranges_json: ranges("2:00 PM - 8:00 PM DRAFT") },
        { date: "2026-11-02", employee: "B", shift_ranges_json: ranges("2:00 PM - 8:00 PM DRAFT") },
      ],
      TODAY,
      "2026-11-01",
    );
    expect(out).toEqual([
      { date: "2026-10-30", employee: "A", startMin: 420, endMin: 780 },
      { date: "2026-11-01", employee: "B", startMin: 840, endMin: 1200 },
    ]);
  });

  it("adds what ADP lacks, folds same-hour open shifts into a count and publishes drafts", () => {
    const out = suggestedChanges(
      [
        { date: "2026-10-30", employee: "Lee, Ana", ...T },
        { date: "2026-10-30", employee: null, ...T },
        { date: "2026-10-30", employee: null, ...T },
        { date: "2026-10-30", employee: "Roe, Sam", ...T, inAdp: true },
        { date: "2026-10-28", employee: "Day, Ty", ...T },
      ],
      [{ date: "2026-10-31", employee: "Roe, Sam", ...T }],
      TODAY,
    );
    expect(out).toEqual([
      { kind: "shift-add", date: "2026-10-30", employee: "Lee, Ana", ...T },
      { kind: "open-add", date: "2026-10-30", count: 2, ...T },
      { kind: "shift-publish", date: "2026-10-31", employee: "Roe, Sam", ...T },
    ]);
  });

  it("a publish is its own tray line, checked like any change to an existing shift", () => {
    const pub: ShiftChange = { kind: "shift-publish", date: "2026-10-31", employee: "Lee, Ana", ...T };
    expect(trayLines([shift(pub)])[0]).toMatchObject({ label: "Publish", destructive: false });
    expect(validateAdpChanges([shift(pub)], TODAY)).toEqual([shift(pub)]);
    expect(shiftError({ ...pub, employee: " " }, TODAY)).toBe("Pick a person.");
    const keep = (has: boolean) =>
      pruneQueue([shift(pub)], { todayIso: TODAY, unavailabilityKeys: new Set(), openSlots: new Set(), hasShift: () => has });
    expect([keep(true).length, keep(false).length]).toEqual([1, 0]);
  });
});

describe("clearChanges (Clear weeks)", () => {
  const assigned = [
    { date: TODAY, employee: "Lee, Ana", ...T },
    { date: "2026-10-30", employee: "Kim, Dee", startMin: 840, endMin: 1230 },
    { date: "2026-10-30", employee: "Lee, Ana", ...T },
  ];
  const open = [{ slot: "2026-10-30|adp|420|780", date: "2026-10-30", ...T }];

  it("deletes every assigned and open shift from tomorrow on, earliest first, and the result validates", () => {
    const out = clearChanges(assigned, open, TODAY);
    expect(out).toEqual([
      { kind: "shift-delete", date: "2026-10-30", employee: "Lee, Ana", ...T },
      { kind: "open-delete", slot: "2026-10-30|adp|420|780", date: "2026-10-30", ...T },
      { kind: "shift-delete", date: "2026-10-30", employee: "Kim, Dee", startMin: 840, endMin: 1230 },
    ]);
    expect(validateAdpChanges(out.map(shift), TODAY)).toHaveLength(3);
  });

  it("leaves out deletes already in the tray; a staged publish of the same shift is replaced, not kept", () => {
    const staged = [
      shift({ kind: "shift-delete", date: "2026-10-30", employee: "Lee, Ana", ...T }),
      shift({ kind: "open-delete", slot: "2026-10-30|adp|420|780", date: "2026-10-30", ...T }),
      shift({ kind: "shift-publish", date: "2026-10-30", employee: "Kim, Dee", startMin: 840, endMin: 1230 }),
    ];
    const out = clearChanges(assigned, open, TODAY, staged);
    expect(out.map((c) => "employee" in c && c.employee)).toEqual(["Kim, Dee"]);
    expect(out.reduce((q, c) => stageAdp(q, shift(c)), staged).map((a) => a.c.kind)).toEqual(["shift-delete", "open-delete", "shift-delete"]);
  });
});

describe("adpShifts", () => {
  it("lists published and draft shifts in the window, flagged", () => {
    const rows = [
      { date: "2026-10-30", employee: "Lee, Ana", shift_ranges_json: '["7:00 AM - 1:00 PM"]' },
      { date: "2026-10-31", employee: "Lee, Ana", shift_ranges_json: '["2:00 PM - 8:30 PM DRAFT"]' },
      { date: "2026-11-09", employee: "Lee, Ana", shift_ranges_json: '["7:00 AM - 1:00 PM"]' },
    ];
    expect(adpShifts(rows, TODAY, "2026-11-01").map((s) => [s.date, s.draft])).toEqual([["2026-10-30", false], ["2026-10-31", true]]);
    expect(adpDrafts(rows, TODAY, "2026-11-01").map((s) => s.date)).toEqual(["2026-10-31"]);
  });
});

describe("paidHoursOfChanges (chart / goal meter)", () => {
  const meal = { afterMin: 6 * 60, unpaidMin: 30 };
  // 6:30–2:30 = 8h wall-clock → 7.5h paid once the unpaid meal is removed.
  const long = { startMin: 390, endMin: 870 };

  it("counts open-add by its count and removes the unpaid meal like ADP", () => {
    const add: ShiftChange = { kind: "shift-add", date: "2026-11-10", employee: "Lee, Ana", ...long };
    const open: ShiftChange = { kind: "open-add", date: "2026-11-10", count: 2, ...long };
    expect(shiftsInChange(open)).toBe(2);
    expect(paidHoursOfChanges([add], meal)).toBe(7.5);
    expect(paidHoursOfChanges([open], meal)).toBe(15);
    // Wall-clock would have been 24h for the same three shifts.
    expect(paidHoursOfChanges([add, open], meal)).toBe(22.5);
  });

  it("leaves shifts at or under the meal threshold alone", () => {
    const six: ShiftChange = { kind: "shift-add", date: "2026-11-10", employee: "Lee, Ana", ...T };
    expect(paidHoursOfChanges([six], meal)).toBe(6);
    expect(paidHoursOfChanges([six])).toBe(6);
  });
});

describe("replanChanges (Update weeks)", () => {
  const TODAY = "2026-12-15";
  const D = "2027-01-04";
  const t = (startMin: number, endMin: number) => ({ startMin, endMin });

  it("retimes the leaver for the Jan 4 handover and leaves matching shifts alone", () => {
    const assigned = [
      { date: D, employee: "Nguyen, Q", ...t(510, 870) },
      { date: D, employee: "Ho, H", ...t(870, 1170) },
    ];
    const planned = [
      { date: D, employee: "Nguyen, Q", ...t(510, 900) },
      { date: D, employee: "Ho, H", ...t(870, 1170) },
    ];
    expect(replanChanges(planned, assigned, [], TODAY)).toEqual([
      { kind: "shift-edit", date: D, employee: "Nguyen, Q", ...t(510, 870), to: t(510, 900) },
    ]);
  });

  it("keeps who ADP has when the plan only swaps people, retiming the one left over", () => {
    // Jan 21: plan swaps Garcia's and Vu's shifts → no change. Asymmetric: Lee keeps 8:30–3, Kim gets the
    // plan's late shift for Lee (3–7:30) instead of a second shift for Lee → Kim's 4 PM start moves to 3.
    const assigned = [
      { date: D, employee: "Garcia, J", ...t(510, 900) },
      { date: D, employee: "Vu, P", ...t(870, 1170) },
      { date: "2027-01-05", employee: "Lee, A", ...t(510, 900) },
      { date: "2027-01-05", employee: "Kim, D", ...t(960, 1170) },
    ];
    const planned = [
      { date: D, employee: "Vu, P", ...t(510, 900) },
      { date: D, employee: "Garcia, J", ...t(870, 1170) },
      { date: "2027-01-05", employee: "Kim, D", ...t(510, 900) },
      { date: "2027-01-05", employee: "Lee, A", ...t(900, 1170) },
    ];
    expect(replanChanges(planned, assigned, [], TODAY)).toEqual([
      { kind: "shift-edit", date: "2027-01-05", employee: "Kim, D", ...t(960, 1170), to: t(900, 1170) },
    ]);
  });

  it("prefers assign, swap, unassign and open retime over delete + add", () => {
    const assigned = [
      { date: D, employee: "Kim, D", ...t(420, 780) },
      { date: D, employee: "Lee, A", ...t(780, 1170) },
    ];
    const open = [
      { slot: `${D}|adp|600|900`, date: D, ...t(600, 900) },
      { slot: `${D}|adp|900|1170`, date: D, ...t(900, 1170) },
    ];
    const planned = [
      { date: D, employee: "Roe, S", ...t(420, 780) },
      { date: D, employee: null, ...t(780, 1170) },
      { date: D, employee: "Vu, P", ...t(600, 900) },
      { date: D, employee: null, ...t(960, 1170) },
    ];
    const kimLeft = (s: { employee: string }) => s.employee !== "Kim, D";
    expect(replanChanges(planned, assigned, open, TODAY, [], kimLeft)).toEqual([
      { kind: "shift-reassign", date: D, employee: "Kim, D", toEmployee: "Roe, S", ...t(420, 780) },
      { kind: "open-assign", slot: `${D}|adp|600|900`, date: D, employee: "Vu, P", ...t(600, 900) },
      { kind: "shift-to-open", date: D, employee: "Lee, A", ...t(780, 1170) },
      { kind: "open-edit", slot: `${D}|adp|900|1170`, date: D, ...t(900, 1170), to: t(960, 1170) },
    ]);
  });

  it("deletes what the plan drops, adds what it needs, skips today and staged shifts", () => {
    const assigned = [
      { date: D, employee: "Kim, D", ...t(420, 780) },
      { date: TODAY, employee: "Kim, D", ...t(420, 780) },
      { date: D, employee: "Lee, A", ...t(780, 1170) },
    ];
    const planned = [
      { date: D, employee: "Vu, P", ...t(480, 840) },
      { date: D, employee: null, ...t(1020, 1260) },
      { date: D, employee: null, ...t(1020, 1260) },
    ];
    const staged: AdpChange[] = [{ area: "shift", c: { kind: "shift-delete", date: D, employee: "Lee, A", ...t(780, 1170) } }];
    expect(replanChanges(planned, assigned, [], TODAY, staged)).toEqual([
      { kind: "shift-delete", date: D, employee: "Kim, D", ...t(420, 780) },
      { kind: "shift-add", date: D, employee: "Vu, P", ...t(480, 840) },
      { kind: "open-add", date: D, count: 2, ...t(1020, 1260) },
    ]);
  });
});
