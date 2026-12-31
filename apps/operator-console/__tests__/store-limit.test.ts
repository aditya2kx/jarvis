import { beforeEach, describe, expect, it, vi } from "vitest";
import { allowedScope, allowedStore, FULL_ACCESS, grantSummary, NO_ACCESS, normalizeGrant, parseGrant, setPageGrant, type Grant } from "@/lib/access/policy";

vi.mock("server-only", () => ({}));
const state = vi.hoisted(() => ({ cookie: undefined as string | undefined, grant: {} as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (state.cookie ? { value: state.cookie } : undefined) }) }));
vi.mock("@/lib/access/server", () => ({ getAccess: async () => ({ grant: state.grant }) }));

import { currentScope, currentStore } from "@/lib/config/current-store";

const houston: Grant = { full: false, pages: { reputation: "all" }, stores: ["houston"] };

describe("a grant limited to a store", () => {
  it("survives saving, reading back and editing one page", () => {
    expect(normalizeGrant(houston)).toEqual(houston);
    expect(parseGrant(JSON.stringify(houston))).toEqual(houston);
    expect(normalizeGrant({ full: true, stores: ["houston"] })).toEqual({ ...FULL_ACCESS, stores: ["houston"] });
    expect(setPageGrant(houston, "sales", "all").stores).toEqual(["houston"]);
    expect(setPageGrant({ ...FULL_ACCESS, stores: ["houston"] }, "sales", null).stores).toEqual(["houston"]);
  });

  it("gives nothing when the limit names no store we know", () => {
    for (const stores of [[], ["dallas"], "houston"]) expect(normalizeGrant({ ...houston, stores })).toEqual(NO_ACCESS);
  });

  it("means every store when left out or when all are listed", () => {
    expect(normalizeGrant({ pages: { reputation: "all" } }).stores).toBeUndefined();
    expect(normalizeGrant({ ...houston, stores: ["palmetto", "houston"] }).stores).toBeUndefined();
  });

  it("says so in the summary", () => {
    expect(grantSummary(houston)).toMatch(/^Houston only · /);
    expect(grantSummary({ ...FULL_ACCESS, stores: ["palmetto"] })).toBe("Austin only · Full access");
  });

  it("turns any other store or a region into their own", () => {
    expect(allowedStore(houston, "palmetto")).toBe("houston");
    expect(allowedScope(houston, "texas")).toBe("houston");
    expect(allowedScope(FULL_ACCESS, "texas")).toBe("texas");
  });
});

describe("the store every page and save uses", () => {
  beforeEach(() => {
    state.grant = houston;
  });
  it("is their own, whatever the cookie asks for", async () => {
    for (const cookie of [undefined, "palmetto", "texas", "houston"]) {
      state.cookie = cookie;
      expect(await currentStore()).toBe("houston");
      expect(await currentScope()).toBe("houston");
    }
  });
  it("is the chosen one for everyone else", async () => {
    state.grant = FULL_ACCESS;
    state.cookie = "palmetto";
    expect(await currentStore()).toBe("palmetto");
    state.cookie = "texas";
    expect(await currentScope()).toBe("texas");
  });
});
