import { describe, expect, it } from "vitest";
import { filterDate } from "@/lib/tables/column-filter";

describe("filterDate", () => {
  it("matches the ISO date, the month as shown and the month spelled out", () => {
    for (const q of ["2026-12", "dec", "Dec 2026", "december", "2026-12-17"]) expect(filterDate("2026-12-17", q)).toBe(true);
  });

  it("does not match another month", () => {
    expect(filterDate("2027-01-08", "dec")).toBe(false);
    expect(filterDate("2027-01-08", "2026-12")).toBe(false);
  });

  it("keeps a checklist exact", () => {
    expect(filterDate("2026-12-17", ["2026-12-17"])).toBe(true);
    expect(filterDate("2026-12-17", ["2026-12"])).toBe(false);
  });
});
