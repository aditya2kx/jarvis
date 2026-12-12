"use client";

import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import {
  AccountingLedger,
  type AccountingTxnRow,
  type ForecastMonth,
  type TaxonomyOption,
} from "@/components/accounting/AccountingLedger";
import { StatGrid } from "@/components/kpi/StatGrid";
import { CollapsibleSection } from "@/components/shell/CollapsibleSection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  deleteCashEstimateAction,
  saveCashEstimateAction,
  saveCashRuleAction,
  setCashSettingsAction,
} from "@/app/accounting/actions";
import {
  averageCashFlow,
  bands,
  cashflowForecast,
  combine,
  demandBase,
  staffHoursWeek,
  staffRule,
  leverTable,
  narrowing,
  inOutLabel,
  inOutPct,
  volumePct,
  withMonthToDate,
  type CashLine,
  type ForecastInput,
  type Levers,
  type Suggestion,
} from "@/lib/cashflow/forecast";
import type { CashEstimate, CashRule, CashSettings, Certainty } from "@/lib/cashflow/types";
import type { ForecastData, TrackRecordMonth } from "@/lib/cashflow/loadForecast";
import { STORE_DISPLAY, type StoreId } from "@/lib/config/stores";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { formatDollars } from "@/lib/format";
import { formatBucket } from "@/lib/filters/range";
import { cn } from "@/lib/utils";

export type ForecastProps = ForecastData;

const CERTAINTY: Record<Certainty, { label: string; hint: string }> = {
  committed: { label: "Committed", hint: "An invoice, installment or rule you entered" },
  recurring: { label: "Recurring", hint: "Seen in the bank most months" },
  modeled: { label: "Modeled", hint: "Worked out from sales, labor or history" },
};

const FIELD = "min-h-11 rounded-md border bg-background px-2 text-sm sm:min-h-9";

const whole = (n: number) => formatDollars(Math.round(n)).replace(/\.00$/, "");
const tone = (n: number | undefined) => (!n ? undefined : n < 0 ? "negative" : "positive") as "negative" | "positive" | undefined;
const monthLabel = (m: string) => formatBucket(`${m}-01`, "month");
const storeName = (s: string) => STORE_DISPLAY[s] ?? s;
const month = (d: string) => d.slice(0, 7);

function lineRow(l: CashLine, labels: Map<string, string>): AccountingTxnRow {
  const store = storeName(l.store);
  const party = l.name.replace(/ \(forecast\)$/, "");
  return {
    transaction_id: `est:${l.store}:${l.id}`,
    date: l.date,
    transaction_name: l.name,
    bank_description: l.basis,
    counterparty: null,
    account_last4: "—",
    from_account: l.amount >= 0 ? party : store,
    to_account: l.amount >= 0 ? store : party,
    from_mask: null,
    to_mask: null,
    spend: l.amount < 0 ? -l.amount : null,
    earned: l.amount > 0 ? l.amount : null,
    category: labels.get(l.categoryId) ?? l.categoryId,
    category_detail: l.subcategoryId ? (labels.get(l.subcategoryId) ?? l.subcategoryId) : "—",
    channel: "—",
    pending_label: "—",
    amount: -l.amount,
    excluded: false,
    excluded_label: "no",
    is_internal: false,
    internal_label: "no",
    category_id: l.categoryId,
    subcategory_id: l.subcategoryId,
    rule_id: null,
    is_override: false,
    category_definition: null,
    rule_summary: null,
    estimate: {
      lineId: l.id,
      store: l.store,
      certainty: l.certainty,
      source: l.source,
      basis: l.basis,
      sd: l.sd,
      narrow: l.narrow,
      estimateId: l.estimateId,
      ruleId: l.ruleId,
    },
    kind_label: "Estimate",
    certainty_label: CERTAINTY[l.certainty].label,
  };
}

type EstimateDraft = Omit<CashEstimate, "id"> & { id?: string };
type RuleDraft = Omit<CashRule, "id"> & { id?: string };

type SheetState =
  | { kind: "line"; line: CashLine }
  | { kind: "estimate"; draft: EstimateDraft; title: string; replaces?: CashLine }
  | null;

export function AccountingForecast({
  forecast,
  taxonomy,
  canWrite,
  ledger,
}: {
  forecast: ForecastProps;
  taxonomy: TaxonomyOption[];
  canWrite: boolean;
  ledger: Omit<ComponentProps<typeof AccountingLedger>, "forecast">;
}) {
  const { today, inputs, settings, estimates, rules, trackRecord } = forecast;
  const [levers, setLevers] = useState<Levers>({});
  const [sheet, setSheet] = useState<SheetState>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const stores = inputs.map((i) => i.store);
  const multiStore = stores.length > 1;
  const labels = useMemo(() => new Map(taxonomy.map((t) => [t.id, t.label])), [taxonomy]);

  const runs = useMemo(() => inputs.map((i) => cashflowForecast({ ...i, levers })), [inputs, levers]);
  const combined = useMemo(() => combine(runs), [runs]);
  const months: ForecastMonth[] = useMemo(
    () =>
      withMonthToDate(combined.months, inputs.flatMap((i) => [...i.history, ...(i.unsorted ?? [])]), today).map((m) => ({
        iso: `${m.month}-01`,
        money_in: m.moneyIn,
        money_out: m.moneyOut,
        cash_flow: m.cashFlow,
        low: m.low,
        high: m.high,
        in_half: m.inHalf,
        out_half: m.outHalf,
        volume_half: m.volumeHalf,
      })),
    [combined, inputs, today],
  );
  const full = combined.months.filter((m) => m.month > month(today));
  const avg = averageCashFlow(combined.months, today);
  const weakest = full.reduce<(typeof full)[number] | null>((a, m) => (!a || m.cashFlow < a.cashFlow ? m : a), null);
  const strongest = full.reduce<(typeof full)[number] | null>((a, m) => (!a || m.cashFlow > a.cashFlow ? m : a), null);
  const worst = (m: (typeof full)[number]) => Math.max(inOutPct(m).in ?? 0, inOutPct(m).out ?? 0);
  const typical = (side: "in" | "out") => {
    const ps = full.flatMap((m) => inOutPct(m)[side] ?? []);
    return ps.length ? `± ${Math.round((ps.reduce((a, p) => a + p, 0) / ps.length) * 100)}%` : "—";
  };
  const typicalPct = `in ${typical("in")} · out ${typical("out")}`;
  const volumes = full.flatMap((m) => volumePct(m) ?? []);
  const volumeText = volumes.length
    ? `± ${Math.round(Math.min(...volumes) * 100)}–${Math.round(Math.max(...volumes) * 100)}%`
    : "—";
  const widest = full.reduce<(typeof full)[number] | null>((a, m) => (!a || worst(m) > worst(a) ? m : a), null);
  const narrow = useMemo(() => narrowing(combined.lines), [combined]);
  const leverRows = useMemo(() => leverTable(inputs.map((i) => ({ ...i, levers })), today), [inputs, levers, today]);
  const suggestions = runs.flatMap((r) => r.suggestions);
  const tableRows = useMemo(
    () => combined.lines.map((l) => lineRow(l, labels)),
    [combined, labels],
  );

  function openLine(row: AccountingTxnRow) {
    const line = combined.lines.find((l) => l.id === row.estimate?.lineId && l.store === row.estimate?.store);
    if (line) setSheet({ kind: "line", line });
  }

  function newEstimate() {
    setSheet({
      kind: "estimate",
      title: "Add an estimate",
      draft: {
        store: stores[0],
        date: today,
        amountCents: 0,
        categoryId: "",
        subcategoryId: null,
        name: "",
        note: null,
      },
    });
  }

  function replaceLine(line: CashLine) {
    const n = estimates.filter((e) => e.id.startsWith(`ovr:${line.id}:`)).length + 1;
    setSheet({
      kind: "estimate",
      title: "Replace with what you know",
      replaces: line,
      draft: {
        id: `ovr:${line.id}:${n}`,
        store: line.store,
        date: line.date,
        amountCents: Math.round(line.amount * 100),
        categoryId: line.categoryId,
        subcategoryId: line.subcategoryId,
        name: line.name.replace(/ \(forecast\)$/, ""),
        note: null,
      },
    });
  }

  function confirmSuggestion(s: Suggestion) {
    const [y, m] = today.split("-").map(Number);
    const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    setRuleDraft({
      store: s.store,
      name: s.name,
      categoryId: s.categoryId,
      subcategoryId: s.subcategoryId,
      counterparty: s.counterparty,
      amountCents: s.amountCents,
      everyMonths: 1,
      dayOfMonth: Math.min(28, Math.max(1, Math.round(s.dayOfMonth))),
      startDate: next,
      endDate: null,
      enabled: true,
    });
    setRulesOpen(true);
  }

  function actOn(text: string, store: string) {
    const s = suggestions.find((x) => x.store === store && text === `Confirm ${x.name} as a rule`);
    if (s) return () => confirmSuggestion(s);
    const line = combined.lines.find((l) => l.store === store && l.narrow === text && (l.source === "hq" || l.source === "dry_goods"));
    if (line) return () => replaceLine(line);
    if (text.includes("add rent and regular bills as rules")) {
      const bill = suggestions.find((x) => x.store === store);
      return () => (bill ? confirmSuggestion(bill) : setRulesOpen(true));
    }
    return null;
  }

  const actions = (
    <>
      <Button type="button" size="sm" variant="outline" disabled={!canWrite} onClick={newEstimate}>
        Add estimate
      </Button>
      <Button type="button" size="sm" variant="outline" onClick={() => setRulesOpen(true)}>
        Estimate rules ({rules.filter((r) => stores.includes(r.store)).length})
      </Button>
    </>
  );

  return (
    <div className="flex flex-col gap-4">
      <CollapsibleSection
        id="accounting-forecast"
        title="Cash flow forecast"
        meta={`Average month ${whole(avg)} · ${typicalPct}`}
        defaultCollapsed
      >
      <Card>
        <CardHeader>
          <div className="flex flex-col gap-1">
            <CardTitle className="text-sm font-semibold text-foreground">
              Cash flow forecast · {monthLabel(full[0]?.month ?? month(today))} – {monthLabel(full.at(-1)?.month ?? month(today))}
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              Business money in − money out, owner money and transfers left out. Each estimate is a
              row in Transactions below. The ± 5% target is on money in and on money out at your
              orders a day (set them in Levers); how far orders could miss is shown on its own.
              Cash flow is the difference, so its range in dollars follows from both.
            </p>
          </div>
          <CardAction>
            <Button type="button" size="sm" variant="outline" onClick={() => setSettingsOpen(true)}>
              Forecast settings
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <StatGrid
            stats={[
              { label: "Average month", value: whole(avg), tone: tone(avg) },
              {
                label: "Weakest month",
                value: weakest ? `${whole(weakest.cashFlow)} · ${monthLabel(weakest.month)}` : "—",
                tone: tone(weakest?.cashFlow),
              },
              {
                label: "Strongest month",
                value: strongest ? `${whole(strongest.cashFlow)} · ${monthLabel(strongest.month)}` : "—",
                tone: tone(strongest?.cashFlow),
              },
              {
                label: "Money in / out at your orders a day · target ± 5%",
                value: widest ? `${typicalPct} · widest ${monthLabel(widest.month)} ${inOutLabel(widest)}` : typicalPct,
              },
            ]}
            caption={`Next ${full.length} full months · if orders miss, money in could move ${volumeText} more${Object.keys(levers).length ? " · with your what-ifs (not saved)" : ""}`}
          />
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="flex min-w-0 flex-col gap-2">
              <h3 className="text-sm font-medium text-foreground">What would narrow the range</h3>
              {narrow.length ? (
                <ul className="flex flex-col divide-y rounded-lg border">
                  {narrow.map((n) => {
                    const store = n.key.split("|")[0];
                    const act = canWrite ? actOn(n.text, store) : null;
                    return (
                      <li key={n.key} className="flex items-center justify-between gap-3 px-3 py-2">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span className="text-sm">
                            {multiStore ? `${storeName(store)}: ` : ""}
                            {n.text}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {Math.round(n.share * 100)}% of the uncertainty · ± {whole(1.645 * n.sd)} over the months
                          </span>
                        </div>
                        {act ? (
                          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={act}>
                            Add
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">Every line is committed — nothing left to pin down.</p>
              )}
            </section>
            <section className="flex min-w-0 flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium text-foreground">Levers</h3>
                {Object.keys(levers).length ? (
                  <Button type="button" size="sm" variant="ghost" onClick={() => setLevers({})}>
                    Reset what-ifs
                  </Button>
                ) : null}
              </div>
              <LeverControls inputs={inputs} months={combined.months.map((m) => m.month)} levers={levers} onChange={setLevers} />
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Lever</TableHead>
                    <TableHead>Nudge</TableHead>
                    <TableHead className="text-right">Average month</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {leverRows.map((r) => (
                    <TableRow key={`${r.key}-${r.change}`}>
                      <TableCell className="whitespace-normal">{r.label}</TableCell>
                      <TableCell className="whitespace-normal text-muted-foreground">{r.change}</TableCell>
                      <TableCell
                        className={cn(
                          "text-right tabular-nums",
                          r.delta > 0 ? "text-emerald-700 dark:text-emerald-400" : r.delta < 0 ? "text-red-700 dark:text-red-400" : "",
                        )}
                      >
                        {r.delta > 0 ? "+" : ""}
                        {whole(r.delta)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="text-xs text-muted-foreground">
                Each row re-runs the forecast with that one change. Timing levers (terms, cadence)
                move cash between months, so their effect over six months is smaller than the bill.
              </p>
            </section>
          </div>
          <TrackRecord months={trackRecord} />
        </CardContent>
      </Card>
      </CollapsibleSection>

      <AccountingLedger
        {...ledger}
        forecast={{ rows: tableRows, months, onOpen: openLine, actions }}
      />

      <LineSheet
        state={sheet}
        stores={stores}
        taxonomy={taxonomy}
        canWrite={canWrite}
        rules={rules}
        suggestions={suggestions}
        onClose={() => setSheet(null)}
        onReplace={replaceLine}
        onEditRule={(r) => {
          setSheet(null);
          setRuleDraft(r);
          setRulesOpen(true);
        }}
        onConfirm={(s) => {
          setSheet(null);
          confirmSuggestion(s);
        }}
        onEditEstimate={(e) => setSheet({ kind: "estimate", title: "Edit estimate", draft: e })}
        bandOf={(store, m) => {
          const run = runs.find((r) => r.lines.some((l) => l.store === store));
          return run ? bands(run.lines, [m])[0] : null;
        }}
      />
      <RulesSheet
        open={rulesOpen}
        onOpenChange={(o) => {
          setRulesOpen(o);
          if (!o) setRuleDraft(null);
        }}
        stores={stores}
        taxonomy={taxonomy}
        canWrite={canWrite}
        rules={rules.filter((r) => stores.includes(r.store))}
        suggestions={suggestions}
        draft={ruleDraft}
        setDraft={setRuleDraft}
        onConfirm={confirmSuggestion}
      />
      <SettingsSheet open={settingsOpen} onOpenChange={setSettingsOpen} settings={settings} canWrite={canWrite} />
    </div>
  );
}

function TrackRecord({ months }: { months: TrackRecordMonth[] }) {
  const scored = months.filter((m) => m.actual != null);
  const inRange = scored.filter((m) => m.actual! >= m.low && m.actual! <= m.high).length;
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">Track record</h3>
      {months.length ? (
        <>
          <p className="text-xs text-muted-foreground">
            {scored.length
              ? `${inRange} of ${scored.length} closed months landed inside the range`
              : "No closed month has bank data yet"}{" "}
            · each month is compared with the last forecast saved before it began
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Month</TableHead>
                <TableHead className="text-right">Forecast</TableHead>
                <TableHead className="text-right">Range</TableHead>
                <TableHead className="text-right">Actual</TableHead>
                <TableHead className="text-right">In range</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {months.map((m) => {
                const hit = m.actual != null && m.actual >= m.low && m.actual <= m.high;
                return (
                  <TableRow key={m.month}>
                    <TableCell>{monthLabel(m.month)}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(m.forecast)}</TableCell>
                    <TableCell className="whitespace-normal text-right tabular-nums text-muted-foreground">
                      {whole(m.low)} to {whole(m.high)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{m.actual == null ? "—" : whole(m.actual)}</TableCell>
                    <TableCell className="text-right">
                      {m.actual == null ? (
                        "—"
                      ) : (
                        <Badge variant={hit ? "secondary" : "destructive"}>{hit ? "Yes" : "No"}</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          The forecast is saved every night; once a month closes it shows here next to what the bank saw.
        </p>
      )}
    </section>
  );
}

function LeverControls({
  inputs,
  months,
  levers,
  onChange,
}: {
  inputs: ForecastInput[];
  /** The forecast's months, the one in progress first. */
  months: string[];
  levers: Levers;
  onChange: (l: Levers) => void;
}) {
  const s = inputs[0];
  const set = (patch: Levers) => onChange({ ...levers, ...patch });
  const field = (label: string, hint: string, control: ReactNode) => (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      <span className="text-foreground">{label}</span>
      {control}
      <span>{hint}</span>
    </label>
  );
  const num = (value: number, onValue: (n: number) => void, opts: { min: number; max: number; step: number }) => (
    <input
      type="number"
      inputMode="decimal"
      className={FIELD}
      value={Number.isFinite(value) ? value : ""}
      min={opts.min}
      max={opts.max}
      step={opts.step}
      onChange={(e) => {
        const n = Number(e.target.value);
        if (Number.isFinite(n)) onValue(Math.min(opts.max, Math.max(opts.min, n)));
      }}
    />
  );
  const perStore = <K extends "ordersPerDay" | "ticket" | "hoursPerWeek">(key: K, store: StoreId, value: NonNullable<Levers[K]>[StoreId]) =>
    set({ [key]: { ...levers[key], [store]: value } } as Levers);
  return (
    <div className="flex flex-col gap-4">
      {inputs.map((i) => {
        const base = demandBase(i);
        const rule = staffRule(i);
        const orders = levers.ordersPerDay?.[i.store] ?? {};
        const ticket = levers.ticket?.[i.store] ?? base.ticket;
        const hours = staffHoursWeek({ ...i, levers });
        return (
          <div key={i.store} className="flex min-w-0 flex-col gap-2">
            {inputs.length > 1 ? <h4 className="text-xs font-medium text-foreground">{storeName(i.store)}</h4> : null}
            <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
              <span className="text-foreground">Orders a day, by month</span>
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
                {months.map((m) => (
                  <label key={m} className="flex min-w-0 flex-col gap-1">
                    <span>{monthLabel(m)}</span>
                    {num(Math.round(orders[m] ?? base.ordersPerDay), (n) => perStore("ordersPerDay", i.store, { ...orders, [m]: n }), { min: 0, max: 1000, step: 1 })}
                  </label>
                ))}
              </div>
              <span>{`Starts at ${Math.round(base.ordersPerDay)} a day, the Labor page forecast. ${monthLabel(months[0])} is the days still ahead.`}</span>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {field(
                "Average order ($)",
                `$${base.ticket.toFixed(2)} over the last 4 weeks`,
                num(Math.round(ticket * 100) / 100, (n) => perStore("ticket", i.store, n), { min: 0, max: 200, step: 0.25 }),
              )}
              {field(
                "Staff hours a week",
                levers.hoursPerWeek?.[i.store] != null
                  ? "your hours, for every day not yet worked"
                  : rule.kind === "cap"
                    ? `the Labor page's ${Math.round((i.staffing.laborCapPct ?? 0) * 100)}% cap on these sales — moves with orders until you set it`
                    : rule.kind === "schedule"
                      ? "the last published ADP week"
                      : "the last 4 weeks worked",
                num(Math.round(hours), (n) => perStore("hoursPerWeek", i.store, n), { min: 0, max: 1000, step: 5 }),
              )}
            </div>
          </div>
        );
      })}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      {field(
        "Austin's HQ share",
        "% of each HQ frozen invoice",
        num(levers.splitAustinPct ?? s.settings.hqSplitAustinPct, (n) => set({ splitAustinPct: n }), { min: 0, max: 100, step: 5 }),
      )}
      {field(
        "Dry goods every",
        "months between HQ dry-goods orders",
        num(levers.dryGoodsEveryMonths ?? s.settings.dryGoodsEveryMonths, (n) => set({ dryGoodsEveryMonths: n }), { min: 1, max: 12, step: 1 }),
      )}
      {field(
        "HQ payment terms",
        "business days after delivery",
        num(levers.termsBusinessDays ?? s.settings.hqTermsBusinessDays, (n) => set({ termsBusinessDays: n }), { min: 0, max: 60, step: 1 }),
      )}
      </div>
    </div>
  );
}

function CategoryFields({
  taxonomy,
  categoryId,
  subcategoryId,
  onChange,
  disabled,
}: {
  taxonomy: TaxonomyOption[];
  categoryId: string;
  subcategoryId: string | null;
  onChange: (c: string, s: string | null) => void;
  disabled: boolean;
}) {
  const parents = taxonomy.filter((t) => !t.parent_id && !t.exclude_from_accounting);
  const children = taxonomy.filter((t) => t.parent_id === categoryId);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-xs">
        Category
        <select className={FIELD} value={categoryId} disabled={disabled} onChange={(e) => onChange(e.target.value, null)}>
          <option value="">Pick a category…</option>
          {parents.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs">
        Subcategory
        <select
          className={FIELD}
          value={subcategoryId ?? ""}
          disabled={disabled || !children.length}
          onChange={(e) => onChange(categoryId, e.target.value || null)}
        >
          <option value="">—</option>
          {children.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** Signed dollars as a money in / out toggle plus a positive amount. */
function AmountField({ cents, onChange, disabled }: { cents: number; onChange: (c: number) => void; disabled: boolean }) {
  const out = cents <= 0;
  const [text, setText] = useState(cents ? (Math.abs(cents) / 100).toFixed(2) : "");
  const apply = (t: string, isOut: boolean) => {
    const n = Math.round(Number(t) * 100);
    onChange(Number.isFinite(n) ? (isOut ? -Math.abs(n) : Math.abs(n)) : 0);
  };
  return (
    <div className="flex flex-col gap-1 text-xs">
      Amount
      <div className="flex gap-2">
        <div className="flex items-center gap-1 rounded-md bg-secondary p-0.5">
          {[
            { v: true, label: "Money out" },
            { v: false, label: "Money in" },
          ].map((o) => (
            <button
              key={o.label}
              type="button"
              disabled={disabled}
              className={cn(
                "min-h-10 rounded-md px-2.5 text-xs font-medium sm:min-h-8",
                out === o.v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => apply(text, o.v)}
            >
              {o.label}
            </button>
          ))}
        </div>
        <input
          type="number"
          inputMode="decimal"
          min={0}
          step="0.01"
          className={cn(FIELD, "w-full")}
          placeholder="0.00"
          value={text}
          disabled={disabled}
          onChange={(e) => {
            setText(e.target.value);
            apply(e.target.value, out);
          }}
        />
      </div>
    </div>
  );
}

function StoreField({ stores, value, onChange, disabled }: { stores: StoreId[]; value: StoreId; onChange: (s: StoreId) => void; disabled: boolean }) {
  if (stores.length < 2) return null;
  return (
    <label className="flex flex-col gap-1 text-xs">
      Store
      <select className={FIELD} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as StoreId)}>
        {stores.map((s) => (
          <option key={s} value={s}>
            {storeName(s)}
          </option>
        ))}
      </select>
    </label>
  );
}

function LineSheet({
  state,
  stores,
  taxonomy,
  canWrite,
  rules,
  suggestions,
  onClose,
  onReplace,
  onEditRule,
  onConfirm,
  onEditEstimate,
  bandOf,
}: {
  state: SheetState;
  stores: StoreId[];
  taxonomy: TaxonomyOption[];
  canWrite: boolean;
  rules: CashRule[];
  suggestions: Suggestion[];
  onClose: () => void;
  onReplace: (l: CashLine) => void;
  onEditRule: (r: RuleDraft) => void;
  onConfirm: (s: Suggestion) => void;
  onEditEstimate: (e: EstimateDraft) => void;
  bandOf: (store: string, month: string) => { low: number; high: number } | null;
}) {
  const { isPending, error, run } = useConsoleAction();
  const [draft, setDraft] = useState<EstimateDraft | null>(null);
  const editing = state?.kind === "estimate" ? (draft ?? state.draft) : null;
  const close = () => {
    setDraft(null);
    onClose();
  };
  const line = state?.kind === "line" ? state.line : null;
  const rule = line?.ruleId ? rules.find((r) => r.id === line.ruleId) : undefined;
  const suggestion = line?.source === "detected" ? suggestions.find((s) => s.store === line.store && s.name === line.name) : undefined;
  const band = line ? bandOf(line.store, line.month) : null;

  async function save() {
    if (!editing) return;
    const ack = await run(() => saveCashEstimateAction(editing));
    if (ack.ok) close();
  }

  async function remove(id: string) {
    const ack = await run(() => deleteCashEstimateAction(id));
    if (ack.ok) close();
  }

  return (
    <Sheet open={state != null} onOpenChange={(o) => (o ? null : close())}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{line ? line.name : state?.kind === "estimate" ? state.title : ""}</SheetTitle>
          <SheetDescription>
            {line
              ? `${storeName(line.store)} · ${line.date} · estimate, not in the bank yet`
              : "Estimates are saved with your name and time; editing adds a new version."}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-6">
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          {line ? (
            <>
              <div className="flex flex-col gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-lg font-semibold tabular-nums">{whole(line.amount)}</span>
                  <Badge variant={line.certainty === "committed" ? "secondary" : "outline"} title={CERTAINTY[line.certainty].hint}>
                    {CERTAINTY[line.certainty].label}
                  </Badge>
                </div>
                {line.sd > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Range for this line: {whole(line.amount - 1.645 * line.sd)} to {whole(line.amount + 1.645 * line.sd)}
                  </p>
                ) : null}
                <p className="text-xs">{line.basis}</p>
                {band ? (
                  <p className="text-xs text-muted-foreground">
                    {storeName(line.store)} {monthLabel(line.month)}: {whole(band.low)} to {whole(band.high)} (forecast part)
                  </p>
                ) : null}
              </div>
              {canWrite ? (
                <div className="flex flex-wrap gap-2">
                  {line.estimateId ? (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        onClick={() =>
                          onEditEstimate({
                            id: line.estimateId,
                            store: line.store,
                            date: line.date,
                            amountCents: Math.round(line.amount * 100),
                            categoryId: line.categoryId,
                            subcategoryId: line.subcategoryId,
                            name: line.name,
                            note: line.basis === "Entered on the Accounting page" ? null : line.basis,
                          })
                        }
                      >
                        Edit
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 sm:min-h-8"
                        disabled={isPending}
                        onClick={() => void remove(line.estimateId!)}
                      >
                        Delete
                      </Button>
                    </>
                  ) : rule ? (
                    <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onEditRule(rule)}>
                      Edit rule
                    </Button>
                  ) : (
                    <>
                      <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onReplace(line)}>
                        Replace with what you know
                      </Button>
                      {suggestion ? (
                        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => onConfirm(suggestion)}>
                          Confirm as a monthly rule
                        </Button>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </>
          ) : editing ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              {state?.kind === "estimate" && state.replaces ? (
                <p className="rounded-md border bg-muted/30 px-3 py-2 text-xs">
                  Replaces the forecast line “{state.replaces.name}” ({whole(state.replaces.amount)} on {state.replaces.date}). Add
                  more for installments.
                </p>
              ) : null}
              <StoreField stores={stores} value={editing.store} disabled={isPending} onChange={(s) => setDraft({ ...editing, store: s })} />
              <label className="flex flex-col gap-1 text-xs">
                Date
                <input
                  type="date"
                  className={FIELD}
                  value={editing.date}
                  disabled={isPending}
                  onChange={(e) => setDraft({ ...editing, date: e.target.value })}
                />
              </label>
              <AmountField cents={editing.amountCents} disabled={isPending} onChange={(c) => setDraft({ ...editing, amountCents: c })} />
              <CategoryFields
                taxonomy={taxonomy}
                categoryId={editing.categoryId}
                subcategoryId={editing.subcategoryId}
                disabled={isPending}
                onChange={(c, s) => setDraft({ ...editing, categoryId: c, subcategoryId: s })}
              />
              <label className="flex flex-col gap-1 text-xs">
                Name
                <input
                  className={FIELD}
                  value={editing.name}
                  placeholder="e.g. HQ order — installment 1 of 3"
                  disabled={isPending}
                  onChange={(e) => setDraft({ ...editing, name: e.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs">
                Note
                <input
                  className={FIELD}
                  value={editing.note ?? ""}
                  placeholder="Where this number comes from"
                  disabled={isPending}
                  onChange={(e) => setDraft({ ...editing, note: e.target.value || null })}
                />
              </label>
              <div className="flex gap-2">
                <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={isPending || !editing.categoryId || !editing.amountCents}>
                  {isPending ? "Saving…" : "Save estimate"}
                </Button>
                <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={close}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RulesSheet({
  open,
  onOpenChange,
  stores,
  taxonomy,
  canWrite,
  rules,
  suggestions,
  draft,
  setDraft,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  stores: StoreId[];
  taxonomy: TaxonomyOption[];
  canWrite: boolean;
  rules: CashRule[];
  suggestions: Suggestion[];
  draft: RuleDraft | null;
  setDraft: (r: RuleDraft | null) => void;
  onConfirm: (s: Suggestion) => void;
}) {
  const { isPending, error, run } = useConsoleAction();
  const blank: RuleDraft = {
    store: stores[0],
    name: "",
    categoryId: "",
    subcategoryId: null,
    counterparty: null,
    amountCents: 0,
    everyMonths: 1,
    dayOfMonth: 1,
    startDate: null,
    endDate: null,
    enabled: true,
  };

  async function save(r: RuleDraft) {
    const ack = await run(() => saveCashRuleAction(r));
    if (ack.ok) setDraft(null);
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>Estimate rules</SheetTitle>
          <SheetDescription>
            Bills you know repeat — a rule makes them committed and replaces the bill the bank
            history suggests. Every change is kept as a new version.
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-5 px-4 pb-6">
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          {draft ? (
            <form
              className="flex flex-col gap-3 rounded-lg border p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void save(draft);
              }}
            >
              <h3 className="text-sm font-medium">{draft.id ? "Edit rule" : "New rule"}</h3>
              <StoreField stores={stores} value={draft.store} disabled={isPending} onChange={(s) => setDraft({ ...draft, store: s })} />
              <label className="flex flex-col gap-1 text-xs">
                Name
                <input className={FIELD} value={draft.name} disabled={isPending} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <AmountField key={draft.id ?? draft.name} cents={draft.amountCents} disabled={isPending} onChange={(c) => setDraft({ ...draft, amountCents: c })} />
              <CategoryFields
                taxonomy={taxonomy}
                categoryId={draft.categoryId}
                subcategoryId={draft.subcategoryId}
                disabled={isPending}
                onChange={(c, s) => setDraft({ ...draft, categoryId: c, subcategoryId: s })}
              />
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs">
                  Every (months)
                  <input
                    type="number"
                    min={1}
                    max={12}
                    className={FIELD}
                    value={draft.everyMonths}
                    disabled={isPending}
                    onChange={(e) => setDraft({ ...draft, everyMonths: Math.round(Number(e.target.value)) })}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  On day
                  <input
                    type="number"
                    min={1}
                    max={31}
                    className={FIELD}
                    value={draft.dayOfMonth}
                    disabled={isPending}
                    onChange={(e) => setDraft({ ...draft, dayOfMonth: Math.round(Number(e.target.value)) })}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  From
                  <input
                    type="date"
                    className={FIELD}
                    value={draft.startDate ?? ""}
                    disabled={isPending}
                    onChange={(e) => setDraft({ ...draft, startDate: e.target.value || null })}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  Until (optional)
                  <input
                    type="date"
                    className={FIELD}
                    value={draft.endDate ?? ""}
                    disabled={isPending}
                    onChange={(e) => setDraft({ ...draft, endDate: e.target.value || null })}
                  />
                </label>
              </div>
              <label className="flex flex-col gap-1 text-xs">
                Bank name it replaces (empty = a new bill on top of what the bank shows)
                <input
                  className={FIELD}
                  value={draft.counterparty ?? ""}
                  placeholder="e.g. Nineteen Hundred"
                  disabled={isPending}
                  onChange={(e) => setDraft({ ...draft, counterparty: e.target.value || null })}
                />
              </label>
              <div className="flex gap-2">
                <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={!canWrite || isPending || !draft.categoryId || !draft.amountCents}>
                  {isPending ? "Saving…" : "Save rule"}
                </Button>
                <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={() => setDraft(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : canWrite ? (
            <Button type="button" size="sm" variant="outline" className="min-h-11 self-start sm:min-h-8" onClick={() => setDraft(blank)}>
              Add rule
            </Button>
          ) : null}

          {suggestions.length ? (
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">Seen in the bank — confirm to make them committed</h3>
              <ul className="flex flex-col divide-y rounded-lg border">
                {suggestions.map((s) => (
                  <li key={`${s.store}-${s.key}`} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm">{s.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {stores.length > 1 ? `${storeName(s.store)} · ` : ""}
                        {whole(s.amountCents / 100)} · around day {Math.round(s.dayOfMonth)} ·{" "}
                        {s.months > 1 ? `${s.months} of the last 3 months` : "since opening"}
                      </span>
                    </div>
                    {canWrite ? (
                      <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => onConfirm(s)}>
                        Confirm
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-medium">Rules ({rules.length})</h3>
            {rules.length ? (
              <ul className="flex flex-col divide-y rounded-lg border">
                {rules.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="flex flex-col gap-0.5">
                      <span className={cn("text-sm", !r.enabled && "text-muted-foreground line-through")}>{r.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {stores.length > 1 ? `${storeName(r.store)} · ` : ""}
                        {whole(r.amountCents / 100)} every {r.everyMonths === 1 ? "month" : `${r.everyMonths} months`} on day{" "}
                        {r.dayOfMonth}
                        {r.startDate ? ` · from ${r.startDate}` : ""}
                        {r.endDate ? ` until ${r.endDate}` : ""}
                      </span>
                    </div>
                    {canWrite ? (
                      <div className="flex items-center gap-2">
                        <Switch
                          checked={r.enabled}
                          disabled={isPending}
                          aria-label={`${r.enabled ? "Turn off" : "Turn on"} ${r.name}`}
                          onCheckedChange={(v) => void run(() => saveCashRuleAction({ ...r, enabled: v }))}
                        />
                        <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={() => setDraft(r)}>
                          Edit
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No rules yet.</p>
            )}
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function SettingsSheet({
  open,
  onOpenChange,
  settings,
  canWrite,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  settings: CashSettings;
  canWrite: boolean;
}) {
  const { isPending, error, run } = useConsoleAction();
  const [draft, setDraft] = useState<CashSettings>(settings);
  const changed: Partial<CashSettings> = {};
  for (const k of ["hqSplitAustinPct", "hqTermsBusinessDays", "dryGoodsEveryMonths", "dryGoodsLastOrder", "runCostCents", "depositLagDays"] as const) {
    if (draft[k] !== settings[k]) (changed as Record<string, unknown>)[k] = draft[k];
  }
  const dry = Object.fromEntries(
    Object.entries(draft.dryGoodsCents).filter(([s, c]) => settings.dryGoodsCents[s as StoreId] !== c),
  );
  if (Object.keys(dry).length) changed.dryGoodsCents = dry as CashSettings["dryGoodsCents"];
  const numField = (label: string, hint: string, value: number, onValue: (n: number) => void, step = 1) => (
    <label className="flex flex-col gap-1 text-xs">
      {label}
      <input
        type="number"
        step={step}
        className={FIELD}
        value={value}
        disabled={!canWrite || isPending}
        onChange={(e) => onValue(Number(e.target.value))}
      />
      <span className="text-muted-foreground">{hint}</span>
    </label>
  );
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (o) setDraft(settings);
        onOpenChange(o);
      }}
    >
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Forecast settings</SheetTitle>
          <SheetDescription>How HQ bills are split and paid. Saved for everyone; each change keeps the old value.</SheetDescription>
        </SheetHeader>
        <form
          className="flex flex-col gap-3 px-4 pb-6"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => setCashSettingsAction(changed)).then((ack) => (ack.ok ? onOpenChange(false) : null));
          }}
        >
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          {numField("Austin's share of HQ frozen invoices (%)", "Houston pays the rest — how the bank payments are split", draft.hqSplitAustinPct, (n) =>
            setDraft({ ...draft, hqSplitAustinPct: n }),
          )}
          {numField("HQ payment terms (business days)", "From delivery to payment, unless you enter installments", draft.hqTermsBusinessDays, (n) =>
            setDraft({ ...draft, hqTermsBusinessDays: n }),
          )}
          {numField("Dry goods every (months)", "Between HQ dry-goods orders", draft.dryGoodsEveryMonths, (n) => setDraft({ ...draft, dryGoodsEveryMonths: n }))}
          <label className="flex flex-col gap-1 text-xs">
            Last dry-goods order
            <input
              type="date"
              className={FIELD}
              value={draft.dryGoodsLastOrder}
              disabled={!canWrite || isPending}
              onChange={(e) => setDraft({ ...draft, dryGoodsLastOrder: e.target.value })}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            {(Object.keys(draft.dryGoodsCents) as StoreId[]).map((s) => (
              <div key={s}>
                {numField(
                  `${storeName(s)} dry goods ($)`,
                  "Each order",
                  draft.dryGoodsCents[s] / 100,
                  (n) => setDraft({ ...draft, dryGoodsCents: { ...draft.dryGoodsCents, [s]: Math.round(n * 100) } }),
                  0.01,
                )}
              </div>
            ))}
          </div>
          {numField("Houston → Austin run ($)", "Each run, paid by Austin", draft.runCostCents / 100, (n) => setDraft({ ...draft, runCostCents: Math.round(n * 100) }), 0.01)}
          {numField("Deposit lag (days)", "Sales day to bank deposit", draft.depositLagDays, (n) => setDraft({ ...draft, depositLagDays: n }))}
          <Button type="submit" size="sm" className="min-h-11 self-start sm:min-h-8" disabled={!canWrite || isPending || !Object.keys(changed).length}>
            {isPending ? "Saving…" : "Save settings"}
          </Button>
        </form>
      </SheetContent>
    </Sheet>
  );
}
