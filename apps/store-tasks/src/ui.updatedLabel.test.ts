import { describe, expect, it } from "vitest";
import { chicagoDate, doneShown, updatedLabel } from "./ui";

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

describe("doneShown", () => {
  const noon = Date.parse("2026-12-04T18:00:00Z");
  const old = "2026-10-01T18:00:00Z";

  it("always shows open work, however old, in every window", () => {
    for (const w of ["hide", "1", "3", "7", "custom", "all"] as const) {
      expect(doneShown(false, old, w, "2026-12-01", "2026-12-04", noon)).toBe(true);
      expect(doneShown(false, null, w, "2026-12-01", "2026-12-04", noon)).toBe(true);
    }
  });

  it("hides done work under Hide and shows all of it under All", () => {
    expect(doneShown(true, "2026-12-04T17:00:00Z", "hide", "", "", noon)).toBe(false);
    expect(doneShown(true, old, "all", "", "", noon)).toBe(true);
    expect(doneShown(true, null, "all", "", "", noon)).toBe(true);
  });

  it("shows done work only when it was done in the last N days", () => {
    expect(doneShown(true, "2026-12-02T18:00:00Z", "3", "", "", noon)).toBe(true);
    expect(doneShown(true, "2026-11-30T18:00:00Z", "3", "", "", noon)).toBe(false);
    expect(doneShown(true, null, "7", "", "", noon)).toBe(false);
  });

  it("custom From/To are inclusive Chicago calendar days", () => {
    expect(doneShown(true, "2026-12-02T18:00:00Z", "custom", "2026-12-02", "2026-12-03", noon)).toBe(true);
    expect(doneShown(true, "2026-12-01T18:00:00Z", "custom", "2026-12-02", "2026-12-03", noon)).toBe(false);
    expect(doneShown(true, "2026-12-04T18:00:00Z", "custom", "2026-12-02", "2026-12-03", noon)).toBe(false);
  });
});
