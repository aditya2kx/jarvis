import { ACTIVE_BASES } from "@/lib/restock/parse";

/**
 * Texas frozen-tub pool (Issue #599). HQ ships frozen tubs for both stores to the
 * Houston walk-in; Houston → Austin runs (Austin's restock actuals) move Austin's
 * share. Houston's closing count therefore includes tubs Austin has paid for and
 * not yet collected, so the pool is planned as one stock: Houston + Austin on hand,
 * drawn down by both stores' measured use.
 */

export const TEXAS_POOL = "texas";

/** Per-tub weight, as in sp_refresh_order_reco (migration 081). */
export function tubWeightLbs(item: string): number {
  return item === "Açaí" ? 18 : 20;
}

export type PoolStore = "houston" | "palmetto";

export interface PoolClosing {
  store: PoolStore;
  date: string;
  item: string;
  qty: number;
}

/** A Houston → Austin run: leaves the Houston count, lands in Austin's. */
export interface PoolRun {
  date: string;
  item: string;
  tubs: number;
}

export interface PoolDelivery {
  date: string;
  item: string;
  austinTubs: number;
  houstonTubs: number;
  unitPriceCents: number | null;
}

export interface PoolSettings {
  reorderDays: number;
  leadDays: number;
  targetDays: number;
  triggerItems: string[];
}

export const POOL_SETTING_KEYS = {
  reorderDays: "reorder_days_of_cover",
  leadDays: "hq_lead_days",
  targetDays: "order_target_days",
  triggerItems: "trigger_items",
} as const;

export const DEFAULT_POOL_SETTINGS: PoolSettings = {
  reorderDays: 20,
  leadDays: 20,
  targetDays: 45,
  triggerItems: ["Açaí", "Coconut", "Tropical", "Mango", "Pitaya"],
};

/** Days of closings each store's use is measured over. */
export const USE_WINDOW_DAYS = 14;

export function poolSettings(rows: { key: string; value: string }[]): PoolSettings {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: string, fallback: number) => {
    const n = Number(byKey.get(key));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const items = byKey.get(POOL_SETTING_KEYS.triggerItems);
  return {
    reorderDays: num(POOL_SETTING_KEYS.reorderDays, DEFAULT_POOL_SETTINGS.reorderDays),
    leadDays: num(POOL_SETTING_KEYS.leadDays, DEFAULT_POOL_SETTINGS.leadDays),
    targetDays: num(POOL_SETTING_KEYS.targetDays, DEFAULT_POOL_SETTINGS.targetDays),
    triggerItems: items
      ? items.split(",").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_POOL_SETTINGS.triggerItems,
  };
}

export interface StoreUse {
  /** Tubs per day, or null with fewer than two closings in the window. */
  perDay: number | null;
  from: string | null;
  to: string | null;
}

export interface RiseFlag {
  store: PoolStore;
  date: string;
  item: string;
  /** Tubs the count rose by beyond what deliveries and runs explain. */
  rise: number;
}

export interface PoolItemRow {
  item: string;
  houstonOnHand: number;
  austinOnHand: number;
  onHand: number;
  houstonUse: number | null;
  austinUse: number | null;
  use: number | null;
  daysOfCover: number | null;
  trigger: boolean;
  /** Pool stock left when an order placed today lands (HQ lead time from now). */
  onHandAtArrival: number;
  orderTubs: number;
  afterRestock: number;
  daysAfter: number | null;
  orderHouston: number;
  orderAustin: number;
  delivered: number;
  invoicedHouston: number;
  invoicedAustin: number;
  /** Houston's share of what was delivered, by measured use. */
  fairHouston: number | null;
  /** fairHouston − invoicedHouston: tubs Houston should pay Austin for (negative: the reverse). */
  correctionTubs: number | null;
  correctionCents: number | null;
  /** Austin's paid-for tubs still in the Houston walk-in. */
  austinShareLeft: number;
  /** Houston's count less Austin's tubs; negative once Houston is drawing on them. */
  houstonShareLeft: number;
}

export interface TexasPool {
  items: PoolItemRow[];
  houstonAsOf: string | null;
  austinAsOf: string | null;
  /** Day the first trigger item reaches reorder cover (which already includes HQ lead time and margin). */
  orderBy: string | null;
  orderNow: boolean;
  flags: RiseFlag[];
  correctionCents: number;
}

type Flow = Map<string, Map<string, number>>;

function addFlow(flow: Flow, date: string, item: string, tubs: number) {
  if (!flow.has(item)) flow.set(item, new Map());
  const byDate = flow.get(item)!;
  byDate.set(date, (byDate.get(date) ?? 0) + tubs);
}

/** Net tubs in (+) / out (−) of a store for item on dates in (after, upTo]. */
function netFlow(flow: Flow, item: string, after: string, upTo: string): number {
  let sum = 0;
  for (const [d, t] of flow.get(item) ?? []) if (d > after && d <= upTo) sum += t;
  return sum;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function storeSeries(closings: PoolClosing[], store: PoolStore) {
  const byItem = new Map<string, { date: string; qty: number }[]>();
  for (const c of closings) {
    if (c.store !== store) continue;
    if (!byItem.has(c.item)) byItem.set(c.item, []);
    byItem.get(c.item)!.push({ date: c.date, qty: c.qty });
  }
  for (const s of byItem.values()) s.sort((a, b) => a.date.localeCompare(b.date));
  return byItem;
}

/**
 * Use over the last USE_WINDOW_DAYS of closings: (first count + tubs in − tubs out −
 * last count) ÷ days. Measured end to end, so the day a run lands on doesn't matter and
 * Houston's whole-tub counts (flat for days, then a step down) aren't read as zero use.
 * Austin passes its Order Assistant Avg/day instead: its counts have one-day miscounts
 * that the Order Assistant's outlier filter and per-day overrides already handle.
 */
function useOver(series: { date: string; qty: number }[] | undefined, flow: Flow, item: string): StoreUse {
  if (!series || series.length < 2) return { perDay: null, from: null, to: null };
  const last = series[series.length - 1];
  const windowStart = addDays(last.date, -USE_WINDOW_DAYS);
  const first = series.find((s) => s.date >= windowStart)!;
  const days = daysBetween(first.date, last.date);
  if (days <= 0) return { perDay: null, from: null, to: null };
  const used = first.qty + netFlow(flow, item, first.date, last.date) - last.qty;
  return { perDay: Math.max(0, used) / days, from: first.date, to: last.date };
}

function rises(
  series: Map<string, { date: string; qty: number }[]>,
  flow: Flow,
  store: PoolStore,
): RiseFlag[] {
  const out: RiseFlag[] = [];
  for (const [item, s] of series) {
    for (let i = 1; i < s.length; i++) {
      const expected = s[i - 1].qty + netFlow(flow, item, s[i - 1].date, s[i].date);
      const rise = s[i].qty - expected;
      if (rise >= 1) out.push({ store, date: s[i].date, item, rise: round1(rise) });
    }
  }
  return out;
}

export function texasPool(input: {
  closings: PoolClosing[];
  runs: PoolRun[];
  deliveries: PoolDelivery[];
  settings: PoolSettings;
  today: string;
  /** Austin's Order Assistant Avg/day per base; a base missing here falls back to drawdown. */
  austinAvgPerDay?: Record<string, number | null>;
}): TexasPool {
  const { closings, runs, deliveries, settings, today, austinAvgPerDay = {} } = input;
  const items = ACTIVE_BASES.filter((b) => deliveries.some((d) => d.item === b));
  const poolStart = deliveries.reduce<string | null>((m, d) => (m && m < d.date ? m : d.date), null);

  const houstonFlow: Flow = new Map();
  const austinFlow: Flow = new Map();
  for (const d of deliveries) addFlow(houstonFlow, d.date, d.item, d.austinTubs + d.houstonTubs);
  for (const r of runs) {
    addFlow(houstonFlow, r.date, r.item, -r.tubs);
    addFlow(austinFlow, r.date, r.item, r.tubs);
  }

  const houston = storeSeries(closings, "houston");
  const austin = storeSeries(closings, "palmetto");
  const latest = (s: Map<string, { date: string }[]>) =>
    [...s.values()].reduce<string | null>((m, v) => {
      const d = v[v.length - 1]?.date ?? null;
      return d && (!m || d > m) ? d : m;
    }, null);
  const houstonAsOf = latest(houston);
  const austinAsOf = latest(austin);

  const orderBys: string[] = [];
  const rows: PoolItemRow[] = items.map((item) => {
    const h = houston.get(item);
    const a = austin.get(item);
    const houstonOnHand = h?.[h.length - 1]?.qty ?? 0;
    const austinOnHand = a?.[a.length - 1]?.qty ?? 0;
    const onHand = houstonOnHand + austinOnHand;
    const hu = useOver(h, houstonFlow, item).perDay;
    const au = austinAvgPerDay[item] ?? useOver(a, austinFlow, item).perDay;
    const use = hu == null && au == null ? null : (hu ?? 0) + (au ?? 0);
    const daysOfCover = use && use > 0 ? onHand / use : null;
    const trigger = settings.triggerItems.includes(item);
    if (trigger && daysOfCover != null) {
      const asOf = [houstonAsOf, austinAsOf].filter(Boolean).sort().pop() ?? today;
      orderBys.push(addDays(asOf, Math.floor(daysOfCover - settings.reorderDays)));
    }

    let orderTubs = 0;
    let orderHouston = 0;
    let orderAustin = 0;
    const onHandAtArrival = use && use > 0 ? Math.max(0, onHand - settings.leadDays * use) : onHand;
    if (use && use > 0) {
      orderTubs = Math.max(0, Math.ceil(settings.targetDays * use - onHandAtArrival));
      orderAustin = Math.round((orderTubs * (au ?? 0)) / use);
      orderHouston = orderTubs - orderAustin;
    }

    const mine = deliveries.filter((d) => d.item === item);
    const invoicedHouston = mine.reduce((s, d) => s + d.houstonTubs, 0);
    const invoicedAustin = mine.reduce((s, d) => s + d.austinTubs, 0);
    const delivered = invoicedHouston + invoicedAustin;
    const price = mine.map((d) => d.unitPriceCents).filter((p): p is number => p != null).pop() ?? null;
    const fairHouston = use && use > 0 && hu != null ? round1((delivered * hu) / use) : null;
    const correctionTubs = fairHouston == null ? null : round1(fairHouston - invoicedHouston);
    const correctionCents =
      correctionTubs == null || price == null ? null : Math.round(correctionTubs * price);

    const ran = runs
      .filter((r) => r.item === item && poolStart != null && r.date >= poolStart)
      .reduce((s, r) => s + r.tubs, 0);
    const austinShareLeft = invoicedAustin - ran;

    return {
      item,
      houstonOnHand,
      austinOnHand,
      onHand,
      houstonUse: hu,
      austinUse: au,
      use,
      daysOfCover,
      trigger,
      onHandAtArrival,
      orderTubs,
      afterRestock: onHandAtArrival + orderTubs,
      daysAfter: use && use > 0 ? (onHandAtArrival + orderTubs) / use : null,
      orderHouston,
      orderAustin,
      delivered,
      invoicedHouston,
      invoicedAustin,
      fairHouston,
      correctionTubs,
      correctionCents,
      austinShareLeft,
      houstonShareLeft: round1(houstonOnHand - austinShareLeft),
    };
  });

  const inPool = (f: RiseFlag) => items.includes(f.item as (typeof items)[number]) && (!poolStart || f.date > poolStart);
  const orderBy = orderBys.sort()[0] ?? null;
  const flags = [...rises(houston, houstonFlow, "houston"), ...rises(austin, austinFlow, "palmetto")]
    .filter(inPool)
    .sort((x, y) => y.date.localeCompare(x.date) || x.item.localeCompare(y.item));

  return {
    items: rows,
    houstonAsOf,
    austinAsOf,
    orderBy,
    orderNow: orderBy != null && orderBy <= today,
    flags,
    correctionCents: rows.reduce((s, r) => s + (r.correctionCents ?? 0), 0),
  };
}

export interface RunRow {
  item: string;
  austinOnHand: number;
  austinUse: number | null;
  austinDaysLeft: number | null;
  /** Whole tubs to take from the Houston walk-in today. */
  run: number;
  austinDaysAfter: number | null;
  houstonOnHand: number;
}

export interface AustinRun {
  rows: RunRow[];
  capacity: number;
  austinOnHand: number;
  run: number;
}

/**
 * A Houston → Austin run today: fill Austin's freezer to capacity so every flavor ends
 * on the same days of cover (water-fill, like the Order Assistant's capacity cap), never
 * taking more whole tubs than Houston has.
 */
export function austinRunToday(items: PoolItemRow[], capacity: number): AustinRun {
  const austinOnHand = items.reduce((s, i) => s + i.austinOnHand, 0);
  const used = items.filter((i) => (i.austinUse ?? 0) > 0);
  const filled = (days: number) =>
    used.reduce((s, i) => s + Math.min(Math.max(0, days * i.austinUse! - i.austinOnHand), Math.floor(i.houstonOnHand)), 0);
  const room = Math.max(0, capacity - austinOnHand);
  let lo = 0;
  let hi = 3650;
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2;
    if (filled(mid) <= room) lo = mid;
    else hi = mid;
  }
  const rows = items.map((i) => {
    const u = i.austinUse ?? 0;
    const run = u > 0 ? Math.min(Math.floor(Math.max(0, lo * u - i.austinOnHand) + 1e-6), Math.floor(i.houstonOnHand)) : 0;
    return {
      item: i.item,
      austinOnHand: i.austinOnHand,
      austinUse: i.austinUse,
      austinDaysLeft: u > 0 ? i.austinOnHand / u : null,
      run,
      austinDaysAfter: u > 0 ? (i.austinOnHand + run) / u : null,
      houstonOnHand: i.houstonOnHand,
    };
  });
  return { rows, capacity, austinOnHand, run: rows.reduce((s, r) => s + r.run, 0) };
}
