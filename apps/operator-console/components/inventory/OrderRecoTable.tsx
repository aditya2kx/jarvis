"use client";

import { useMemo, useState } from "react";
import { PencilIcon } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "@/components/tables/DataTable";
import { Badge } from "@/components/ui/badge";
import {
  EstimateTubsDrawer,
  type EstimateTubRow,
} from "@/components/inventory/EstimateTubsDrawer";
import {
  CurrentQtyDrawer,
  type CurrentQtyRow,
} from "@/components/inventory/CurrentQtyDrawer";
import {
  normalizeDeliveryDate,
  type OrderRecoPivotedRow,
} from "@/lib/inventory/orderRecoPivot";
import { DAYS_LEFT_THRESHOLDS } from "@/lib/inventory/daysLeft";
import { formatDate, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

const NO_NOTES: Record<string, string> = {};

/**
 * Dual-date reco table with Order Tubs click → batch estimate drawer (Issue #225)
 * and Current Qty click → batch override Sheet (Issue #240; an override lasts
 * until the next ClickUp closing, Issue #438).
 * Client-owned so cell renderers / click handlers stay on this side of the RSC boundary.
 */
export function OrderRecoTable({
  dates,
  estimatedDates,
  rows,
  manualQtyItems = [],
  maxTubs,
  writable,
  slotPrefix = "Delivery",
  slotNotes = NO_NOTES,
  onEditDate,
  onEditQty,
}: {
  dates: string[];
  estimatedDates: string[];
  rows: OrderRecoPivotedRow[];
  /** Bases whose Current Qty is an override not yet replaced by a ClickUp closing. */
  manualQtyItems?: string[];
  maxTubs?: number;
  writable: boolean;
  /** Group header word before each date ("Delivery Dec 11"). */
  slotPrefix?: string;
  /** Extra header text per date, after the date. */
  slotNotes?: Record<string, string>;
  /** Replaces the built-in Order tubs editor (the Texas pool has its own storage). */
  onEditDate?: (date: string) => void;
  /** Replaces the built-in Current Qty editor. */
  onEditQty?: () => void;
}) {
  const estimatedSet = useMemo(
    () => new Set(estimatedDates.map((d) => normalizeDeliveryDate(d))),
    [estimatedDates],
  );
  const manualQtySet = useMemo(() => new Set(manualQtyItems), [manualQtyItems]);
  const [openDate, setOpenDate] = useState<string | null>(null);
  const [qtyOpen, setQtyOpen] = useState(false);
  const startQty = useMemo(() => onEditQty ?? (() => setQtyOpen(true)), [onEditQty]);
  const startDate = onEditDate ?? setOpenDate;

  const drawerRows: EstimateTubRow[] = useMemo(() => {
    if (!openDate) return [];
    const slot = dates.indexOf(openDate) + 1;
    if (slot < 1) return [];
    return rows
      .filter((r) => r.Item !== "TOTAL")
      .map((r) => ({
        item: String(r.Item),
        orderTubs: Number(r[`Order Tubs ${slot}`] ?? 0),
        source: (r[`Source ${slot}`] as EstimateTubRow["source"]) ?? "Estimated",
        onHand: r[`On Hand ${slot}`] == null ? null : Number(r[`On Hand ${slot}`]),
        avgPerDay: r["Avg per day"] == null ? null : Number(r["Avg per day"]),
      }));
  }, [openDate, dates, rows]);

  const qtyRows: CurrentQtyRow[] = useMemo(
    () =>
      rows
        .filter((r) => r.Item !== "TOTAL" && r.Item !== "Blade")
        .map((r) => ({
          item: String(r.Item),
          currentQty: Number(r["Current Qty"] ?? 0),
        })),
    [rows],
  );

  const columns = useMemo((): ColumnDef<OrderRecoPivotedRow>[] => {
    const cols: ColumnDef<OrderRecoPivotedRow>[] = [
      { accessorKey: "Item", header: "Item" },
      {
        accessorKey: "Current Qty",
        enableSorting: false,
        meta: { align: "right" },
        header: () => (
          <span className="inline-flex items-center gap-1">
            Current Qty
            {writable ? (
              <button
                type="button"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Edit Current Qty for all bases"
                title="Edit Current Qty"
                onClick={(e) => {
                  e.stopPropagation();
                  startQty();
                }}
              >
                <PencilIcon className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </span>
        ),
        cell: ({ getValue, row }) => {
          const item = String(row.original.Item ?? "");
          const rawVal = getValue();
          const n = rawVal == null || rawVal === "" ? null : Number(rawVal);
          const display = n == null || Number.isNaN(n) ? "—" : formatNumber(n, 1);
          const canEditQty =
            writable && item !== "TOTAL" && item !== "Blade";
          const isManual = manualQtySet.has(item);
          const manualBadge = (
            <Badge
              variant="outline"
              className="text-[10px] font-normal leading-tight"
              title="Manual count — replaced by the next ClickUp closing"
            >
              Manual
            </Badge>
          );
          if (!canEditQty) {
            return (
              <span className="inline-flex items-center gap-1 tabular-nums">
                {display}
                {isManual ? manualBadge : null}
              </span>
            );
          }
          return (
            <button
              type="button"
              className={cn(
                "group inline-flex min-h-10 min-w-[3.5rem] items-center gap-1 rounded-md px-1.5 -mx-1.5",
                "text-left tabular-nums hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              )}
              onClick={startQty}
              aria-label={`Edit Current Qty (all bases)`}
              title={
                isManual
                  ? "Manual count — replaced by the next ClickUp closing"
                  : "Edit Current Qty"
              }
            >
              <span>{display}</span>
              {isManual ? (
                manualBadge
              ) : (
                <PencilIcon className="h-3 w-3 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
              )}
            </button>
          );
        },
      },
      {
        accessorKey: "Avg per day",
        header: "Avg/day",
        meta: { format: { kind: "number", digits: 2 } },
      },
      // How long the store lasts with no restocking at all. Shown whether or not
      // a delivery date is registered: the per-slot "Days left" columns are
      // post-restock and assume the order arrives, so they cannot answer "how
      // long do we have if nothing shows up" — which is what decides whether a
      // delivery date needs to move. This replaces the Base runway table, whose
      // Days left column was the same burn-down figure.
      {
        accessorKey: "Days left",
        header: "Days left",
        meta: {
          format: { kind: "number", digits: 1, thresholds: DAYS_LEFT_THRESHOLDS },
        },
      },
    ];

    dates.forEach((raw, i) => {
      const slot = i + 1;
      const date = normalizeDeliveryDate(raw) || `slot ${slot}`;
      const isEstimated = estimatedSet.has(date);
      // Issue #238: Actuals dates are editable too (replace-per-date Actuals).
      const canEdit = writable;

      const dateLabel = /^\d{4}-\d{2}-\d{2}$/.test(date) ? formatDate(date) : date;
      // Every per-delivery column sits under one dated group header, so "After restock"
      // still says which delivery it means once "On hand" has scrolled out of view.
      cols.push({
        id: `delivery-${slot}`,
        header: `${slotPrefix} ${dateLabel}${isEstimated ? " (estimated)" : ""}${
          slotNotes[date] ? ` · ${slotNotes[date]}` : ""
        }`,
        columns: [
          {
            accessorKey: `On Hand ${slot}`,
            header: "On hand",
            meta: { format: { kind: "number", digits: 1 } },
          },
          {
            id: `Days Left Before ${slot}`,
            header: "Days left before",
            accessorFn: (row) => {
              const onHand = row[`On Hand ${slot}`];
              const use = Number(row["Avg per day"]);
              return onHand == null || !(use > 0) ? null : Number(onHand) / use;
            },
            meta: { format: { kind: "number", digits: 1, thresholds: DAYS_LEFT_THRESHOLDS } },
          },
          {
            accessorKey: `Order Tubs ${slot}`,
            enableSorting: false,
            meta: { align: "right" },
            header: () => (
              <span className="inline-flex items-center gap-1">
                Order tubs
                {canEdit ? (
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={
                      isEstimated ? `Edit estimates for ${date}` : `Edit actuals for ${date}`
                    }
                    title={
                      isEstimated ? `Edit estimates · ${date}` : `Edit actuals · ${date}`
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      startDate(date);
                    }}
                  >
                    <PencilIcon className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </span>
            ),
            cell: ({ getValue, row }) => {
              const rawVal = getValue();
              const n = rawVal == null || rawVal === "" ? null : Number(rawVal);
              const display = n == null || Number.isNaN(n) ? "—" : formatNumber(n, 0);
              const source = row.original[`Source ${slot}`] as string | null | undefined;
              if (!canEdit) {
                return <span className="tabular-nums">{display}</span>;
              }
              return (
                <button
                  type="button"
                  className={cn(
                    "group inline-flex min-h-10 min-w-[3.5rem] items-center gap-1 rounded-md px-1.5 -mx-1.5",
                    "text-left tabular-nums hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  )}
                  onClick={() => startDate(date)}
                  aria-label={`Edit Order tubs for ${date}`}
                  title={
                    source === "Actuals"
                      ? `Edit actuals · ${date}`
                      : `Edit estimates · ${date}`
                  }
                >
                  <span>{display}</span>
                  {source === "Manual" ? (
                    <Badge variant="outline" className="text-[10px] font-normal leading-tight">
                      Manual
                    </Badge>
                  ) : (
                    <PencilIcon className="h-3 w-3 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                  )}
                </button>
              );
            },
          },
          {
            accessorKey: `Order Weight ${slot}`,
            header: "Order weight (lbs)",
            meta: { format: { kind: "number", digits: 0 } },
          },
          {
            accessorKey: `After Restock ${slot}`,
            header: "After restock",
            meta: { format: { kind: "number", digits: 1 } },
          },
          {
            accessorKey: `Days Left ${slot}`,
            // Not "Days left": the burn-down column of that name is now always
            // present, and two identical headers in one table is unreadable.
            // Sits beside "After restock", so "after" reads as after this delivery.
            header: "Days left after",
            meta: { format: { kind: "number", digits: 1, thresholds: DAYS_LEFT_THRESHOLDS } },
          },
          {
            accessorKey: `Source ${slot}`,
            header: "Source",
            meta: { format: { kind: "source" } },
          },
        ],
      });
    });

    return cols;
  }, [dates, estimatedSet, manualQtySet, writable, slotPrefix, slotNotes, startQty, startDate]);

  return (
    <>
      <DataTable
        columns={columns}
        data={rows}
        pinLeft={["Item", "Current Qty", "Avg per day"]}
      />
      {writable ? (
        <>
          <EstimateTubsDrawer
            open={openDate != null}
            onOpenChange={(o) => {
              if (!o) setOpenDate(null);
            }}
            deliveryDate={openDate}
            rows={drawerRows}
            maxTubs={maxTubs}
          />
          <CurrentQtyDrawer
            open={qtyOpen}
            onOpenChange={setQtyOpen}
            rows={qtyRows}
          />
        </>
      ) : null}
    </>
  );
}
