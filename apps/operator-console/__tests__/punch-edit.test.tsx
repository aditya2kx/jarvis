// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PunchGapsPanel } from "@/components/labor/PunchGapsPanel";
import { mergePunchDays, type PunchDayRow } from "@/lib/labor/punch-gaps";

const editPunchEntryAction = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/labor/actions", () => ({
  editPunchEntryAction: (...a: unknown[]) => editPunchEntryAction(...a),
  decidePunchGapAction: vi.fn(),
  acceptPunchGapsAction: vi.fn(),
  dismissPunchGapsAction: vi.fn(),
  writePunchGapsToAdpAction: vi.fn(),
  pollPunchGapWriteAction: vi.fn(),
}));
vi.mock("@/lib/actions/useConsoleAction", () => ({
  useConsoleAction: () => {
    const [error, setError] = useState<string | null>(null);
    return { run: (fn: () => Promise<unknown>) => fn(), isPending: false, error, setError };
  },
}));

afterEach(cleanup);
beforeEach(() => editPunchEntryAction.mockReset().mockResolvedValue({ ok: true }));

function day(over: Partial<PunchDayRow> = {}): PunchDayRow {
  return {
    date: "2026-11-17",
    employee: "Johnson, Dolce",
    entries_json: JSON.stringify([{ in: "14:00", out: "20:00", hours: 6 }]),
    shift_ranges_json: null,
    decision_id: null,
    decision_action: null,
    decision_in_time: null,
    decision_out_time: null,
    decision_status: null,
    decision_error: null,
    decided_by: null,
    decided_at: null,
    ...over,
  };
}

function show(row: PunchDayRow) {
  render(<PunchGapsPanel gaps={mergePunchDays([], [row], [])} periodLabel="p" />);
}

describe("Punches: edit a closed punch", () => {
  it("records a one-minute change to the clock-out of a clean day", async () => {
    show(day());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Clock-out time, punch 1"), { target: { value: "20:01" } });
    fireEvent.click(screen.getByRole("button", { name: "Save punch change" }));
    await waitFor(() => expect(editPunchEntryAction).toHaveBeenCalledTimes(1));
    expect(editPunchEntryAction).toHaveBeenCalledWith({
      date: "2026-11-17", employee: "Johnson, Dolce", op: "edit", index: 0, inTime: "14:00",
      outTime: "20:01",
    });
  });

  it("refuses an unchanged or backwards punch without calling the server", () => {
    show(day());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save punch change" }));
    expect(screen.getByText("Nothing changed.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Clock-out time, punch 1"), { target: { value: "13:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save punch change" }));
    expect(screen.getByText("Out must be after In.")).toBeInTheDocument();
    expect(editPunchEntryAction).not.toHaveBeenCalled();
  });

  it("shows a pending edit with what ADP had, and allows re-editing it", () => {
    show(day({
      decision_id: "e1", decision_action: "edit", decision_in_time: "14:00",
      decision_out_time: "20:01", decision_status: "recorded", decision_entry_index: 0,
      decision_prev_in_time: "14:00", decision_prev_out_time: "20:00",
    }));
    expect(screen.getByText("was 2:00 PM–8:00 PM")).toBeInTheDocument();
    expect(screen.getByText("Not yet in ADP")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /edit punches for johnson, dolce/i }));
    expect(screen.getByLabelText("Clock-out time, punch 1")).toHaveValue("20:01");
  });

  it("records an added punch beside the existing one", async () => {
    show(day());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Add punch" }));
    fireEvent.change(screen.getByLabelText("Clock-in time, new punch"), { target: { value: "20:30" } });
    fireEvent.change(screen.getByLabelText("Clock-out time, new punch"), { target: { value: "20:40" } });
    fireEvent.click(screen.getByRole("button", { name: "Save punch change" }));
    await waitFor(() => expect(editPunchEntryAction).toHaveBeenCalledTimes(1));
    expect(editPunchEntryAction).toHaveBeenCalledWith({
      date: "2026-11-17", employee: "Johnson, Dolce", op: "add", index: null, inTime: "20:30",
      outTime: "20:40",
    });
  });

  it("records a deleted punch, and refuses two changes at once", async () => {
    show(day({ entries_json: JSON.stringify([
      { in: "14:00", out: "20:00", hours: 6 }, { in: "20:30", out: "20:31", hours: 0.02 },
    ]) }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete punch 2" }));
    expect(screen.getByLabelText("Clock-out time, punch 2")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Clock-out time, punch 1"), { target: { value: "20:01" } });
    fireEvent.click(screen.getByRole("button", { name: "Save punch change" }));
    expect(screen.getByText("Change one punch at a time.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Clock-out time, punch 1"), { target: { value: "20:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save punch change" }));
    await waitFor(() => expect(editPunchEntryAction).toHaveBeenCalledTimes(1));
    expect(editPunchEntryAction).toHaveBeenCalledWith({
      date: "2026-11-17", employee: "Johnson, Dolce", op: "delete", index: 1, inTime: null,
      outTime: null,
    });
  });

  it("shows a pending delete and reopens with that punch marked", () => {
    show(day({
      entries_json: JSON.stringify([
        { in: "14:00", out: "20:00", hours: 6 }, { in: "20:30", out: "20:31", hours: 0.02 },
      ]),
      decision_id: "x1", decision_action: "delete_entry", decision_status: "recorded",
      decision_entry_index: 1, decision_prev_in_time: "20:30", decision_prev_out_time: "20:31",
    }));
    expect(screen.getByText("Deleted")).toBeInTheDocument();
    expect(screen.getByText("delete 8:30 PM – 8:31 PM")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /edit punches for johnson, dolce/i }));
    expect(screen.getByRole("button", { name: "Keep punch 2" })).toBeInTheDocument();
  });

  it("locks the row while its change is being written to ADP", () => {
    show(day({
      decision_id: "e1", decision_action: "edit", decision_in_time: "14:00",
      decision_out_time: "20:01", decision_status: "applying", decision_entry_index: 0,
      decision_prev_in_time: "14:00", decision_prev_out_time: "20:00",
    }));
    expect(screen.queryByRole("button", { name: /edit punches/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});
