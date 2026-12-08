import { describe, expect, it } from "vitest";
import {
  austinRunToday,
  DEFAULT_POOL_SETTINGS,
  hqSchedule,
  NO_PLAN,
  type PoolItemRow,
  poolSettings,
  texasPool,
  type PoolDelivery,
} from "@/lib/inventory/texasPool";

const delivery: PoolDelivery = {
  date: "2026-11-11",
  item: "Açaí",
  austinTubs: 85,
  houstonTubs: 28,
  unitPriceCents: 9000,
};

const base = {
  deliveries: [delivery],
  houston: [{ item: "Açaí", qty: 75, avgPerDay: 1 }],
  austin: [{ item: "Açaí", qty: 14, avgPerDay: 3 }],
  settings: DEFAULT_POOL_SETTINGS,
  today: "2026-12-07",
};

describe("texasPool", () => {
  it("adds up both stores' Current Qty and Avg/day", () => {
    const acai = texasPool(base).items[0];
    expect(acai.item).toBe("Açaí");
    expect(acai.onHand).toBe(89);
    expect(acai.use).toBe(4);
    expect(acai.daysLeft).toBeCloseTo(22.25);
  });

  it("plans each HQ delivery to cover until the next one plus safety days", () => {
    const pool = texasPool(base);
    expect(pool.slots.map((s) => [s.date, s.orderBy])).toEqual([
      ["2027-01-06", "2026-12-17"],
      ["2027-02-03", "2027-01-14"],
    ]);
    const acai = pool.slotRows.filter((r) => r.Item === "Açaí");
    // Slot 1: 89 − 30 days × 4 → 0 on hand; (28 + 14) days × 4 = 168.
    expect(acai[0]).toMatchObject({ "On Hand at Restock": 0, "Order Tubs": 168, "After Restock": 168, "Days Left After Restock": 42 });
    // Slot 2: 168 − 28 × 4 = 56 on hand; 168 − 56 = 112.
    expect(acai[1]).toMatchObject({ "On Hand at Restock": 56, "Order Tubs": 112, "After Restock": 168, Source: "Estimated" });
    const total = pool.slotRows.find((r) => r.Item === "TOTAL" && r.Slot === 1)!;
    expect(total["Order Weight lbs"]).toBe(168 * 18 + 5 * 50);
    expect(pool.cappedDates).toEqual([]);
    expect(pool.orderNow).toBe(false);
  });

  it("says order now on the last day to order", () => {
    const pool = texasPool({ ...base, today: "2026-12-17" });
    expect(pool.slots[0]).toMatchObject({ date: "2027-01-06", orderBy: "2026-12-17" });
    expect(pool.orderNow).toBe(true);
  });

  it("trims an estimate that would overfill the Houston walk-in", () => {
    const pool = texasPool({ ...base, walkInMaxTubs: 100 });
    // The pool may hold the walk-in's 100 plus the 14 in Austin's freezer, not the 168 wanted.
    expect(pool.slotRows.find((r) => r.Item === "Açaí" && r.Slot === 1)).toMatchObject({
      "Order Tubs": 114,
      "After Restock": 114,
    });
    expect(pool.cappedDates).toContain("2027-01-06");
  });

  it("keeps recorded and pinned tubs over the walk-in cap", () => {
    const pool = texasPool({
      ...base,
      walkInMaxTubs: 100,
      plan: { ...NO_PLAN, pins: { "2027-01-06": { "Açaí": 150 } } },
    });
    expect(pool.slotRows.find((r) => r.Item === "Açaí" && r.Slot === 1)).toMatchObject({ "Order Tubs": 150, Source: "Manual" });
  });

  it("orders nothing for a base with no use", () => {
    const pool = texasPool({ ...base, houston: [{ item: "Açaí", qty: 75, avgPerDay: null }], austin: [] });
    expect(pool.items[0].use).toBeNull();
    expect(pool.slotRows.every((r) => r["Order Tubs"] === 0)).toBe(true);
  });
});

describe("hqSchedule", () => {
  it("starts no sooner than an order placed today can land", () => {
    const slots = hqSchedule(["2026-11-11"], { ...DEFAULT_POOL_SETTINGS, everyWeeks: 6.5 }, "2026-12-07");
    expect(slots.map((s) => s.date)).toEqual(["2026-12-27", "2027-02-11"]);
  });

  it("keeps a recorded upcoming delivery and plans on from it", () => {
    const slots = hqSchedule(["2026-11-11", "2026-12-20"], DEFAULT_POOL_SETTINGS, "2026-12-07");
    expect(slots).toEqual([
      { date: "2026-12-20", orderBy: "2026-11-30", recorded: true, registered: false },
      { date: "2027-01-17", orderBy: "2026-12-28", recorded: false, registered: false },
    ]);
  });
});

describe("operator plan", () => {
  it("registers, removes and keeps dates off the cadence", () => {
    const plan = { ...NO_PLAN, registered: ["2027-01-10"], removed: ["2027-01-06"] };
    const slots = hqSchedule(["2026-11-11"], DEFAULT_POOL_SETTINGS, "2026-12-07", plan);
    expect(slots.map((x) => [x.date, x.registered])).toEqual([
      ["2027-01-10", true],
      ["2027-02-07", false],
    ]);
  });

  it("pins Order tubs as Manual and chains the next delivery from it", () => {
    const plan = { ...NO_PLAN, pins: { "2027-01-06": { Açaí: 300 } } };
    const acai = texasPool({ ...base, plan }).slotRows.filter((r) => r.Item === "Açaí");
    expect(acai[0]).toMatchObject({ "Order Tubs": 300, Source: "Manual", "After Restock": 300 });
    // 300 − 28 days × 4 = 188 on hand for the next one; it needs 168 → no order.
    expect(acai[1]).toMatchObject({ "On Hand at Restock": 188, "Order Tubs": 0, Source: "Estimated" });
  });

  it("uses the Current Qty override for the pool", () => {
    const acai = texasPool({ ...base, plan: { ...NO_PLAN, qty: { Açaí: 40 } } }).items[0];
    expect(acai.onHand).toBe(40);
    expect(acai.daysLeft).toBe(10);
  });
});

describe("poolSettings", () => {
  it("reads saved values and falls back on missing or bad ones", () => {
    expect(
      poolSettings([
        { key: "hq_every_weeks", value: "6" },
        { key: "hq_lead_days", value: "nope" },
        { key: "hq_orders_ahead", value: "9" },
      ]),
    ).toEqual({ ...DEFAULT_POOL_SETTINGS, everyWeeks: 6, ordersAhead: 4 });
  });
});

describe("austinRunToday", () => {
  const item = (name: string, austin: number, use: number, houston = 50) =>
    ({ item: name, austinOnHand: austin, austinUse: use, houstonOnHand: houston }) as PoolItemRow;
  const tubs = (run: ReturnType<typeof austinRunToday>) =>
    run.slotRows.filter((r) => r.Item !== "TOTAL").map((r) => r["Order Tubs"]);

  it("fills Austin to capacity at even days of cover", () => {
    const run = austinRunToday([item("Açaí", 20, 1), item("Mango", 5, 0.5)], 60, "2026-12-07");
    expect(tubs(run)).toEqual([20, 15]);
    expect(run.run).toBe(35);
    expect(run.slotRows[0]["Days Left After Restock"]).toBe(40);
  });

  it("never takes more than Houston has and skips bases with no use", () => {
    const run = austinRunToday([item("Açaí", 0, 1, 3.5), item("Pog", 2, 0)], 100, "2026-12-07");
    expect(tubs(run)).toEqual([3, 0]);
  });

  it("runs nothing when Austin is already full", () => {
    expect(austinRunToday([item("Açaí", 120, 1)], 100, "2026-12-07").run).toBe(0);
  });
});
