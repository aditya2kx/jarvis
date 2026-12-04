import { describe, expect, it } from "vitest";
import { chicagoDate, updatedLabel, updatedWithinOk } from "./ui";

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

describe("updatedWithinOk", () => {
  const noon = Date.parse("2026-12-04T18:00:00Z");

  it("passes any window including missing timestamps", () => {
    expect(updatedWithinOk(null, "any", "", "", noon)).toBe(true);
    expect(updatedWithinOk("2026-12-04T12:00:00Z", "any", "", "", noon)).toBe(true);
  });

  it("excludes missing timestamps under custom or rolling windows", () => {
    expect(updatedWithinOk(null, "custom", "2026-12-01", "2026-12-04", noon)).toBe(false);
    expect(updatedWithinOk(undefined, "7", "", "", noon)).toBe(false);
  });

  it("custom From/To are inclusive Chicago calendar days", () => {
    expect(updatedWithinOk("2026-12-02T18:00:00Z", "custom", "2026-12-02", "2026-12-03", noon)).toBe(true);
    expect(updatedWithinOk("2026-12-01T18:00:00Z", "custom", "2026-12-02", "2026-12-03", noon)).toBe(false);
    expect(updatedWithinOk("2026-12-04T18:00:00Z", "custom", "2026-12-02", "2026-12-03", noon)).toBe(false);
  });
});
