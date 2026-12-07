"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/tables/DataTable";
import { InfoNote } from "@/components/shell/InfoNote";
import { formatCents, formatDate } from "@/lib/format";
import { ACTIVE_BASES } from "@/lib/restock/parse";
import type { PoolDeliveryRow, RestockActualsRow } from "@/lib/bq/queries";
import type { PoolSettings, TexasPool } from "@/lib/inventory/texasPool";
import { PoolDeliveryDrawer } from "./PoolDeliveryDrawer";
import { PoolSettingsSheet } from "./PoolSettingsSheet";

type Row = Record<string, string | number | null>;

const tubs = { kind: "number" as const, digits: 0 };
const tubs1 = { kind: "number" as const, digits: 1 };

function poolColumns(reorderDays: number): ColumnDef<Row>[] {
  return [
    { accessorKey: "Flavor", header: "Flavor" },
    { accessorKey: "Houston", header: "Houston", meta: { format: tubs1 } },
    { accessorKey: "Austin", header: "Austin", meta: { format: tubs1 } },
    { accessorKey: "On hand", header: "On hand", meta: { format: tubs1 } },
    { accessorKey: "Houston/day", header: "Houston/day", meta: { format: tubs1 } },
    { accessorKey: "Austin/day", header: "Austin/day", meta: { format: tubs1 } },
    {
      accessorKey: "Days of cover",
      header: "Days of cover",
      meta: {
        format: {
          kind: "number",
          digits: 0,
          thresholds: { warn: reorderDays + 7, bad: reorderDays, direction: "lower-bad" },
        },
      },
    },
    { accessorKey: "Order", header: "Order today", meta: { format: tubs } },
    { accessorKey: "→ Houston", header: "→ Houston", meta: { format: tubs } },
    { accessorKey: "→ Austin", header: "→ Austin", meta: { format: tubs } },
  ];
}

const splitColumns: ColumnDef<Row>[] = [
  { accessorKey: "Flavor", header: "Flavor" },
  { accessorKey: "Delivered", header: "Delivered", meta: { format: tubs } },
  { accessorKey: "Invoiced Houston", header: "Invoiced Houston", meta: { format: tubs } },
  { accessorKey: "Invoiced Austin", header: "Invoiced Austin", meta: { format: tubs } },
  { accessorKey: "Houston by use", header: "Houston by use", meta: { format: tubs1 } },
  { accessorKey: "Correction tubs", header: "Correction (tubs)", meta: { format: tubs1 } },
  { accessorKey: "Correction", header: "Correction ($)", meta: { format: { kind: "cents" } } },
  { accessorKey: "Austin's left", header: "Austin's left in Houston", meta: { format: tubs1 } },
  { accessorKey: "Houston's own", header: "Houston's own left", meta: { format: tubs1 } },
];

function movementColumns(bases: readonly string[]): ColumnDef<Row>[] {
  return [
    { accessorKey: "Date", header: "Date", meta: { format: { kind: "date" } } },
    { accessorKey: "Movement", header: "Movement" },
    ...bases.map((b) => ({ accessorKey: b, header: b, meta: { format: tubs } })),
    { accessorKey: "TOTAL", header: "TOTAL", meta: { format: tubs } },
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
  writable,
}: {
  pool: TexasPool;
  settings: PoolSettings;
  deliveries: PoolDeliveryRow[];
  runs: RestockActualsRow[];
  writable: boolean;
}) {
  const bases = pool.items.map((i) => i.item);

  const poolRows: Row[] = pool.items.map((i) => ({
    Flavor: i.item,
    Houston: i.houstonOnHand,
    Austin: i.austinOnHand,
    "On hand": i.onHand,
    "Houston/day": i.houstonUse,
    "Austin/day": i.austinUse,
    "Days of cover": i.daysOfCover,
    Order: i.orderTubs,
    "→ Houston": i.orderHouston,
    "→ Austin": i.orderAustin,
  }));
  if (poolRows.length) {
    poolRows.push({
      Flavor: "TOTAL",
      ...Object.fromEntries(
        ["Houston", "Austin", "On hand", "Houston/day", "Austin/day", "Order", "→ Houston", "→ Austin"].map(
          (k) => [k, sum(poolRows, k)],
        ),
      ),
      "Days of cover": null,
    });
  }

  const splitRows: Row[] = pool.items.map((i) => ({
    Flavor: i.item,
    Delivered: i.delivered,
    "Invoiced Houston": i.invoicedHouston,
    "Invoiced Austin": i.invoicedAustin,
    "Houston by use": i.fairHouston,
    "Correction tubs": i.correctionTubs,
    Correction: i.correctionCents,
    "Austin's left": i.austinShareLeft,
    "Houston's own": i.houstonShareLeft,
  }));
  if (splitRows.length) {
    splitRows.push({
      Flavor: "TOTAL",
      ...Object.fromEntries(
        Object.keys(splitRows[0])
          .filter((k) => k !== "Flavor")
          .map((k) => [k, sum(splitRows, k)]),
      ),
    });
  }

  const movements = new Map<string, Row>();
  const move = (date: string, label: string, item: string, n: number) => {
    const key = `${date}|${label}`;
    if (!movements.has(key)) {
      movements.set(key, { Date: date, Movement: label, ...Object.fromEntries(bases.map((b) => [b, 0])), TOTAL: 0 });
    }
    const row = movements.get(key)!;
    if (!bases.includes(item)) return;
    row[item] = Number(row[item] ?? 0) + n;
    row.TOTAL = Number(row.TOTAL ?? 0) + n;
  };
  const poolStart = deliveries.map((d) => d.delivery_date).sort()[0];
  for (const d of deliveries) {
    move(d.delivery_date, "HQ → Houston walk-in", d.item, Number(d.austin_tubs) + Number(d.houston_tubs));
  }
  for (const r of runs) {
    if (poolStart && r.delivery_date >= poolStart) {
      move(r.delivery_date, "Houston → Austin run", r.item, Number(r.quantity_tubs ?? 0));
    }
  }
  const movementRows = [...movements.values()].sort((a, b) => String(b.Date).localeCompare(String(a.Date)));

  const latestPrice = new Map<string, number>();
  for (const d of [...deliveries].sort((a, b) => a.delivery_date.localeCompare(b.delivery_date))) {
    if (d.unit_price_cents != null) latestPrice.set(d.item, Number(d.unit_price_cents));
  }

  const status = pool.orderNow ? (
    <Badge variant="destructive">Order now</Badge>
  ) : pool.orderBy ? (
    <Badge variant="outline">Order by {formatDate(pool.orderBy)}</Badge>
  ) : null;

  const triggers = settings.triggerItems.join(", ");

  return (
    <div data-testid="texas-pool" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">Texas tub pool</h2>
          {status}
        </div>
        {writable ? (
          <div className="flex flex-wrap items-center gap-2">
            <PoolSettingsSheet settings={settings} />
            <PoolDeliveryDrawer
              bases={ACTIVE_BASES}
              proposed={Object.fromEntries(pool.items.map((i) => [i.item, { austin: i.orderAustin, houston: i.orderHouston }]))}
              prices={Object.fromEntries(latestPrice)}
              recorded={deliveries}
            />
          </div>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        HQ ships both stores&apos; frozen tubs to the Houston walk-in. Houston count{" "}
        {pool.houstonAsOf ? formatDate(pool.houstonAsOf) : "—"} · Austin count{" "}
        {pool.austinAsOf ? formatDate(pool.austinAsOf) : "—"}. Order when {triggers} reaches{" "}
        {settings.reorderDays} days of cover.
      </p>

      {pool.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No HQ delivery recorded yet — record one to start the pool.
        </p>
      ) : (
        <>
          <DataTable columns={poolColumns(settings.reorderDays)} data={poolRows} pinLeft={["Flavor"]} />
          <InfoNote summary="How the pool numbers work">
            On hand = the latest Houston count (walk-in, including tubs Austin has paid for) +
            the latest Austin count. Austin/day is the Avg/day on Austin&apos;s order table (fix a
            bad day in Austin&apos;s Base usage by day). Houston/day is measured over the
            last 14 days of Houston counts: first count + tubs received − tubs sent to Austin −
            last count. Days of cover = On hand ÷ combined use. Order = enough for {settings.targetDays} days of use once it lands{" "}
            {settings.leadDays} days from now, less what will still be on hand then; it is split
            between the stores by their share of use, which is how each store is invoiced.
          </InfoNote>

          <div>
            <h3 className="mb-1 text-sm font-semibold text-foreground">Who pays for what</h3>
            <p className="mb-2 text-xs text-muted-foreground">
              Delivered tubs as invoiced, against each store&apos;s share by measured use.
              Correction &gt; 0: Houston owes Austin for that many tubs (net{" "}
              {formatCents(pool.correctionCents)}). Austin&apos;s left = Austin&apos;s invoiced tubs
              less runs; Houston&apos;s own left below 0 means Houston is using Austin&apos;s tubs.
            </p>
            <DataTable columns={splitColumns} data={splitRows} pinLeft={["Flavor"]} />
          </div>

          <div>
            <h3 className="mb-1 text-sm font-semibold text-foreground">Pool movements</h3>
            <p className="mb-2 text-xs text-muted-foreground">
              HQ deliveries into the walk-in and the runs to Austin (Austin&apos;s restock actuals).
            </p>
            <DataTable columns={movementColumns(bases)} data={movementRows} pinLeft={["Date"]} />
          </div>

          {pool.flags.length ? (
            <div>
              <h3 className="mb-1 text-sm font-semibold text-foreground">
                Counts that rose with no delivery
              </h3>
              <ul className="text-xs text-muted-foreground">
                {pool.flags.map((f) => (
                  <li key={`${f.store}-${f.date}-${f.item}`}>
                    {formatDate(f.date)} · {f.store === "houston" ? "Houston" : "Austin"} · {f.item} +
                    {f.rise} tubs
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
