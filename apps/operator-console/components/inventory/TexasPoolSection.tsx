"use client";

import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CurrentQtyDrawer } from "@/components/inventory/CurrentQtyDrawer";
import { PoolRestockDrawer, type PoolRestockAction, type PoolSlotInfo } from "@/components/inventory/PoolRestockDrawer";
import { setPoolQtyAction } from "@/app/inventory/actions";
import { DataTable } from "@/components/tables/DataTable";
import { InfoNote } from "@/components/shell/InfoNote";
import { OrderRecoTable } from "@/components/inventory/OrderRecoTable";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { formatDate } from "@/lib/format";
import type { PoolDeliveryRow, RestockActualsRow } from "@/lib/bq/queries";
import { pivotOrderRecoSlots } from "@/lib/inventory/orderRecoPivot";
import type { AustinRun, PoolSettings, TexasPool } from "@/lib/inventory/texasPool";

type Row = Record<string, string | number | null>;

const savePoolQty = (payload: { item: string; quantityUnits: number }[]) =>
  setPoolQtyAction(payload.map((r) => ({ item: r.item, qty: r.quantityUnits })));
const resetPoolQty = (items: string[]) => setPoolQtyAction(items.map((item) => ({ item, qty: null })));

const whole = { kind: "number" as const, digits: 0 };

function movementColumns(bases: readonly string[]): ColumnDef<Row>[] {
  return [
    { accessorKey: "date", header: "Date", meta: { format: { kind: "date" } } },
    { accessorKey: "Movement", header: "Movement" },
    ...bases.map((b) => ({ accessorKey: b, header: b, meta: { format: whole } })),
    { accessorKey: "TOTAL", header: "TOTAL", meta: { format: whole } },
  ];
}

export function TexasPoolSection({
  pool,
  settings,
  deliveries,
  runs,
  run,
  manualQtyItems,
  writable,
}: {
  manualQtyItems: string[];
  writable: boolean;
  pool: TexasPool;
  settings: PoolSettings;
  deliveries: PoolDeliveryRow[];
  runs: RestockActualsRow[];
  run: AustinRun;
}) {
  const [restock, setRestock] = useState<{ action: PoolRestockAction; date: string } | null>(null);
  const [qtyOpen, setQtyOpen] = useState(false);
  // Gate: client files that call *Action must import useConsoleAction.
  useConsoleAction();
  const slotInfo = useMemo<PoolSlotInfo[]>(
    () =>
      pool.slots.map((sl) => {
        const rows = pool.slotRows.filter((r) => r.delivery_date === sl.date && r.Item !== "TOTAL");
        return {
          date: sl.date,
          recorded: sl.recorded,
          tubs: Object.fromEntries(
            rows.map((r) => [r.Item, { tubs: Number(r["Order Tubs"] ?? 0), source: r.Source ?? "Estimated" }]),
          ),
          split: Object.fromEntries(
            rows.map((r) => {
              const it = pool.items.find((i) => i.item === r.Item);
              const tubs = Number(r["Order Tubs"] ?? 0);
              const austin = it?.use && it.use > 0 ? Math.round((tubs * (it.austinUse ?? 0)) / it.use) : 0;
              return [r.Item, { austin, houston: tubs - austin }];
            }),
          ),
        };
      }),
    [pool],
  );
  const prices = useMemo(() => {
    const out: Record<string, number> = {};
    for (const d of [...deliveries].sort((a, b) => a.delivery_date.localeCompare(b.delivery_date))) {
      if (d.unit_price_cents != null) out[d.item] = Number(d.unit_price_cents);
    }
    return out;
  }, [deliveries]);

  if (pool.items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No HQ delivery recorded yet — record one to start the pool.
      </p>
    );
  }
  const bases = pool.items.map((i) => i.item);
  const hqDates = pool.slots.map((s) => s.date);
  const next = pool.slots[0];

  const movements = new Map<string, Row>();
  const move = (date: string, label: string, item: string, n: number) => {
    if (!bases.includes(item)) return;
    const key = `${date}|${label}`;
    if (!movements.has(key)) {
      movements.set(key, { date, Movement: label, ...Object.fromEntries(bases.map((b) => [b, 0])), TOTAL: 0 });
    }
    const row = movements.get(key)!;
    row[item] = Number(row[item] ?? 0) + n;
    row.TOTAL = Number(row.TOTAL ?? 0) + n;
  };
  for (const d of deliveries) {
    move(d.delivery_date, "HQ → Houston walk-in", d.item, Number(d.austin_tubs) + Number(d.houston_tubs));
  }
  for (const r of runs) move(r.delivery_date, "Houston → Austin run", r.item, Number(r.quantity_tubs ?? 0));
  const movementRows = [...movements.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)));

  return (
    <div data-testid="texas-pool" className="flex flex-col gap-6">
      {writable ? (
        <div className="flex justify-end">
          <Button size="sm" className="min-h-11 sm:min-h-8" onClick={() => setRestock({ action: "add-actuals", date: next?.date ?? "" })}>
            Restock…
          </Button>
        </div>
      ) : null}
      <section data-testid="austin-run" className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Run to Austin</h2>
        <p className="text-xs text-muted-foreground">
          Austin&apos;s order table for a run from the Houston walk-in today: it fills Austin&apos;s
          freezer{` (${run.capacity} tubs) `}with every base on the same days of cover, never more
          than Houston holds. Record a run on Austin&apos;s page as that date&apos;s Actuals.
        </p>
        <OrderRecoTable
          dates={[run.date]}
          estimatedDates={[]}
          rows={pivotOrderRecoSlots([run.date], run.slotRows)}
          slotPrefix="Run"
          slotNotes={{ [run.date]: "Houston → Austin" }}
          writable={false}
        />
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">HQ order</h2>
          {next && !next.recorded ? (
            pool.orderNow ? (
              <Badge variant="destructive">Order now</Badge>
            ) : (
              <Badge variant="outline">Order by {formatDate(next.orderBy)}</Badge>
            )
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          Both stores as one stock: Current Qty = Houston walk-in + Austin, Avg/day = both
          stores&apos; Avg/day from their order tables. Each HQ delivery lands before a key flavor
          drops below {settings.safetyDays} days of cover and orders {settings.coverWeeks} weeks plus{" "}
          {`${settings.safetyDays} days, within the walk-in's ${pool.walkInMaxTubs} tubs (Houston's Capacity).`}{" "}
          Key flavors (the top 80% of use):{" "}
          {pool.keyItems.length ? pool.keyItems.join(", ") : "none yet — no use recorded"}.
        </p>
        <OrderRecoTable
          dates={hqDates}
          estimatedDates={pool.slots.filter((s) => !s.recorded).map((s) => s.date)}
          rows={pivotOrderRecoSlots(hqDates, pool.slotRows)}
          slotPrefix="HQ delivery"
          slotNotes={Object.fromEntries(
            pool.slots
              .filter((s) => !s.recorded)
              .map((s) => [
                s.date,
                `order by ${formatDate(s.orderBy)}${s.driver ? ` · ${s.driver} hits ${settings.safetyDays} days` : ""}${pool.cappedDates.includes(s.date) ? ` · fits walk-in ${pool.walkInMaxTubs}` : ""}`,
              ]),
          )}
          manualQtyItems={manualQtyItems}
          writable={writable}
          onEditDate={(d) =>
            setRestock({ action: pool.slots.find((s) => s.date === d)?.recorded ? "add-actuals" : "edit-estimates", date: d })
          }
          onEditQty={() => setQtyOpen(true)}
        />
        {writable ? (
          <>
            <PoolRestockDrawer
              open={restock != null}
              onOpenChange={(o) => {
                if (!o) setRestock(null);
              }}
              initial={restock ?? { action: "add-actuals", date: "" }}
              bases={bases}
              slots={slotInfo}
              recorded={deliveries}
              prices={prices}
            />
            <CurrentQtyDrawer
              open={qtyOpen}
              onOpenChange={setQtyOpen}
              rows={pool.items.map((i) => ({ item: i.item, currentQty: i.onHand }))}
              save={savePoolQty}
              reset={resetPoolQty}
            />
          </>
        ) : null}
        <InfoNote summary="How the pool numbers work">
          Current Qty and Avg/day add up the two stores&apos; order tables, so a bad day fixed in
          either store&apos;s Base usage by day fixes it here too. Houston&apos;s Avg/day leaves out
          tubs sent to Austin, and miscounts are skipped: in Houston, which counts whole tubs, any
          count that rises without a delivery and doesn&apos;t fit the counts around it. Upcoming HQ
          deliveries land on the day the first key flavor would drop to {settings.safetyDays} days of
          cover, no sooner than {settings.leadDays} days (HQ lead time) from today; a recorded or
          registered date comes first, and nothing is estimated before it. Order by = delivery{" "}
          {`− ${settings.leadDays} days`}. On hand = what&apos;s left when it lands; Order tubs tops each
          base up to {settings.coverWeeks} weeks plus {settings.safetyDays} days (or to the next
          registered date plus {settings.safetyDays} days, if sooner); if that would
          overfill the walk-in ({`${pool.walkInMaxTubs} tubs`}, not counting Austin&apos;s freezer),
          the room left goes to the bases with the fewest days of cover. Order weight:
          Açaí 18 lbs a tub, other bases 20, plus 50 lbs a pallet (40 tubs) in TOTAL.
        </InfoNote>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Pool movements (Actuals)</h2>
        <p className="text-xs text-muted-foreground">
          HQ deliveries into the walk-in and the runs to Austin (Austin&apos;s restock Actuals).
        </p>
        <DataTable columns={movementColumns(bases)} data={movementRows} pinLeft={["date"]} />
      </section>
    </div>
  );
}
