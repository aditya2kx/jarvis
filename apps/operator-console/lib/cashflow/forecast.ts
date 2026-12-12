/**
 * Monthly operating cash flow forecast (Issue #600): business money in − money out for
 * the rest of this month and the next six, with a 90% band. Owner money and transfers
 * stay out, as on the Accounting page. Every estimate is a line in an existing category
 * with how sure it is; the band is how unsure the lines are, so each piece of information
 * the operator adds (an installment, a rule, a confirmed bill) narrows it.
 *
 * Sales and labor reuse the Labor page's forecast (`forecastWeek` × `trendFactor`, the
 * labor % cap); HQ frozen orders come from the Texas pool's reorder rule.
 */

import type { StoreId } from "@/lib/config/stores";
import { forecastWeek, trendFactor, type TrendDay } from "@/lib/labor/demand-trend";
import type { CashEstimate, CashRule, CashSettings, Certainty } from "@/lib/cashflow/types";
import { texasPool, type StoreStock, type TexasPoolInput } from "@/lib/inventory/texasPool";

export const REVENUE = "revenue_deposits";
export const PAYROLL = "payroll_labor";
export const INVENTORY = "inventory_food_supplies";
export const HQ_FROZEN = "inventory_food_supplies__hq_frozen_tubs";
export const HQ_DRY = "inventory_food_supplies__hq_dry_goods";
export const RUNS = "logistics_facilities_store_ops__houston_austin_runs";
export const SALES_TAX = "logistics_facilities_store_ops__franchise_filing_tax";
/** Cups, lids and smallwares: they track orders like food does, so they forecast as a share of sales. */
export const RESTAURANT_SUPPLIES = "logistics_facilities_store_ops__restaurant_supplies";
export const FROZEN_FREIGHT = "logistics_facilities_store_ops__frozen_freight";
/** Buildout and equipment: one-offs by definition, never projected — add them as estimates. */
export const ONE_OFF = "one_off_equipment_setup";
const WAGES = "payroll_labor__adp_wage_pay";

/** 90% two-sided. */
const Z90 = 1.645;
const PAY_PERIOD_DAYS = 14;
const HISTORY_MONTHS = 3;
/** A month counts toward a store's ratios once it had this many open days. */
const MIN_OPEN_DAYS = 14;

/** A business row from the bank feed: owner money and transfers already left out. + = money in. */
export interface HistoryTxn {
  date: string;
  amount: number;
  categoryId: string;
  subcategoryId: string | null;
  counterparty: string | null;
}

export type LineSource =
  | "estimate"
  | "rule"
  | "detected"
  | "sales"
  | "sales_tax"
  | "labor"
  | "cogs"
  | "hq"
  | "dry_goods"
  | "runs"
  | "irregular";

export interface CashLine {
  /** Stable across nights; an estimate with id `ovr:<line id>:…` replaces the line. */
  id: string;
  store: StoreId;
  date: string;
  month: string;
  /** Signed dollars, + = money in. */
  amount: number;
  /** One standard deviation, dollars. 0 for committed. */
  sd: number;
  /**
   * The part of `sd` that is one month's sales miss, signed (deposits +, costs −): lines sharing a
   * sales month move together, so a sales miss nets out across them rather than adding up.
   */
  shock?: { month: string; dollars: number };
  categoryId: string;
  subcategoryId: string | null;
  name: string;
  certainty: Certainty;
  source: LineSource;
  /** How it was worked out, for the explain sheet. */
  basis: string;
  /** What the operator could tell the forecast to make this line sure. */
  narrow?: string;
  estimateId?: string;
  ruleId?: string;
}

export interface MonthBand {
  month: string;
  moneyIn: number;
  moneyOut: number;
  cashFlow: number;
  low: number;
  high: number;
  /**
   * 90% half-widths of money in and of money out at the forecast's orders a day — what turns orders
   * into deposits and bills. The ± 5% target is set on these; how far orders could miss is `volumeHalf`.
   */
  inHalf: number;
  outHalf: number;
  /** 90% half-width of money in from a sales miss alone. */
  volumeHalf: number;
}

/** A Texas HQ frozen delivery from the pool's reorder rule, before the store split. */
export interface HqDelivery {
  date: string;
  cents: number;
  tubs: number;
  /** Austin's share of the delivery's dollars: its share of each flavor's use at the forecast orders a day. */
  austinShare?: number;
  /** Orders a day behind the split. */
  orders?: { austin: number; houston: number };
}

/** The Texas pool for re-planning HQ deliveries at the forecast's orders a day. */
export interface HqPool {
  input: TexasPoolInput;
  /** Base → HQ's last price a tub, cents. */
  prices: Record<string, number>;
  /** Orders a day each store's forecast runs on before levers. */
  ordersPerDay: Partial<Record<StoreId, number>>;
}

/** Who pays a sales channel out: Square (in-store), DoorDash or Uber Eats. */
export type Channel = "in_store" | "doordash" | "uber";

/** One day of one channel's Square sales, dollars. `fees` = Square's processing fees. */
export interface ChannelDay {
  date: string;
  channel: Channel;
  net: number;
  tips: number;
  collected: number;
  fees: number;
}

const CHANNEL_OF: Record<string, Channel> = {
  revenue_deposits__square_deposits: "in_store",
  revenue_deposits__doordash_deposits: "doordash",
  revenue_deposits__uber_deposits: "uber",
};

const CHANNEL_NAME: Record<Channel, string> = { in_store: "In-store", doordash: "DoorDash", uber: "Uber Eats" };

interface Ratio {
  ratio: number;
  sd: number;
}

/**
 * A sales channel's deposits. Daily and weekly payouts carry the typical week's ratio (median), so
 * a one-off catch-up payout doesn't set the rate; weekly ones land on `weekday` (0 = Sunday) for
 * the Monday–Sunday week before.
 */
export interface Payout extends Ratio {
  cadence: "daily" | "weekly" | "monthly";
  weekday: number;
  /** Set when the channel's own sales are known: `ratio` = share × payout. */
  channel?: {
    name: string;
    /** The channel's share of net sales, last 4 weeks. */
    share: number;
    /** Deposits per dollar of the channel's net sales. */
    payout: number;
    /** Per dollar of the channel's net sales, last 4 weeks. */
    tax: number;
    tips: number;
    fees: number;
  };
}

/** A store's trailing money-per-sales ratios — Houston borrows Austin's until it has its own. */
export interface StoreRatios {
  months: number;
  /** Revenue subcategory → deposits ÷ the net sales they pay out, and when they land. */
  deposit: Record<string, Payout>;
  /** Payroll subcategory → bank payroll ÷ the labor cost of the pay period paid (signed −). */
  payroll: Record<string, Ratio>;
  /** Inventory subcategory (not HQ) → spend ÷ net sales (signed −). */
  cogs: Record<string, Ratio>;
  /** Sales tax paid ÷ the month before's net sales (signed −), on `day`. */
  salesTax: (Ratio & { day: number }) | null;
  /** Month-to-month spread of net sales ÷ its mean. */
  salesCv: number;
  /** Labor cost ÷ net sales, the labor % actually run. */
  laborPct: number | null;
}

export interface Suggestion {
  key: string;
  store: StoreId;
  name: string;
  categoryId: string;
  subcategoryId: string | null;
  counterparty: string | null;
  amountCents: number;
  dayOfMonth: number;
  months: number;
}

/** Page-state what-ifs; nothing here is saved. */
export interface Levers {
  /** × orders a day in every month (1 = as forecast). */
  ordersMult?: number;
  /** Store → month (YYYY-MM) → orders a day for the days of that month still ahead. */
  ordersPerDay?: Partial<Record<StoreId, Record<string, number>>>;
  /** Store → average order, dollars. */
  ticket?: Partial<Record<StoreId, number>>;
  /** Store → food and supplies (other than HQ tubs) as a % of sales, in place of its own lately. */
  foodPct?: Partial<Record<StoreId, number>>;
  /** Store → month → labor for that month's days not yet worked, in place of the schedule and the cap. */
  labor?: Partial<Record<StoreId, Record<string, LaborLever>>>;
}

/** Labor cost as a % of the day's sales, or paid hours a week at the Labor page's cost per hour. */
export type LaborLever = { kind: "pct"; value: number } | { kind: "hours"; value: number };

export interface ForecastInput {
  store: StoreId;
  /** America/Chicago date; the forecast starts the day after. */
  today: string;
  months?: number;
  history: HistoryTxn[];
  /** Bank rows with no category yet (often still pending): real money, but only used to spot bills already paid. */
  unsorted?: HistoryTxn[];
  trendDays: TrendDay[];
  /** ADP scheduled hours by day: the last four weeks (to measure overrun) and what's published ahead. */
  scheduledHours?: { date: string; hours: number }[];
  staffing: { laborCapPct: number | null; trendWeights: number[] | null };
  estimates: CashEstimate[];
  rules: CashRule[];
  settings: CashSettings;
  /** Texas pool HQ deliveries: each fills the Houston walk-in. Replaced by `pool`'s plan when set. */
  hq: HqDelivery[];
  /** The pool, re-planned at the forecast's orders a day so HQ follows the orders levers. */
  pool?: HqPool;
  /** Square sales by channel, so each channel's deposits follow its own sales, tips and fees. */
  channelDays?: ChannelDay[];
  /** Houston → Austin runs a month (Austin only). */
  runsPerMonth: number;
  /** Ratios to borrow while the store has under two months of its own. */
  priors?: StoreRatios;
  /** Set on the store whose card paid the last frozen freight: its cost per tub shipped. */
  freight?: { perTub: number; charge: number; tubs: number; date: string };
  levers?: Levers;
}

export interface Forecast {
  lines: CashLine[];
  months: MonthBand[];
  ratios: StoreRatios;
  suggestions: Suggestion[];
  /** Days of sales history behind the forecast. */
  historyDays: number;
}

// ── dates ──

const month = (d: string) => d.slice(0, 7);

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function addMonths(m: string, n: number): string {
  const [y, mo] = m.split("-").map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

function daysIn(m: string): number {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

function onDay(m: string, day: number): string {
  return `${m}-${String(Math.min(Math.max(1, Math.round(day)), daysIn(m))).padStart(2, "0")}`;
}

export function addBusinessDays(date: string, n: number): string {
  let d = date;
  let left = n;
  while (left > 0) {
    d = addDays(d, 1);
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) left--;
  }
  return d;
}

/** Days from a to b, inclusive. */
function monthsDays(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;
}

function monthsBetween(a: string, b: string): number {
  const [ya, ma] = a.split("-").map(Number);
  const [yb, mb] = b.split("-").map(Number);
  return (yb - ya) * 12 + (mb - ma);
}

// ── stats ──

const sum = (xs: number[]) => xs.reduce((a, x) => a + x, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(sum(xs.map((x) => (x - m) ** 2)) / (xs.length - 1));
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : 0;
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Months without a denominator (e.g. sales before the history window) drop out of both sides. */
function ratioOf(nums: number[], dens: number[]): Ratio | null {
  const keep = dens.flatMap((d, k) => (d > 0 ? [k] : []));
  const d = sum(keep.map((k) => dens[k]));
  if (!(d > 0)) return null;
  return { ratio: sum(keep.map((k) => nums[k])) / d, sd: stdev(keep.map((k) => nums[k] / dens[k])) };
}

// ── ratios ──

/** First day of the first week with five open days — before it the store was being built. */
export function openSince(trendDays: TrendDay[]): string | null {
  const open = new Set(trendDays.filter((d) => d.orders > 0).map((d) => d.date));
  for (const d of [...open].sort()) {
    let n = 0;
    for (let i = 0; i < 7; i++) if (open.has(addDays(d, i))) n++;
    if (n >= 5) return d;
  }
  return null;
}

/** The last `HISTORY_MONTHS` full months before today's in which the store was open ≥ `MIN_OPEN_DAYS` days. */
function historyMonths(trendDays: TrendDay[], today: string): string[] {
  const out: string[] = [];
  for (let k = 1; k <= HISTORY_MONTHS; k++) {
    const m = addMonths(month(today), -k);
    const open = trendDays.filter((d) => month(d.date) === m && d.orders > 0).length;
    if (open >= MIN_OPEN_DAYS) out.push(m);
  }
  return out.reverse();
}

function bySubMonth(history: HistoryTxn[], pick: (t: HistoryTxn) => boolean, months: string[]) {
  const out = new Map<string, number[]>();
  for (const t of history) {
    if (!pick(t)) continue;
    const k = months.indexOf(month(t.date));
    if (k < 0) continue;
    const sub = t.subcategoryId ?? t.categoryId;
    const row = out.get(sub) ?? months.map(() => 0);
    row[k] += t.amount;
    out.set(sub, row);
  }
  return out;
}

const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
const monday = (d: string) => addDays(d, -((weekday(d) + 6) % 7));
/** ADP debits pay day `d` for the 14 days ending the Sunday four days before. */
const periodEnd = (d: string) => addDays(d, -4);
const periodStart = (d: string) => addDays(d, -4 - PAY_PERIOD_DAYS + 1);

/** A channel's share of net sales, its tax, tips and fees per sales dollar, over the 4 weeks to `today`. */
function channelMix(channelDays: ChannelDay[], trendDays: TrendDay[], channel: Channel, today: string) {
  const from = addDays(today, -28);
  const mine = channelDays.filter((d) => d.channel === channel && d.date > from && d.date <= today);
  const net = sum(mine.map((d) => d.net));
  const all = sum(trendDays.filter((d) => d.date > from && d.date <= today).map((d) => d.net_sales));
  const weekShares: number[] = [];
  for (let w = 0; w < 8; w++) {
    const a = addDays(today, -7 * (w + 1));
    const b = addDays(today, -7 * w);
    const ch = sum(channelDays.filter((d) => d.channel === channel && d.date > a && d.date <= b).map((d) => d.net));
    const tot = sum(trendDays.filter((d) => d.date > a && d.date <= b).map((d) => d.net_sales));
    if (tot > 0) weekShares.push(ch / tot);
  }
  if (!(net > 0) || !(all > 0)) return null;
  const tips = sum(mine.map((d) => d.tips));
  return {
    share: net / all,
    // One week's share swing, spread over the ~4 weeks a month pays.
    shareSd: weekShares.length >= 3 ? stdev(weekShares) / 2 : 0,
    tax: (sum(mine.map((d) => d.collected)) - net - tips) / net,
    tips: tips / net,
    fees: sum(mine.map((d) => d.fees)) / net,
  };
}

function payouts(
  history: HistoryTxn[],
  trendDays: TrendDay[],
  months: string[],
  sales: number[],
  channelDays: ChannelDay[],
  today: string,
): Record<string, Payout> {
  const out: Record<string, Payout> = {};
  if (!months.length) return out;
  const first = `${months[0]}-01`;
  const last = onDay(months.at(-1)!, 31);
  for (const [sub, nums] of bySubMonth(history, (t) => t.categoryId === REVENUE, months)) {
    const channel = CHANNEL_OF[sub];
    const mix = channel ? channelMix(channelDays, trendDays, channel, today) : null;
    // With the channel's own sales known, a payout is measured against them, not all sales.
    const salesBetween = (a: string, b: string) =>
      mix
        ? sum(channelDays.filter((d) => d.channel === channel && d.date >= a && d.date <= b).map((d) => d.net))
        : sum(trendDays.filter((d) => d.date >= a && d.date <= b).map((d) => d.net_sales));
    const rows = history.filter(
      (t) => t.categoryId === REVENUE && (t.subcategoryId ?? t.categoryId) === sub && t.date >= first && t.date <= last,
    );
    const counts = [0, 1, 2, 3, 4, 5, 6].map((w) => rows.filter((t) => weekday(t.date) === w).length);
    const day = counts.indexOf(Math.max(...counts));
    const perMonth = rows.length / months.length;
    const cadence = perMonth >= 12 ? "daily" : perMonth >= 3 ? "weekly" : "monthly";
    const weeks: { dep: number; s: number }[] = [];
    if (cadence !== "monthly") {
      // Weekly: the Monday–Sunday before. Daily: Monday's deposit pays Friday–Sunday, so a
      // Monday–Friday week of deposits pays Friday to Thursday.
      const lag = cadence === "weekly" ? 7 : 3;
      for (let w = addDays(monday(first), 7); addDays(w, 6) <= last; w = addDays(w, 7)) {
        const s = salesBetween(addDays(w, -lag), addDays(w, 6 - lag));
        const dep = sum(rows.filter((t) => t.date >= w && t.date <= addDays(w, 6)).map((t) => t.amount));
        if (s > 0) weeks.push({ dep, s });
      }
    }
    let r: Ratio | null;
    if (weeks.length >= 4) {
      const xs = weeks.map((x) => x.dep / x.s);
      // A channel's payout is pooled, so a catch-up payout (Uber held weeks back) counts as the money
      // it is; all-sales ratios take the typical week, so a channel's one-off doesn't set the rate.
      const ratio = mix ? sum(weeks.map((x) => x.dep)) / sum(weeks.map((x) => x.s)) : median(xs);
      r = { ratio, sd: 1.4826 * median(xs.map((x) => Math.abs(x - median(xs)))) };
    } else {
      r = ratioOf(nums, mix ? months.map((m) => salesBetween(`${m}-01`, onDay(m, 31))) : sales);
    }
    if (!r) continue;
    const timing: Pick<Payout, "cadence" | "weekday"> = { cadence: weeks.length >= 4 ? cadence : "monthly", weekday: day };
    out[sub] = mix
      ? {
          ratio: mix.share * r.ratio,
          sd: Math.hypot(mix.share * r.sd, r.ratio * mix.shareSd),
          ...timing,
          channel: { name: CHANNEL_NAME[channel], share: mix.share, payout: r.ratio, tax: mix.tax, tips: mix.tips, fees: mix.fees },
        }
      : { ...r, ...timing };
  }
  return out;
}

export function storeRatios(history: HistoryTxn[], trendDays: TrendDay[], today: string, channelDays: ChannelDay[] = []): StoreRatios {
  const months = historyMonths(trendDays, today);
  const salesOf = (m: string) => sum(trendDays.filter((d) => month(d.date) === m).map((d) => d.net_sales));
  const laborOf = (m: string) => sum(trendDays.filter((d) => month(d.date) === m).map((d) => d.labor_cost));
  const sales = months.map(salesOf);
  const labor = months.map(laborOf);
  const collect = (pick: (t: HistoryTxn) => boolean, den: number[]) => {
    const out: Record<string, Ratio> = {};
    for (const [sub, nums] of bySubMonth(history, pick, months)) {
      const r = ratioOf(nums, den);
      if (r) out[sub] = r;
    }
    return out;
  };
  // Each ADP pay day against the labor of the period it pays; its taxes and fees follow within days.
  const payDays = [
    ...new Set(history.filter((t) => t.subcategoryId === WAGES && months.includes(month(t.date))).map((t) => t.date)),
  ].sort();
  const payroll: Record<string, Ratio> = {};
  const periodLabor = payDays.map((d) =>
    sum(trendDays.filter((x) => x.date >= periodStart(d) && x.date <= periodEnd(d)).map((x) => x.labor_cost)),
  );
  const paySubs = new Set(history.filter((t) => t.categoryId === PAYROLL).map((t) => t.subcategoryId ?? t.categoryId));
  for (const sub of paySubs) {
    const nums = payDays.map((d) =>
      sum(
        history
          .filter((t) => t.categoryId === PAYROLL && (t.subcategoryId ?? t.categoryId) === sub)
          .filter((t) => t.date >= addDays(d, -3) && t.date <= addDays(d, PAY_PERIOD_DAYS - 4))
          .map((t) => t.amount),
      ),
    );
    const r = ratioOf(nums, periodLabor);
    if (r) payroll[sub] = r;
  }
  const prevSales = months.map((m) => salesOf(addMonths(m, -1)));
  const taxRows = history.filter((t) => t.subcategoryId === SALES_TAX && months.includes(month(t.date)));
  const tax = ratioOf(
    months.map((m) => sum(taxRows.filter((t) => month(t.date) === m).map((t) => t.amount))),
    prevSales,
  );
  return {
    months: months.length,
    deposit: payouts(history, trendDays, months, sales, channelDays, today),
    payroll,
    cogs: collect(
      (t) =>
        (t.categoryId === INVENTORY && t.subcategoryId !== HQ_FROZEN && t.subcategoryId !== HQ_DRY) ||
        t.subcategoryId === RESTAURANT_SUPPLIES,
      sales,
    ),
    salesTax: tax && taxRows.length ? { ...tax, day: median(taxRows.map((t) => Number(t.date.slice(8, 10)))) } : null,
    salesCv: months.length >= 2 && mean(sales) > 0 ? stdev(sales) / mean(sales) : 0.25,
    laborPct: sum(sales) > 0 && sum(labor) > 0 ? sum(labor) / sum(sales) : null,
  };
}

// ── forecast ──

/** Bank rows already explained by a modeled source — not recurring or irregular. */
export function modeledElsewhere(t: HistoryTxn): boolean {
  return (
    t.categoryId === ONE_OFF ||
    t.categoryId === REVENUE ||
    t.categoryId === PAYROLL ||
    t.categoryId === INVENTORY ||
    t.subcategoryId === RUNS ||
    t.subcategoryId === SALES_TAX ||
    t.subcategoryId === RESTAURANT_SUPPLIES ||
    isFreight(t)
  );
}

/** Frozen freight from California, whichever card paid it or however it was categorized. */
export function isFreight(t: { subcategoryId: string | null; counterparty: string | null }): boolean {
  return t.subcategoryId === FROZEN_FREIGHT || /frozen food express/i.test(t.counterparty ?? "");
}

/** One vendor under the bank's varying names: "The Webstaurant Store Inc", "WebstaurantStore" → "webstauran". */
export function vendor(name: string | null): string {
  if (!name) return "";
  const ach = /orig co name:\s*(.+?)\s+orig id/i.exec(name);
  return (ach ? ach[1] : name)
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[^a-z]/g, "")
    .slice(0, 10);
}

const billKey = (t: { categoryId: string; subcategoryId: string | null; counterparty: string | null }) =>
  `${t.subcategoryId ?? t.categoryId}|${vendor(t.counterparty)}`;

/** Same bill across years, when the bank renames the vendor ("The Hartford" → "Hartford Fire Department"). */
function sameBill(a: HistoryTxn, b: HistoryTxn): boolean {
  if ((a.subcategoryId ?? a.categoryId) !== (b.subcategoryId ?? b.categoryId)) return false;
  const [x, y] = [vendor(a.counterparty), vendor(b.counterparty)];
  return Math.min(x.length, y.length) >= 5 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * A rule stands for bank rows only through its bank name, and only for rows within 10% of its amount:
 * the landlord's extra charges on top of fixed rent stay forecast on their own. One without a name is a new bill on top.
 */
function ruleCovers(
  rule: CashRule,
  t: { categoryId: string; subcategoryId: string | null; counterparty: string | null; amount: number },
) {
  if (rule.subcategoryId ? rule.subcategoryId !== t.subcategoryId : rule.categoryId !== t.categoryId) return false;
  if (!rule.counterparty || !t.counterparty) return false;
  if (Math.abs(t.amount * 100 - rule.amountCents) > Math.abs(rule.amountCents) * 0.1) return false;
  const a = rule.counterparty.toLowerCase();
  const b = t.counterparty.toLowerCase();
  return a.includes(b) || b.includes(a) || vendor(a) === vendor(b);
}

function ruleDates(rule: CashRule, from: string, to: string): string[] {
  if (!rule.enabled) return [];
  const start = rule.startDate ?? from;
  const every = Math.max(1, Math.round(rule.everyMonths));
  const out: string[] = [];
  for (let m = month(start); m <= month(to); m = addMonths(m, 1)) {
    if (monthsBetween(month(start), m) % every) continue;
    const d = onDay(m, rule.dayOfMonth);
    if (d < from || d > to || d < start || (rule.endDate && d > rule.endDate)) continue;
    out.push(d);
  }
  return out;
}

/**
 * Where the forecast starts from: the Labor page's sales forecast as orders a day × the average
 * order of the last 4 weeks, and what an hour of labor has cost.
 */
export function demandBase(input: Pick<ForecastInput, "trendDays" | "today" | "staffing">): {
  ordersPerDay: number;
  ticket: number;
  costPerHour: number;
  /** Paid hours a day over the last 4 weeks. */
  hoursPerDay: number;
} {
  const { trendDays, today, staffing } = input;
  const week = forecastWeek(trendDays, today, trendFactor(trendDays, today, staffing.trendWeights));
  const recent = trendDays.filter((d) => d.date > addDays(today, -28) && d.date <= today);
  const orders = sum(recent.map((d) => d.orders));
  const ticket = orders > 0 ? sum(recent.map((d) => d.net_sales)) / orders : 0;
  return {
    ordersPerDay: ticket > 0 ? (week.sales ?? 0) / 7 / ticket : 0,
    ticket,
    costPerHour: week.costPerHour ?? 0,
    hoursPerDay: sum(recent.map((d) => d.hours)) / 28,
  };
}

/**
 * Paid hours a day once ADP's published schedule ends: the Labor page's cap (% of sales) when the
 * store has one, since that is what the next schedules are drafted to; else the last published
 * week; else the last 4 weeks worked. Punches run `overrun` × the schedule.
 */
export function staffRule(
  input: Pick<ForecastInput, "trendDays" | "today" | "staffing" | "scheduledHours">,
): { kind: "cap" | "schedule" | "recent"; hoursPerDay: (salesPerDay: number) => number } {
  const base = demandBase(input);
  const sched = laborSchedule(input.scheduledHours ?? [], input.trendDays, input.today);
  const cap = input.staffing.laborCapPct;
  if (cap != null && base.costPerHour > 0)
    return { kind: "cap", hoursPerDay: (sales) => (cap * sales * sched.overrun) / base.costPerHour };
  if (sched.weekHours > 0) return { kind: "schedule", hoursPerDay: () => (sched.weekHours * sched.overrun) / 7 };
  return { kind: "recent", hoursPerDay: () => base.hoursPerDay };
}

/**
 * How far the Labor page's weekly sales forecast has missed lately, as a share: each of the last
 * eight weeks forecast from the days before it (for the days it opened), against what the till
 * rang. Root mean square.
 */
export function weeklySalesMiss(trendDays: TrendDay[], today: string, weights: number[] | null): number | null {
  const misses: number[] = [];
  for (let w = 1; w <= 8; w++) {
    const start = addDays(today, -7 * w);
    const known = trendDays.filter((d) => d.date < start);
    const fc = forecastWeek(known, start, trendFactor(known, start, weights)).sales;
    const week = trendDays.filter((d) => d.date >= start && d.date < addDays(start, 7));
    // Closed days are known ahead (ADP schedules nobody); the miss is on the days the store opened.
    const open = week.filter((d) => d.orders > 0).length;
    const rung = sum(week.map((d) => d.net_sales));
    if (fc && rung > 0) misses.push(rung / ((fc * open) / 7) - 1);
  }
  return misses.length >= 4 ? Math.sqrt(mean(misses.map((e) => e * e))) : null;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * ADP's published schedule from today on, through its last scheduled day, and how far paid hours
 * ran over (or under) the schedule in the last four weeks, with that ratio's week-to-week spread.
 */
export function laborSchedule(
  rows: { date: string; hours: number }[],
  trendDays: TrendDay[],
  today: string,
): { hours: Map<string, number>; through: string; weekHours: number; overrun: number; overrunSd: number } {
  const hours = new Map(rows.filter((r) => r.date >= today).map((r) => [r.date, r.hours]));
  const through = rows.filter((r) => r.date >= today && r.hours > 0).map((r) => r.date).sort().pop() ?? "";
  const planned = new Map(rows.filter((r) => r.date < today).map((r) => [r.date, r.hours]));
  const weeks: number[] = [];
  let worked = 0;
  let plan = 0;
  for (let w = 0; w < 4; w++) {
    let a = 0;
    let b = 0;
    for (let i = 1; i <= 7; i++) {
      const d = addDays(today, -(w * 7 + i));
      const p = planned.get(d) ?? 0;
      if (p <= 0) continue;
      a += trendDays.find((t) => t.date === d)?.hours ?? 0;
      b += p;
    }
    if (b > 0) weeks.push(a / b);
    worked += a;
    plan += b;
  }
  const raw = plan > 0 ? worked / plan : 1;
  const overrun = raw >= 0.7 && raw <= 1.5 ? raw : 1;
  // The last published week: what a week of this schedule runs to.
  let weekHours = 0;
  if (through) for (let i = 0; i < 7; i++) weekHours += hours.get(addDays(through, -i)) ?? 0;
  return { hours, through, weekHours, overrun, overrunSd: weeks.length >= 2 ? stdev(weeks) : 0.1 };
}

const pct1 = (x: number) => `${(x * 100).toFixed(1)}%`;

/** How a channel's deposits per sales dollar break down, for the explain sheet. */
function channelText(r: Payout): string {
  const c = r.channel;
  if (!c) return "";
  const share = `${c.name} is ${Math.round(c.share * 100)}% of sales`;
  return c.name === CHANNEL_NAME.in_store
    ? ` — ${share}; each in-store dollar deposits $${c.payout.toFixed(2)} (sales tax +${pct1(c.tax)}, tips +${pct1(c.tips)}, Square fees −${pct1(c.fees)})`
    : ` — ${share} and pays out $${c.payout.toFixed(2)} a sales dollar after ${c.name}'s cut`;
}

/**
 * The pool's HQ deliveries at the forecast's orders a day: each store's tub use scales with its
 * orders (levers averaged over the months ahead), so more orders bring the next delivery sooner.
 */
export function hqPlan(pool: HqPool, levers: Levers, months: string[]): HqDelivery[] {
  const orders = (store: StoreId) => {
    const base = pool.ordersPerDay[store] ?? 0;
    const per = months.map((m) => (levers.ordersPerDay?.[store]?.[m] ?? base) * (levers.ordersMult ?? 1));
    return { base, now: per.length ? mean(per) : base };
  };
  const a = orders("palmetto");
  const h = orders("houston");
  const scale = (rows: StoreStock[], o: { base: number; now: number }) =>
    o.base > 0 ? rows.map((r) => ({ ...r, avgPerDay: r.avgPerDay == null ? null : r.avgPerDay * (o.now / o.base) })) : rows;
  const { input, prices } = pool;
  const plan = texasPool({
    ...input,
    austin: scale(input.austin, a),
    houston: scale(input.houston, h),
    ordersPerDay: { austin: a.now, houston: h.now },
  });
  const known = Object.values(prices);
  const fallback = known.length ? mean(known) : 0;
  return plan.slots
    .filter((sl) => sl.date > input.today)
    .map((sl) => {
      const rows = plan.slotRows.filter((r) => r.delivery_date === sl.date && r.Item !== "TOTAL");
      const tubs = sum(rows.map((r) => Number(r["Order Tubs"] ?? 0)));
      const priced = rows.map((r) => {
        const it = plan.items.find((i) => i.item === r.Item);
        const use = (it?.austinUse ?? 0) + (it?.houstonUse ?? 0);
        const c = Number(r["Order Tubs"] ?? 0) * (prices[r.Item] ?? fallback);
        return { c, austin: use > 0 ? (c * (it?.austinUse ?? 0)) / use : (c * a.now) / (a.now + h.now || 1) };
      });
      const cents = sum(priced.map((x) => x.c));
      return {
        date: sl.date,
        tubs,
        cents: Math.round(cents),
        austinShare: cents > 0 ? sum(priced.map((x) => x.austin)) / cents : a.now / (a.now + h.now || 1),
        orders: { austin: a.now, houston: h.now },
      };
    });
}

const label = (id: string) =>
  (id.split("__")[1] ?? id)
    .split("_")
    .map((w) => (w.length > 2 ? w[0].toUpperCase() + w.slice(1) : w.toUpperCase()))
    .join(" ");

const dollars = (n: number) => `$${Math.round(Math.abs(n)).toLocaleString("en-US")}`;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthShort = (m: string) => MONTH_SHORT[Number(m.slice(5, 7)) - 1] ?? m;

/** The biggest payees in some bank rows, for a line's basis: "Webstaurant $640 · Amazon $410". */
export function biggestPayees(rows: HistoryTxn[], n = 3): string {
  const by = new Map<string, number>();
  for (const t of rows) {
    if (t.amount >= 0) continue;
    const raw = t.counterparty?.trim() || "no name";
    const name = (/orig co name:\s*(.+?)\s+orig id/i.exec(raw)?.[1] ?? raw).slice(0, 28);
    by.set(name, (by.get(name) ?? 0) + t.amount);
  }
  return [...by]
    .sort((a, b) => a[1] - b[1])
    .slice(0, n)
    .map(([name, amount]) => `${name} ${dollars(amount)}`)
    .join(" · ");
}

export function cashflowForecast(input: ForecastInput): Forecast {
  const { store, today, history, trendDays, estimates, rules, runsPerMonth, levers = {} } = input;
  const settings: CashSettings = input.settings;
  const horizon = input.months ?? 6;
  const from = addDays(today, 1);
  const thisMonth = month(today);
  const lastMonth = addMonths(thisMonth, horizon);
  const to = onDay(lastMonth, 31);
  const monthsAhead = Array.from({ length: horizon + 1 }, (_, k) => addMonths(thisMonth, k)).filter(
    (m) => m >= month(from),
  );
  /** Forecast days of `m` (today's month only has the days left). */
  const daysLeft = (m: string) => (m === thisMonth ? daysIn(m) - Number(today.slice(8, 10)) : daysIn(m));
  const k = (m: string) => Math.max(1, monthsBetween(thisMonth, m));
  const mid = (m: string) => (m === thisMonth ? (from > onDay(m, 15) ? from : onDay(m, 15)) : onDay(m, 15));

  const own = storeRatios(history, trendDays, today, input.channelDays);
  const borrowed = own.months < 2 && input.priors;
  const ratios = borrowed ? input.priors! : own;
  const width = borrowed ? 2 : 1;
  const historyDays = trendDays.filter((d) => d.orders > 0 && d.date <= today && d.date > addDays(today, -56)).length;

  const lines: CashLine[] = [];
  const push = (l: Omit<CashLine, "store" | "month">) => {
    if (l.date < from || l.date > to || Math.abs(l.amount) < 0.005) return;
    lines.push({ ...l, store, month: month(l.date), amount: round2(l.amount), sd: round2(l.sd) });
  };

  // 1. Committed: your estimates and rules. One already in the bank — categorized, or still
  // uncategorized / pending at (almost) the same amount — is actual, not forecast; each bank row
  // pays one line. One dated this month but not in the bank yet is "on its way" and moves to tomorrow.
  const unsorted = input.unsorted ?? [];
  const claimed = new Set<HistoryTxn>();
  const near = (t: HistoryTxn, amount: number, share: number) => Math.abs(t.amount - amount) <= Math.abs(amount) * share;
  const sameSub = (t: HistoryTxn, l: { categoryId: string; subcategoryId: string | null }) =>
    (t.subcategoryId ?? t.categoryId) === (l.subcategoryId ?? l.categoryId);
  const paidBy = (amount: number, earliest: string, covers: (t: HistoryTxn) => boolean) => {
    const hit = [...history.filter(covers), ...unsorted.filter((t) => near(t, amount, 0.01))]
      .filter((t) => !claimed.has(t) && t.date >= earliest && t.date <= today)
      .sort((a, b) => Math.abs(a.amount - amount) - Math.abs(b.amount - amount))[0];
    if (hit) claimed.add(hit);
    return hit;
  };
  const myEstimates = estimates.filter((e) => e.store === store).sort((a, b) => a.date.localeCompare(b.date));
  for (const e of myEstimates) {
    const amount = e.amountCents / 100;
    if (e.date <= to && paidBy(amount, addDays(e.date, -7), (t) => sameSub(t, e) && near(t, amount, 0.1))) continue;
    const late = e.date < from && month(e.date) === thisMonth;
    push({
      id: `estimate:${e.id}`,
      date: late ? from : e.date,
      amount: e.amountCents / 100,
      sd: 0,
      categoryId: e.categoryId,
      subcategoryId: e.subcategoryId,
      name: e.name,
      certainty: "committed",
      source: "estimate",
      basis: `${e.note ?? "Entered on the Accounting page"}${late ? ` — dated ${e.date}, not in the bank yet` : ""}`,
      estimateId: e.id,
    });
  }
  const myRules = rules.filter((r) => r.store === store && r.enabled);
  for (const r of myRules) {
    const amount = r.amountCents / 100;
    for (const d of ruleDates(r, onDay(thisMonth, 1), to)) {
      if (
        month(d) === thisMonth &&
        paidBy(amount, addDays(d, -10), (t) => ruleCovers(r, t) || (sameSub(t, r) && near(t, amount, 0.02)))
      )
        continue;
      const late = d < from;
      push({
        id: `rule:${r.id}:${d}`,
        date: late ? from : d,
        amount: r.amountCents / 100,
        sd: 0,
        categoryId: r.categoryId,
        subcategoryId: r.subcategoryId,
        name: r.name,
        certainty: "committed",
        source: "rule",
        basis: `Rule: every ${r.everyMonths === 1 ? "month" : `${r.everyMonths} months`} on day ${r.dayOfMonth}${late ? ` — due ${d}, not in the bank yet` : ""}`,
        ruleId: r.id,
      });
    }
  }

  // 2. Recurring bills seen in the bank (≥ 2 of the store's last 3 open months), not already a rule.
  const recent = historyMonths(trendDays, today);
  const since = openSince(trendDays);
  const daysOpen = since && since <= today ? monthsDays(since, today) : 0;
  const groups = new Map<string, HistoryTxn[]>();
  for (const t of history) {
    if (modeledElsewhere(t) || !recent.includes(month(t.date))) continue;
    if (myRules.some((r) => ruleCovers(r, t))) continue;
    const key = billKey(t);
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const suggestions: Suggestion[] = [];
  const recurringRows = new Set<HistoryTxn>();
  for (const [key, rows] of groups) {
    const totals = recent.map((m) => sum(rows.filter((t) => month(t.date) === m).map((t) => t.amount)));
    const seen = totals.filter((x) => Math.abs(x) > 0.005);
    if (recent.length < 2 || seen.length < 2 || !rows[0].counterparty) continue;
    rows.forEach((t) => recurringRows.add(t));
    const amt = mean(seen);
    const day = median(rows.map((t) => Number(t.date.slice(8, 10))));
    const sd = Math.max(stdev(seen), seen.length < recent.length ? Math.abs(amt) * 0.25 : Math.abs(amt) * 0.05);
    const name = rows.at(-1)!.counterparty!;
    suggestions.push({
      key,
      store,
      name,
      categoryId: rows[0].categoryId,
      subcategoryId: rows[0].subcategoryId,
      counterparty: rows[0].counterparty,
      amountCents: Math.round(amt * 100),
      dayOfMonth: day,
      months: seen.length,
    });
    const who = vendor(rows[0].counterparty);
    const paidThisMonth = sum(
      [...history.filter((t) => billKey(t) === key), ...unsorted.filter((t) => who && vendor(t.counterparty) === who)]
        .filter((t) => month(t.date) === thisMonth && t.date <= today)
        .map((t) => t.amount),
    );
    // Three to six charges about a week apart last month: a weekly bill, forecast charge by charge.
    const latest = rows.filter((t) => month(t.date) === recent.at(-1)).sort((a, b) => a.date.localeCompare(b.date));
    const gaps = latest.slice(1).map((t, i) => monthsDays(latest[i].date, t.date) - 1);
    if (latest.length >= 3 && latest.length <= 6 && gaps.slice(-2).every((g) => g >= 5 && g <= 9)) {
      const charge = median(latest.map((t) => t.amount));
      const wd = weekday(latest.at(-1)!.date);
      for (const m of monthsAhead) {
        let n = 0;
        for (let d = m === thisMonth ? from : onDay(m, 1); month(d) === m; d = addDays(d, 1)) if (weekday(d) === wd) n++;
        if (!n) continue;
        push({
          id: `detected:${key}:${m}`,
          date: mid(m),
          amount: n * charge,
          sd: Math.abs(charge) * 0.15 * Math.sqrt(n),
          categoryId: rows[0].categoryId,
          subcategoryId: rows[0].subcategoryId,
          name,
          certainty: "recurring",
          source: "detected",
          basis: `Weekly: ${n} ${WEEKDAYS[wd]} charges × about $${Math.round(Math.abs(charge)).toLocaleString("en-US")} (last month's typical charge)`,
          narrow: `Confirm ${name} as a rule`,
        });
      }
      continue;
    }
    for (const m of monthsAhead) {
      // Half the usual amount already out means this month's bill is paid; less is a part of it.
      if (m === thisMonth && paidThisMonth / amt >= 0.5) continue;
      push({
        id: `detected:${key}:${m}`,
        date: onDay(m, day) < from ? from : onDay(m, day),
        amount: m === thisMonth ? amt - paidThisMonth : amt,
        sd,
        categoryId: rows[0].categoryId,
        subcategoryId: rows[0].subcategoryId,
        name,
        certainty: "recurring",
        source: "detected",
        basis: `Seen in ${seen.length} of the last ${recent.length} months; average, around day ${day}`,
        narrow: `Confirm ${name} as a rule`,
      });
    }
  }

  // 3. Sales — the Labor page's forecast: 8-week weekday averages × the recent trend.
  const demand = demandBase(input);
  const { costPerHour } = demand;
  const ticket = levers.ticket?.[store] ?? demand.ticket;
  const ordersIn = (m: string) => (levers.ordersPerDay?.[store]?.[m] ?? demand.ordersPerDay) * (levers.ordersMult ?? 1);
  const salesPerDayIn = (m: string) => ordersIn(m) * ticket;
  // This month's sales spread is how far the Labor page's forecast has missed lately (taken as one
  // miss for the whole rest of the month); later months add the month-to-month swing.
  const miss = weeklySalesMiss(trendDays, today, input.staffing.trendWeights);
  const sched = laborSchedule(input.scheduledHours ?? [], trendDays, today);
  const tillSales = new Map(trendDays.map((d) => [d.date, d.net_sales]));
  /** A day's net sales: the till's once the day is past; none on a day ADP schedules nobody; else the forecast. */
  const salesOn = (d: string) =>
    d < today ? (tillSales.get(d) ?? 0) : d <= sched.through && !(sched.hours.get(d) ?? 0) ? 0 : salesPerDayIn(month(d));
  const salesOf = (m: string) => {
    let s = 0;
    for (let d = m === thisMonth ? from : onDay(m, 1); month(d) === m; d = addDays(d, 1)) s += salesOn(d);
    return s;
  };
  const salesRel = (m: string) => {
    const swing = ratios.salesCv * Math.sqrt(k(m) / HISTORY_MONTHS);
    return (m === thisMonth && miss != null ? miss : Math.max(miss ?? 0, swing)) * width;
  };
  const salesSd = (m: string) => salesOf(m) * salesRel(m);
  const storeName = store === "houston" ? "Houston" : "Austin";
  const thin = historyDays < 28 ? `Only ${historyDays} days of sales history` : null;
  const salesSpan = (a: string, b: string) => {
    let rung = 0;
    let ahead = 0;
    for (let d = a; d <= b; d = addDays(d, 1)) {
      if (d < today) rung += salesOn(d);
      else ahead += salesOn(d);
    }
    return { rung, ahead };
  };
  for (const m of monthsAhead) {
    const s = salesOf(m);
    for (const [sub, r] of Object.entries(ratios.deposit)) {
      const tail = borrowed ? " (Austin's ratio until this store has 2 months)" : "";
      const narrow = thin ? `${thin} — set expected orders/day` : "Sales track the Labor page forecast";
      if (r.cadence === "monthly") {
        push({
          id: `sales:${sub}:${m}`,
          date: addDays(mid(m), settings.depositLagDays),
          amount: s * r.ratio,
          sd: Math.hypot(r.sd * s, r.ratio * salesSd(m)),
          shock: { month: m, dollars: r.ratio * salesSd(m) },
          categoryId: REVENUE,
          subcategoryId: sub,
          name: `${label(sub)} (forecast)`,
          certainty: "modeled",
          source: "sales",
          basis: `$${Math.round(s).toLocaleString("en-US")} forecast net sales × ${r.ratio.toFixed(2)} deposits per sales dollar${channelText(r)}${tail}`,
          narrow,
        });
        continue;
      }
      // Each payout pays a span of past sales: weekly ones the Monday–Sunday before, daily ones
      // the days since the last business-day deposit.
      const first = m === thisMonth ? from : onDay(m, 1);
      const byWeek = new Map<string, number>();
      let rung = 0;
      let ahead = 0;
      let n = 0;
      for (let p = first; p <= onDay(m, 31) && month(p) === m; p = addDays(p, 1)) {
        const w = weekday(p);
        if (r.cadence === "weekly" ? w !== r.weekday : w === 0 || w === 6) continue;
        const span =
          r.cadence === "weekly"
            ? salesSpan(addDays(monday(p), -7), addDays(monday(p), -1))
            : salesSpan(w === 1 ? addDays(p, -3) : addDays(p, -1), addDays(p, -1));
        rung += span.rung;
        ahead += span.ahead;
        n++;
        byWeek.set(monday(p), (byWeek.get(monday(p)) ?? 0) + span.rung + span.ahead);
      }
      if (!n) continue;
      const paid = rung + ahead;
      const aheadSd = ahead * salesRel(m);
      push({
        id: `sales:${sub}:${m}`,
        date: mid(m),
        amount: paid * r.ratio,
        sd: Math.hypot(r.sd * Math.sqrt(sum([...byWeek.values()].map((x) => x * x))), r.ratio * aheadSd),
        shock: { month: m, dollars: r.ratio * aheadSd },
        categoryId: REVENUE,
        subcategoryId: sub,
        name: `${label(sub)} (forecast)`,
        certainty: "modeled",
        source: "sales",
        basis: `${n} ${r.cadence === "weekly" ? `${WEEKDAYS[r.weekday]} payouts` : "business-day deposits"} × ${r.ratio.toFixed(2)} of the sales they pay ($${Math.round(rung).toLocaleString("en-US")} already rung up + $${Math.round(ahead).toLocaleString("en-US")} forecast)${channelText(r)}${tail}`,
        narrow,
      });
    }
  }

  // Sales tax: a share of the month before's sales, paid on its usual day.
  if (ratios.salesTax) {
    const t = ratios.salesTax;
    const taxPaidThisMonth = history.some(
      (h) => h.subcategoryId === SALES_TAX && month(h.date) === thisMonth && h.date <= today,
    );
    for (const m of monthsAhead) {
      if (m === thisMonth && taxPaidThisMonth) continue;
      const prev = addMonths(m, -1);
      const prevSales =
        prev < thisMonth
          ? sum(trendDays.filter((d) => month(d.date) === prev).map((d) => d.net_sales))
          : prev === thisMonth
            ? sum(trendDays.filter((d) => month(d.date) === prev && d.date <= today).map((d) => d.net_sales)) + salesOf(prev)
            : salesOf(prev);
      push({
        id: `sales_tax:${m}`,
        date: onDay(m, t.day) < from ? from : onDay(m, t.day),
        amount: prevSales * t.ratio,
        sd: Math.hypot(t.sd * prevSales, t.ratio * (prev === thisMonth ? 0 : salesSd(prev))),
        shock: { month: prev, dollars: t.ratio * (prev === thisMonth ? 0 : salesSd(prev)) },
        categoryId: "logistics_facilities_store_ops",
        subcategoryId: SALES_TAX,
        name: "Sales tax (forecast)",
        certainty: "modeled",
        source: "sales_tax",
        basis: `${(Math.abs(t.ratio) * 100).toFixed(1)}% of ${prev}'s sales, around day ${t.day}`,
      });
    }
  }

  // 4. Labor — the Labor page's cost per hour × the hours actually worked lately (the labor % lever overrides).
  const lastPay = history
    .filter((t) => t.subcategoryId === WAGES && t.date <= today)
    .map((t) => t.date)
    .sort()
    .pop();
  let pay = lastPay ?? addDays(today, 7 - PAY_PERIOD_DAYS);
  while (pay < from) pay = addDays(pay, PAY_PERIOD_DAYS);
  const payDates: string[] = [];
  for (; pay <= to; pay = addDays(pay, PAY_PERIOD_DAYS)) payDates.push(pay);
  // A period's labor: worked (Labor page cost) → scheduled in ADP × how far punches run past the
  // schedule → the staffing rule (the Labor page cap on forecast sales). A month's labor lever
  // replaces everything not yet worked in that month.
  const staff = staffRule(input);
  const laborLever = levers.labor?.[store] ?? {};
  const hoursText = (dollars: number, days: number) =>
    costPerHour > 0 && days > 0 ? `${Math.round((dollars / costPerHour / days) * 7)} h a week` : "";
  for (const d of payDates) {
    let worked = 0;
    let scheduled = 0;
    let ahead = 0;
    let aheadDays = 0;
    // The part of `ahead` that moves with sales (a % of sales), so it misses when sales do.
    let withSales = 0;
    const yours = new Set<string>();
    for (let x = periodStart(d); x <= periodEnd(d); x = addDays(x, 1)) {
      const lv = laborLever[month(x)];
      if (x < today) worked += trendDays.find((t) => t.date === x)?.labor_cost ?? 0;
      else if (lv) {
        const c = lv.kind === "pct" ? (lv.value / 100) * salesOn(x) : (lv.value / 7) * costPerHour;
        ahead += c;
        if (lv.kind === "pct") withSales += c;
        aheadDays++;
        yours.add(lv.kind === "pct" ? `${lv.value}% of sales` : `${lv.value} h a week`);
      } else if (x <= sched.through) scheduled += (sched.hours.get(x) ?? 0) * sched.overrun * costPerHour;
      else {
        const c = staff.hoursPerDay(salesPerDayIn(month(x))) * costPerHour;
        ahead += c;
        if (staff.kind === "cap") withSales += c;
        aheadDays++;
      }
    }
    const cost = worked + scheduled + ahead;
    // Labor set as a % of sales misses with sales; fixed hours only by how far punches run past a schedule.
    const followsSales = withSales > 0;
    const aheadSd = Math.hypot(withSales * salesRel(month(d)), (ahead - withSales) * sched.overrunSd);
    const costSd = Math.hypot(scheduled * sched.overrunSd, aheadSd);
    const why = yours.size
      ? `your labor (${[...yours].join(", ")})`
      : staff.kind === "cap"
        ? `the Labor page's ${Math.round((input.staffing.laborCapPct ?? 0) * 100)}% cap on forecast sales`
        : staff.kind === "schedule"
          ? "the last published ADP week"
          : "the last 4 weeks worked";
    const parts = [
      worked ? `$${Math.round(worked).toLocaleString("en-US")} worked` : "",
      scheduled ? `$${Math.round(scheduled).toLocaleString("en-US")} scheduled in ADP (× ${sched.overrun.toFixed(2)}, punches vs schedule lately)` : "",
      ahead ? `$${Math.round(ahead).toLocaleString("en-US")} forecast at ${hoursText(ahead, aheadDays)} — ${why}` : "",
    ].filter(Boolean);
    for (const [sub, r] of Object.entries(ratios.payroll)) {
      push({
        id: `labor:${sub}:${d}`,
        date: d,
        amount: cost * r.ratio,
        sd: Math.hypot(r.sd * cost * width, r.ratio * costSd),
        shock: { month: month(d), dollars: followsSales ? r.ratio * withSales * salesRel(month(d)) : 0 },
        categoryId: PAYROLL,
        subcategoryId: sub,
        name: `${label(sub)} (forecast)`,
        certainty: "modeled",
        source: "labor",
        basis: `Pay period ${periodStart(d)} – ${periodEnd(d)}: ${parts.join(" + ")} × ${Math.abs(r.ratio).toFixed(2)}; ADP pay day every ${PAY_PERIOD_DAYS} days`,
      });
    }
  }

  // 5. Food and supplies other than HQ: a share of sales.
  const cogsBasis = (sub: string, ratio: number, sales: number) => {
    const past = history.filter((t) => (t.subcategoryId ?? t.categoryId) === sub && recent.includes(month(t.date)));
    const top = biggestPayees(past);
    const lately = borrowed
      ? "Austin's share until this store has 2 months of its own"
      : `its share of sales over ${recent.map(monthShort).join("–")} (${dollars(sum(past.map((t) => t.amount)))} in the bank)`;
    return `${(Math.abs(ratio) * 100).toFixed(1)}% of ${dollars(sales)} forecast sales — ${lately}${top ? `. Biggest: ${top}` : ""}`;
  };
  const food = levers.foodPct?.[store];
  const foodScale = food != null ? food / 100 / (sum(Object.values(ratios.cogs).map((r) => -r.ratio)) || 1) : 1;
  for (const m of monthsAhead) {
    const s = salesOf(m);
    for (const [sub, r0] of Object.entries(ratios.cogs)) {
      const r = { ...r0, ratio: r0.ratio * foodScale };
      push({
        id: `cogs:${sub}:${m}`,
        date: mid(m),
        amount: s * r.ratio,
        sd: Math.hypot(r.sd * s, r.ratio * salesSd(m)),
        shock: { month: m, dollars: r.ratio * salesSd(m) },
        categoryId: sub === RESTAURANT_SUPPLIES ? "logistics_facilities_store_ops" : INVENTORY,
        subcategoryId: sub,
        name: `${label(sub)} (forecast)`,
        certainty: "modeled",
        source: "cogs",
        basis: food != null ? `${(Math.abs(r.ratio) * 100).toFixed(1)}% of ${dollars(s)} forecast sales — your ${food}% food and supplies` : cogsBasis(sub, r.ratio, s),
      });
    }
  }

  // 6. HQ frozen tubs: the Texas reorder rule's deliveries, each store paying for the tubs it uses.
  const hq = input.pool ? hqPlan(input.pool, levers, monthsAhead) : input.hq;
  for (const h of hq) {
    const austin = h.austinShare ?? settings.hqSplitAustinPct / 100;
    const share = store === "palmetto" ? austin : 1 - austin;
    const why = h.orders
      ? `${Math.round(share * 100)}% — ${storeName}'s share of the tubs both stores use at ${Math.round(h.orders.austin)} (Austin) and ${Math.round(h.orders.houston)} (Houston) orders a day`
      : `${Math.round(share * 100)}% (${storeName} share)`;
    const due = addBusinessDays(h.date, settings.hqTermsBusinessDays);
    push({
      id: `hq:${h.date}`,
      date: due,
      amount: (-h.cents / 100) * share,
      sd: (h.cents / 100) * share * 0.15,
      categoryId: INVENTORY,
      subcategoryId: HQ_FROZEN,
      name: `HQ frozen tubs · delivery ${h.date}`,
      certainty: "modeled",
      source: "hq",
      basis: `${h.tubs} tubs to fill the Houston walk-in${input.pool ? ", landing when a key flavor is down to its safety days at both stores' forecast orders a day," : ""} at HQ's açaí and non-açaí prices × ${why}, due ${settings.hqTermsBusinessDays} business days after delivery`,
      narrow: `Enter the payment schedule for the ${h.date} HQ order`,
    });
  }

  // 6b. Frozen freight (California → Texas) rides each HQ delivery, priced per tub from the last
  // shipment, on the card that paid it.
  const freight = input.freight;
  if (freight) {
    for (const h of hq) {
      push({
        id: `freight:${h.date}`,
        date: h.date,
        amount: -freight.perTub * h.tubs,
        sd: freight.perTub * h.tubs * 0.15,
        categoryId: "logistics_facilities_store_ops",
        subcategoryId: FROZEN_FREIGHT,
        name: `Frozen Food Express · delivery ${h.date}`,
        certainty: "modeled",
        source: "hq",
        basis: `${h.tubs} tubs × $${freight.perTub.toFixed(2)} a tub — the ${freight.date} shipment cost $${Math.round(freight.charge).toLocaleString("en-US")} for ${freight.tubs} tubs`,
        narrow: `Enter the freight quote for the ${h.date} HQ order`,
      });
    }
  }

  // 7. HQ dry goods every few months from the last order, invoiced per store.
  const dryCents = settings.dryGoodsCents[store] ?? 0;
  for (let n = 1; n <= 12 && dryCents > 0; n++) {
    const orderMonth = addMonths(month(settings.dryGoodsLastOrder), n * settings.dryGoodsEveryMonths);
    const order = onDay(orderMonth, Number(settings.dryGoodsLastOrder.slice(8, 10)));
    const due = addBusinessDays(order, settings.hqTermsBusinessDays);
    if (due > to) break;
    push({
      id: `dry_goods:${order}`,
      date: due,
      amount: -dryCents / 100,
      sd: (dryCents / 100) * 0.15,
      categoryId: INVENTORY,
      subcategoryId: HQ_DRY,
      name: `HQ dry goods · order ${order}`,
      certainty: "modeled",
      source: "dry_goods",
      basis: `Every ${settings.dryGoodsEveryMonths} months from the ${settings.dryGoodsLastOrder} order, at its amount`,
      narrow: `Enter the payment schedule for the ${order} dry-goods order`,
    });
  }

  // 8. Houston → Austin runs, paid by Austin.
  if (store === "palmetto" && runsPerMonth > 0) {
    for (const m of monthsAhead) {
      const runs = (runsPerMonth * daysLeft(m)) / daysIn(m);
      push({
        id: `runs:${m}`,
        date: mid(m),
        amount: (-runs * settings.runCostCents) / 100,
        sd: (settings.runCostCents / 100) * Math.max(0.5, Math.sqrt(runs) / 2),
        categoryId: "logistics_facilities_store_ops",
        subcategoryId: RUNS,
        name: "Houston → Austin runs (forecast)",
        certainty: "modeled",
        source: "runs",
        basis: `${runs.toFixed(1)} runs × $${(settings.runCostCents / 100).toFixed(0)} — Austin's freezer ÷ its tub use`,
      });
    }
  }

  // 8b. Bills paid once a year (the same vendor and amount, a year apart) come back a year on,
  // and stay out of the monthly averages below.
  const yearly = new Set<HistoryTxn>();
  for (const t of history) {
    if (t.amount >= 0 || modeledElsewhere(t) || t.date <= addDays(today, -366) || !t.counterparty) continue;
    const before = history.find(
      (o) =>
        o !== t &&
        sameBill(o, t) &&
        Math.abs(monthsDays(o.date, t.date) - 366) <= 21 &&
        Math.abs(o.amount - t.amount) <= Math.abs(t.amount) * 0.1,
    );
    if (!before) continue;
    yearly.add(t);
    yearly.add(before);
    const next = addDays(t.date, monthsDays(before.date, t.date) - 1);
    push({
      id: `yearly:${billKey(t)}:${month(next)}`,
      date: next < from ? from : next,
      amount: t.amount,
      sd: Math.abs(t.amount - before.amount),
      categoryId: t.categoryId,
      subcategoryId: t.subcategoryId,
      name: t.counterparty,
      certainty: "recurring",
      source: "detected",
      basis: `Paid once a year: ${before.date} and ${t.date}`,
      narrow: `Confirm ${t.counterparty} as a yearly rule`,
    });
  }

  // 9. Everything else: the category's 3-month average.
  // A store open under a full month has only its days since opening: scaled to a month, wide.
  const young = recent.length === 0;
  const rest = history.filter(
    (t) =>
      !modeledElsewhere(t) &&
      !recurringRows.has(t) &&
      !yearly.has(t) &&
      (young ? since != null && t.date >= since && t.date <= today : recent.includes(month(t.date))) &&
      !myRules.some((r) => ruleCovers(r, t)),
  );
  const byCat = new Map<string, HistoryTxn[]>();
  for (const t of rest) byCat.set(t.categoryId, [...(byCat.get(t.categoryId) ?? []), t]);
  if (young) {
    const bills = new Map<string, HistoryTxn[]>();
    for (const t of rest) {
      if (!t.counterparty || t.amount >= 0) continue;
      const key = `${t.subcategoryId ?? t.categoryId}|${t.counterparty.toLowerCase()}`;
      bills.set(key, [...(bills.get(key) ?? []), t]);
    }
    for (const [key, rows] of bills) {
      const total = sum(rows.map((t) => t.amount));
      if (total > -500) continue;
      suggestions.push({
        key,
        store,
        name: rows[0].counterparty!,
        categoryId: rows[0].categoryId,
        subcategoryId: rows[0].subcategoryId,
        counterparty: rows[0].counterparty,
        amountCents: Math.round(total * 100),
        dayOfMonth: median(rows.map((t) => Number(t.date.slice(8, 10)))),
        months: 1,
      });
    }
  }
  for (const [cat, rows] of byCat) {
    // Under a month open, the days since opening are its first month (rent lands once).
    const totals = young
      ? [sum(rows.map((t) => t.amount)) * (daysOpen < 31 ? 1 : 30.4 / daysOpen)]
      : recent.map((m) => sum(rows.filter((t) => month(t.date) === m).map((t) => t.amount)));
    const avg = mean(totals);
    const lc = label(cat).toLowerCase();
    const top = biggestPayees(rows);
    const basis = young
      ? `${storeName} has been open ${daysOpen} days: ${dollars(totals[0])} of ${lc} spend since ${since}${daysOpen < 31 ? " counted as one month" : ", scaled to a month"} — anything bought once for the opening inflates it${top ? `. Biggest: ${top}` : ""}`
      : `${recent.map((m, i) => `${monthShort(m)} ${dollars(totals[i])}`).join(" · ")} → ${dollars(avg)} a month of ${lc} spend that no rule or monthly bill covers (those are forecast on their own lines)${top ? `. Biggest: ${top}` : ""}`;
    for (const m of monthsAhead) {
      const part = daysLeft(m) / daysIn(m);
      push({
        id: `irregular:${cat}:${m}`,
        date: mid(m),
        amount: avg * part,
        sd: (young ? Math.abs(avg) * 0.5 : Math.max(stdev(totals), Math.abs(avg) * 0.25)) * part,
        categoryId: cat,
        subcategoryId: null,
        name: `${label(cat)} — other (forecast)`,
        certainty: "modeled",
        source: "irregular",
        basis: part < 1 ? `${basis}; × ${Math.round(part * 100)}% for the days left this month` : basis,
        narrow: young
          ? `Open ${daysOpen} days — add rent and regular bills as rules`
          : `Add known ${label(cat).toLowerCase()} spend as estimates`,
      });
    }
  }

  // An estimate saved against a line (`ovr:<line id>:…`) replaces it.
  const overridden = new Set(
    estimates
      .filter((e) => e.store === store && e.id.startsWith("ovr:"))
      .map((e) => e.id.slice(4, e.id.lastIndexOf(":"))),
  );
  const kept = lines.filter((l) => !overridden.has(l.id)).sort((a, b) => a.date.localeCompare(b.date));

  return { lines: kept, months: bands(kept, monthsAhead), ratios: own, suggestions, historyDays };
}

/** Money in's and money out's ranges at the forecast's orders a day, as a share of each: the ± 5% target. */
export function inOutPct(m: { moneyIn: number; moneyOut: number; inHalf: number; outHalf: number }): { in: number | null; out: number | null } {
  return {
    in: m.moneyIn >= 1 ? m.inHalf / m.moneyIn : null,
    out: m.moneyOut >= 1 ? m.outHalf / m.moneyOut : null,
  };
}

const pctText = (p: number | null) => (p == null ? "—" : `± ${Math.round(p * 100)}%`);

/** "in ± 6% · out ± 4%". */
export function inOutLabel(m: { moneyIn: number; moneyOut: number; inHalf: number; outHalf: number }): string {
  const p = inOutPct(m);
  return `in ${pctText(p.in)} · out ${pctText(p.out)}`;
}

/** How far a sales miss alone could move money in, as a share of it. */
export function volumePct(m: { moneyIn: number; volumeHalf: number }): number | null {
  return m.moneyIn >= 1 ? m.volumeHalf / m.moneyIn : null;
}

/** Cash flow's range in dollars, sales misses included: in − out, so its ± follows from theirs. */
export function cashRangeLabel(m: { low: number; high: number }): string {
  return `± $${Math.round((m.high - m.low) / 2).toLocaleString("en-US")}`;
}

/**
 * 90% half-width of these lines' total: each line's own spread, plus (with `volume`) each sales
 * month's miss netted across them.
 */
function halfWidth(ls: CashLine[], volume = true): number {
  const shared = new Map<string, number>();
  for (const l of ls) if (l.shock) shared.set(l.shock.month, (shared.get(l.shock.month) ?? 0) + l.shock.dollars);
  const own = sum(ls.map((l) => l.sd ** 2 - (l.shock?.dollars ?? 0) ** 2));
  const miss = volume ? sum([...shared.values()].map((x) => x * x)) : 0;
  return Z90 * Math.sqrt(Math.max(0, own + miss));
}

export function bands(lines: CashLine[], months: string[]): MonthBand[] {
  return months.map((m) => {
    const ls = lines.filter((l) => l.month === m);
    const moneyIn = sum(ls.filter((l) => l.amount > 0).map((l) => l.amount));
    const moneyOut = -sum(ls.filter((l) => l.amount < 0).map((l) => l.amount));
    const cashFlow = moneyIn - moneyOut;
    const half = halfWidth(ls);
    return {
      month: m,
      moneyIn: round2(moneyIn),
      moneyOut: round2(moneyOut),
      cashFlow: round2(cashFlow),
      low: round2(cashFlow - half),
      high: round2(cashFlow + half),
      inHalf: round2(halfWidth(ls.filter((l) => l.amount > 0), false)),
      outHalf: round2(halfWidth(ls.filter((l) => l.amount < 0), false)),
      volumeHalf: round2(Z90 * Math.abs(sum(ls.filter((l) => l.amount > 0).map((l) => l.shock?.dollars ?? 0)))),
    };
  });
}

/** Texas = both stores' lines; the split only moves HQ cost between them. */
export function combine(forecasts: Forecast[]): { lines: CashLine[]; months: MonthBand[] } {
  const lines = forecasts.flatMap((f) => f.lines).sort((a, b) => a.date.localeCompare(b.date));
  const months = [...new Set(forecasts.flatMap((f) => f.months.map((m) => m.month)))].sort();
  return { lines, months: bands(lines, months) };
}

/** The month as the card shows it: the bank's month-to-date plus the forecast for the rest. */
export function withMonthToDate(months: MonthBand[], history: HistoryTxn[], today: string): MonthBand[] {
  let moneyIn = 0;
  let moneyOut = 0;
  for (const t of history) {
    if (month(t.date) !== month(today) || t.date > today) continue;
    if (t.amount > 0) moneyIn += t.amount;
    else moneyOut -= t.amount;
  }
  const shift = moneyIn - moneyOut;
  return months.map((m) =>
    m.month === month(today)
      ? {
          ...m,
          moneyIn: m.moneyIn + moneyIn,
          moneyOut: m.moneyOut + moneyOut,
          cashFlow: m.cashFlow + shift,
          low: m.low + shift,
          high: m.high + shift,
        }
      : m,
  );
}

/** Actual business cash flow by month from bank history (closed months only make sense). */
export function actualByMonth(history: HistoryTxn[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of history) out.set(month(t.date), (out.get(month(t.date)) ?? 0) + t.amount);
  return out;
}

export interface NarrowItem {
  key: string;
  text: string;
  /** Share of the band's variance this would remove. */
  share: number;
  sd: number;
}

/** The lines that make the band widest, with what would make each sure. */
export function narrowing(lines: CashLine[], top = 5): NarrowItem[] {
  const total = sum(lines.map((l) => l.sd ** 2));
  if (!(total > 0)) return [];
  const by = new Map<string, { text: string; v: number }>();
  for (const l of lines) {
    if (!l.narrow || !(l.sd > 0)) continue;
    const key = `${l.store}|${l.narrow}`;
    const cur = by.get(key) ?? { text: l.narrow, v: 0 };
    cur.v += l.sd ** 2;
    by.set(key, cur);
  }
  return [...by.entries()]
    .map(([key, { text, v }]) => ({ key, text, share: v / total, sd: Math.sqrt(v) }))
    .filter((n) => n.share >= 0.01)
    .sort((a, b) => b.share - a.share)
    .slice(0, top);
}

/** Average monthly cash flow over the full months ahead (today's month is partly actual). */
export function averageCashFlow(months: MonthBand[], today: string): number {
  const full = months.filter((m) => m.month > month(today));
  return full.length ? mean(full.map((m) => m.cashFlow)) : 0;
}

/** A month's orders a day, average order, sales a day and labor as the forecast runs it, levers applied. */
export function monthPlan(
  input: ForecastInput,
  m: string,
): { orders: number; ticket: number; sales: number; hoursPerWeek: number; laborPct: number; labor: "lever" | "cap" | "schedule" | "recent" } {
  const d = demandBase(input);
  const lv = input.levers ?? {};
  const orders = (lv.ordersPerDay?.[input.store]?.[m] ?? d.ordersPerDay) * (lv.ordersMult ?? 1);
  const ticket = lv.ticket?.[input.store] ?? d.ticket;
  const sales = orders * ticket;
  const cph = d.costPerHour;
  const set = lv.labor?.[input.store]?.[m];
  const rule = staffRule(input);
  const hoursPerWeek = set
    ? set.kind === "hours"
      ? set.value
      : cph > 0
        ? ((set.value / 100) * sales * 7) / cph
        : 0
    : rule.hoursPerDay(sales) * 7;
  return {
    orders,
    ticket,
    sales,
    hoursPerWeek,
    laborPct: set?.kind === "pct" ? set.value : sales > 0 ? ((hoursPerWeek / 7) * cph * 100) / sales : 0,
    labor: set ? "lever" : rule.kind,
  };
}

/** Food and supplies other than HQ tubs as a % of sales: the lever, else the store's own (or Austin's) lately. */
export function foodPctOf(input: ForecastInput): number {
  const set = input.levers?.foodPct?.[input.store];
  if (set != null) return set;
  const own = storeRatios(input.history, input.trendDays, input.today, input.channelDays);
  const ratios = own.months < 2 && input.priors ? input.priors : own;
  return sum(Object.values(ratios.cogs).map((r) => -r.ratio)) * 100;
}

export type GoalLever = "orders" | "ticket" | "labor" | "food";

export interface GoalResult {
  lever: GoalLever;
  /** Orders and average order: × each store's; labor and food: % of sales at every store. */
  x: number;
  reached: boolean;
  /** Average full month before and after. */
  before: number;
  after: number;
  levers: Levers;
}

const GOAL_BOUNDS: Record<GoalLever, [number, number]> = { orders: [0.25, 4], ticket: [0.5, 2], labor: [5, 60], food: [5, 50] };

/**
 * One change, the same in every month and at every store in `stores` — orders a day or the
 * average order × some factor, or labor or food at some % of sales — that brings the average
 * full month's cash flow at those stores to `target`, by bisection on the forecast itself so timing (deposit lags,
 * pay days, HQ deliveries) is in it. Unreachable within the bounds: the bound closest to it.
 */
export function solveGoal(
  inputs: ForecastInput[],
  levers: Levers,
  opts: { target: number; lever: GoalLever; stores: StoreId[]; today: string },
): GoalResult {
  const scope = inputs.filter((i) => opts.stores.includes(i.store));
  const thisMonth = month(opts.today);
  const runAt = (lv: Levers) => averageCashFlow(combine(scope.map((i) => cashflowForecast({ ...i, levers: lv }))).months, opts.today);
  const ms = combine(scope.map((i) => cashflowForecast({ ...i, levers }))).months.map((b) => b.month).filter((m) => m >= thisMonth);
  const plans = new Map(scope.map((i) => [i.store, new Map(ms.map((m) => [m, monthPlan({ ...i, levers }, m)]))]));
  const apply = (x: number): Levers => {
    const next: Levers = { ...levers };
    for (const i of scope) {
      const p = plans.get(i.store)!;
      if (opts.lever === "orders")
        next.ordersPerDay = { ...next.ordersPerDay, [i.store]: Object.fromEntries(ms.map((m) => [m, p.get(m)!.orders * x])) };
      else if (opts.lever === "ticket") next.ticket = { ...next.ticket, [i.store]: p.get(ms[0])!.ticket * x };
      else if (opts.lever === "labor")
        next.labor = { ...next.labor, [i.store]: Object.fromEntries(ms.map((m) => [m, { kind: "pct" as const, value: x }])) };
      else next.foodPct = { ...next.foodPct, [i.store]: x };
    }
    return next;
  };
  const before = runAt(levers);
  let [lo, hi] = GOAL_BOUNDS[opts.lever];
  let fLo = runAt(apply(lo));
  let fHi = runAt(apply(hi));
  // Cash flow rises with orders and the average order, falls with labor and food %.
  const up = fHi >= fLo;
  const best = up ? hi : lo;
  const fBest = up ? fHi : fLo;
  if (fBest < opts.target) return { lever: opts.lever, x: best, reached: false, before, after: fBest, levers: apply(best) };
  const worst = up ? fLo : fHi;
  if (worst >= opts.target) {
    const x = up ? lo : hi;
    return { lever: opts.lever, x, reached: true, before, after: worst, levers: apply(x) };
  }
  for (let it = 0; it < 14; it++) {
    const mid = (lo + hi) / 2;
    const f = runAt(apply(mid));
    if (f >= opts.target === up) {
      hi = mid;
      fHi = f;
    } else {
      lo = mid;
      fLo = f;
    }
  }
  const x = up ? hi : lo;
  return { lever: opts.lever, x, reached: true, before, after: up ? fHi : fLo, levers: apply(x) };
}
