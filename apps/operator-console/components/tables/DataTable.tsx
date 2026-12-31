"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  type Cell,
  type Column,
  type ColumnDef,
  type ColumnFiltersState,
  type Table as TanTable,
  type ColumnPinningState,
  type RowData,
  type SortingState,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table";
import {
  ArrowUpIcon,
  ArrowDownIcon,
  ChevronsUpDownIcon,
  ChevronDownIcon,
  CheckIcon,
  ArrowUpDownIcon,
  LayoutListIcon,
  ListFilterIcon,
  Table2Icon,
} from "lucide-react";
import { Popover } from "@base-ui/react/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatDate, formatDollars, formatCents, formatNumber, formatPct } from "@/lib/format";
import { parsePerkReasons } from "@/lib/payroll/perkLabels";
import { classifyAdpDiff } from "@/lib/payroll/adpDiff";
import { formatBucket, type Grain } from "@/lib/filters/range";
import { cn } from "@/lib/utils";
import { OK_BADGE_CLASS, runTone, WARN_BADGE_CLASS } from "@/lib/run-status";
import {
  facetedMultiOptions,
  filterTextOrMulti,
  hasWords,
  isFilterSet,
  isRange,
  type FilterGroup,
  type RangeFilter,
} from "@/lib/tables/column-filter";
import {
  accumulateDomPinOffsets,
  computeMetaPinOffsets,
  pinOffsetsEqual,
} from "@/lib/tables/pin-offsets";
import { useIsPhone } from "@/components/shell/useIsPhone";

// Threshold coloring for numeric/pct/dollars columns (Figma: red/amber/green
// on p95, % late, Days-left, wage-diff). `warn`/`bad` are in the same unit as
// the raw cell value (e.g. a "pct" column's thresholds are fractions like
// 0.05, matching the value before the *100 display conversion). `useAbs`
// compares |value| — for columns like wage-diff where either direction of a
// large gap is the problem, not just one sign.
export interface Thresholds {
  warn: number;
  bad: number;
  direction: "higher-bad" | "lower-bad";
  useAbs?: boolean;
}

// Column `cell` render functions can't cross the Server->Client Component
// boundary (they're closures created in the page's server render, and RSC
// props must be serializable) — see docs/operator-console/PLAN.md decisions
// log. So every page passes a serializable `meta.format` tag instead of a
// `cell` fn, and DataTable — already a client component — owns rendering.
export type ColumnFormat =
  | { kind: "date" }
  // Grain-aware date bucket (Issue #132 follow-up) — a week/month bucket
  // isn't a plain calendar day, so it needs `formatBucket`'s "Wk of …"/"Jan
  // 2026" shapes rather than "date"'s day-of-month rendering.
  | { kind: "bucket"; grain: Grain }
  | { kind: "dollars"; thresholds?: Thresholds }
  | { kind: "cents" }
  | { kind: "pct"; digits?: number; thresholds?: Thresholds }
  | { kind: "number"; digits?: number; minDigits?: number; thresholds?: Thresholds }
  | { kind: "status" }
  // Boolean as a badge. Distinct from "status" because that treats any
  // unrecognized string as destructive-red, which is wrong for a flag whose
  // false case is ordinary rather than a fault (e.g. solo-premium eligibility,
  // Issue #309).
  | { kind: "flag"; trueLabel: string; falseLabel?: string }
  | { kind: "source" }
  | { kind: "perks"; reasonKey?: string }
  | { kind: "adp_diff"; paidKey: string };

declare module "@tanstack/react-table" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData extends RowData, TValue> {
    format?: ColumnFormat;
    /** When DataTable `enableColumnFilters`, show a filter under the header. */
    filterable?: boolean;
    /** text (default), multi-select checkboxes for categorical columns, or from/to for numbers. */
    filterVariant?: "text" | "multi" | "range";
    /** Multi-select choices are groups of the cell value (`month`: an ISO date's YYYY-MM). */
    filterGroup?: FilterGroup;
    /** Allow multi-line cell text (overrides table `whitespace-nowrap`). */
    wrap?: boolean;
    /** Cap column width in px (use with `wrap` for long ACH/description strings). */
    maxWidth?: number;
    /** Preferred column width in px (`table-layout: fixed`). */
    width?: number;
    /** Override alignment; numeric formats right-align by default. */
    align?: "left" | "right";
  }
}

const NUMERIC_FORMATS = new Set<ColumnFormat["kind"]>(["dollars", "cents", "pct", "number", "adp_diff"]);

/** Figures right-align so digits line up down the column. */
function alignRight(meta: { format?: ColumnFormat; align?: "left" | "right" } | undefined): boolean {
  if (meta?.align) return meta.align === "right";
  return meta?.format ? NUMERIC_FORMATS.has(meta.format.kind) : false;
}

function columnLayoutStyle(meta: { maxWidth?: number; width?: number } | undefined): CSSProperties {
  if (!meta) return {};
  const style: CSSProperties = {};
  if (meta.width != null) style.width = meta.width;
  if (meta.maxWidth != null) {
    style.maxWidth = meta.maxWidth;
    style.minWidth = Math.min(meta.width ?? 96, meta.maxWidth);
  }
  return style;
}

function statusVariant(value: string | null | undefined): "default" | "destructive" | "secondary" {
  if (value === "success" || value === "Fine" || value === "Covered") return "default";
  if (value === "Risky") return "destructive";
  if (value) return "destructive";
  return "secondary";
}

function thresholdClass(value: number | null | undefined, t: Thresholds): string | undefined {
  if (value == null || Number.isNaN(value)) return undefined;
  const v = t.useAbs ? Math.abs(value) : value;
  const bad = t.direction === "higher-bad" ? v >= t.bad : v <= t.bad;
  if (bad) return "text-red-500 font-medium";
  const warn = t.direction === "higher-bad" ? v >= t.warn : v <= t.warn;
  if (warn) return "text-amber-500 font-medium";
  return "text-emerald-500 font-medium";
}

function PerksCell({
  total,
  reason,
}: {
  total: number | null | undefined;
  reason: string | null | undefined;
}) {
  const items = parsePerkReasons(reason);
  const dollars = total ?? 0;
  if (dollars === 0 && items.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  const showAmountOnChip = items.length > 1;
  return (
    <div className="flex flex-col items-start gap-1">
      <span>{formatDollars(dollars)}</span>
      {items.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {items.map((item) => (
            <Badge
              key={item.id}
              variant="outline"
              className="font-normal"
            >
              {showAmountOnChip && item.dollars != null
                ? `${item.label} ${formatDollars(item.dollars)}`
                : item.label}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function renderFormatted(
  format: ColumnFormat,
  value: unknown,
  row?: Record<string, unknown>,
): ReactNode {
  switch (format.kind) {
    case "date":
      return formatDate(value as Parameters<typeof formatDate>[0]);
    case "bucket":
      return formatBucket(value as Parameters<typeof formatBucket>[0], format.grain);
    case "dollars": {
      const v = value as number | null | undefined;
      const cls = format.thresholds ? thresholdClass(v, format.thresholds) : undefined;
      return <span className={cls}>{formatDollars(v)}</span>;
    }
    case "cents":
      return formatCents(value as number | null | undefined);
    case "pct": {
      const v = value as number | null | undefined;
      const cls = format.thresholds ? thresholdClass(v, format.thresholds) : undefined;
      return <span className={cls}>{formatPct(v, format.digits)}</span>;
    }
    case "number": {
      const v = value as number | null | undefined;
      const cls = format.thresholds ? thresholdClass(v, format.thresholds) : undefined;
      return (
        <span className={cls}>
          {formatNumber(v, format.digits, {
            minimumFractionDigits: format.minDigits,
          })}
        </span>
      );
    }
    case "status":
      if (value == null || value === "") return null; // no slot 2 yet (Status 2)
      if (runTone(value as string) === "warn") {
        return (
          <Badge variant="outline" className={WARN_BADGE_CLASS}>
            {value as string}
          </Badge>
        );
      }
      if (statusVariant(value as string) === "default") {
        return (
          <Badge variant="outline" className={OK_BADGE_CLASS}>
            {value as string}
          </Badge>
        );
      }
      return <Badge variant={statusVariant(value as string)}>{value as string}</Badge>;
    case "flag": {
      if (value == null) return null;
      if (!value) {
        return format.falseLabel ? (
          <span className="text-muted-foreground">{format.falseLabel}</span>
        ) : null;
      }
      return <Badge variant="secondary">{format.trueLabel}</Badge>;
    }
    case "source": {
      const v = value as "Estimated" | "Manual" | "Actuals" | null | undefined;
      if (!v) return null; // no second date registered yet (vw_order_reco_combined §Source 2)
      const variant = v === "Actuals" ? "default" : v === "Manual" ? "outline" : "secondary";
      return <Badge variant={variant}>{v}</Badge>;
    }
    case "perks": {
      const reasonKey = format.reasonKey ?? "perk_reason";
      const reason = row ? (row[reasonKey] as string | null | undefined) : undefined;
      return <PerksCell total={value as number | null | undefined} reason={reason} />;
    }
    case "adp_diff": {
      const paid = row ? (row[format.paidKey] as number | null | undefined) : undefined;
      const kind = classifyAdpDiff(paid, value as number | null | undefined);
      if (kind === "not_on_check") {
        return (
          <Badge variant="outline" className="font-normal text-muted-foreground">
            Not on ADP
          </Badge>
        );
      }
      const v = value as number | null | undefined;
      const cls = thresholdClass(v, {
        warn: 1,
        bad: 25,
        direction: "higher-bad",
        useAbs: true,
      });
      return <span className={cls}>{formatDollars(v)}</span>;
    }
  }
}

function filterIncludesString(
  row: { getValue: (columnId: string) => unknown },
  columnId: string,
  filterValue: unknown,
  groups: Partial<Record<string, FilterGroup>> = {},
): boolean {
  return filterTextOrMulti(row.getValue(columnId), filterValue, groups[columnId]);
}

/** Compact trigger + floating checklist (Linear / Airtable faceted filter). */
export function MultiSelectFilter({
  columnId,
  label,
  options,
  value,
  onChange,
  formatOption,
}: {
  columnId: string;
  label: string;
  options: string[];
  value: string[];
  onChange: (next: string[]) => void;
  /** Display text for an option value (filter keeps the raw value). */
  formatOption?: (value: string) => string;
}) {
  const text = (opt: string) => (opt === "" ? "(blank)" : (formatOption?.(opt) ?? opt));
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const selected = new Set(value);
  const active = selected.size > 0;
  const displayLabel = (() => {
    if (!active) return "All";
    if (selected.size === 1) {
      return text([...selected][0]!);
    }
    return `${selected.size} selected`;
  })();
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) =>
      text(opt).toLowerCase().includes(q),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `text` derives from formatOption
  }, [options, query, formatOption]);
  const showSearch = options.length > 6;

  function toggle(opt: string) {
    const next = new Set(selected);
    if (next.has(opt)) next.delete(opt);
    else next.add(opt);
    onChange([...next]);
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Popover.Trigger
        nativeButton
        type="button"
        onClick={(e) => e.stopPropagation()}
        aria-label={`Filter ${label}`}
        className={cn(FILTER_TRIGGER, filterTone(active))}
      >
        <span className="truncate">{displayLabel}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={4} className="z-50">
          <Popover.Popup
            className={cn(
              "flex w-72 max-w-[min(18rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none",
              "origin-[var(--transform-origin)] transition-[transform,scale,opacity] data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0",
            )}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-2">
              <span className="text-xs font-medium text-muted-foreground">{label}</span>
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  onClick={() => onChange([...options])}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-40"
                  disabled={!active}
                  onClick={() => onChange([])}
                >
                  Clear
                </button>
              </div>
            </div>
            {showSearch ? (
              <div className="border-b border-border p-2">
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Search ${label.toLowerCase()}…`}
                  className="h-8 px-2 text-xs"
                  aria-label={`Search ${label}`}
                  autoFocus
                />
              </div>
            ) : null}
            <ul className="max-h-64 overflow-y-auto p-1" role="listbox" aria-multiselectable>
              {filtered.length === 0 ? (
                <li className="px-2 py-3 text-center text-xs text-muted-foreground">No matches</li>
              ) : (
                filtered.map((opt) => {
                  const checked = selected.has(opt);
                  return (
                    <li key={`${columnId}-${opt || "(blank)"}`}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={checked}
                        className={cn(
                          "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted max-md:min-h-11 max-md:items-center max-md:text-sm",
                          checked && "bg-muted/70",
                        )}
                        onClick={() => toggle(opt)}
                      >
                        <span
                          className={cn(
                            "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-sm border",
                            checked
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border",
                          )}
                          aria-hidden
                        >
                          {checked ? <CheckIcon className="size-2.5" strokeWidth={3} /> : null}
                        </span>
                        <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug">
                          {text(opt)}
                        </span>
                      </button>
                    </li>
                  );
                })
              )}
            </ul>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

const FILTER_TRIGGER = "flex h-7 w-full min-w-0 items-center justify-between gap-1 rounded-md border px-2 text-left text-xs font-normal outline-none transition-colors max-md:h-9 max-md:min-w-24 max-md:text-sm focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40";
const filterTone = (active: boolean) =>
  active
    ? "border-primary/50 bg-primary/10 text-foreground"
    : "border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground";

const short = (v: number) => v.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
function rangeLabel({ min, max }: RangeFilter): string {
  if (min != null && max != null) return `${short(min)}–${short(max)}`;
  if (min != null) return `${short(min)}+`;
  if (max != null) return `Up to ${short(max)}`;
  return "Any";
}

/** Compact trigger + from/to boxes; same look as the multi-select beside it. */
export function RangeFilterControl({ label, value, onChange }: { label: string; value: RangeFilter; onChange: (next: RangeFilter | undefined) => void }) {
  const active = isFilterSet(value);
  const set = (end: "min" | "max", typed: string) => {
    const digits = typed.replace(/\D/g, "");
    const next = { ...value, [end]: digits ? Number(digits) : undefined };
    onChange(isFilterSet(next) ? next : undefined);
  };
  return (
    <Popover.Root>
      <Popover.Trigger nativeButton type="button" aria-label={`Filter ${label}`} className={cn(FILTER_TRIGGER, filterTone(active))}>
        <span className="truncate">{rangeLabel(value)}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={4} className="z-50">
          <Popover.Popup className="flex w-60 flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none">
            <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-2">
              <span className="text-xs font-medium text-muted-foreground">{label}</span>
              <button type="button" disabled={!active} onClick={() => onChange(undefined)} className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-40">
                Clear
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2 p-2.5">
              {(["min", "max"] as const).map((end) => (
                <label key={end} className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {end === "min" ? "From" : "To"}
                  <Input
                    inputMode="numeric"
                    aria-label={`${label} ${end === "min" ? "from" : "to"}`}
                    placeholder="Any"
                    value={value[end]?.toLocaleString("en-US") ?? ""}
                    onChange={(e) => set(end, e.target.value)}
                    className="h-9 px-2 tabular-nums max-md:h-11"
                  />
                </label>
              ))}
            </div>
            {value.min != null && value.max != null && value.min > value.max ? (
              <p role="status" className="px-2.5 pb-2.5 text-xs text-destructive">From is higher than To.</p>
            ) : null}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** One column's filter: under its header in the table, in the Filters panel over phone cards. */
function ColumnFilter<TData>({ column, options = [] }: { column: Column<TData, unknown>; options?: string[] }) {
  const meta = column.columnDef.meta;
  const label = String(column.columnDef.header);
  const value = column.getFilterValue();
  switch (meta?.filterVariant) {
    case "multi":
      return (
        <MultiSelectFilter
          columnId={column.id}
          label={label}
          options={options}
          formatOption={meta.filterGroup === "month" ? (v) => formatBucket(`${v}-01`, "month") : undefined}
          value={Array.isArray(value) ? (value as string[]) : []}
          onChange={(next) => column.setFilterValue(next.length ? next : undefined)}
        />
      );
    case "range":
      return <RangeFilterControl label={label} value={isRange(value) ? value : {}} onChange={(next) => column.setFilterValue(next)} />;
    case "text":
    case undefined:
      return (
        <Input
          value={String(value ?? "")}
          onChange={(e) => column.setFilterValue(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          placeholder="Filter…"
          data-compact
          className="h-7 w-full min-w-0 px-2 text-xs font-normal max-md:h-9"
          aria-label={`Filter ${label}`}
        />
      );
    default: {
      const never: never = meta!.filterVariant as never;
      return never;
    }
  }
}

/** Cards have no headers to hold the filters, so a phone gets them in a panel above. */
function PhoneFilters<TData>({ columns, options }: { columns: Column<TData, unknown>[]; options: Map<string, string[]> }) {
  const [open, setOpen] = useState(false);
  const set = columns.filter((c) => isFilterSet(c.getFilterValue())).length;
  return (
    <div className="flex flex-col gap-2 md:hidden">
      <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)} className="min-h-11 justify-start">
        <ListFilterIcon aria-hidden className="size-4" />
        {set ? `Filters (${set})` : "Filters"}
        <ChevronDownIcon aria-hidden className={cn("ml-auto size-4 transition-transform", open && "rotate-180")} />
      </Button>
      {open ? (
        <div className="grid grid-cols-2 gap-3 rounded-xl border border-border p-3">
          {columns.map((c) => (
            <div key={c.id} className="flex min-w-0 flex-col gap-1">
              <span className="text-xs text-muted-foreground">{columnLabel(c)}</span>
              <ColumnFilter column={c} options={options.get(c.id)} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function cellContent<TData>(cell: Cell<TData, unknown>): ReactNode {
  const format = cell.column.columnDef.meta?.format;
  return format
    ? renderFormatted(format, cell.getValue(), cell.row.original as Record<string, unknown>)
    : flexRender(cell.column.columnDef.cell, cell.getContext());
}

/** Plain-text column label; grouped columns read "Group · Column" so a card stays unambiguous. */
function columnLabel<TData>(column: Column<TData, unknown>): string {
  const own = column.columnDef.header;
  const label = typeof own === "string" ? own : column.id;
  const parent = column.parent?.columnDef.header;
  return typeof parent === "string" && parent ? `${parent} · ${label}` : label;
}

function isBlank(value: unknown): boolean {
  return value == null || value === "";
}

const PHONE_PAGE = 20;
/** Table rows rendered before "Show more" — long ledgers otherwise make 9,000px pages. */
export const TABLE_PAGE = 50;
const CARD_FIELDS = 6;

/**
 * Phone-only (below md) controls: a Table/Cards switch, and in card view (no headers to
 * tap) a sort-by-column picker.
 */
function PhoneToolbar<TData>({
  table,
  sorting,
  setSorting,
  view,
  setView,
  scrollable,
}: {
  table: TanTable<TData>;
  sorting: SortingState;
  setSorting: (next: SortingState) => void;
  view: "cards" | "table";
  setView: (next: "cards" | "table") => void;
  /** Columns overflow the screen — only then is "swipe sideways" true. */
  scrollable: boolean;
}) {
  const sortable = table.getAllLeafColumns().filter((c) => c.getCanSort());
  const items = [
    { value: "", label: "Default order" },
    ...sortable.map((c) => ({ value: c.id, label: columnLabel(c) })),
  ];
  const current = sorting[0];
  return (
    <div className="flex items-center justify-end gap-2 md:hidden" data-testid="data-table-phone-toolbar">
      {view === "table" ? (
        <p className="mr-auto text-xs text-muted-foreground">
          {scrollable ? "Swipe sideways for more columns · tap a header to sort" : "Tap a header to sort"}
        </p>
      ) : (
      <>
      <Select
        items={items}
        value={current?.id ?? ""}
        onValueChange={(id) =>
          setSorting(id ? [{ id, desc: current?.id === id ? current.desc : false }] : [])
        }
      >
        <SelectTrigger className="h-9 min-w-0 flex-1 text-sm" aria-label="Sort rows by">
          <ArrowUpDownIcon className="size-3.5 text-muted-foreground" aria-hidden />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((it) => (
            <SelectItem key={it.value || "default"} value={it.value}>
              {it.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <button
        type="button"
        disabled={!current}
        onClick={() => current && setSorting([{ id: current.id, desc: !current.desc }])}
        aria-label={current?.desc ? "Sorted descending — switch to ascending" : "Sorted ascending — switch to descending"}
        className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-input text-muted-foreground transition-colors active:bg-muted disabled:opacity-40"
      >
        {current?.desc ? <ArrowDownIcon className="size-4" /> : <ArrowUpIcon className="size-4" />}
      </button>
      </>
      )}
      <div role="group" aria-label="Row layout" className="flex shrink-0 items-center rounded-lg bg-secondary p-0.5">
        {(
          [
            ["table", Table2Icon, "Table"],
            ["cards", LayoutListIcon, "Cards"],
          ] as const
        ).map(([value, Icon, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={view === value}
            aria-label={`${label} layout`}
            onClick={() => setView(value)}
            className={cn(
              "flex size-8 items-center justify-center rounded-md transition-colors",
              view === value ? "bg-background text-foreground shadow-sm" : "text-muted-foreground",
            )}
          >
            <Icon className="size-4" aria-hidden />
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Phone row cards: the first column (or first pinned one) is the card title, the rest are
 * label/value pairs in two columns. Long rows show the first few fields with a per-card
 * expander, and the list pages in 20s so a 500-row ledger doesn't render at once.
 */
function PhoneCards<TData>({
  table,
  rowClassName,
  firstRows,
}: {
  table: TanTable<TData>;
  rowClassName: (row: TData) => string | undefined;
  firstRows: number;
}) {
  const [limit, setLimit] = useState(Math.min(firstRows, PHONE_PAGE));
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const rows = table.getRowModel().rows;
  const shown = rows.slice(0, limit);

  if (!rows.length) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground md:hidden">
        No rows.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2 md:hidden" data-testid="data-table-cards">
      <ul className="flex flex-col gap-2">
        {shown.map((row) => {
          const cells = row.getVisibleCells();
          const pinned = cells.filter((c) => c.column.getIsPinned());
          const [titleCell, subtitleCell] = pinned.length ? pinned : cells.slice(0, 1);
          const rest = cells.filter(
            (c) => c !== titleCell && c !== subtitleCell && !isBlank(c.getValue()),
          );
          const open = expanded.has(row.id);
          const fields = open ? rest : rest.slice(0, CARD_FIELDS);
          return (
            <li
              key={row.id}
              className={cn(
                "rounded-xl border border-border bg-card px-3.5 py-3 text-card-foreground",
                rowClassName(row.original),
              )}
            >
              {titleCell ? (
                <div className="mb-2 flex items-baseline justify-between gap-3">
                  <span className="min-w-0 break-words text-sm font-semibold">{cellContent(titleCell)}</span>
                  {subtitleCell && !isBlank(subtitleCell.getValue()) ? (
                    <span className="min-w-0 truncate text-right text-xs text-muted-foreground">
                      {columnLabel(subtitleCell.column)}{" "}
                      <span className="font-medium text-foreground tabular-nums">{cellContent(subtitleCell)}</span>
                    </span>
                  ) : null}
                </div>
              ) : null}
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border/60 pt-2">
                {fields.map((cell) => (
                  <div
                    key={cell.id}
                    className={cn("flex min-w-0 flex-col", cell.column.columnDef.meta?.wrap && "col-span-2")}
                  >
                    <dt className="truncate text-[11px] text-muted-foreground">{columnLabel(cell.column)}</dt>
                    <dd className="min-w-0 break-words text-sm tabular-nums">{cellContent(cell)}</dd>
                  </div>
                ))}
              </dl>
              {rest.length > CARD_FIELDS ? (
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(row.id)) next.delete(row.id);
                      else next.add(row.id);
                      return next;
                    })
                  }
                  className="mt-2 flex min-h-9 w-full items-center justify-center gap-1 rounded-lg text-xs font-medium text-muted-foreground transition-colors active:bg-muted"
                >
                  {open ? "Fewer fields" : `All ${rest.length} fields`}
                  <ChevronDownIcon className={cn("size-3.5 transition-transform", open && "rotate-180")} />
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {rows.length > limit ? (
        <button
          type="button"
          onClick={() => setLimit((n) => n + PHONE_PAGE)}
          className="flex min-h-11 items-center justify-center rounded-xl border border-border text-sm font-medium transition-colors active:bg-muted"
        >
          Show {Math.min(PHONE_PAGE, rows.length - limit)} more · {rows.length - limit} left
        </button>
      ) : null}
    </div>
  );
}

// Thin TanStack wrapper. `pinLeft` mirrors Grafana panel 83's
// `options.frozenColumns.left` — used by the M3 dual-date reco table to keep
// Item/Current Qty/Avg per day visible while scrolling the date groups.
export function DataTable<TData>({
  columns,
  data,
  pinLeft = [],
  initialSorting = [],
  rowHighlight,
  enableColumnFilters = false,
  filters,
  onFiltersChange,
  noun,
  search,
  onFilteredRowsChange,
  getRowId,
  firstRows = TABLE_PAGE,
  phoneStart = "table",
}: {
  columns: ColumnDef<TData>[];
  data: TData[];
  pinLeft?: readonly string[];
  initialSorting?: SortingState;
  /** Serializable row tint (RSC-safe). When any rule matches `row[accessorKey] === equals`, apply that className (OR). */
  rowHighlight?:
    | { accessorKey: string; equals: string; className: string }
    | { accessorKey: string; equals: string; className: string }[];
  /** Per-column text filters under headers (Accounting transactions, etc.). */
  enableColumnFilters?: boolean;
  /** Column filters held by the page, for when something outside the table sets one too. */
  filters?: ColumnFiltersState;
  onFiltersChange?: (next: ColumnFiltersState) => void;
  /** What the rows are ("posts"), for the count over a filtered table. Without it the count is Accounting's, money included. */
  noun?: string;
  /** Free-text search over the rows, on top of the column filters. */
  search?: { label: string; text: (row: TData) => string };
  /** Fired when the filtered (visible) row set changes — used by Accounting KPIs. */
  onFilteredRowsChange?: (rows: TData[]) => void;
  /** Stable row id (Accounting: transaction_id). Omit to use TanStack index default. */
  getRowId?: (row: TData, index: number) => string;
  /** Rows shown before "Show more"; sorting still covers every row. */
  firstRows?: number;
  /** What a phone shows first; cards when a column people act on would be off-screen. */
  phoneStart?: "cards" | "table";
}) {
  // A phone is too narrow for several frozen columns (Accounting's five are 568px on a
  // 390px screen), so below md only the first one stays frozen and the rest scroll.
  const phone = useIsPhone();
  const pins = useMemo(() => (phone ? pinLeft.slice(0, 1) : pinLeft), [phone, pinLeft]);
  const columnPinning = useMemo<ColumnPinningState>(
    () => ({ left: [...pins], right: [] }),
    [pins],
  );
  // Client-side sort across every column — Grafana's table panels let an
  // operator click any header to sort; this is the console-side equivalent.
  // Optional `enableColumnFilters` adds per-column text filters for dense
  // ledgers (Accounting) without replacing page-level FilterSelect controls.
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [ownFilters, setOwnFilters] = useState<ColumnFiltersState>([]);
  const columnFilters = filters ?? ownFilters;
  const setColumnFilters = onFiltersChange ?? setOwnFilters;
  const [typed, setTyped] = useState("");
  const searchText = search?.text;
  const rowsIn = useMemo(
    () => (searchText && typed.trim() ? data.filter((r) => hasWords(searchText(r), typed)) : data),
    [data, searchText, typed],
  );
  const [rowLimit, setRowLimit] = useState(firstRows);

  const filterGroups = useMemo(() => {
    const out: Partial<Record<string, FilterGroup>> = {};
    for (const col of columns) {
      const id = (col as { accessorKey?: string; id?: string }).accessorKey || (col as { id?: string }).id;
      const group = col.meta?.filterGroup;
      if (id && group) out[id] = group;
    }
    return out;
  }, [columns]);

  const table = useReactTable({
    data: rowsIn,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: enableColumnFilters ? getFilteredRowModel() : undefined,
    getRowId: getRowId
      ? (row, index) => getRowId(row, index)
      : undefined,
    state: { columnPinning, sorting, columnFilters },
    onColumnPinningChange: () => {},
    onSortingChange: setSorting,
    onColumnFiltersChange: (next) => setColumnFilters(typeof next === "function" ? next(columnFilters) : next),
    enableColumnFilters,
    defaultColumn: {
      filterFn: (row, id, value) => filterIncludesString(row, id, value, filterGroups),
      enableColumnFilter: enableColumnFilters,
    },
  });

  const filteredRows = useMemo(() => {
    return table.getFilteredRowModel().rows.map((r) => r.original);
    // Prefer data/filters/sorting over `table` identity (new every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional deps
  }, [columnFilters, rowsIn, enableColumnFilters, sorting]);
  const filteredCount = filteredRows.length;
  const filterActive =
    (enableColumnFilters && columnFilters.some((f) => isFilterSet(f.value))) || Boolean(typed.trim());

  useEffect(() => {
    onFilteredRowsChange?.(filteredRows);
  }, [filteredRows, onFilteredRowsChange]);

  const filteredSpendEarned = useMemo(() => {
    if (!enableColumnFilters || noun) return null;
    let spend = 0;
    let earned = 0;
    let estSpend = 0;
    let estEarned = 0;
    for (const r of filteredRows as Record<string, unknown>[]) {
      // S1: business-only strip — skip excluded / legacy internal even if rows visible.
      if (
        r.excluded === true ||
        r.excluded_label === "yes" ||
        r.is_internal === true ||
        r.internal_label === "yes"
      ) {
        continue;
      }
      const s = typeof r.spend === "number" && !Number.isNaN(r.spend) ? r.spend : 0;
      const e = typeof r.earned === "number" && !Number.isNaN(r.earned) ? r.earned : 0;
      // Forecast rows (Accounting) are totalled apart so actual spend stays what the bank saw.
      if (r.estimate) {
        estSpend += s;
        estEarned += e;
      } else {
        spend += s;
        earned += e;
      }
    }
    return { spend, earned, estSpend, estEarned };
  }, [enableColumnFilters, filteredRows, noun]);

  const multiOptionsByCol = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!enableColumnFilters) return map;
    const rows = data as Record<string, unknown>[];
    for (const col of columns) {
      const id =
        (col as { accessorKey?: string; id?: string }).accessorKey ||
        (col as { id?: string }).id;
      if (!id) continue;
      const meta = col.meta as { filterVariant?: string } | undefined;
      if (meta?.filterVariant !== "multi") continue;

      const selected = columnFilters.find((f) => f.id === id)?.value;
      map.set(id, facetedMultiOptions(rows, id, columnFilters, selected, filterGroups));
    }
    return map;
  }, [columns, data, enableColumnFilters, columnFilters, filterGroups]);

  // Drop multi-select choices that no longer appear in the faceted option set
  // (e.g. subcategory after narrowing Category).
  useEffect(() => {
    if (!enableColumnFilters || multiOptionsByCol.size === 0) return;
    let changed = false;
    const next: ColumnFiltersState = [];
    for (const f of columnFilters) {
      const opts = multiOptionsByCol.get(f.id);
      if (!opts || !Array.isArray(f.value)) {
        next.push(f);
        continue;
      }
      const allow = new Set(opts);
      const pruned = (f.value as string[]).filter((v) => allow.has(String(v)));
      if (pruned.length !== (f.value as string[]).length) {
        changed = true;
        if (pruned.length) next.push({ ...f, value: pruned });
        continue;
      }
      next.push(f);
    }
    if (changed) setColumnFilters(next);
  }, [columnFilters, enableColumnFilters, multiOptionsByCol, setColumnFilters]);
  function rowClassName(row: TData): string | undefined {
    if (!rowHighlight) return undefined;
    const rules = Array.isArray(rowHighlight) ? rowHighlight : [rowHighlight];
    for (const rule of rules) {
      const v = (row as Record<string, unknown>)[rule.accessorKey];
      if (v === rule.equals) return rule.className;
    }
    return undefined;
  }

  // Multiple pinned columns need cumulative left offsets. Prefer declared
  // meta.width (pure — no setState). DOM measure is a fallback only; never
  // sync meta widths into state (that path looped on Accounting row updates).
  const containerRef = useRef<HTMLDivElement>(null);
  const [domPinOffsets, setDomPinOffsets] = useState<Record<string, number>>({});
  const [atEnd, setAtEnd] = useState(true);
  const [atStart, setAtStart] = useState(true);
  const measuringRef = useRef(false);

  const metaPinOffsets = useMemo(
    () =>
      computeMetaPinOffsets(
        columns as { accessorKey?: string; id?: string; meta?: { width?: number } }[],
        pins,
      ),
    [columns, pins],
  );
  const pinOffsets = metaPinOffsets ?? domPinOffsets;

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateScrollEnd = () => {
      const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
      setAtEnd((prev) => (prev === end ? prev : end));
      const start = el.scrollLeft <= 0;
      setAtStart((prev) => (prev === start ? prev : start));
    };

    // Meta path: offsets are render-time constants — only track scroll fade.
    if (metaPinOffsets) {
      updateScrollEnd();
      el.addEventListener("scroll", updateScrollEnd, { passive: true });
      return () => el.removeEventListener("scroll", updateScrollEnd);
    }

    const measureFromDom = () => {
      if (measuringRef.current) {
        updateScrollEnd();
        return;
      }
      const heads = el.querySelectorAll<HTMLElement>('thead tr:last-child th[data-pinned="left"]');
      const next = accumulateDomPinOffsets(
        Array.from(heads).map((h) => ({
          colId: h.dataset.colId || "",
          width: h.offsetWidth,
        })),
      );
      setDomPinOffsets((prev) => {
        if (pinOffsetsEqual(prev, next)) return prev;
        measuringRef.current = true;
        requestAnimationFrame(() => {
          measuringRef.current = false;
        });
        return next;
      });
      updateScrollEnd();
    };

    measureFromDom();
    el.addEventListener("scroll", updateScrollEnd, { passive: true });
    const ro = new ResizeObserver(measureFromDom);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", updateScrollEnd);
      ro.disconnect();
    };
    // pinLeft identity + column defs (not row data) — data churn must not
    // re-measure sticky left (ResizeObserver ↔ setState loop).
  }, [columns, pins, metaPinOffsets]);

  // Grouped headers stack several sticky rows; each row sticks below the ones above it.
  const headerGroups = table.getHeaderGroups();
  const theadRef = useRef<HTMLTableSectionElement>(null);
  const [rowTops, setRowTops] = useState<number[]>([]);
  const [frozenWidth, setFrozenWidth] = useState(0);
  useLayoutEffect(() => {
    const thead = theadRef.current;
    if (!thead || headerGroups.length < 2) return;
    const measure = () => {
      const frozen = Array.from(thead.querySelectorAll<HTMLElement>('tr:last-child th[data-pinned="left"]'));
      const width = frozen.reduce((w, th) => w + th.offsetWidth, 0);
      setFrozenWidth((prev) => (prev === width ? prev : width));
      let top = 0;
      const next = Array.from(thead.rows).map((r) => {
        const t = top;
        top += r.offsetHeight;
        return t;
      });
      setRowTops((prev) => (prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(thead);
    return () => ro.disconnect();
  }, [headerGroups.length]);

  const lastPinnedId = pins[pins.length - 1];
  const pinnedClass = (id: string) =>
    cn(
      "sticky bg-(--table-bg) max-md:max-w-[40vw]",
      id === lastPinnedId && "border-r border-border",
      id === lastPinnedId && !atStart && "shadow-[6px_0_8px_-6px_rgb(0_0_0/0.35)]",
    );
  const useFixedLayout = columns.some((c) => {
    const meta = c.meta as { wrap?: boolean; maxWidth?: number; width?: number } | undefined;
    return Boolean(meta?.maxWidth != null || meta?.width != null);
  });
  const [phoneView, setPhoneView] = useState(phoneStart);
  const filterable = enableColumnFilters ? table.getAllLeafColumns().filter((c) => c.getCanFilter() && c.columnDef.meta?.filterable !== false) : [];

  return (
    // Frozen cells and the sticky header need an opaque fill that matches what's behind the
    // table — the page, or the card it usually sits in.
    <div
      className="flex flex-col gap-2 [--table-bg:var(--background)] in-data-[slot=card]:[--table-bg:var(--card)]"
      data-testid="data-table"
    >
      {search ? (
        <Input type="search" aria-label={search.label} placeholder={search.label} value={typed} onChange={(e) => setTyped(e.target.value)} className="min-h-11 md:min-h-9 md:max-w-xs" />
      ) : null}
      {enableColumnFilters ? (
        <p className="text-xs text-muted-foreground">
          Showing {filteredCount.toLocaleString()} of {data.length.toLocaleString()} {noun ?? "transactions"}
          {filterActive ? " (filtered)" : ""}
          {filteredSpendEarned
            ? ` · spend ${formatDollars(filteredSpendEarned.spend)} · earned ${formatDollars(filteredSpendEarned.earned)}`
            : null}
          {filteredSpendEarned && (filteredSpendEarned.estSpend || filteredSpendEarned.estEarned)
            ? ` · estimated spend ${formatDollars(filteredSpendEarned.estSpend)} · earned ${formatDollars(filteredSpendEarned.estEarned)}`
            : null}
          {filterActive ? (
            <button
              type="button"
              className="ml-2 underline hover:text-foreground max-md:min-h-9"
              onClick={() => { setColumnFilters([]); setTyped(""); }}
            >
              Clear filters
            </button>
          ) : null}
        </p>
      ) : null}
      <PhoneToolbar
        table={table}
        sorting={sorting}
        setSorting={setSorting}
        view={phoneView}
        setView={setPhoneView}
        scrollable={!(atStart && atEnd)}
      />
      {phoneView === "cards" && filterable.length ? <PhoneFilters columns={filterable} options={multiOptionsByCol} /> : null}
      {phoneView === "cards" ? (
        <PhoneCards
          table={table}
          rowClassName={rowClassName}
          firstRows={firstRows}
        />
      ) : null}
      <div
        className={cn(
          "relative overflow-hidden rounded-md border border-border",
          phoneView === "cards" && "max-md:hidden",
        )}
      >
        <Table
          containerRef={containerRef}
          containerClassName="max-md:max-h-[70dvh] max-md:overscroll-x-contain"
          className={cn(useFixedLayout ? "table-fixed" : "min-w-max", "max-md:text-[13px]")}
        >
          <TableHeader ref={theadRef}>
            {headerGroups.map((hg, rowIndex) => (
              <TableRow key={hg.id}>
                {hg.headers.map((header) => {
                  const pinned = header.column.getIsPinned();
                  const top = rowTops[rowIndex] ?? 0;
                  const groupRow = rowIndex < headerGroups.length - 1;
                  if (groupRow) {
                    return (
                      <TableHead
                        key={header.id}
                        colSpan={header.colSpan}
                        data-pinned={pinned || undefined}
                        style={{ top, ...(pinned ? { left: pinOffsets[header.column.id] ?? 0 } : {}) }}
                        className={cn(
                          "sticky z-20 h-8 bg-(--table-bg) text-xs max-md:px-2",
                          !header.isPlaceholder && "border-x border-border font-semibold text-foreground",
                          pinned && cn(pinnedClass(header.column.id), "z-30"),
                        )}
                      >
                        {header.isPlaceholder ? null : (
                          // Rides along the frozen edge so the group name stays in view while
                          // any of its columns are on screen.
                          <span className="sticky inline-block" style={{ left: frozenWidth + 8 }}>
                            {flexRender(header.column.columnDef.header, header.getContext())}
                          </span>
                        )}
                      </TableHead>
                    );
                  }
                  const sortable = header.column.getCanSort();
                  const sortDir = header.column.getIsSorted();
                  const meta = header.column.columnDef.meta;
                  const showFilter =
                    enableColumnFilters &&
                    header.column.getCanFilter() &&
                    meta?.filterable !== false;
                  return (
                    <TableHead
                      key={header.id}
                      data-pinned={pinned || undefined}
                      data-col-id={header.column.id}
                      style={{
                        top,
                        ...(pinned ? { left: pinOffsets[header.column.id] ?? 0 } : {}),
                        ...columnLayoutStyle(meta),
                      }}
                      className={cn(
                        "sticky z-20 bg-(--table-bg) align-top max-md:px-2",
                        alignRight(meta) && "text-right [&>div]:items-end",
                        meta?.wrap && "whitespace-normal",
                        pinned && cn(pinnedClass(header.column.id), "z-30"),
                      )}
                    >
                      <div className="flex flex-col gap-1.5">
                        {sortable ? (
                          <button
                            type="button"
                            onClick={header.column.getToggleSortingHandler()}
                            className="flex items-center gap-1 text-left hover:text-foreground max-md:min-h-8"
                            aria-label={`Sort by ${String(header.column.columnDef.header)}`}
                          >
                            {flexRender(header.column.columnDef.header, header.getContext())}
                            {sortDir === "asc" ? (
                              <ArrowUpIcon className="size-3" />
                            ) : sortDir === "desc" ? (
                              <ArrowDownIcon className="size-3" />
                            ) : (
                              <ChevronsUpDownIcon className="size-3 text-muted-foreground/50" />
                            )}
                          </button>
                        ) : (
                          flexRender(header.column.columnDef.header, header.getContext())
                        )}
                        {showFilter ? (
                          <ColumnFilter column={header.column} options={multiOptionsByCol.get(header.column.id)} />
                        ) : null}
                      </div>
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length ? (
              table.getRowModel().rows.slice(0, rowLimit).map((row) => (
                <TableRow key={row.id} className={rowClassName(row.original)}>
                  {row.getVisibleCells().map((cell) => {
                    const meta = cell.column.columnDef.meta;
                    const pinned = cell.column.getIsPinned();
                    return (
                      <TableCell
                        key={cell.id}
                        style={{
                          ...(pinned ? { left: pinOffsets[cell.column.id] ?? 0 } : {}),
                          ...columnLayoutStyle(meta),
                        }}
                        className={cn(
                          "max-md:px-2",
                          alignRight(meta) && "text-right",
                          meta?.wrap
                            ? "whitespace-normal break-words align-top"
                            : undefined,
                          pinned && cn(pinnedClass(cell.column.id), "z-10 max-md:whitespace-normal max-md:break-words"),
                        )}
                      >
                        {cellContent(cell)}
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center text-muted-foreground">
                  No rows.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        {!atEnd ? (
          <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-(--table-bg)" />
        ) : null}
      </div>
      {(phoneView === "table" || !phone) && table.getRowModel().rows.length > rowLimit ? (
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span className="tabular-nums">
            Showing {rowLimit.toLocaleString()} of {table.getRowModel().rows.length.toLocaleString()} rows
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => setRowLimit((n) => n + TABLE_PAGE)}>
            Show {Math.min(TABLE_PAGE, table.getRowModel().rows.length - rowLimit)} more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
