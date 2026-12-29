/** Bonus goals for store managers: what each goal measures, how far along it is, and what it pays. */

export type Cadence = "monthly" | "quarterly";

/** How a part is judged. `zero`: no counted misses. `atLeast` / `atMost`: a total against a target.
 * `floor`: a level (a rating) that must stay at or above the target. */
export type Measure =
  | { kind: "zero"; unit: string }
  | { kind: "atLeast"; target: number; unit: string }
  | { kind: "atMost"; target: number; unit: string }
  | { kind: "floor"; target: number; unit: string };

export type Status = "earned" | "on_track" | "at_risk" | "missed" | "not_started";

/** `counts` is flagged; only the owner can make it `excused`.
 * `covered` never counted: a shift that changed hands and was worked, listed so people can see it.
 * `planned`: an event task that is not done yet. `dropped`: an event the owner said doesn't count. */
export type ItemState = "counts" | "excused" | "covered" | "planned" | "dropped";

export interface Note {
  by: string;
  at: string;
  reason: string;
  /** The message this was said in, when it came from Slack, a Google review… */
  link?: string;
}

/** One product in an order, with its share of tax and shipping. */
export interface Bought {
  title: string;
  value: number;
  /** Not inventory: a one-off such as decor or an appliance. */
  skip?: boolean;
}

/** One charge. Vendors that sell more than inventory list what was bought; the rest count in full. */
export interface Purchase {
  date: string;
  title: string;
  value: number;
  note?: string;
  /** The order this charge paid for. */
  link?: string;
  items?: Bought[];
}

export interface Item {
  id: string;
  date: string;
  title: string;
  detail?: string;
  /** What the item adds to the total (a post's likes and views, an invoice's dollars); 1 when unset. */
  value?: number;
  source: string;
  state: ItemState;
  /** Late arrival: minutes the store was short because of it. Flagged only past the part's grace. */
  lateMinutes?: number;
  /** Late task: days past its due date when it was done, or so far if it is still open. Flagged only past the part's grace. */
  lateDays?: number;
  /** The stretch it affected, "HH:MM" to "HH:MM": when the shift had no one, or when the store was shut but should have been open. */
  hours?: [string, string];
  /** Store it happened at, shown when a goal spans stores. */
  store?: string;
  /** Where to read more: the Slack thread, the Google review, the post. */
  links?: string[];
  decision?: Note & { approved: boolean };
  /** What a total is made of: each purchase in the period's spending. */
  lines?: Purchase[];
  /** The owner's say on whether a product counts as inventory, by product name; it wins over `Bought.skip`. */
  sorted?: Record<string, boolean>;
  /** What an event task holds besides its name and date. */
  event?: { address?: string; about?: string; photos?: string[] };
  /** Anyone who can see the goal can add one; the owner reads them before deciding. */
  comments?: Note[];
}

export interface Part {
  id: string;
  label: string;
  /** Where the items come from (shift schedule, Square, event tasks…). */
  source?: string;
  measure: Measure;
  /** Starting this many minutes late is still fine. */
  graceMinutes?: number;
  /** Finishing a task this many days after its due date is still fine. */
  graceDays?: number;
}

/** Where spending comes from. A part measured on it is a budget for the goal's month or quarter. */
export const PURCHASES = "Purchases";

export type GoalKind = "coverage" | "events" | "stock" | "tasks" | "social" | "reviews" | "other";

export interface Change {
  by: string;
  at: string;
  what: string;
}

export interface Goal {
  id: string;
  /** Everyone who has this goal. They share one record: its facts, comments, excuses and payout. */
  people: string[];
  /** The stores it covers: one, or several when people at different stores share it. */
  stores: string[];
  kind: GoalKind;
  title: string;
  cadence: Cadence;
  /** Whole dollars per period, for each person on it. */
  bonus: number;
  /** How flagged items are treated, in the owner's words. */
  rule?: string;
  /** First month (YYYY-MM) the goal applies, for a store that opened part-way through. */
  starts?: string;
  /** First month (YYYY-MM) the goal no longer applies; earlier months keep it and its history. */
  retiredFrom?: string;
  /** Versions of one goal share a series: its progress, notes and awards stay with it across edits. */
  series?: string;
  parts: Part[];
  history: Change[];
}

export interface PartProgress {
  items: Item[];
  /** A level or running total read from the source (a rating, all-time review count) instead of summed items. */
  value?: number;
  /** What `value` is, when it is not the sum of the items. */
  valueNote?: string;
  /** Store id → how many there were in all (scheduled shifts), when misses are read against a total, and what the facts cover. */
  byStore?: Record<string, { total?: number; note?: string }>;
}

export type GoalProgress = Record<string, PartProgress>;

export interface Viewer {
  id: string;
  owner: boolean;
}

/** Store id → the people who can see that store's goals. The owner sees every store. */
export type Access = Record<string, string[]>;

export const counts = (item: Item) => item.state === "counts";

/** Flagged and still waiting for the owner to excuse it or count it. */
export const needsReview = (item: Item) => item.state === "counts" && !item.decision;

/** Excuse a flagged item or count it. Only the owner's decision is taken; anyone else's leaves it as it was. */
export const decideItem = (viewer: Viewer, item: Item, decision: Note & { approved: boolean }): Item =>
  viewer.owner && item.state !== "covered" ? { ...item, state: decision.approved ? "excused" : "counts", decision } : item;

export const isInventory = (b: Bought, sorted?: Record<string, boolean>) => sorted?.[b.title] ?? !b.skip;

/** The part of a charge that goes against the budget. */
export const countedOf = (p: Purchase, sorted?: Record<string, boolean>): number =>
  p.items ? cents(p.items.reduce((a, b) => a + (isInventory(b, sorted) ? b.value : 0), 0)) : p.value;

const cents = (n: number) => Math.round(n * 100) / 100;

/** Only the owner says what is inventory. */
export const sortProduct = (viewer: Viewer, item: Item, product: string, inventory: boolean): Item =>
  viewer.owner ? { ...item, sorted: { ...item.sorted, [product]: inventory } } : item;

/** What an event task still needs before it can be marked done; null when it is ready. */
export function eventGap(item: Item, today: string): string | null {
  if (!item.title.trim() || !item.date) return "Add a name and a date.";
  if (item.date > today) return "You can mark it done once it has happened.";
  return item.event?.photos?.length ? null : "Add a photo to mark it done.";
}

/** Marks an event task done, which counts it; one still missing something stays as it was. */
export const doneEvent = (item: Item, today: string): Item => (item.state === "planned" && eventGap(item, today) === null ? { ...item, state: "counts" } : item);

/** Only the owner can say an event doesn't count. */
export const dropEvent = (viewer: Viewer, item: Item, note: Note): Item => (viewer.owner ? { ...item, state: "dropped", decision: { ...note, approved: false } } : item);

const place = (i: Item) => (i.event?.address?.trim() || i.title.trim()).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Another event at the same place on the same day: together they are one event. */
export const sameEvent = (items: Item[], item: Item): Item | undefined =>
  item.date && place(item) ? items.find((i) => i.id !== item.id && i.state !== "dropped" && i.date === item.date && place(i) === place(item)) : undefined;

/** The facts with late starts inside each part's grace period left out, and spending worked out from its
 * purchases. */
export function withinRules(goal: Goal, progress: GoalProgress | undefined): GoalProgress | undefined {
  if (!progress) return undefined;
  const parts = new Map(goal.parts.map((p) => [p.id, p]));
  return Object.fromEntries(
    Object.entries(progress).map(([id, p]) => {
      const { graceMinutes = 0, graceDays = 0 } = parts.get(id) ?? {};
      const items = p.items
        .filter((i) => (i.lateMinutes === undefined || i.lateMinutes > graceMinutes) && (i.lateDays === undefined || i.lateDays > graceDays))
        .map((i) => (i.lines ? { ...i, value: cents(i.lines.reduce((a, l) => a + countedOf(l, i.sorted), 0)) } : i));
      return [id, { ...p, items }];
    }),
  );
}

/** Flagged shifts and the store-hours changes they led to: same store and day, and the shift had no one while
 * the store was shut. Item id → the items on the other side. Either can happen without the other. */
export function hoursImpact(progress: GoalProgress | undefined): Map<string, Item[]> {
  const out = new Map<string, Item[]>();
  const add = (a: Item, b: Item) => out.set(a.id, [...(out.get(a.id) ?? []), b]);
  for (const s of progress?.shifts?.items ?? []) {
    if (s.state === "covered" || !s.hours) continue;
    for (const h of progress?.hours?.items ?? []) {
      if (!h.hours || h.date !== s.date || h.store !== s.store || s.hours[0] >= h.hours[1] || h.hours[0] >= s.hours[1]) continue;
      add(s, h);
      add(h, s);
    }
  }
  return out;
}

/** A store-hours change caused by uncovered shifts is one event with them: it follows their decision (excused
 * once they all are) and its comments are read on the first of them. */
export function joinHours(progress: GoalProgress | undefined): GoalProgress | undefined {
  const impact = hoursImpact(progress);
  if (!progress || !impact.size) return progress;
  const { shifts, hours } = progress;
  const extra = new Map<string, Note[]>();
  const hoursItems = hours.items.map((h): Item => {
    const causes = impact.get(h.id);
    if (!causes) return h;
    if (h.comments?.length) extra.set(causes[0].id, [...(extra.get(causes[0].id) ?? []), ...h.comments]);
    const open = causes.find((c) => c.state !== "excused");
    return { ...h, state: open ? "counts" : "excused", decision: (open ?? causes[0]).decision, comments: undefined };
  });
  const shiftItems = shifts.items.map((s) =>
    extra.has(s.id) ? { ...s, comments: [...(s.comments ?? []), ...extra.get(s.id)!].sort((a, b) => a.at.localeCompare(b.at)) } : s,
  );
  return { ...progress, shifts: { ...shifts, items: shiftItems }, hours: { ...hours, items: hoursItems } };
}

/** Two goals' facts as one, for goals that become shared. The same item is kept once. */
export function mergeProgress(a: GoalProgress | undefined, b: GoalProgress | undefined): GoalProgress {
  const out: GoalProgress = { ...a };
  for (const [id, p] of Object.entries(b ?? {})) {
    const mine = out[id];
    const seen = new Set(mine?.items.map((i) => i.id));
    out[id] = mine
      ? {
          ...mine,
          items: [...mine.items, ...p.items.filter((i) => !seen.has(i.id))].sort((x, y) => x.date.localeCompare(y.date)),
          byStore: mine.byStore || p.byStore ? { ...mine.byStore, ...p.byStore } : undefined,
        }
      : p;
  }
  return out;
}

/** The facts from these stores only, for someone who no longer shares a goal with another store. */
export const fromStores = (progress: GoalProgress | undefined, stores: string[]): GoalProgress =>
  Object.fromEntries(
    Object.entries(progress ?? {}).map(([id, p]) => [
      id,
      { ...p, items: p.items.filter((i) => !i.store || stores.includes(i.store)), byStore: p.byStore && Object.fromEntries(Object.entries(p.byStore).filter(([s]) => stores.includes(s))) },
    ]),
  );

/** How many there were in all, over the stores in it; undefined when misses are only counted. */
export function totalOf(p: PartProgress | undefined): number | undefined {
  const all = Object.values(p?.byStore ?? {}).flatMap((s) => s.total ?? []);
  return all.length ? all.reduce((a, n) => a + n, 0) : undefined;
}

/** Who ends up on which goal: one record for everyone, or one each. */
export const teams = (people: string[], shared: boolean): string[][] => (shared ? [people] : people.map((p) => [p]));

/** The same goal, kept separately by someone else. */
export const sameGoal = (a: Goal, b: Goal) => a.id !== b.id && a.kind === b.kind && a.title === b.title && a.cadence === b.cadence;

/** What a status is called, the same on every goal: short of the mark is "needs attention" while there is time
 * or the owner still has flags to look at, and "not met" only once the period is over. */
export type StatusWord = "met" | "on_track" | "attention" | "not_met" | "not_started";
export function statusWord(status: Status, closed: boolean, toReview = 0): StatusWord {
  switch (status) {
    case "earned":
      return "met";
    case "missed":
      return closed && !toReview ? "not_met" : "attention";
    case "at_risk":
      return "attention";
    case "on_track":
    case "not_started":
      return status;
    default: {
      const never: never = status;
      return never;
    }
  }
}

export function partValue(measure: Measure, progress: PartProgress | undefined): number {
  if (progress?.value !== undefined) return progress.value;
  const items = (progress?.items ?? []).filter(counts);
  return measure.kind === "zero" ? items.length : items.reduce((sum, i) => sum + (i.value ?? 1), 0);
}

/** `elapsed` is the share of the period gone, 0 to 1; 1 means the period is over. */
export function partStatus(measure: Measure, value: number, elapsed: number): Status {
  const closed = elapsed >= 1;
  switch (measure.kind) {
    case "zero":
      if (value > 0) return "missed";
      return closed ? "earned" : "on_track";
    case "atLeast":
      if (value >= measure.target) return "earned";
      if (closed) return "missed";
      return value >= Math.floor(measure.target * elapsed) ? "on_track" : "at_risk";
    case "atMost": {
      if (value > measure.target) return "missed";
      if (closed) return "earned";
      return value / Math.max(elapsed, 0.05) <= measure.target ? "on_track" : "at_risk";
    }
    case "floor":
      if (closed) return value >= measure.target ? "earned" : "missed";
      return value >= measure.target ? "on_track" : "at_risk";
    default: {
      const never: never = measure;
      return never;
    }
  }
}

export interface PartResult {
  part: Part;
  value: number;
  status: Status;
}

export interface GoalResult {
  status: Status;
  parts: PartResult[];
  earned: number;
  /** Not decided yet: the whole bonus until the owner picks a share. */
  open: number;
  lost: number;
}

/** The facts for each part. They never set the pay: the owner picks one share for the whole goal (`awarded`).
 * `month` (YYYY-MM) is the month being looked at; a goal that starts later has not started. */
export function goalResult(goal: Goal, progress: GoalProgress | undefined, elapsed: number, month: string): GoalResult {
  if (goal.starts && month < goal.starts) {
    return { status: "not_started", parts: goal.parts.map((part) => ({ part, value: 0, status: "not_started" })), earned: 0, open: 0, lost: 0 };
  }
  const parts = goal.parts.map((part) => {
    const value = partValue(part.measure, progress?.[part.id]);
    const status = partStatus(part.measure, value, elapsed);
    // Buying ahead is allowed, so spending early is not a warning; only going over is.
    return { part, value, status: part.source === PURCHASES && status === "at_risk" ? "on_track" : status };
  });
  return { status: rollUp(parts.map((p) => p.status)), parts, earned: 0, open: goal.bonus, lost: 0 };
}

function rollUp(statuses: Status[]): Status {
  if (statuses.includes("missed")) return "missed";
  if (statuses.includes("at_risk")) return "at_risk";
  return statuses.every((s) => s === "earned") ? "earned" : "on_track";
}

/** The period a goal is judged over for a chosen month: the month itself, or the quarter it falls in. */
export function periodOf(cadence: Cadence, month: string): string {
  if (cadence === "monthly") return month;
  const [y, m] = month.split("-").map(Number);
  return `${y}-Q${Math.ceil(m / 3)}`;
}

/** First and last day (YYYY-MM-DD) of a month or quarter. */
export function periodRange(period: string): [string, string] {
  const q = /^(\d{4})-Q(\d)$/.exec(period);
  const [y, first] = q ? [Number(q[1]), (Number(q[2]) - 1) * 3 + 1] : period.split("-").map(Number);
  const last = q ? first + 2 : first;
  const end = new Date(Date.UTC(y, last, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return [`${y}-${pad(first)}-01`, `${y}-${pad(last)}-${pad(end)}`];
}

/** Share of the period gone by the start of `today` (America/Chicago dates): 1 only once its last day is over. */
export function elapsedFraction(period: string, today: string): number {
  const [start, end] = periodRange(period);
  if (today > end) return 1;
  if (today <= start) return 0;
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  return (day(today) - day(start)) / (day(end) - day(start) + 1);
}

/** The months after today's, soonest first. */
export function monthsAhead(today: string, n: number): string[] {
  const [y, m] = today.split("-").map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m + i, 1)).toISOString().slice(0, 7));
}

/** Where an undecided bonus stands: `hit` only needs the owner's OK, `missed` fell short once the period was over,
 * `on_track` pays if the rest of the period goes like this, and `open` can still be earned or has flags the owner has not looked at. */
export type Standing = "hit" | "on_track" | "open" | "missed";
export function standing(status: Status, closed: boolean, toReview: number): Standing {
  if (toReview) return "open";
  if (status === "earned") return "hit";
  if (status === "on_track" && !closed) return "on_track";
  return status === "missed" && closed ? "missed" : "open";
}

/** One line for a part where nothing may go wrong. An excused item is as good as a covered one, so it never pulls
 * the score down. */
export function flagSummary({ unit, counts, excused, total, kind }: { unit: string; counts: number; excused: number; total?: number; kind: "shift" | "timed" | "task" }): string {
  const s = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;
  if (total === undefined) {
    if (counts) return `${s(counts, unit)}${excused ? ` · ${excused} excused` : ""}`;
    return excused ? `${s(excused, unit)}, all excused` : `No ${unit}s`;
  }
  const good = kind === "task" ? "on time" : kind === "timed" && !excused ? "covered on time" : "covered";
  const how = `${good}${excused ? " or excused" : ""}`;
  return counts ? `${total - counts} of ${total} ${how} (${Math.floor(((total - counts) / total) * 100)}%)` : `All ${s(total, kind === "task" ? "task" : "shift")} ${how}`;
}

/** A period that has not begun: it can still pay in full, and nothing in it is judged yet. */
export const notBegun = (result: GoalResult): GoalResult => ({ ...result, status: "not_started", parts: result.parts.map((p) => ({ ...p, status: "not_started" })) });

/** A goal's comments are for the people who have it and the owner. */
export const canReadNotes = (viewer: Viewer, goal: Pick<Goal, "people">) => viewer.owner || goal.people.includes(viewer.id);

export const canSee = (viewer: Viewer, store: string, access: Access) => viewer.owner || (access[store] ?? []).includes(viewer.id);

export function periodLabel(period: string): string {
  const q = /^(\d{4})-Q(\d)$/.exec(period);
  if (q) return `Q${q[2]} ${q[1]}`;
  return new Date(`${period}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

const SHORT: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", timeZone: "UTC" };
const fmt = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", o);

/** "Feb 1 – 28, 2027", "Jan 1 – Mar 31, 2027"; the year is left off when `year` is false. */
export function dateRange(start: string, end: string, year = true): string {
  const sameMonth = start.slice(0, 7) === end.slice(0, 7);
  const tail = sameMonth ? String(Number(end.slice(8))) : fmt(end, SHORT);
  return `${fmt(start, SHORT)} – ${tail}${year ? `, ${end.slice(0, 4)}` : ""}`;
}

/** Biweekly pay periods counted from a known period end (store profile `adp_run`). */
export interface PaySchedule {
  anchorEnd: string;
  days: number;
  /** Check date = period end + this many days. */
  checkLagDays: number;
}

export interface Paycheck {
  start: string;
  end: string;
  check: string;
}

const shift = (d: string, n: number) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/** The paycheck that carries pay entered on `date`: the pay period that date falls in. */
export function paycheckFor(date: string, pay: PaySchedule): Paycheck {
  const firstStart = shift(pay.anchorEnd, 1);
  const delta = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${firstStart}T12:00:00Z`)) / 86_400_000);
  const start = shift(firstStart, pay.days * Math.floor(delta / pay.days));
  const end = shift(start, pay.days - 1);
  return { start, end, check: shift(end, pay.checkLagDays) };
}

/** The paycheck a period's bonus lands on when the owner approves it the day after the period ends. */
export const paycheckAfter = (period: string, pay: PaySchedule) => paycheckFor(shift(periodRange(period)[1], 1), pay);

/** Days left in the period after `today`, counting the last day. */
export function daysLeft(period: string, today: string): number {
  const end = periodRange(period)[1];
  return Math.max(0, Math.round((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000) + 1);
}

/** What it takes from here to earn a part, in plain words; null once it is earned or out of reach. */
export function nextStep(m: Measure, value: number, status: Status, days: number): string | null {
  if (status === "earned" || status === "missed" || status === "not_started" || days <= 0) return null;
  const inDays = days === 1 ? "the last day" : `the ${days} days left`;
  const n = (x: number) => x.toLocaleString("en-US");
  switch (m.kind) {
    case "zero":
      return `No ${plural(m.unit)} in ${inDays}`;
    case "atLeast": {
      const left = m.target - value;
      return `${n(left)} more ${left === 1 ? m.unit : plural(m.unit)} in ${inDays}`;
    }
    case "atMost": {
      const room = m.target - value;
      return m.unit === "$" ? `Spend at most $${n(room)} more in ${inDays}` : `At most ${n(room)} more ${plural(m.unit)} in ${inDays}`;
    }
    case "floor":
      return value >= m.target ? `Keep it at ${m.target}${m.unit} or above` : `Lift it to ${m.target}${m.unit}`;
    default: {
      const never: never = m;
      return never;
    }
  }
}

/** The owner's decision on how much of a goal's bonus is paid for a period. */
export interface Award extends Note {
  pct: number;
}

/** Once the owner awards a share, that is what is paid and nothing is left open. */
export function awarded(goal: Goal, r: GoalResult, award: Award | undefined): GoalResult {
  if (!award) return r;
  const earned = Math.round((goal.bonus * award.pct) / 100);
  return { ...r, earned, open: 0, lost: goal.bonus - earned };
}

export const validPct = (pct: number) => Number.isInteger(pct) && pct >= 0 && pct <= 100;

/** Is the goal part of the program for this month? */
export const activeIn = (goal: Goal, month: string) => (!goal.starts || month >= goal.starts) && (!goal.retiredFrom || month < goal.retiredFrom);

const nextMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};

/** First month of the period still running on `today`: changes take effect from here. */
export const openFrom = (cadence: Cadence, today: string) => periodRange(periodOf(cadence, today.slice(0, 7)))[0].slice(0, 7);

/** First month after the period running on `today`: a goal stopped now still pays for that period. */
export const stopFrom = (cadence: Cadence, today: string) => nextMonth(periodRange(periodOf(cadence, today.slice(0, 7)))[1].slice(0, 7));

/**
 * Apply an edit from `from` onward. Closed periods keep the version they were judged by, so a goal
 * already in use is split into the old version (until `from`) and a new one; a goal that only starts
 * at `from` is changed in place.
 */
export function revise(goal: Goal, next: Goal, from: string, id: string): Goal[] {
  if (goal.starts && goal.starts >= from) return [next];
  return [{ ...goal, retiredFrom: from }, { ...next, id, series: goal.series ?? goal.id, starts: from }];
}

/** Which periods an edit covers: only the one being looked at, or it and every one after. */
export type EditScope = "once" | "onward";

/**
 * Apply an edit to every version of a goal. `onward` also replaces versions set up for later periods, so nothing
 * older comes back; `once` puts the goal back as it was from the next period.
 */
export function reviseAll(goals: Goal[], base: Goal, next: Goal, from: string, scope: EditScope, id: string): Goal[] {
  const series = base.series ?? base.id;
  const later = (g: Goal) => g.id !== base.id && (g.series ?? g.id) === series && (g.starts ?? "") > from;
  if (scope === "onward") {
    const { retiredFrom, ...open } = next;
    const stops = goals.some(later) ? goals.filter(later).sort((a, b) => a.starts!.localeCompare(b.starts!)).at(-1)!.retiredFrom : retiredFrom;
    return goals.filter((g) => !later(g)).flatMap((g) => (g.id === base.id ? revise(g, stops ? { ...open, retiredFrom: stops } : open, from, id) : [g]));
  }
  const until = stopFrom(base.cadence, `${from}-01`);
  const back = !base.retiredFrom || base.retiredFrom > until ? [{ ...base, id: `${id}-after`, series, starts: until }] : [];
  return goals.flatMap((g) => (g.id === base.id ? [...revise(g, { ...next, retiredFrom: until }, from, id), ...back] : [g]));
}

/** What is wrong with a goal as typed in the editor; empty when it can be saved. */
export function goalProblems(goal: Pick<Goal, "title" | "bonus" | "parts">, people: string[]): string[] {
  const out: string[] = [];
  if (!goal.title.trim()) out.push("Give the goal a name.");
  if (!Number.isInteger(goal.bonus) || goal.bonus <= 0) out.push("The bonus must be a whole dollar amount above $0.");
  if (!people.length) out.push("Pick at least one manager.");
  if (!goal.parts.length) out.push("Add at least one thing to measure.");
  goal.parts.forEach((p, i) => {
    if (!p.label.trim()) out.push(`Name measure ${i + 1}.`);
    if (p.measure.kind !== "zero" && !(p.measure.target > 0)) out.push(`Set a target above 0 for “${p.label || `measure ${i + 1}`}”.`);
  });
  return out;
}

const plural = (unit: string) => (/[^a-z]$/i.test(unit) || unit.includes("+") ? unit : /ss$/.test(unit) ? `${unit}es` : /s$/.test(unit) ? unit : `${unit}s`);
const measureText = (m: Measure) =>
  m.kind === "zero"
    ? `no ${plural(m.unit)}`
    : m.kind === "atMost" && m.unit === "$" ? `at most $${m.target.toLocaleString("en-US")}` : `${m.kind === "atMost" ? "at most" : m.kind === "floor" ? "at or above" : "at least"} ${m.target} ${m.target === 1 ? m.unit : plural(m.unit)}`;

/** One line for the goal's history saying what an edit changed. */
export function describeChanges(before: Goal, after: Goal): string {
  const out: string[] = [];
  if (before.title !== after.title) out.push(`renamed to “${after.title}”`);
  if (before.bonus !== after.bonus) out.push(`bonus $${before.bonus} → $${after.bonus}`);
  if (before.cadence !== after.cadence) out.push(`${before.cadence} → ${after.cadence}`);
  if ((before.rule ?? "") !== (after.rule ?? "")) out.push(after.rule ? `rule: “${after.rule}”` : "rule removed");
  const was = new Map(before.parts.map((p) => [p.id, p]));
  for (const p of after.parts) {
    const old = was.get(p.id);
    if (!old) out.push(`added “${p.label}” (${measureText(p.measure)})`);
    else if (old.label !== p.label || measureText(old.measure) !== measureText(p.measure) || old.source !== p.source || old.graceMinutes !== p.graceMinutes || old.graceDays !== p.graceDays)
      out.push(`“${p.label}”: ${measureText(old.measure)} → ${measureText(p.measure)}${old.source !== p.source ? `, from ${p.source}` : ""}${old.graceMinutes !== p.graceMinutes ? `, ${old.graceMinutes ?? 0} → ${p.graceMinutes ?? 0} min grace` : ""}${old.graceDays !== p.graceDays ? `, ${old.graceDays ?? 0} → ${p.graceDays ?? 0} days grace` : ""}`);
    was.delete(p.id);
  }
  for (const p of was.values()) out.push(`removed “${p.label}”`);
  return out.length ? `Edited: ${out.join("; ")}` : "Saved with no changes";
}
