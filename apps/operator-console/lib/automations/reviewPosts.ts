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

export interface ReviewOverview {
  store: string;
  name: string;
  settings: ReviewPostSettings;
  recent: { id: string; reviewer: string; rating: number | null; seen_at: string; slack_at: string | null; url: string | null }[];
}

/** The channels to pick from besides drafts, the store's own first. */
export function reviewChannels(slack: SlackChannels, store: string, drafts: string): SlackChannels["channels"] {
  const own = slack.defaults[store];
  return slack.channels.filter((c) => c.name !== drafts).sort((a, b) => Number(b.id === own) - Number(a.id === own));
}
