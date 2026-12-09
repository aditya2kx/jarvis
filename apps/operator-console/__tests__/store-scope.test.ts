import { describe, expect, it } from "vitest";
import { parseScope, parseStore, regionsFor, scopeDisplayName } from "@/lib/config/stores";

describe("store scope", () => {
  it("keeps Texas as a scope but never as a data store", () => {
    expect(parseScope("texas")).toBe("texas");
    expect(parseStore("texas")).toBe("palmetto");
    expect(parseScope("houston")).toBe("houston");
    expect(parseScope("nope")).toBe("palmetto");
    expect(scopeDisplayName("texas")).toBe("Texas");
  });

  it("offers Texas only on Inventory", () => {
    expect(regionsFor("/inventory")).toEqual(["texas"]);
    expect(regionsFor("/payroll")).toEqual([]);
    expect(regionsFor("/inventory-old")).toEqual([]);
  });
});
