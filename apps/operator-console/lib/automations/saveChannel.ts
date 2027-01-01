import "server-only";

import { crewChannel, MY_DM, type Channel, type Crew } from "@/lib/automations/channels";
import type { SlackDestination } from "@/lib/automations/slackDestination";
import { SLACK_CHAT, type StoreId } from "@/lib/config/stores";
import { slackChannels } from "@/lib/slack/api";

/** The picked channel, if the bot is in it. The store's own and the one already saved need no lookup. */
export async function checkedChannel(id: string, store: StoreId, saved: string | null): Promise<Channel> {
  const chat = SLACK_CHAT[store];
  const own = [chat.runningChannel, chat.coverageChannel, chat.draftsChannel].find((c) => c.id === id);
  if (own) return own;
  if (id && id === saved) return { id, name: id };
  const found = (await slackChannels()).find((c) => c.id === id);
  if (!found) throw new Error("Pick a channel the Palmetto bot is in.");
  return found;
}

/** `automations` columns for a picked place. Drafts and DM rows keep the store's crew channel id. */
export async function destinationFor(
  choice: string,
  store: StoreId,
  crew: Crew,
  saved: string | null,
): Promise<{ destination: SlackDestination; channel_id: string; dm_user_id: string; workspace_id: string }> {
  const chat = SLACK_CHAT[store];
  const base = { channel_id: crewChannel(chat, crew).id, dm_user_id: chat.operatorUserId, workspace_id: chat.teamId };
  if (choice === MY_DM) return { ...base, destination: "slack_dm" };
  const channel = await checkedChannel(choice, store, saved);
  if (channel.id === chat.draftsChannel.id) return { ...base, destination: "slack_drafts" };
  return { ...base, destination: "slack_channel", channel_id: channel.id };
}
