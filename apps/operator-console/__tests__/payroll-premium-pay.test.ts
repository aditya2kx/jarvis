import { describe, expect, it } from "vitest";
import { mergeSoloPremium } from "@/lib/payroll/solo-premium";
import {
  currentRules,
  datesToRecompute,
  mergePremiumPay,
  paidPeriodProblem,
  rateCentsFromInput,
  ruleProblems,
  ruleStatus,
  sameDetails,
} from "@/lib/payroll/premium-pay";
import type {
  PayrollPeriodRow,
  PayrollPremiumPayRow,
  PayrollSoloPremiumRow,
  PremiumPayRuleVersionRow,
} from "@/lib/bq/queries";

function payrollRow(over: Partial<PayrollPeriodRow> = {}): PayrollPeriodRow {
  return {
    period_start: "2026-12-14",
    period_end: "2026-12-27",
    is_open: false,
    employee: "Ana Balan",
    labor_type: "parttime",
    wage_rate_dollars: 15.25,
    ot_rate_dollars: 22.88,
    hours_worked: 40,
    ot_hours: 0,
    est_gross_pay: 610,
    tips_allocated: 0,
    review_bonus: 0,
    recognition_bonus: 0,
    recognition_reason: null,
    perks: 0,
    perk_reason: null,
    est_total_pay: 610,
    ...over,
  } as PayrollPeriodRow;
}

function premiumRow(over: Partial<PayrollPremiumPayRow> = {}): PayrollPremiumPayRow {
  return {
    employee: "Ana Balan",
    rate_cents: 1825,
    labels: "Holiday 2026",
    base_rate_cents: 1525,
    minutes: 443,
    hours: 7.38,
    premium_cents: 2215,
    ...over,
  };
}

function version(over: Partial<PremiumPayRuleVersionRow> = {}): PremiumPayRuleVersionRow {
  return {
    rule_id: "r1",
    label: "Holiday 2026",
    start_date: "2026-12-24",
    end_date: "2026-12-25",
    rate_cents: 1825,
    note: null,
    created_by: "adi@mypalmetto.co",
    created_at: "2026-12-25T10:00:00Z",
    deleted: false,
    ...over,
  };
}

const details = {
  label: "Holiday 2026",
  startDate: "2026-12-24",
  endDate: "2026-12-25",
  rateCents: 1825,
  note: "",
};

describe("ruleProblems", () => {
  it("accepts a valid rule", () => {
    expect(ruleProblems(details)).toEqual([]);
  });
  it("rejects a typo'd rate, reversed dates and a missing name", () => {
    expect(ruleProblems({ ...details, rateCents: 182_500 })).toHaveLength(1);
    expect(ruleProblems({ ...details, endDate: "2026-12-23" })).toHaveLength(1);
    expect(ruleProblems({ ...details, label: "  " })).toHaveLength(1);
    expect(ruleProblems({ ...details, endDate: "2028-01-01" })).toHaveLength(1);
  });
});

describe("rateCentsFromInput", () => {
  it("reads dollars and cents", () => {
    expect(rateCentsFromInput("18.25")).toBe(1825);
    expect(rateCentsFromInput("18.5")).toBe(1850);
    expect(rateCentsFromInput(" 18 ")).toBe(1800);
  });
  it("refuses fractions of a cent and junk rather than rounding", () => {
    for (const bad of ["18.257", "", "abc", "-18", "18.2.5", "1e3"]) {
      expect(rateCentsFromInput(bad)).toBeNaN();
    }
    expect(ruleProblems({ label: "x", startDate: "2027-01-01", endDate: "2027-01-01", rateCents: rateCentsFromInput("18.257"), note: "" }))
      .toEqual(["Hourly rate must be dollars and cents between $1.00 and $100.00, like 18.25."]);
  });
});

describe("paidPeriodProblem", () => {
  const open = [{ start: "2026-12-14", end: "2026-12-27" }];
  it("allows dates in an unpaid period", () => {
    expect(paidPeriodProblem(["2026-12-24", "2026-12-25"], open)).toBeNull();
  });
  it("names the paid dates", () => {
    expect(paidPeriodProblem(["2026-12-12", "2026-12-13", "2026-12-14"], open)).toMatch(/^2026-12-12…2026-12-13 are in a paid pay period/);
    expect(paidPeriodProblem(["2026-11-26"], open)).toMatch(/^2026-11-26 is in a paid pay period/);
  });
});

describe("ruleStatus", () => {
  it("is inclusive of both dates", () => {
    expect(ruleStatus(details, "2026-12-23")).toBe("upcoming");
    expect(ruleStatus(details, "2026-12-24")).toBe("active");
    expect(ruleStatus(details, "2026-12-25")).toBe("active");
    expect(ruleStatus(details, "2026-12-26")).toBe("ended");
  });
});

describe("datesToRecompute", () => {
  it("covers only dates before today", () => {
    expect(datesToRecompute([details], "2026-12-25")).toEqual(["2026-12-24"]);
    expect(datesToRecompute([details], "2026-12-20")).toEqual([]);
    expect(datesToRecompute([details], "2026-12-30")).toEqual(["2026-12-24", "2026-12-25"]);
  });
  it("includes dates the old version covered so narrowing clears them", () => {
    const narrowed = { ...details, startDate: "2026-12-25" };
    expect(datesToRecompute([details, narrowed], "2026-12-30")).toEqual([
      "2026-12-24",
      "2026-12-25",
    ]);
  });
});

describe("currentRules", () => {
  it("keeps the latest version with full history and drops deleted rules", () => {
    const rules = currentRules(
      [
        version(),
        version({ rate_cents: 1800, created_at: "2026-12-24T10:00:00Z" }),
        version({ rule_id: "r2", label: "Gone" }),
        version({ rule_id: "r2", label: "Gone", deleted: true, created_at: "2026-12-25T11:00:00Z" }),
      ],
      "2026-12-25",
    );
    expect(rules).toHaveLength(1);
    expect(rules[0]!.rateCents).toBe(1825);
    expect(rules[0]!.status).toBe("active");
    expect(rules[0]!.history.map((h) => h.rate_cents)).toEqual([1825, 1800]);
  });
  it("sameDetails ignores whitespace", () => {
    expect(sameDetails(details, { ...details, label: " Holiday 2026 " })).toBe(true);
    expect(sameDetails(details, { ...details, rateCents: 1725 })).toBe(false);
  });
});

describe("mergePremiumPay", () => {
  it("moves premium hours off the base line and adds only the uplift", () => {
    const solo = mergeSoloPremium([payrollRow()], [], null);
    const m = mergePremiumPay(solo.rows, [premiumRow()]);
    const row = m.rows[0]!;
    expect(row.premium_pay_hours).toBe(7.38);
    expect(row.premium_pay_wages).toBe(134.69);
    // 7.38h x $3.00 over base
    expect(m.upliftCents).toBe(2214);
    expect(row.total_wages).toBe(632.14);
    expect(row.primary_wages).toBe(round2(632.14 - 134.69));
    expect(row.est_total_pay).toBeCloseTo(632.14, 2);
    expect(m.people).toBe(1);
    expect(m.labels).toEqual(["Holiday 2026"]);
  });

  it("does not double-count hours already on the solo line", () => {
    const solo = mergeSoloPremium(
      [payrollRow({ hours_worked: 8 })],
      [
        {
          employee: "Ana Balan",
          solo_minutes: 120,
          solo_hours: 2,
          team_hours: 6,
          total_hours: 8,
          base_rate_dollars: 15.25,
          eligible: true,
          premium_cents: 200,
          remote_hours: 0,
          on_floor_hours: 8,
        } as PayrollSoloPremiumRow,
      ],
      1,
    );
    const m = mergePremiumPay(solo.rows, [premiumRow({ hours: 7.38 })]);
    expect(m.rows[0]!.premium_pay_hours).toBe(6);
  });

  it("skips people whose base already meets the rate", () => {
    const solo = mergeSoloPremium([payrollRow({ wage_rate_dollars: 19 })], [], null);
    const m = mergePremiumPay(solo.rows, [premiumRow()]);
    expect(m.people).toBe(0);
    expect(m.rows[0]!.premium_pay_hours).toBe(0);
  });

  it("matches names case- and space-insensitively", () => {
    const solo = mergeSoloPremium([payrollRow()], [], null);
    const m = mergePremiumPay(solo.rows, [premiumRow({ employee: " ana  balan " })]);
    expect(m.people).toBe(1);
  });
});

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
