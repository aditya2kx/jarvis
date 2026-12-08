"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/tables/DataTable";
import { InfoNote } from "@/components/shell/InfoNote";
import { formatCents, formatDate } from "@/lib/format";
import type { PoolDeliveryRow, RestockActualsRow } from "@/lib/bq/queries";
import { DAYS_LEFT_THRESHOLDS } from "@/lib/inventory/daysLeft";
import {
  addDays,
  tubWeightLbs,
  type AustinRun,
  type PoolSettings,
  type TexasPool,
} from "@/lib/inventory/texasPool";

type Row = Record<string, string | number | null>;

const qty = { kind: "number" as const, digits: 1 };
const whole = { kind: "number" as const, digits: 0 };
const days = { kind: "number" as const, digits: 1, thresholds: DAYS_LEFT_THRESHOLDS };

// Same columns, order, formats and colours as the store order table (OrderRecoTable):
// Item · Current Qty · Avg/day · Days left, then one dated group per delivery.
function deliveryColumns(group: string, extra: ColumnDef<Row>[] = []): ColumnDef<Row>[] {
  return [
    { accessorKey: "Item", header: "Item" },
    { accessorKey: "Current Qty", header: "Current Qty", meta: { format: qty } },
    { accessorKey: "Avg per day", header: "Avg/day", meta: { format: { kind: "number", digits: 2 } } },
    { accessorKey: "Days left", header: "Days left", meta: { format: days } },
    {
      id: "delivery",
      header: group,
      columns: [
        { accessorKey: "On hand", header: "On hand", meta: { format: qty } },
        { accessorKey: "Order tubs", header: "Order tubs", meta: { format: whole } },
        { accessorKey: "Order weight", header: "Order weight (lbs)", meta: { format: whole } },
        { accessorKey: "After restock", header: "After restock", meta: { format: qty } },
        { accessorKey: "Days left after", header: "Days left after", meta: { format: days } },
        ...extra,
      ],
    },
  ];
}

const splitColumns: ColumnDef<Row>[] = [
  { accessorKey: "Item", header: "Item" },
  { accessorKey: "Houston qty", header: "Houston qty", meta: { format: qty } },
  { accessorKey: "Austin qty", header: "Austin qty", meta: { format: qty } },
  { accessorKey: "Houston/day", header: "Houston/day", meta: { format: { kind: "number", digits: 2 } } },
  { accessorKey: "Austin/day", header: "Austin/day", meta: { format: { kind: "number", digits: 2 } } },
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

/** Biggest stock first, TOTAL last — the store order table's order. */
function withTotal(rows: Row[], keys: string[]): Row[] {
  const sorted = [...rows].sort((a, b) => Number(b["Current Qty"] ?? 0) - Number(a["Current Qty"] ?? 0));
  if (!sorted.length) return sorted;
  const total: Row = { Item: "TOTAL", ...Object.fromEntries(keys.map((k) => [k, sum(rows, k)])) };
  const use = Number(total["Avg per day"] ?? 0);
  if (use > 0 && "Days left" in rows[0]) {
    total["Days left"] = Number(total["Current Qty"] ?? 0) / use;
    total["Days left after"] = Number(total["After restock"] ?? 0) / use;
  }
  return [...sorted, total];
}

export function TexasPoolSection({
  pool,
  settings,
  deliveries,
  runs,
  run,
  today,
}: {
  pool: TexasPool;
  settings: PoolSettings;
  deliveries: PoolDeliveryRow[];
  runs: RestockActualsRow[];
  run: AustinRun;
  today: string;
}) {
  const bases = pool.items.map((i) => i.item);

  const runRows = withTotal(
    run.rows.map((r) => ({
      Item: r.item,
      "Current Qty": r.austinOnHand,
      "Avg per day": r.austinUse,
      "Days left": r.austinDaysLeft,
      "On hand": r.austinOnHand,
      "Order tubs": r.run,
      "Order weight": r.run * tubWeightLbs(r.item),
      "After restock": r.austinOnHand + r.run,
      "Days left after": r.austinDaysAfter,
    })),
    ["Current Qty", "Avg per day", "On hand", "Order tubs", "Order weight", "After restock"],
  );

  const hqRows = withTotal(
    pool.items.map((i) => ({
      Item: i.item,
      "Current Qty": i.onHand,
      "Avg per day": i.use,
      "Days left": i.daysOfCover,
      "On hand": i.onHandAtArrival,
      "Order tubs": i.orderTubs,
      "Order weight": i.orderTubs * tubWeightLbs(i.item),
      "After restock": i.afterRestock,
      "Days left after": i.daysAfter,
      Houston: i.orderHouston,
      Austin: i.orderAustin,
    })),
    ["Current Qty", "Avg per day", "On hand", "Order tubs", "Order weight", "After restock", "Houston", "Austin"],
  );

  const splitRows = withTotal(
    pool.items.map((i) => ({
      Item: i.item,
      "Current Qty": i.onHand,
      "Houston qty": i.houstonOnHand,
      "Austin qty": i.austinOnHand,
      "Houston/day": i.houstonUse,
      "Austin/day": i.austinUse,
      Delivered: i.delivered,
      "Invoiced Houston": i.invoicedHouston,
      "Invoiced Austin": i.invoicedAustin,
      "Houston by use": i.fairHouston,
      "Correction tubs": i.correctionTubs,
      Correction: i.correctionCents,
      "Austin's left": i.austinShareLeft,
    })),
    [
      "Houston qty", "Austin qty", "Houston/day", "Austin/day", "Delivered", "Invoiced Houston",
      "Invoiced Austin", "Houston by use", "Correction tubs", "Correction", "Austin's left",
    ],
  );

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
  const poolStart = deliveries.map((d) => d.delivery_date).sort()[0];
  for (const d of deliveries) {
    move(d.delivery_date, "HQ → Houston walk-in", d.item, Number(d.austin_tubs) + Number(d.houston_tubs));
  }
  for (const r of runs) {
    if (poolStart && r.delivery_date >= poolStart) {
      move(r.delivery_date, "Houston → Austin run", r.item, Number(r.quantity_tubs ?? 0));
    }
  }
  const movementRows = [...movements.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)));

  const status = pool.orderNow ? (
    <Badge variant="destructive">Order now</Badge>
  ) : pool.orderBy ? (
    <Badge variant="outline">Order by {formatDate(pool.orderBy)}</Badge>
  ) : null;

  if (pool.items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No HQ delivery recorded yet — record one to start the pool.
      </p>
    );
  }

  return (
    <div data-testid="texas-pool" className="flex flex-col gap-6">
      <section data-testid="austin-run" className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Run to Austin</h2>
        <p className="text-xs text-muted-foreground">
          Austin&apos;s stock, and the run from the Houston walk-in that fills Austin&apos;s freezer
          {` (${run.capacity} tubs) `}with every base on the same days of cover — never more than
          Houston holds. Record a run on Austin&apos;s page as that date&apos;s Actuals.
        </p>
        <DataTable
          columns={deliveryColumns(`Run ${formatDate(today)} (Houston → Austin)`)}
          data={runRows}
          pinLeft={["Item", "Current Qty", "Avg per day"]}
        />
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">HQ order</h2>
          {status}
        </div>
        <p className="text-xs text-muted-foreground">
          Both stores together: Current Qty = Houston walk-in + Austin, Avg/day = both stores&apos;
          use (Houston count {pool.houstonAsOf ? formatDate(pool.houstonAsOf) : "—"}, Austin count{" "}
          {pool.austinAsOf ? formatDate(pool.austinAsOf) : "—"}). Order when {settings.triggerItems.join(", ")} reaches {settings.reorderDays} days
          left. The order is split between the stores by their share of use.
        </p>
        <DataTable
          columns={deliveryColumns(
            `HQ order placed ${formatDate(today)} · lands ${formatDate(addDays(today, settings.leadDays))}`,
            [
              { accessorKey: "Houston", header: "Houston", meta: { format: whole } },
              { accessorKey: "Austin", header: "Austin", meta: { format: whole } },
            ],
          )}
          data={hqRows}
          pinLeft={["Item", "Current Qty", "Avg per day"]}
        />
        <InfoNote summary="How the pool numbers work">
          Current Qty = the latest Houston count (walk-in, including tubs Austin has paid for) +
          the latest Austin count. Austin&apos;s use is the Avg/day on Austin&apos;s order table (fix
          a bad day in Austin&apos;s Base usage by day); Houston&apos;s is measured over the last 14
          days of Houston counts: first count + tubs received − tubs sent to Austin − last count.
          Days left = Current Qty ÷ Avg/day. For an HQ order placed today, On hand is what will be
          left when it lands {settings.leadDays} days from now, and Order tubs tops each base up to{" "}
          {settings.targetDays} days left after. Order weight: Açaí 18 lbs a tub, other bases 20.
        </InfoNote>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-foreground">Who pays for what</h2>
        <p className="text-xs text-muted-foreground">
          Each store&apos;s stock and use, and the tubs delivered as invoiced against each
          store&apos;s share by use. Correction &gt; 0: Houston owes Austin for that many tubs (net{" "}
          {formatCents(pool.correctionCents)}). Austin&apos;s left = Austin&apos;s invoiced tubs less
          runs; more than the Houston count means Houston is using Austin&apos;s tubs.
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

      {pool.flags.length ? (
        <section className="flex flex-col gap-1">
          <h2 className="text-sm font-semibold text-foreground">Counts that rose with no delivery</h2>
          <ul className="text-xs text-muted-foreground">
            {pool.flags.map((f) => (
              <li key={`${f.store}-${f.date}-${f.item}`}>
                {formatDate(f.date)} · {f.store === "houston" ? "Houston" : "Austin"} · {f.item} +
                {f.rise} tubs
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
