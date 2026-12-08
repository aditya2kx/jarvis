import { ACTIVE_BASES } from "@/lib/restock/parse";
import type { OrderRecoSlotLongRow } from "@/lib/inventory/orderRecoPivot";

/**
 * Texas frozen-tub pool (Issue #599). HQ ships frozen tubs for both stores to the
 * Houston walk-in; Houston → Austin runs (Austin's restock actuals) move Austin's
 * share. Houston's closing count therefore includes tubs Austin has paid for and
 * not yet collected, so the pool is planned as one stock: Houston + Austin Current
 * Qty, drawn down by both stores' Avg/day — the same figures as each store's order
 * table (Houston's Avg/day is already net of the runs, migration 104).
 */

export const TEXAS_POOL = "texas";

/** Per-tub weight, as in sp_refresh_order_reco (migration 081). */
export function tubWeightLbs(item: string): number {
  return item === "Açaí" ? 18 : 20;
}

/** TOTAL weight adds a 50 lb pallet per 40 tubs, as in sp_refresh_order_reco. */
function totalWeightLbs(tubs: number, weight: number): number {
  return weight + 50 * Math.ceil(tubs / 40);
}

export interface StoreStock {
  item: string;
  qty: number;
  avgPerDay: number | null;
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
  /** HQ delivers every this many weeks, counted from the last recorded delivery. */
  everyWeeks: number;
  /** Days from placing an HQ order to it landing in the walk-in. */
  leadDays: number;
  /** Cover each delivery leaves beyond the next one. */
  safetyDays: number;
  /** Upcoming HQ deliveries planned. */
  ordersAhead: number;
}

export const POOL_SETTING_KEYS = {
  everyWeeks: "hq_every_weeks",
  leadDays: "hq_lead_days",
  safetyDays: "hq_safety_days",
  ordersAhead: "hq_orders_ahead",
} as const;

export const DEFAULT_POOL_SETTINGS: PoolSettings = {
  everyWeeks: 4,
  leadDays: 20,
  safetyDays: 14,
  ordersAhead: 2,
};

export const MAX_ORDERS_AHEAD = 4;

export function poolSettings(rows: { key: string; value: string }[]): PoolSettings {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: keyof PoolSettings) => {
    const n = Number(byKey.get(POOL_SETTING_KEYS[key]));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_POOL_SETTINGS[key];
  };
  return {
    everyWeeks: num("everyWeeks"),
    leadDays: num("leadDays"),
    safetyDays: num("safetyDays"),
    ordersAhead: Math.min(MAX_ORDERS_AHEAD, Math.round(num("ordersAhead"))),
  };
}

export interface PoolItemRow {
  item: string;
  houstonOnHand: number;
  austinOnHand: number;
  onHand: number;
  houstonUse: number | null;
  austinUse: number | null;
  use: number | null;
  daysLeft: number | null;
  /** Next HQ delivery's order, split by each store's share of use. */
  nextHouston: number;
  nextAustin: number;
  delivered: number;
  invoicedHouston: number;
  invoicedAustin: number;
  /** Houston's share of what was delivered, by Avg/day. */
  fairHouston: number | null;
  /** fairHouston − invoicedHouston: tubs Houston should pay Austin for (negative: the reverse). */
  correctionTubs: number | null;
  correctionCents: number | null;
  /** Austin's paid-for tubs still in the Houston walk-in. */
  austinShareLeft: number;
}

export interface HqSlot {
  date: string;
  /** Last day to place the order with HQ. */
  orderBy: string;
  /** A delivery recorded for this date: its tubs are the order. */
  recorded: boolean;
  /** Registered by hand (Restock → Register date) rather than from the cadence. */
  registered: boolean;
}

/** Operator edits on top of the cadence: registered / removed dates, pinned tubs, Current Qty override. */
export interface PoolPlan {
  registered: string[];
  removed: string[];
  /** date → item → pinned Order tubs. */
  pins: Record<string, Record<string, number>>;
  /** item → pool Current Qty override. */
  qty: Record<string, number>;
}

export const NO_PLAN: PoolPlan = { registered: [], removed: [], pins: {}, qty: {} };

export interface TexasPool {
  items: PoolItemRow[];
  slots: HqSlot[];
  /** Order-table rows for the HQ deliveries, in the store order table's long format. */
  slotRows: OrderRecoSlotLongRow[];
  orderNow: boolean;
  correctionCents: number;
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
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Upcoming HQ delivery dates: recorded and registered ones from today on, then every
 * `everyWeeks` from the last known one — never sooner than an order placed today can
 * land, and never a removed date.
 */
export function hqSchedule(
  deliveryDates: string[],
  settings: PoolSettings,
  today: string,
  plan: PoolPlan = NO_PLAN,
): HqSlot[] {
  const step = Math.max(1, Math.round(settings.everyWeeks * 7));
  const removed = new Set(plan.removed);
  const recorded = new Set(deliveryDates.filter((d) => d >= today));
  const registered = new Set(plan.registered.filter((d) => d >= today && !recorded.has(d) && !removed.has(d)));
  const fixed = [...new Set([...recorded, ...registered])].sort();
  const last = [...deliveryDates, ...plan.registered].sort().pop() ?? today;
  const earliest = addDays(today, settings.leadDays);
  const dates = [...fixed];
  let next = addDays(last, step);
  while (next < earliest) next = addDays(next, step);
  while (dates.length < settings.ordersAhead) {
    if (!removed.has(next) && !dates.includes(next)) dates.push(next);
    next = addDays(next, step);
  }
  return dates
    .sort()
    .map((date) => ({
      date,
      orderBy: addDays(date, -settings.leadDays),
      recorded: recorded.has(date),
      registered: registered.has(date),
    }));
}

export function texasPool(input: {
  houston: StoreStock[];
  austin: StoreStock[];
  runs: PoolRun[];
  deliveries: PoolDelivery[];
  settings: PoolSettings;
  today: string;
  plan?: PoolPlan;
}): TexasPool {
  const { houston, austin, runs, deliveries, settings, today, plan = NO_PLAN } = input;
  const items = ACTIVE_BASES.filter((b) => deliveries.some((d) => d.item === b));
  const poolStart = deliveries.reduce<string | null>((m, d) => (m && m < d.date ? m : d.date), null);
  const stock = (rows: StoreStock[], item: string) => rows.find((r) => r.item === item);

  const rows: PoolItemRow[] = items.map((item) => {
    const h = stock(houston, item);
    const a = stock(austin, item);
    const houstonOnHand = h?.qty ?? 0;
    const austinOnHand = a?.qty ?? 0;
    const onHand = plan.qty[item] ?? houstonOnHand + austinOnHand;
    const hu = h?.avgPerDay ?? null;
    const au = a?.avgPerDay ?? null;
    const use = hu == null && au == null ? null : (hu ?? 0) + (au ?? 0);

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

    return {
      item,
      houstonOnHand,
      austinOnHand,
      onHand,
      houstonUse: hu,
      austinUse: au,
      use,
      daysLeft: use && use > 0 ? onHand / use : null,
      nextHouston: 0,
      nextAustin: 0,
      delivered,
      invoicedHouston,
      invoicedAustin,
      fairHouston,
      correctionTubs,
      correctionCents,
      austinShareLeft: invoicedAustin - ran,
    };
  });

  const slots = hqSchedule(
    deliveries.map((d) => d.date),
    settings,
    today,
    plan,
  );
  const step = Math.max(1, Math.round(settings.everyWeeks * 7));
  const slotRows: OrderRecoSlotLongRow[] = [];
  const prevAfter = new Map<string, number>();
  slots.forEach((slot, i) => {
    const since = i === 0 ? today : slots[i - 1].date;
    const coverDays = (i + 1 < slots.length ? daysBetween(slot.date, slots[i + 1].date) : step) + settings.safetyDays;
    const recordedTubs = (item: string) =>
      deliveries
        .filter((d) => d.date === slot.date && d.item === item)
        .reduce((s, d) => s + d.austinTubs + d.houstonTubs, 0);
    const out = rows.map((r) => {
      const use = r.use ?? 0;
      const start = i === 0 ? r.onHand : prevAfter.get(r.item) ?? 0;
      const onHand = round2(Math.max(0, start - daysBetween(since, slot.date) * use));
      const pin = plan.pins[slot.date]?.[r.item];
      const orderTubs = slot.recorded
        ? recordedTubs(r.item)
        : pin != null
          ? pin
          : use > 0
            ? Math.max(0, Math.ceil(coverDays * use - onHand))
            : 0;
      const after = round2(onHand + orderTubs);
      prevAfter.set(r.item, after);
      if (i === 0 && use > 0) {
        r.nextAustin = Math.round((orderTubs * (r.austinUse ?? 0)) / use);
        r.nextHouston = orderTubs - r.nextAustin;
      }
      return {
        Item: r.item,
        Slot: i + 1,
        delivery_date: slot.date,
        "Current Qty": round2(r.onHand),
        "Avg per day": round2(use),
        "Days left": r.daysLeft == null ? null : round1(r.daysLeft),
        "On Hand at Restock": onHand,
        "Order Tubs": orderTubs,
        "Order Weight lbs": orderTubs * tubWeightLbs(r.item),
        "After Restock": after,
        "Days Left After Restock": use > 0 ? round1(after / use) : null,
        Source: slot.recorded
          ? ("Actuals" as const)
          : pin != null
            ? ("Manual" as const)
            : ("Estimated" as const),
        _ord: 0,
      };
    });
    slotRows.push(...out, totalRow(out, slot.date, i + 1, slot.recorded));
  });

  return {
    items: rows,
    slots,
    slotRows,
    orderNow: slots[0] != null && !slots[0].recorded && slots[0].orderBy <= today,
    correctionCents: rows.reduce((s, r) => s + (r.correctionCents ?? 0), 0),
  };
}

function totalRow(
  rows: OrderRecoSlotLongRow[],
  date: string,
  slot: number,
  recorded: boolean,
): OrderRecoSlotLongRow {
  const sum = (k: keyof OrderRecoSlotLongRow) => rows.reduce((s, r) => s + Number(r[k] ?? 0), 0);
  const qty = sum("Current Qty");
  const use = sum("Avg per day");
  const tubs = sum("Order Tubs");
  const after = sum("After Restock");
  return {
    Item: "TOTAL",
    Slot: slot,
    delivery_date: date,
    "Current Qty": round2(qty),
    "Avg per day": round2(use),
    "Days left": use > 0 ? round1(qty / use) : null,
    "On Hand at Restock": round2(sum("On Hand at Restock")),
    "Order Tubs": tubs,
    "Order Weight lbs": totalWeightLbs(tubs, sum("Order Weight lbs")),
    "After Restock": round2(after),
    "Days Left After Restock": use > 0 ? round1(after / use) : null,
    Source: recorded ? "Actuals" : "Estimated",
    _ord: 1,
  };
}

export interface AustinRun {
  date: string;
  capacity: number;
  /** Order-table rows for the run, in the store order table's long format. */
  slotRows: OrderRecoSlotLongRow[];
  run: number;
}

/**
 * A Houston → Austin run today: fill Austin's freezer to capacity so every base ends
 * on the same days of cover (water-fill, like the Order Assistant's capacity cap), never
 * taking more whole tubs than Houston has.
 */
export function austinRunToday(items: PoolItemRow[], capacity: number, today: string): AustinRun {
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
  const rows: OrderRecoSlotLongRow[] = items.map((i) => {
    const u = i.austinUse ?? 0;
    const run = u > 0 ? Math.min(Math.floor(Math.max(0, lo * u - i.austinOnHand) + 1e-6), Math.floor(i.houstonOnHand)) : 0;
    const after = round2(i.austinOnHand + run);
    return {
      Item: i.item,
      Slot: 1,
      delivery_date: today,
      "Current Qty": round2(i.austinOnHand),
      "Avg per day": round2(u),
      "Days left": u > 0 ? round1(i.austinOnHand / u) : null,
      "On Hand at Restock": round2(i.austinOnHand),
      "Order Tubs": run,
      "Order Weight lbs": run * tubWeightLbs(i.item),
      "After Restock": after,
      "Days Left After Restock": u > 0 ? round1(after / u) : null,
      Source: "Estimated" as const,
      _ord: 0,
    };
  });
  const total = totalRow(rows, today, 1, false);
  return { date: today, capacity, slotRows: [...rows, total], run: Number(total["Order Tubs"]) };
}
