import type { SlackChannels } from "@/lib/automations/dutySummaries";

/** New customer reviews posted to a store's Slack channel. Store Tasks saves the settings and does the posting. */
export type ReviewMode = "right_away" | "daily";

export interface ReviewPostSettings {
  enabled: boolean;
  mode: ReviewMode;
  /** HH:MM Central (`daily`). */
  at: string;
  /** Null = the drafts channel. */
  channel_id: string | null;
  channel_name: string | null;
}

/** New creator and customer Instagram posts, sent together after each check. */
export interface SocialPostSettings extends Pick<ReviewPostSettings, "enabled" | "channel_id" | "channel_name"> {
  /** The store's managers get the link to Reviews & Instagram in the task app. */
  managers: boolean;
}

/** How long and how often the pages of creators marketing announced are read. Limits as in Store Tasks (`social.py`). */
export const LOOKUP_FIELDS = [
  { key: "days", label: "Days to look after the visit", max: 30 },
  { key: "stories_every", label: "Days between story checks", max: 7 },
  { key: "posts_every", label: "Days between post checks", max: 7 },
] as const;
export type LookupKey = (typeof LOOKUP_FIELDS)[number]["key"];
export type LookupValues = Record<LookupKey, number>;

export interface CreatorLookup {
  common: LookupValues;
  /** A store's own numbers; one it leaves out follows `common`. */
  own: Record<string, Partial<LookupValues>>;
}

export type LookupDraft = Record<LookupKey, string>;

export function lookupDraft(values: Partial<LookupValues>): LookupDraft {
  const text = (key: LookupKey) => (values[key] === undefined ? "" : String(values[key]));
  return { days: text("days"), stories_every: text("stories_every"), posts_every: text("posts_every") };
}

/** The numbers typed, without the empty ones; null when one is out of range. */
export function lookupValues(draft: LookupDraft): Partial<LookupValues> | null {
  const out: Partial<LookupValues> = {};
  for (const { key, max } of LOOKUP_FIELDS) {
    if (!draft[key].trim()) continue;
    const n = Number(draft[key]);
    if (!Number.isInteger(n) || n < 1 || n > max) return null;
    out[key] = n;
  }
  return out;
}

export interface ReviewOverview {
  store: string;
  name: string;
  settings: ReviewPostSettings;
  recent: { id: string; reviewer: string; rating: number | null; seen_at: string; slack_at: string | null; tried_at?: string | null; url: string | null }[];
}

/** The channels to pick from besides drafts, the store's own first. */
export function reviewChannels(slack: SlackChannels, store: string, drafts: string): SlackChannels["channels"] {
  const own = slack.defaults[store];
  return slack.channels.filter((c) => c.name !== drafts).sort((a, b) => Number(b.id === own) - Number(a.id === own));
}

const TOO_LATE_MS = 3 * 24 * 60 * 60 * 1000; // as in Store Tasks (`reviews.py`)

/** Where a review stands with Slack. One from before posting began was saved on purpose without a post. */
export function reviewPostState(r: Pick<ReviewOverview["recent"][number], "seen_at" | "slack_at" | "tried_at">, now: Date, when: (iso: string) => string): string {
  if (r.slack_at) return `Posted ${when(r.slack_at)}`;
  if (r.tried_at) return "Slack has not taken it yet, still trying";
  return now.getTime() - new Date(r.seen_at).getTime() > TOO_LATE_MS ? `From ${when(r.seen_at)}, saved only` : "Not posted yet";
}
