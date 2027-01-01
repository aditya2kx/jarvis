import { AlertTriangle, ArrowRight, ChevronDown, BadgeCheck, CalendarCheck, Flag, Landmark, MessageSquare, Pencil, Plus, Target, Camera, Check, ListChecks, Package, PartyPopper, Star, Trophy, Users, X, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  activeIn, monthsAhead, notBegun, awarded, canReadNotes, canSee, openFrom, reviseAll, type EditScope, stopFrom, dateRange, daysLeft, describeChanges, elapsedFraction, goalResult, nextStep, paycheckAfter, paycheckFor, periodLabel, periodOf, periodRange, needsReview, validPct, withinRules, hoursImpact, joinHours, totalOf, sameGoal, teams, standing, flagSummary, statusWord, countedOf, isInventory, PURCHASES,
  type Award,
  type Access, type Change, type Goal, type GoalKind, type GoalProgress, type GoalResult, type Item, type Measure, type Part, type PartProgress, type PartResult, type Purchase, type Standing, type Status, type StatusWord, type Viewer,
} from "./goalRules";
import { ApiError, device } from "./api";
import { applyView, goalsApi, INSIGHTS, MANAGERS, MONTHS, OWNER, PAY, PAYS_FROM, problem, STORES, TODAY, type Act, type GoalsView, type Manager, type Submission } from "./goalsData";
import { EventTasks, type EventActions } from "./EventTasks";
import { GoalForm, type GoalDraft } from "./GoalForm";
import { DetailPane, FilterBar, FilterSelect, LinkText, Notes, OutLink, Section, type NoteLike } from "./parts";
import { GOALS, ProjectSwitch, usePlaces } from "./Projects";
import { Door } from "./Tracker";
import { Avatar, Button, chicagoDate, Confetti, cx, dayLabel, Input, Notice, Sheet, time, Toast, useWide } from "./ui";

const KIND_ICON: Record<GoalKind, LucideIcon> = {
  coverage: CalendarCheck,
  events: PartyPopper,
  stock: Package,
  tasks: ListChecks,
  social: Camera,
  reviews: Star,
  other: Target,
};

const SHORT_NAME: Record<GoalKind, string> = {
  coverage: "Coverage",
  events: "Popups",
  stock: "Stock & budget",
  tasks: "Tasks on time",
  social: "Instagram",
  reviews: "Google reviews",
  other: "",
};

/** The same few words on every goal and every part of one. */
const STATUS: Record<StatusWord, { label: string; className: string }> = {
  met: { label: "Met", className: "bg-success-ink text-white" },
  on_track: { label: "On track", className: "bg-success/15 text-success-ink" },
  attention: { label: "Needs attention", className: "bg-primary/10 text-primary" },
  not_met: { label: "Not met", className: "bg-destructive/10 text-destructive" },
  not_started: { label: "Not started", className: "bg-muted text-muted-foreground" },
};

const money = (n: number) => `$${n.toLocaleString("en-US")}`;
const plural = (n: number, unit: string) => `${n.toLocaleString("en-US")} ${unit}${n === 1 || unit.endsWith("s") || unit === "likes + views" ? "" : "s"}`;
const key = (goal: Goal, month: string) => `${goal.series ?? goal.id}@${periodOf(goal.cadence, month)}`;
const nameOf = (id: string) => (id === OWNER.id ? OWNER.name : MANAGERS.find((m) => m.id === id)?.name ?? id);
const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const firstOf = (id: string) => nameOf(id).split(" ")[0];
/** "Maya", "Maya and Priya", "Maya, Priya and Sam". */
const team = (ids: string[]) => ids.map(firstOf).join(", ").replace(/, ([^,]*)$/, " and $1");
const each = (goal: Goal) => (goal.people.length > 1 ? " each" : "");
const storeNames = (ids: string[]) => STORES.filter((s) => ids.includes(s.id)).map((s) => s.name).join(" + ");
const namesNow = () => new Map([[OWNER.id, OWNER.name], ...MANAGERS.map((m) => [m.id, m.name] as [string, string])]);
const noteWhen = (iso: string) => `${dayLabel(chicagoDate(iso))} · ${time(iso)}`;
const monthShort = (month: string) => new Date(`${month}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

/** From before bonuses started: shown, but nothing in it is decided or paid. */
const isExample = (period: string) => periodRange(period)[0].slice(0, 7) < PAYS_FROM;
const exampleNote = () => `Example only. Bonuses start ${periodLabel(PAYS_FROM)}.`;

const isAhead = (period: string) => periodRange(period)[0] > TODAY;

/** What is known about a part before its period begins; empty when there is nothing to say yet. */
function aheadSummary({ measure, graceDays, source }: Part, progress?: PartProgress): string {
  switch (measure.kind) {
    case "zero": {
      const total = totalOf(progress);
      return total === undefined ? "" : graceDays === undefined ? `${plural(total, "shift")} scheduled` : `${plural(total, "task")} due`;
    }
    case "atLeast": {
      if (progress?.value !== undefined) return `${progress.value.toLocaleString("en-US")} of ${plural(measure.target, measure.unit)} so far`;
      if (source !== "Event tasks") return `${plural(measure.target, measure.unit)} to reach`;
      const planned = progress?.items.filter((i) => i.state === "planned").length ?? 0;
      return `${planned} of ${plural(measure.target, measure.unit)} planned`;
    }
    case "atMost":
      return `${money(measure.target)} budget`;
    case "floor":
      return progress?.value === undefined ? `Keep ${measure.target}${measure.unit}` : `${progress.value.toFixed(1)}${measure.unit} now, keep ${measure.target}${measure.unit}`;
    default: {
      const never: never = measure;
      return never;
    }
  }
}

/** One line saying where a part stands, e.g. "2 of 4 events" or "98 of 104 covered · 2 excused". */
function summary({ measure, graceMinutes, graceDays }: Part, value: number, progress?: PartProgress): string {
  switch (measure.kind) {
    case "zero": {
      const excused = progress?.items.filter((i) => i.state === "excused").length ?? 0;
      return flagSummary({ unit: measure.unit, counts: value, excused, total: totalOf(progress), kind: graceDays !== undefined ? "task" : graceMinutes !== undefined ? "timed" : "shift" });
    }
    case "atLeast":
      return `${value.toLocaleString("en-US")} of ${plural(measure.target, measure.unit)}`;
    case "atMost":
      return `${money(value)} of ${money(measure.target)}`;
    case "floor":
      return `${value.toFixed(1)}★ (keep ${measure.target}★)`;
    default: {
      const never: never = measure;
      return never;
    }
  }
}

function StatusPill({ status, closed, toReview, small }: { status: Status; closed: boolean; toReview?: number; small?: boolean }) {
  const word = statusWord(status, closed, toReview);
  const s = STATUS[word];
  return (
    <span className={cx("inline-flex shrink-0 items-center gap-1 rounded-full font-medium", small ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-[13px]", s.className)}>
      {word === "met" && <Check aria-hidden className="size-3.5" />}
      {word === "not_met" && <X aria-hidden className="size-3.5" />}
      {s.label}
    </span>
  );
}

/** Once the owner has decided, the decision replaces the status: it is what gets paid. */
function RowPill({ result, award, closed, toReview, small }: { result: GoalResult; award?: Award; closed: boolean; toReview: number; small?: boolean }) {
  if (!award) return <StatusPill status={result.status} closed={closed} toReview={toReview} small={small} />;
  return (
    <span className={cx("inline-flex shrink-0 items-center gap-1 rounded-full font-medium", small ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-[13px]", award.pct ? "bg-success-ink text-white" : "bg-destructive/10 text-destructive")}>
      <BadgeCheck aria-hidden className="size-3.5" />
      Awarded {award.pct}%
    </span>
  );
}

/** How a goal's badge looks: its bonus is awarded or hit, on track, still open, or gone. */
type Badge = "won" | "on_track" | "open" | "missed";
function badgeOf(r: Row, closed: boolean): Badge {
  if (r.award) return r.award.pct ? "won" : "missed";
  const s = standingOf(r, closed);
  return s === "hit" ? "won" : s;
}
const BADGE: Record<Badge, { icon: string; bar: string; amount: string }> = {
  won: { icon: "bg-success-ink text-white shadow-card", bar: "bg-success-ink", amount: "text-success-ink" },
  on_track: { icon: "bg-success text-white shadow-card", bar: "bg-success", amount: "text-success-ink" },
  open: { icon: "border-2 border-dashed border-ring bg-card text-primary", bar: "bg-border", amount: "text-foreground" },
  missed: { icon: "bg-muted text-muted-foreground/60", bar: "bg-destructive/40", amount: "text-muted-foreground line-through" },
};

/** The same colours, quieter, on the goal's own row. */
const ROW_ICON: Record<Badge, string> = {
  won: "bg-success-ink text-white",
  on_track: "bg-success/15 text-success-ink",
  open: "bg-primary/10 text-primary",
  missed: "bg-muted text-muted-foreground",
};

/** One badge per goal that lights up as its bonus is earned, and what the lit ones add up to. */
function BonusBadges({ rows, closed, earned, hit, onTrack, open, lost, viewer, example }: { rows: Row[]; closed: boolean; example: boolean; earned: number; hit: number; onTrack: number; open: number; lost: number; viewer: Viewer }) {
  return (
    <div>
      <ul className="flex gap-1.5">
        {rows.map((r, i) => {
          const badge = badgeOf(r, closed);
          const Icon = KIND_ICON[r.goal.kind];
          return (
            <li key={r.goal.id} title={r.goal.title} className="flex min-w-0 max-w-32 flex-1 flex-col items-center gap-1.5">
              <span className={cx("pop relative flex size-11 items-center justify-center rounded-full", BADGE[badge].icon)} style={{ animationDelay: `${i * 70}ms` }}>
                <Icon aria-hidden className="size-5" />
                {badge === "won" && <Check aria-hidden strokeWidth={3.5} className="absolute -bottom-0.5 -right-0.5 size-4 rounded-full bg-card p-0.5 text-success-ink" />}
                {badge === "missed" && <X aria-hidden strokeWidth={3} className="absolute -bottom-0.5 -right-0.5 size-4 rounded-full bg-card p-0.5 text-destructive" />}
              </span>
              <span className={cx("h-1.5 w-full rounded-full", BADGE[badge].bar)} aria-hidden />
              <span className={cx("text-[13px] font-bold tabular-nums", BADGE[badge].amount)}>
                <span className="sr-only">{r.goal.title}: </span>
                {money(r.award?.pct ? r.result.earned : r.goal.bonus)}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[13px] font-medium">
        {earned > 0 && <Dot className="bg-success-ink" text={`${money(earned)} awarded`} />}
        {hit > 0 && <Dot className="bg-success-ink" text={`${money(hit)} hit${example ? "" : `, needs ${viewer.owner ? "your" : `${OWNER.name}'s`} OK`}`} />}
        {onTrack > 0 && <Dot className="bg-success" text={`${money(onTrack)} on track`} />}
        {open > 0 && (closed || earned + hit + onTrack + lost > 0) && <Dot className="border-2 border-ring" text={`${money(open)} ${example ? "flagged" : closed ? `flagged, ${viewer.owner ? "you decide" : `${OWNER.name} decides`}` : "still to earn"}`} />}
        {lost > 0 && <Dot className="bg-destructive/40" text={`${money(lost)} missed`} />}
      </p>
    </div>
  );
}

/** Counts up to the amount, from what was shown before. */
function CountUp({ to }: { to: number }) {
  const [n, setN] = useState(0);
  const shown = useRef(0);
  useEffect(() => {
    const from = shown.current;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const began = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const t = still ? 1 : Math.min(1, Math.max(0, now - began) / 700);
      shown.current = t === 1 ? to : Math.round(from + (to - from) * (1 - (1 - t) ** 3));
      setN(shown.current);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [to]);
  return <>{money(n)}</>;
}

const Dot = ({ className, text }: { className: string; text: string }) => (
  <span className="inline-flex items-center gap-1.5">
    <span aria-hidden className={cx("size-2 rounded-full", className)} />
    {text}
  </span>
);

function Progress({ value, target, kind }: { value: number; target: number; kind: Measure["kind"] }) {
  const pct = Math.min(100, target ? (value / target) * 100 : 0);
  const over = kind === "atMost" && value > target;
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
      <span className={cx("block h-full rounded-full transition-[width] duration-500", over ? "bg-destructive" : "bg-success")} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Flagged items on a goal the owner has not excused or counted yet. An hours change caused by an uncovered
 * shift is reviewed with that shift. */
const toReview = (goal: Goal, progress: GoalProgress | undefined) => {
  const impact = hoursImpact(progress);
  return goal.parts
    .filter((p) => p.measure.kind === "zero")
    .flatMap((p) => (progress?.[p.id]?.items ?? []).filter((i) => needsReview(i) && !(p.id === "hours" && impact.has(i.id))));
};

const hitHours = (progress: GoalProgress | undefined) => {
  const impact = hoursImpact(progress);
  return (progress?.shifts?.items ?? []).filter((i) => i.state === "counts" && impact.has(i.id)).length;
};

const HitHours = ({ n }: { n: number }) => (
  <span className="mt-1 flex items-start gap-1 text-[13px] font-semibold text-destructive">
    <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
    <span>{plural(n, "uncovered shift")} changed store hours</span>
  </span>
);

/** The part most worth working on next: at risk first. */
function topStep(result: GoalResult, period: string) {
  const days = daysLeft(period, TODAY);
  const over = result.parts.find((p) => p.part.measure.kind === "atMost" && p.status === "missed");
  if (over && over.part.measure.kind === "atMost") return { text: `${money(over.value - over.part.measure.target)} over budget`, urgent: true };
  const steps = result.parts.flatMap((p) => {
    const text = nextStep(p.part.measure, p.value, p.status, days);
    const holding = result.status === "on_track" && p.part.measure.kind === "zero";
    return text ? [{ text: holding ? `Keep it up for ${days === 1 ? "the last day" : `the ${days} days left`}` : text, urgent: p.status === "at_risk" }] : [];
  });
  return steps.sort((a, b) => Number(b.urgent) - Number(a.urgent))[0];
}

const standingOf = (r: Row, closed: boolean): Standing => {
  const s = standing(r.result.status, closed, r.pending);
  return s === "on_track" && r.result.parts.some((p) => p.untouched) ? "open" : s;
};

/** A goal's own amount, in the same words as the person's total. */
function amountText(row: Row, closed: boolean): string {
  const { goal, result, award } = row;
  if (award) return `${money(result.earned)} of ${money(goal.bonus)}`;
  const s = standingOf(row, closed);
  switch (s) {
    case "hit":
      return `${money(goal.bonus)} hit`;
    case "missed":
      return `${money(goal.bonus)} missed`;
    case "on_track":
      return `for ${money(goal.bonus)}`;
    case "open":
      return `Up to ${money(goal.bonus)}`;
    default: {
      const never: never = s;
      return never;
    }
  }
}

/** One period of a person's goals: its dates, what it can still pay, and the paycheck that carries it. */
function PeriodHeader({ block, rows, mine, viewer, onSend, onWithdraw }: {
  block: PayrollBlock;
  rows: Row[];
  mine: boolean;
  viewer: Viewer;
  onSend: () => void;
  onWithdraw: () => void;
}) {
  const [start] = periodRange(block.period);
  const q = /Q(\d)$/.exec(block.period);
  const name = q ? `Q${q[1]}` : new Date(`${start}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
  const total = rows.reduce((a, r) => a + (r.result.status === "not_started" && !r.result.open ? 0 : r.goal.bonus), 0);
  const [earned, undecided, lost] = (["earned", "open", "lost"] as const).map((k) => rows.reduce((a, r) => a + r.result[k], 0));
  const at = (s: Standing): number => rows.reduce((a, r) => a + (standingOf(r, block.closed) === s ? r.result.open : 0), 0);
  /** What they would get if the period ended like this. */
  const soFar = block.closed ? 0 : earned + at("hit") + at("on_track");
  const possible = earned + undecided - at("missed");
  const big = soFar || possible;
  /** Every goal is on track, hit or awarded in full. */
  const full = big > 0 && earned + at("hit") + at("on_track") === total;
  const lit = soFar > 0 || earned + at("hit") > 0;
  return (
    <div className={cx("space-y-4 border-t border-border px-4 py-4 sm:px-5", lit ? "bg-linear-to-br from-success/20 via-success/8 to-transparent" : "bg-linear-to-br from-accent to-transparent")}>
      <div>
        <p className="flex items-center justify-between gap-3 text-[15px] font-semibold">
          {name}
          {full && (
            <span className="pop relative inline-flex items-center gap-1.5 rounded-full bg-success-ink px-2.5 py-1 text-[13px] text-white">
              <Trophy aria-hidden className="size-3.5" />
              Full bonus{block.closed ? "" : " on track"}
              <Confetti />
            </span>
          )}
        </p>
        <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[14px] font-medium text-muted-foreground">
          <span className={cx("text-4xl font-extrabold tabular-nums tracking-tight", lit ? "text-success-ink" : "text-primary")}><CountUp to={big} /></span>
          {soFar && undecided ? `so far, of ${money(possible)} possible` : undecided === 0 ? `of ${money(total)} awarded` : block.closed ? (at("hit") === possible ? "hit" : "possible") : "up for grabs"}
        </p>
      </div>
      <BonusBadges rows={rows} closed={block.closed} earned={earned} hit={at("hit")} onTrack={at("on_track")} open={at("open")} lost={lost + at("missed")} viewer={viewer} example={isExample(block.period)} />
      {isExample(block.period) ? (
        <p className="text-[13px] text-muted-foreground">{exampleNote()}</p>
      ) : block.closed ? (
        <PayrollRow block={block} viewer={viewer} onSend={onSend} onWithdraw={onWithdraw} />
      ) : (
        <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <Landmark aria-hidden className="size-3.5 shrink-0" />
          {mine ? "On your" : "On the"} {fmtDay(paycheckAfter(block.period, PAY).check)} paycheck, once {viewer.owner ? "you approve" : `${OWNER.name} approves`}
        </p>
      )}
    </div>
  );
}

interface Row {
  goal: Goal;
  /** It stops after this period; a new version of it taking over is not a stop. */
  last: boolean;
  progress?: GoalProgress;
  /** What the parts say on their own, before any award. */
  raw: GoalResult;
  /** What is paid: the award when the owner has decided, otherwise `raw`. */
  result: GoalResult;
  award?: Award;
  /** Flagged items waiting for the owner. */
  pending: number;
  /** Flagged shifts, not excused, that changed the store's hours: the worst kind. */
  hitHours: number;
  comments: NoteLike[];
}

/** One person's bonus for one period, on its way to payroll. */
interface PayrollBlock {
  key: string;
  person: string;
  /** Goals paid in this period; a period with none has nothing to send. */
  goals: number;
  period: string;
  closed: boolean;
  amount: number;
  description: string;
  /** Goals the owner has not picked a share for: nothing goes to payroll until this is 0. */
  undecided: number;
  submission?: Submission;
}

function PayrollRow({ block, viewer, onSend, onWithdraw }: { block: PayrollBlock; viewer: Viewer; onSend: () => void; onWithdraw: () => void }) {
  const next = paycheckFor(TODAY, PAY);
  const sub = block.submission;
  if (sub) {
    return (
      <div className="space-y-1 rounded-lg border border-success/30 bg-success/5 p-3 text-[13px]">
        <p className="flex items-center gap-2 font-medium text-success">
          <Check aria-hidden className="size-4" />
          {money(sub.amount)} sent to payroll
        </p>
        <p>
          On the <span className="font-medium">{fmtDay(sub.paycheck.check)}</span> paycheck (pay period {dateRange(sub.paycheck.start, sub.paycheck.end, false)})
        </p>
        <p className="text-muted-foreground">“{sub.description}” · {sub.by}, {dayLabel(chicagoDate(sub.at))}</p>
        {viewer.owner && (
          <button onClick={onWithdraw} className="min-h-9 font-medium text-primary hover:underline">
            Take back
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className={cx("font-medium", block.undecided > 0 && "text-primary")}>
          {block.undecided > 0 ? `${viewer.owner ? "Pick" : `${OWNER.name} still has to pick`} the % for ${plural(block.undecided, "goal")}${viewer.owner ? " first" : ""}` : <>Ready for payroll · <span className="tabular-nums">{money(block.amount)}</span></>}
        </p>
        {viewer.owner && (
          <Button className="min-h-9 shrink-0 px-3 text-[13px]" disabled={block.undecided > 0} onClick={onSend}>
            Approve & send to payroll
          </Button>
        )}
      </div>
      <p className="text-muted-foreground">
        Goes on the {fmtDay(next.check)} paycheck (pay period {dateRange(next.start, next.end, false)}){block.undecided > 0 ? " if sent today" : ` as “${block.description}”`}
      </p>
      {!viewer.owner && block.undecided === 0 && <p className="text-muted-foreground">Waiting for {OWNER.name} to approve.</p>}
    </div>
  );
}

interface YearSoFar {
  earned: number;
  paid: number;
  /** Closed periods this year; nothing to say before the first one ends. */
  closed: number;
}

function YearLine({ ytd, mine }: { ytd: YearSoFar; mine: boolean }) {
  if (!ytd.closed || !ytd.earned) return null;
  const year = TODAY.slice(0, 4);
  const paid = ytd.paid >= ytd.earned ? "all on paychecks" : ytd.paid > 0 ? `${money(ytd.paid)} paid so far` : `waiting for ${OWNER.name}'s OK`;
  return (
    <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
      <Trophy aria-hidden className="size-3.5 shrink-0 text-success" />
      <span>
        {mine ? "You've earned " : ""}
        <span className="font-semibold tabular-nums text-foreground">{money(ytd.earned)}</span>
        {mine ? ` in ${year} so far` : ` earned in ${year}`} · {paid}
      </span>
    </p>
  );
}

interface Review {
  goal: Goal;
  month: string;
  n: number;
  /** How many of them someone has commented on. */
  explained: number;
  hitHours: number;
}

/** What is waiting on the owner across both stores: flagged items, and ended periods to send to payroll. */
function NeedsYou({ reviews, ready, only, onOpen, onSendAll }: {
  reviews: Review[];
  ready: PayrollBlock[];
  /** The store or person the page is filtered to, if any. */
  only?: string;
  onOpen: (r: Review) => void;
  onSendAll: (blocks: PayrollBlock[]) => void;
}) {
  const periods = [...new Set(ready.map((b) => b.period))];
  const n = reviews.length + periods.length;
  const next = paycheckFor(TODAY, PAY);
  return (
    <Section title={n ? `Needs you · ${n}` : "Needs you"}>
      {n === 0 ? (
        <p className="flex items-center gap-2 text-[14px] text-muted-foreground">
          <Check aria-hidden className="size-4 text-success" />
          {only ? `Nothing to approve for ${only}.` : "All caught up. Nothing to approve."}
        </p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-card">
          {periods.map((period) => {
            const blocks = ready.filter((b) => b.period === period);
            const undecided = blocks.reduce((a, b) => a + b.undecided, 0);
            return (
              <li key={period} className="space-y-2 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[15px] font-semibold">
                      {periodLabel(period)} bonuses · <span className="tabular-nums">{money(blocks.reduce((a, b) => a + b.amount, 0))}</span>
                    </p>
                    <p className="text-[13px] tabular-nums text-muted-foreground">{blocks.map((b) => `${firstOf(b.person)} ${money(b.amount)}`).join(" · ")}</p>
                  </div>
                  <Button className="min-h-10 shrink-0 px-3 text-[14px]" disabled={undecided > 0} onClick={() => onSendAll(blocks)}>
                    Approve all & send
                  </Button>
                </div>
                <p className={cx("text-[13px]", undecided ? "font-medium text-primary" : "text-muted-foreground")}>
                  {undecided
                    ? `Pick the % for ${plural(undecided, "goal")} first.`
                    : `Goes on the ${fmtDay(next.check)} paycheck, one line per manager with what they earned.`}
                </p>
              </li>
            );
          })}
          {reviews.map((r) => (
            <li key={key(r.goal, r.month)}>
              <button
                onClick={() => onOpen(r)}
                className="flex w-full items-start gap-3 p-4 text-left transition hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-muted"
              >
                <Flag aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-medium leading-snug">
                    {storeNames(r.goal.stores)}: {plural(r.n, "flagged item")} to review
                  </span>
                  <span className="block text-[13px] text-muted-foreground">
                    {r.goal.title}
                    {r.goal.people.length < MANAGERS.filter((m) => r.goal.stores.includes(m.store)).length && ` · ${team(r.goal.people)}`}
                    {r.explained > 0 && ` · ${r.explained} with comments`}
                  </span>
                  {r.hitHours > 0 && <HitHours n={r.hitHours} />}
                </span>
                <ArrowRight aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

interface StoreCost {
  id: string;
  name: string;
  month: number;
  quarter: number;
  earned: number;
  paid: number;
}

/** What the program can cost each store: the periods being viewed, and the year so far. */
function BonusCost({ rows, month, monthClosed, quarterClosed }: { rows: StoreCost[]; month: string; monthClosed: boolean; quarterClosed: boolean }) {
  const all = rows.length > 1 ? [...rows, rows.reduce((t, r) => ({ ...t, month: t.month + r.month, quarter: t.quarter + r.quarter, earned: t.earned + r.earned, paid: t.paid + r.paid }), { id: "total", name: "Total", month: 0, quarter: 0, earned: 0, paid: 0 })] : rows;
  const open = !monthClosed || !quarterClosed;
  return (
    <Section title="Bonus cost" action={open ? <span className="text-xs text-muted-foreground">Running periods show the most they can cost</span> : undefined}>
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table className="w-full text-left text-[14px] tabular-nums [&_td]:px-3 [&_th]:px-3 sm:[&_td]:px-4 sm:[&_th]:px-4">
          <thead className="text-[13px] text-muted-foreground">
            <tr>
              <th className="px-4 py-3 font-medium">Store</th>
              <th className="px-4 py-3 font-medium">{monthShort(month)}</th>
              <th className="px-4 py-3 font-medium">{periodLabel(periodOf("quarterly", month))}</th>
              <th className="px-4 py-3 font-medium">{TODAY.slice(0, 4)} so far</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {all.map((r) => (
              <tr key={r.id} className={cx(r.id === "total" && "font-semibold")}>
                <td className="px-4 py-3">{r.name}</td>
                <td className="px-4 py-3">{money(r.month)}</td>
                <td className="px-4 py-3">{money(r.quarter)}</td>
                <td className="whitespace-nowrap px-4 py-3">
                  {money(r.earned)}
                  <span className="block text-[12px] font-normal text-muted-foreground">{money(r.paid)} paid</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

/** What one person can earn and has earned. The goals themselves are listed once for the store (`StoreGoals`). */
function PersonCard({ manager, rows, month, payroll, ytd, viewer, onSend, onWithdraw }: {
  manager: Manager;
  ytd: YearSoFar;
  rows: Row[];
  month: string;
  payroll: PayrollBlock[];
  viewer: Viewer;
  onSend: (block: PayrollBlock) => void;
  onWithdraw: (block: PayrollBlock) => void;
}) {
  const mine = viewer.id === manager.id;
  const atRisk = rows.filter((r) => !r.award && r.result.parts.some((p) => p.status === "at_risk"));
  const groups = payroll.map((b) => ({ block: b, rows: rows.filter((r) => periodOf(r.goal.cadence, month) === b.period) })).filter((g) => g.rows.length > 0);
  return (
    <article className={cx("overflow-hidden rounded-xl border bg-card shadow-card", mine ? "border-primary/30" : "border-border")}>
      <header className="space-y-2 p-4 sm:p-5">
        <div className="flex items-center gap-3">
          <Avatar id={manager.id} name={manager.name} size="lg" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[17px] font-semibold">{mine ? "Your bonus" : manager.name}</h3>
            <p className="truncate text-[13px] text-muted-foreground">{mine ? `${manager.name} · ${manager.role}` : manager.role}</p>
          </div>
        </div>
        <YearLine ytd={ytd} mine={mine} />
        {mine && atRisk.length > 0 && (
          <p className="text-[14px] font-medium text-primary">
            {atRisk.length === 1 ? "1 goal needs you" : `${atRisk.length} goals need you`} now · worth up to {money(atRisk.reduce((a, r) => a + r.goal.bonus, 0))}
          </p>
        )}
      </header>
      {groups.map((g) => (
        <section key={g.block.key} aria-label={periodLabel(g.block.period)}>
          <PeriodHeader block={g.block} rows={g.rows} mine={mine} viewer={viewer} onSend={() => onSend(g.block)} onWithdraw={() => onWithdraw(g.block)} />
        </section>
      ))}
    </article>
  );
}

/** A store's goals, each listed once however many managers share it. */
function StoreGoals({ rows, month, managers, viewer, onOpen, openId }: {
  rows: Row[];
  month: string;
  /** How many managers the store has: a goal with fewer says whose it is. */
  managers: number;
  viewer: Viewer;
  onOpen: (id: string) => void;
  openId: string | null;
}) {
  const periods = [month, periodOf("quarterly", month)].map((p) => ({ p, group: rows.filter((r) => periodOf(r.goal.cadence, month) === p) })).filter((x) => x.group.length > 0);
  return (
    <article className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
      {periods.map(({ p, group }) => (
        <section key={p} aria-label={`${periodLabel(p)} goals`} className="border-border [&+&]:border-t">
          <p className="flex flex-wrap items-baseline justify-between gap-x-3 bg-muted/30 px-4 py-3 text-[15px] font-semibold sm:px-5">
            {periodLabel(p)} goals
            <span className="text-[13px] font-normal tabular-nums text-muted-foreground">
              {dateRange(...periodRange(p), false)} · {isAhead(p) ? `starts ${fmtDay(periodRange(p)[0])}` : elapsedFraction(p, TODAY) >= 1 ? "ended" : `${plural(daysLeft(p, TODAY), "day")} left`}
            </span>
          </p>
          <ul className="divide-y divide-border border-t border-border">
        {group.map((row) => {
          const { goal, progress, result, award, pending, hitHours, comments } = row;
          const Icon = KIND_ICON[goal.kind];
          const period = periodOf(goal.cadence, month);
          const step = award ? undefined : topStep(result, period);
          const notes = canReadNotes(viewer, goal) ? comments : [];
          return (
            <li key={goal.id}>
              <button
                onClick={() => onOpen(key(goal, month))}
                aria-current={openId === key(goal, month) ? "true" : undefined}
                className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-muted aria-[current]:bg-muted/60 aria-[current]:shadow-[inset_3px_0_0_var(--primary)] sm:px-5"
              >
                <span className={cx("flex size-9 shrink-0 items-center justify-center rounded-lg", ROW_ICON[isAhead(period) ? "missed" : badgeOf(row, elapsedFraction(period, TODAY) >= 1)])}>
                  <Icon className="size-[18px]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-medium leading-snug">
                    {goal.title}
                    {goal.people.length < managers && goal.people.length > 0 && goal.people.join() !== viewer.id && <span className="font-normal text-muted-foreground"> · {team(goal.people)}</span>}
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-[13px] text-muted-foreground">
                    {isAhead(period) && result.open ? result.parts.map((p) => aheadSummary(p.part, progress?.[p.part.id])).filter(Boolean).join(" · ") : result.status === "not_started" ? `Starts ${periodLabel(goal.starts ?? "")}` : result.parts.map((p) => summary(p.part, p.value, progress?.[p.part.id])).join(" · ")}
                  </span>
                  {hitHours > 0 && (!viewer.owner || pending === 0) && <HitHours n={hitHours} />}
                  {step && (
                    <span className={cx("mt-1 flex items-start gap-1 text-[13px] font-medium", step.urgent ? "text-primary" : "text-foreground")}>
                      <ArrowRight aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                      <span>{step.text}</span>
                    </span>
                  )}
                  {row.last && elapsedFraction(period, TODAY) < 1 && <span className="mt-1 block text-[13px] text-muted-foreground">Last {goal.cadence === "quarterly" ? "quarter" : "month"} for this goal</span>}
                  {(pending > 0 || notes.length > 0) && (
                    <span className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px]">
                      {pending > 0 && (
                        <span className="inline-flex items-center gap-1 font-medium text-primary">
                          <Flag aria-hidden className="size-3" />
                          {viewer.owner ? `${pending} to review` : `${pending} for ${OWNER.name} to review`}
                        </span>
                      )}
                      {notes.length > 0 && (
                        <span className="inline-flex items-center gap-1 text-muted-foreground">
                          <MessageSquare aria-hidden className="size-3" />
                          {notes.length}
                        </span>
                      )}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <RowPill result={result} award={award} closed={elapsedFraction(period, TODAY) >= 1} toReview={pending} small />
                  <span className="text-[13px] tabular-nums text-muted-foreground">
                    {amountText(row, elapsedFraction(period, TODAY) >= 1)}{viewer.owner && each(goal)}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
          </ul>
        </section>
      ))}
    </article>
  );
}

/** What can be done with the items of a goal. Each resolves once it is saved. */
interface ItemActions {
  /** Returns the tap's id, for undoing it. */
  act: (act: Act, ids: string[], reason: string) => Promise<string>;
  undo: (batch: string, id?: string) => Promise<void>;
  sort: (id: string, product: string, inventory: boolean) => Promise<void>;
  event: EventActions;
}

/** For taps that need nothing after: the reason a save failed is already on screen. */
const quietly = (p: Promise<unknown>) => void p.catch(() => {});

interface DetailProps {
  row: Row;
  progress: GoalProgress | undefined;
  period: string;
  viewer: Viewer;
  on: ItemActions;
  onAward: (pct: number, reason: string) => Promise<void>;
  onComment: (text: string) => Promise<void>;
  onEdit: () => void;
  /** Sent to payroll: the payout is fixed until the owner takes it back. */
  sent: boolean;
}

function GoalDetail({ row, progress, period, viewer, on, onAward, onComment, onEdit, sent }: DetailProps) {
  const { goal, result, award } = row;
  const impact = hoursImpact(progress);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [last, setLast] = useState<{ batch: string; what: string } | null>(null);
  const pick = (ids: string[], on: boolean) => {
    setLast(null);
    setPicked((was) => new Set(on ? [...was, ...ids] : [...was].filter((id) => !ids.includes(id))));
  };
  const actOnPicked = async (act: Act, reason: string) => {
    const batch = await on.act(act, [...picked], reason);
    setLast(act === "comment" ? null : { batch, what: `${picked.size} ${act === "excuse" ? "excused" : "counted"}` });
    setPicked(new Set());
  };
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <RowPill result={result} award={award} closed={elapsedFraction(period, TODAY) >= 1} toReview={row.pending} />
        <span className="text-[15px] tabular-nums">
          {award ? <><span className="font-semibold">{money(result.earned)}</span> of {money(goal.bonus)}</> : <>{standingOf(row, elapsedFraction(period, TODAY) >= 1) === "on_track" ? "for" : "Up to"} <span className="font-semibold">{money(goal.bonus)}</span></>}{viewer.owner && each(goal)}
        </span>
        <span className="text-[13px] text-muted-foreground">
          {goal.cadence === "monthly" ? "Monthly" : "Quarterly"} · {dateRange(...periodRange(period))}
        </span>
      </div>
      {goal.rule && <Notice>{goal.rule}</Notice>}
      {INSIGHTS && (goal.kind === "social" || goal.kind === "reviews") && (
        <a href={`${INSIGHTS}#${goal.kind === "social" ? "instagram" : "reviews"}`} className="flex min-h-12 items-center gap-3 rounded-xl border border-border px-4 py-2 transition hover:bg-muted/60 active:bg-muted">
          {goal.kind === "social" ? <Camera aria-hidden className="size-4 text-primary" /> : <Star aria-hidden className="size-4 text-primary" />}
          <span className="flex-1">
            <span className="block text-[15px] font-medium">{goal.kind === "social" ? "All posts and insights" : "All reviews and insights"}</span>
            {goal.kind === "social" && <span className="block text-[13px] text-muted-foreground">Add a missing post or fix its store</span>}
          </span>
          <ArrowRight aria-hidden className="size-4 text-muted-foreground" />
        </a>
      )}
      {viewer.owner && elapsedFraction(period, TODAY) < 1 && (
        <Button variant="outline" className="min-h-10" onClick={onEdit}>
          <Pencil className="size-4" />
          Edit goal
        </Button>
      )}
      {result.status !== "not_started" && <Payout key={`${goal.id}@${period}`} goal={goal} award={award} viewer={sent ? { ...viewer, owner: false } : viewer} period={period} sent={sent} onAward={onAward} />}
      {result.parts.map((p, n) => (
        <PartSection key={p.part.id} result={p} listedBelow={p.part.measure.kind === "floor" && result.parts[n + 1]?.part.source === p.part.source} across={goal.stores.length > 1} impact={impact} days={!award ? daysLeft(period, TODAY) : 0} progress={progress?.[p.part.id]} viewer={viewer} period={period} store={goal.stores[0]} picked={picked} onPick={pick} on={on} />
      ))}
      {canReadNotes(viewer, goal) && (
        <Notes
          title="Comments"
          hint={
            <>
              <MessageSquare aria-hidden className="size-3.5" />
              {viewer.owner ? `Shared with ${team(goal.people)}.` : `Seen by ${team([...goal.people.filter((p) => p !== viewer.id), OWNER.id])}.`} Paste a link to point to a message, review or post.
            </>
          }
          placeholder="Add a comment on this goal"
          notes={row.comments}
          names={namesNow()}
          readOnly={false}
          when={noteWhen}
          onSend={onComment}
        />
      )}
      <History changes={goal.history} />
      {picked.size > 0 && <BulkBar count={picked.size} viewer={viewer} onAct={(act, reason) => quietly(actOnPicked(act, reason))} onClear={() => setPicked(new Set())} />}
      {picked.size === 0 && last && (
        <div role="status" className={cx(BAR, "flex items-center gap-2")}>
          <Check aria-hidden className="size-4 text-success" />
          <span className="mr-auto text-sm font-medium tabular-nums">{last.what}</span>
          <Button variant="outline" className="min-h-10" onClick={() => quietly(on.undo(last.batch).then(() => setLast(null)))}>Undo</Button>
          <button aria-label="Dismiss" onClick={() => setLast(null)} className="rounded-full p-2 text-muted-foreground hover:bg-muted"><X className="size-5" /></button>
        </div>
      )}
    </div>
  );
}

const BAR = "sticky bottom-3 z-10 rounded-xl border border-border bg-card p-3 shadow-float";

/** One decision or comment for everything picked, with one shared reason. */
function BulkBar({ count, viewer, onAct, onClear }: { count: number; viewer: Viewer; onAct: (act: Act, reason: string) => void; onClear: () => void }) {
  const [act, setAct] = useState<Act | null>(null);
  return (
    <div role="group" aria-label="Selected items" className={cx(BAR, "space-y-2")}>
      <div className="flex items-center gap-2">
        <span className="mr-auto text-sm font-medium tabular-nums">{count} selected</span>
        {!act && <button aria-label="Clear selection" onClick={onClear} className="-my-1 rounded-full p-2 text-muted-foreground hover:bg-muted"><X className="size-5" /></button>}
      </div>
      {act ? (
        <ActForm key={act} act={act} count={count} onCancel={() => setAct(null)} onSubmit={(reason) => onAct(act, reason)} />
      ) : (
        <div className="flex gap-2">
          {viewer.owner && <Button className="min-h-10 flex-1 px-3" onClick={() => setAct("excuse")}>Excuse</Button>}
          {viewer.owner && <Button variant="outline" className="min-h-10 flex-1 px-3" onClick={() => setAct("count")}>Count</Button>}
          <Button variant="outline" className="min-h-10 flex-1 px-3" onClick={() => setAct("comment")}>Comment</Button>
        </div>
      )}
    </div>
  );
}

function PartSection({ result, listedBelow, across, impact, days, progress, viewer, period, store, picked, onPick, on }: {
  result: PartResult;
  /** The part after this one lists the same items (a rating, and the reviews behind it), so they show once. */
  listedBelow: boolean;
  across: boolean;
  /** Uncovered shifts and store-hours changes that go together (`hoursImpact`). */
  impact: Map<string, Item[]>;
  /** Days left to act; 0 once the owner has decided the payout. */
  days: number;
  progress: GoalProgress[string] | undefined;
  viewer: Viewer;
  period: string;
  store: string;
  picked: ReadonlySet<string>;
  onPick: (ids: string[], on: boolean) => void;
  on: ItemActions;
}) {
  const { part, value, status } = result;
  const m = part.measure;
  const [all, setAll] = useState(false);
  const [showSwaps, setShowSwaps] = useState(false);
  const spending = part.source === PURCHASES;
  const log = m.kind !== "zero" && part.source !== "Event tasks";
  const known = (progress?.items ?? []).filter((i) => i.state !== "covered");
  // A log reads newest first; what is flagged or planned reads in the order it happens.
  const items = log ? [...known].reverse() : known;
  const bought = spending ? items.flatMap((i) => (i.lines ?? []).map((line) => ({ line, item: i }))).sort((a, b) => b.line.date.localeCompare(a.line.date)) : [];
  const swaps = (progress?.items ?? []).filter((i) => i.state === "covered");
  // Flagged items all need a look; a long log of posts or invoices starts short.
  const short = log && !listedBelow && (spending ? bought : items).length > 6;
  const hit = part.id === "shifts" ? items.filter((i) => impact.has(i.id)) : [];
  const rest = items.filter((i) => !impact.has(i.id));
  /** Hours changes already told with the shift that caused them. */
  const above = part.id === "hours" ? items.length - rest.length : 0;
  const shown = all || !short ? rest : rest.slice(0, 6);
  /** Picking is for several at once; a single item keeps its own buttons. */
  const waiting = m.kind === "zero" ? [...hit, ...rest].filter(needsReview).map((i) => i.id) : [];
  const allPicked = waiting.every((id) => picked.has(id));
  const row = (i: Item) => (
    <ItemRow key={i.id} item={i} picked={picked.has(i.id)} onPick={waiting.length > 1 && waiting.includes(i.id) ? () => onPick([i.id], !picked.has(i.id)) : undefined} linked={impact.get(i.id)} zero={m.kind === "zero"} dollars={m.unit === "$"} shift={part.id === "shifts" && i.lateMinutes === undefined} across={across} viewer={viewer} on={on} />
  );
  // A rating that holds already says what to keep.
  const step = m.kind === "floor" && status === "on_track" ? undefined : nextStep(m, value, status, days);
  return (
    <Section
      title={part.label}
    >
      <div className="space-y-3 rounded-xl border border-border p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[15px] font-semibold tabular-nums">{isAhead(period) ? aheadSummary(part, progress) : summary(part, value, progress)}</p>
          <StatusPill status={status} closed={elapsedFraction(period, TODAY) >= 1} toReview={m.kind === "zero" ? items.filter(needsReview).length : 0} small />
        </div>
        {m.kind !== "zero" && <Progress value={value} target={m.target} kind={m.kind} />}
        {spending && m.kind !== "zero" && value > m.target && <p className="text-[13px] font-medium text-primary">{money(value - m.target)} over</p>}
        {step && (
          <p className={cx("flex items-start gap-1.5 text-[13px] font-medium", status === "at_risk" ? "text-primary" : "text-foreground")}>
            <ArrowRight aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            {step}
          </p>
        )}
        {part.graceMinutes !== undefined && <p className="text-[13px] text-muted-foreground">Starting up to {part.graceMinutes} minutes late is fine.</p>}
        {part.graceDays !== undefined && <p className="text-[13px] text-muted-foreground">{part.graceDays ? `Up to ${plural(part.graceDays, "day")} after the due date is fine.` : "Due on the due date."}</p>}
        {progress?.valueNote && <p className="text-[13px] text-muted-foreground">{progress.valueNote}{log && !listedBelow && items.length > 0 && " · latest first"}</p>}
        {Object.entries(progress?.byStore ?? {}).map(([s, x]) => x.note && (
          <p key={s} className="text-[13px] text-muted-foreground">{across && <span className="font-medium">{storeNames([s])}: </span>}{x.note}</p>
        ))}
        {part.source === "Event tasks" ? (
          <EventTasks items={items} target={m.kind === "atLeast" ? m.target : 0} viewer={viewer} owner={OWNER.name} today={TODAY} range={periodRange(period)} store={store} when={noteWhen} on={on.event} />
        ) : bought.length > 0 ? (
          <>
            <ul className="divide-y divide-border text-[13px]">
              {(all || !short ? bought : bought.slice(0, 6)).map(({ line, item: i }, n) => (
                <PurchaseRow key={n} line={line} sorted={i.sorted} onSort={viewer.owner ? (product, inventory) => quietly(on.sort(i.id, product, inventory)) : undefined} />
              ))}
            </ul>
            {items.some((i) => i.comments?.length) && <ul className="space-y-1 rounded-lg bg-muted/60 px-3 py-2 text-[13px]">{items.flatMap((i) => i.comments ?? []).map((c, n) => <ThreadLine key={n} note={c} />)}</ul>}
          </>
        ) : listedBelow || isAhead(period) ? null : items.length === 0 || spending ? (
          <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Check aria-hidden className="size-4 text-success" />
            {m.kind === "zero" ? `No ${m.unit}s so far` : "Nothing logged yet"}
          </p>
        ) : (
          <>
            {waiting.length > 1 && (
              <button onClick={() => onPick(waiting, !allPicked)} className="min-h-9 text-[13px] font-medium text-primary hover:underline">
                {allPicked ? "Clear selection" : `Select all ${waiting.length} to review`}
              </button>
            )}
            {hit.length > 0 && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 pt-3">
                <p className="text-[13px] font-semibold text-destructive">Changed store hours</p>
                <ul className="-mx-1 divide-y divide-border">{hit.map(row)}</ul>
              </div>
            )}
            {above > 0 && <p className="text-[13px] text-muted-foreground">{above} from uncovered shifts, shown with the shift above.{rest.length > 0 && " The rest:"}</p>}
            {shown.length > 0 && <ul className="-mx-1 divide-y divide-border">{shown.map(row)}</ul>}
          </>
        )}
        {short && (
          <button onClick={() => setAll((a) => !a)} className="min-h-9 text-[13px] font-medium text-primary hover:underline">
            {all ? "Show fewer" : `Show all ${(spending ? bought : items).length}`}
          </button>
        )}
        {swaps.length > 0 && (
          <div className="border-t border-border pt-3">
            <button
              aria-expanded={showSwaps}
              onClick={() => setShowSwaps((s) => !s)}
              className="flex min-h-9 w-full items-center justify-between gap-2 text-left text-[13px] font-medium text-muted-foreground transition hover:text-foreground"
            >
              {plural(swaps.length, "callout")} covered by a teammate
              <ChevronDown aria-hidden className={cx("size-4 transition-transform", showSwaps && "rotate-180")} />
            </button>
            {showSwaps && <ul className="-mx-1 divide-y divide-border">
              {swaps.map((i) => (
                <ItemRow key={i.id} item={i} zero dollars={false} shift across={across} viewer={viewer} on={on} />
              ))}
            </ul>}
          </div>
        )}
      </div>
    </Section>
  );
}

/** The reason or comment, for one item or for everything picked. */
function ActForm({ act, prefill = "", count = 1, onSubmit, onCancel }: { act: Act; prefill?: string; count?: number; onSubmit: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(prefill);
  const many = count > 1;
  const placeholder = act === "comment" ? "Add a comment" : act === "count" ? `Why ${many ? "they count" : "it counts"} (optional)` : `Why ${many ? "they're" : "it's"} excused (optional)`;
  const blocked = act === "comment" && !text.trim();
  const submit = () => { if (!blocked) onSubmit(text.trim()); };
  return (
    <div className="flex gap-2">
      <Input autoFocus aria-label={placeholder} placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} className="min-h-9 text-[14px]" />
      <Button className="min-h-9 shrink-0 whitespace-nowrap px-3 text-[13px]" disabled={blocked} onClick={submit}>
        {act === "comment" ? "Send" : act === "count" ? (many ? `Count ${count}` : "Count it") : many ? `Excuse ${count}` : "Excuse"}
      </Button>
      <Button variant="ghost" className="min-h-9 px-2" aria-label="Cancel" onClick={onCancel}><X className="size-4" /></Button>
    </div>
  );
}

/** A long customer comment starts short, so one review never fills the screen. */
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= 220) return <>{text}</>;
  return (
    <>
      <span className={cx("break-words", !open && "line-clamp-4")}>{text}</span>
      <button aria-expanded={open} onClick={() => setOpen((o) => !o)} className="min-h-8 text-[13px] font-medium text-primary hover:underline">{open ? "Show less" : "Show more"}</button>
    </>
  );
}

/** One item behind a number. Every flagged item works the same way on every goal: anyone who can see it
 * comments, and only the owner excuses it or counts it. */
function ItemRow({ item, picked = false, onPick, linked = [], zero, dollars, shift, across, viewer, on }: {
  item: Item;
  picked?: boolean;
  /** Set when this item can be picked for a bulk action. */
  onPick?: () => void;
  /** The store-hours changes this shift led to; the decision here covers them too. */
  linked?: Item[];
  zero: boolean;
  dollars: boolean;
  /** A shift can also be marked as not needed. */
  shift: boolean;
  /** The goal spans stores: say which one this happened at. */
  across: boolean;
  viewer: Viewer;
  on: ItemActions;
}) {
  const [act, setAct] = useState<Act | null>(null);
  const [text, setText] = useState("");
  const start = (a: Act, prefill = "") => {
    setAct(a);
    setText(prefill);
  };
  const submit = (reason: string) => {
    if (act) quietly(on.act(act, [item.id], reason).then(() => setAct(null)));
  };
  const day = dayLabel(item.date).replace(/^\w+, /, "");
  const open = zero && needsReview(item);
  const link = "min-h-8 text-[13px] font-medium text-primary hover:underline";
  return (
    <li className={cx("space-y-2 px-1 py-2.5 transition-colors", picked && "bg-primary/5")}>
      <div className="flex items-start gap-3">
        {onPick ? (
          <button aria-pressed={picked} aria-label={`${picked ? "Unselect" : "Select"} ${item.title}`} onClick={onPick} className="-my-1 w-14 shrink-0 py-1.5 text-left text-[12px] tabular-nums text-muted-foreground">
            {day}
            <span className={cx("mt-1.5 flex size-6 items-center justify-center rounded-md border-2 transition", picked ? "border-primary bg-primary text-primary-foreground" : "border-ring bg-card")}>
              {picked && <Check aria-hidden className="size-4" strokeWidth={3} />}
            </span>
          </button>
        ) : (
          <span className="w-14 shrink-0 pt-0.5 text-[12px] tabular-nums text-muted-foreground">{day}</span>
        )}
        <span className="min-w-0 flex-1">
          <span className={cx("block text-[14px]", item.state === "excused" && "text-muted-foreground line-through decoration-muted-foreground/50")}><LongText text={item.title} /></span>
          <span className="block text-[12px] text-muted-foreground">
            {across && item.store && `${storeNames([item.store])} · `}
            {item.detail}
            {item.links ? item.links.map((url, n) => <span key={url}>{(item.detail || n > 0) && " · "}<OutLink url={url} /></span>) : `${item.detail ? " · " : ""}${item.source}`}
          </span>
          {linked.map((l) => (
            <span key={l.id} className={cx("mt-1 flex items-start gap-1 text-[13px] font-medium", item.state === "excused" ? "text-muted-foreground" : "text-destructive")}>
              <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {l.title}
                {/* One link per item: the callout's own, and this one only when there is none. */}
                {!item.links && l.links?.map((url) => <span key={url} className="font-normal"> <OutLink url={url} /></span>)}
              </span>
            </span>
          ))}
        </span>
        {item.value !== undefined && !zero && <span className="shrink-0 text-[13px] tabular-nums">{dollars ? money(item.value) : item.value.toLocaleString("en-US")}</span>}
        {item.state === "excused" && <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">Excused</span>}
        {zero && item.state === "counts" && item.decision && <span className="shrink-0 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">Counts</span>}
      </div>
      {(item.decision || item.comments?.length) && (
        <ul className="ml-[4.25rem] space-y-1 rounded-lg bg-muted/60 px-3 py-2 text-[13px]">
          {item.comments?.map((c, i) => <ThreadLine key={i} note={c} />)}
          {item.decision && <ThreadLine note={item.decision} what={item.decision.approved ? "excused it" : "counted it"} />}
        </ul>
      )}
      {act ? (
        <div className="ml-[4.25rem]"><ActForm act={act} prefill={text} onSubmit={submit} onCancel={() => setAct(null)} /></div>
      ) : (
        <div className={cx("ml-[4.25rem] flex flex-wrap items-center gap-x-4", picked && "invisible")}>
          {open && viewer.owner && (
            <>
              <button className={link} onClick={() => start("excuse")}>Excuse</button>
              <button className={link} onClick={() => start("count")}>Count it</button>
            </>
          )}
          {open && !viewer.owner && shift && <button className={link} onClick={() => start("comment", "We didn't need this shift, we had enough people")}>Shift wasn't needed</button>}
          {viewer.owner && item.decision?.batch && (
            <button className={link} onClick={() => item.decision?.batch && quietly(on.undo(item.decision.batch, item.id))}>Undo</button>
          )}
          <button className={viewer.owner ? "min-h-8 text-[13px] text-muted-foreground hover:text-foreground hover:underline" : link} onClick={() => start("comment")}>Add a comment</button>
        </div>
      )}
    </li>
  );
}

const dollarsAndCents = (v: number) => `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** One charge: what counts against the budget, the order it paid for, and each product in it. */
function PurchaseRow({ line, sorted, onSort }: { line: Purchase; sorted?: Record<string, boolean>; onSort?: (product: string, inventory: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const counted = countedOf(line, sorted);
  const left = line.value - counted;
  return (
    <li className="py-2">
      <div className="flex justify-between gap-3">
        <span className="min-w-0"><span className="tabular-nums text-muted-foreground">{dayLabel(line.date).replace(/^\w+, /, "")}</span> {line.title}</span>
        <span className={cx("shrink-0 tabular-nums", counted === 0 && "text-muted-foreground")}>{dollarsAndCents(counted)}</span>
      </div>
      {Math.abs(left) >= 0.005 && <p className="text-[12px] text-muted-foreground">{dollarsAndCents(line.value)} paid, {dollarsAndCents(left)} not inventory</p>}
      {line.note && <p className="text-[12px] text-muted-foreground">{line.note}</p>}
      {(line.items || line.link) && (
        <div className="flex flex-wrap items-center gap-x-4">
          {line.items && (
            <button aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex min-h-8 items-center gap-1 font-medium text-primary hover:underline">
              {plural(line.items.length, "item")}
              <ChevronDown aria-hidden className={cx("size-3.5 transition-transform", open && "rotate-180")} />
            </button>
          )}
          {line.link && <OutLink url={line.link} />}
        </div>
      )}
      {open && (
        <ul className="mb-1 divide-y divide-border rounded-lg bg-muted/60 px-3">
          {line.items?.map((b) => {
            const yes = isInventory(b, sorted);
            const tag = cx("text-[12px] font-medium", yes ? "text-success" : "text-muted-foreground");
            return (
              <li key={b.title} className="flex items-start justify-between gap-3 py-1.5">
                <span className="min-w-0">
                  <span className={cx("block break-words", !yes && "text-muted-foreground")}>{(b.qty ?? 1) > 1 && `${b.qty} × `}{b.title}</span>
                  {onSort ? (
                    <button aria-label={`${b.title}: ${yes ? "counts" : "not inventory"}. Change`} onClick={() => onSort(b.title, !yes)} className={cx(tag, "min-h-8 hover:underline")}>{yes ? "Counts" : "Not inventory"} · Change</button>
                  ) : (
                    <span className={tag}>{yes ? "Counts" : "Not inventory"}</span>
                  )}
                </span>
                <span className={cx("shrink-0 tabular-nums", !yes && "text-muted-foreground")}>{dollarsAndCents(b.value)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

const ThreadLine = ({ note, what }: { note: NonNullable<Item["comments"]>[number]; what?: string }) => (
  <li className="break-words">
    <span className="font-medium">{note.by.split(" ")[0]}</span>
    {what ? ` ${what}` : ""}
    {note.reason && <>: <LinkText text={note.reason} /></>} {note.link && <OutLink url={note.link} />} <span className="whitespace-nowrap text-[12px] text-muted-foreground">{noteWhen(note.at)}</span>
  </li>
);

const QUICK = [100, 90, 80, 50, 0];

/** The owner picks one share for the whole goal, from the facts. A manager sees the decision. */
function Payout({ goal, award, viewer, period, sent, onAward }: {
  goal: Goal;
  award?: Award;
  viewer: Viewer;
  period: string;
  sent: boolean;
  onAward: (pct: number, reason: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [pct, setPct] = useState(award ? String(award.pct) : "");
  const [reason, setReason] = useState("");
  const n = Number(pct);
  const ok = pct !== "" && validPct(n);
  const pay = (p: number) => money(Math.round((goal.bonus * p) / 100));
  const decided = award && !editing;
  const closed = elapsedFraction(period, TODAY) >= 1;
  const ends = fmtDay(periodRange(period)[1]);
  return (
    <Section title="Payout">
      <div className={cx("space-y-3 rounded-xl border p-4", decided ? "border-success/30 bg-success/5" : "border-border")}>
        {decided ? (
          <>
            <p className="text-[15px]">
              <span className="font-semibold tabular-nums">{award.pct}% · {pay(award.pct)}</span> of {money(goal.bonus)}{viewer.owner && each(goal)} for {periodLabel(period)}
            </p>
            <p className="text-[13px] text-muted-foreground">
              {award.by}, {dayLabel(chicagoDate(award.at))}{award.reason ? `: “${award.reason}”` : ""}
              {sent && " · sent to payroll"}
            </p>
            {viewer.owner && (
              <button onClick={() => setEditing(true)} className="min-h-9 text-[13px] font-medium text-primary hover:underline">
                Change
              </button>
            )}
          </>
        ) : isExample(period) ? (
          <p className="text-[14px] text-muted-foreground">{exampleNote()}</p>
        ) : viewer.owner && closed ? (
          <>
            <p className="text-[14px] text-muted-foreground">
              Pick one % for the whole goal. {team(goal.people)} {goal.people.length > 1 ? `each get that share of ${money(goal.bonus)}` : `gets that share of ${money(goal.bonus)}`}.
            </p>
            <div role="group" aria-label="Share of the bonus" className="flex flex-wrap gap-1.5">
              {QUICK.map((q) => (
                <button
                  key={q}
                  aria-pressed={n === q && pct !== ""}
                  onClick={() => setPct(String(q))}
                  className={cx(
                    "min-h-9 rounded-lg border px-3 text-[13px] font-medium tabular-nums transition active:scale-[0.97]",
                    n === q && pct !== "" ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:border-ring hover:bg-accent",
                  )}
                >
                  {q}%
                </button>
              ))}
              <span className="relative w-24">
                <Input inputMode="numeric" aria-label="Other percent" value={pct} onChange={(e) => setPct(e.target.value.replace(/\D/g, "").slice(0, 3))} className="min-h-9 pr-7 text-right text-[14px] tabular-nums" />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-muted-foreground">%</span>
              </span>
            </div>
            {!ok && pct !== "" && <Notice tone="error">Pick a whole percent from 0 to 100.</Notice>}
            <Input placeholder={`Note for ${team(goal.people)} (optional)`} value={reason} onChange={(e) => setReason(e.target.value)} className="text-[14px]" />
            <div className="flex justify-end gap-2">
              {award && <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>}
              <Button
                disabled={!ok}
                onClick={() => {
                  quietly(onAward(n, reason.trim()).then(() => {
                    setEditing(false);
                    setReason("");
                  }));
                }}
              >
                Award {ok ? `${pay(n)}${each(goal)}` : ""}
              </Button>
            </div>
          </>
        ) : (
          <p className="text-[14px] text-muted-foreground">
            {viewer.owner ? "You decide" : `${OWNER.name} decides`} what share of {money(goal.bonus)} to pay{closed ? "" : ` once it ends on ${ends}`}.
          </p>
        )}
      </div>
    </Section>
  );
}

function History({ changes }: { changes: Change[] }) {
  return (
    <Section title="Changes">
      <ul className="space-y-1.5 text-[13px] text-muted-foreground">
        {[...changes].reverse().map((c, i) => (
          <li key={i}>
            {dayLabel(chicagoDate(c.at))} · {c.by}: {c.what}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function AccessSheet({ access, history, onToggle, onClose }: { access: Access; history: Change[]; onToggle: (store: string, person: string) => void; onClose: () => void }) {
  return (
    <Sheet title="Who can open Goals & bonus" onClose={onClose}>
      <div className="space-y-6">
        <p className="text-[14px] text-muted-foreground">Someone ticked here can open Goals & bonus and sees only their own goals and bonus. For everyone else it isn't listed. You always see both stores.</p>
        {STORES.map((s) => (
          <Section key={s.id} title={s.name}>
            <ul className="divide-y divide-border rounded-xl border border-border">
              {MANAGERS.filter((m) => m.store === s.id).map((m) => {
                const on = (access[s.id] ?? []).includes(m.id);
                return (
                  <li key={m.id}>
                    <label className="flex min-h-14 cursor-pointer items-center gap-3 px-3 transition hover:bg-muted/60">
                      <Avatar id={m.id} name={m.name} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[15px] font-medium">{m.name}</span>
                        <span className="block text-[12px] text-muted-foreground">{m.role}</span>
                      </span>
                      <input type="checkbox" checked={on} onChange={() => onToggle(s.id, m.id)} className="size-5 accent-[var(--primary)]" />
                    </label>
                  </li>
                );
              })}
            </ul>
          </Section>
        ))}
        {history.length > 0 && <History changes={history} />}
      </div>
    </Sheet>
  );
}

/** Goals & bonus: each manager's goals for the month (and its quarter), what they are worth, and every
 * item behind each number. The API decides what is in `data`; every tap goes to it and comes back as new data. */
function GoalsScreen({ data, onData }: { data: GoalsView; onData: (v: GoalsView) => void }) {
  const wide = useWide();
  const [view, setView] = useState("now");
  const month = view === "now" ? TODAY.slice(0, 7) : periodRange(view)[1].slice(0, 7);
  const [as, setAs] = useState(data.me.id);
  const [store, setStore] = useState("all");
  const [person, setPerson] = useState("all");
  const { goals, progress, awards, comments, payroll: submissions, access = {}, access_history: accessHistory = [] } = data;
  const places = usePlaces();
  const [editing, setEditing] = useState<{ goal?: Goal; version: number } | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [accessOpen, setAccessOpen] = useState(false);
  const [toast, setToast] = useState("");

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const viewer: Viewer = { id: as, owner: data.me.owner && as === data.me.id };
  /** Sends one change and shows what came back; a refusal says why and leaves everything as it was. */
  const send = async <T extends { view: GoalsView }>(call: () => Promise<T>): Promise<T> => {
    try {
      if (as !== data.me.id) throw new ApiError(`You're looking at this as ${firstOf(as)}. Switch back to make changes.`, 400);
      const r = await call();
      onData(r.view);
      return r;
    } catch (e) {
      setToast(problem(e));
      throw e;
    }
  };
  const storeOf = (id: string) => MANAGERS.find((m) => m.id === id)?.store ?? "";
  const stores = STORES.filter((s) => viewer.owner || s.id === storeOf(as));
  const shownStores = stores.filter((s) => (store === "all" || s.id === store) && (person === "all" || storeOf(person) === s.id));

  const rowsAt = useMemo(() => {
    const cache = new Map<string, Row[]>();
    return (m: string) => {
      if (!cache.has(m)) {
        cache.set(
          m,
          goals
            .filter((g) => activeIn(g, m))
            .map((goal) => {
              const period = periodOf(goal.cadence, m);
              const p = joinHours(withinRules(goal, progress[key(goal, m)]));
              const now = goalResult(goal, p, elapsedFraction(period, TODAY), m);
              const raw = isAhead(period) ? notBegun(now) : now;
              const award = awards[key(goal, m)];
              const last = Boolean(goal.retiredFrom) && !goals.some((g) => (g.series ?? g.id) === (goal.series ?? goal.id) && g.starts === goal.retiredFrom);
              return { goal, last, progress: p, raw, result: awarded(goal, raw, award), award, pending: award ? 0 : toReview(goal, p).length, hitHours: hitHours(p), comments: comments[key(goal, m)] ?? [] };
            }),
        );
      }
      return cache.get(m)!;
    };
  }, [goals, progress, awards, comments]);
  const mineAt = (person: string, m: string) => rowsAt(m).filter((r) => r.goal.people.includes(person));
  /** A manager sees only the goals they are on. */
  const theirs = (r: Row) => viewer.owner ? person === "all" || r.goal.people.includes(person) : r.goal.people.includes(as);
  const storeRows = (s: string, m: string) => rowsAt(m).filter((r) => r.goal.stores.join() === s && theirs(r));
  const nextUp = monthsAhead(TODAY, 1)[0];
  /** Goals that start next month, so they are not a surprise on the 1st. */
  const startingRows = (s: string) => (view === "now" ? storeRows(s, nextUp).filter((r) => !rowsAt(month).some((x) => (x.goal.series ?? x.goal.id) === (r.goal.series ?? r.goal.id))) : []);
  /** An upcoming month also shows the quarter it is in; a past one shows only what closed then. */
  const rowsFor = (rows: Row[]) => rows.filter((r) => view === "now" || isAhead(view) || periodOf(r.goal.cadence, month) === view);
  const pastPeriods = [...new Set(MONTHS.flatMap((m) => [m, periodOf("quarterly", m)]))].filter((p) => elapsedFraction(p, TODAY) >= 1);

  const openRow = openKey ? rowsAt(month).find((r) => key(r.goal, month) === openKey) : undefined;
  const open = openRow?.goal;
  /** Goals shared between stores, listed once above them. */
  const acrossRows = rowsFor(rowsAt(month)).filter((r) => theirs(r) && r.goal.stores.length > 1 && r.goal.stores.some((s) => shownStores.some((x) => x.id === s)));

  const at = open && { goal: open.id, period: periodOf(open.cadence, month) };
  /** A tap on the open goal. */
  const here = () => {
    if (!at) throw new Error("no goal is open");
    return at;
  };
  const act = async (what: Act, items: string[], reason: string) => (await send(() => goalsApi.act({ ...here(), act: what, items, reason }))).batch;
  const actions: ItemActions = {
    act,
    undo: async (batch, id) => void (await send(() => goalsApi.undo(batch, id))),
    sort: async (id, product, inventory) => void (await send(() => goalsApi.act({ ...here(), act: "sort", items: [id], product, inventory }))),
    event: {
      save: async (e) => (await send(() => goalsApi.saveEvent({ ...here(), ...e }))).event.id,
      remove: async (id) => void (await send(() => goalsApi.removeEvent(here().goal, id))),
      addPhoto: async (id, file) => void (await send(() => goalsApi.addPhoto(here().goal, id, file))),
      removePhoto: async (id, path) => void (await send(() => goalsApi.removePhoto(here().goal, id, path))),
      drop: async (id, reason) => void (await act("count", [id], reason)),
      undrop: async (i) => void (i.decision?.batch && (await send(() => goalsApi.undo(i.decision!.batch!, i.id)))),
      comment: async (id, text) => void (await act("comment", [id], text)),
    },
  };

  const saveAward = async (pct: number, reason: string) => void (await send(() => goalsApi.act({ ...here(), act: "award", pct, reason })));

  const payrollFor = (person: string, m = month): PayrollBlock[] => {
    const rows = mineAt(person, m);
    return [m, periodOf("quarterly", m)].map((period) => {
      const mine = rows.filter((r) => periodOf(r.goal.cadence, m) === period);
      const paid = mine.filter((r) => r.result.earned > 0);
      const k = `${person}@${period}`;
      return {
        key: k,
        period,
        closed: elapsedFraction(period, TODAY) >= 1,
        amount: mine.reduce((a, r) => a + r.result.earned, 0),
        person,
        goals: mine.length,
        description: `Goals bonus ${periodLabel(period)}: ${paid.map((r) => `${SHORT_NAME[r.goal.kind] || r.goal.title} ${money(r.result.earned)}`).join(", ") || "none earned"}`,
        undecided: mine.filter((r) => !r.award && r.result.status !== "not_started").length,
        submission: submissions[k],
      };
    });
  };

  const sendToPayroll = (b: PayrollBlock) => sendAll([b]);
  const sendAll = (blocks: PayrollBlock[]) =>
    quietly(send(() => goalsApi.send(blocks.map(({ person, period, description }) => ({ person, period, description })))).then(() =>
      setToast(`${money(blocks.reduce((a, b) => a + b.amount, 0))} approved for the ${fmtDay(paycheckFor(TODAY, PAY).check)} paycheck`)));

  const peopleIn = (s: string) => MANAGERS.filter((m) => m.store === s);
  /** Whose bonus is shown: the owner sees everyone's, a manager their own. */
  const cardsIn = (s: string) => peopleIn(s).filter((m) => viewer.owner ? person === "all" || m.id === person : m.id === as);
  const visible = MANAGERS.filter((m) => stores.some((s) => s.id === m.store));
  /** Every period on record for a person that has goals in it, once each. */
  const blocksOf = (person: string) => {
    const seen = new Map<string, PayrollBlock>();
    for (const m of MONTHS) for (const b of payrollFor(person, m)) if (b.goals > 0 && !seen.has(b.key)) seen.set(b.key, b);
    return [...seen.values()];
  };
  const ytd = (person: string): YearSoFar => {
    const closed = blocksOf(person).filter((b) => b.closed && b.period.startsWith(TODAY.slice(0, 4)));
    return { earned: closed.reduce((a, b) => a + (b.submission?.amount ?? b.amount), 0), paid: closed.reduce((a, b) => a + (b.submission?.amount ?? 0), 0), closed: closed.length };
  };
  const ready = visible.flatMap((m) => blocksOf(m.id).filter((b) => b.closed && !b.submission && !isExample(b.period)));
  /** What the store and person filters leave on the page. */
  const shownPeople = new Set(shownStores.flatMap((s) => cardsIn(s.id)).map((m) => m.id));
  const inFilter = (g: Goal) => g.stores.some((s) => shownStores.some((x) => x.id === s)) && g.people.some((p) => shownPeople.has(p));
  const reviews: Review[] = MONTHS.flatMap((m) =>
    rowsAt(m).flatMap((r) => {
      const items = r.award || isExample(periodOf(r.goal.cadence, m)) ? [] : toReview(r.goal, r.progress);
      return items.length ? [{ goal: r.goal, month: m, n: items.length, explained: items.filter((i) => i.comments?.length).length, hitHours: r.hitHours }] : [];
    }),
  ).filter((r, i, all) => all.findIndex((x) => key(x.goal, x.month) === key(r.goal, r.month)) === i);
  const costs: StoreCost[] = shownStores.map((s) => {
    const people = cardsIn(s.id);
    const sum = (cadence: Goal["cadence"]) =>
      people.reduce((a, m) => a + rowsFor(mineAt(m.id, month)).filter((r) => r.goal.cadence === cadence && !isExample(periodOf(cadence, month))).reduce((b, r) => b + r.result.earned + r.result.open, 0), 0);
    const year = people.map((m) => ytd(m.id));
    return { id: s.id, name: s.name, month: sum("monthly"), quarter: sum("quarterly"), earned: year.reduce((a, y) => a + y.earned, 0), paid: year.reduce((a, y) => a + y.paid, 0) };
  });
  const withdraw = (b: PayrollBlock) => quietly(send(() => goalsApi.withdraw(b.person, b.period)));

  /** Edits start with the month being looked at when it is still to come, and otherwise with the current one. */
  const editMonth = month > TODAY.slice(0, 7) ? month : TODAY.slice(0, 7);
  const saveGoal = (draft: GoalDraft, people: string[], shared: boolean, scope: EditScope) => {
    const at = new Date().toISOString();
    const base = editing?.goal;
    const from = openFrom(base?.cadence ?? draft.cadence, `${editMonth}-01`);
    const now = editMonth;
    const storesOf = (who: string[]) => STORES.filter((s) => who.some((p) => storeOf(p) === s.id)).map((s) => s.id);
    const groups = teams(people, shared);
    const fresh = (who: string[], i: number, what: string): Goal => ({ ...draft, id: `g${Date.now()}-${i}`, people: who, stores: storesOf(who), starts: from, history: [{ by: OWNER.name, at, what }] });
    const put = (next: Goal[]) => quietly(send(() => goalsApi.saveGoals(editing?.version ?? data.version, next)).then(() => setEditing(null)));
    if (!base) {
      put([...goals, ...groups.map((who, i) => fresh(who, i, `Added from ${periodLabel(periodOf(draft.cadence, now))}`))]);
      return;
    }
    const others = goals.filter((g) => activeIn(g, now) && sameGoal(base, g));
    const keep = groups.find((who) => who.some((p) => base.people.includes(p))) ?? groups[0];
    // Splitting: everyone else gets their own copy of the facts and comments, unless they already have this goal.
    const added = groups.filter((who) => who !== keep && !others.some((g) => g.people.join() === who.join())).map((who, i) => ({ ...fresh(who, i, `Split from the goal shared by ${team(base.people)}`), from: [{ series: base.series ?? base.id, until: at }, ...(base.from ?? [])] }));
    // Joining: a separate copy held by someone now on this goal folds into it.
    const folded = shared ? others.filter((g) => g.people.every((p) => people.includes(p))) : [];
    const next = { ...base, ...draft, people: keep, stores: storesOf(keep), ...(folded.length > 0 && { from: [...(base.from ?? []), ...folded.map((g) => ({ series: g.series ?? g.id, until: at }))] }) };
    const who = keep.join() === base.people.join() ? "" : `; now for ${team(keep)}`;
    const history = [...base.history, { by: OWNER.name, at, what: `${describeChanges(base, next)}${who} (${periodLabel(periodOf(base.cadence, now))}${scope === "once" ? " only" : " onward"})` }];
    put([
      ...reviseAll(goals, base, { ...next, history }, from, scope, `${base.id}-${Date.now()}`).flatMap((g) => {
        if (!folded.some((f) => f.id === g.id)) return [g];
        return g.starts && g.starts >= from ? [] : [{ ...g, retiredFrom: from }];
      }),
      ...added,
    ]);
  };

  const retireGoal = () => {
    const base = editing?.goal;
    if (!base) return;
    const what = `Stopped after ${periodLabel(periodOf(base.cadence, editMonth))}`;
    const until = stopFrom(base.cadence, `${editMonth}-01`);
    const later = (g: Goal) => (g.series ?? g.id) === (base.series ?? base.id) && (g.starts ?? "") >= until;
    quietly(send(() => goalsApi.saveGoals(editing.version, goals.filter((g) => !later(g)).map((g) => (g.id === base.id ? { ...g, retiredFrom: until, history: [...g.history, { by: OWNER.name, at: new Date().toISOString(), what }] } : g)))).then(() => {
      setEditing(null);
      setOpenKey(null);
    }));
  };

  const addComment = async (text: string) => void (await act("comment", [], text));
  const toggleAccess = (s: string, person: string) => quietly(send(() => goalsApi.setAccess(s, person, !(access[s] ?? []).includes(person))));


  return (
    <div className="flex h-full flex-col">
      <header className="sticky top-0 z-30 border-b border-border bg-background/90 px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] backdrop-blur sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-2">
          {places.length > 1 ? (
            <ProjectSwitch places={places} current={GOALS} label="Goals & bonus" />
          ) : (
            <>
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-card">
                <Trophy className="size-5" />
              </span>
              <h1 className="text-[17px] font-extrabold tracking-tight sm:text-xl">Goals & bonus</h1>
            </>
          )}
          {viewer.owner && (
            <div className="ml-auto flex gap-2 sm:order-last sm:ml-0">
              <Button variant="outline" aria-label="New goal" className="h-10 min-h-10 shrink-0 px-3 text-sm" onClick={() => setEditing({ version: data.version })}>
                <Plus className="size-4" />
                <span className="hidden sm:inline">New goal</span>
              </Button>
              <Button variant="outline" aria-label="Who can open this" className="h-10 min-h-10 shrink-0 px-3 text-sm" onClick={() => setAccessOpen(true)}>
                <Users className="size-4" />
                <span className="hidden sm:inline">Access</span>
              </Button>
            </div>
          )}
          <div className="flex w-full flex-wrap gap-2 sm:ml-auto sm:w-auto">
            <FilterSelect label="Period" value={view} options={[{ id: "now", label: `${periodLabel(TODAY.slice(0, 7))} (Current)` }, ...monthsAhead(TODAY, 3).map((p) => ({ id: p, label: periodLabel(p) })), ...pastPeriods.map((p) => ({ id: p, label: periodLabel(p) }))]} onChange={(v) => { setView(v); setOpenKey(null); }} />
            {data.me.owner && <FilterSelect
              label="Preview as"
              value={as}
              plain={OWNER.id}
              options={[{ id: OWNER.id, label: `Viewing as ${OWNER.name}` }, ...MANAGERS.map((m) => ({ id: m.id, label: `Viewing as ${m.name.split(" ")[0]}` }))]}
              onChange={(v) => { setAs(v); setStore("all"); setPerson("all"); setOpenKey(null); }}
            />}
          </div>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <main className="min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl space-y-6 p-4 pb-[max(2rem,env(safe-area-inset-bottom))] sm:p-6">
            {stores.length > 1 && (
              <FilterBar
                options={[{ id: "all", label: "Both stores", n: stores.reduce((n, s) => n + peopleIn(s.id).length, 0) }, ...stores.map((s) => ({ id: s.id, label: s.name, n: peopleIn(s.id).length }))]}
                value={store}
                onChange={(v) => { setStore(v); if (v !== "all" && storeOf(person) !== v) setPerson("all"); setOpenKey(null); }}
              >
                {viewer.owner && (
                  <FilterSelect
                    label="Person"
                    value={person}
                    plain="all"
                    options={[{ id: "all", label: "Everyone" }, ...MANAGERS.filter((m) => store === "all" || m.store === store).map((m) => ({ id: m.id, label: firstOf(m.id) }))]}
                    onChange={(v) => { setPerson(v); setOpenKey(null); }}
                  />
                )}
              </FilterBar>
            )}
            {viewer.owner && (
              <>
                {/* The current month lists everything waiting; a chosen month lists only its own, and an upcoming one has nothing yet. */}
                {!isAhead(month) && <NeedsYou
                  reviews={reviews.filter((r) => inFilter(r.goal) && (view === "now" || periodOf(r.goal.cadence, r.month) === view))}
                  ready={ready.filter((b) => shownPeople.has(b.person) && (view === "now" || b.period === view))}
                  only={person !== "all" ? firstOf(person) : store !== "all" ? storeNames([store]) : undefined}
                  onSendAll={sendAll}
                  onOpen={(req) => {
                    setView(req.month === TODAY.slice(0, 7) ? "now" : periodOf(req.goal.cadence, req.month));
                    setOpenKey(key(req.goal, req.month));
                  }}
                />}
                <BonusCost rows={costs} month={month} monthClosed={elapsedFraction(month, TODAY) >= 1} quarterClosed={elapsedFraction(periodOf("quarterly", month), TODAY) >= 1} />
              </>
            )}
            {data.me.owner && !canSee(viewer, storeOf(as), access) && <Notice>This is what {firstOf(as)} will see. {firstOf(as)} can't open it yet; turn it on under Access.</Notice>}
            {acrossRows.length > 0 && (
              <Section title="Shared across stores">
                <StoreGoals rows={acrossRows} month={month} managers={MANAGERS.length + 1} viewer={viewer} onOpen={setOpenKey} openId={openKey} />
              </Section>
            )}
            {shownStores.map((s) => (
              <Section key={s.id} title={viewer.owner ? `${s.name} · ${plural(cardsIn(s.id).length, "manager")}` : s.name}>
                <div className="space-y-4">
                  <div className={cx("grid gap-4", cardsIn(s.id).length > 1 && "sm:grid-cols-2")}>
                    {cardsIn(s.id).map((m) => (
                      <PersonCard key={m.id} manager={m} rows={rowsFor(mineAt(m.id, month))} month={month} payroll={payrollFor(m.id)} ytd={ytd(m.id)} viewer={viewer} onSend={sendToPayroll} onWithdraw={withdraw} />
                    ))}
                  </div>
                  {rowsFor(storeRows(s.id, month)).length > 0 && <StoreGoals rows={rowsFor(storeRows(s.id, month))} month={month} managers={peopleIn(s.id).length} viewer={viewer} onOpen={setOpenKey} openId={openKey} />}
                  {startingRows(s.id).length > 0 && (
                    <StoreGoals rows={startingRows(s.id)} month={nextUp} managers={peopleIn(s.id).length} viewer={viewer} openId={openKey} onOpen={(k) => { setView(nextUp); setOpenKey(k); }} />
                  )}
                </div>
              </Section>
            ))}
          </div>
        </main>
        <DetailPane wide={wide} title={open ? `${storeNames(open.stores)} · ${open.title}` : null} empty="Pick a goal to see every item behind it" onClose={() => setOpenKey(null)}>
          {open && openRow && (
            <GoalDetail
              key={`${openKey}/${viewer.id}`}
              row={openRow}
              sent={open.people.some((p) => submissions[`${p}@${periodOf(open.cadence, month)}`])}
              progress={openRow.progress}
              period={periodOf(open.cadence, month)}
              viewer={viewer}
              on={actions}
              onAward={saveAward}
              onComment={addComment}
              onEdit={() => setEditing({ goal: open, version: data.version })}
            />
          )}
        </DetailPane>
      </div>
      {editing && (
        <GoalForm
          goal={editing.goal}
          people={editing.goal?.people ?? []}
          onSave={saveGoal}
          onRetire={editing.goal ? retireGoal : undefined}
          from={(c) => periodLabel(periodOf(c, editMonth))}
          stopAfter={editing.goal && periodLabel(periodOf(editing.goal.cadence, editMonth))}
          onClose={() => setEditing(null)}
        />
      )}
      {toast && <Toast key={toast} text={toast} />}
      {accessOpen && <AccessSheet access={access} history={accessHistory} onToggle={toggleAccess} onClose={() => setAccessOpen(false)} />}
    </div>
  );
}

const REFRESH_MS = 60 * 1000;

/** Loads what this person may see. Someone without access is told nothing is here for them. */
export function GoalsPage({ signInError }: { signInError: string }) {
  const [data, setData] = useState<GoalsView | null>(null);
  const [door, setDoor] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** Counts what has been shown, so a slow refresh never replaces the result of a later tap. */
  const shown = useRef(0);
  const show = useCallback((v: GoalsView) => {
    shown.current += 1;
    if (v.device) device.set(v.device);
    applyView(v);
    setData(v);
    setDoor(null);
    setError("");
  }, []);
  useEffect(() => {
    goalsApi.view().then(show, (e: unknown) => {
      if (!(e instanceof ApiError)) setError("No connection. Goals & bonus needs Wi-Fi.");
      else if (e.status === 404) setDoor("There is nothing here for this Google account.");
      else if (e.status === 401 || e.status === 403) setDoor(signInError);
      else setError(e.message);
    });
  }, [show, signInError]);
  // A page left open keeps up with the jobs, the other people on it and the date.
  const ready = data !== null;
  useEffect(() => {
    if (!ready) return;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      const at = shown.current;
      goalsApi.view().then(
        (v) => { if (shown.current === at) show(v); },
        (e: unknown) => { if (e instanceof ApiError && e.status === 404) setDoor("There is nothing here for this Google account."); },
      );
    };
    const timer = window.setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [ready, show]);
  if (door !== null) return <Door next="/goals" what="this page" notice={door} />;
  if (!data) return <div className="p-6">{error ? <Notice tone="error">{error}</Notice> : <p role="status" className="text-muted-foreground">Loading…</p>}</div>;
  return <GoalsScreen data={data} onData={show} />;
}
