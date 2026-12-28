import { describe, expect, it } from "vitest";
import type { TrackerItem } from "./api";
import { activityOf, needsDue } from "./taskActivity";

const base: TrackerItem = {
  id: "a", title: "Fix door", detail: "", owners: ["m"], tags: [], due: "2026-12-20", status: "done", created_by: "o", created_at: "2026-12-01T10:00:00Z",
  done_by: "m", done_at: "2026-12-19T10:00:00Z", notes: [],
};
const name = (id: string) => ({ o: "Omar", m: "Maya", p: "Priya" })[id] ?? "Someone";

describe("task activity", () => {
  it("says who moved the date or reassigned it, from what to what, newest first", () => {
    const log = [
      { at: "1", by: "defaults", was: { due: null } },
      { at: "2", by: "o", was: { owners: ["p"] } },
      { at: "3", by: "m", was: { due: "2026-12-10" } },
      { at: "4", by: "o", was: { due: "2026-12-15" } },
      { at: "5", by: "m", was: { status: "open" as const } },
    ];
    expect(activityOf({ ...base, log }, name).map((a) => `${a.by} ${a.what}`)).toEqual([
      "Maya marked it done",
      "Omar moved the due date from Dec 15 to Dec 20",
      "Maya moved the due date from Dec 10 to Dec 15",
      "Omar reassigned it from Priya to Maya",
      "The app set the due date to Dec 10",
    ]);
  });
  it("is empty for a task nobody changed, and skips a reorder of the same people", () => {
    expect(activityOf(base, name)).toEqual([]);
    expect(activityOf({ ...base, owners: ["m", "p"], log: [{ at: "1", by: "o", was: { owners: ["p", "m"] } }] }, name)).toEqual([]);
  });
  it("needs a due date unless a repeat sets it", () => {
    expect(needsDue({ due: null })).toBe(true);
    expect(needsDue({ due: "2026-12-20" })).toBe(false);
    expect(needsDue({ due: null, repeat: { weekdays: [0] } as never })).toBe(false);
  });
});
