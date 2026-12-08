// @vitest-environment jsdom
/**
 * NumberField used to reject mid-edit values below `min` while remaining fully
 * controlled — typing "3" on the way to "35" snapped the Labor cost % back to 40.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ScheduleInputsPanel } from "@/components/labor/ScheduleInputsPanel";
import { DEFAULT_RULES, type ScheduleRules } from "@/lib/labor/schedule-inputs";

afterEach(cleanup);

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/labor/actions", () => ({
  saveScheduleRulesAction: vi.fn().mockResolvedValue({ ok: true, data: { version: 1 } }),
}));
vi.mock("@/lib/actions/useConsoleAction", () => ({
  useConsoleAction: () => ({ run: vi.fn(), isPending: false }),
}));

const rules = (patch: Partial<ScheduleRules["staffing"]> = {}): ScheduleRules => ({
  ...DEFAULT_RULES,
  staffing: {
    ...DEFAULT_RULES.staffing,
    laborCapPct: 0.4,
    trendWeights: [0.4, 0.3, 0.2, 0.1],
    ...patch,
  },
});

function openPanel(onChange = vi.fn()) {
  render(
    <ScheduleInputsPanel
      rules={rules()}
      onChange={onChange}
      employees={["Amy"]}
      deliveryDates={[]}
      dirty={false}
      onDiscard={() => {}}
      savedVersion={34}
      history={[
        {
          version: 34,
          rules: rules(),
          savedStaffing: true,
          note: null,
          createdBy: "adi@mypalmetto.co",
          createdAt: "2026-11-27T12:00:00Z",
        },
      ]}
      cap={{ kind: "labor", hours: 180, pct: 0.4, sales: 7300 }}
      trend={{ factor: 0.81, sales: 7300, costPerHour: 16.16 }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /scheduling rules/i }));
  return onChange;
}

describe("NumberField mid-edit (Weekly cap)", () => {
  it("lets Labor cost at most go from 40 to 35 (digits below min while typing)", () => {
    const onChange = openPanel();
    const input = screen.getByLabelText(/labor cost at most/i) as HTMLInputElement;
    expect(input.value).toBe("40");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "3" } });
    expect(input.value).toBe("3");
    fireEvent.change(input, { target: { value: "35" } });
    expect(input.value).toBe("35");
    expect(onChange).toHaveBeenCalled();
    const last = onChange.mock.calls.at(-1)?.[0] as ScheduleRules;
    expect(last.staffing.laborCapPct).toBe(0.35);
  });

  it("keeps an incomplete value visible while focused, then snaps back on blur if still below min", () => {
    const onChange = openPanel();
    const input = screen.getByLabelText(/labor cost at most/i) as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "3" } });
    expect(input.value).toBe("3");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(input.value).toBe("40");
  });
});

describe("Weekly cap mode (% of sales / fixed hours)", () => {
  it("switches to a hard fixed-hours cap and clears the % cap", () => {
    const onChange = openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Fixed hours" }));
    const next = onChange.mock.calls.at(-1)?.[0] as ScheduleRules;
    expect(next.staffing).toMatchObject({ laborCapPct: null, capHoursWeek: 180, hardCap: true });
  });

  it("switches back to a % cap and clears the fixed hours", () => {
    const onChange = openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "No cap" }));
    const off = onChange.mock.calls.at(-1)?.[0] as ScheduleRules;
    expect(off.staffing).toMatchObject({ laborCapPct: null, capHoursWeek: null });
  });
});
