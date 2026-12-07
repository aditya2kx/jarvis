import { describe, expect, it } from "vitest";
import { TOP_SPEND_SERIES, spendByCategoryGrain } from "@/lib/plaid/spend-chart";

function row(sub: string, spend: number, date = "2026-11-10") {
  return { date, spend, excluded: false, category: "Ops", category_detail: sub };
}

describe("spendByCategoryGrain", () => {
  const rows = [
    ...Array.from({ length: TOP_SPEND_SERIES + 3 }, (_, i) => row(`Sub ${i}`, 1000 - i * 10)),
    row("Sub 9", 5, "2026-12-02"),
  ];

  it("names the grouped segment for what it holds, never Other", () => {
    const { series, restLabel } = spendByCategoryGrain(rows, "month", "subcategory");
    expect(restLabel).toBe("3 smaller subcategories");
    expect(series).toHaveLength(TOP_SPEND_SERIES + 1);
    expect(series.map((s) => s.label)).not.toContain("Other");
  });

  it("lists what the grouped segment holds over the period, largest first", () => {
    const { data, restLabel, rest } = spendByCategoryGrain(rows, "month", "subcategory");
    expect(rest).toEqual([
      { label: "Ops · Sub 8", amount: 920 },
      { label: "Ops · Sub 9", amount: 915 },
      { label: "Ops · Sub 10", amount: 900 },
    ]);
    expect(data.map((d) => d.values[restLabel!])).toEqual([920 + 910 + 900, 5]);
  });

  it("has no grouped segment when everything fits", () => {
    const { series, restLabel, rest } = spendByCategoryGrain(rows.slice(0, 3), "month", "subcategory");
    expect(restLabel).toBeNull();
    expect(rest).toEqual([]);
    expect(series).toHaveLength(3);
  });
});
