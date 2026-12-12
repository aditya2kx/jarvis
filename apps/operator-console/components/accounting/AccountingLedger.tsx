"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataTable } from "@/components/tables/DataTable";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  reapplyPlaidCategoriesAction,
  setTxnCategoryOverrideAction,
  previewRuleMatchesAction,
  commitRuleFromTxnAction,
  revertRuleEvidenceAction,
  setTaxonomyExcludeAction,
  type RuleMatchPreview,
} from "@/app/accounting/actions";
import { formatDollars } from "@/lib/format";
import { InfoNote } from "@/components/shell/InfoNote";
import { CollapsibleSection } from "@/components/shell/CollapsibleSection";
import { filterDate } from "@/lib/tables/column-filter";
import { formatBucket, grainDisplayLabel, truncateToGrain, type Grain } from "@/lib/filters/range";
import { BarChartCard } from "@/components/charts/BarChartCard";
import { ACCOUNTING_COLORS } from "@/lib/charts/palette";
import {
  TOP_SPEND_SERIES,
  spendByCategoryGrain,
  type SpendChartGrain,
} from "@/lib/plaid/spend-chart";
import { cn } from "@/lib/utils";
import { effectiveExclude } from "@/lib/plaid/exclude-accounting";
import { patchTxnCategory } from "@/lib/plaid/patch-txn-category";
import {
  AccountingRulesDrawer,
  type RuleListItem,
} from "@/components/accounting/AccountingRulesDrawer";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { okAck } from "@/lib/actions/types";
import { StatGrid } from "@/components/kpi/StatGrid";
import type { Certainty } from "@/lib/cashflow/types";
import { cashRangeLabel, inOutLabel, volumePct } from "@/lib/cashflow/forecast";

export interface AccountingTxnRow {
  transaction_id: string;
  date: string;
  transaction_name: string;
  /** Full Plaid/bank memo (ACH ORIG CO NAME / TRACE / IND NAME, etc.). */
  bank_description: string | null;
  counterparty: string | null;
  account_last4: string;
  /** Directional from account (linked or counterparty). */
  from_account: string;
  /** Directional to account (linked or counterparty). */
  to_account: string;
  from_mask: string | null;
  to_mask: string | null;
  spend: number | null;
  earned: number | null;
  category: string;
  category_detail: string;
  channel: string;
  pending_label: string;
  amount: number;
  excluded: boolean;
  excluded_label: string;
  is_internal: boolean;
  internal_label: string;
  category_id: string | null;
  subcategory_id: string | null;
  rule_id: string | null;
  is_override: boolean;
  category_definition: string | null;
  rule_summary: string | null;
  /** A forecast line (Issue #600) — not in the bank; never counted in the actual totals. */
  estimate?: {
    lineId: string;
    store: string;
    certainty: Certainty;
    source: string;
    basis: string;
    sd: number;
    narrow?: string;
    estimateId?: string;
    ruleId?: string;
  };
  kind_label?: string;
  certainty_label?: string;
}

/** A month of the forecast, whole-month (today's month = actual so far + the rest). */
export interface ForecastMonth {
  iso: string;
  money_in: number;
  money_out: number;
  cash_flow: number;
  low: number;
  high: number;
  in_half: number;
  out_half: number;
  volume_half: number;
}

export interface LedgerForecast {
  rows: AccountingTxnRow[];
  months: ForecastMonth[];
  onOpen: (row: AccountingTxnRow) => void;
  /** Buttons beside Rules in the Transactions header. */
  actions?: ReactNode;
}

export interface TaxonomyOption {
  id: string;
  parent_id: string | null;
  label: string;
  exclude_from_accounting: boolean | null;
}

export type ChartUnit = "dollars" | "pct_net_sales";

function moneyTotals(rows: AccountingTxnRow[]): { spend: number; earned: number } {
  let spend = 0;
  let earned = 0;
  for (const r of rows) {
    if (r.excluded) continue;
    if (typeof r.spend === "number") spend += r.spend;
    if (typeof r.earned === "number") earned += r.earned;
  }
  return { spend, earned };
}

function pctOf(numerator: number, denom: number): number {
  if (!denom) return 0;
  return Math.round((numerator / denom) * 1000) / 10;
}

function cashFlowByGrain(
  rows: AccountingTxnRow[],
  grain: Grain,
): { iso: string; date: string; money_in: number; money_out: number; cash_flow: number }[] {
  const map = new Map<string, { money_in: number; money_out: number }>();
  for (const r of rows) {
    if (r.excluded) continue;
    const key = truncateToGrain(r.date, grain);
    const cur = map.get(key) || { money_in: 0, money_out: 0 };
    if (typeof r.earned === "number") cur.money_in += r.earned;
    if (typeof r.spend === "number") cur.money_out += r.spend;
    map.set(key, cur);
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([iso, v]) => ({
      iso,
      date: formatBucket(iso, grain),
      money_in: Math.round(v.money_in * 100) / 100,
      money_out: Math.round(v.money_out * 100) / 100,
      cash_flow: Math.round((v.money_in - v.money_out) * 100) / 100,
    }));
}

function resetRuleState(row: AccountingTxnRow) {
  return {
    pattern:
      row.transaction_name && row.transaction_name !== "—" ? row.transaction_name : "",
    amountSign: row.amount > 0 ? "positive" : "negative",
    fromMask: row.from_mask || "",
    toMask: row.to_mask || "",
    matches: [] as RuleMatchPreview[],
    selectedIds: new Set<string>(),
    committedRuleId: null as string | null,
    msg: null as string | null,
    applyFuture: true,
  };
}

/** Stable pin list — inline arrays re-create metaPinOffsets every render. */
const ACCOUNTING_PIN_LEFT = [
  "date",
  "from_account",
  "to_account",
  "spend",
  "earned",
] as const;

export function AccountingLedger({
  periodLabel,
  grain,
  rows: initialRows,
  canWrite,
  taxonomy,
  rules,
  squareNetSalesTotal,
  squareNetSalesByIso,
  forecast,
}: {
  periodLabel: string;
  grain: Grain;
  rows: AccountingTxnRow[];
  canWrite: boolean;
  taxonomy: TaxonomyOption[];
  rules: RuleListItem[];
  /** Square POS net sales for the period (BHAGA labor daily). */
  squareNetSalesTotal: number | null;
  /** Square net sales keyed by the same grain bucket ISO as bank charts. */
  squareNetSalesByIso: Record<string, number>;
  forecast?: LedgerForecast;
}) {
  const [rows, setRows] = useState(() => {
    const seen = new Set<string>();
    return initialRows.filter((r) => {
      if (seen.has(r.transaction_id)) return false;
      seen.add(r.transaction_id);
      return true;
    });
  });
  // The rows the table is showing, only while one of its column filters narrows them; null = all.
  // Feeding every report back into state stalls the page after hydration, so "no filter" stays null.
  const [visibleRows, setVisibleRows] = useState<AccountingTxnRow[] | null>(null);
  const [taxonomyState, setTaxonomy] = useState(taxonomy);
  const [explain, setExplain] = useState<AccountingTxnRow | null>(null);
  const { isPending: pending, stage, error, run } = useConsoleAction();
  const [reapplyMsg, setReapplyMsg] = useState<string | null>(null);
  const [chartUnit, setChartUnit] = useState<ChartUnit>("dollars");
  const [spendChartGrain, setSpendChartGrain] = useState<SpendChartGrain>("category");

  const [rulePattern, setRulePattern] = useState("");
  const [ruleAmountSign, setRuleAmountSign] = useState("positive");
  const [ruleFromMask, setRuleFromMask] = useState("");
  const [ruleToMask, setRuleToMask] = useState("");
  const [ruleMatches, setRuleMatches] = useState<RuleMatchPreview[]>([]);
  const [selectedTxnIds, setSelectedTxnIds] = useState<Set<string>>(new Set());
  const [applyFuture, setApplyFuture] = useState(true);
  const [committedRuleId, setCommittedRuleId] = useState<string | null>(null);
  const [ruleMsg, setRuleMsg] = useState<string | null>(null);

  useEffect(() => {
    const seen = new Set<string>();
    const unique = initialRows.filter((r) => {
      if (seen.has(r.transaction_id)) return false;
      seen.add(r.transaction_id);
      return true;
    });
    setRows(unique);
  }, [initialRows]);

  useEffect(() => {
    setTaxonomy(taxonomy);
  }, [taxonomy]);

  const hasForecast = Boolean(forecast);
  const forecastRows = forecast?.rows;
  const tableData = useMemo(() => {
    const seen = new Set<string>();
    const actual = rows
      .filter((r) => {
        if (seen.has(r.transaction_id)) return false;
        seen.add(r.transaction_id);
        return true;
      })
      .map((r) => (hasForecast ? { ...r, kind_label: "Actual", certainty_label: "—" } : r));
    return hasForecast ? [...actual, ...(forecastRows ?? [])] : actual;
    // `forecast` is a new object every render; only its rows decide the table's data, and a new
    // array here makes the table report "new" visible rows forever.
  }, [rows, hasForecast, forecastRows]);

  const totalRows = tableData.length;
  const onFilteredRowsChange = useCallback(
    (next: AccountingTxnRow[]) => {
      setVisibleRows((prev) => {
        if (next.length === totalRows) return null;
        if (prev && prev.length === next.length && prev.every((r, i) => r === next[i])) return prev;
        return next;
      });
    },
    [totalRows],
  );

  const visibleIds = useMemo(
    () => (visibleRows ? new Set(visibleRows.map((r) => r.transaction_id)) : null),
    [visibleRows],
  );
  const chartRows = useMemo(
    () => tableData.filter((r) => !r.excluded && !r.estimate && (!visibleIds || visibleIds.has(r.transaction_id))),
    [tableData, visibleIds],
  );

  const kpis = useMemo(() => moneyTotals(chartRows), [chartRows]);
  const cashFlow = kpis.earned - kpis.spend;
  const cashChartBase = useMemo(() => cashFlowByGrain(chartRows, grain), [chartRows, grain]);
  const asPct = chartUnit === "pct_net_sales";
  const showForecast = Boolean(forecast?.months.length) && grain === "month" && !asPct;
  const forecastSpendRows = useMemo(() => {
    if (!showForecast) return [];
    return tableData.filter((r) => r.estimate && (!visibleIds || visibleIds.has(r.transaction_id)));
  }, [showForecast, tableData, visibleIds]);
  const categoryChartBase = useMemo(
    () => spendByCategoryGrain(chartRows, grain, spendChartGrain, forecastSpendRows),
    [chartRows, grain, spendChartGrain, forecastSpendRows],
  );

  const cashChart = useMemo(() => {
    const actual = cashChartBase.map((row) => {
      const denom = squareNetSalesByIso[row.iso] ?? 0;
      if (!asPct) {
        return {
          date: row.date,
          money_in: row.money_in,
          money_out: -row.money_out,
          cash_flow: row.cash_flow,
        };
      }
      const outPct = pctOf(row.money_out, denom);
      return {
        date: row.date,
        money_in: pctOf(row.money_in, denom),
        money_out: outPct == null ? outPct : -outPct,
        cash_flow: pctOf(row.cash_flow, denom),
      };
    });
    if (!showForecast || !forecast) return actual;
    const byIso = new Map<string, Record<string, unknown>>(
      cashChartBase.map((row, i) => [row.iso, { ...actual[i], iso: row.iso }]),
    );
    for (const m of forecast.months) {
      const row = byIso.get(m.iso) ?? { iso: m.iso, date: formatBucket(m.iso, "month") };
      // A month with bank rows stacks the forecast rest on them, so the bar tops out at the whole month.
      const sofar = (k: string) => (typeof row[k] === "number" ? (row[k] as number) : 0);
      const round2 = (n: number) => Math.round(n * 100) / 100;
      byIso.set(m.iso, {
        ...row,
        money_in_est: round2(m.money_in - sofar("money_in")),
        money_out_est: round2(-m.money_out - sofar("money_out")),
        cash_flow_est: round2(m.cash_flow - sofar("cash_flow")),
        cash_flow_band: [m.cash_flow - m.low, m.high - m.cash_flow],
        tooltipLines: [
          `Forecast for the whole month · at your orders a day, money ${inOutLabel({ moneyIn: m.money_in, moneyOut: m.money_out, inHalf: m.in_half, outHalf: m.out_half })}`,
          `Orders could move money in ± ${Math.round((volumePct({ moneyIn: m.money_in, volumeHalf: m.volume_half }) ?? 0) * 100)}%`,
          `Cash flow ${cashRangeLabel(m)} with both (${formatDollars(m.low)} to ${formatDollars(m.high)})`,
        ],
      });
    }
    return [...byIso.values()].sort((a, b) => String(a.iso).localeCompare(String(b.iso)));
  }, [cashChartBase, squareNetSalesByIso, asPct, showForecast, forecast]);

  const categoryChart = useMemo(() => {
    const base = categoryChartBase.series;
    // Forecast twins: a plain key (the hatch's SVG id), the category's colour, its own stack.
    const ahead = categoryChartBase.data.some((row) => row.forecast)
      ? base.map((s, i) => ({ key: `forecast_${i}`, label: `${s.label} (forecast)`, color: s.color, stackId: "forecast", pattern: "hatch" as const, legendWith: s.key }))
      : [];
    const data = categoryChartBase.data.map((row) => {
      const denom = squareNetSalesByIso[row.iso] ?? 0;
      const out: Record<string, unknown> = { date: row.date };
      for (const s of base) {
        if (!(s.key in row.values)) continue;
        const dollars = row.values[s.key] ?? 0;
        out[s.key] = asPct ? pctOf(dollars, denom) : dollars;
      }
      if (row.forecast) {
        base.forEach((s, i) => {
          out[`forecast_${i}`] = row.forecast![s.key] ?? 0;
        });
        out.tooltipLines = ["Forecast for the whole month: bank spend so far plus the rest forecast"];
      }
      return out;
    });
    return { data, series: [...base.map((s) => (ahead.length ? { ...s, stackId: "bank" } : s)), ...ahead] };
  }, [categoryChartBase, squareNetSalesByIso, asPct]);

  const grainLabel = grainDisplayLabel(grain);
  const unitToggle = (
    <div className="flex items-center gap-1 rounded-md bg-secondary p-0.5">
      {(
        [
          { value: "dollars" as const, label: "$" },
          { value: "pct_net_sales" as const, label: "% of Square net sales" },
        ] as const
      ).map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={cn(
            "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
            chartUnit === opt.value
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
          onClick={() => setChartUnit(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );

  const parents = useMemo(
    () => taxonomyState.filter((t) => !t.parent_id),
    [taxonomyState],
  );

  const openExplain = useCallback((row: AccountingTxnRow) => {
    const reset = resetRuleState(row);
    setExplain(row);
    setRulePattern(reset.pattern);
    setRuleAmountSign(reset.amountSign);
    setRuleFromMask(reset.fromMask);
    setRuleToMask(reset.toMask);
    setRuleMatches(reset.matches);
    setSelectedTxnIds(reset.selectedIds);
    setCommittedRuleId(reset.committedRuleId);
    setRuleMsg(reset.msg);
    setApplyFuture(reset.applyFuture);
  }, []);

  const ruleHasCriteria = Boolean(
    rulePattern.trim() || ruleFromMask.replace(/\D/g, "").slice(-4) || ruleToMask.replace(/\D/g, "").slice(-4),
  );

  function resolveExcludedWith(
    nodes: TaxonomyOption[],
    categoryId: string | null,
    subcategoryId: string | null,
  ): boolean {
    const leafId = subcategoryId || categoryId;
    if (!leafId) return false;
    const leaf = nodes.find((t) => t.id === leafId);
    const parent = leaf?.parent_id
      ? nodes.find((t) => t.id === leaf.parent_id)
      : undefined;
    return effectiveExclude(
      leaf
        ? {
            id: leaf.id,
            parent_id: leaf.parent_id,
            exclude_from_accounting: leaf.exclude_from_accounting,
          }
        : null,
      parent
        ? {
            id: parent.id,
            parent_id: parent.parent_id,
            exclude_from_accounting: parent.exclude_from_accounting,
          }
        : null,
    );
  }

  function applyOverride(txnId: string, categoryId: string | null, subcategoryId: string | null) {
    void run(async () => {
      const ack = await setTxnCategoryOverrideAction(txnId, categoryId, subcategoryId);
      if (!ack.ok) return ack;
      const parent = taxonomyState.find((t) => t.id === categoryId);
      const child = taxonomyState.find((t) => t.id === subcategoryId);
      const excluded = resolveExcludedWith(taxonomyState, categoryId, subcategoryId);
      const subcategoryLabel = child?.label || "—";
      setRows((prev) =>
        prev.map((r) =>
          r.transaction_id === txnId
            ? patchTxnCategory(r, {
                categoryId,
                subcategoryId,
                categoryLabel: parent?.label || (categoryId ? r.category : "Uncategorized"),
                subcategoryLabel,
                excluded,
                isOverride: !!categoryId,
              })
            : r,
        ),
      );
      setExplain((prev) =>
        prev && prev.transaction_id === txnId
          ? patchTxnCategory(prev, {
              categoryId,
              subcategoryId,
              categoryLabel: parent?.label || (categoryId ? prev.category : "Uncategorized"),
              subcategoryLabel,
              excluded,
              isOverride: !!categoryId,
            })
          : prev,
      );
      return okAck({ message: "Category updated." });
    });
  }

  function setCategoryExcluded(exclude: boolean) {
    if (!explain?.category_id) return;
    const catId = explain.category_id;
    void run(async () => {
      const ack = await setTaxonomyExcludeAction(catId, exclude);
      if (!ack.ok) return ack;
      const nextTax = taxonomyState.map((t) =>
        t.id === catId ? { ...t, exclude_from_accounting: exclude } : t,
      );
      setTaxonomy(nextTax);
      setRows((prev) =>
        prev.map((r) => {
          const nextExcluded = resolveExcludedWith(nextTax, r.category_id, r.subcategory_id);
          if (r.excluded === nextExcluded) return r;
          return {
            ...r,
            excluded: nextExcluded,
            excluded_label: nextExcluded ? "yes" : "no",
          };
        }),
      );
      setExplain((prev) => {
        if (!prev) return prev;
        const nextExcluded = resolveExcludedWith(
          nextTax,
          prev.category_id,
          prev.subcategory_id,
        );
        return {
          ...prev,
          excluded: nextExcluded,
          excluded_label: nextExcluded ? "yes" : "no",
        };
      });
      const message = exclude
        ? "Category excluded from accounting rollups"
        : "Category included in accounting rollups";
      setRuleMsg(message);
      return okAck({ message });
    });
  }

  function runReapply() {
    void run(async () => {
      const ack = await reapplyPlaidCategoriesAction();
      if (!ack.ok) return ack;
      const r = ack.data!;
      setReapplyMsg(`Reapplied: updated ${r.updated}, unchanged ${r.unchanged}`);
      return okAck({
        message: `Reapplied: updated ${r.updated}, unchanged ${r.unchanged}`,
      });
    });
  }

  function findRuleMatches() {
    if (!explain?.category_id) {
      setRuleMsg("Select a category first");
      return;
    }
    void run(async () => {
      const ack = await previewRuleMatchesAction({
        match_pattern: rulePattern,
        match_operator: rulePattern.trim() ? "regex" : "contains",
        amount_sign: ruleAmountSign,
        from_mask: ruleFromMask || null,
        to_mask: ruleToMask || null,
        category_id: explain.category_id!,
        subcategory_id: explain.subcategory_id,
      });
      if (!ack.ok) return ack;
      const matches = ack.data!;
      // Dedupe by transaction_id (BQ race can still leave extras until Cloud Run
      // picks up post-sync dedupe — Issue #230). Avoids React duplicate-key on <li>.
      const seen = new Set<string>();
      const unique = matches.filter((m) => {
        if (seen.has(m.transaction_id)) return false;
        seen.add(m.transaction_id);
        return true;
      });
      setRuleMatches(unique);
      setSelectedTxnIds(
        new Set(unique.filter((m) => !m.has_override).map((m) => m.transaction_id)),
      );
      const message = unique.length ? `${unique.length} match(es)` : "No matches";
      setRuleMsg(message);
      setCommittedRuleId(null);
      return okAck({ message });
    });
  }

  function toggleMatch(txnId: string, checked: boolean) {
    setSelectedTxnIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(txnId);
      else next.delete(txnId);
      return next;
    });
  }

  function selectAllMatches() {
    setSelectedTxnIds(
      new Set(ruleMatches.filter((m) => !m.has_override).map((m) => m.transaction_id)),
    );
  }

  function commitRule() {
    if (!explain?.category_id) return;
    const catId = explain.category_id;
    const subId = explain.subcategory_id;
    const selected = new Set(selectedTxnIds);
    void run(async () => {
      const ack = await commitRuleFromTxnAction({
        draft: {
          match_pattern: rulePattern,
          match_operator: rulePattern.trim() ? "regex" : "contains",
          amount_sign: ruleAmountSign,
          from_mask: ruleFromMask || null,
          to_mask: ruleToMask || null,
          category_id: catId,
          subcategory_id: subId,
        },
        selectedTxnIds: [...selected],
        applyFuture,
      });
      if (!ack.ok) return ack;
      const result = ack.data!;
      setCommittedRuleId(result.ruleId);
      const parent = taxonomyState.find((t) => t.id === catId);
      const child = taxonomyState.find((t) => t.id === subId);
      const excluded = resolveExcludedWith(taxonomyState, catId, subId);
      const ruleSummary = `#? ${result.ruleId}: contains '${rulePattern.trim()}'`;
      // Optimistic ledger refresh for applied matches (skip overrides).
      setRows((prev) =>
        prev.map((r) =>
          selected.has(r.transaction_id) && !r.is_override
            ? patchTxnCategory(r, {
                categoryId: catId,
                subcategoryId: subId,
                categoryLabel: parent?.label || r.category,
                subcategoryLabel: child?.label || "—",
                excluded,
                ruleId: result.ruleId,
                ruleSummary,
                isOverride: false,
              })
            : r,
        ),
      );
      const message = `Rule ${result.ruleId}: applied ${result.applied}, skipped override ${result.skipped_override}`;
      setRuleMsg(message);
      return okAck({ message });
    });
  }

  function revertRule() {
    if (!committedRuleId) return;
    void run(async () => {
      const ack = await revertRuleEvidenceAction(committedRuleId);
      if (!ack.ok) return ack;
      const result = ack.data!;
      const message = `Reverted ${committedRuleId}: reapply updated ${result.reapply.updated}, unchanged ${result.reapply.unchanged}`;
      setRuleMsg(message);
      setCommittedRuleId(null);
      return okAck({ message });
    });
  }

  const selectableMatchCount = ruleMatches.filter((m) => !m.has_override).length;

  const getTxnRowId = useCallback((r: AccountingTxnRow) => r.transaction_id, []);
  const openRow = useCallback(
    (r: AccountingTxnRow) => (r.estimate && forecast ? forecast.onOpen(r) : openExplain(r)),
    [forecast, openExplain],
  );

  const columns: ColumnDef<AccountingTxnRow>[] = useMemo(
    () => [
      {
        accessorKey: "date",
        header: "Date",
        filterFn: (row, id, value) => filterDate(row.getValue(id), value),
        meta: { format: { kind: "date" }, filterable: true, width: 88 },
      },
      {
        accessorKey: "from_account",
        header: "From",
        meta: { filterable: true, filterVariant: "multi", wrap: true, maxWidth: 180, width: 140 },
      },
      {
        accessorKey: "to_account",
        header: "To",
        meta: { filterable: true, filterVariant: "multi", wrap: true, maxWidth: 180, width: 140 },
      },
      {
        accessorKey: "spend",
        header: "Spend",
        meta: { format: { kind: "dollars" }, filterable: true, width: 100 },
      },
      {
        accessorKey: "earned",
        header: "Earned",
        meta: { format: { kind: "dollars" }, filterable: true, width: 100 },
      },
      {
        accessorKey: "transaction_name",
        header: "Transaction",
        meta: { filterable: true, wrap: true, maxWidth: 420, width: 320 },
        cell: ({ row }) => {
          const title = row.original.transaction_name;
          const memo = row.original.bank_description;
          const showMemo = memo && memo !== title;
          const party = row.original.counterparty;
          const showParty = party && party !== title && (!memo || !memo.includes(party));
          return (
            <button
              type="button"
              className="flex w-full flex-col gap-0.5 py-0.5 text-left hover:text-foreground"
              onClick={() => openRow(row.original)}
            >
              <span className="underline decoration-dotted underline-offset-2">{title}</span>
              {showParty ? (
                <span className="text-xs text-muted-foreground">Counterparty: {party}</span>
              ) : null}
              {showMemo ? (
                <span className="text-xs text-muted-foreground break-words whitespace-normal">
                  {memo}
                </span>
              ) : null}
            </button>
          );
        },
      },
      {
        accessorKey: "category",
        header: "Category",
        meta: { filterable: true, filterVariant: "multi", wrap: true, maxWidth: 180, width: 160 },
        cell: ({ row }) => {
          const code = row.original.category;
          const label = !code || code === "—" ? "Uncategorized" : code;
          return (
            <button
              type="button"
              className="text-left underline decoration-dotted underline-offset-2 hover:text-foreground"
              onClick={() => openRow(row.original)}
            >
              {label}
              {row.original.is_override ? " *" : ""}
            </button>
          );
        },
      },
      {
        accessorKey: "category_detail",
        header: "Subcategory",
        meta: { filterable: true, filterVariant: "multi", wrap: true, maxWidth: 180, width: 160 },
        cell: ({ row }) => {
          const code = row.original.category_detail;
          const label = !code || code === "—" ? "—" : code;
          return (
            <button
              type="button"
              className="text-left underline decoration-dotted underline-offset-2 hover:text-foreground"
              onClick={() => openRow(row.original)}
            >
              {label}
            </button>
          );
        },
      },
      ...(forecast
        ? ([
            {
              accessorKey: "kind_label",
              header: "Actual / Estimate",
              meta: { filterable: true, filterVariant: "multi", width: 104 },
            },
            {
              accessorKey: "certainty_label",
              header: "Certainty",
              meta: { filterable: true, filterVariant: "multi", width: 104 },
            },
          ] satisfies ColumnDef<AccountingTxnRow>[])
        : []),
      {
        accessorKey: "channel",
        header: "Channel",
        meta: { filterable: true, filterVariant: "multi", width: 88 },
      },
      {
        accessorKey: "pending_label",
        header: "Pending",
        meta: { filterable: true, filterVariant: "multi", width: 80 },
      },
      {
        accessorKey: "excluded_label",
        header: "Excluded",
        meta: { filterable: true, filterVariant: "multi", width: 80 },
      },
    ],
    [openRow, forecast],
  );

  return (
    <div className="flex flex-col gap-4">
      <CollapsibleSection id="accounting-cash-flow" title="Cash flow" meta={formatDollars(cashFlow)}>
      <StatGrid
        caption={`Bank figures leave out excluded categories · ${periodLabel}`}
        stats={[
          { label: "Money in (bank)", value: formatDollars(kpis.earned) },
          { label: "Money out (bank)", value: formatDollars(kpis.spend) },
          {
            label: "Cash flow (bank)",
            value: formatDollars(cashFlow),
            tone: cashFlow < 0 ? "negative" : cashFlow > 0 ? "positive" : undefined,
          },
          {
            label: "Square net sales",
            value: squareNetSalesTotal == null ? "—" : formatDollars(squareNetSalesTotal),
          },
        ]}
      />
      <div className="flex justify-end">{unitToggle}</div>

      {cashChart.length ? (
        <BarChartCard
          title={`Cash flow by ${grainLabel}`}
          subtitle={
            asPct
              ? `Bank money in / out / cash flow as % of Square net sales for the same ${grainLabel} · green=in, red=out, sky/fuchsia=net`
              : `Side by side each ${grainLabel}: money in up, money out down, cash flow sky when positive and fuchsia when negative · excluded categories left out${
                  showForecast
                    ? " · hatched = forecast; this month stacks the forecast rest on the bank so far, so the bar is the whole month · whisker = cash flow's ± range"
                    : forecast?.months.length
                      ? " · switch to Month to see the forecast"
                      : ""
                }`
          }
          band={showForecast ? { seriesKey: "cash_flow_est", dataKey: "cash_flow_band" } : undefined}
          data={cashChart}
          xKey="date"
          height={280}
          valueFormat={asPct ? "percent" : "dollars"}
          stackOffset="sign"
          signedValueColors={{
            dataKey: "cash_flow",
            positive: ACCOUNTING_COLORS.cashFlowGain,
            negative: ACCOUNTING_COLORS.cashFlowLoss,
          }}
          series={[
            {
              key: "money_in",
              label: "Money in",
              color: ACCOUNTING_COLORS.moneyIn,
              stackId: "in",
            },
            {
              key: "money_out",
              label: "Money out",
              color: ACCOUNTING_COLORS.moneyOut,
              stackId: "out",
            },
            {
              key: "cash_flow",
              label: "Cash flow",
              color: ACCOUNTING_COLORS.cashFlowGain,
              stackId: "net",
            },
            ...(showForecast
              ? [
                  {
                    key: "money_in_est",
                    label: "Money in (forecast)",
                    color: ACCOUNTING_COLORS.moneyIn,
                    stackId: "in",
                    pattern: "hatch" as const,
                    legendWith: "money_in",
                  },
                  {
                    key: "money_out_est",
                    label: "Money out (forecast)",
                    color: ACCOUNTING_COLORS.moneyOut,
                    stackId: "out",
                    pattern: "hatch" as const,
                    legendWith: "money_out",
                  },
                  {
                    key: "cash_flow_est",
                    label: "Cash flow (forecast)",
                    color: forecast!.months.some((m) => m.cash_flow < 0)
                      ? ACCOUNTING_COLORS.cashFlowLoss
                      : ACCOUNTING_COLORS.cashFlowGain,
                    stackId: "net",
                    pattern: "hatch" as const,
                    legendWith: "cash_flow",
                  },
                ]
              : []),
          ]}
        />
      ) : null}
      </CollapsibleSection>

      {categoryChart.data.length && categoryChart.series.length ? (
        <CollapsibleSection id="accounting-spend" title="Spend by category">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold text-foreground">
              Spend by {spendChartGrain === "subcategory" ? "subcategory" : "category"} · follows
              table filters
            </p>
            <div className="flex items-center gap-1 rounded-md bg-secondary p-0.5">
              {(
                [
                  { value: "category" as const, label: "Categories" },
                  { value: "subcategory" as const, label: "Subcategories" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                    spendChartGrain === opt.value
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setSpendChartGrain(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <BarChartCard
            title={`Spend by ${spendChartGrain === "subcategory" ? "subcategory" : "category"} by ${grainLabel}`}
            subtitle={
              asPct
                ? `Each ${spendChartGrain === "subcategory" ? "subcategory" : "category"} as % of Square net sales for the same ${grainLabel} · follows ledger filters · warm = money leaving`
                : `Stacked spend · follows ledger filters · excludes excluded categories · largest ${TOP_SPEND_SERIES} shown, the rest grouped and listed below${
                    showForecast
                      ? " · hatched = forecast for the whole month"
                      : forecast?.months.length
                        ? " · switch to Month to see the forecast"
                        : ""
                  }`
            }
            data={categoryChart.data}
            xKey="date"
            stacked
            height={300}
            valueFormat={asPct ? "percent" : "dollars"}
            series={categoryChart.series}
          />
          {categoryChartBase.restLabel ? (
            <InfoNote
              summary={`What is in the ${categoryChartBase.restLabel} · ${formatDollars(
                categoryChartBase.rest.reduce((sum, r) => sum + r.amount, 0),
              )} this period`}
            >
              <ul className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                {categoryChartBase.rest.map((r) => (
                  <li key={r.label} className="flex justify-between gap-3">
                    <span>{r.label}</span>
                    <span className="tabular-nums text-foreground">{formatDollars(r.amount)}</span>
                  </li>
                ))}
              </ul>
            </InfoNote>
          ) : null}
        </div>
        </CollapsibleSection>
      ) : null}

      <CollapsibleSection id="accounting-transactions" title="Transactions">
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-semibold text-foreground">
            Transactions
          </CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {forecast?.actions}
            {canWrite ? (
              <>
                  <AccountingRulesDrawer
                    canWrite={canWrite}
                    ruleCount={rules.length}
                    taxonomy={taxonomyState}
                    rules={rules}
                  />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={runReapply}
                >
                  Reapply rules
                </Button>
              </>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {error || reapplyMsg || stage ? (
            <p className={`mb-2 text-xs ${error ? "text-destructive" : "text-muted-foreground"}`}>
              {error || reapplyMsg || stage}
            </p>
          ) : null}
          {tableData.length ? (
            <DataTable
              columns={columns}
              data={tableData}
              enableColumnFilters
              getRowId={getTxnRowId}
              onFilteredRowsChange={onFilteredRowsChange}
              initialSorting={[{ id: "date", desc: true }]}
              pinLeft={ACCOUNTING_PIN_LEFT}
              rowHighlight={[
                { accessorKey: "excluded_label", equals: "yes", className: "opacity-60" },
                { accessorKey: "kind_label", equals: "Estimate", className: "bg-muted/40" },
              ]}
            />          ) : (
            <p className="text-sm text-muted-foreground">No transactions in this period.</p>
          )}
        </CardContent>
      </Card>
      </CollapsibleSection>

      <Sheet
        open={!!explain}
        onOpenChange={(open) => {
          if (!open) setExplain(null);
        }}
      >
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md">
          <SheetHeader>
            <SheetTitle>
              {explain?.transaction_name || explain?.category || "Transaction"}
            </SheetTitle>
            <SheetDescription>
              Change category, exclude from accounting, or propose a rule to backfill matches
              {explain?.is_override ? " · operator override" : ""}
            </SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-3 px-4 pb-4">
            {explain ? (
              <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
                <p className="font-medium">{explain.transaction_name}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  From: {explain.from_account}
                  <br />
                  To: {explain.to_account}
                </p>
                {explain.counterparty ? (
                  <p className="mt-1 text-xs">
                    Counterparty: <span className="font-medium">{explain.counterparty}</span>
                  </p>
                ) : null}
                {explain.bank_description ? (
                  <p className="mt-2 text-xs break-words text-muted-foreground">
                    {explain.bank_description}
                  </p>
                ) : null}
                <p className="mt-2 text-xs">
                  Currently:{" "}
                  <span className="font-medium">{explain.category || "Uncategorized"}</span>
                  {explain.category_detail && explain.category_detail !== "—"
                    ? ` · ${explain.category_detail}`
                    : ""}
                  {explain.excluded ? " · excluded from rollups" : ""}
                </p>
              </div>
            ) : null}
            {explain?.category_definition ? (
              <p className="text-sm text-muted-foreground">{explain.category_definition}</p>
            ) : null}
            {explain?.rule_summary ? (
              <p className="text-sm">
                Matched rule: <span className="font-mono text-xs">{explain.rule_summary}</span>
              </p>
            ) : explain?.is_override ? (
              <p className="text-sm text-muted-foreground">Override — no rule applied.</p>
            ) : (
              <p className="text-sm text-muted-foreground">Uncategorized — no rule matched.</p>
            )}
            {canWrite && explain ? (
              <div className="flex flex-col gap-2 border-t pt-3">
                <p className="text-xs font-medium text-muted-foreground">Category</p>
                <select
                  className="rounded border bg-background px-2 py-1.5 text-sm"
                  value={explain.category_id || ""}
                  disabled={pending}
                  onChange={(e) => {
                    // Never guess a subcategory: the first child is rarely the right one.
                    applyOverride(explain.transaction_id, e.target.value || null, null);
                  }}
                >
                  <option value="">(clear override / use rules)</option>
                  {parents.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                      {p.exclude_from_accounting === true ? " (excluded)" : ""}
                    </option>
                  ))}
                </select>
                {explain.category_id ? (
                  <select
                    className="rounded border bg-background px-2 py-1.5 text-sm"
                    value={explain.subcategory_id || ""}
                    disabled={pending}
                    onChange={(e) => {
                      applyOverride(
                        explain.transaction_id,
                        explain.category_id,
                        e.target.value || null,
                      );
                    }}
                  >
                    <option value="">(no subcategory)</option>
                    {taxonomyState
                      .filter((t) => t.parent_id === explain.category_id)
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.label}
                        </option>
                      ))}
                  </select>
                ) : null}
                {explain.category_id ? (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={
                        taxonomyState.find((t) => t.id === explain.category_id)
                          ?.exclude_from_accounting === true
                      }
                      disabled={pending}
                      onChange={(e) => setCategoryExcluded(e.target.checked)}
                    />
                    Exclude this category from accounting rollups
                  </label>
                ) : null}
                {explain.is_override ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => applyOverride(explain.transaction_id, null, null)}
                  >
                    Clear override
                  </Button>
                ) : null}
              </div>
            ) : null}
            {canWrite && explain ? (
              <div className="flex flex-col gap-2 border-t pt-3">
                <p className="text-xs font-medium text-muted-foreground">Propose rule</p>
                <p className="text-[11px] text-muted-foreground">
                  At least one of: name regex, from last-4, to last-4. Empty fields are ignored.
                </p>
                <input
                  type="text"
                  className="rounded border bg-background px-2 py-1.5 text-sm"
                  placeholder="Name regex (optional)"
                  value={rulePattern}
                  disabled={pending || committedRuleId != null}
                  onChange={(e) => setRulePattern(e.target.value)}
                />
                <div className="flex gap-2">
                  <select
                    className="rounded border bg-background px-2 py-1.5 text-sm"
                    value={ruleAmountSign}
                    disabled={pending || committedRuleId != null}
                    onChange={(e) => setRuleAmountSign(e.target.value)}
                  >
                    <option value="any">Any sign</option>
                    <option value="positive">Positive</option>
                    <option value="negative">Negative</option>
                  </select>
                  <input
                    type="text"
                    className="rounded border bg-background px-2 py-1.5 text-sm w-24"
                    placeholder="From last4"
                    value={ruleFromMask}
                    disabled={pending || committedRuleId != null}
                    onChange={(e) => setRuleFromMask(e.target.value)}
                  />
                  <input
                    type="text"
                    className="rounded border bg-background px-2 py-1.5 text-sm w-24"
                    placeholder="To last4"
                    value={ruleToMask}
                    disabled={pending || committedRuleId != null}
                    onChange={(e) => setRuleToMask(e.target.value)}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending || !ruleHasCriteria || committedRuleId != null}
                  onClick={findRuleMatches}
                >
                  Find matches
                </Button>
                {ruleMatches.length ? (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <p className="text-xs text-muted-foreground">
                        {ruleMatches.length} match(es) · {selectedTxnIds.size} selected
                      </p>
                      {selectableMatchCount ? (
                        <button
                          type="button"
                          className="text-xs text-muted-foreground underline"
                          disabled={pending || committedRuleId != null}
                          onClick={selectAllMatches}
                        >
                          Select all
                        </button>
                      ) : null}
                    </div>
                    <ul className="max-h-48 overflow-y-auto rounded border text-xs">
                      {ruleMatches.map((m) => {
                        const checked = selectedTxnIds.has(m.transaction_id);
                        return (
                          <li
                            key={m.transaction_id}
                            className={cn(
                              "flex items-start gap-2 border-b px-2 py-1.5 last:border-0",
                              m.has_override && "opacity-50",
                            )}
                          >
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={checked}
                              disabled={pending || m.has_override || committedRuleId != null}
                              onChange={(e) => toggleMatch(m.transaction_id, e.target.checked)}
                            />
                            <span className="flex-1">
                              <span className="font-medium">{m.date}</span>
                              {" · "}
                              {m.name || "—"}
                              {" · "}
                              {formatDollars(m.amount)}
                              {m.has_override ? " · override" : ""}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={applyFuture}
                    disabled={pending || committedRuleId != null}
                    onChange={(e) => setApplyFuture(e.target.checked)}
                  />
                  Apply to future transactions
                </label>
                {committedRuleId ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-mono">{committedRuleId}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={revertRule}
                    >
                      Revert
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      pending ||
                      !explain.category_id ||
                      !ruleHasCriteria ||
                      selectedTxnIds.size === 0
                    }
                    onClick={commitRule}
                  >
                    Commit rule
                  </Button>
                )}
                {error || ruleMsg ? (
                  <p className={`text-xs ${error ? "text-destructive" : "text-muted-foreground"}`}>
                    {error || ruleMsg}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
