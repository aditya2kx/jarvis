import type {
  PayrollPremiumPayRow,
  PremiumPayRuleVersionRow,
} from "@/lib/bq/queries";
import { formatDate } from "@/lib/format";
import type { PayrollRowWithSolo } from "@/lib/payroll/solo-premium";

/**
 * Premium pay windows (Issue #642): "anyone working these dates earns at least
 * $X/h". Edited on /payroll; the nightly model pays max(base, rule rate) per hour
 * on rule dates, and the ADP draft keys it as its own rate line.
 */
export interface PremiumPayRuleDetails {
  label: string;
  startDate: string;
  endDate: string;
  rateCents: number;
  note: string;
}

export type PremiumPayRuleStatus = "upcoming" | "active" | "ended";

export interface PremiumPayRule extends PremiumPayRuleDetails {
  ruleId: string;
  status: PremiumPayRuleStatus;
  updatedBy: string | null;
  updatedAt: string;
  /** Every version, newest first, including the current one (user-preferences #31). */
  history: PremiumPayRuleVersionRow[];
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** Sanity bounds, not policy: a typo like 1825 for 18.25 must not reach payroll. */
export const MIN_RATE_CENTS = 100;
export const MAX_RATE_CENTS = 10_000;
export const MAX_RULE_DAYS = 366;

function days(startIso: string, endIso: string): number {
  return Math.round((Date.parse(`${endIso}T00:00:00Z`) - Date.parse(`${startIso}T00:00:00Z`)) / 86_400_000) + 1;
}

/** "18.25" → 1825. NaN for anything that is not dollars and whole cents, so a typo like 18.257 is refused, not rounded. */
export function rateCentsFromInput(input: string): number {
  const m = /^\s*(\d+)(?:\.(\d{1,2}))?\s*$/.exec(input);
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : NaN;
}

export function ruleProblems(d: PremiumPayRuleDetails): string[] {
  const problems: string[] = [];
  if (!d.label.trim()) problems.push("Give the rule a name, like “Holiday 2026”.");
  if (!ISO.test(d.startDate) || !ISO.test(d.endDate)) {
    problems.push("Pick a first and last date.");
  } else if (d.endDate < d.startDate) {
    problems.push("The last date is before the first date.");
  } else if (days(d.startDate, d.endDate) > MAX_RULE_DAYS) {
    problems.push("A rule can cover at most a year.");
  }
  if (!Number.isInteger(d.rateCents) || d.rateCents < MIN_RATE_CENTS || d.rateCents > MAX_RATE_CENTS) {
    problems.push("Hourly rate must be dollars and cents between $1.00 and $100.00, like 18.25.");
  }
  return problems;
}

/** "Dec 24 – Dec 25", or "Dec 24" for a one-day rule. */
export function formatRuleDates(startIso: string, endIso: string): string {
  return startIso === endIso ? formatDate(startIso) : `${formatDate(startIso)} – ${formatDate(endIso)}`;
}

export function ruleStatus(
  r: Pick<PremiumPayRuleDetails, "startDate" | "endDate">,
  todayIso: string,
): PremiumPayRuleStatus {
  if (todayIso < r.startDate) return "upcoming";
  if (todayIso > r.endDate) return "ended";
  return "active";
}

/**
 * Rule dates the model has already materialized (before today, CT) and so
 * must rebuild when a rule changes. Later dates are picked up by their own
 * nightly. Covers both versions so narrowing a rule clears the dates it left.
 */
export function datesToRecompute(
  versions: Pick<PremiumPayRuleDetails, "startDate" | "endDate">[],
  todayIso: string,
): string[] {
  const out = new Set<string>();
  for (const v of versions) {
    if (!ISO.test(v.startDate) || !ISO.test(v.endDate)) continue;
    const end = v.endDate < todayIso ? v.endDate : null;
    const last = end ?? prevDay(todayIso);
    for (let d = v.startDate; d <= last; d = nextDay(d)) out.add(d);
  }
  return [...out].sort();
}

function nextDay(iso: string): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function prevDay(iso: string): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

export function sameDetails(a: PremiumPayRuleDetails, b: PremiumPayRuleDetails): boolean {
  return samePay(a, b) && a.label.trim() === b.label.trim() && a.note.trim() === b.note.trim();
}

/** Same dates and rate: a rename or note edit, which changes nobody's pay. */
export function samePay(a: PremiumPayRuleDetails, b: PremiumPayRuleDetails): boolean {
  return a.startDate === b.startDate && a.endDate === b.endDate && a.rateCents === b.rateCents;
}

/**
 * Refusal for a pay change on dates whose payroll ADP already ran: the console
 * would stop matching what staff were paid. Null when every date is unpaid.
 */
export function paidPeriodProblem(
  dates: string[],
  unpaid: { start: string; end: string }[],
): string | null {
  const paid = dates.filter((d) => !unpaid.some((w) => w.start <= d && d <= w.end));
  if (!paid.length) return null;
  const span = paid.length === 1 ? paid[0] : `${paid[0]}…${paid[paid.length - 1]}`;
  return `${span} ${paid.length === 1 ? "is" : "are"} in a paid pay period, so this rule can't change pay there. Only the name and note can still be edited.`;
}

/** Group version rows into current rules (latest version, not deleted), newest first. */
export function currentRules(
  versions: PremiumPayRuleVersionRow[],
  todayIso: string,
): PremiumPayRule[] {
  const byId = new Map<string, PremiumPayRuleVersionRow[]>();
  for (const v of versions) {
    const list = byId.get(v.rule_id) ?? [];
    list.push(v);
    byId.set(v.rule_id, list);
  }
  const rules: PremiumPayRule[] = [];
  for (const [ruleId, list] of byId) {
    list.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const head = list[0]!;
    if (head.deleted) continue;
    rules.push({
      ruleId,
      label: head.label,
      startDate: head.start_date,
      endDate: head.end_date,
      rateCents: Number(head.rate_cents),
      note: head.note ?? "",
      status: ruleStatus({ startDate: head.start_date, endDate: head.end_date }, todayIso),
      updatedBy: head.created_by,
      updatedAt: head.created_at,
      history: list,
    });
  }
  return rules.sort((a, b) => b.startDate.localeCompare(a.startDate) || a.label.localeCompare(b.label));
}

export interface PremiumPayLine {
  rateDollars: number;
  hours: number;
  labels: string;
}

export interface PayrollRowWithPremium extends PayrollRowWithSolo {
  /** Hours paid at a premium pay rule rate. A slice of Total hours, like solo. */
  premium_pay_hours: number;
  /** Those hours at the rule rate: the whole ADP rate line, not the uplift. */
  premium_pay_wages: number;
  premium_pay_lines: PremiumPayLine[];
}

export interface PremiumPayMerge {
  rows: PayrollRowWithPremium[];
  hours: number;
  wages: number;
  /** Over base, integer cents. Format with formatCents. */
  upliftCents: number;
  labels: string[];
  people: number;
}

function nameKey(name: string): string {
  return (name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Attach premium pay lines to payroll rows (after mergeSoloPremium).
 *
 * Money is priced the way ADP prices the rate line — hours (2 dp) x rate —
 * so the console Total pay matches the Preview gross. Hours are clamped to the
 * regular hours not already on the solo line, which is what is left in the
 * base row for the draft to move.
 */
export function mergePremiumPay(
  rows: PayrollRowWithSolo[],
  premium: PayrollPremiumPayRow[],
): PremiumPayMerge {
  const byName = new Map<string, PayrollPremiumPayRow[]>();
  for (const p of premium ?? []) {
    const k = nameKey(String(p.employee ?? ""));
    byName.set(k, [...(byName.get(k) ?? []), p]);
  }
  let hours = 0;
  let wages = 0;
  let upliftCents = 0;
  let people = 0;
  const labels = new Set<string>();

  const merged = rows.map((row): PayrollRowWithPremium => {
    const lines = (byName.get(nameKey(String(row.employee ?? ""))) ?? [])
      .slice()
      .sort((a, b) => Number(b.rate_cents) - Number(a.rate_cents));
    const base = Number(row.wage_rate_dollars) || 0;
    let room = Math.max(
      round2((Number(row.hours_worked) || 0) - (Number(row.ot_hours) || 0) - (row.solo_hours || 0)),
      0,
    );
    const kept: PremiumPayLine[] = [];
    for (const l of lines) {
      const rate = Number(l.rate_cents) / 100;
      const h = Math.min(round2(Number(l.hours) || 0), room);
      if (h <= 0 || rate <= base) continue;
      room = round2(room - h);
      kept.push({ rateDollars: rate, hours: h, labels: String(l.labels ?? "") });
    }
    if (!kept.length) {
      return { ...row, premium_pay_hours: 0, premium_pay_wages: 0, premium_pay_lines: [] };
    }
    const lineWages = round2(kept.reduce((s, l) => s + round2(l.hours * l.rateDollars), 0));
    const uplift = Math.round(kept.reduce((s, l) => s + l.hours * (l.rateDollars - base), 0) * 100);
    const h = round2(kept.reduce((s, l) => s + l.hours, 0));
    hours += h;
    wages += lineWages;
    upliftCents += uplift;
    people += 1;
    for (const l of kept) for (const label of l.labels.split(", ").filter(Boolean)) labels.add(label);
    const totalWages = round2(row.total_wages + uplift / 100);
    return {
      ...row,
      premium_pay_hours: h,
      premium_pay_wages: lineWages,
      premium_pay_lines: kept,
      primary_wages: round2(totalWages - row.solo_wages - lineWages),
      total_wages: totalWages,
      est_total_pay: (Number(row.est_total_pay) || 0) + uplift / 100,
    };
  });

  return {
    rows: merged,
    hours: round2(hours),
    wages: round2(wages),
    upliftCents,
    labels: [...labels].sort(),
    people,
  };
}
