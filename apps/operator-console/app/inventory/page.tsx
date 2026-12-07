import {
  currentQtyOverrideItems,
  estimatedScheduleDates,
  inventoryStockLevels,
  nextDates,
  orderRecoSlots,
  restockActuals,
  scheduledRestockDates,
  storeConfig,
  usageDayAudit,
  type UsageDayAuditRow,
} from "@/lib/bq/queries";
import { ensureOrderRecoFresh } from "@/lib/bhaga/orderReco";
import { ensureRestockHorizon } from "@/lib/bq/writes";
import { operatorEmail } from "@/lib/auth/identity";
import { currentScope, currentStore } from "@/lib/config/current-store";
import { FEATURES } from "@/lib/config/features";
import { storeDisplayName } from "@/lib/config/stores";
import {
  normalizeDeliveryDate,
  pivotOrderRecoSlots,
  rowsForPaintGeneration,
  selectPaintGeneration,
  stockOnlyRows,
  type OrderRecoPivotedRow,
} from "@/lib/inventory/orderRecoPivot";
import {
  pivotRestockActuals,
  restockActualsColumns,
  type RestockActualsPivotedRow,
} from "@/lib/inventory/restockActuals";
import { RANGE_PRESETS, wantsCustom } from "@/lib/filters/range";
import { resolvePageRange } from "@/lib/filters/period";
import { ACTIVE_BASES, type RestockRow } from "@/lib/restock/parse";
import { InfoNote } from "@/components/shell/InfoNote";
import { formatDate } from "@/lib/format";
import { PageHeader } from "@/components/shell/PageHeader";
import { RestockImportDrawer } from "@/components/drawers/RestockImportDrawer";
import { CapacityEdit } from "@/components/drawers/CapacityEdit";
import { ManageAccess } from "@/components/access/ManageAccess";
import { pageDenied, sectionAccess } from "@/components/access/guards";
import { DeliveryCadenceEdit } from "@/components/drawers/DeliveryCadenceEdit";
import { parseHorizon } from "@/lib/inventory/restockHorizon";
import { UsageDayAuditTable } from "@/components/inventory/UsageDayAuditTable";
import { OrderRecoTable } from "@/components/inventory/OrderRecoTable";
import { OrderedTubsActualsTable } from "@/components/inventory/OrderedTubsActualsTable";
import {
  OrderRecoStatusBanner,
  OrderRecoStatusProvider,
} from "@/components/inventory/OrderRecoStatus";
import type { OrderRecoStatus } from "@/lib/inventory/orderRecoStatus";
import { FilterSelect } from "@/components/filters/FilterSelect";
import { TexasPoolSection } from "@/components/inventory/TexasPoolSection";
import { PoolDeliveryDrawer } from "@/components/inventory/PoolDeliveryDrawer";
import { PoolSettingsSheet } from "@/components/inventory/PoolSettingsSheet";
import { loadTexasPool } from "@/lib/inventory/texasPoolData";
import { DateRangePicker } from "@/components/filters/DateRangePicker";

function buildEstimateByDate(
  slotRows: { Item: string; delivery_date: string; "Order Tubs": number | null }[],
): Record<string, RestockRow[]> {
  const byDate = new Map<string, Map<string, number>>();
  for (const r of slotRows) {
    if (r.Item === "TOTAL" || r.Item === "Blade") continue;
    const d = normalizeDeliveryDate(r.delivery_date);
    if (!d) continue;
    if (!byDate.has(d)) byDate.set(d, new Map());
    byDate.get(d)!.set(r.Item, Number(r["Order Tubs"] ?? 0));
  }
  const out: Record<string, RestockRow[]> = {};
  for (const [d, items] of byDate) {
    out[d] = ACTIVE_BASES.map((item) => ({
      item,
      quantityTubs: items.has(item) ? Number(items.get(item)) : 0,
    }));
  }
  return out;
}

export const dynamic = "force-dynamic";

export default async function InventoryPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string }>;
}) {
  const store = await currentStore();
  const denied = await pageDenied("inventory");
  if (denied) return denied;
  const can = await sectionAccess("inventory");
  if ((await currentScope()) === "texas") return <TexasInventory canPool={can("texas-pool")} />;
  const sp = await searchParams;
  const win = await resolvePageRange(sp.range, sp.from, sp.to);
  const showCustomPicker = wantsCustom(sp.range) || win.preset === "custom";
  const dateParams: Record<string, string> =
    win.preset === "custom" ? { from: win.start, to: win.end } : {};

  let rows: OrderRecoPivotedRow[] = [];
  let auditRows: UsageDayAuditRow[] = [];
  let actualsRows: RestockActualsPivotedRow[] = [];
  let dates: string[] = [];
  let liveDates: string[] = [];
  let estimatedDates: string[] = [];
  let scheduledDates: { delivery_date: string; has_actuals: boolean }[] = [];
  let estimateByDate: Record<string, RestockRow[]> = {};
  let maxTubs: number | undefined;
  let manualQtyItems: string[] = [];
  let cadenceWeekday: string | null = null;
  let cadenceHorizon: number | null = null;
  let error: string | undefined;
  let recoStatus: OrderRecoStatus | null = null;
  /** Showing stock/burn only, because no delivery date is registered. */
  let stockOnly = false;
  try {
    // Inputs changed since the painted generation (new day, nightly closings,
    // a refresh that never started): start one; the banner follows it. The
    // table still renders when status is unavailable.
    try {
      const by = await operatorEmail().catch(() => "page-open");
      // Top up Friday (configured weekday) dates before nextDates() reads the view.
      let horizonAdded: string[] = [];
      if (FEATURES.writeRestock) {
        try {
          horizonAdded = await ensureRestockHorizon(store);
        } catch (e) {
          console.error(`restock_horizon_ensure_failed store=${store}: ${String(e)}`);
        }
      }
      recoStatus = (
        await ensureOrderRecoFresh(store, by, { pageEdited: horizonAdded.length > 0 })
      ).status;
    } catch (e) {
      console.error(`order_reco_status_unavailable store=${store}: ${String(e)}`);
    }
    const [slotRows, nd, config, estimated, scheduled, audit, actuals, manualQty] =
      await Promise.all([
        orderRecoSlots(),
        nextDates(),
        storeConfig(store),
        estimatedScheduleDates(store),
        scheduledRestockDates(store),
        usageDayAudit(store),
        restockActuals(store, win),
        // The badge is a hint; a failed read must not blank the order table.
        currentQtyOverrideItems(store).catch((e) => {
          console.error(`current_qty_override_items_failed store=${store}: ${String(e)}`);
          return [] as string[];
        }),
      ]);
    manualQtyItems = manualQty;
    actualsRows = pivotRestockActuals(actuals);
    liveDates = nd.map((d) => normalizeDeliveryDate(d.delivery_date)).filter(Boolean);
    const paint = selectPaintGeneration(liveDates, slotRows);
    dates = paint.readyDates;
    const paintRows = rowsForPaintGeneration(slotRows, paint);
    rows = pivotOrderRecoSlots(dates, paintRows);
    auditRows = audit;
    estimatedDates = estimated.map((d) => normalizeDeliveryDate(d.delivery_date)).filter(Boolean);
    scheduledDates = scheduled.map((d) => ({
      delivery_date: normalizeDeliveryDate(d.delivery_date),
      has_actuals: Boolean(d.has_actuals),
    }));
    // No delivery date on the books: the ordering columns are undefined, but
    // stock and burn rate are not. Fall back to them rather than rendering an
    // empty table — a blank page looks like "nothing to do" at exactly the
    // moment a base may be days from running out.
    if (dates.length === 0) {
      rows = stockOnlyRows(await inventoryStockLevels(store));
      stockOnly = rows.length > 0;
    }
    estimateByDate = buildEstimateByDate(paintRows);
    const maxTubsRow = config.find((c) => c.key === "order_reco_max_tubs");
    maxTubs = maxTubsRow ? Number(maxTubsRow.value) : undefined;
    cadenceWeekday = config.find((c) => c.key === "restock_delivery_weekday")?.value?.trim().toLowerCase() ?? null;
    cadenceHorizon = parseHorizon(config.find((c) => c.key === "restock_horizon_dates")?.value);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  // Say what is missing AND what still holds. The bare "No delivery date
  // registered yet." over an empty table read as "no data", when in fact
  // current stock and burn rate were known the whole time.
  const nextDeliveryLabel =
    liveDates.length > 0
      ? `Next delivery ${liveDates.map(formatDate).join(", then ")}`
      : stockOnly
        ? "No delivery date registered yet — showing current stock and burn rate. " +
          "Register a delivery date to get order quantities."
        : "No delivery date registered yet.";

  const page = (
    <div className="flex min-w-0 max-w-full flex-col gap-4">
      <PageHeader
        title="Inventory / Ordering"
        subtitle={`Order Assistant recommendations · ${storeDisplayName(store)}`}
        right={
          <>
            <FilterSelect
              label="Period"
              param="range"
              value={showCustomPicker ? "custom" : win.preset}
              options={RANGE_PRESETS}
              basePath="/inventory"
              extraParams={dateParams}
            />
            {showCustomPicker ? (
              <DateRangePicker
                basePath="/inventory"
                from={win.start}
                to={win.end}
                committed={win.preset === "custom"}
              />
            ) : null}
          </>
        }
        actions={
          <>
            {FEATURES.writeRestock && can("order-reco") ? (
              <>
                <DeliveryCadenceEdit weekday={cadenceWeekday} horizon={cadenceHorizon} />
                <CapacityEdit currentMaxTubs={maxTubs} />
                <RestockImportDrawer
                  dates={liveDates.length ? liveDates : dates}
                  scheduledDates={scheduledDates}
                  estimateByDate={estimateByDate}
                />
              </>
            ) : null}
            <ManageAccess page="inventory" />
          </>
        }
      />

      {error ? (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}</p>
      ) : (
        <>
          {can("order-reco") ? (
            <>
              <OrderRecoStatusBanner />
              <p className="text-sm text-muted-foreground">{nextDeliveryLabel}</p>
              {can("texas-pool") ? (
                <p className="text-xs text-muted-foreground">
                  HQ orders, the Houston walk-in and today&apos;s run to Austin: pick Texas in the
                  store switcher.
                </p>
              ) : null}
              {stockOnly ? (
                <p className="text-xs text-muted-foreground">
                  Days left = Current Qty ÷ Avg/day, from the latest closing counts — how long
                  this base lasts with no restocking. Order quantities need a delivery date to
                  count back from, so those columns appear once one is registered.
                </p>
              ) : (
                <InfoNote summary="How the order numbers work">
                  Days left = Current Qty ÷ Avg/day — how long this base lasts with no restocking
                  at all. Days left after is the same figure counted from a delivery, assuming
                  that order arrives. Order weight (lbs) = Order tubs × per-tub weight (Açaí 18 lbs;
                  other bases 20 lbs; Blade is direct-delivery / not weighed). TOTAL includes +50
                  lbs per pallet (40 tubs/pallet) — same as Grafana Order Assistant. Click an
                  Order tubs cell (or the pencil in the header) to edit that delivery: Estimated
                  dates pin Manual values; Actuals dates update uploaded Actuals. Capacity is a
                  hard cap per delivery: pinning more tubs on one base leaves fewer for the
                  Estimated bases on that date. Apply once recomputes the recommendation.
                </InfoNote>
              )}
              <OrderRecoTable
                dates={dates}
                estimatedDates={estimatedDates}
                rows={rows}
                manualQtyItems={manualQtyItems}
                maxTubs={maxTubs}
                writable={FEATURES.writeRestock}
              />
            </>
          ) : null}

          {can("ordered-actuals") ? (
            <div data-testid="ordered-tubs-actuals">
              <h2 className="mb-2 text-sm font-semibold text-foreground">
                Ordered tubs (Actuals)
              </h2>
              <p className="mb-2 text-xs text-muted-foreground">
                Uploaded order quantities for deliveries in {win.label} ({formatDate(win.start)} –{" "}
                {formatDate(win.end)}); estimates are not shown. Only this table follows Period —
                pick This month or Custom to include an upcoming delivery.
              </p>
              <OrderedTubsActualsTable rows={actualsRows} columns={restockActualsColumns()} />
            </div>
          ) : null}

          {can("usage-by-day") ? (
            <div>
              <h2 className="mb-2 text-sm font-semibold text-foreground">
                Base usage by day (last 30 days)
              </h2>
              <p className="mb-2 text-xs text-muted-foreground">
                One row per closing date, one column per base, tagged by whether it counts toward
                Avg/day. Tap a row to include or exclude a base for that day; nothing saves until
                you Apply.
              </p>
              <UsageDayAuditTable
                rows={auditRows}
                writable={FEATURES.writeInventoryDayOverrides}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
  return recoStatus ? (
    <OrderRecoStatusProvider initialStatus={recoStatus}>{page}</OrderRecoStatusProvider>
  ) : (
    page
  );
}

/** Inventory with Texas picked in the store switcher: the frozen-tub pool both stores share. */
async function TexasInventory({ canPool }: { canPool: boolean }) {
  let view: Awaited<ReturnType<typeof loadTexasPool>> | null = null;
  let error: string | undefined;
  if (canPool) {
    try {
      view = await loadTexasPool();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      console.error(`texas_pool_unavailable: ${error}`);
    }
  }
  const prices = new Map<string, number>();
  for (const d of [...(view?.deliveries ?? [])].sort((a, b) => a.delivery_date.localeCompare(b.delivery_date))) {
    if (d.unit_price_cents != null) prices.set(d.item, Number(d.unit_price_cents));
  }
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-4">
      <PageHeader
        title="Inventory / Ordering"
        subtitle="Texas tub pool · Houston walk-in + Austin"
        actions={
          <>
            {view && FEATURES.writeRestock ? (
              <>
                <PoolSettingsSheet settings={view.settings} />
                <PoolDeliveryDrawer
                  bases={ACTIVE_BASES}
                  proposed={Object.fromEntries(
                    view.pool.items.map((i) => [i.item, { austin: i.orderAustin, houston: i.orderHouston }]),
                  )}
                  prices={Object.fromEntries(prices)}
                  recorded={view.deliveries}
                />
              </>
            ) : null}
            <ManageAccess page="inventory" />
          </>
        }
      />
      {!canPool ? (
        <p className="text-sm text-muted-foreground">
          You don&apos;t have access to the Texas tub pool — pick Austin or Houston.
        </p>
      ) : view ? (
        <TexasPoolSection {...view} />
      ) : (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}</p>
      )}
    </div>
  );
}
