import { describe, expect, it } from "vitest";
import { changedDue, clock, lastDue, postTime, type DutyTask, type SummaryShift } from "@/lib/automations/dutySummaries";

const shift: SummaryShift = {
  id: "opening", label: "Opening", due: "07:00", enabled: true, mode: "after_due", minutes: 30, at: null,
  channel_id: null, channel_name: null, post_at: null, summary: null,
};
const task = (id: string, due: string | null, s = "opening"): DutyTask => ({ id, shift: s, title: id, due, today: true });

describe("duty summary times", () => {
  it("follows the last task due in that shift", () => {
    const tasks = [task("unlock", null), task("deep clean", "11:00"), task("mop", "20:30", "closing")];
    expect(lastDue(shift, tasks)).toEqual({ at: "11:00", title: "deep clean" });
    expect(postTime(shift, tasks)).toBe("11:30");
    expect(postTime(shift, [task("unlock", null), task("early", "06:00")])).toBe("07:30");
    expect(postTime(shift, [task("early", "06:00")])).toBe("06:30"); // every task has its own time
  });

  it("ignores a weekly task on the days it is not on the list", () => {
    expect(postTime(shift, [task("unlock", null), { ...task("friday deep clean", "13:00"), today: false }])).toBe("07:30");
  });

  it("uses the set time when fixed", () => {
    expect(postTime({ ...shift, mode: "fixed", at: "12:00" }, [task("a", "15:00")])).toBe("12:00");
  });

  it("sends only the due times that changed", () => {
    const before = [task("a", null), task("b", "11:00"), task("c", "08:00")];
    expect(changedDue(before, [task("a", "09:00"), task("b", null), task("c", "08:00")])).toEqual({ a: "09:00", b: null });
  });

  it("reads as a clock", () => {
    expect([clock("00:05"), clock("12:00"), clock("21:00")]).toEqual(["12:05 AM", "12:00 PM", "9:00 PM"]);
  });
});
