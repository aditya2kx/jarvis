import { describe, expect, it } from "vitest";
import {
  austinRunToday,
  DEFAULT_POOL_SETTINGS,
  type PoolItemRow,
  poolSettings,
  texasPool,
  type PoolClosing,
  type PoolDelivery,
} from "@/lib/inventory/texasPool";

const delivery: PoolDelivery = {
  date: "2026-11-11",
  item: "Açaí",
  austinTubs: 85,
  houstonTubs: 28,
  unitPriceCents: 9000,
};

function counts(store: PoolClosing["store"], start: string, qtys: number[]): PoolClosing[] {
  return qtys.map((qty, i) => {
    const d = new Date(`${start}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    return { store, date: d.toISOString().slice(0, 10), item: "Açaí", qty };
  });
}

describe("texasPool", () => {
  const base = {
    deliveries: [delivery],
    runs: [
      { date: "2026-11-14", item: "Açaí", tubs: 14 },
      { date: "2026-11-27", item: "Açaí", tubs: 18 },
    ],
    settings: DEFAULT_POOL_SETTINGS,
    today: "2026-12-07",
  };

  it("pools on-hand and measures each store's use net of runs", () => {
    const pool = texasPool({
      ...base,
      closings: [...counts("houston", "2026-12-01", [77, 76, 75]), ...counts("palmetto", "2026-12-01", [20, 17, 14])],
    });
    const acai = pool.items[0];
    expect(acai.item).toBe("Açaí");
    expect(acai.onHand).toBe(89);
    expect(acai.houstonUse).toBe(1);
    expect(acai.austinUse).toBe(3);
    expect(acai.daysOfCover).toBeCloseTo(22.25);
    expect(pool.orderBy).toBe("2026-12-05");
    expect(pool.orderNow).toBe(true);
  });

  it("does not count a run as use at Houston or a rise at Austin", () => {
    const pool = texasPool({
      ...base,
      runs: [...base.runs, { date: "2026-12-02", item: "Açaí", tubs: 10 }],
      closings: [...counts("houston", "2026-12-01", [77, 66, 65]), ...counts("palmetto", "2026-12-01", [5, 13, 10])],
    });
    expect(pool.items[0].houstonUse).toBe(1);
    expect(pool.items[0].austinUse).toBe(2.5);
    expect(pool.flags).toEqual([]);
  });

  it("flags a count that rose with no delivery or run", () => {
    const pool = texasPool({
      ...base,
      closings: counts("houston", "2026-12-01", [77, 80, 79]),
    });
    expect(pool.flags).toEqual([{ store: "houston", date: "2026-12-02", item: "Açaí", rise: 3 }]);
  });

  it("proposes an order sized to target days after lead time, split by use", () => {
    const pool = texasPool({
      ...base,
      closings: [...counts("houston", "2026-12-01", [77, 76, 75]), ...counts("palmetto", "2026-12-01", [20, 17, 14])],
    });
    const acai = pool.items[0];
    // use 4/day: on hand 89 − 20 days × 4 = 9 left at arrival; 45 × 4 − 9 = 171.
    expect(acai.orderTubs).toBe(171);
    expect(acai.onHandAtArrival).toBe(9);
    expect(acai.afterRestock).toBe(180);
    expect(acai.daysAfter).toBe(45);
    expect(acai.orderAustin).toBe(128);
    expect(acai.orderHouston).toBe(43);
  });

  it("tracks Austin's tubs left in Houston and the split correction", () => {
    const pool = texasPool({
      ...base,
      closings: [...counts("houston", "2026-12-01", [77, 76, 75]), ...counts("palmetto", "2026-12-01", [20, 17, 14])],
    });
    const acai = pool.items[0];
    expect(acai.austinShareLeft).toBe(53);
    expect(acai.houstonShareLeft).toBe(22);
    // 113 delivered × 1/4 Houston use = 28.3 fair vs 28 invoiced.
    expect(acai.fairHouston).toBe(28.3);
    expect(acai.correctionTubs).toBe(0.3);
    expect(acai.correctionCents).toBe(2700);
  });

  it("takes Austin's use from its Order Assistant when given", () => {
    const pool = texasPool({
      ...base,
      austinAvgPerDay: { Açaí: 1.14 },
      closings: [...counts("houston", "2026-12-01", [77, 76, 75]), ...counts("palmetto", "2026-12-01", [20, 25, 14])],
    });
    expect(pool.items[0].austinUse).toBe(1.14);
    expect(pool.items[0].use).toBeCloseTo(2.14);
    expect(pool.flags).toEqual([{ store: "palmetto", date: "2026-12-02", item: "Açaí", rise: 5 }]);
  });

  it("leaves use unknown with a single closing", () => {
    const pool = texasPool({ ...base, closings: counts("houston", "2026-12-07", [75]) });
    expect(pool.items[0].use).toBeNull();
    expect(pool.items[0].orderTubs).toBe(0);
    expect(pool.orderBy).toBeNull();
  });
});

describe("poolSettings", () => {
  it("reads saved values and falls back on missing or bad ones", () => {
    expect(
      poolSettings([
        { key: "reorder_days_of_cover", value: "25" },
        { key: "hq_lead_days", value: "nope" },
        { key: "trigger_items", value: "Açaí, Mango" },
      ]),
    ).toEqual({ ...DEFAULT_POOL_SETTINGS, reorderDays: 25, triggerItems: ["Açaí", "Mango"] });
  });
});

describe("austinRunToday", () => {
  const item = (name: string, austin: number, use: number, houston = 50) =>
    ({ item: name, austinOnHand: austin, austinUse: use, houstonOnHand: houston }) as PoolItemRow;

  it("fills Austin to capacity at even days of cover", () => {
    const run = austinRunToday([item("Açaí", 20, 1), item("Mango", 5, 0.5)], 60);
    expect(run.rows.map((r) => r.run)).toEqual([20, 15]);
    expect(run.run).toBe(35);
    expect(run.rows[0].austinDaysAfter).toBe(40);
  });

  it("never takes more than Houston has and skips flavors with no use", () => {
    const run = austinRunToday([item("Açaí", 0, 1, 3.5), item("Pog", 2, 0)], 100);
    expect(run.rows.map((r) => r.run)).toEqual([3, 0]);
  });

  it("runs nothing when Austin is already full", () => {
    expect(austinRunToday([item("Açaí", 120, 1)], 100).run).toBe(0);
  });
});
