import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RowDue, SETTLE_MS } from "./RowFields";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const setup = () => {
  const onSave = vi.fn();
  const view = render(<RowDue title="Fix door" due="2026-12-18" late onSave={onSave} />);
  const input = screen.getByLabelText("Due date of Fix door");
  return { onSave, view, pick: (value: string) => fireEvent.change(input, { target: { value } }), input };
};

describe("due date on a list row", () => {
  it("saves once, with the date it settled on", () => {
    const { onSave, pick, input } = setup();
    pick("2027-01-18");
    pick("2027-01-05");
    expect(onSave).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SETTLE_MS);
    fireEvent.blur(input);
    expect(onSave.mock.calls).toEqual([["2027-01-05"]]);
  });
  it("saves on the way out of the list", () => {
    const { onSave, pick, view } = setup();
    pick("2027-01-05");
    view.unmount();
    expect(onSave.mock.calls).toEqual([["2027-01-05"]]);
  });
  it("saves nothing when cleared or put back", () => {
    const { onSave, pick, view } = setup();
    pick("");
    pick("2027-01-05");
    pick("2026-12-18");
    view.unmount();
    expect(onSave).not.toHaveBeenCalled();
  });
});
