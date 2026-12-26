import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/server", () => ({ actionDenied: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/identity", () => ({ operatorEmail: async () => "op@test" }));
vi.mock("@/lib/config/current-store", () => ({ currentStore: async () => "palmetto" }));
vi.mock("@/lib/filters/range", () => ({ chicagoTodayIso: () => "2026-12-26" }));
vi.mock("@/lib/bhaga/payroll-draft", () => ({ pollPayrollDraft: vi.fn(), startPayrollDraft: vi.fn() }));
const addPremiumPayRule = vi.fn();
vi.mock("@/lib/bq/writes", () => ({ addPremiumPayRule: (...a: unknown[]) => addPremiumPayRule(...a) }));
const triggerModelRecompute = vi.fn();
vi.mock("@/lib/bhaga/recompute", () => ({
  triggerModelRecompute: (...a: unknown[]) => triggerModelRecompute(...a),
}));
const premiumPayRuleVersions = vi.fn();
const listPayPeriodsWithPaidStatus = vi.fn();
vi.mock("@/lib/bq/queries", () => ({
  premiumPayRuleVersions: (...a: unknown[]) => premiumPayRuleVersions(...a),
  listPayPeriodsWithPaidStatus: (...a: unknown[]) => listPayPeriodsWithPaidStatus(...a),
}));

const holiday = {
  label: "Holiday 2026",
  startDate: "2026-12-24",
  endDate: "2026-12-25",
  rateCents: 1825,
  note: "Christmas Eve and Christmas Day",
};
const stored = {
  rule_id: "r1",
  store: "palmetto",
  label: holiday.label,
  start_date: holiday.startDate,
  end_date: holiday.endDate,
  rate_cents: holiday.rateCents,
  note: holiday.note,
  created_by: "op@test",
  created_at: "2026-12-25 10:00:00",
  deleted: false,
};
const period = (start: string, end: string, unpaid: boolean, submitted = false) => ({
  period_start: start,
  period_end: end,
  unpaid,
  submitted,
  is_current: false,
});

async function save(...args: Parameters<typeof import("@/app/payroll/actions").savePremiumPayRuleAction>) {
  const { savePremiumPayRuleAction } = await import("@/app/payroll/actions");
  return savePremiumPayRuleAction(...args);
}

describe("savePremiumPayRuleAction", () => {
  beforeEach(() => {
    addPremiumPayRule.mockReset().mockResolvedValue(undefined);
    triggerModelRecompute.mockReset().mockResolvedValue({ started: true, touched: [] });
    premiumPayRuleVersions.mockReset().mockResolvedValue([stored]);
    listPayPeriodsWithPaidStatus.mockReset().mockResolvedValue([
      period("2026-12-28", "2027-01-10", true),
      period("2026-12-14", "2026-12-27", true),
      period("2026-11-30", "2026-12-13", false),
    ]);
  });

  it("changes the rate and recalculates the rule's past dates", async () => {
    const ack = await save("update", { ...holiday, rateCents: 1900 }, "r1");
    expect(ack).toMatchObject({ ok: true, queued: ["model-recompute"] });
    expect(addPremiumPayRule).toHaveBeenCalledWith(expect.objectContaining({ ruleId: "r1", rateCents: 1900 }));
    expect(triggerModelRecompute).toHaveBeenCalledWith(["2026-12-24", "2026-12-25"]);
  });

  it("recalculates on a repeat save so 'save again' after a busy refresh works", async () => {
    const ack = await save("update", holiday, "r1");
    expect(addPremiumPayRule).not.toHaveBeenCalled();
    expect(triggerModelRecompute).toHaveBeenCalledWith(["2026-12-24", "2026-12-25"]);
    expect(ack.ok && ack.message).toMatch(/^No changes; pay for 2026-12-24…2026-12-25 is being recalculated/);
  });

  it("keeps the save when the recalculation fails to start", async () => {
    triggerModelRecompute.mockRejectedValue(new Error("Cloud Run 404"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const ack = await save("update", { ...holiday, rateCents: 1900 }, "r1");
    expect(addPremiumPayRule).toHaveBeenCalledTimes(1);
    expect(ack.ok).toBe(true);
    expect(ack.ok && ack.message).toMatch(/didn't start\. Save again to retry/);
    expect(String(err.mock.calls[0]?.[0])).toMatch(/^BREADCRUMB premium_pay_recompute_failed rule=r1/);
    err.mockRestore();
  });

  it("refuses a pay change on a paid pay period, before writing anything", async () => {
    const ack = await save("create", { ...holiday, label: "Thanksgiving", startDate: "2026-12-05", endDate: "2026-12-05" });
    expect(ack.ok).toBe(false);
    expect(!ack.ok && ack.error).toMatch(/2026-12-05 is in a paid pay period/);
    expect(addPremiumPayRule).not.toHaveBeenCalled();
    expect(triggerModelRecompute).not.toHaveBeenCalled();
  });

  it("refuses deleting a rule whose payroll was already submitted", async () => {
    listPayPeriodsWithPaidStatus.mockResolvedValue([period("2026-12-14", "2026-12-27", true, true)]);
    const ack = await save("delete", holiday, "r1");
    expect(!ack.ok && ack.error).toMatch(/2026-12-24…2026-12-25 are in a paid pay period/);
    expect(addPremiumPayRule).not.toHaveBeenCalled();
  });

  it("deletes a rule and recalculates the dates it paid", async () => {
    const ack = await save("delete", holiday, "r1");
    expect(ack).toMatchObject({ ok: true, queued: ["model-recompute"] });
    expect(addPremiumPayRule).toHaveBeenCalledTimes(1);
    expect(addPremiumPayRule).toHaveBeenCalledWith(expect.objectContaining({ ruleId: "r1", deleted: true }));
  });

  it("keeps a deleted rule when its pay cannot be recalculated, since there is nothing left to save again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const outcome of [
      () => triggerModelRecompute.mockRejectedValue(new Error("Cloud Run 404")),
      () => triggerModelRecompute.mockResolvedValue({ started: false, touched: [], blockedReason: "already-running" }),
    ]) {
      addPremiumPayRule.mockClear();
      outcome();
      const ack = await save("delete", holiday, "r1");
      expect(ack.ok).toBe(false);
      expect(!ack.ok && ack.error).toMatch(/so the rule is kept/);
      expect(addPremiumPayRule.mock.calls.map((c) => (c[0] as { deleted: boolean }).deleted)).toEqual([true, false]);
      expect(addPremiumPayRule).toHaveBeenLastCalledWith(expect.objectContaining({ ruleId: "r1", rateCents: 1825 }));
    }
    vi.mocked(console.error).mockRestore();
  });

  it("still allows renaming a rule on a paid pay period", async () => {
    listPayPeriodsWithPaidStatus.mockResolvedValue([]);
    const ack = await save("update", { ...holiday, label: "Christmas 2026" }, "r1");
    expect(ack.ok).toBe(true);
    expect(addPremiumPayRule).toHaveBeenCalledWith(expect.objectContaining({ label: "Christmas 2026" }));
  });

  it("starts an upcoming rule from its own nightly", async () => {
    const ack = await save("create", { ...holiday, label: "New Year", startDate: "2026-12-31", endDate: "2027-01-01" });
    expect(ack.ok && ack.message).toBe("Rule added. It applies from the nightly on its first date.");
    expect(triggerModelRecompute).not.toHaveBeenCalled();
  });
});
