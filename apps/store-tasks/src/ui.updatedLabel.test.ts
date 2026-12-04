import { describe, expect, it } from "vitest";
import { chicagoDate, updatedLabel } from "./ui";

describe("updatedLabel", () => {
  it("shows time only when the update is today in Chicago", () => {
    const today = chicagoDate("2026-12-04T18:30:00Z");
    const label = updatedLabel("2026-12-04T18:30:00Z", today);
    expect(label.startsWith("Updated ")).toBe(true);
    expect(label.includes("·")).toBe(false);
  });

  it("includes the day when the update is another Chicago date", () => {
    const today = "2026-12-04";
    const label = updatedLabel("2026-12-01T18:30:00Z", today);
    expect(label).toMatch(/^Updated .+ · /);
  });

  it("is empty without a timestamp", () => {
    expect(updatedLabel(null, "2026-12-04")).toBe("");
    expect(updatedLabel(undefined, "2026-12-04")).toBe("");
  });
});
