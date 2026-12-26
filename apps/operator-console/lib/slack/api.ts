import "server-only";

import type { SlackUser } from "@/lib/slack/match";
import { storeTasks } from "@/lib/storeTasks";

/**
 * The console reaches Slack through the Store Tasks Slack bridge, which holds the Palmetto bot
 * token; the bot can only read and post in channels it has been invited to.
 */

export type SlackMessage = { ts: string; user: string; text: string; thread_ts: string; reply_count: number };

export async function slackUsers(): Promise<SlackUser[]> {
  return (await storeTasks<{ users: SlackUser[] }>("slack", "/internal/users")).users;
}

export async function slackChannels(): Promise<{ id: string; name: string }[]> {
  return (await storeTasks<{ channels: { id: string; name: string }[] }>("slack", "/internal/channels")).channels;
}

/** The channels the bot is in that the bridge will read and post recognition in. */
export async function recognitionChannelChoices(): Promise<{ id: string; name: string }[]> {
  const res = await storeTasks<{ channels: { id: string; name: string }[]; recognition: string[] }>(
    "slack",
    "/internal/channels",
  );
  return res.channels.filter((c) => res.recognition.includes(c.id));
}

export async function slackMessages(
  channel: string,
  opts: { threadTs?: string; oldest?: string; cursor?: string } = {},
): Promise<{ messages: SlackMessage[]; next_cursor: string }> {
  const query = new URLSearchParams({ channel });
  if (opts.threadTs) query.set("thread_ts", opts.threadTs);
  if (opts.oldest) query.set("oldest", opts.oldest);
  if (opts.cursor) query.set("cursor", opts.cursor);
  return storeTasks("slack", `/internal/messages?${query}`);
}

/** Posts `text` (Slack mrkdwn) and returns the message's ts. */
export async function postSlack(channel: string, text: string, threadTs?: string): Promise<string> {
  return (await storeTasks<{ ts: string }>("slack", "/internal/message", "POST", { channel, text, thread_ts: threadTs })).ts;
}
