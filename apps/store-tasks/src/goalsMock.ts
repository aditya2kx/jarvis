/** Made-up managers and numbers in the shape of the owner's bonus sheet, for agreeing the screen before
 * any real data is wired in. No real names or figures. */
import { PURCHASES, type Access, type Bought, type Goal, type GoalKind, type GoalProgress, type Item, type Part, type PaySchedule } from "./goalRules";
import type { NoteLike } from "./parts";

export interface Manager {
  id: string;
  name: string;
  store: string;
  role: string;
}

/** Real facts for the goals agreed so far, from `local/goals.json` (never in git). Only the dev server
 * and the private preview have it (vite.config.ts); an ordinary build never does. */
interface Live {
  builtAt: string;
  today: string;
  months: string[];
  managers: Manager[];
  /** Store id → goal kind → that goal's facts. */
  progress: Record<string, Partial<Record<GoalKind, GoalProgress>>>;
  /** Person id → goal kind → facts that are only theirs (their own tasks). */
  people: Record<string, Partial<Record<GoalKind, GoalProgress>>>;
  /** Upcoming month or quarter → what is already known about it: shifts scheduled, tasks due, events planned. */
  ahead: Record<string, Pick<Live, "progress" | "people">>;
}
declare const __GOALS_LIVE__: Live | null;
export const LIVE = __GOALS_LIVE__;

const asked = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("today");
/** The mock's calendar day. `?today=2027-03-01` previews a later day in Q1, e.g. a month rolling over. */
export const TODAY = LIVE ? LIVE.today : asked && /^2027-0[1-3]-(0[1-9]|[12]\d|3[01])$/.test(asked) ? asked : "2027-02-20";
/** Months on record, newest first: the program starts Jan 1, 2027. */
export const MONTHS = LIVE ? LIVE.months : Array.from({ length: Number(TODAY.slice(5, 7)) }, (_, i) => `2027-${String(Number(TODAY.slice(5, 7)) - i).padStart(2, "0")}`);

export const OWNER = { id: "owner", name: "Adi" };

/** Both stores' ADP RUN schedule (store profiles `adp_run`): biweekly, check date = period end + 5. */
export const PAY: PaySchedule = { anchorEnd: "2026-05-17", days: 14, checkLagDays: 5 };

export const STORES = [
  { id: "austin", name: "Austin" },
  { id: "houston", name: "Houston" },
];

export const MANAGERS: Manager[] = LIVE?.managers ?? [
  { id: "maya", name: "Maya Torres", store: "austin", role: "Assistant manager" },
  { id: "priya", name: "Priya Nair", store: "austin", role: "Assistant manager" },
  { id: "jordan", name: "Jordan Reyes", store: "houston", role: "Store manager" },
];

export const ACCESS: Access = LIVE ? Object.fromEntries(STORES.map((s) => [s.id, MANAGERS.filter((m) => m.store === s.id).map((m) => m.id)])) : { austin: ["maya", "priya"], houston: ["jordan"] };

const SET_UP = [{ by: OWNER.name, at: "2026-12-20T10:00:00-06:00", what: "Set up from the bonus sheet" }];

const part = (id: string, label: string, measure: Part["measure"], source: string): Part => ({ id, label, measure, source });

/** A store's goals: one record each, shared by its managers; only tasks are each manager's own. */
function goalsFor(store: string): Goal[] {
  const houston = store === "houston";
  const team = MANAGERS.filter((m) => m.store === store).map((m) => m.id);
  const goal = (kind: GoalKind, g: Omit<Goal, "id" | "people" | "stores" | "kind" | "history">, people = team): Goal => ({
    id: people === team ? `${store}-${kind}` : `${people[0]}-${kind}`,
    people,
    stores: [store],
    kind,
    history: SET_UP,
    ...g,
  });
  return [
    goal("coverage", {
      title: "Shift coverage & store hours",
      cadence: "monthly",
      bonus: 150,
      rule: `Every shift gets covered and store hours stay the same. If something gets flagged, add a comment with what happened and ${OWNER.name} will review it.`,
      parts: [
        { ...part("shifts", "Every shift covered", { kind: "zero", unit: "uncovered shift" }, "Shift schedule"), graceMinutes: 60 },
        part("hours", "Store hours stay the same", { kind: "zero", unit: "store-hours change" }, "Store hours"),
      ],
    }),
    goal("events", {
      title: "Popup & sampler events",
      cadence: "monthly",
      bonus: 50,
      rule: "Get out there and get seen: samples, a popup or an event, free or paid, away from the store or at it. One place on one day is one event.",
      parts: [part("events", "At least 4 events", { kind: "atLeast", target: 4, unit: "event" }, "Event tasks")],
    }),
    goal("stock", {
      title: "Menu in stock & under budget",
      cadence: "monthly",
      bonus: 100,
      rule: `Keep everything on the menu available, and keep the month's orders within budget. Orders from HQ don't count. If something gets flagged, add a comment with what happened and ${OWNER.name} will review it.`,
      parts: [
        part("stockouts", "Nothing on the menu runs out", { kind: "zero", unit: "sold-out item" }, "Sold-out items"),
        part("budget", "Orders within the month's budget", { kind: "atMost", target: houston ? 2000 : 4000, unit: "$" }, PURCHASES),
      ],
    }),
    ...team.map((id) => goal("tasks", {
      title: "Tasks done on time",
      cadence: "monthly",
      bonus: 100,
      rule: `Budget and popup tasks don't count here, since they have their own goals. Stuck waiting on someone? Say so in a comment and ${OWNER.name} will review it.`,
      parts: [{ ...part("late", "No task finished late", { kind: "zero", unit: "late task" }, "Store Tasks"), graceDays: 1 }],
    }, [id])),
    goal("social", {
      title: "Instagram influencers",
      cadence: houston ? "quarterly" : "monthly",
      bonus: houston ? 400 : 100,
      rule: houston ? "Media day and the grand opening count." : undefined,
      parts: [
        part("posts", `More than ${houston ? 100 : 20} posts`, { kind: "atLeast", target: houston ? 100 : 20, unit: "post" }, "Content tracker"),
        part("engagement", `More than ${houston ? "150,000" : "20,000"} likes and views`, { kind: "atLeast", target: houston ? 150000 : 20000, unit: "likes + views" }, "Content tracker"),
      ],
    }),
    goal("reviews", {
      title: "Google reviews",
      cadence: "quarterly",
      bonus: houston ? 200 : 150,
      rule: "The rating and the total are what Google shows on the last day of the quarter. From April, the goal is 100 new reviews each quarter.",
      ...(LIVE && { starts: "2027-01" }),
      parts: [
        part("rating", "Rating stays at 4.8 or above", { kind: "floor", target: 4.8, unit: "★" }, "Google reviews"),
        part("count", `${houston ? 150 : 250} reviews in total by the end of March`, { kind: "atLeast", target: houston ? 150 : 250, unit: "review" }, "Google reviews"),
      ],
    }),
  ];
}

const liveFacts = (live: Pick<Live, "progress" | "people">, g: Goal) => live.people[g.people[0]]?.[g.kind] ?? live.progress[g.stores[0]]?.[g.kind];

export const GOALS: Goal[] = STORES.flatMap((s) => goalsFor(s.id)).filter((g) => !LIVE || [LIVE, ...Object.values(LIVE.ahead)].some((facts) => liveFacts(facts, g)));

let seq = 0;
const item = (date: string, title: string, source: string, extra: Partial<Item> = {}): Item => ({ id: `i${++seq}`, date, title, source, state: "counts", ...extra });

const HANDLES = {
  austin: ["@atxeats", "@keepaustinfit", "@bowlsofaustin", "@smoothie.sam", "@runatx", "@yogawithlena"],
  houston: ["@htxfoodie", "@heightsbites", "@houstonhealthy", "@bayoucitybowls", "@memorialparkruns"],
};
function posts(month: string, n: number, total: number, handles: string[]): Item[] {
  const each = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => {
    const day = String(1 + ((i * 29) % 25)).padStart(2, "0");
    const value = i === n - 1 ? total - each * (n - 1) : each + (((i * 37) % 9) - 4) * 40;
    return item(`${month}-${day}`, `${handles[i % handles.length]} — ${i % 3 ? "reel" : "post"}`, "Content tracker", { value, detail: i % 3 ? "Reel views + likes" : "Post likes" });
  }).sort((a, b) => a.date.localeCompare(b.date));
}

/** The posts part counts posts; the engagement part sums each post's likes and views. */
function social(month: string, n: number, total: number, store: keyof typeof HANDLES): GoalProgress {
  const list = posts(month, n, total, HANDLES[store]);
  return { posts: { items: list.map(({ value: _, ...rest }) => ({ ...rest, id: `${rest.id}p` })) }, engagement: { items: list } };
}

/** The month's spending as one total, with every purchase in it. `weeks` only spreads the dates. */
function spend(month: string, weeks: [string, number, Bought[]?][][]): Item[] {
  const lines = weeks.flatMap((w, n) => w.map(([title, value, items]) => ({ date: `${month}-${String(1 + n * 7).padStart(2, "0")}`, title, value, ...(items && { items, link: "https://www.amazon.com/gp/your-account/order-details?orderID=000-0000000-0000000" }) })));
  return [item(`${month}-01`, "", PURCHASES, { lines })];
}

const austinDec: Record<string, GoalProgress> = {
  coverage: {
    shifts: {
      items: [
        item("2027-02-06", "Sat close, 5–9 PM, no one on shift", "Timecards", {
          detail: "Callout 18 h before the shift",
          state: "excused",
          decision: { by: OWNER.name, at: "2027-02-06T21:10:00-06:00", reason: "Slow evening, the team on shift was enough", approved: true },
        }),
        item("2027-02-19", "Fri open, 7–11 AM, no one on shift", "Timecards", {
          detail: "Callout 2 h before the shift",
          links: ["https://slack.com/archives/C0EXAMPLE/p1"],
          comments: [{ by: "Maya Torres", at: "2027-02-19T09:40:00-06:00", reason: "Car broke down; I called 4 people and opened at 8:15 myself" }],
        }),
      ],
    },
    hours: { items: [] },
  },
  events: {
    events: {
      items: [
        item("2027-02-07", "Zilker farmers market sampler", "Event tasks", { detail: "120 samples · 3 photos" }),
        item("2027-02-14", "UT rec center popup", "Event tasks", { detail: "84 samples · 2 photos" }),
      ],
    },
  },
  stock: {
    stockouts: { items: [] },
    budget: { items: spend("2027-02", [[["Produce", 610], ["Amazon", 180, [{ title: "Almond butter", value: 95 }, { title: "Food labels", value: 25 }, { title: "Window garland", value: 60, skip: true }]]], [["Produce", 820], ["Cups & lids", 340]], [["Produce", 590], ["Grocery run", 60]]]) },
  },
  social: social("2027-02", 12, 21400, "austin"),
};

const austinNov: Record<string, GoalProgress> = {
  coverage: { shifts: { items: [] }, hours: { items: [] } },
  events: {
    events: {
      items: [
        item("2027-01-02", "Mueller farmers market", "Event tasks"),
        item("2027-01-09", "Lululemon run club", "Event tasks"),
        item("2027-01-16", "Domain yoga in the park", "Event tasks"),
        item("2027-01-23", "School fun-run sampler", "Event tasks"),
      ],
    },
  },
  stock: {
    stockouts: { items: [item("2027-01-22", "Pitaya base out, 1:40–5:15 PM", "Sold-out items", { detail: "Pitaya bowls 86'd for 3 h 35 m" })] },
    budget: { items: spend("2027-01", [[["Produce", 700]], [["Produce", 640], ["Amazon", 210]], [["Produce", 720]], [["Produce", 690], ["Grocery run", 45]]]) },
  },
  social: social("2027-01", 22, 24800, "austin"),
};

const reviews = (n: number, rating: number, total: number, owner: string): GoalProgress => {
  const recent = Array.from({ length: n }, (_, i) =>
    item(`2027-02-${String(22 - i * 3).padStart(2, "0")}`, `${i === 2 ? "4" : "5"}★ — “${["Best açaí in town", "Friendly crew, fast", "Bowl was a little small", "Love the PB bowl", "Great smoothie"][i % 5]}”`, "Google reviews", { detail: owner, links: ["https://www.google.com/maps"] }),
  );
  return {
    rating: { items: recent, value: rating, valueNote: "Current Google rating" },
    count: { items: recent, value: total, valueNote: "All reviews on Google" },
  };
};

const houstonDec: Record<string, GoalProgress> = {
  coverage: {
    shifts: { items: [] },
    hours: {
      items: [
        item("2027-02-01", "Closed 1 h early (8 PM)", "Store hours", {
          detail: "Square was down across Houston",
          state: "excused",
          decision: { by: OWNER.name, at: "2027-02-01T21:00:00-06:00", reason: "Square outage — not in the manager's control", approved: true },
        }),
      ],
    },
  },
  events: {
    events: {
      items: [
        item("2027-02-03", "Heights farmers market", "Event tasks"),
        item("2027-02-10", "Rice Village popup", "Event tasks", { detail: "96 samples" }),
        item("2027-02-13", "Valentine's sampler", "Event tasks", { detail: "Line out the door" }),
        item("2027-02-20", "Memorial Park run club", "Event tasks"),
      ],
    },
  },
  stock: {
    stockouts: { items: [] },
    budget: { items: spend("2027-02", [[["Produce", 310]], [["Produce", 290], ["Amazon", 120]], [["Produce", 335]]]) },
  },
};

/** Late tasks are each manager's own; everything else is the store's. */
const late: Record<string, Record<string, GoalProgress>> = {
  "maya@2027-02": { tasks: { late: { items: [] } } },
  "priya@2027-02": {
    tasks: {
      late: {
        items: [
          item("2027-02-12", "Order new cup sleeves", "Store Tasks", { detail: "Due Dec 10 · done Dec 12" }),
          item("2027-02-17", "Fix the walk-in door seal", "Store Tasks", {
            detail: "Due Dec 15 · done Dec 17 · waiting on the landlord",
            comments: [{ by: "Priya Nair", at: "2027-02-17T16:00:00-06:00", reason: "Blocked on the landlord's repair person; asked twice" }],
          }),
        ],
      },
    },
  },
  "jordan@2027-02": { tasks: { late: { items: [] } } },
  "jordan@2027-01": { tasks: { late: { items: [] } } },
  "maya@2027-01": { tasks: { late: { items: [] } } },
  "priya@2027-01": { tasks: { late: { items: [] } } },
};

const storeProgress: Record<string, Record<string, GoalProgress>> = {
  "austin@2027-02": austinDec,
  "austin@2027-01": austinNov,
  "austin@2027-Q1": { reviews: reviews(5, 4.86, 231, "Austin") },
  "houston@2027-02": houstonDec,
  "houston@2027-01": {
    coverage: { shifts: { items: [] }, hours: { items: [] } },
    events: {
      events: {
        items: [
          item("2027-01-09", "Heights farmers market", "Event tasks"),
          item("2027-01-16", "Memorial Park run club", "Event tasks"),
          item("2027-01-23", "Montrose yoga sampler", "Event tasks"),
          item("2027-01-30", "Bayou bike ride stop", "Event tasks"),
        ],
      },
    },
    stock: {
      stockouts: { items: [] },
      budget: { items: spend("2027-01", [[["Produce", 280]], [["Produce", 330], ["Cups & lids", 90]], [["Produce", 300]], [["Produce", 325]]]) },
    },
  },
  "houston@2027-Q1": {
    reviews: reviews(4, 4.91, 96, "Houston"),
    social: social("2027-02", 64, 118000, "houston"),
  },
};

const atStore = (p: GoalProgress, store: string): GoalProgress => Object.fromEntries(Object.entries(p).map(([id, x]) => [id, { ...x, items: x.items.map((i) => ({ ...i, store })) }]));

/** Goal id @ period → each part's items, keyed as `${goalId}@${period}`. */
export function mockProgress(): Record<string, GoalProgress> {
  const out: Record<string, GoalProgress> = {};
  if (LIVE) {
    for (const [month, facts] of [[LIVE.months[0], LIVE] as const, ...Object.entries(LIVE.ahead)])
      for (const g of GOALS) out[`${g.id}@${month}`] = atStore(structuredClone(liveFacts(facts, g) ?? {}), g.stores[0]);
    return out;
  }
  for (const g of GOALS) {
    for (const period of ["2027-01", "2027-02", "2027-Q1"]) {
      const p = late[`${g.people[0]}@${period}`]?.[g.kind] ?? storeProgress[`${g.stores[0]}@${period}`]?.[g.kind];
      if (p) out[`${g.id}@${period}`] = atStore(structuredClone(p), g.stores[0]);
    }
  }
  return out;
}

/** A few comment threads, keyed like the progress (`${goalId}@${period}`). */
export function mockComments(): Record<string, NoteLike[]> {
  if (LIVE) return {};
  return {
    "austin-events@2027-02": [
      { id: "c1", by: "maya", at: "2027-02-15T10:05:00-06:00", text: "Booked the Mueller market for the 21st and a run club on the 28th — that gets us to 4." },
      { id: "c2", by: "owner", at: "2027-02-15T12:30:00-06:00", text: "Great. Take sampler cups from the back stock, not the front." },
    ],
    "houston-social@2027-Q1": [
      { id: "c3", by: "jordan", at: "2027-02-20T18:00:00-06:00", text: "Valentine's posts are still coming in; 8 creators haven't posted yet." },
    ],
  };
}
