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

/** The Texas pool from both stores' datasets, whichever store the console is showing. */
export async function loadTexasPool(): Promise<TexasPoolView> {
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
  const walkIn = maxTubs(houstonConfig);
  const settings = poolSettings(settingRows);
  const latestClosing = [...houston, ...austin].map((r) => r.reported_date ?? "").sort().pop() ?? "";
  const plan = planFrom(planRows, latestClosing);
  const pool = texasPool({
    houston: storeStock(houston),
    austin: storeStock(austin),
    deliveries: deliveries.map((d) => ({
      date: d.delivery_date,
      item: d.item,
      austinTubs: Number(d.austin_tubs),
      houstonTubs: Number(d.houston_tubs),
      unitPriceCents: d.unit_price_cents == null ? null : Number(d.unit_price_cents),
    })),
    settings,
    today,
    plan,
    walkInMaxTubs: walkIn ?? DEFAULT_WALK_IN_TUBS,
  });
  const run = austinRunToday(pool.items, maxTubs(austinConfig) ?? DEFAULT_AUSTIN_CAPACITY, today);
  return { pool, settings, deliveries, runs, run, plan, manualQtyItems: Object.keys(plan.qty) };
}
