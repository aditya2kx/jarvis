import { ACTIVE_BASES } from "@/lib/restock/parse";
import type { OrderRecoSlotLongRow } from "@/lib/inventory/orderRecoPivot";
import { waterFillDate } from "@/lib/inventory/waterFill";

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

export interface PoolDelivery {
  date: string;
  item: string;
  austinTubs: number;
  houstonTubs: number;
  unitPriceCents: number | null;
}

export interface PoolSettings {
  /** Weeks of use each estimated HQ delivery orders, on top of safety days. */
  coverWeeks: number;
  /** Days from placing an HQ order to it landing in the walk-in. */
  leadDays: number;
  /** The next HQ delivery lands before any key flavor drops below this many days of cover. */
  safetyDays: number;
  /** Upcoming HQ deliveries planned. */
  ordersAhead: number;
}

export const POOL_SETTING_KEYS = {
  coverWeeks: "hq_cover_weeks",
  leadDays: "hq_lead_days",
  safetyDays: "hq_safety_days",
  ordersAhead: "hq_orders_ahead",
} as const;

export const DEFAULT_POOL_SETTINGS: PoolSettings = {
  coverWeeks: 4,
  leadDays: 20,
  safetyDays: 14,
  ordersAhead: 2,
};

export const MAX_ORDERS_AHEAD = 4;

/** Houston walk-in tubs when Houston's capacity is unset. */
export const DEFAULT_WALK_IN_TUBS = 360;

export function poolSettings(rows: { key: string; value: string }[]): PoolSettings {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: keyof PoolSettings) => {
    const n = Number(byKey.get(POOL_SETTING_KEYS[key]));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_POOL_SETTINGS[key];
  };
  return {
    coverWeeks: num("coverWeeks"),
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
}

export interface HqSlot {
  date: string;
  /** Last day to place the order with HQ. */
  orderBy: string;
  /** A delivery recorded for this date: its tubs are the order. */
  recorded: boolean;
  /** Registered by hand (Restock → Register date) rather than from the cover rule. */
  registered: boolean;
  /** For an estimated date: the key flavor that reaches safety days first. */
  driver: string | null;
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
  /** Bases whose Avg/day make up the top 80% of the pool's use; they set the HQ dates. */
  keyItems: string[];
  slots: HqSlot[];
  /** Order-table rows for the HQ deliveries, in the store order table's long format. */
  slotRows: OrderRecoSlotLongRow[];
  walkInMaxTubs: number;
  /** HQ deliveries whose estimate was trimmed to fit the walk-in. */
  cappedDates: string[];
  orderNow: boolean;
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

/** Share of the pool's daily use the key flavors make up. */
export const KEY_USE_SHARE = 0.8;

/** Bases by Avg/day, highest first, until they make up `KEY_USE_SHARE` of total use. */
export function keyItems(rows: { item: string; use: number | null }[]): string[] {
  const used = rows.filter((r) => (r.use ?? 0) > 0).sort((a, b) => b.use! - a.use!);
  const total = used.reduce((s, r) => s + r.use!, 0);
  const out: string[] = [];
  let sum = 0;
  for (const r of used) {
    if (sum >= KEY_USE_SHARE * total - 1e-9) break;
    out.push(r.item);
    sum += r.use!;
  }
  return out;
}

export function texasPool(input: {
  houston: StoreStock[];
  austin: StoreStock[];
  deliveries: PoolDelivery[];
  settings: PoolSettings;
  today: string;
  plan?: PoolPlan;
  /** Plan deliveries through this date instead of `ordersAhead` (cash flow forecast). */
  until?: string;
  /** Houston's capacity (its order_reco_max_tubs): HQ estimates are trimmed to fit. */
  walkInMaxTubs?: number;
}): TexasPool {
  const { houston, austin, deliveries, settings, today, until, plan = NO_PLAN, walkInMaxTubs = DEFAULT_WALK_IN_TUBS } = input;
  const items = ACTIVE_BASES.filter((b) => deliveries.some((d) => d.item === b));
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

    return {
      item,
      houstonOnHand,
      austinOnHand,
      onHand,
      houstonUse: hu,
      austinUse: au,
      use,
      daysLeft: use && use > 0 ? onHand / use : null,
    };
  });

  const key = keyItems(rows);
  const keyRows = rows.filter((r) => key.includes(r.item));
  const coverDays = Math.max(1, Math.round(settings.coverWeeks * 7));
  const removed = new Set(plan.removed);
  const recorded = new Set(deliveries.map((d) => d.date).filter((d) => d >= today));
  const registered = new Set(plan.registered.filter((d) => d >= today && !recorded.has(d) && !removed.has(d)));
  const fixed = [...new Set([...recorded, ...registered])].sort();
  const earliest = addDays(today, settings.leadDays);
  const recordedTubs = (date: string, item: string) =>
    deliveries
      .filter((d) => d.date === date && d.item === item)
      .reduce((s, d) => s + d.austinTubs + d.houstonTubs, 0);

  const slots: HqSlot[] = [];
  const slotRows: OrderRecoSlotLongRow[] = [];
  const cappedDates: string[] = [];
  const austinFreezer = rows.reduce((a, r) => a + r.austinOnHand, 0);
  const capacity = walkInMaxTubs + austinFreezer;
  let level = rows.map((r) => r.onHand);
  let at = today;
  const more = () => (until ? true : slots.length < settings.ordersAhead || fixed.some((d) => d > at));
  for (let guard = 0; guard < 60 && more(); guard++) {
    // The next estimated date: the first day a key flavor drops to safety days of cover.
    let driver: string | null = null;
    let cover = Infinity;
    keyRows.forEach((r) => {
      const k = rows.indexOf(r);
      const days = level[k] / r.use! - settings.safetyDays;
      if (days < cover) {
        cover = days;
        driver = r.item;
      }
    });
    let next = addDays(at, Number.isFinite(cover) ? Math.max(1, Math.floor(cover)) : coverDays);
    if (slots.length && next <= at) next = addDays(at, 1);
    if (next < earliest) next = earliest;
    while (removed.has(next)) next = addDays(next, 1);
    // A recorded or registered date is the operator's call: nothing is estimated before it.
    const nextFixed = fixed.find((d) => d > at || (!slots.length && d >= at));
    const isFixed = nextFixed != null;
    const date = isFixed ? nextFixed! : next;
    if (until && date > until) break;
    const slot: HqSlot = {
      date,
      orderBy: addDays(date, -settings.leadDays),
      recorded: recorded.has(date),
      registered: registered.has(date),
      driver: isFixed ? null : driver,
    };
    const i = slots.length;
    slots.push(slot);

    const onHandAt = rows.map((r, k) => round2(Math.max(0, level[k] - daysBetween(at, date) * (r.use ?? 0))));
    const following = fixed.find((d) => d > date);
    const span = Math.min(coverDays, following ? daysBetween(date, following) : Infinity) + settings.safetyDays;
    const pins = plan.pins[date] ?? {};
    const orders = rows.map((r, k) => {
      const use = r.use ?? 0;
      if (slot.recorded) return recordedTubs(date, r.item);
      if (pins[r.item] != null) return pins[r.item];
      return use > 0 ? Math.max(0, Math.ceil(span * use - onHandAt[k])) : 0;
    });
    // Austin's tubs sit in Austin's freezer (runs keep it topped up), so the walk-in
    // holds the rest of the pool; an estimate that would overfill it is water-filled
    // into the room left, like Austin's capacity cap.
    const capped =
      !slot.recorded &&
      onHandAt.reduce((a, n) => a + n, 0) + orders.reduce((a, n) => a + n, 0) > capacity;
    if (capped) {
      const fill = waterFillDate(
        rows.map((r, k) => ({ item: r.item, onHand: onHandAt[k], avgPerDay: r.use ?? 0 })),
        capacity,
        pins,
      );
      rows.forEach((r, k) => {
        orders[k] = Math.min(orders[k], fill[r.item] ?? 0);
      });
      cappedDates.push(date);
    }
    const out = rows.map((r, k) => {
      const use = r.use ?? 0;
      const onHand = onHandAt[k];
      const pin = pins[r.item];
      const orderTubs = orders[k];
      const after = round2(onHand + orderTubs);
      return {
        Item: r.item,
        Slot: i + 1,
        delivery_date: date,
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
    slotRows.push(...out, totalRow(out, date, i + 1, slot.recorded));
    level = out.map((r) => Number(r["After Restock"]));
    at = date;
  }

  return {
    items: rows,
    keyItems: key,
    slots,
    slotRows,
    walkInMaxTubs,
    cappedDates,
    orderNow: slots[0] != null && !slots[0].recorded && slots[0].orderBy <= today,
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
