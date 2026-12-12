import { describe, expect, it } from "vitest";
import { facetedMultiOptions, filterTextOrMulti } from "@/lib/tables/column-filter";

describe("typed filters on ISO dates", () => {
  it("match the ISO date, the month as shown and the month spelled out", () => {
    for (const q of ["2026-12", "dec", "Dec 2026", "december", "2026-12-17"]) expect(filterTextOrMulti("2026-12-17", q)).toBe(true);
  });

  it("do not match another month", () => {
    expect(filterTextOrMulti("2027-01-08", "dec")).toBe(false);
  });

  it("leave other text alone", () => {
    expect(filterTextOrMulti("Dec payroll", "dec")).toBe(true);
    expect(filterTextOrMulti("Rent", "dec")).toBe(false);
  });

  it("keep the other columns' choices while a month is typed", () => {
    const rows = [
      { date: "2026-12-12", kind: "Estimate" },
      { date: "2026-12-10", kind: "Actual" },
      { date: "2027-01-08", kind: "Estimate" },
    ];
    expect(facetedMultiOptions(rows, "kind", [{ id: "date", value: "dec" }])).toEqual(["Actual", "Estimate"]);
  });

  it("offers and matches ISO dates by month when the column groups by month", () => {
    const rows = [{ date: "2026-12-12" }, { date: "2026-12-10" }, { date: "2027-01-08" }];
    expect(facetedMultiOptions(rows, "date", [], undefined, { date: "month" })).toEqual(["2026-12", "2027-01"]);
    expect(filterTextOrMulti("2026-12-12", ["2026-12"], "month")).toBe(true);
    expect(filterTextOrMulti("2027-01-08", ["2026-12"], "month")).toBe(false);
  });
});
