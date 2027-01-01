import { ApiError, call, photoForm } from "./api";
import type { Access, Award, Change, Goal, GoalProgress, Paycheck, PaySchedule } from "./goalRules";
import type { NoteLike } from "./parts";

export interface Manager {
  id: string;
  name: string;
  store: string;
  role: string;
}

/** A bonus the owner approved for payroll, and the paycheck that carries it. */
export interface Submission {
  person: string;
  period: string;
  amount: number;
  description: string;
  paycheck: Paycheck;
  by: string;
  at: string;
}

/** Everything this person may see, as the API sends it: only their own goals unless they are the owner. */
export interface GoalsView {
  me: { id: string; name: string; owner: boolean };
  /** Sent back with an edit, so one made on an old screen is refused. */
  version: number;
  today: string;
  /** First month (YYYY-MM) of the program. */
  starts: string;
  /** First month (YYYY-MM) that pays; earlier ones are shown as examples. */
  pays_from?: string;
  owner: { id: string; name: string };
  pay: PaySchedule;
  stores: { id: string; name: string }[];
  people: Manager[];
  goals: Goal[];
  /** Goal series @ period → each part's items, with what was decided and said about them. */
  progress: Record<string, GoalProgress>;
  comments: Record<string, NoteLike[]>;
  awards: Record<string, Award>;
  /** Person @ period → what was sent. */
  payroll: Record<string, Submission>;
  /** Owner only. */
  access?: Access;
  access_history?: Change[];
  device?: string | null;
  /** The console page with all posts and reviews, for those who may open it. */
  insights?: string | null;
}

// The screen's fixed facts, set once per answer from the API before it is drawn.
export let OWNER = { id: "", name: "" };
export let PAY: PaySchedule = { anchorEnd: "2026-05-17", days: 14, checkLagDays: 5 };
export let STORES: { id: string; name: string }[] = [];
export let MANAGERS: Manager[] = [];
export let TODAY = "";
/** First month that pays; anything before it is an example. */
export let PAYS_FROM = "";
/** The console page with all posts and reviews; null for whoever may not open it. */
export let INSIGHTS: string | null = null;
/** Months of the program so far, newest first. */
export let MONTHS: string[] = [];

export function applyView(v: GoalsView) {
  [OWNER, PAY, STORES, MANAGERS, TODAY, PAYS_FROM] = [v.owner, v.pay, v.stores, v.people, v.today, v.pays_from ?? v.starts];
  if (v.insights !== undefined) INSIGHTS = v.insights; // only the first answer carries it
  MONTHS = [];
  const [y, m] = v.today.split("-").map(Number);
  for (let i = 0; ; i++) {
    const month = new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7);
    if (month < v.starts) break;
    MONTHS.push(month);
  }
}

export type Act = "excuse" | "count" | "comment";
type Reply = Promise<{ view: GoalsView }>;
const G = "/v1/goals";

export const goalsApi = {
  view: () => call<GoalsView>("GET", G),
  act: (body: { act: Act | "award" | "sort"; goal: string; period: string; items?: string[]; reason?: string; pct?: number; product?: string; inventory?: boolean }) =>
    call<{ batch: string; view: GoalsView }>("POST", `${G}/acts`, { body }),
  undo: (batch: string, item?: string): Reply => call("POST", `${G}/acts/undo`, { body: { batch, item } }),
  saveEvent: (body: { goal: string; period: string; id?: string; title?: string; date?: string; address?: string; about?: string; done?: boolean }) =>
    call<{ event: { id: string }; view: GoalsView }>("POST", `${G}/events`, { body }),
  removeEvent: (goal: string, id: string): Reply => call("DELETE", `${G}/${goal}/events/${id}`),
  addPhoto: (goal: string, id: string, file: Blob): Reply => call("POST", `${G}/${goal}/events/${id}/photo`, { form: photoForm(file) }),
  removePhoto: (goal: string, id: string, path: string): Reply => call("DELETE", `${G}/${goal}/events/${id}/photos/${path}`),
  saveGoals: (version: number, goals: Goal[]): Reply => call("PUT", `${G}/program`, { body: { version, goals } }),
  setAccess: (store: string, person: string, on: boolean): Reply => call("PUT", `${G}/access`, { body: { store, person, on } }),
  send: (rows: { person: string; period: string; description: string }[]): Reply => call("POST", `${G}/payroll`, { body: { rows } }),
  withdraw: (person: string, period: string): Reply => call("POST", `${G}/payroll/withdraw`, { body: { person, period } }),
};

/** What to tell someone when a tap did not go through. */
export const problem = (e: unknown) => (e instanceof ApiError ? e.message : "No connection. Nothing was changed; try again.");
