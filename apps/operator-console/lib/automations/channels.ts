import { parseSlackDestination, type SlackChat } from "@/lib/automations/slackDestination";
import { SLACK_CHAT, storeDisplayName, type StoreId } from "@/lib/config/stores";

/** What every automation page's channel dropdown picks: a Slack channel id, or one of these. */
export const MY_DM = "dm";
export const IN_THREAD = "thread";

export type Channel = { id: string; name: string };
export type ChannelGroup = { label: string; options: { value: string; label: string }[] };
export type Crew = "running" | "coverage";

const CHANNEL_ID = /^[CG][A-Z0-9]{8,}$/;

export function crewChannel(chat: SlackChat, crew: Crew): Channel {
  return crew === "running" ? chat.runningChannel : chat.coverageChannel;
}

/** The saved choice of an `automations` row; rows from before Slack are drafts (as in team_pulse.py). */
export function savedChoice(
  row: { destination?: string | null; channel_id?: string | null } | null | undefined,
  chat: SlackChat,
  crew: Crew,
): string {
  const dest = parseSlackDestination(row?.destination);
  if (dest === "slack_dm") return MY_DM;
  if (dest === "slack_drafts") return chat.draftsChannel.id;
  return CHANNEL_ID.test(row?.channel_id ?? "") ? row!.channel_id! : crewChannel(chat, crew).id;
}

/** `#name` for a channel id, from the bot's channels or else the store profiles. */
export function choiceLabel(choice: string, channels: Channel[]): string {
  if (choice === MY_DM) return "my Slack DM";
  const known = [
    ...channels,
    ...Object.values(SLACK_CHAT).flatMap((c) => [c.draftsChannel, c.runningChannel, c.coverageChannel]),
  ];
  return `#${known.find((c) => c.id === choice)?.name ?? choice}`;
}

/** Every channel the bot is in: the store's own first, then drafts, then the rest by name. */
export function channelGroups(
  channels: Channel[],
  store: StoreId,
  extras: { own?: ChannelGroup["options"]; drafts?: ChannelGroup["options"] } = {},
): ChannelGroup[] {
  const chat = SLACK_CHAT[store];
  const pick = (ids: string[]) =>
    ids.flatMap((id) => channels.filter((c) => c.id === id)).map((c) => ({ value: c.id, label: `#${c.name}` }));
  const own = [chat.runningChannel.id, chat.coverageChannel.id];
  const rest = channels
    .filter((c) => ![...own, chat.draftsChannel.id].includes(c.id))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => c.id);
  return [
    { label: storeDisplayName(store), options: [...pick(own), ...(extras.own ?? [])] },
    { label: "Drafts", options: [...pick([chat.draftsChannel.id]), ...(extras.drafts ?? [])] },
    { label: "Other channels", options: pick(rest) },
  ].filter((g) => g.options.length);
}

/** Where a recorded recognition team post went, as a choice; null for drafts and other records. */
export function postedPlace(p: { trigger: string; channel_id: string | null }): string | null {
  return p.trigger === "thread" ? IN_THREAD : p.trigger === "channel" ? p.channel_id : null;
}
