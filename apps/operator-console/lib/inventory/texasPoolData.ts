import "server-only";
import {
  inventoryStockLevels,
  poolClosings,
  poolDeliveries,
  poolRuns,
  poolSettingRows,
  storeConfig,
  type PoolDeliveryRow,
  type RestockActualsRow,
} from "@/lib/bq/queries";
import {
  addDays,
  austinRunToday,
  poolSettings,
  texasPool,
  TEXAS_POOL,
  USE_WINDOW_DAYS,
  type AustinRun,
  type PoolSettings,
  type TexasPool,
} from "@/lib/inventory/texasPool";

export interface TexasPoolView {
  pool: TexasPool;
  settings: PoolSettings;
  deliveries: PoolDeliveryRow[];
  runs: RestockActualsRow[];
  run: AustinRun;
  today: string;
}

/** Austin freezer capacity when `order_reco_max_tubs` is unset — the Order Assistant's default. */
const DEFAULT_AUSTIN_CAPACITY = 120;

function todayCentral(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
}

/** The Texas pool from both stores' datasets, whichever store the console is showing. */
export async function loadTexasPool(): Promise<TexasPoolView> {
  const today = todayCentral();
  const [deliveries, settingRows] = await Promise.all([
    poolDeliveries(TEXAS_POOL),
    poolSettingRows(TEXAS_POOL),
  ]);
  const poolStart = deliveries.map((d) => d.delivery_date).sort()[0];
  const windowStart = addDays(today, -2 * USE_WINDOW_DAYS);
  const since = poolStart && poolStart < windowStart ? poolStart : windowStart;
  const [houston, austin, runs, austinStock, austinConfig] = await Promise.all([
    poolClosings("houston", since),
    poolClosings("palmetto", since),
    poolRuns(since),
    inventoryStockLevels("palmetto"),
    storeConfig("palmetto"),
  ]);
  const settings = poolSettings(settingRows);
  const pool = texasPool({
    closings: [
      ...houston.map((c) => ({ store: "houston" as const, date: c.date, item: c.item, qty: Number(c.qty) })),
      ...austin.map((c) => ({ store: "palmetto" as const, date: c.date, item: c.item, qty: Number(c.qty) })),
    ],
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
    austinAvgPerDay: Object.fromEntries(
      austinStock.map((r) => [r.Item, r["Avg per day"] == null ? null : Number(r["Avg per day"])]),
    ),
  });
  const capacity = Number(austinConfig.find((c) => c.key === "order_reco_max_tubs")?.value);
  const run = austinRunToday(pool.items, Number.isFinite(capacity) && capacity > 0 ? capacity : DEFAULT_AUSTIN_CAPACITY);
  return { pool, settings, deliveries, runs, run, today };
}
