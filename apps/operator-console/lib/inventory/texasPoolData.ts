import "server-only";
import {
  inventoryStockLevels,
  poolDeliveries,
  poolRuns,
  poolSettingRows,
  storeConfig,
  type InventoryStockRow,
  type PoolDeliveryRow,
  type RestockActualsRow,
} from "@/lib/bq/queries";
import {
  austinRunToday,
  poolSettings,
  texasPool,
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
}

/** Austin freezer capacity when `order_reco_max_tubs` is unset — the Order Assistant's default. */
const DEFAULT_AUSTIN_CAPACITY = 120;

function todayCentral(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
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
  const [deliveries, settingRows] = await Promise.all([
    poolDeliveries(TEXAS_POOL),
    poolSettingRows(TEXAS_POOL),
  ]);
  const poolStart = deliveries.map((d) => d.delivery_date).sort()[0] ?? today;
  const [houston, austin, runs, austinConfig] = await Promise.all([
    inventoryStockLevels("houston"),
    inventoryStockLevels("palmetto"),
    poolRuns(poolStart),
    storeConfig("palmetto"),
  ]);
  const settings = poolSettings(settingRows);
  const pool = texasPool({
    houston: storeStock(houston),
    austin: storeStock(austin),
    runs: runs.map((r) => ({ date: r.delivery_date, item: r.item, tubs: Number(r.quantity_tubs ?? 0) })),
    deliveries: deliveries.map((d) => ({
      date: d.delivery_date,
      item: d.item,
      austinTubs: Number(d.austin_tubs),
      houstonTubs: Number(d.houston_tubs),
      unitPriceCents: d.unit_price_cents == null ? null : Number(d.unit_price_cents),
    })),
    settings,
    today,
  });
  const capacity = Number(austinConfig.find((c) => c.key === "order_reco_max_tubs")?.value);
  const run = austinRunToday(
    pool.items,
    Number.isFinite(capacity) && capacity > 0 ? capacity : DEFAULT_AUSTIN_CAPACITY,
    today,
  );
  return { pool, settings, deliveries, runs, run };
}
