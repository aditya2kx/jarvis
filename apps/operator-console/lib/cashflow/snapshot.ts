import "server-only";
import { cashflowForecast, combine, withMonthToDate } from "@/lib/cashflow/forecast";
import { loadForecast, type ForecastData } from "@/lib/cashflow/loadForecast";
import { writeForecastSnapshot } from "@/lib/bq/writes";
import { STORE_IDS } from "@/lib/config/stores";

export type SnapshotRow = Parameters<typeof writeForecastSnapshot>[1][number];

/** Per-store rows plus the combined Texas row, as the Forecast card shows them (no what-ifs). */
export function snapshotRows(data: ForecastData): SnapshotRow[] {
  const runs = data.inputs.map((i) => cashflowForecast(i));
  const scopes = [
    ...runs.map((r, n) => ({ store: data.inputs[n].store as string, months: r.months, history: [...data.inputs[n].history, ...(data.inputs[n].unsorted ?? [])] })),
    ...(runs.length > 1
      ? [{ store: "texas", months: combine(runs).months, history: data.inputs.flatMap((i) => [...i.history, ...(i.unsorted ?? [])]) }]
      : []),
  ];
  return scopes.flatMap((s) =>
    withMonthToDate(s.months, s.history, data.today).map((m) => ({
      store: s.store,
      month: m.month,
      moneyIn: m.moneyIn,
      moneyOut: m.moneyOut,
      cashFlow: m.cashFlow,
      low: m.low,
      high: m.high,
    })),
  );
}

export async function saveForecastSnapshot(): Promise<{ snapshotDate: string; rows: number }> {
  const data = await loadForecast([...STORE_IDS]);
  const rows = snapshotRows(data);
  await writeForecastSnapshot(data.today, rows);
  return { snapshotDate: data.today, rows: rows.length };
}
