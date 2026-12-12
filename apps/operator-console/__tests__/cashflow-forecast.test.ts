import { describe, expect, it } from "vitest";
import {
  addBusinessDays,
  addDays,
  FROZEN_FREIGHT,
  RESTAURANT_SUPPLIES,
  averageCashFlow,
  cashflowForecast,
  demandBase,
  hqPlan,
  inOutPct,
  type ChannelDay,
  monthPlan,
  solveGoal,
  combine,
  type ForecastInput,
  type LaborLever,
  HQ_DRY,
  HQ_FROZEN,
  type HistoryTxn,
  narrowing,
  SALES_TAX,
  storeRatios,
  actualByMonth,
  bands,
  type CashLine,
  withMonthToDate,
} from "@/lib/cashflow/forecast";
import { DEFAULT_CASH_SETTINGS } from "@/lib/cashflow/types";
import { DEFAULT_POOL_SETTINGS } from "@/lib/inventory/texasPool";
import type { TrendDay } from "@/lib/labor/demand-trend";

const TODAY = "2026-12-09";

/** Every day from Sep 1 to today: $1,400 net sales, $420 labor, 40 orders. */
function days(sales = 1400): TrendDay[] {
  const out: TrendDay[] = [];
  for (let d = new Date("2026-09-01T00:00:00Z"); d.toISOString().slice(0, 10) <= TODAY; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push({ date: d.toISOString().slice(0, 10), orders: 40, net_sales: sales, labor_cost: sales * 0.3, hours: 25 });
  }
  return out;
}

const monthDays: Record<string, number> = { "2026-09": 30, "2026-10": 31, "2026-11": 30 };
function history(): HistoryTxn[] {
  const rows: HistoryTxn[] = [];
  for (const m of Object.keys(monthDays)) {
    const sales = 1400 * monthDays[m];
    rows.push({ date: `${m}-10`, amount: sales * 0.9, categoryId: "revenue_deposits", subcategoryId: "revenue_deposits__square_deposits", counterparty: "Square" });
    rows.push({ date: `${m}-04`, amount: -7000, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "Nineteen Hundred" });
    rows.push({ date: `${m}-12`, amount: -sales * 0.15, categoryId: "inventory_food_supplies", subcategoryId: "inventory_food_supplies__produce_vendor", counterparty: "Brothers Produce" });
    rows.push({ date: `${m}-25`, amount: -300, categoryId: "meals", subcategoryId: null, counterparty: null });
  }
  // Sales tax: 8.25% of the month before's sales (no August history, so from October).
  rows.push({ date: "2026-10-20", amount: -1400 * 30 * 0.0825, categoryId: "logistics_facilities_store_ops", subcategoryId: SALES_TAX, counterparty: "WEBFILE" });
  rows.push({ date: "2026-11-20", amount: -1400 * 31 * 0.0825, categoryId: "logistics_facilities_store_ops", subcategoryId: SALES_TAX, counterparty: "WEBFILE" });
  for (const d of ["2026-09-04", "2026-09-18", "2026-10-02", "2026-10-16", "2026-10-30", "2026-11-13", "2026-11-27"]) {
    rows.push({ date: d, amount: -1400 * 14 * 0.3 * 0.8, categoryId: "payroll_labor", subcategoryId: "payroll_labor__adp_wage_pay", counterparty: "ADP" });
  }
  return rows;
}

const base: ForecastInput = {
  store: "palmetto",
  today: TODAY,
  history: history(),
  trendDays: days(),
  staffing: { laborCapPct: null, trendWeights: null },
  estimates: [],
  rules: [],
  settings: DEFAULT_CASH_SETTINGS,
  hq: [{ date: "2027-01-06", cents: 168 * 9000, tubs: 168 }],
  runsPerMonth: 2,
};

describe("cashflowForecast", () => {
  const f = cashflowForecast(base);
  const of = (source: string, m?: string) => f.lines.filter((l) => l.source === source && (!m || l.month === m));

  it("covers the rest of this month and the next six", () => {
    expect(f.months.map((m) => m.month)).toEqual(["2026-12", "2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06"]);
    expect(f.lines.every((l) => l.date > TODAY && l.date <= "2027-06-30")).toBe(true);
  });

  it("forecasts deposits as the Labor page's sales × the deposit ratio, a day after", () => {
    const sq = of("sales", "2027-01")[0];
    expect(sq.subcategoryId).toBe("revenue_deposits__square_deposits");
    expect(sq.amount).toBeCloseTo(1400 * 31 * 0.9, 0);
    expect(sq.date).toBe("2027-01-16");
    // Today's month: only the 22 days left.
    expect(of("sales", "2026-12")[0].amount).toBeCloseTo(1400 * 22 * 0.9, 0);
  });

  it("lands payroll every 14 days from the last ADP wage payment at its ratio to labor cost", () => {
    const pays = of("labor").map((l) => l.date);
    expect(pays.slice(0, 3)).toEqual(["2026-12-11", "2026-12-25", "2027-01-08"]);
    // Labor runs 30% of sales; the bank pays 80% of it as wages.
    expect(of("labor")[0].amount).toBeCloseTo(-1400 * 0.3 * 14 * 0.8, 0);
  });

  it("pays sales tax on last month's sales", () => {
    const jan = of("sales_tax", "2027-01")[0];
    expect(jan.date).toBe("2027-01-20");
    expect(jan.amount).toBeCloseTo(-1400 * 31 * 0.0825, 0);
  });

  it("pays this month's sales tax on last month's actual sales, unless it is already paid", () => {
    const dec = of("sales_tax", "2026-12")[0];
    expect(dec.date).toBe("2026-12-20");
    expect(dec.amount).toBeCloseTo(-1400 * 30 * 0.0825, 0);
    const paid = cashflowForecast({
      ...base,
      history: [...base.history, { date: "2026-12-05", amount: -3465, categoryId: "logistics_facilities_store_ops", subcategoryId: SALES_TAX, counterparty: "WEBFILE" }],
    });
    expect(paid.lines.filter((l) => l.source === "sales_tax" && l.month === "2026-12")).toEqual([]);
  });

  it("does not forecast a recurring bill again in a month it is already paid", () => {
    expect(of("detected", "2026-12").map((l) => [l.name, l.date])).toEqual([["Nineteen Hundred", "2026-12-10"]]);
    const paid = cashflowForecast({
      ...base,
      history: [...base.history, { date: "2026-12-03", amount: -7000, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "Nineteen Hundred" }],
    });
    expect(paid.lines.filter((l) => l.source === "detected" && l.month === "2026-12")).toEqual([]);
    expect(paid.lines.filter((l) => l.source === "detected" && l.month === "2027-01")).toHaveLength(1);
    const part = cashflowForecast({
      ...base,
      history: [...base.history, { date: "2026-12-03", amount: -1000, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "Nineteen Hundred" }],
    });
    expect(part.lines.filter((l) => l.source === "detected" && l.month === "2026-12").map((l) => l.amount)).toEqual([-6000]);
  });

  it("pays a weekly channel on its weekday at the typical week's rate, ignoring a catch-up payout", () => {
    const uber: HistoryTxn[] = [];
    for (let d = "2026-09-01"; d <= TODAY; d = addDays(d, 1)) {
      if (new Date(`${d}T00:00:00Z`).getUTCDay() !== 2) continue;
      uber.push({ date: d, amount: d === "2026-11-03" ? 8000 : 1400 * 7 * 0.5, categoryId: "revenue_deposits", subcategoryId: "revenue_deposits__uber_deposits", counterparty: "Uber" });
    }
    const f2 = cashflowForecast({ ...base, history: [...base.history, ...uber] });
    expect(f2.ratios.deposit["revenue_deposits__uber_deposits"]).toMatchObject({ cadence: "weekly", weekday: 2, ratio: 0.5 });
    // Tuesdays Dec 15, 22, 29 pay the three weeks before.
    const dec = f2.lines.find((l) => l.subcategoryId === "revenue_deposits__uber_deposits" && l.month === "2026-12")!;
    expect(dec.amount).toBeCloseTo(3 * 1400 * 7 * 0.5, 0);
  });

  it("prices a pay period from hours worked, then ADP's schedule, then the forecast", () => {
    const period = (f: ReturnType<typeof cashflowForecast>) =>
      f.lines.find((l) => l.subcategoryId === "payroll_labor__adp_wage_pay" && l.date === "2026-12-25")!;
    const none = Array.from({ length: 41 }, (_, i) => ({ date: addDays("2026-11-11", i), hours: i < 28 ? 25 : 0 }));
    const closed = period(cashflowForecast({ ...base, scheduledHours: [...none, { date: "2027-01-20", hours: 10 }] }));
    // Dec 25 pays Dec 8–21: Dec 8 worked, Dec 9–21 scheduled at zero hours.
    expect(closed.amount).toBeCloseTo(-1400 * 0.3 * 0.8, 0);
    expect(closed.basis).toContain("worked");
    expect(Math.abs(period(f).amount)).toBeGreaterThan(Math.abs(closed.amount));
  });

  it("treats one vendor's different bank names as one bill", () => {
    const names = ["Spectrum", "SPECTRUM BUSINESS", "Spectrum Business Internet"];
    const rows: HistoryTxn[] = ["2026-09", "2026-10", "2026-11"].map((m, i) => ({
      date: `${m}-08`,
      amount: -300,
      categoryId: "logistics_facilities_store_ops",
      subcategoryId: "logistics_facilities_store_ops__internet_utility",
      counterparty: names[i],
    }));
    const f2 = cashflowForecast({ ...base, history: [...base.history, ...rows] });
    const jan = f2.lines.filter((l) => l.month === "2027-01" && l.subcategoryId === "logistics_facilities_store_ops__internet_utility");
    expect(jan).toHaveLength(1);
    expect(jan[0]).toMatchObject({ name: "Spectrum Business Internet", amount: -300, source: "detected" });
  });

  it("forecasts restaurant supplies as a share of sales, like food", () => {
    const rows: HistoryTxn[] = ["2026-09", "2026-10", "2026-11"].map((m) => ({
      date: `${m}-08`,
      amount: -1400 * 30 * 0.04,
      categoryId: "logistics_facilities_store_ops",
      subcategoryId: RESTAURANT_SUPPLIES,
      counterparty: "WebstaurantStore",
    }));
    const f2 = cashflowForecast({ ...base, history: [...base.history, ...rows] });
    const jan = f2.lines.filter((l) => l.month === "2027-01" && l.subcategoryId === RESTAURANT_SUPPLIES);
    expect(jan.map((l) => [l.source, l.categoryId])).toEqual([["cogs", "logistics_facilities_store_ops"]]);
    expect(jan[0].shock?.dollars).toBeLessThan(0);
  });

  it("forecasts a bill charged weekly last month charge by charge", () => {
    const rows: HistoryTxn[] = ["2026-10-02", "2026-11-06", "2026-11-13", "2026-11-20", "2026-11-27"].map((d) => ({
      date: d,
      amount: d === "2026-10-02" ? -1900 : -250,
      categoryId: "logistics_facilities_store_ops",
      subcategoryId: "logistics_facilities_store_ops__cintas_facility_service",
      counterparty: "Cintas Corporation",
    }));
    const f2 = cashflowForecast({ ...base, history: [...base.history, ...rows] });
    const cintas = (m: string) => f2.lines.find((l) => l.month === m && l.name === "Cintas Corporation")!;
    // Fridays left after Dec 9: 11, 18, 25; January has five.
    expect(cintas("2026-12").amount).toBe(-750);
    expect(cintas("2027-01").amount).toBe(-1250);
  });

  it("prices frozen freight per tub of each HQ delivery, only on the card that paid the last one", () => {
    const rows: HistoryTxn[] = ["2026-09-15", "2026-10-13"].map((d) => ({
      date: d,
      amount: -1300,
      categoryId: "logistics_facilities_store_ops",
      subcategoryId: FROZEN_FREIGHT,
      counterparty: "Frozen Food Express",
    }));
    const freightOf = (f2: ReturnType<typeof cashflowForecast>) =>
      f2.lines.filter((l) => l.subcategoryId === FROZEN_FREIGHT).map((l) => [l.date, l.amount]);
    // Past charges alone aren't a monthly bill, and without the last shipment there's no freight.
    expect(freightOf(cashflowForecast({ ...base, history: [...base.history, ...rows] }))).toEqual([]);
    const paid = cashflowForecast({ ...base, freight: { perTub: 10, charge: 3000, tubs: 300, date: "2026-11-06" } });
    const tubs = base.hq[0].tubs;
    expect(freightOf(paid)).toEqual([["2027-01-06", -10 * tubs]]);
  });

  it("turns a bill seen every month into a recurring line and a suggestion", () => {
    const rent = of("detected", "2027-02")[0];
    expect(rent).toMatchObject({ name: "Nineteen Hundred", amount: -7000, date: "2027-02-04", certainty: "recurring" });
    expect(f.suggestions.map((s) => s.name)).toEqual(["Nineteen Hundred"]);
  });

  it("keeps food as a share of sales and one-offs as the category average", () => {
    expect(of("cogs", "2027-01")[0].amount).toBeCloseTo(-1400 * 31 * 0.15, 0);
    expect(of("irregular", "2027-01")[0]).toMatchObject({ categoryId: "meals", amount: -300 });
  });

  it("splits HQ frozen tubs 75/25, due 7 business days after delivery", () => {
    const hq = of("hq")[0];
    expect(hq.date).toBe(addBusinessDays("2027-01-06", 7));
    expect(hq.date).toBe("2027-01-15");
    expect(hq.amount).toBeCloseTo(-168 * 90 * 0.75, 2);
    const houston = cashflowForecast({ ...base, store: "houston" }).lines.find((l) => l.source === "hq")!;
    expect(houston.amount).toBeCloseTo(-168 * 90 * 0.25, 2);
  });

  it("plans dry goods every 3 months from the last order", () => {
    expect(of("dry_goods").map((l) => [l.subcategoryId, l.date, l.amount])).toEqual([
      [HQ_DRY, addBusinessDays("2027-02-26", 7), -3920],
      [HQ_DRY, addBusinessDays("2027-05-26", 7), -3920],
    ]);
  });

  it("charges Houston → Austin runs to Austin only", () => {
    expect(of("runs", "2027-01")[0].amount).toBe(-1200);
    expect(cashflowForecast({ ...base, store: "houston" }).lines.some((l) => l.source === "runs")).toBe(false);
  });

  it("puts a 90% band around each month from the lines' spread", () => {
    for (const m of f.months) {
      expect(m.cashFlow).toBeCloseTo(m.moneyIn - m.moneyOut, 1);
      expect(m.low).toBeLessThanOrEqual(m.cashFlow);
      expect(m.high - m.cashFlow).toBeCloseTo(m.cashFlow - m.low, 1);
    }
  });
});

describe("what you tell it", () => {
  it("adds committed estimates and rules with no spread, and a rule replaces the bill it stands for", () => {
    const f = cashflowForecast({
      ...base,
      estimates: [
        { id: "hq-atx-nov26-nonacai", store: "palmetto", date: "2027-01-09", amountCents: -657800, categoryId: "inventory_food_supplies", subcategoryId: HQ_FROZEN, name: "HQ installment", note: null },
      ],
      rules: [
        { id: "rent", store: "palmetto", name: "Rent", categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "Nineteen Hundred", amountCents: -720000, everyMonths: 1, dayOfMonth: 1, startDate: "2027-01-01", endDate: null, enabled: true },
      ],
    });
    expect(f.lines.find((l) => l.estimateId === "hq-atx-nov26-nonacai")).toMatchObject({ amount: -6578, sd: 0, certainty: "committed" });
    expect(f.lines.filter((l) => l.ruleId === "rent").map((l) => l.date)).toEqual([
      "2027-01-01", "2027-02-01", "2027-03-01", "2027-04-01", "2027-05-01", "2027-06-01",
    ]);
    expect(f.lines.some((l) => l.source === "detected")).toBe(false);
    expect(f.suggestions).toEqual([]);
  });

  it("nets one month's sales miss across the deposits and costs it moves", () => {
    const line = (amount: number, shock?: number): CashLine => ({
      id: String(amount), store: "palmetto", date: "2027-01-15", month: "2027-01", amount, sd: 100,
      ...(shock != null ? { shock: { month: "2027-01", dollars: shock } } : {}),
      categoryId: "revenue_deposits", subcategoryId: null, name: "x", certainty: "modeled", source: "sales", basis: "",
    });
    const [apart] = bands([line(1000), line(-400)], ["2027-01"]);
    const [together] = bands([line(1000, 100), line(-400, -100)], ["2027-01"]);
    expect(apart.high - apart.cashFlow).toBeCloseTo(1.645 * Math.SQRT2 * 100, 1);
    expect(together.high - together.cashFlow).toBeCloseTo(0, 1);
  });

  it("keeps a vendor's charges off the rule's amount forecast on their own", () => {
    const extras: HistoryTxn[] = ["2026-09-28", "2026-10-28", "2026-11-28"].map((date) => ({ date, amount: -480, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "Nineteen Hundred" }));
    const f = cashflowForecast({
      ...base,
      history: [...base.history, ...extras],
      rules: [
        { id: "rent", store: "palmetto", name: "Rent", categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "Nineteen Hundred", amountCents: -700000, everyMonths: 1, dayOfMonth: 4, startDate: "2027-01-01", endDate: null, enabled: true },
      ],
    });
    expect(f.lines.filter((l) => l.source === "detected" && l.month === "2027-01").map((l) => [l.name, l.amount])).toEqual([["Nineteen Hundred", -480]]);
  });

  it("adds a rule without a bank name on top of the bills the bank shows", () => {
    const rule = { id: "new-sw", store: "palmetto" as const, name: "New software", categoryId: "logistics_facilities_store_ops", subcategoryId: null, counterparty: null, amountCents: -10000, everyMonths: 1, dayOfMonth: 12, startDate: "2027-01-01", endDate: null, enabled: true };
    const before = cashflowForecast(base);
    const after = cashflowForecast({ ...base, rules: [rule] });
    const rent = (f: typeof before) => f.lines.filter((l) => l.name === "Nineteen Hundred").length;
    expect(rent(after)).toBe(rent(before));
    expect(rent(after)).toBeGreaterThan(0);
    expect(after.lines.filter((l) => l.ruleId === "new-sw")).toHaveLength(6);
  });

  it("narrows the band when a modeled line is replaced by what you know", () => {
    const before = cashflowForecast(base);
    const hq = before.lines.find((l) => l.source === "hq")!;
    const after = cashflowForecast({
      ...base,
      estimates: [
        { id: `ovr:${hq.id}:1`, store: "palmetto", date: "2027-01-15", amountCents: -1134000, categoryId: "inventory_food_supplies", subcategoryId: HQ_FROZEN, name: "HQ order — invoice", note: null },
      ],
    });
    const width = (fc: typeof before) => fc.months.find((m) => m.month === "2027-01")!;
    expect(after.lines.some((l) => l.id === hq.id)).toBe(false);
    expect(width(after).high - width(after).low).toBeLessThan(width(before).high - width(before).low);
    expect(narrowing(before.lines).map((n) => n.text)).toContain("Enter the payment schedule for the 2027-01-06 HQ order");
  });

  it("borrows the other store's ratios while a store has under two months, with a wider band", () => {
    const priors = storeRatios(base.history, base.trendDays, TODAY);
    const young = days().filter((d) => d.date >= "2026-11-30");
    const h = cashflowForecast({ ...base, store: "houston", history: [], trendDays: young, priors });
    const sq = h.lines.find((l) => l.source === "sales" && l.month === "2027-01")!;
    expect(sq.amount).toBeCloseTo(1400 * 31 * 0.9, 0);
    expect(sq.narrow).toBe("Only 10 days of sales history — set expected orders/day");
    const a = cashflowForecast(base).lines.find((l) => l.id === sq.id)!;
    expect(sq.sd).toBeCloseTo(a.sd * 2, 0);
  });
});

describe("a store open under a month", () => {
  const young = days().filter((d) => d.date >= "2026-11-30");
  const rows: HistoryTxn[] = [
    { date: "2026-11-15", amount: -20000, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__buildout", counterparty: "Builder" },
    { date: "2026-12-02", amount: -7393.2, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__rent_landlord", counterparty: "ASAN" },
    { date: "2026-12-06", amount: -915.16, categoryId: "logistics_facilities_store_ops", subcategoryId: "logistics_facilities_store_ops__cintas_facility_service", counterparty: "Cintas" },
    { date: "2026-12-03", amount: -5000, categoryId: "one_off_equipment_setup", subcategoryId: null, counterparty: "Taylor" },
  ];
  const f = cashflowForecast({ ...base, store: "houston", history: rows, trendDays: young, priors: storeRatios(base.history, base.trendDays, TODAY) });

  it("counts the days since opening as its first month, leaving out buildout and one-offs", () => {
    const jan = f.lines.find((l) => l.source === "irregular" && l.month === "2027-01")!;
    expect(jan.amount).toBeCloseTo(-7393.2 - 915.16, 1);
    expect(jan.narrow).toBe("Open 10 days — add rent and regular bills as rules");
    expect(f.lines.some((l) => l.categoryId === "one_off_equipment_setup")).toBe(false);
  });

  it("suggests its bills as rules", () => {
    expect(f.suggestions.map((x) => [x.name, x.amountCents])).toEqual([
      ["ASAN", -739320],
      ["Cintas", -91516],
    ]);
  });
});

describe("Texas and levers", () => {
  it("moves HQ cost between stores with the split and leaves Texas unchanged", () => {
    const texas = (split: number) => {
      const settings = { ...DEFAULT_CASH_SETTINGS, hqSplitAustinPct: split };
      const a = cashflowForecast({ ...base, settings });
      const h = cashflowForecast({ ...base, store: "houston", settings });
      return { a, h, t: combine([a, h]) };
    };
    const x = texas(75);
    const y = texas(70);
    const jan = (f: { months: { month: string; cashFlow: number }[] }) => f.months.find((m) => m.month === "2027-01")!.cashFlow;
    expect(jan(y.a) - jan(x.a)).toBeCloseTo(168 * 90 * 0.05, 1);
    expect(jan(y.h) - jan(x.h)).toBeCloseTo(-168 * 90 * 0.05, 1);
    expect(jan(y.t)).toBeCloseTo(jan(x.t), 1);
  });

  it("staffs to the Labor page cap after the schedule, or to the hours you set", () => {
    const wage = (i: ForecastInput) =>
      cashflowForecast(i).lines.find((l) => l.source === "labor" && l.subcategoryId === "payroll_labor__adp_wage_pay" && l.date > "2027-02-01")!;
    // 175 h a week worked lately is 30% of sales; a 25% cap staffs the weeks ahead to 25/30 of that.
    const capped = { ...base, staffing: { laborCapPct: 0.25, trendWeights: null } };
    expect(wage(capped).amount / wage(base).amount).toBeCloseTo(25 / 30, 3);
    expect(monthPlan(capped, "2027-03").hoursPerWeek).toBeCloseTo((175 * 25) / 30, 1);
    expect(monthPlan(capped, "2027-03").laborPct).toBeCloseTo(25, 1);
    // Capped hours follow orders; hours you set don't.
    const busy = { ordersPerDay: { palmetto: { "2027-01": 80, "2027-02": 80 } } };
    expect(wage({ ...capped, levers: busy }).amount / wage(capped).amount).toBeCloseTo(80 / 40, 3);
    const every = (l: LaborLever) => ({ labor: { palmetto: Object.fromEntries(["2027-01", "2027-02", "2027-03"].map((m) => [m, l])) } });
    const fixed = every({ kind: "hours", value: 100 });
    expect(wage({ ...base, levers: fixed }).amount / wage(base).amount).toBeCloseTo(100 / 175, 3);
    expect(wage({ ...base, levers: { ...fixed, ...busy } }).amount).toBe(wage({ ...base, levers: fixed }).amount);
    // Labor as a % of sales: 15% is half the 30% worked lately, and it follows orders.
    const pct = every({ kind: "pct", value: 15 });
    expect(wage({ ...base, levers: pct }).amount / wage(base).amount).toBeCloseTo(0.5, 3);
    expect(wage({ ...base, levers: { ...pct, ...busy } }).amount / wage({ ...base, levers: pct }).amount).toBeCloseTo(2, 3);
    expect(wage({ ...base, levers: pct }).basis).toContain("your labor (15% of sales)");
  });

  it("takes orders a day for one month and the average order for all of them", () => {
    const square = (lv: ForecastInput["levers"], m: string) =>
      cashflowForecast({ ...base, levers: lv }).lines.find((l) => l.source === "sales" && l.month === m)!.amount;
    // 40 orders a day at $35 in the fixture.
    expect(demandBase(base)).toMatchObject({ ordersPerDay: 40, ticket: 35 });
    const lv = { ordersPerDay: { palmetto: { "2027-03": 60 } } };
    expect(square(lv, "2027-03") / square({}, "2027-03")).toBeCloseTo(1.5, 3);
    expect(square(lv, "2027-04")).toBe(square({}, "2027-04"));
    expect(square({ ticket: { palmetto: 42 } }, "2027-04") / square({}, "2027-04")).toBeCloseTo(1.2, 3);
  });

  it("solves one lever for a goal on the average month, or says it can't", () => {
    const avg = averageCashFlow(cashflowForecast(base).months, TODAY);
    const up = solveGoal([base], {}, { target: avg + 1000, lever: "orders", stores: ["palmetto"], today: TODAY });
    expect(up.reached).toBe(true);
    expect(up.x).toBeGreaterThan(1);
    expect(up.after).toBeGreaterThanOrEqual(avg + 1000);
    expect(averageCashFlow(cashflowForecast({ ...base, levers: up.levers }).months, TODAY)).toBeCloseTo(up.after, 2);
    // Less labor, more cash: the largest % that still gets there.
    const labor = solveGoal([base], {}, { target: avg + 1000, lever: "labor", stores: ["palmetto"], today: TODAY });
    expect(labor.reached).toBe(true);
    expect(labor.x).toBeLessThan(30);
    const never = solveGoal([base], {}, { target: avg + 1e7, lever: "food", stores: ["palmetto"], today: TODAY });
    expect(never).toMatchObject({ reached: false, x: 5 });
  });

  it("adds the bank's month-to-date to the current month only, and sums actuals by month", () => {
    const history = [
      { date: "2026-12-02", amount: 500, categoryId: "revenue_deposits", subcategoryId: null, counterparty: null },
      { date: "2026-12-03", amount: -200, categoryId: "payroll_labor", subcategoryId: null, counterparty: null },
      { date: "2026-11-20", amount: -50, categoryId: "payroll_labor", subcategoryId: null, counterparty: null },
    ];
    const months = [
      { month: "2026-12", moneyIn: 1000, moneyOut: 400, cashFlow: 600, low: 500, high: 700, inHalf: 50, outHalf: 30, volumeHalf: 100 },
      { month: "2027-01", moneyIn: 1000, moneyOut: 400, cashFlow: 600, low: 500, high: 700, inHalf: 50, outHalf: 30, volumeHalf: 100 },
    ];
    const [dec, jan] = withMonthToDate(months, history, "2026-12-09");
    expect(dec).toEqual({ month: "2026-12", moneyIn: 1500, moneyOut: 600, cashFlow: 900, low: 800, high: 1000, inHalf: 50, outHalf: 30, volumeHalf: 100 });
    expect(jan).toEqual(months[1]);
    expect(Object.fromEntries(actualByMonth(history))).toEqual({ "2026-12": 300, "2026-11": -50 });
  });
});

describe("deposits by channel", () => {
  // In-store was 60% of sales until Nov 10, 50% since; DoorDash the rest.
  const channelDays: ChannelDay[] = days().flatMap((d) => {
    const share = d.date <= "2026-11-10" ? 0.6 : 0.5;
    const net = d.net_sales * share;
    return [
      { date: d.date, channel: "in_store" as const, net, tips: net * 0.07, collected: net * 1.15, fees: net * 0.03 },
      { date: d.date, channel: "doordash" as const, net: d.net_sales - net, tips: 0, collected: (d.net_sales - net) * 1.08, fees: 0 },
    ];
  });
  const f = cashflowForecast({ ...base, channelDays });
  const sq = f.ratios.deposit["revenue_deposits__square_deposits"];

  it("measures Square deposits against in-store sales and follows the channel's recent share", () => {
    const inStore = (a: string, b: string) => channelDays.filter((c) => c.channel === "in_store" && c.date >= a && c.date <= b).reduce((t, c) => t + c.net, 0);
    const deposits = 1400 * (30 + 31 + 30) * 0.9;
    const payout = deposits / inStore("2026-09-01", "2026-11-30");
    expect(sq.channel).toMatchObject({ name: "In-store", share: 0.5 });
    expect(sq.channel!.payout).toBeCloseTo(payout, 6);
    expect(sq.channel!.tips).toBeCloseTo(0.07, 6);
    expect(sq.channel!.tax).toBeCloseTo(0.08, 6);
    expect(sq.channel!.fees).toBeCloseTo(0.03, 6);
    expect(sq.ratio).toBeCloseTo(0.5 * payout, 6);
    // Below the all-sales ratio of 0.9: the channel paying it has shrunk.
    const jan = f.lines.find((l) => l.source === "sales" && l.month === "2027-01")!;
    expect(jan.amount).toBeCloseTo(1400 * 31 * 0.5 * payout, 0);
    expect(jan.basis).toContain("In-store is 50% of sales; each in-store dollar deposits");
    expect(jan.basis).toContain("tips +7.0%");
  });
});

describe("money in and money out ranges", () => {
  it("leaves a sales miss out of in and out, and reports it on its own", () => {
    const line = (amount: number, sd: number, shock: number): CashLine => ({
      id: String(amount), store: "palmetto", date: "2027-01-15", month: "2027-01", amount, sd, shock: { month: "2027-01", dollars: shock },
      categoryId: "x", subcategoryId: null, name: "x", certainty: "modeled", source: "sales", basis: "",
    });
    const [m] = bands([line(1000, Math.hypot(30, 100), 100), line(-500, Math.hypot(20, 50), -50)], ["2027-01"]);
    expect(m.inHalf).toBeCloseTo(1.645 * 30, 1);
    expect(m.outHalf).toBeCloseTo(1.645 * 20, 1);
    expect(m.volumeHalf).toBeCloseTo(1.645 * 100, 1);
    expect(inOutPct(m).in).toBeCloseTo((1.645 * 30) / 1000, 3);
    // Cash flow nets the miss: 100 in − 50 out.
    expect((m.high - m.low) / 2).toBeCloseTo(1.645 * Math.hypot(30, 20, 50), 1);
  });
});

describe("hqPlan", () => {
  const pool = {
    input: {
      deliveries: [{ date: "2026-11-11", item: "Açaí", austinTubs: 85, houstonTubs: 28, unitPriceCents: 9000 }],
      houston: [{ item: "Açaí", qty: 175, avgPerDay: 1 }],
      austin: [{ item: "Açaí", qty: 14, avgPerDay: 3 }],
      settings: DEFAULT_POOL_SETTINGS,
      today: "2026-12-07",
      until: "2027-06-30",
    },
    prices: { "Açaí": 9000 },
    ordersPerDay: { palmetto: 60, houston: 20 },
  };
  const months = ["2026-12", "2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06"];

  it("prices each delivery at HQ's price a tub", () => {
    const [first] = hqPlan(pool, {}, months);
    expect(first.date).toBe("2027-01-09");
    expect(first.cents).toBe(first.tubs * 9000);
  });

  it("splits each delivery by the tubs each store uses, which follows its orders", () => {
    const [first] = hqPlan(pool, {}, months);
    expect(first.austinShare).toBeCloseTo(0.75, 3);
    const [half] = hqPlan(pool, { ordersPerDay: { palmetto: Object.fromEntries(months.map((m) => [m, 30])) } }, months);
    expect(half.austinShare).toBeCloseTo(1.5 / 2.5, 3);
  });

  it("brings deliveries sooner when the orders lever rises", () => {
    const base = hqPlan(pool, {}, months);
    const more = hqPlan(pool, { ordersMult: 1.25 }, months);
    expect(more[0].date < base[0].date).toBe(true);
    expect(more.length).toBeGreaterThanOrEqual(base.length);
    const fewer = hqPlan(pool, { ordersPerDay: { palmetto: Object.fromEntries(months.map((m) => [m, 30])) } }, months);
    expect(fewer[0].date > base[0].date).toBe(true);
  });
});

describe("estimates not yet in the bank", () => {
  const est = { id: "hq-1", store: "palmetto" as const, date: TODAY, amountCents: -765000, categoryId: "inventory_food_supplies", subcategoryId: HQ_FROZEN, name: "HQ installment", note: null };

  it("carries one dated today or earlier this month to tomorrow", () => {
    const line = cashflowForecast({ ...base, estimates: [est] }).lines.find((l) => l.estimateId === "hq-1")!;
    expect(line).toMatchObject({ date: addDays(TODAY, 1), amount: -7650 });
    expect(line.basis).toContain("not in the bank yet");
  });

  it("drops it once the bank shows the payment", () => {
    const paid = { date: TODAY, amount: -7650, categoryId: "inventory_food_supplies", subcategoryId: HQ_FROZEN, counterparty: "Chase" };
    const f = cashflowForecast({ ...base, estimates: [est], history: [...base.history, paid] });
    expect(f.lines.find((l) => l.estimateId === "hq-1")).toBeUndefined();
  });

  it("drops it when the payment is in the bank uncategorized (still pending) at the same amount", () => {
    const pending = { date: "2026-12-08", amount: -7650, categoryId: "", subcategoryId: null, counterparty: null };
    const f = cashflowForecast({ ...base, estimates: [est], unsorted: [pending] });
    expect(f.lines.find((l) => l.estimateId === "hq-1")).toBeUndefined();
  });

  it("drops one dated later this month that was paid early, and lets one bank row pay only one line", () => {
    const later = { ...est, id: "hq-2", date: "2026-12-20" };
    const pending = { date: "2026-12-08", amount: -7650, categoryId: "", subcategoryId: null, counterparty: null };
    const f = cashflowForecast({ ...base, estimates: [est, later], unsorted: [pending] });
    expect(f.lines.filter((l) => l.estimateId).map((l) => l.estimateId)).toEqual(["hq-2"]);
  });

  it("keeps an uncategorized row of another amount from paying it", () => {
    const other = { date: "2026-12-08", amount: -7000, categoryId: "", subcategoryId: null, counterparty: null };
    const f = cashflowForecast({ ...base, estimates: [est], unsorted: [other] });
    expect(f.lines.find((l) => l.estimateId === "hq-1")).toBeDefined();
  });
});

describe("rules against this month's bank rows", () => {
  const rule = { id: "sw", store: "palmetto" as const, name: "Software", categoryId: "marketing_software_tools", subcategoryId: null, counterparty: "Acme Soft", amountCents: -20000, everyMonths: 1, dayOfMonth: 15, startDate: null, endDate: null, enabled: true };
  const thisMonth = (f: ReturnType<typeof cashflowForecast>) => f.lines.filter((l) => l.ruleId === "sw" && l.month === "2026-12");

  it("drops this month's date when the bill was paid early", () => {
    const paid = { date: "2026-12-07", amount: -200, categoryId: "marketing_software_tools", subcategoryId: null, counterparty: "ACME SOFT INC" };
    expect(thisMonth(cashflowForecast({ ...base, rules: [rule], history: [...base.history, paid] }))).toEqual([]);
  });

  it("drops it when the bill is in the bank uncategorized at the same amount", () => {
    const pending = { date: "2026-12-09", amount: -200, categoryId: "", subcategoryId: null, counterparty: null };
    expect(thisMonth(cashflowForecast({ ...base, rules: [rule], unsorted: [pending] }))).toEqual([]);
  });

  it("carries a date already past and not in the bank to tomorrow", () => {
    const due = cashflowForecast({ ...base, rules: [{ ...rule, dayOfMonth: 5 }] });
    expect(thisMonth(due)).toMatchObject([{ date: addDays(TODAY, 1), amount: -200 }]);
    expect(thisMonth(due)[0].basis).toContain("not in the bank yet");
  });

  it("forecasts it on its day when nothing has been paid", () => {
    expect(thisMonth(cashflowForecast({ ...base, rules: [rule] }))).toMatchObject([{ date: "2026-12-15", amount: -200 }]);
  });
});
