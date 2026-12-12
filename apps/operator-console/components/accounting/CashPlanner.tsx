"use client";

import { useDeferredValue, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  averageCashFlow,
  cashflowForecast,
  combine,
  demandBase,
  foodPctOf,
  monthPlan,
  solveGoal,
  type ForecastInput,
  type GoalLever,
  type LaborLever,
  type Levers,
  type MonthBand,
} from "@/lib/cashflow/forecast";
import { STORE_DISPLAY, type StoreId } from "@/lib/config/stores";
import { formatBucket } from "@/lib/filters/range";
import { cn } from "@/lib/utils";

type Mode = "levers" | "goal";
type Unit = LaborLever["kind"];
type Scope = "both" | StoreId;

const storeName = (s: string) => STORE_DISPLAY[s] ?? s;
const monthShort = (m: string) => formatBucket(`${m}-01`, "month").split(" ")[0];
const month = (d: string) => d.slice(0, 7);
const daysIn = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();

/** −$48.8k / +$950: compact, signed, with a real minus. */
function money(n: number, signed = false): string {
  const a = Math.abs(n);
  const body = a >= 1000 ? `$${(a / 1000).toFixed(1)}k` : `$${Math.round(a)}`;
  return n < -0.5 ? `−${body}` : signed && n > 0.5 ? `+${body}` : body;
}

const toneText = (n: number) =>
  n > 0.5 ? "text-emerald-700 dark:text-emerald-400" : n < -0.5 ? "text-red-700 dark:text-red-400" : "text-muted-foreground";

const run = (inputs: ForecastInput[], levers: Levers) => combine(inputs.map((i) => cashflowForecast({ ...i, levers }))).months;

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="flex w-fit items-center gap-1 rounded-lg border border-border p-0.5" role="radiogroup" aria-label={label}>
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={cn(
            "h-7 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-9",
            value === v ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function Slider({
  value,
  min,
  max,
  step,
  onChange,
  label,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (n: number) => void;
  label: string;
}) {
  return (
    <input
      type="range"
      aria-label={label}
      className="h-6 w-full cursor-pointer accent-primary max-md:h-9"
      value={Math.min(max, Math.max(min, value))}
      min={min}
      max={max}
      step={step}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

function Cell({
  value,
  onChange,
  set,
  step,
  label,
  sub,
}: {
  value: number;
  onChange: (n: number) => void;
  /** The operator changed this month. */
  set: boolean;
  step: number;
  label: string;
  sub?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col items-stretch gap-0.5">
      <input
        type="number"
        inputMode="decimal"
        aria-label={label}
        step={step}
        min={0}
        value={Number.isFinite(value) ? Math.round(value / step) * step : ""}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (e.target.value !== "" && Number.isFinite(n) && n >= 0) onChange(n);
        }}
        className={cn(
          "h-9 w-full rounded-md border px-1 text-center text-sm tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          set ? "border-primary/40 bg-primary/5 font-semibold text-foreground" : "bg-background text-muted-foreground",
        )}
      />
      {sub ? <span className="truncate text-center text-[11px] text-muted-foreground tabular-nums">{sub}</span> : null}
    </div>
  );
}

/** One month's cash flow: the number, a bar from zero, and the change from the forecast. */
function MonthTile({ label, value, base, scale, strong }: { label: string; value: number; base: number; scale: number; strong?: boolean }) {
  const delta = value - base;
  const h = scale > 0 ? Math.min(100, (Math.abs(value) / scale) * 100) : 0;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1 rounded-lg border p-2", strong && "bg-muted/40")}>
      <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
      <span className={cn("text-sm font-semibold tabular-nums", toneText(value))}>{money(value)}</span>
      <div className="relative h-14" aria-hidden>
        <div className="absolute inset-x-0 top-1/2 h-px bg-border" />
        <div
          className={cn(
            "absolute left-1/2 w-4 -translate-x-1/2 transition-all duration-300",
            value >= 0 ? "rounded-t-sm" : "rounded-b-sm",
            value >= 0 ? "bottom-1/2 bg-emerald-500/80" : "top-1/2 bg-red-500/70",
          )}
          style={{ height: `${h / 2}%` }}
        />
      </div>
      <span className={cn("text-[11px] tabular-nums", Math.abs(delta) > 0.5 ? toneText(delta) : "text-transparent")}>
        {Math.abs(delta) > 0.5 ? `${money(delta, true)} vs forecast` : "·"}
      </span>
    </div>
  );
}

/** Each changed lever's share of the move from the forecast's average month to the plan's, in order. */
function bridge(inputs: ForecastInput[], levers: Levers, today: string): { label: string; delta: number }[] {
  const steps: { label: string; patch: (lv: Levers) => Levers }[] = [];
  for (const i of inputs) {
    const s = i.store;
    const name = inputs.length > 1 ? `${storeName(s)} ` : "";
    if (levers.ordersPerDay?.[s])
      steps.push({ label: `${name}orders`, patch: (lv) => ({ ...lv, ordersPerDay: { ...lv.ordersPerDay, [s]: levers.ordersPerDay![s] } }) });
    if (levers.ticket?.[s] != null)
      steps.push({ label: `${name}average order`, patch: (lv) => ({ ...lv, ticket: { ...lv.ticket, [s]: levers.ticket![s] } }) });
    if (levers.labor?.[s]) steps.push({ label: `${name}labor`, patch: (lv) => ({ ...lv, labor: { ...lv.labor, [s]: levers.labor![s] } }) });
    if (levers.foodPct?.[s] != null)
      steps.push({ label: `${name}food & supplies`, patch: (lv) => ({ ...lv, foodPct: { ...lv.foodPct, [s]: levers.foodPct![s] } }) });
  }
  let lv: Levers = {};
  let prev = averageCashFlow(run(inputs, lv), today);
  return steps.map((st) => {
    lv = st.patch(lv);
    const cur = averageCashFlow(run(inputs, lv), today);
    const delta = cur - prev;
    prev = cur;
    return { label: st.label, delta };
  });
}

const GOAL_LEVERS: [GoalLever, string][] = [
  ["orders", "Orders a day"],
  ["ticket", "Average order"],
  ["labor", "Labor %"],
  ["food", "Food %"],
];

export function CashPlanner({
  inputs,
  today,
  levers,
  onChange,
  base,
  now,
}: {
  inputs: ForecastInput[];
  today: string;
  levers: Levers;
  onChange: (l: Levers) => void;
  /** The forecast's months without levers, and with them. */
  base: MonthBand[];
  now: MonthBand[];
}) {
  const [mode, setMode] = useState<Mode>("levers");
  const [units, setUnits] = useState<Partial<Record<StoreId, Unit>>>({});
  const [target, setTarget] = useState(0);
  const [scope, setScope] = useState<Scope>("both");
  const [goalLever, setGoalLever] = useState<GoalLever>("orders");
  const months = now.map((m) => m.month).filter((m) => m > month(today));
  const changed = Object.keys(levers).length > 0;

  const deferred = useDeferredValue(levers);
  const steps = useMemo(() => bridge(inputs, deferred, today), [inputs, deferred, today]);

  const goalIn = useDeferredValue({ target, scope, goalLever, levers });
  const goal = useMemo(
    () =>
      mode === "goal"
        ? solveGoal(inputs, goalIn.levers, {
            target: goalIn.target,
            lever: goalIn.goalLever,
            stores: goalIn.scope === "both" ? inputs.map((i) => i.store) : [goalIn.scope],
            today,
          })
        : null,
    [mode, inputs, goalIn, today],
  );
  const preview = useMemo(() => (goal ? run(inputs, goal.levers) : now), [goal, inputs, now]);

  const cf = (bands: MonthBand[], m: string) => bands.find((b) => b.month === m)?.cashFlow ?? 0;
  const shown = mode === "goal" ? preview : now;
  const scale = Math.max(1, ...months.flatMap((m) => [Math.abs(cf(base, m)), Math.abs(cf(shown, m))]));
  const avgBase = averageCashFlow(base, today);
  const avgShown = averageCashFlow(shown, today);

  const cols = { gridTemplateColumns: `minmax(10.5rem, 1.3fr) repeat(${months.length}, minmax(5.25rem, 1fr))` };

  const setStore = <K extends "ordersPerDay" | "labor">(key: K, store: StoreId, value: NonNullable<Levers[K]>[StoreId]) =>
    onChange({ ...levers, [key]: { ...levers[key], [store]: value } });
  const setOne = <K extends "ticket" | "foodPct">(key: K, store: StoreId, value: number) =>
    onChange({ ...levers, [key]: { ...levers[key], [store]: value } });

  const row = (label: ReactNode, control: ReactNode, cells: ReactNode) => (
    <div className="grid items-start gap-2 py-2" style={cols}>
      <div className="sticky left-0 z-10 flex min-w-0 flex-col gap-1.5 bg-card pr-2 text-xs">
        {label}
        {control}
      </div>
      {cells}
    </div>
  );
  const span = (node: ReactNode) => (
    <div className="flex min-w-0 items-center gap-3 self-center" style={{ gridColumn: `span ${months.length}` }}>
      {node}
    </div>
  );

  const goalStores = scope === "both" ? inputs : inputs.filter((i) => i.store === scope);
  const goalText = (() => {
    if (!goal) return null;
    const plan = (i: ForecastInput) => months.map((m) => monthPlan({ ...i, levers: goal.levers }, m));
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
    switch (goal.lever) {
      case "orders":
        return `${goalStores.map((i) => `${storeName(i.store)} ${Math.round(avg(plan(i).map((p) => p.orders)))} orders a day`).join(", ")} (${goal.x >= 1 ? "+" : "−"}${Math.round(Math.abs(goal.x - 1) * 100)}% on each month)`;
      case "ticket":
        return `${goalStores.map((i) => `${storeName(i.store)} $${plan(i)[0].ticket.toFixed(2)} average order`).join(", ")} (${goal.x >= 1 ? "+" : "−"}${Math.round(Math.abs(goal.x - 1) * 100)}%)`;
      case "labor":
        return `Labor at ${goal.x.toFixed(1)}% of sales every month (${goalStores.map((i) => `${storeName(i.store)} ~${Math.round(avg(plan(i).map((p) => p.hoursPerWeek)))} h a week`).join(", ")})`;
      case "food":
        return `Food & supplies at ${goal.x.toFixed(1)}% of sales`;
      default: {
        const never: never = goal.lever;
        return never;
      }
    }
  })();

  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border p-3" data-testid="cash-planner">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <h3 className="text-sm font-semibold text-foreground">Plan the months ahead</h3>
          <p className="text-xs text-muted-foreground">
            {mode === "levers"
              ? "Move a lever and every line that follows it — deposits, sales tax, food, HQ tubs, payroll — moves with it. Nothing is saved."
              : "Pick a goal for the average month and one lever; this finds the value that gets there, on top of the levers you've set."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Segmented<Mode>
            label="Planner mode"
            value={mode}
            onChange={setMode}
            options={[
              ["levers", "Try levers"],
              ["goal", "Hit a goal"],
            ]}
          />
          {changed ? (
            <Button type="button" size="sm" variant="ghost" onClick={() => onChange({})}>
              Reset
            </Button>
          ) : null}
        </div>
      </div>

      <div className="overflow-x-auto">
        <div className="min-w-fit">
          <div className="grid gap-2" style={cols}>
            <div className="sticky left-0 z-10 bg-card">
              <MonthTile label="Average month" value={avgShown} base={avgBase} scale={scale} strong />
            </div>
            {months.map((m) => (
              <MonthTile key={m} label={monthShort(m)} value={cf(shown, m)} base={cf(base, m)} scale={scale} />
            ))}
          </div>

          {mode === "levers" && steps.length ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs" aria-label="What each lever adds">
              <span className="rounded-md bg-muted px-2 py-1 tabular-nums">Forecast {money(avgBase)}</span>
              {steps.map((s) => (
                <span key={s.label} className={cn("rounded-md border px-2 py-1 tabular-nums", toneText(s.delta))}>
                  {s.label} {money(s.delta, true)}
                </span>
              ))}
              <span className={cn("rounded-md bg-muted px-2 py-1 font-semibold tabular-nums", toneText(avgShown))}>
                Your plan {money(avgShown)} a month
              </span>
            </div>
          ) : null}

          {mode === "levers" ? (
            <div className="mt-1 flex flex-col divide-y">
              {inputs.map((i) => {
                const d = demandBase(i);
                const plans = months.map((m) => monthPlan({ ...i, levers }, m));
                const basePlans = months.map((m) => monthPlan({ ...i, levers: {} }, m));
                const unit: Unit = units[i.store] ?? "pct";
                const ordersSet = levers.ordersPerDay?.[i.store] ?? {};
                const laborSet = levers.labor?.[i.store] ?? {};
                const allOrders = Math.round(plans.reduce((a, p) => a + p.orders, 0) / (plans.length || 1));
                const allLabor = unit === "pct" ? plans[0]?.laborPct ?? 0 : plans[0]?.hoursPerWeek ?? 0;
                const food = foodPctOf({ ...i, levers });
                const baseFood = foodPctOf({ ...i, levers: {} });
                const baseLabor = basePlans[0];
                const storeAvg = averageCashFlow(run([i], levers), today);
                return (
                  <div key={i.store} className="flex flex-col py-2">
                    <div className="flex items-baseline justify-between gap-2 pt-1">
                      <h4 className="text-sm font-medium text-foreground">{storeName(i.store)}</h4>
                      <span className={cn("text-xs tabular-nums", toneText(storeAvg))}>average month {money(storeAvg)}</span>
                    </div>
                    {row(
                      <span className="font-medium text-foreground">Orders a day</span>,
                      <>
                        <Slider
                          label={`${storeName(i.store)} orders a day, every month`}
                          value={allOrders}
                          min={0}
                          max={Math.max(150, Math.round(d.ordersPerDay * 3))}
                          step={1}
                          onChange={(n) => setStore("ordersPerDay", i.store, Object.fromEntries(months.map((m) => [m, n])))}
                        />
                        <span className="text-muted-foreground">Labor page forecast {Math.round(d.ordersPerDay)} · slide for every month</span>
                      </>,
                      months.map((m, j) => (
                        <Cell
                          key={m}
                          label={`${storeName(i.store)} orders a day in ${monthShort(m)}`}
                          value={plans[j].orders}
                          step={1}
                          set={ordersSet[m] != null}
                          onChange={(n) => setStore("ordersPerDay", i.store, { ...ordersSet, [m]: n })}
                          sub={`${money(plans[j].sales * daysIn(m))} sales`}
                        />
                      )),
                    )}
                    {row(
                      <span className="font-medium text-foreground">Average order</span>,
                      <span className="text-muted-foreground">
                        ${d.ticket.toFixed(2)} over the last 4 weeks
                        {inputs
                          .filter((o) => o.store !== i.store)
                          .map((o) => ` · ${storeName(o.store)} $${demandBase(o).ticket.toFixed(2)}`)
                          .join("")}
                      </span>,
                      span(
                        <>
                          <Slider
                            label={`${storeName(i.store)} average order`}
                            value={plans[0]?.ticket ?? d.ticket}
                            min={5}
                            max={30}
                            step={0.25}
                            onChange={(n) => setOne("ticket", i.store, n)}
                          />
                          <span className={cn("w-16 shrink-0 text-right text-sm tabular-nums", levers.ticket?.[i.store] != null && "font-semibold")}>
                            ${(plans[0]?.ticket ?? d.ticket).toFixed(2)}
                          </span>
                        </>,
                      ),
                    )}
                    {row(
                      <span className="font-medium text-foreground">Labor</span>,
                      <>
                        <Segmented<Unit>
                          label={`${storeName(i.store)} labor as`}
                          value={unit}
                          onChange={(u) => setUnits({ ...units, [i.store]: u })}
                          options={[
                            ["pct", "% of sales"],
                            ["hours", "Hours a week"],
                          ]}
                        />
                        <Slider
                          label={`${storeName(i.store)} labor, every month`}
                          value={allLabor}
                          min={unit === "pct" ? 5 : 0}
                          max={unit === "pct" ? 60 : 400}
                          step={unit === "pct" ? 0.5 : 5}
                          onChange={(n) =>
                            setStore("labor", i.store, Object.fromEntries(months.map((m) => [m, { kind: unit, value: n }])))
                          }
                        />
                        <span className="text-muted-foreground">
                          {baseLabor?.labor === "cap"
                            ? `Labor page cap ${Math.round((i.staffing.laborCapPct ?? 0) * 100)}%; punches run over the schedule, so ${Math.round(baseLabor.laborPct)}%`
                            : `No cap on the Labor page: the ADP schedule, ${Math.round(baseLabor?.hoursPerWeek ?? 0)} h a week, is ${Math.round(baseLabor?.laborPct ?? 0)}% of sales`}
                        </span>
                      </>,
                      months.map((m, j) => {
                        const p = plans[j];
                        return (
                          <Cell
                            key={m}
                            label={`${storeName(i.store)} labor in ${monthShort(m)}`}
                            value={unit === "pct" ? p.laborPct : p.hoursPerWeek}
                            step={unit === "pct" ? 0.5 : 1}
                            set={laborSet[m] != null}
                            onChange={(n) => setStore("labor", i.store, { ...laborSet, [m]: { kind: unit, value: n } })}
                            sub={unit === "pct" ? `${Math.round(p.hoursPerWeek)} h a week` : `${Math.round(p.laborPct)}% of sales`}
                          />
                        );
                      }),
                    )}
                    {row(
                      <span className="font-medium text-foreground">Food &amp; supplies</span>,
                      <span className="text-muted-foreground">{baseFood.toFixed(1)}% of sales lately · HQ tubs are their own line</span>,
                      span(
                        <>
                          <Slider
                            label={`${storeName(i.store)} food and supplies, % of sales`}
                            value={food}
                            min={10}
                            max={50}
                            step={0.5}
                            onChange={(n) => setOne("foodPct", i.store, n)}
                          />
                          <span className={cn("w-16 shrink-0 text-right text-sm tabular-nums", levers.foodPct?.[i.store] != null && "font-semibold")}>
                            {food.toFixed(1)}%
                          </span>
                        </>,
                      ),
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      {mode === "goal" && goal ? (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-xs">
              <span className="flex items-baseline justify-between">
                <span className="font-medium text-foreground">Average month at least</span>
                <span className={cn("text-sm font-semibold tabular-nums", toneText(target))}>{money(target)}</span>
              </span>
              <Slider label="Goal for the average month" value={target} min={-60000} max={20000} step={1000} onChange={setTarget} />
              <span className="flex flex-wrap gap-1.5">
                {[
                  [0, "Break even"],
                  [-10000, "−$10k"],
                  [-20000, "−$20k"],
                  [5000, "+$5k"],
                ].map(([v, t]) => (
                  <Button key={t} type="button" size="sm" variant={target === v ? "secondary" : "outline"} className="h-7 max-md:h-9" onClick={() => setTarget(v as number)}>
                    {t}
                  </Button>
                ))}
              </span>
            </label>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="w-12 text-muted-foreground">Stores</span>
              <Segmented<Scope>
                label="Stores the goal is for"
                value={scope}
                onChange={setScope}
                options={[["both", "Both"], ...inputs.map((i) => [i.store, storeName(i.store)] as [Scope, string])]}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="w-12 text-muted-foreground">Change</span>
              <Segmented<GoalLever> label="Lever to solve for" value={goalLever} onChange={setGoalLever} options={GOAL_LEVERS} />
            </div>
          </div>
          <div
            className={cn(
              "flex flex-col gap-2 rounded-lg border p-3",
              goal.reached ? "border-emerald-500/40 bg-emerald-500/5" : "border-amber-500/40 bg-amber-500/5",
            )}
          >
            <span className="text-xs font-medium text-muted-foreground">{goal.reached ? "To get there" : "Out of reach with this lever alone"}</span>
            <span className="text-sm font-semibold text-foreground">{goalText}</span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {goal.reached
                ? `Average month ${money(goal.before)} → ${money(goal.after)}${scope === "both" ? "" : ` at ${storeName(scope)}`}.`
                : `Even this far, the average month only reaches ${money(goal.after)} (from ${money(goal.before)}). Use it, then solve the rest with another lever.`}
            </span>
            <div>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  onChange(goal.levers);
                  setMode("levers");
                }}
              >
                {goal.reached ? "Use these levers" : "Use the most it can do"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
