import "server-only";
import {
  austinFlavorFlow,
  inventoryStockLevels,
  laborTrendDays,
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
  addDays,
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
  type TexasPoolInput,
} from "@/lib/inventory/texasPool";
import type { StoreId } from "@/lib/config/stores";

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

/** Days of Austin counts behind each base's tubs per order. */
const FLOW_DAYS = 28;

/** Orders a day over the open days of the last four weeks. */
async function recentOrdersPerDay(today: string, store: StoreId): Promise<number> {
  const open = (await laborTrendDays(today, 28, store)).filter((d) => Number(d.orders) > 0);
  return open.length ? open.reduce((a, d) => a + Number(d.orders), 0) / open.length : 0;
}

/** Each base's tubs per order at Austin: (first count − last count + runs) ÷ the orders in between. */
async function austinTubsPerOrder(today: string): Promise<Record<string, number>> {
  const [flow, days] = await Promise.all([
    austinFlavorFlow(addDays(today, -FLOW_DAYS)),
    laborTrendDays(today, FLOW_DAYS + 2, "palmetto"),
  ]);
  const out: Record<string, number> = {};
  for (const f of flow) {
    const orders = days
      .filter((d) => d.date > f.first_date && d.date <= f.last_date)
      .reduce((a, d) => a + Number(d.orders), 0);
    const used = Number(f.first_qty) - Number(f.last_qty) + Number(f.runs);
    if (orders > 0) out[f.item] = Math.max(0, used) / orders;
  }
  return out;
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
  const [houston, austin, runs, austinConfig, houstonConfig, austinOrders, houstonOrders, tubsPerOrder] = await Promise.all([
    inventoryStockLevels("houston"),
    inventoryStockLevels("palmetto"),
    poolRuns(poolStart),
    storeConfig("palmetto"),
    storeConfig("houston"),
    recentOrdersPerDay(today, "palmetto"),
    recentOrdersPerDay(today, "houston"),
    austinTubsPerOrder(today),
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
      ordersPerDay: { austin: austinOrders, houston: houstonOrders },
      tubsPerOrder,
    } satisfies Omit<TexasPoolInput, "settings">,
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
  /** The pool as of today, planned through `until`: the forecast re-plans it with its own orders a day. */
  input: TexasPoolInput;
  /** Base → HQ's last price a tub, cents (açaí and the rest differ). */
  prices: Record<string, number>;
  /** Houston → Austin runs a month so far. */
  runsPerMonth: number;
  /** The last delivery HQ shipped, and its tubs (freight is priced per tub from it). */
  lastDelivery: { date: string; tubs: number } | null;
}

/** The pool's inputs for the cash flow forecast's HQ deliveries. */
export async function loadTexasHq(until: string): Promise<TexasHq> {
  const { today, poolStart, deliveries, runs, settings, plan, input } = await poolInputs();
  const prices: Record<string, number> = {};
  for (const d of [...deliveries].sort((a, b) => a.delivery_date.localeCompare(b.delivery_date))) {
    if (d.unit_price_cents != null) prices[d.item] = Number(d.unit_price_cents);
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
  return { input: { ...input, settings, plan, until }, prices, runsPerMonth: (runDays / days) * 30.4, lastDelivery };
}
