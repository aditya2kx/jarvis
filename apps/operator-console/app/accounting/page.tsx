import {
  laborByGrain,
  laborTrendDays,
  plaidCategoryRules,
  plaidItems,
  plaidTaxonomyNodes,
  plaidTransactions,
} from "@/lib/bq/queries";
import { dedupePlaidTransactions } from "@/lib/bq/writes";
import { currentScope, currentStore } from "@/lib/config/current-store";
import { FEATURES } from "@/lib/config/features";
import { isConsolePreview } from "@/lib/config/preview";
import { scopeDisplayName, STORE_IDS, type StoreId } from "@/lib/config/stores";
import { PageHeader } from "@/components/shell/PageHeader";
import { ManageAccess } from "@/components/access/ManageAccess";
import { pageDenied, sectionAccess } from "@/components/access/guards";
import { InfoNote } from "@/components/shell/InfoNote";
import { CollapsibleSection } from "@/components/shell/CollapsibleSection";
import { FilterSelect } from "@/components/filters/FilterSelect";
import { AggregationSelect } from "@/components/filters/AggregationSelect";
import { DateRangePicker } from "@/components/filters/DateRangePicker";
import { RANGE_PRESETS, truncateToGrain, wantsCustom } from "@/lib/filters/range";
import { resolvePageGrain, resolvePageRange } from "@/lib/filters/period";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PlaidLinkButton } from "@/components/drawers/PlaidLinkButton";
import { type AccountingTxnRow } from "@/components/accounting/AccountingLedger";
import { AccountingForecast } from "@/components/accounting/AccountingForecast";
import { loadForecast, type ForecastData } from "@/lib/cashflow/loadForecast";
import { dateSortKey, formatDateTime, formatDollars } from "@/lib/format";
import { excludedFromAccountingRollup } from "@/lib/plaid/exclude-accounting";
import { resolveFromTo } from "@/lib/plaid/account-parties";
import { DEFAULT_CASH_SETTINGS } from "@/lib/cashflow/types";

export const dynamic = "force-dynamic";

/** Both stores' Square net sales by day (laborByGrain reads one store's dataset). */
async function texasNetSales(start: string, end: string, stores: StoreId[]) {
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const days = Math.round((day(end) - day(start)) / 86_400_000) + 1;
  const after = new Date(day(end) + 86_400_000).toISOString().slice(0, 10);
  const rows = await Promise.all(stores.map((s) => laborTrendDays(after, days, s).catch(() => [])));
  return rows.flat().map((r) => ({ date: r.date, net_sales: Number(r.net_sales) }));
}

export default async function AccountingPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string; grain?: string }>;
}) {
  const store = await currentStore();
  const scope = await currentScope();
  const texas = scope === "texas";
  const stores: StoreId[] = texas ? [...STORE_IDS] : [store];
  const denied = await pageDenied("accounting");
  if (denied) return denied;
  const can = await sectionAccess("accounting");
  if (!FEATURES.accounting) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Accounting" subtitle="Feature flag off" />
        <p className="text-sm text-muted-foreground">
          Accounting is disabled via FEATURES.accounting.
        </p>
      </div>
    );
  }

  const sp = await searchParams;
  const win = await resolvePageRange(sp.range, sp.from, sp.to);
  const grainRaw = await resolvePageGrain(sp.grain);
  const grain = grainRaw === "hour" ? "day" : grainRaw;
  const showCustomPicker = wantsCustom(sp.range) || win.preset === "custom";
  const dateParams: Record<string, string> =
    win.preset === "custom" ? { from: win.start, to: win.end } : {};

  let txns: Awaited<ReturnType<typeof plaidTransactions>> = [];
  let taxonomy: Awaited<ReturnType<typeof plaidTaxonomyNodes>> = [];
  let rules: Awaited<ReturnType<typeof plaidCategoryRules>> = [];
  let squareByIso: Record<string, number> = {};
  let squareTotal: number | null = null;
  let linked = false;
  let institution: string | null = null;
  let lastSynced: string | null = null;
  let error: string | undefined;
  let forecast: ForecastData | null = null;
  let forecastError: string | undefined;

  try {
    // Prod webhook/nightly may still race-insert until this branch deploys
    // (Issue #230). Cheap no-op when already unique.
    if (!isConsolePreview()) {
      await dedupePlaidTransactions().catch((e) => {
        console.error(
          `plaid dedupe on accounting load: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    }
    const [items, transactions, nodes, ruleRows, labor, cash] = await Promise.all([
      plaidItems(store),
      texas
        ? Promise.all(stores.map((s) => plaidTransactions(win, s))).then((r) => r.flat())
        : plaidTransactions(win),
      plaidTaxonomyNodes().catch(() => []),
      plaidCategoryRules().catch(() => []),
      texas
        ? texasNetSales(win.start, win.end, stores)
        : laborByGrain(win, grain).catch(() => []),
      loadForecast(stores).then(
        (data) => ({ data, error: undefined }),
        (e: unknown) => {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`cashflow forecast load failed scope=${scope}: ${msg}`);
          return { data: null, error: msg };
        },
      ),
    ]);
    txns = transactions;
    forecast = cash.data;
    forecastError = cash.error;
    taxonomy = nodes;
    rules = ruleRows;
    linked = items.length > 0;
    institution = items[0]?.institution_name ?? null;
    lastSynced = items[0]?.last_synced_at ?? null;
    for (const r of labor) {
      const raw = typeof r.date === "string" ? r.date : dateSortKey(r.date);
      const iso = truncateToGrain(raw.slice(0, 10), grain);
      squareByIso[iso] = (squareByIso[iso] ?? 0) + (Number(r.net_sales) || 0);
    }
    squareTotal = labor.length
      ? labor.reduce((s, r) => s + (r.net_sales ?? 0), 0)
      : null;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const taxNodes = taxonomy.map((n) => ({
    id: n.id,
    parent_id: n.parent_id,
    exclude_from_accounting: n.exclude_from_accounting ?? null,
  }));

  const txnRows: AccountingTxnRow[] = txns.map((t) => {
    const amount = t.amount ?? 0;
    const mask = t.account_mask?.trim() || "";
    const acctName = t.account_name?.trim() || "";
    const kind =
      t.account_type === "credit"
        ? "Card"
        : t.account_type === "depository"
          ? "Bank"
          : t.account_type || "";
    const accountLast4 = mask
      ? `${kind ? `${kind} ` : ""}•••• ${mask}${acctName ? ` · ${acctName}` : ""}`
      : acctName || "—";
    const parties = resolveFromTo({
      amount,
      our_mask: mask,
      our_label: acctName ? `${kind ? `${kind} · ` : ""}${acctName}` : kind || null,
      name: t.name,
      merchant_name: t.merchant_name,
      counterparty_name: t.counterparty_name,
    });
    const isInternal = Boolean(t.is_internal);
    const isOverride = Boolean(t.override_category_id);
    const categoryLabel = t.category_label || "Uncategorized";
    const subcategoryLabel = t.subcategory_label || "—";
    const bankDescription = (t.name || "").trim() || null;
    const merchant = (t.merchant_name || "").trim() || null;
    const counterparty = (t.counterparty_name || "").trim() || null;
    // Prefer merchant for the short title; always keep full bank memo for the table.
    const transactionName = merchant || bankDescription || counterparty || "—";
    const ruleSummary =
      t.rule_id && t.rule_pattern
        ? `#${t.rule_priority ?? "?"} ${t.rule_id}: ${t.rule_operator || "contains"} '${t.rule_pattern}'`
        : t.rule_id
          ? t.rule_id
          : null;
    const leafId =
      t.override_subcategory_id ||
      t.subcategory_id ||
      t.override_category_id ||
      t.category_id;
    const excluded = excludedFromAccountingRollup({
      leafId,
      nodes: taxNodes,
      isInternal,
      categoryId: t.override_category_id || t.category_id,
    });
    return {
      transaction_id: t.transaction_id,
      date: t.date,
      transaction_name: transactionName,
      bank_description: bankDescription,
      counterparty,
      account_last4: accountLast4,
      from_account: parties.from.label,
      to_account: parties.to.label,
      from_mask: parties.from.mask || null,
      to_mask: parties.to.mask || null,
      spend: amount > 0 ? amount : null,
      earned: amount < 0 ? Math.abs(amount) : null,
      category: categoryLabel,
      category_detail: subcategoryLabel,
      channel: t.payment_channel || "—",
      pending_label: t.pending ? "yes" : "no",
      amount,
      excluded,
      excluded_label: excluded ? "yes" : "no",
      is_internal: isInternal,
      internal_label: isInternal ? "yes" : "no",
      category_id: t.override_category_id || t.category_id,
      subcategory_id: t.override_subcategory_id || t.subcategory_id,
      rule_id: isOverride ? null : t.rule_id,
      is_override: isOverride,
      category_definition: t.category_definition,
      rule_summary: ruleSummary,
    };
  });

  const taxonomyOpts = taxonomy.map((n) => ({
    id: n.id,
    parent_id: n.parent_id,
    label: n.label,
    exclude_from_accounting: n.exclude_from_accounting ?? null,
  }));

  const ruleList = rules.map((r) => ({
    id: r.id,
    priority: r.priority,
    match_operator: r.match_operator,
    match_pattern: r.match_pattern,
    amount_sign: r.amount_sign,
    from_mask: r.from_mask,
    to_mask: r.to_mask,
    enabled: r.enabled,
  }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Accounting"
        subtitle={`Linked bank accounts · ${scopeDisplayName(scope)}`}
        right={
          <>
            <AggregationSelect
              value={grain}
              basePath="/accounting"
              extraParams={{ range: win.preset, ...dateParams }}
            />
            <FilterSelect
              label="Period"
              param="range"
              value={showCustomPicker ? "custom" : win.preset}
              options={RANGE_PRESETS}
              basePath="/accounting"
              extraParams={{ grain }}
            />
            {showCustomPicker ? (
              <DateRangePicker
                basePath="/accounting"
                from={win.start}
                to={win.end}
                committed={win.preset === "custom"}
                extraParams={{ grain }}
              />
            ) : null}
          </>
        }
        actions={<ManageAccess page="accounting" />}
      />

      <InfoNote summary="Bank feed vs Square sales">
        <p>
          <span className="font-medium text-foreground">Bank feed</span> (checking + card) drives
          money in / out / cash flow and the transaction ledger.{" "}
          <span className="font-medium text-foreground">Square net sales</span> is POS sales from
          BHAGA for the same period — used as the denominator when you toggle charts to{" "}
          <span className="font-medium text-foreground">% of Square net sales</span>. Bank deposits
          and Square sales often diverge (settlement lag, tips, tax, marketplace netting); the %
          view is for spotting those gaps, not a P&amp;L.
        </p>
        {squareTotal != null ? (
          <p className="mt-1 text-xs">
            This period Square net sales: {formatDollars(squareTotal)}
          </p>
        ) : null}
      </InfoNote>

      {error ? (
        <p className="text-sm text-muted-foreground">
          Data unavailable{error ? `: ${error}` : ""} — expected locally without ADC/BQ; deployed
          behind IAP this reads live. Plaid tables need migration 037+ / 045+ applied.
        </p>
      ) : null}

      {can("bank-link") && !texas ? (
        <CollapsibleSection id="accounting-bank-link" title="Bank link" meta={linked ? institution || "Linked" : "Not linked"}>
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle className="text-sm font-semibold text-foreground">Bank link</CardTitle>
            {linked ? (
              <span className="text-xs text-muted-foreground">
                {institution || "Linked"}
                {lastSynced ? ` · synced ${formatDateTime(lastSynced)}` : ""}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">Not linked</span>
            )}
          </CardHeader>
          <CardContent>
            {FEATURES.writePlaidLink ? <PlaidLinkButton linked={linked} /> : (
              <p className="text-sm text-muted-foreground">Plaid Link writes disabled.</p>
            )}
            <p className="mt-2 text-xs text-muted-foreground">
              Transactions are sorted into Palmetto categories by rules; tap a category to see its
              rule. Put transfers and personal spend under a category marked Exclude from
              accounting so money out isn&apos;t inflated.
            </p>
          </CardContent>
        </Card>
        </CollapsibleSection>
      ) : null}

      {forecastError ? (
        <p className="text-sm text-muted-foreground">Forecast unavailable: {forecastError}</p>
      ) : null}

      {can("ledger") ? (
        <AccountingForecast
          forecast={forecast ?? { today: "", inputs: [], settings: DEFAULT_CASH_SETTINGS, estimates: [], rules: [], trackRecord: [] }}
          taxonomy={taxonomyOpts}
          canWrite={FEATURES.writePlaidLink}
          ledger={{
            periodLabel: win.label,
            grain,
            rows: txnRows,
            // Texas shows both stores' rows; category edits write to one store's dataset.
            canWrite: FEATURES.writePlaidLink && !texas,
            taxonomy: taxonomyOpts,
            rules: ruleList,
            squareNetSalesTotal: squareTotal,
            squareNetSalesByIso: squareByIso,
          }}
        />
      ) : null}
    </div>
  );
}
