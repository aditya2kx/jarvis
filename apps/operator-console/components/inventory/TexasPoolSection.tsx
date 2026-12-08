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
import { formatCents, formatDate } from "@/lib/format";
import type { PoolDeliveryRow, RestockActualsRow } from "@/lib/bq/queries";
import { pivotOrderRecoSlots } from "@/lib/inventory/orderRecoPivot";
import type { AustinRun, PoolSettings, TexasPool } from "@/lib/inventory/texasPool";

type Row = Record<string, string | number | null>;

const savePoolQty = (payload: { item: string; quantityUnits: number }[]) =>
  setPoolQtyAction(payload.map((r) => ({ item: r.item, qty: r.quantityUnits })));
const resetPoolQty = (items: string[]) => setPoolQtyAction(items.map((item) => ({ item, qty: null })));

const qty = { kind: "number" as const, digits: 1 };
const whole = { kind: "number" as const, digits: 0 };
const perDay = { kind: "number" as const, digits: 2 };

const splitColumns: ColumnDef<Row>[] = [
  { accessorKey: "Item", header: "Item" },
  { accessorKey: "Houston qty", header: "Houston qty", meta: { format: qty } },
  { accessorKey: "Austin qty", header: "Austin qty", meta: { format: qty } },
  { accessorKey: "Houston/day", header: "Houston/day", meta: { format: perDay } },
  { accessorKey: "Austin/day", header: "Austin/day", meta: { format: perDay } },
  { accessorKey: "Next Houston", header: "Next order: Houston", meta: { format: whole } },
  { accessorKey: "Next Austin", header: "Next order: Austin", meta: { format: whole } },
  { accessorKey: "Delivered", header: "Delivered", meta: { format: whole } },
  { accessorKey: "Invoiced Houston", header: "Invoiced Houston", meta: { format: whole } },
  { accessorKey: "Invoiced Austin", header: "Invoiced Austin", meta: { format: whole } },
  { accessorKey: "Houston by use", header: "Houston by use", meta: { format: qty } },
  { accessorKey: "Correction tubs", header: "Correction (tubs)", meta: { format: qty } },
  { accessorKey: "Correction", header: "Correction ($)", meta: { format: { kind: "cents" } } },
  { accessorKey: "Austin's left", header: "Austin's left in Houston", meta: { format: qty } },
];

function movementColumns(bases: readonly string[]): ColumnDef<Row>[] {
  return [
    { accessorKey: "date", header: "Date", meta: { format: { kind: "date" } } },
    { accessorKey: "Movement", header: "Movement" },
    ...bases.map((b) => ({ accessorKey: b, header: b, meta: { format: whole } })),
    { accessorKey: "TOTAL", header: "TOTAL", meta: { format: whole } },
  ];
}

function sum(rows: Row[], key: string): number | null {
  const vals = rows.map((r) => r[key]).filter((v): v is number => typeof v === "number");
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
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

  const splitData: Row[] = [...pool.items]
    .sort((a, b) => b.onHand - a.onHand)
    .map((i) => ({
      Item: i.item,
      "Houston qty": i.houstonOnHand,
      "Austin qty": i.austinOnHand,
      "Houston/day": i.houstonUse,
      "Austin/day": i.austinUse,
      "Next Houston": i.nextHouston,
      "Next Austin": i.nextAustin,
      Delivered: i.delivered,
      "Invoiced Houston": i.invoicedHouston,
      "Invoiced Austin": i.invoicedAustin,
      "Houston by use": i.fairHouston,
      "Correction tubs": i.correctionTubs,
      Correction: i.correctionCents,
      "Austin's left": i.austinShareLeft,
    }));
  const splitRows: Row[] = [
    ...splitData,
    {
      Item: "TOTAL",
      ...Object.fromEntries(
        splitColumns.slice(1).map((c) => {
          const key = (c as { accessorKey: string }).accessorKey;
          return [key, sum(splitData, key)];
        }),
      ),
    },
  ];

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
          stores&apos; Avg/day from their order tables. HQ delivers every {settings.everyWeeks}{" "}
          weeks; each delivery covers the days to the next one plus {settings.safetyDays} days.
        </p>
        <OrderRecoTable
          dates={hqDates}
          estimatedDates={pool.slots.filter((s) => !s.recorded).map((s) => s.date)}
          rows={pivotOrderRecoSlots(hqDates, pool.slotRows)}
          slotPrefix="HQ delivery"
          slotNotes={Object.fromEntries(
            pool.slots.filter((s) => !s.recorded).map((s) => [s.date, `order by ${formatDate(s.orderBy)}`]),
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
          tubs sent to Austin, and one-day miscounts are skipped in both stores. Upcoming HQ
          deliveries are every {settings.everyWeeks} weeks from the last one recorded, no sooner
          than {settings.leadDays} days (HQ lead time) from today; order by = delivery −{" "}
          {settings.leadDays} days. On hand = what&apos;s left when it lands; Order tubs tops each
          base up to cover until the next delivery plus {settings.safetyDays} days. Order weight:
          Açaí 18 lbs a tub, other bases 20, plus 50 lbs a pallet (40 tubs) in TOTAL.
        </InfoNote>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Who pays for what</h2>
        <p className="text-xs text-muted-foreground">
          Each store&apos;s stock and use, the next HQ order split by share of use (how each store
          is invoiced), and the tubs delivered so far as invoiced against each store&apos;s share.
          Correction &gt; 0: Houston owes Austin for that many tubs (net{" "}
          {formatCents(pool.correctionCents)}). Austin&apos;s left = Austin&apos;s invoiced tubs less
          runs.
        </p>
        <DataTable columns={splitColumns} data={splitRows} pinLeft={["Item"]} />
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
