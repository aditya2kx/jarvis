import { describe, expect, it } from "vitest";
import {
  austinRunToday,
  DEFAULT_POOL_SETTINGS,
  keyItems,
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

// 189 tubs at 4/day: Açaí reaches 14 days of cover on day 33 (Jan 9).
const stocked = { ...base, houston: [{ item: "Açaí", qty: 175, avgPerDay: 1 }] };

describe("texasPool", () => {
  it("adds up both stores' Current Qty and Avg/day", () => {
    const acai = texasPool(base).items[0];
    expect(acai.item).toBe("Açaí");
    expect(acai.onHand).toBe(89);
    expect(acai.use).toBe(4);
    expect(acai.daysLeft).toBeCloseTo(22.25);
  });

  it("lands each HQ delivery when a key flavor reaches safety days, and fills the walk-in", () => {
    const pool = texasPool(stocked);
    expect(pool.keyItems).toEqual(["Açaí"]);
    expect(pool.slots.map((s) => [s.date, s.orderBy, s.driver])).toEqual([
      ["2027-01-09", "2026-12-20", "Açaí"],
      ["2027-03-25", "2027-03-05", "Açaí"],
    ]);
    const acai = pool.slotRows.filter((r) => r.Item === "Açaí");
    // Slot 1: 189 − 33 days × 4 = 57 on hand; the walk-in's 360 + Austin's 14 leave room for 317,
    // and one base takes at most 300.
    expect(acai[0]).toMatchObject({ "On Hand at Restock": 57, "Order Tubs": 300, "After Restock": 357, "Days Left After Restock": 89.3 });
    // Slot 2: 357 lasts to 14 days of cover on day 75; 57 on hand, 300 ordered.
    expect(acai[1]).toMatchObject({ "On Hand at Restock": 57, "Order Tubs": 300, "After Restock": 357, Source: "Estimated" });
    const total = pool.slotRows.find((r) => r.Item === "TOTAL" && r.Slot === 1)!;
    expect(total["Order Weight lbs"]).toBe(300 * 18 + 8 * 50);
    expect(pool.orderNow).toBe(false);
  });

  it("lands no sooner than an order placed today can, and says order now", () => {
    // 89 tubs reach safety days on Dec 15, but HQ needs 20 days.
    const pool = texasPool(base);
    expect(pool.slots[0]).toMatchObject({ date: "2026-12-27", orderBy: "2026-12-07" });
    expect(pool.orderNow).toBe(true);
  });

  it("says order now on the last day to order", () => {
    const pool = texasPool({ ...stocked, houston: [{ item: "Açaí", qty: 123, avgPerDay: 1 }], today: "2026-12-20" });
    // 137 tubs at 4/day reach 14 days of cover in 20 days.
    expect(pool.slots[0]).toMatchObject({ date: "2027-01-09", orderBy: "2026-12-20" });
    expect(pool.orderNow).toBe(true);
  });

  it("plans through a date for the cash flow forecast", () => {
    const pool = texasPool({ ...stocked, until: "2027-06-30" });
    expect(pool.slots.map((s) => s.date)).toEqual([
      "2027-01-09",
      "2027-03-25",
      "2027-06-08",
    ]);
  });

  it("plans each store's use as its orders × the base's tubs per order", () => {
    // Houston's whole-tub count reads 0.1 a day; at 0.05 tubs an order its 20 orders use 1.
    const counted = { ...base, houston: [{ item: "Açaí", qty: 75, avgPerDay: 0.1 }] };
    const acai = texasPool({ ...counted, ordersPerDay: { austin: 60, houston: 20 }, tubsPerOrder: { "Açaí": 0.05 } }).items[0];
    expect(acai).toMatchObject({ austinUse: 3, houstonUse: 1, use: 4 });
    // No tubs per order for a base: each store's Avg/day.
    expect(texasPool({ ...counted, ordersPerDay: { austin: 60, houston: 20 } }).items[0]).toMatchObject({ austinUse: 3, houstonUse: 0.1 });
  });

  it("fills a smaller walk-in with less, so the next delivery comes sooner", () => {
    const pool = texasPool({ ...stocked, walkInMaxTubs: 100 });
    // The pool may hold the walk-in's 100 plus the 14 in Austin's freezer.
    expect(pool.slotRows.find((r) => r.Item === "Açaí" && r.Slot === 1)).toMatchObject({
      "Order Tubs": 57,
      "After Restock": 114,
    });
    expect(pool.slots[1].date).toBe("2027-01-23");
  });

  it("keeps recorded and pinned tubs over the walk-in cap", () => {
    const pool = texasPool({
      ...stocked,
      walkInMaxTubs: 100,
      plan: { ...NO_PLAN, pins: { "2027-01-09": { "Açaí": 150 } } },
    });
    expect(pool.slotRows.find((r) => r.Item === "Açaí" && r.Slot === 1)).toMatchObject({ "Order Tubs": 150, Source: "Manual" });
  });

  it("orders nothing for a base with no use", () => {
    const pool = texasPool({ ...base, houston: [{ item: "Açaí", qty: 75, avgPerDay: null }], austin: [] });
    expect(pool.items[0].use).toBeNull();
    expect(pool.keyItems).toEqual([]);
    expect(pool.slotRows.every((r) => r["Order Tubs"] === 0)).toBe(true);
  });

  it("keeps a recorded upcoming delivery and plans on from it", () => {
    const deliveries = [...stocked.deliveries, { ...delivery, date: "2026-12-20", austinTubs: 40, houstonTubs: 20 }];
    const pool = texasPool({ ...stocked, deliveries });
    expect(pool.slots.map((s) => [s.date, s.recorded])).toEqual([
      ["2026-12-20", true],
      ["2027-01-24", false],
    ]);
    expect(pool.slotRows.find((r) => r.Item === "Açaí" && r.Slot === 1)).toMatchObject({ "Order Tubs": 60, Source: "Actuals" });
  });
});

describe("keyItems", () => {
  it("takes the bases that make up the top 80% of use", () => {
    const rows = [
      { item: "Coconut", use: 2 },
      { item: "Açaí", use: 10 },
      { item: "Pog", use: 3 },
      { item: "Mango", use: 5 },
      { item: "Pitaya", use: null },
    ];
    expect(keyItems(rows)).toEqual(["Açaí", "Mango", "Pog"]);
  });
});

describe("operator plan", () => {
  it("registers and removes dates; nothing is estimated before a registered one", () => {
    const plan = { ...NO_PLAN, registered: ["2027-01-20"], removed: ["2027-01-09"] };
    const slots = texasPool({ ...stocked, plan }).slots;
    expect(slots.map((x) => [x.date, x.registered])).toEqual([
      ["2027-01-20", true],
      ["2027-03-25", false],
    ]);
  });

  it("moves an estimate off a removed date", () => {
    const plan = { ...NO_PLAN, removed: ["2027-01-09"] };
    expect(texasPool({ ...stocked, plan }).slots[0].date).toBe("2027-01-10");
  });

  it("pins Order tubs as Manual and chains the next delivery from it", () => {
    const plan = { ...NO_PLAN, pins: { "2027-01-09": { Açaí: 300 } } };
    const pool = texasPool({ ...stocked, plan });
    const acai = pool.slotRows.filter((r) => r.Item === "Açaí");
    expect(acai[0]).toMatchObject({ "Order Tubs": 300, Source: "Manual", "After Restock": 357 });
    // 357 tubs reach 14 days of cover 75 days later.
    expect(pool.slots[1].date).toBe("2027-03-25");
    expect(acai[1]).toMatchObject({ "On Hand at Restock": 57, "Order Tubs": 300, Source: "Estimated" });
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
        { key: "hq_safety_days", value: "20" },
        { key: "hq_lead_days", value: "nope" },
        { key: "hq_orders_ahead", value: "9" },
      ]),
    ).toEqual({ ...DEFAULT_POOL_SETTINGS, safetyDays: 20, ordersAhead: 4 });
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
