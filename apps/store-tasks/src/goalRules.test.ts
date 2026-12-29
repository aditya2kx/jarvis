import { describe, expect, it } from "vitest";
import {
  activeIn, monthsAhead, notBegun, awarded, canReadNotes, openFrom, revise, reviseAll, stopFrom, daysLeft, nextStep, paycheckAfter, canSee, dateRange, describeChanges, needsReview, goalProblems, elapsedFraction, goalResult, paycheckFor, partStatus, partValue, periodOf, periodRange, validPct, type Goal, type Item, withinRules, hoursImpact, joinHours, teams, sameGoal, eventGap, sameEvent, standing, flagSummary, statusWord, countedOf, PURCHASES,
} from "./goalRules";
import { linkLabel } from "./parts";

const TODAY = "2027-02-20";
const PAY = { anchorEnd: "2026-05-17", days: 14, checkLagDays: 5 };
const ACCESS = { austin: ["maya", "priya"], houston: ["jordan"] };
const goalOf = (kind: Goal["kind"], people: string[], part: Goal["parts"][number]): Goal => ({
  id: `${kind}-${people.join("-")}`, people, stores: ["austin"], kind, title: kind, cadence: "monthly", bonus: 50, history: [], parts: [part],
});
const POPUPS = goalOf("events", ["maya", "priya"], { id: "events", label: "Popups", measure: { kind: "atLeast", target: 4, unit: "event" } });
const COVERAGE = goalOf("coverage", ["maya", "priya"], { id: "shifts", label: "Shifts", measure: { kind: "zero", unit: "uncovered shift" }, graceMinutes: 60 });

const item = (state: Item["state"], value?: number): Item => ({ id: Math.random().toString(), date: "2026-12-01", title: "x", source: "test", state, value });

const twoPart: Goal = {
  id: "g",
  people: ["p"],
  stores: ["austin"],
  kind: "coverage",
  title: "Coverage",
  cadence: "monthly",
  bonus: 150,
  history: [],
  parts: [
    { id: "a", label: "A", measure: { kind: "zero", unit: "miss" } },
    { id: "b", label: "B", measure: { kind: "zero", unit: "miss" } },
  ],
};

describe("partValue", () => {
  it("leaves excused items out", () => {
    const m = { kind: "zero", unit: "miss" } as const;
    expect(partValue(m, { items: [item("excused"), item("counts")] })).toBe(1);
  });
  it("sums item values for totals and prefers a level read from the source", () => {
    const m = { kind: "atLeast", target: 10, unit: "x" } as const;
    expect(partValue(m, { items: [item("counts", 4), item("counts"), item("excused", 9)] })).toBe(5);
    expect(partValue(m, { items: [item("counts", 4)], value: 231 })).toBe(231);
  });
});

describe("early in a period", () => {
  it("does not praise a count of nothing", () => {
    expect(flagSummary({ unit: "late task", counts: 0, excused: 0, total: 0, kind: "task" })).toBe("No tasks due yet");
    expect(flagSummary({ unit: "uncovered shift", counts: 0, excused: 0, total: 0, kind: "timed" })).toBe("No shifts to check yet");
  });
  it("says when a target has not been touched, starting from what was there already", () => {
    const goal = { id: "g", people: ["a"], stores: ["s"], kind: "events", title: "t", cadence: "monthly", bonus: 50, history: [], parts: [{ id: "n", label: "n", measure: { kind: "atLeast", target: 4, unit: "event" } }] } as Goal;
    const at = (p: object) => goalResult(goal, { n: p } as never, 0.03, "2027-02").parts[0];
    const one = { id: "1", date: "2027-02-01", title: "x", source: "s", state: "counts" };
    expect(at({ items: [] })).toMatchObject({ status: "on_track", untouched: true });
    expect(at({ items: [one] }).untouched).toBe(false);
    expect(at({ items: [], value: 2 }).untouched).toBe(true);
  });
});

describe("a running total", () => {
  it("is paced on what is left to add, not on what was there already", () => {
    const m = { kind: "atLeast", target: 250, unit: "review" } as const;
    expect(partStatus(m, 160, 0.5)).toBe("on_track");
    expect(partStatus(m, 160, 0.5, 153)).toBe("at_risk");
    expect(partStatus(m, 202, 0.5, 153)).toBe("on_track");
  });
});

describe("partStatus", () => {
  it("zero tolerance: one counted miss loses it, even mid-period", () => {
    expect(partStatus({ kind: "zero", unit: "x" }, 1, 0.3)).toBe("missed");
    expect(partStatus({ kind: "zero", unit: "x" }, 0, 0.3)).toBe("on_track");
    expect(partStatus({ kind: "zero", unit: "x" }, 0, 1)).toBe("earned");
  });
  it("targets: earned as soon as hit, paced while open, missed when closed short", () => {
    const m = { kind: "atLeast", target: 4, unit: "event" } as const;
    expect(partStatus(m, 4, 0.2)).toBe("earned");
    expect(partStatus(m, 2, 0.5)).toBe("on_track");
    expect(partStatus(m, 2, 0.8)).toBe("at_risk");
    expect(partStatus(m, 3, 1)).toBe("missed");
  });
  it("budget: over is missed; on pace to finish under is on track", () => {
    const m = { kind: "atMost", target: 9500, unit: "$" } as const;
    expect(partStatus(m, 9600, 0.5)).toBe("missed");
    expect(partStatus(m, 7240, 0.8)).toBe("on_track");
    expect(partStatus(m, 8000, 0.8)).toBe("at_risk");
    expect(partStatus(m, 9400, 1)).toBe("earned");
  });
  it("a rating floor is judged at the period end", () => {
    const m = { kind: "floor", target: 4.8, unit: "★" } as const;
    expect(partStatus(m, 4.79, 0.5)).toBe("at_risk");
    expect(partStatus(m, 4.86, 1)).toBe("earned");
    expect(partStatus(m, 4.79, 1)).toBe("missed");
  });
});

describe("facts and pay", () => {
  it("facts never set the pay: the whole bonus stays undecided until the owner picks a share", () => {
    const r = goalResult(twoPart, { a: { items: [item("counts")] }, b: { items: [] } }, 1, "2026-11");
    expect([r.status, r.earned, r.open, r.lost]).toEqual(["missed", 0, 150, 0]);
  });
  it("a shift someone took over never counts", () => {
    expect(partValue({ kind: "zero", unit: "miss" }, { items: [item("covered"), item("counts")] })).toBe(1);
  });
  it("a flagged item waits for the owner until it is excused or counted", () => {
    const decision = { by: "Adi", at: "2026-12-01", reason: "", approved: false };
    expect([item("counts"), item("excused"), item("covered"), { ...item("counts"), decision }].map(needsReview)).toEqual([true, false, false, false]);
  });
  it("a goal for a store that had not opened yet pays nothing and is not lost", () => {
    const r = goalResult({ ...twoPart, starts: "2026-12" }, undefined, 1, "2026-11");
    expect([r.status, r.earned, r.lost]).toEqual(["not_started", 0, 0]);
  });
});

describe("owner's award", () => {
  const partial = goalResult(twoPart, { a: { items: [item("counts")] }, b: { items: [] } }, 1, "2026-11");
  it("the awarded share is what is paid, the rest is not, and nothing stays open", () => {
    const r = awarded(twoPart, partial, { pct: 60, by: "Adi", at: "2026-12-01", reason: "Callout was a family emergency" });
    expect([r.earned, r.open, r.lost]).toEqual([90, 0, 60]);
    expect(awarded(twoPart, partial, undefined)).toBe(partial);
  });
  it("only whole percents from 0 to 100", () => {
    expect([validPct(0), validPct(100), validPct(101), validPct(12.5)]).toEqual([true, true, false, false]);
  });
});

describe("periods", () => {
  it("a monthly goal uses the month; a quarterly goal the quarter it falls in", () => {
    expect(periodOf("monthly", "2026-12")).toBe("2026-12");
    expect(periodOf("quarterly", "2026-11")).toBe("2026-Q4");
    expect(periodRange("2026-Q4")).toEqual(["2026-10-01", "2026-12-31"]);
    expect(periodRange("2027-02")).toEqual(["2027-02-01", "2027-02-28"]);
  });
  it("elapsed counts the days before today, so a period is still open on its last day", () => {
    expect(elapsedFraction("2026-12", "2026-12-25")).toBeCloseTo(24 / 31);
    expect(elapsedFraction("2026-Q4", "2026-12-25")).toBeCloseTo(85 / 92);
    expect(elapsedFraction("2026-12", "2026-12-31")).toBeLessThan(1);
    expect(elapsedFraction("2026-12", "2027-01-01")).toBe(1);
    expect(elapsedFraction("2026-11", "2026-12-25")).toBe(1);
    expect(elapsedFraction("2027-01", "2026-12-25")).toBe(0);
  });
});

describe("dates and paychecks", () => {
  it("writes periods as date ranges", () => {
    expect(dateRange(...periodRange("2027-02"))).toBe("Feb 1 – 28, 2027");
    expect(dateRange(...periodRange("2027-Q1"))).toBe("Jan 1 – Mar 31, 2027");
    expect(dateRange("2027-02-08", "2027-02-21", false)).toBe("Feb 8 – 21");
  });
  it("finds the biweekly pay period a day falls in and its check date (end + 5)", () => {
    const pay = { anchorEnd: "2026-05-17", days: 14, checkLagDays: 5 };
    expect(paycheckFor("2027-02-20", pay)).toEqual({ start: "2027-02-08", end: "2027-02-21", check: "2027-02-26" });
    expect(paycheckFor("2027-02-08", pay).start).toBe("2027-02-08");
    expect(paycheckFor("2027-02-07", pay).end).toBe("2027-02-07");
    // Houston's anchor is 13 periods later: the same calendar.
    expect(paycheckFor("2027-02-20", { ...pay, anchorEnd: "2026-11-15" })).toEqual(paycheckFor("2027-02-20", pay));
  });
});

describe("editing goals", () => {
  it("rejects a goal that cannot be measured or paid", () => {
    expect(goalProblems(twoPart, ["p"])).toEqual([]);
    const bad = { ...twoPart, title: " ", bonus: 0, parts: [{ ...twoPart.parts[0], label: "Events", measure: { kind: "atLeast" as const, target: 0, unit: "event" } }] };
    expect(goalProblems(bad, [])).toEqual([
      "Give the goal a name.",
      "The bonus must be a whole dollar amount above $0.",
      "Pick at least one manager.",
      "Set a target above 0 for “Events”.",
    ]);
  });
  it("says what changed, for the history", () => {
    const after = {
      ...twoPart,
      bonus: 200,
      parts: [{ ...twoPart.parts[0], measure: { kind: "atLeast" as const, target: 5, unit: "event" } }, { id: "c", label: "C", measure: { kind: "zero" as const, unit: "miss" } }],
    };
    expect(describeChanges(twoPart, after)).toBe("Edited: bonus $150 → $200; “A”: no misses → at least 5 events; added “C” (no misses); removed “B”");
    expect(describeChanges(twoPart, twoPart)).toBe("Saved with no changes");
  });
  it("a retired goal stays in earlier months", () => {
    const g = { ...twoPart, retiredFrom: "2027-03" };
    expect([activeIn(g, "2027-02"), activeIn(g, "2027-03")]).toEqual([true, false]);
  });
});

describe("access", () => {
  it("each store's managers see that store; the owner sees every store", () => {
    expect(canSee({ id: "maya", owner: false }, "austin", ACCESS)).toBe(true);
    expect(canSee({ id: "jordan", owner: false }, "austin", ACCESS)).toBe(false);
    expect(canSee({ id: "owner", owner: true }, "houston", ACCESS)).toBe(true);
  });
});

describe("what it takes and when it pays", () => {
  it("counts the days left, including the last one", () => {
    expect(daysLeft("2027-02", "2027-02-20")).toBe(9);
    expect(daysLeft("2027-02", "2027-02-28")).toBe(1);
    expect(daysLeft("2027-01", "2027-02-20")).toBe(0);
    expect(daysLeft("2027-Q1", "2027-02-20")).toBe(40);
  });

  it("says the next step in plain words", () => {
    expect(nextStep({ kind: "atLeast", target: 4, unit: "event" }, 2, "at_risk", 9)).toBe("2 more events in the 9 days left");
    expect(nextStep({ kind: "atLeast", target: 4, unit: "event" }, 3, "on_track", 1)).toBe("1 more event in the last day");
    expect(nextStep({ kind: "zero", unit: "uncovered shift" }, 0, "on_track", 9)).toBe("No uncovered shifts in the 9 days left");
    expect(nextStep({ kind: "atMost", target: 9500, unit: "$" }, 7240, "at_risk", 9)).toBe("Spend at most $2,260 more in the 9 days left");
    expect(nextStep({ kind: "floor", target: 4.8, unit: "★" }, 4.86, "on_track", 40)).toBe("Keep it at 4.8★ or above");
    expect(nextStep({ kind: "atLeast", target: 4, unit: "event" }, 4, "earned", 9)).toBeNull();
    expect(nextStep({ kind: "zero", unit: "late task" }, 1, "missed", 9)).toBeNull();
  });

  it("pays a period on the paycheck after it ends", () => {
    expect(paycheckAfter("2027-02", PAY)).toEqual({ start: "2027-02-22", end: "2027-03-07", check: "2027-03-12" });
    expect(paycheckAfter("2027-Q1", PAY).check).toBe("2027-04-09");
  });
});

const budgetGoal: Goal = { ...twoPart, parts: [{ id: "a", label: "A", source: PURCHASES, measure: { kind: "atMost", target: 4000, unit: "$" } }] };
const judged = (items: Item[], elapsed: number) => goalResult(budgetGoal, withinRules(budgetGoal, { a: { items } }), elapsed, "2026-12").parts[0];

describe("budget for the month", () => {
  it("is one amount however many weeks the month has, and spending early is not a warning", () => {
    expect(goalResult(budgetGoal, undefined, 0, "2027-01").parts[0].part.measure).toMatchObject({ target: 4000 });
    expect(judged([item("counts", 3500)], 0.1).status).toBe("on_track");
    expect(judged([item("counts", 4000)], 1).status).toBe("earned");
    expect(judged([item("counts", 4001)], 0.5).status).toBe("missed");
  });
  it("says in the history when the amount changes", () => {
    const higher: Goal = { ...budgetGoal, parts: [{ ...budgetGoal.parts[0], measure: { kind: "atMost", target: 4500, unit: "$" } }] };
    expect(describeChanges(budgetGoal, higher)).toContain("at most $4,000 → at most $4,500");
  });
});

describe("what counts in an order", () => {
  const line = { date: "2026-12-01", title: "Amazon", value: 100.1, items: [{ title: "Labels", value: 40.05 }, { title: "Garland", value: 60.05, skip: true }] };
  const month: Item = { ...item("counts", 0), lines: [line, { date: "2026-12-02", title: "Produce", value: 970 }] };
  it("leaves one-offs out, and counts a charge with no items in full", () => {
    expect(countedOf(line)).toBe(40.05);
    expect(judged([month], 0.5).value).toBe(1010.05);
  });
  it("follows the owner's say on a product", () => {
    expect(judged([{ ...month, sorted: { Labels: false } }], 0.5).value).toBe(970);
  });
});

describe("status words", () => {
  it("are the same for a flag and for being behind, and final only once the period is over", () => {
    expect(statusWord("missed", false)).toBe("attention");
    expect(statusWord("at_risk", false)).toBe("attention");
    expect(statusWord("missed", true, 2)).toBe("attention");
    expect(statusWord("missed", true)).toBe("not_met");
  });
});

describe("event tasks", () => {
  const event = (over: Partial<Item> = {}): Item => ({ ...item("planned"), id: "e1", date: "2026-12-05", title: "Studio", event: { address: "1 Main St", photos: ["p"] }, ...over });
  const m = { kind: "atLeast", target: 4, unit: "event" } as const;

  it("counts only once it has happened and has a photo", () => {
    expect(eventGap(event(), "2026-12-04")).toMatch(/once it has happened/);
    expect(eventGap(event({ event: {} }), "2026-12-05")).toMatch(/photo/);
    expect(eventGap(event(), "2026-12-05")).toBeNull();
    expect(partValue(m, { items: [event()] })).toBe(0);
    expect(partValue(m, { items: [event({ state: "counts" })] })).toBe(1);
  });
  it("treats one place on one day as one event", () => {
    expect(sameEvent([event()], event({ id: "e2", title: "Second class", event: { address: "1 main st." } }))?.id).toBe("e1");
    expect(sameEvent([event()], event({ id: "e2", date: "2026-12-06" }))).toBeUndefined();
    expect(sameEvent([event()], event())).toBeUndefined();
  });
});

describe("changing a goal over time", () => {
  const popup = POPUPS;
  const events = { items: [1, 2, 3, 4].map(() => item("counts")) };

  it("keeps closed months on the rules they were judged by", () => {
    const harder = { ...popup, parts: [{ ...popup.parts[0], measure: { kind: "atLeast" as const, target: 6, unit: "event" } }] };
    const [old, next] = revise(popup, harder, openFrom("monthly", TODAY), "v2");
    expect(activeIn(old, "2027-01") && !activeIn(next, "2027-01")).toBe(true);
    expect(activeIn(next, "2027-02") && !activeIn(old, "2027-02")).toBe(true);
    expect(goalResult(old, { events }, 1, "2027-01").status).toBe("earned");
    expect(next.series).toBe(popup.id);
  });

  it("changes one month only, then goes back", () => {
    const all = reviseAll([popup], popup, { ...popup, bonus: 80 }, "2027-03", "once", "v2");
    const bonus = (m: string) => all.filter((g) => activeIn(g, m)).map((g) => g.bonus);
    expect([bonus("2027-02"), bonus("2027-03"), bonus("2027-04")]).toEqual([[popup.bonus], [80], [popup.bonus]]);
    expect(new Set(all.map((g) => g.series ?? g.id)).size).toBe(1);
  });

  it("changes every later month, replacing one set earlier for just a month", () => {
    const once = reviseAll([popup], popup, { ...popup, bonus: 80 }, "2027-04", "once", "v2");
    const base = once.find((g) => activeIn(g, "2027-03"))!;
    const all = reviseAll(once, base, { ...base, bonus: 60 }, "2027-03", "onward", "v3");
    const bonus = (m: string) => all.filter((g) => activeIn(g, m)).map((g) => g.bonus);
    expect(["2027-02", "2027-03", "2027-04", "2027-09"].map(bonus)).toEqual([[popup.bonus], [60], [60], [60]]);
  });

  it("changes a goal in place when it only starts this period", () => {
    const fresh = { ...popup, starts: "2027-02" };
    expect(revise(fresh, { ...fresh, bonus: 80 }, "2027-02", "v2")).toEqual([{ ...fresh, bonus: 80 }]);
  });

  it("starts and stops on whole periods", () => {
    expect(openFrom("monthly", TODAY)).toBe("2027-02");
    expect(openFrom("quarterly", TODAY)).toBe("2027-01");
    expect(stopFrom("monthly", TODAY)).toBe("2027-03");
    expect(stopFrom("quarterly", TODAY)).toBe("2027-04");
    expect(stopFrom("monthly", "2027-12-05")).toBe("2028-01");
  });
});

describe("goal comments", () => {
  it("are read by everyone on the goal and the owner", () => {
    const goal = { people: ["maya", "sam"] };
    expect(canReadNotes({ id: "maya", owner: false }, goal) && canReadNotes({ id: "sam", owner: false }, goal)).toBe(true);
    expect(canReadNotes({ id: "owner", owner: true }, goal)).toBe(true);
    expect(canReadNotes({ id: "priya", owner: false }, goal)).toBe(false);
  });
});

describe("recurring periods", () => {
  it("rolls each goal on to its next period on its own cadence", () => {
    const day = "2027-03-01";
    expect(periodOf("monthly", day.slice(0, 7))).toBe("2027-03");
    expect(periodOf("quarterly", day.slice(0, 7))).toBe("2027-Q1");
    expect(elapsedFraction("2027-02", day)).toBe(1);
    expect(elapsedFraction("2027-Q1", day)).toBeLessThan(1);
  });

  it("does not call a fresh period behind pace on its first day", () => {
    const events = { kind: "atLeast" as const, target: 4, unit: "event" };
    expect(partStatus(events, 0, elapsedFraction("2027-03", "2027-03-01"))).toBe("on_track");
    expect(partStatus(events, 1, elapsedFraction("2027-03", "2027-03-20"))).toBe("at_risk");
  });
});

describe("links", () => {
  it("get a plain name instead of the address", () => {
    expect(["https://x.slack.com/archives/C1/p2", "https://maps.app.goo.gl/abc", "https://www.instagram.com/p/1", "https://example.com/a"].map(linkLabel)).toEqual(["Slack message", "Google review", "Instagram post", "example.com"]);
  });
});

describe("late starts", () => {
  const goal = COVERAGE;
  const late = (id: string, lateMinutes?: number) => ({ id, date: "2027-01-05", title: id, source: "Timecards", state: "counts" as const, lateMinutes });
  const facts = { shifts: { items: [late("missed"), late("exactly", 60), late("over", 61)] } };

  it("flags only starts later than the grace period, and always a shift nobody worked", () => {
    expect(withinRules(goal, facts)!.shifts.items.map((i) => i.id)).toEqual(["missed", "over"]);
  });
  it("follows the grace period set on the goal", () => {
    const at = (graceMinutes: number) => withinRules({ ...goal, parts: goal.parts.map((p) => ({ ...p, graceMinutes })) }, facts)!.shifts.items.length;
    expect([at(0), at(30), at(90)]).toEqual([3, 3, 1]);
  });
});

describe("sharing a goal", () => {
  it("is one record for everyone, or one each", () => {
    expect(teams(["maya", "jordan"], true)).toEqual([["maya", "jordan"]]);
    expect(teams(["maya", "jordan"], false)).toEqual([["maya"], ["jordan"]]);
  });
  it("recognises the same goal held by someone else", () => {
    const task = (who: string) => goalOf("tasks", [who], { id: "tasks", label: "Tasks", measure: { kind: "zero", unit: "late task" } });
    const [a, b] = [task("maya"), task("priya")];
    expect(sameGoal(a, b)).toBe(true);
    expect(sameGoal(a, a)).toBe(false);
  });
});

describe("uncovered shifts that changed store hours", () => {
  const i = (id: string, date: string, hours: [string, string], extra = {}) => ({ id, date, title: id, source: "", state: "counts" as const, store: "austin", hours, ...extra });
  const late = i("opened late", "2027-01-05", ["09:00", "10:30"]);
  const linked = (...shifts: ReturnType<typeof i>[]) => [...hoursImpact({ shifts: { items: shifts }, hours: { items: [late] } }).keys()];

  it("links a shift with no one while the store was shut, both ways", () => {
    expect(linked(i("opener", "2027-01-05", ["08:30", "16:00"]))).toEqual(["opener", "opened late"]);
  });
  it("leaves out the same day at another time, another day, another store and covered shifts", () => {
    expect(linked(
      i("evening", "2027-01-05", ["15:30", "19:30"]),
      i("next day", "2027-01-06", ["08:30", "16:00"]),
      i("other store", "2027-01-05", ["08:30", "16:00"], { store: "houston" }),
      i("covered", "2027-01-05", ["08:30", "16:00"], { state: "covered" }),
    )).toEqual([]);
  });
  it("is one item: the hours change follows the shift's decision, and its comments move there", () => {
    const note = { by: "Maya", at: "2027-01-05T10:00:00-06:00", reason: "Opened as soon as I got in" };
    const facts = (state: "counts" | "excused") => joinHours({ shifts: { items: [i("opener", "2027-01-05", ["08:30", "16:00"], { state })] }, hours: { items: [{ ...late, comments: [note] }, i("holiday", "2027-01-07", ["14:00", "19:00"])] } })!;
    expect(facts("excused").hours.items.map((x) => x.state)).toEqual(["excused", "counts"]);
    expect(facts("counts").hours.items.map((x) => x.state)).toEqual(["counts", "counts"]);
    expect(facts("counts").shifts.items[0].comments).toEqual([note]);
  });
});

describe("months ahead", () => {
  it("lists the next months across a year end", () => {
    expect(monthsAhead("2026-12-28", 3)).toEqual(["2027-01", "2027-02", "2027-03"]);
    expect(monthsAhead("2027-01-31", 2)).toEqual(["2027-02", "2027-03"]);
  });
  it("judges nothing before the month begins, and keeps the full bonus open", () => {
    const goal = POPUPS;
    const r = notBegun(goalResult(goal, undefined, 0, "2027-12"));
    expect([r.status, r.parts[0].status, r.open]).toEqual(["not_started", "not_started", goal.bonus]);
  });
});

describe("tasks on time", () => {
  const goal = (graceDays: number): Goal => ({
    id: "t", people: ["m"], stores: ["austin"], kind: "tasks", title: "Tasks", cadence: "monthly", bonus: 100, history: [],
    parts: [{ id: "late", label: "No task finished late", source: "Store Tasks", measure: { kind: "zero", unit: "late task" }, graceDays }],
  });
  const task = (id: string, lateDays: number): Item => ({ id, date: "2026-12-10", title: id, source: "Store Tasks", state: "counts", lateDays });
  const facts = { late: { items: [task("a", 1), task("b", 2), task("c", 9)] } };
  it("flags a task only past the days allowed on the goal", () => {
    const ids = (days: number) => withinRules(goal(days), facts)!.late.items.map((i) => i.id);
    expect(ids(0)).toEqual(["a", "b", "c"]);
    expect(ids(1)).toEqual(["b", "c"]);
    expect(ids(2)).toEqual(["c"]);
  });
  it("records a change to the days allowed", () => {
    expect(describeChanges(goal(1), goal(3))).toContain("1 → 3 days grace");
  });
});

describe("where a bonus stands", () => {
  it("is hit as soon as the goal is, missed only after the period ends, and open while flags wait", () => {
    expect([standing("earned", false, 0), standing("missed", true, 0)]).toEqual(["hit", "missed"]);
    expect([standing("on_track", false, 2), standing("missed", false, 0), standing("missed", true, 2)]).toEqual(["open", "open", "open"]);
    expect(standing("on_track", false, 0)).toBe("on_track");
  });

  it("an excused item never pulls the score down", () => {
    const shifts = { unit: "uncovered shift", total: 112, kind: "timed" as const };
    expect(flagSummary({ ...shifts, counts: 0, excused: 6 })).toBe("All 112 shifts covered or excused");
    expect(flagSummary({ ...shifts, counts: 5, excused: 1 })).toBe("107 of 112 covered or excused (95%)");
    expect(flagSummary({ ...shifts, counts: 0, excused: 0 })).toBe("All 112 shifts covered on time");
    const hours = { unit: "store-hours change", kind: "shift" as const };
    expect(flagSummary({ ...hours, counts: 0, excused: 3 })).toBe("3 store-hours changes, all excused");
    expect(flagSummary({ ...hours, counts: 0, excused: 0 })).toBe("No store-hours changes");
  });
});
