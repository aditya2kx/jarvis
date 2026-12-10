import "server-only";
import {
  inventoryStockLevels,
  poolDeliveries,
  poolPlan,
  poolRuns,
  poolSettingRows,
  storeConfig,
  type InventoryStockRow,
  type PoolPlanRows,
  type PoolDeliveryRow,
  type RestockActualsRow,
} from "@/lib/bq/queries";
import {
  austinRunToday,
  DEFAULT_WALK_IN_TUBS,
  poolSettings,
  texasPool,
  type PoolPlan,
  TEXAS_POOL,
  type AustinRun,
  type PoolSettings,
  type StoreStock,
  type TexasPool,
} from "@/lib/inventory/texasPool";
import type { HqDelivery } from "@/lib/cashflow/forecast";

export interface TexasPoolView {
  pool: TexasPool;
  settings: PoolSettings;
  deliveries: PoolDeliveryRow[];
  runs: RestockActualsRow[];
  run: AustinRun;
  plan: PoolPlan;
  /** Bases whose Current Qty is an override not yet replaced by a closing. */
  manualQtyItems: string[];
}

/** Austin freezer capacity when `order_reco_max_tubs` is unset — the Order Assistant's default. */
const DEFAULT_AUSTIN_CAPACITY = 120;

function todayCentral(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
}

/** Latest closing date across both stores: an override saved on or after it is still in force. */
function planFrom(rows: PoolPlanRows, latestClosing: string): PoolPlan {
  const pins: PoolPlan["pins"] = {};
  for (const p of rows.pins) (pins[p.delivery_date] ??= {})[p.item] = Number(p.tubs);
  const status = (st: string) => rows.schedule.filter((x) => x.status === st).map((x) => x.delivery_date);
  return {
    registered: status("planned"),
    removed: status("removed"),
    pins,
    qty: Object.fromEntries(
      rows.qty.filter((q) => q.recorded_date >= latestClosing).map((q) => [q.item, Number(q.qty)]),
    ),
  };
}

function maxTubs(config: { key: string; value: string }[]): number | null {
  const n = Number(config.find((c) => c.key === "order_reco_max_tubs")?.value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function storeStock(rows: InventoryStockRow[]): StoreStock[] {
  return rows.map((r) => ({
    item: r.Item,
    qty: Number(r["Current Qty"] ?? 0),
    avgPerDay: r["Avg per day"] == null ? null : Number(r["Avg per day"]),
  }));
}

/** Both stores' stock, the pool's deliveries, settings and operator plan. */
async function poolInputs() {
  const today = todayCentral();
  const [deliveries, settingRows, planRows] = await Promise.all([
    poolDeliveries(TEXAS_POOL),
    poolSettingRows(TEXAS_POOL),
    poolPlan(TEXAS_POOL),
  ]);
  const poolStart = deliveries.map((d) => d.delivery_date).sort()[0] ?? today;
  const [houston, austin, runs, austinConfig, houstonConfig] = await Promise.all([
    inventoryStockLevels("houston"),
    inventoryStockLevels("palmetto"),
    poolRuns(poolStart),
    storeConfig("palmetto"),
    storeConfig("houston"),
  ]);
  const settings = poolSettings(settingRows);
  const latestClosing = [...houston, ...austin].map((r) => r.reported_date ?? "").sort().pop() ?? "";
  return {
    today,
    poolStart,
    deliveries,
    runs,
    settings,
    plan: planFrom(planRows, latestClosing),
    austinCapacity: maxTubs(austinConfig) ?? DEFAULT_AUSTIN_CAPACITY,
    input: {
      houston: storeStock(houston),
      austin: storeStock(austin),
      deliveries: deliveries.map((d) => ({
        date: d.delivery_date,
        item: d.item,
        austinTubs: Number(d.austin_tubs),
        houstonTubs: Number(d.houston_tubs),
        unitPriceCents: d.unit_price_cents == null ? null : Number(d.unit_price_cents),
      })),
      today,
      walkInMaxTubs: maxTubs(houstonConfig) ?? DEFAULT_WALK_IN_TUBS,
    },
  };
}

/** The Texas pool from both stores' datasets, whichever store the console is showing. */
export async function loadTexasPool(): Promise<TexasPoolView> {
  const { today, deliveries, runs, settings, plan, austinCapacity, input } = await poolInputs();
  const pool = texasPool({ ...input, settings, plan });
  const run = austinRunToday(pool.items, austinCapacity, today);
  return { pool, settings, deliveries, runs, run, plan, manualQtyItems: Object.keys(plan.qty) };
}

export interface TexasHq {
  coverWeeks: number;
  /** HQ deliveries through `until` for each cover-weeks value, priced at each base's last price. */
  byCoverWeeks: Record<number, HqDelivery[]>;
  /** Houston → Austin runs a month so far. */
  runsPerMonth: number;
  /** The last delivery HQ shipped, and its tubs (freight is priced per tub from it). */
  lastDelivery: { date: string; tubs: number } | null;
}

/** The pool's HQ deliveries for the cash flow forecast, re-planned for each cover-weeks lever value. */
export async function loadTexasHq(until: string, coverWeeks: number[]): Promise<TexasHq> {
  const { today, poolStart, deliveries, runs, settings, plan, input } = await poolInputs();
  const price = new Map<string, number>();
  for (const d of [...deliveries].sort((a, b) => a.delivery_date.localeCompare(b.delivery_date))) {
    if (d.unit_price_cents != null) price.set(d.item, Number(d.unit_price_cents));
  }
  const fallback = price.size ? [...price.values()].reduce((a, b) => a + b, 0) / price.size : 0;
  const byCoverWeeks: Record<number, HqDelivery[]> = {};
  for (const w of new Set([settings.coverWeeks, ...coverWeeks])) {
    const pool = texasPool({ ...input, settings: { ...settings, coverWeeks: w }, plan, until });
    byCoverWeeks[w] = pool.slots
      .filter((s) => s.date > today)
      .map((s) => {
        const rows = pool.slotRows.filter((r) => r.delivery_date === s.date && r.Item !== "TOTAL");
        const tubs = rows.reduce((a, r) => a + Number(r["Order Tubs"] ?? 0), 0);
        const cents = rows.reduce((a, r) => a + Number(r["Order Tubs"] ?? 0) * (price.get(r.Item) ?? fallback), 0);
        return { date: s.date, tubs, cents: Math.round(cents) };
      });
  }
  const runDays = new Set(runs.map((r) => r.delivery_date)).size;
  const days = Math.max(1, (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${poolStart}T00:00:00Z`)) / 86_400_000);
  const lastDate = deliveries.map((d) => d.delivery_date).filter((d) => d <= today).sort().pop();
  const lastDelivery = lastDate
    ? {
        date: lastDate,
        tubs: deliveries
          .filter((d) => d.delivery_date === lastDate)
          .reduce((a, d) => a + Number(d.austin_tubs) + Number(d.houston_tubs), 0),
      }
    : null;
  return { coverWeeks: settings.coverWeeks, byCoverWeeks, runsPerMonth: (runDays / days) * 30.4, lastDelivery };
}
