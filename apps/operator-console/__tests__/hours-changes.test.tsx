// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ScheduleInputsPanel } from "@/components/labor/ScheduleInputsPanel";
import {
  ALL_DAYS,
  DEFAULT_RULES,
  DEFAULT_STAFFING,
  hoursChangeOn,
  openHoursOn,
  parseScheduleRules,
  staffedOn,
  type HoursChange,
  type OpenHours,
  type ScheduleRules,
  type StoreHours,
} from "@/lib/labor/schedule-inputs";

afterEach(cleanup);
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/labor/actions", () => ({ saveScheduleRulesAction: vi.fn() }));
vi.mock("@/lib/actions/useConsoleAction", () => ({ useConsoleAction: () => ({ run: vi.fn(), isPending: false }) }));

const NINE_7 = { openMin: 540, closeMin: 1140 };
const NINE_6 = { openMin: 540, closeMin: 1080 };
/** Square after a holiday edit: Thursdays close at 6. */
const square: StoreHours = {
  days: ALL_DAYS.map((d): OpenHours => (d === 3 ? NINE_6 : NINE_7)),
  source: "square",
  asOf: "2026-12-28T15:00:00Z",
  changed: null,
};
const change = (id: string, from: string, to: string | null, open: OpenHours, days: number[] = [...ALL_DAYS]): HoursChange => ({
  id, from, to, days, open, note: "",
});
const withChanges = (...hoursChanges: HoursChange[]) => ({ ...DEFAULT_STAFFING, hoursChanges });
const parse = (hoursChanges: unknown) =>
  parseScheduleRules({ dayRules: [], staffRules: [], staffing: { ...DEFAULT_STAFFING, hoursChanges } }).staffing.hoursChanges;

describe("dated store hours", () => {
  it("keeps a holiday Thursday short and gives January Thursdays the regular hours, whatever Square says", () => {
    const s = withChanges(change("nye", "2026-12-31", "2026-12-31", NINE_6), change("jan", "2027-01-01", null, NINE_7));
    expect(staffedOn(s, square, "2026-12-31")).toEqual([510, 1110]);
    expect(staffedOn(s, square, "2027-01-07")).toEqual([510, 1170]);
    expect(openHoursOn(s, square, "2026-12-24")).toEqual(NINE_6);
  });

  it("lets the shorter stretch win, then the later start", () => {
    const list = [
      change("spring", "2027-03-01", null, { openMin: 420, closeMin: 1200 }),
      change("jan", "2027-01-01", null, NINE_7),
      change("week", "2027-03-08", "2027-03-14", NINE_6),
      change("day", "2027-03-10", "2027-03-10", null),
    ];
    const on = (iso: string) => hoursChangeOn(list, iso)?.id;
    expect([on("2026-12-31"), on("2027-02-28"), on("2027-03-01"), on("2027-03-09"), on("2027-03-10"), on("2027-03-15")]).toEqual([
      undefined, "jan", "spring", "week", "day", "spring",
    ]);
  });

  it("covers only the weekdays picked, and closes a closed day", () => {
    const s = withChanges(change("sun", "2027-01-01", null, null, [6]));
    expect(staffedOn(s, square, "2027-01-10")).toBeNull();
    expect(staffedOn(s, square, "2027-01-11")).toEqual([510, 1170]);
  });

  it("applies without Square hours, and ignores a row with no date yet", () => {
    expect(staffedOn(withChanges(change("a", "2027-01-01", null, NINE_7)), null, "2027-01-02")).toEqual([510, 1170]);
    expect(hoursChangeOn([change("a", "", null, null)], "2027-01-02")).toBeNull();
  });

  it("loads older versions with none, sorts by date, and rejects bad rows", () => {
    expect(parse(undefined)).toEqual([]);
    expect(parse([change("b", "2027-01-01", null, NINE_7), change("a", "2026-12-31", "2026-12-31", null)]).map((c) => c.id)).toEqual(["a", "b"]);
    expect(() => parse([change("a", "", null, NINE_7)])).toThrow("needs a date");
    expect(() => parse([change("a", "2027-01-02", "2027-01-01", NINE_7)])).toThrow("on or after");
    expect(() => parse([change("a", "2027-01-02", null, { openMin: 600, closeMin: 600 })])).toThrow("before closing");
    expect(() => parse([change("a", "2027-01-02", null, NINE_7, [])])).toThrow("at least one day");
  });
});

describe("Holiday and future hours editor", () => {
  function setup(initial: HoursChange[] = []) {
    let latest: ScheduleRules;
    function Host() {
      const [rules, setRules] = useState<ScheduleRules>({ ...DEFAULT_RULES, staffing: withChanges(...initial) });
      latest = rules;
      return (
        <ScheduleInputsPanel rules={rules} onChange={setRules} employees={[]} deliveryDates={[]} dirty={false} onDiscard={() => {}} savedVersion={1} history={[]} storeHours={square} />
      );
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: /Scheduling rules/ }));
    return { box: within(screen.getByTestId("hours-changes")), changes: () => latest.staffing.hoursChanges };
  }

  it("adds a one-day holiday that stays one day when its date moves, and can be closed", () => {
    const { box, changes } = setup();
    fireEvent.click(box.getByRole("button", { name: /Holiday hours/ }));
    fireEvent.change(box.getByLabelText(/^First date/), { target: { value: "2030-12-25" } });
    fireEvent.click(box.getByRole("switch", { name: /^Open/ }));
    expect(changes()).toMatchObject([{ from: "2030-12-25", to: "2030-12-25", open: null }]);
  });

  it("starts new regular hours from the store's usual hours and says when Square needs changing", () => {
    const { box, changes } = setup();
    fireEvent.click(box.getByRole("button", { name: /New regular hours/ }));
    expect(changes()).toMatchObject([{ to: null, open: NINE_7, days: [...ALL_DAYS] }]);
    expect(box.getByText(/Change Square on/)).toBeInTheDocument();
  });

  it("says when Square has caught up", () => {
    const { box } = setup([change("a", "2026-01-01", null, NINE_7, [0, 1])]);
    expect(box.getByText(/you can remove this row/)).toBeInTheDocument();
  });

  it("hides past holidays until asked", () => {
    const { box } = setup([change("a", "2020-12-25", "2020-12-25", null)]);
    expect(box.queryByTestId("hours-change")).toBeNull();
    fireEvent.click(box.getByRole("button", { name: "Show 1 past" }));
    expect(box.getByTestId("hours-change")).toBeInTheDocument();
  });
});
