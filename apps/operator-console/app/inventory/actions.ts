"use server";

import { revalidatePath } from "next/cache";
import { operatorEmail } from "@/lib/auth/identity";
import { currentStore } from "@/lib/config/current-store";
import {
  submitRestock,
  setConfig,
  replaceEstimatedRestockDate,
  moveRestockDate,
  removeRestockDate,
  setUsageDayOverride,
  clearUsageDayOverride,
  readUsageDayAuditRow,
  replaceOrderTubOverrides,
  setCurrentQtyOverride,
  clearCurrentQtyOverride,
  applyCurrentQtyOverrides,
  clearCurrentQtyOverrides,
  ensureRestockHorizon,
  recordPoolDelivery,
  setPoolSetting,
  setPoolDateStatus,
  setPoolPins,
  setPoolQty,
  type PoolDeliveryLine,
  type RestockAction,
  type UsageDayOverrideMode,
} from "@/lib/bq/writes";
import {
  orderRecoLastChange,
  orderRecoStatus,
  requestOrderRecoRefresh,
} from "@/lib/bhaga/orderReco";
import type { OrderRecoChange, OrderRecoStatus } from "@/lib/inventory/orderRecoStatus";
import { ACTIVE_BASES, type RestockRow } from "@/lib/restock/parse";
import { MAX_ORDERS_AHEAD, POOL_SETTING_KEYS, TEXAS_POOL, type PoolSettings } from "@/lib/inventory/texasPool";
import { okAck, failAck, type ActionAck } from "@/lib/actions/types";
import { FEATURES } from "@/lib/config/features";
import { CADENCE_WEEKDAYS, MAX_HORIZON } from "@/lib/inventory/restockHorizon";
import { actionDenied } from "@/lib/access/server";
import { poolDeliveries } from "@/lib/bq/queries";

const QUEUED = ["order-reco"];

export type OrderRecoQueuedMeta = {
  /** The refresh this write started. */
  runId: string;
};

/**
 * Every inventory input write ends here: one refresh for the whole edit. The
 * write has already committed, so a refresh that fails to start is not an
 * error for the operator — the banner shows the inputs as stale with Update now.
 */
async function finishOrderRecoWrite(
  trigger: string,
  by: string,
  message: string,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  revalidatePath("/inventory");
  try {
    const { runId } = await requestOrderRecoRefresh({ store: store, trigger, requestedBy: by });
    return okAck({ message: `${message} — recommendation updating…`, queued: QUEUED, data: { runId } });
  } catch (e) {
    console.error(`order_reco_submit_failed trigger=${trigger} by=${by} err=${e instanceof Error ? e.message : String(e)}`);
    return okAck({ message: `${message} — recommendation didn't start; press Update now above the table` });
  }
}

export async function submitRestockAction(
  deliveryDate: string,
  action: RestockAction,
  rows: RestockRow[],
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("submitRestockAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await submitRestock(store, deliveryDate, action, rows, by);
    return finishOrderRecoWrite(`restock-${action}`, by, "Restock saved");
  } catch (e) {
    return failAck(e);
  }
}

/** Console-only: move an Estimated schedule date and refresh dual-date reco. */
export async function replaceEstimatedRestockDateAction(
  fromDate: string,
  toDate: string,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("replaceEstimatedRestockDateAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await replaceEstimatedRestockDate(store, fromDate, toDate, by);
    return finishOrderRecoWrite("restock-replace-estimated", by, "Date replaced");
  } catch (e) {
    return failAck(e);
  }
}

/** Console-only: move schedule (+ Actuals / Manual pins) from → to. */
export async function moveRestockDateAction(
  fromDate: string,
  toDate: string,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("moveRestockDateAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await moveRestockDate(store, fromDate, toDate, by);
    return finishOrderRecoWrite("restock-move-date", by, "Date moved");
  } catch (e) {
    return failAck(e);
  }
}

/** Console-only: remove a registered delivery date entirely. */
export async function removeRestockDateAction(
  deliveryDate: string,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("removeRestockDateAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await removeRestockDate(store, deliveryDate, by);
    return finishOrderRecoWrite("restock-remove-date", by, "Date removed");
  } catch (e) {
    return failAck(e);
  }
}

export async function setCapacityAction(
  maxTubs: number,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("setCapacityAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await setConfig(store, "order_reco_max_tubs", String(maxTubs), by);
    return finishOrderRecoWrite("capacity", by, "Capacity saved");
  } catch (e) {
    return failAck(e);
  }
}

/** Delivery weekday (or "off") + how many upcoming dates to keep (Issue #416). */
export async function setRestockCadenceAction(
  weekday: string,
  horizon: number,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("setRestockCadenceAction");
  if (denied) return denied;
  if (!FEATURES.writeRestock) {
    return failAck(new Error("Restock writes are disabled"));
  }
  try {
    const day = weekday.trim().toLowerCase();
    if (day !== "off" && !CADENCE_WEEKDAYS.includes(day)) {
      throw new Error(`Unknown delivery weekday: ${weekday}`);
    }
    if (!Number.isInteger(horizon) || horizon < 1 || horizon > MAX_HORIZON) {
      throw new Error(`Upcoming dates must be 1–${MAX_HORIZON}`);
    }
    const by = await operatorEmail();
    await setConfig(store, "restock_delivery_weekday", day, by);
    await setConfig(store, "restock_horizon_dates", String(horizon), by);
    const added = await ensureRestockHorizon(store);
    const note = added.length ? ` · added ${added.join(", ")}` : "";
    return finishOrderRecoWrite("restock-cadence", by, `Delivery schedule saved${note}`);
  } catch (e) {
    return failAck(e);
  }
}

export async function setUsageDayOverrideAction(
  item: string,
  submittedDate: string,
  mode: UsageDayOverrideMode,
): Promise<ActionAck> {
  const store = await currentStore();
  const denied = await actionDenied("setUsageDayOverrideAction");
  if (denied) return denied;
  if (!FEATURES.writeInventoryDayOverrides) {
    return failAck(new Error("Usage day overrides are disabled"));
  }
  try {
    const by = await operatorEmail();
    await setUsageDayOverride(store, item, submittedDate, mode, by);
    await requestOrderRecoRefresh({ store: store, trigger: "usage-day", requestedBy: by });
    const preview = await readUsageDayAuditRow(store, item, submittedDate);
    revalidatePath("/inventory");
    return okAck({
      message: `Override ${mode} saved — recommendation updating…`,
      queued: QUEUED,
      data: preview,
    });
  } catch (e) {
    return failAck(e);
  }
}

export async function clearUsageDayOverrideAction(
  item: string,
  submittedDate: string,
): Promise<ActionAck> {
  const store = await currentStore();
  const denied = await actionDenied("clearUsageDayOverrideAction");
  if (denied) return denied;
  if (!FEATURES.writeInventoryDayOverrides) {
    return failAck(new Error("Usage day overrides are disabled"));
  }
  try {
    const by = await operatorEmail();
    await clearUsageDayOverride(store, item, submittedDate, by);
    await requestOrderRecoRefresh({ store: store, trigger: "usage-day", requestedBy: by });
    const preview = await readUsageDayAuditRow(store, item, submittedDate);
    revalidatePath("/inventory");
    return okAck({
      message: "Override cleared — recommendation updating…",
      queued: QUEUED,
      data: preview,
    });
  } catch (e) {
    return failAck(e);
  }
}

export type UsageDayOverrideDraft = {
  item: string;
  /** `rule` clears any sticky override. */
  mode: UsageDayOverrideMode | "rule";
};

/** Batch apply drafts for one date — single reco refresh (Issue #194 drawer). */
export async function applyUsageDayOverridesAction(
  submittedDate: string,
  changes: UsageDayOverrideDraft[],
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("applyUsageDayOverridesAction");
  if (denied) return denied;
  if (!changes.length) {
  if (!FEATURES.writeInventoryDayOverrides) {
    return failAck(new Error("Usage day overrides are disabled"));
  }
    return okAck({ message: "No changes." });
  }
  try {
    const by = await operatorEmail();
    for (const c of changes) {
      if (c.mode === "rule") {
        await clearUsageDayOverride(store, c.item, submittedDate, by);
      } else {
        await setUsageDayOverride(store, c.item, submittedDate, c.mode, by);
      }
    }
    return finishOrderRecoWrite("usage-day", by, `Saved ${changes.length} override(s)`);
  } catch (e) {
    return failAck(e);
  }
}

export async function applyOrderTubOverridesAction(
  deliveryDate: string,
  rows: { item: string; quantityTubs: number }[],
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("applyOrderTubOverridesAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await replaceOrderTubOverrides(store, deliveryDate, rows, by);
    return finishOrderRecoWrite("order-tub-pins", by, "Estimate pins saved");
  } catch (e) {
  if (!FEATURES.writeRestock) {
    return failAck(new Error("Order tub overrides are disabled"));
  }
    return failAck(e);
  }
}

/** Issue #240 — sticky Current Qty override. */
export async function setCurrentQtyOverrideAction(
  item: string,
  quantityUnits: number,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("setCurrentQtyOverrideAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await setCurrentQtyOverride(store, item, quantityUnits, by);
    return finishOrderRecoWrite("current-qty", by, "Current Qty saved");
  } catch (e) {
  if (!FEATURES.writeRestock) {
    return failAck(new Error("Current Qty overrides are disabled"));
  }
    return failAck(e);
  }
}

export async function clearCurrentQtyOverrideAction(
  item: string,
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("clearCurrentQtyOverrideAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await clearCurrentQtyOverride(store, item, by);
    return finishOrderRecoWrite("current-qty", by, "Current Qty reset");
  } catch (e) {
  if (!FEATURES.writeRestock) {
    return failAck(new Error("Current Qty overrides are disabled"));
  }
    return failAck(e);
  }
}

/** Batch Apply for Current Qty Sheet (all dirty bases). */
export async function applyCurrentQtyOverridesAction(
  rows: { item: string; quantityUnits: number }[],
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("applyCurrentQtyOverridesAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await applyCurrentQtyOverrides(store, rows, by);
    return finishOrderRecoWrite("current-qty", by, "Current Qty saved");
  } catch (e) {
  if (!FEATURES.writeRestock) {
    return failAck(new Error("Current Qty overrides are disabled"));
  }
    return failAck(e);
  }
}

/** Reset many bases to ClickUp closings. */
export async function clearCurrentQtyOverridesAction(
  items: string[],
): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("clearCurrentQtyOverridesAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    await clearCurrentQtyOverrides(store, items, by);
    return finishOrderRecoWrite("current-qty", by, "Current Qty reset");
  } catch (e) {
  if (!FEATURES.writeRestock) {
    return failAck(new Error("Current Qty overrides are disabled"));
  }
    return failAck(e);
  }
}

export type OrderRecoStatusPoll = {
  status: OrderRecoStatus;
  /** Per-date TOTAL tubs before/after the latest refresh (only when requested). */
  changes?: OrderRecoChange[];
};

/** Page-level poller for the refresh banner (OrderRecoStatusProvider). */
export async function orderRecoStatusAction(opts?: {
  withChanges?: boolean;
  awaitRunId?: string | null;
}): Promise<ActionAck<OrderRecoStatusPoll>> {
  const store = await currentStore();
  const denied = await actionDenied("orderRecoStatusAction");
  if (denied) return denied;
  try {
    const [status, changes] = await Promise.all([
      orderRecoStatus(store, opts?.awaitRunId),
      opts?.withChanges ? orderRecoLastChange(store) : Promise.resolve(undefined),
    ]);
    return okAck({ data: { status, changes } });
  } catch (e) {
    return failAck(e);
  }
}

/** Banner Retry after a failed refresh. */
export async function retryOrderRecoAction(): Promise<ActionAck<OrderRecoQueuedMeta>> {
  const store = await currentStore();
  const denied = await actionDenied("retryOrderRecoAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    const { runId } = await requestOrderRecoRefresh({ store: store, trigger: "retry", requestedBy: by });
    return okAck({ message: "Retrying recommendation refresh…", queued: QUEUED, data: { runId } });
  } catch (e) {
    return failAck(e);
  }
}

/** One HQ delivery to the Texas tub pool, all flavors at once (Issue #599). */
export async function recordPoolDeliveryAction(
  deliveryDate: string,
  lines: PoolDeliveryLine[],
  note: string,
): Promise<ActionAck> {
  const denied = await actionDenied("recordPoolDeliveryAction");
  if (denied) return denied;
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) throw new Error("Pick a delivery date.");
    for (const l of lines) {
      if (!(ACTIVE_BASES as readonly string[]).includes(l.item)) throw new Error(`Unknown flavor: ${l.item}`);
      if (![l.austinTubs, l.houstonTubs, l.unitPriceCents].every((n) => Number.isFinite(n) && n >= 0)) {
        throw new Error(`${l.item}: tubs and price must be 0 or more.`);
      }
    }
    if (lines.length === 0) throw new Error("Nothing to record.");
    const by = await operatorEmail();
    await recordPoolDelivery(TEXAS_POOL, deliveryDate, lines, note.trim(), by);
    revalidatePath("/inventory");
    return okAck({ message: "Delivery recorded." });
  } catch (e) {
    return failAck(e);
  }
}

/** Order trigger, lead time and target for the Texas tub pool — only the changed ones. */
export async function setPoolSettingsAction(changes: Partial<PoolSettings>): Promise<ActionAck> {
  const denied = await actionDenied("setPoolSettingsAction");
  if (denied) return denied;
  try {
    const limits: Record<keyof PoolSettings, number> = {
      everyWeeks: 26,
      leadDays: 90,
      safetyDays: 90,
      ordersAhead: MAX_ORDERS_AHEAD,
    };
    const writes: [string, string][] = [];
    for (const k of Object.keys(limits) as (keyof PoolSettings)[]) {
      const v = changes[k];
      if (v === undefined) continue;
      if (!Number.isFinite(v) || v <= 0 || v > limits[k]) throw new Error(`${k} must be between 1 and ${limits[k]}.`);
      if (k === "ordersAhead" && !Number.isInteger(v)) throw new Error("Deliveries ahead must be a whole number.");
      writes.push([POOL_SETTING_KEYS[k], String(v)]);
    }
    const by = await operatorEmail();
    for (const [key, value] of writes) await setPoolSetting(TEXAS_POOL, key, value, by);
    revalidatePath("/inventory");
    return okAck({ message: "Saved." });
  } catch (e) {
    return failAck(e);
  }
}

const POOL_DATE = /^\d{4}-\d{2}-\d{2}$/;

function poolDate(d: string, label = "Pick a delivery date."): string {
  if (!POOL_DATE.test(d)) throw new Error(label);
  return d;
}

function poolItem(item: string): string {
  if (!(ACTIVE_BASES as readonly string[]).includes(item)) throw new Error(`Unknown flavor: ${item}`);
  return item;
}

/** Zero rows hide a recorded date's lines: poolDeliveries keeps only tubs > 0. */
function zeroed(rows: { item: string }[]): PoolDeliveryLine[] {
  return rows.map((r) => ({ item: r.item, austinTubs: 0, houstonTubs: 0, unitPriceCents: 0 }));
}

/** Restock → Register date only: an HQ delivery expected on this date, tubs estimated. */
export async function registerPoolDateAction(date: string): Promise<ActionAck> {
  const denied = await actionDenied("registerPoolDateAction");
  if (denied) return denied;
  try {
    await setPoolDateStatus(TEXAS_POOL, [poolDate(date)], "planned", await operatorEmail());
    revalidatePath("/inventory");
    return okAck({ message: "Date registered." });
  } catch (e) {
    return failAck(e);
  }
}

/** Restock → Move date: planned dates move as they are; recorded deliveries move with their lines. */
export async function movePoolDateAction(from: string, to: string): Promise<ActionAck> {
  const denied = await actionDenied("movePoolDateAction");
  if (denied) return denied;
  try {
    poolDate(from, "Pick the current date.");
    poolDate(to, "Pick the new delivery date.");
    if (from === to) throw new Error("The new date is the same.");
    const by = await operatorEmail();
    const lines = (await poolDeliveries(TEXAS_POOL)).filter((d) => d.delivery_date === from);
    if (lines.length) {
      await recordPoolDelivery(
        TEXAS_POOL,
        to,
        lines.map((l) => ({
          item: l.item,
          austinTubs: Number(l.austin_tubs),
          houstonTubs: Number(l.houston_tubs),
          unitPriceCents: Number(l.unit_price_cents ?? 0),
        })),
        lines[0].note ?? "",
        by,
      );
      await recordPoolDelivery(TEXAS_POOL, from, zeroed(lines), "", by);
    }
    await setPoolDateStatus(TEXAS_POOL, [from], "removed", by);
    if (!lines.length) await setPoolDateStatus(TEXAS_POOL, [to], "planned", by);
    revalidatePath("/inventory");
    return okAck({ message: "Moved." });
  } catch (e) {
    return failAck(e);
  }
}

/** Restock → Remove date: drops the date and any recorded lines for it. */
export async function removePoolDateAction(date: string): Promise<ActionAck> {
  const denied = await actionDenied("removePoolDateAction");
  if (denied) return denied;
  try {
    poolDate(date);
    const by = await operatorEmail();
    const lines = (await poolDeliveries(TEXAS_POOL)).filter((d) => d.delivery_date === date);
    if (lines.length) await recordPoolDelivery(TEXAS_POOL, date, zeroed(lines), "", by);
    await setPoolDateStatus(TEXAS_POOL, [date], "removed", by);
    revalidatePath("/inventory");
    return okAck({ message: "Removed." });
  } catch (e) {
    return failAck(e);
  }
}

/** Restock → Reset to estimated: clears recorded lines and pins; the date stays on the schedule. */
export async function resetPoolDateAction(date: string): Promise<ActionAck> {
  const denied = await actionDenied("resetPoolDateAction");
  if (denied) return denied;
  try {
    poolDate(date);
    const by = await operatorEmail();
    const lines = (await poolDeliveries(TEXAS_POOL)).filter((d) => d.delivery_date === date);
    if (lines.length) await recordPoolDelivery(TEXAS_POOL, date, zeroed(lines), "", by);
    await setPoolPins(TEXAS_POOL, date, ACTIVE_BASES.map((item) => ({ item, tubs: null })), by);
    await setPoolDateStatus(TEXAS_POOL, [date], "planned", by);
    revalidatePath("/inventory");
    return okAck({ message: "Reset to estimated." });
  } catch (e) {
    return failAck(e);
  }
}

/** Order tubs on an estimated HQ delivery: Manual rows are pinned, Estimated rows are cleared. */
export async function setPoolPinsAction(
  date: string,
  rows: { item: string; tubs: number | null }[],
): Promise<ActionAck> {
  const denied = await actionDenied("setPoolPinsAction");
  if (denied) return denied;
  try {
    poolDate(date);
    for (const r of rows) {
      poolItem(r.item);
      if (r.tubs != null && !(Number.isInteger(r.tubs) && r.tubs >= 0)) {
        throw new Error(`${r.item}: enter a whole number of tubs.`);
      }
    }
    await setPoolPins(TEXAS_POOL, date, rows, await operatorEmail());
    revalidatePath("/inventory");
    return okAck({ message: "Pins saved." });
  } catch (e) {
    return failAck(e);
  }
}

/** Current Qty for the pool (Houston + Austin), until the next closing; null resets a base. */
export async function setPoolQtyAction(rows: { item: string; qty: number | null }[]): Promise<ActionAck> {
  const denied = await actionDenied("setPoolQtyAction");
  if (denied) return denied;
  try {
    for (const r of rows) {
      poolItem(r.item);
      if (r.qty != null && !(Number.isFinite(r.qty) && r.qty >= 0)) {
        throw new Error(`${r.item}: enter 0 or more.`);
      }
    }
    await setPoolQty(TEXAS_POOL, rows, await operatorEmail());
    revalidatePath("/inventory");
    return okAck({ message: "Current Qty saved." });
  } catch (e) {
    return failAck(e);
  }
}
