import "server-only";
import {
  adpScheduledHours,
  cashEstimates,
  cashRules,
  cashSettingRows,
  cashSnapshotsForClosedMonths,
  laborTrendDays,
  plaidTaxonomyNodes,
  plaidTransactions,
  squareChannelDays,
} from "@/lib/bq/queries";
import type { StoreId } from "@/lib/config/stores";
import {
  actualByMonth,
  addDays,
  demandBase,
  isFreight,
  modeledElsewhere,
  storeRatios,
  type ChannelDay,
  type ForecastInput,
  type HistoryTxn,
} from "@/lib/cashflow/forecast";
import { cashSettings, type CashEstimate, type CashRule, type CashSettings } from "@/lib/cashflow/types";
import { loadTexasHq } from "@/lib/inventory/texasPoolData";
import { currentScheduleRules } from "@/lib/labor/schedule-rules-store";
import { excludedFromAccountingRollup } from "@/lib/plaid/exclude-accounting";

const HISTORY_MONTHS = 4;
/** Two years back, so a bill paid once a year shows up twice. */
const YEARLY_MONTHS = 25;
const TREND_DAYS = 130;

export interface ForecastData {
  today: string;
  inputs: ForecastInput[];
  settings: CashSettings;
  estimates: CashEstimate[];
  rules: CashRule[];
  /** Closed months: the last forecast saved before the month began vs what the bank showed. */
  trackRecord: TrackRecordMonth[];
}

export interface TrackRecordMonth {
  month: string;
  snapshotDate: string;
  forecast: number;
  low: number;
  high: number;
  actual: number | null;
}

function todayCentral(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
}

function monthStart(today: string, back: number): string {
  const [y, m] = today.split("-").map(Number);
  const t = y * 12 + (m - 1) - back;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}-01`;
}

function sixMonthsOut(today: string): string {
  const [y, m] = today.split("-").map(Number);
  return new Date(Date.UTC(y, m + 6, 0)).toISOString().slice(0, 10);
}

/**
 * Business rows only: the Accounting page's exclusions (internal, transfers, owner money). Before
 * the last `HISTORY_MONTHS`, only bills of $250+ a yearly bill could be (the page re-runs this).
 */
async function storeHistory(
  store: StoreId,
  today: string,
): Promise<{ history: HistoryTxn[]; unsorted: HistoryTxn[] }> {
  const [rows, nodes] = await Promise.all([
    plaidTransactions({ start: monthStart(today, YEARLY_MONTHS), end: today, label: "", preset: "custom" }, store),
    plaidTaxonomyNodes(store),
  ]);
  const tax = nodes.map((n) => ({ id: n.id, parent_id: n.parent_id, exclude_from_accounting: n.exclude_from_accounting ?? null }));
  const recentFrom = monthStart(today, HISTORY_MONTHS);
  const unsorted: HistoryTxn[] = [];
  const history = rows.flatMap((t) => {
    const categoryId = t.override_category_id || t.category_id;
    const subcategoryId = t.override_subcategory_id || t.subcategory_id || null;
    const excluded = excludedFromAccountingRollup({
      leafId: subcategoryId || categoryId,
      nodes: tax,
      isInternal: Boolean(t.is_internal),
      categoryId,
    });
    const row: HistoryTxn = {
      date: String(t.date).slice(0, 10),
      amount: -(t.amount ?? 0),
      categoryId: categoryId ?? "",
      subcategoryId,
      counterparty: (t.merchant_name || t.counterparty_name || t.name || "").trim() || null,
    };
    if (!categoryId && !t.is_internal && row.date >= monthStart(today, 1)) unsorted.push(row);
    if (excluded || !categoryId) return [];
    if (row.date < recentFrom && (row.amount > -250 || !row.counterparty || modeledElsewhere(row))) return [];
    return [row];
  });
  return { history, unsorted };
}

/** Everything the forecast needs for these stores; Houston borrows Austin's ratios while it is new. */
export async function loadForecast(stores: StoreId[]): Promise<ForecastData> {
  const today = todayCentral();
  // Both stores always: Houston borrows Austin's ratios, and freight goes to whichever card paid it last.
  const want: StoreId[] = ["palmetto", "houston"];
  const [estimateRows, ruleRows, settingRows, hq, perStore, snapshots] = await Promise.all([
    cashEstimates(),
    cashRules(),
    cashSettingRows(),
    loadTexasHq(sixMonthsOut(today)),
    Promise.all(
      want.map(async (store) => {
        const [{ history, unsorted }, trendDays, rules, scheduledHours, channels] = await Promise.all([
          storeHistory(store, today),
          laborTrendDays(today, TREND_DAYS, store),
          currentScheduleRules(store),
          adpScheduledHours(addDays(today, -28), sixMonthsOut(today), store),
          squareChannelDays(monthStart(today, HISTORY_MONTHS), today, store),
        ]);
        const channelDays: ChannelDay[] = channels.map((c) => ({
          date: c.date,
          channel: c.channel,
          net: Number(c.net),
          tips: Number(c.tips),
          collected: Number(c.collected),
          fees: Number(c.fees),
        }));
        return { store, history, unsorted, trendDays, scheduledHours, channelDays, staffing: rules.rules.staffing };
      }),
    ),
    cashSnapshotsForClosedMonths(stores.length > 1 ? "texas" : stores[0]),
  ]);
  const settings = cashSettings(settingRows);
  const estimates: CashEstimate[] = estimateRows.map((e) => ({
    id: e.id,
    store: e.store as StoreId,
    date: e.date,
    amountCents: Number(e.amount_cents),
    categoryId: e.category_id,
    subcategoryId: e.subcategory_id,
    name: e.name,
    note: e.note,
  }));
  const rules: CashRule[] = ruleRows.map((r) => ({
    id: r.id,
    store: r.store as StoreId,
    name: r.name,
    categoryId: r.category_id,
    subcategoryId: r.subcategory_id,
    counterparty: r.counterparty,
    amountCents: Number(r.amount_cents),
    everyMonths: Number(r.every_months),
    dayOfMonth: Number(r.day_of_month),
    startDate: r.start_date,
    endDate: r.end_date,
    enabled: Boolean(r.enabled),
  }));
  const austin = perStore.find((p) => p.store === "palmetto")!;
  const freight = perStore
    .flatMap((p) => p.history.filter((t) => isFreight(t) && t.amount < 0).map((t) => ({ store: p.store, ...t })))
    .sort((a, b) => a.date.localeCompare(b.date))
    .pop();
  const shipped = hq.lastDelivery;
  const freightFor =
    freight && shipped && shipped.tubs > 0 && Math.abs(Date.parse(shipped.date) - Date.parse(freight.date)) <= 14 * 86_400_000
      ? { store: freight.store, perTub: -freight.amount / shipped.tubs, charge: -freight.amount, tubs: shipped.tubs, date: freight.date }
      : null;
  const priors = storeRatios(austin.history, austin.trendDays, today, austin.channelDays);
  const staffingOf = (p: (typeof perStore)[number]) => ({
    laborCapPct: p.staffing.laborCapPct ?? null,
    trendWeights: p.staffing.trendWeights ?? null,
  });
  const pool = {
    input: hq.input,
    prices: hq.prices,
    ordersPerDay: Object.fromEntries(
      perStore.map((p) => [p.store, demandBase({ trendDays: p.trendDays, today, staffing: staffingOf(p) }).ordersPerDay]),
    ),
  };
  const inputs: ForecastInput[] = perStore
    .filter((p) => stores.includes(p.store))
    .map((p) => ({
      store: p.store,
      today,
      history: p.history,
      unsorted: p.unsorted,
      trendDays: p.trendDays,
      scheduledHours: p.scheduledHours.map((r) => ({ date: r.date, hours: Number(r.hours) })),
      staffing: staffingOf(p),
      channelDays: p.channelDays,
      estimates,
      rules,
      settings,
      hq: [],
      pool,
      runsPerMonth: p.store === "palmetto" ? hq.runsPerMonth : 0,
      priors: p.store === "palmetto" ? undefined : priors,
      freight: freightFor?.store === p.store ? freightFor : undefined,
    }));
  const actual = actualByMonth(inputs.flatMap((i) => [...i.history, ...(i.unsorted ?? [])]));
  const trackRecord = snapshots.map((r) => ({
    month: r.month,
    snapshotDate: r.snapshot_date,
    forecast: Number(r.cash_flow),
    low: Number(r.low),
    high: Number(r.high),
    actual: actual.get(r.month) ?? null,
  }));
  return { today, inputs, settings, estimates, rules, trackRecord };
}
