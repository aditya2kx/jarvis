import type { SLACK_CHAT } from "@/lib/config/stores";

/** Where an automation posts — the values agents/bhaga/scripts/team_pulse.py routes on. */
export const SLACK_DESTINATIONS = ["slack_drafts", "slack_dm", "slack_channel"] as const;
export type SlackDestination = (typeof SLACK_DESTINATIONS)[number];
export type SlackChat = (typeof SLACK_CHAT)[keyof typeof SLACK_CHAT];

export function parseSlackDestination(raw: unknown): SlackDestination {
  return (SLACK_DESTINATIONS as readonly string[]).includes(String(raw))
    ? (raw as SlackDestination)
    : "slack_drafts";
}
