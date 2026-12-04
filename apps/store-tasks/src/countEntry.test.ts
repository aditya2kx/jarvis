import { describe, expect, it } from "vitest";
import {
  defaultUnit,
  displayEntry,
  entryComplete,
  entrySpec,
  formatEntry,
  parseEntry,
  sanitizeQty,
  withDefaultUnit,
} from "./countEntry";

describe("countEntry", () => {
  it("maps unit presets to entry modes", () => {
    expect(entrySpec("tubs + %").mode).toBe("whole_pct");
    expect(entrySpec("boxes + stacks").mode).toBe("pair");
    expect(entrySpec("cartons")).toEqual({ mode: "number", unitA: "cartons" });
  });

  it("defaults units by section like Austin's closing form", () => {
    expect(defaultUnit("Bases", "Açaí")).toBe("tubs + %");
    expect(defaultUnit("Bases", "Blade")).toBe("tubs");
    expect(defaultUnit("Bowls", "Small bowls")).toBe("boxes + stacks");
    expect(defaultUnit("Bowls", "Bowl lids")).toBe("stacks");
    expect(defaultUnit("Fruit", "Bananas")).toBe("bunches");
  });

  it("round-trips whole+% and box+stack without staff typing units", () => {
    const tubs = entrySpec("tubs + %");
    expect(formatEntry("31", "95", tubs)).toBe("31+95%");
    expect(parseEntry("31+95%", tubs)).toEqual({ a: "31", b: "95" });
    expect(displayEntry("31+95%", tubs)).toBe("31 tubs + 95%");

    const boxes = entrySpec("boxes + stacks");
    expect(formatEntry("6", "8", boxes)).toBe("6box+8stack");
    expect(parseEntry("6box+8stack", boxes)).toEqual({ a: "6", b: "8" });
    expect(parseEntry("7box+10stack", boxes)).toEqual({ a: "7", b: "10" });
  });

  it("keeps a trailing decimal while typing so 1.5 can be entered", () => {
    expect(sanitizeQty("1.")).toBe("1.");
    expect(sanitizeQty("1.5.2")).toBe("1.52");
    const tubs = entrySpec("tubs + %");
    expect(parseEntry(formatEntry("1.", "", tubs), tubs)).toEqual({ a: "1.", b: "" });
    expect(entryComplete("1.", tubs)).toBe(false);
    expect(entryComplete("31+95%", tubs)).toBe(true);
    expect(entryComplete("31", tubs)).toBe(false);
    expect(entryComplete("7", entrySpec("tubs"))).toBe(true);
  });

  it("fills blank unit from defaults without wiping a manager override", () => {
    expect(withDefaultUnit({ name: "Açaí", section: "Bases" }).unit).toBe("tubs + %");
    expect(withDefaultUnit({ name: "Açaí", section: "Bases", unit: "cases" }).unit).toBe("cases");
  });
});
