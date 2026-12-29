// @vitest-environment jsdom
// Issue #512 / #596: the labor % cap is hard — only the minimum on the floor is drafted past it;
// the solo rule, day rules and order-driven shifts stop at it.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/labor/actions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(
    Object.keys(actual).map((k) => [k, vi.fn().mockResolvedValue({ ok: true, data: { running: null } })]),
  );
});
vi.mock("@/lib/actions/ActionToast", () => ({ useActionToast: () => ({ push: vi.fn() }) }));
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LaborCoveragePanel } from "@/components/labor/LaborCoveragePanel";
import { shiftCalendarDate } from "@/lib/filters/range";
import type { TrendDay } from "@/lib/labor/demand-trend";
import { DEFAULT_RULES, type RulesVersion, type ScheduleRules } from "@/lib/labor/schedule-inputs";
import type { ScheduledShiftInput } from "@/lib/labor/coverage-model";
import type { PushRow } from "@/lib/labor/schedule-push";
import type { DemandCell } from "@/lib/labor/staffing-need";

afterEach(cleanup);
// jsdom has no layout scrolling; the day strip centres the selected chip on mount.
Element.prototype.scrollTo = () => {};

const TODAY = "2026-11-15";
const WEEK = "2026-11-16";
const WIN = { start: WEEK, end: "2026-11-22", label: "Next week", preset: "custom" as const };
const STAFF = ["A", "B", "C", "D", "E", "F", "G", "H"].map((x) => `Staff, ${x}`);

// 4 orders every open hour (two on the floor with the solo rule), 12 at noon (a 3rd person at 5/person).
const DEMAND: DemandCell[] = Array.from({ length: 7 }, (_, dow) =>
  Array.from({ length: 15 }, (_, i) => ({ dow, hour: 6 + i, orders: 6 + i === 12 ? 12 : 4 })),
).flat();

/** 8 flat weeks: $1,000 and 100 orders a day; labor $ per paid hour = cost ÷ 30. */
const trend = (cost: number): TrendDay[] =>
  Array.from({ length: 56 }, (_, i) => ({
    date: shiftCalendarDate(TODAY, "day", -56 + i),
    orders: 100,
    net_sales: 1000,
    labor_cost: cost,
    hours: 30,
  }));

const rules = (laborCapPct: number | null, hardCap = true, capHoursWeek: number | null = null): ScheduleRules => ({
  ...DEFAULT_RULES,
  dayRules: [],
  staffing: {
    ...DEFAULT_RULES.staffing,
    ordersPerPerson: 5,
    soloMaxOrders: 2,
    soloMinMin: 60,
    laborCapPct,
    capHoursWeek,
    hardCap,
    trendWeights: [0.4, 0.3, 0.2, 0.1],
    minShiftMin: 240,
    maxShiftMin: 540,
    shiftTimes: "need",
    unpaidMealMin: 0,
  },
});

const history = (r: ScheduleRules): RulesVersion[] => [
  { version: 30, rules: r, savedStaffing: true, note: null, createdBy: "adi@mypalmetto.co", createdAt: "2026-11-14T12:00:00Z" },
];

function draftText(opts: {
  cap: number | null;
  hard?: boolean;
  cost?: number;
  goal?: number;
  hours?: number;
  pushRows?: PushRow[];
  scheduled?: ScheduledShiftInput[];
}) {
  render(
    <LaborCoveragePanel
      store="palmetto"
      win={WIN}
      actuals={[]}
      scheduled={opts.scheduled ?? []}
      laborTypes={null}
      todayIso={TODAY}
      demand={DEMAND}
      trendDays={trend(opts.cost ?? 400)}
      goalHoursWeek={opts.goal}
      rulesHistory={history(rules(opts.cap, opts.hard, opts.hours ?? null))}
      activeStaff={STAFF}
      savedPushRows={opts.pushRows}
    />,
  );
  return screen.getByTestId("shift-draft").textContent ?? "";
}

const totalHours = (text: string) => Number(/=\s*(\d+)h/.exec(text)?.[1]);

describe("labor % cap in the shift draft", () => {
  // Minimum: one on the floor 6:30 AM–8:30 PM = 14h × 7 = 98h. The solo rule (4 orders/hour > 2)
  // wants two all day = 196h.
  it("drafts the minimum on the floor even when it alone is over the cap, and says so", () => {
    // cap = 10% × $7,000 ÷ ($480 / 30h) = 43.75h, under the 98h minimum.
    const text = draftText({ cap: 0.1, cost: 480 });
    expect(text).toContain("44h cap · 10% of $7.0k forecast sales");
    expect(totalHours(text)).toBeGreaterThanOrEqual(98);
    expect(totalHours(text)).toBeLessThan(110);
    expect(text).toMatch(/Over cap: the minimum on the floor needs 98h vs the 44h cap/);
  });

  it("a soft cap (saved before hard caps) still drafts the solo rule past it", () => {
    const text = draftText({ cap: 0.4, cost: 480, hard: false });
    expect(totalHours(text)).toBeGreaterThanOrEqual(196);
    expect(text).toMatch(/Over the cap: the staffing minimum needs these shifts/);
    expect(screen.queryByTestId("cap-details")).toBeNull();
  });

  it("stops the solo rule at the cap", () => {
    // cap = 40% × $7,000 ÷ ($480 / 30h) = 175h: past the minimum, short of two all day.
    const text = draftText({ cap: 0.4, cost: 480 });
    expect(text).toContain("175h cap · 40% of $7.0k forecast sales");
    const total = totalHours(text);
    expect(total).toBeGreaterThan(98);
    expect(total).toBeLessThanOrEqual(175);
    expect(text).toMatch(/Cap reached — [\d.]+h of day & solo rules and [\d.]+h of busy-hour demand left uncovered/);
  });

  it("stops order-driven shifts at the cap", () => {
    const text = draftText({ cap: 0.4 });
    expect(text).toContain("210h cap · 40% of $7.0k forecast sales");
    const total = totalHours(text);
    expect(total).toBeGreaterThan(196);
    expect(total).toBeLessThanOrEqual(210);
    expect(text).toMatch(/Cap reached — [\d.]+h of busy-hour demand left uncovered/);
  });

  it("covers every noon peak when the cap allows it", () => {
    const text = draftText({ cap: 1 });
    expect(totalHours(text)).toBeGreaterThanOrEqual(196 + 7 * 4);
    expect(text).not.toMatch(/reached/);
    expect(text).toMatch(/[\d.]+h of the cap unused/);
  });

  it("keeps the weekly hours goal when no labor cap is set (older rule versions)", () => {
    const text = draftText({ cap: null, goal: 300 });
    expect(text).toContain("of 300h goal");
    expect(text).not.toContain("forecast sales");
  });

  it("hard-caps a fixed weekly hours cap when there is no labor % cap (a new store)", () => {
    // Minimum 98h; the solo rule wants 196h; the 150h cap sits between, so a hard cap stops at it.
    const text = draftText({ cap: null, hard: true, hours: 150, goal: 300 });
    expect(text).toContain("150h cap · fixed hours");
    const total = totalHours(text);
    expect(total).toBeGreaterThan(98);
    expect(total).toBeLessThanOrEqual(150);
    expect(text).toMatch(/Cap reached/);
  });

  it("suggests cuts on a published week ADP has over the cap, ready to add to changes", () => {
    // Three people 6:30 AM–8:30 PM every day = 3 × 13.5 paid h × 7 = 283.5h vs the 210h cap.
    const day = (i: number) => shiftCalendarDate(WEEK, "day", i);
    const scheduled: ScheduledShiftInput[] = Array.from({ length: 7 }, (_, i) =>
      STAFF.slice(0, 3).map((employee) => ({
        date: day(i),
        employee,
        labor_bucket: "parttime",
        scheduled_hours: 13.5,
        shift_ranges_json: JSON.stringify(["6:30 AM - 8:30 PM"]),
      })),
    ).flat();
    const text = draftText({ cap: 0.4, scheduled });
    expect(text).toMatch(/Suggested cuts — ADP has [\d.]+h over the cap; these save [\d.]+h/);
    const cuts = screen.getByTestId("cap-cuts");
    expect(cuts.textContent).toMatch(/Staff, A[\d.]+ → [\d.]+h/);
    expect(screen.getByRole("button", { name: /Add \d+ cuts to changes/ })).toBeTruthy();
  });

  it("leaves a week already saved to ADP exactly as saved", () => {
    const pushRows: PushRow[] = [
      {
        push_id: "p1",
        row_key: `${WIN.end}|1`,
        date: WIN.end,
        employee: "Staff, A",
        start_min: 390,
        end_min: 870,
        status: "published",
        error: null,
        updated_at: "2026-11-14T12:00:00Z",
      },
    ];
    const text = draftText({ cap: 0.4, pushRows });
    expect(text).toContain("Locked — saved to ADP");
    expect(text).not.toMatch(/Cap reached|Over the cap/);
  });
});

describe("new-hire training under a hard hours cap", () => {
  const { prepMin, closeoutMin } = DEFAULT_RULES.staffing;
  const SHIFTS = [[390, 690], [660, 900], [900, 1230], [990, 1230]].map(([startMin, endMin]) => ({ startMin: startMin!, endMin: endMin! }));
  const SET_HOURS = 7 * (5 + 4 + 5.5 + 4);
  const NEW = "New, Hire";
  const clock = (m: number) => `${Math.floor(m / 60) % 12 || 12}:${String(m % 60).padStart(2, "0")} ${m < 720 ? "AM" : "PM"}`;
  const shift = (i: number, employee: string, s: { startMin: number; endMin: number }): ScheduledShiftInput => ({
    date: shiftCalendarDate(WEEK, "day", i),
    employee,
    labor_bucket: "parttime",
    scheduled_hours: (s.endMin - s.startMin) / 60,
    shift_ranges_json: JSON.stringify([`${clock(s.startMin)} - ${clock(s.endMin)}`]),
  });
  const show = (scheduled: ScheduledShiftInput[], todayIso = TODAY, win: typeof WIN = WIN) => {
    const base = rules(null, true, SET_HOURS);
    const r: ScheduleRules = {
      ...base,
      staffing: {
        ...base.staffing,
        shiftTimes: "fixed",
        firstMonthWeekHours: null,
        shiftSets: [{ openMin: 390 + prepMin, closeMin: 1230 - closeoutMin, shifts: SHIFTS }],
        training: { ...base.staffing.training, experienced: ["Staff, A", "Staff, B", "Staff, C"] },
      },
    };
    render(
      <LaborCoveragePanel
        store="palmetto" win={win} actuals={[]} scheduled={scheduled} laborTypes={null} todayIso={todayIso}
        demand={DEMAND} trendDays={trend(400)} rulesHistory={history(r)} activeStaff={[...STAFF, NEW]}
        trainingHistory={{ actuals: [], upcoming: scheduled, hireDates: [{ employee: NEW, hire_date: "2026-11-10" }] }}
      />,
    );
  };
  const text = (scheduled: ScheduledShiftInput[]) => {
    show(scheduled);
    return screen.getByTestId("shift-draft").textContent ?? "";
  };

  it("drafts it on top of a full cap, and the set keeps every hour", () => {
    const t = text([]);
    expect(t).toMatch(new RegExp(`= 130h of 130h cap`));
    expect(t).toMatch(/\+ [\d.]+h training on top/);
    expect(t).not.toMatch(/New, Hire 0\.0h/);
  });

  it("doesn't clear anyone on this week's suggestions: next week they still train beside someone", () => {
    show([], WEEK, { ...WIN, start: WEEK, end: "2026-11-29" });
    const weekOf = (day: string) => {
      fireEvent.click(screen.getAllByRole("option").find((o) => o.textContent?.includes(day))!);
      return screen.getByTestId("shift-draft").textContent ?? "";
    };
    const trained = (t: string) => Number(/\+ ([\d.]+)h training on top/.exec(t)?.[1] ?? 0);
    // This week's suggestions alone would finish all of it.
    expect(trained(weekOf("Nov 18"))).toBeGreaterThanOrEqual(18);
    const next = weekOf("Nov 24");
    expect(next).toContain("Week of Nov 23");
    expect(trained(next)).toBeGreaterThanOrEqual(18);
  });

  it("stays put once it's all in ADP: no cuts, no duplicates", () => {
    const days = Array.from({ length: 7 }, (_, i) => i);
    const set = days.flatMap((i) => SHIFTS.map((s, k) => shift(i, STAFF[k]!, s)));
    // Openers beside A, a mid beside B, closers beside C.
    const training = [[0, 0], [1, 0], [2, 1], [3, 2], [4, 2]].map(([i, k]) => shift(i!, NEW, SHIFTS[k!]!));
    const t = text([...set, ...training]);
    expect(t).toContain("= 130h of 130h cap · fixed hours + 25.0h training on top");
    expect(t).not.toMatch(/Suggested cuts|draft \(/);
  });
});
