import "server-only";

import { qStore, fq } from "@/lib/bq/client";
import { getAutomation } from "@/lib/bq/queries";
import { upsertAutomation } from "@/lib/bq/writes";
import { DEFAULT_STORE_ID, SLACK_CHAT, type StoreId } from "@/lib/config/stores";
import { IN_THREAD, savedChoice } from "@/lib/automations/channels";

/**
 * The common Texas monthly-recognition Slack channel: one required setting shared by both
 * stores, saved as an `automations` row (store `texas`) in the default dataset. While it is
 * unset, recognition reads, drafts and posts nothing.
 */
const STORE_KEY = "texas";
const AUTOMATION_ID = "monthly-recognition";

export const CHANNEL_UNSET =
  "The Texas monthly-recognition Slack channel is not set. Choose it under Recognition channel first; nothing was done.";

export type RecognitionChannel = { id: string; name: string };

export async function recognitionChannel(): Promise<RecognitionChannel | null> {
  const rows = await qStore<{ channel_id: string | null; template: string | null }>(
    DEFAULT_STORE_ID,
    `SELECT channel_id, template FROM ${fq("automations")} WHERE store = @store AND automation_id = @id LIMIT 1`,
    { store: STORE_KEY, id: AUTOMATION_ID },
  );
  const id = rows[0]?.channel_id?.trim();
  return id ? { id, name: rows[0].template || id } : null;
}

/** `template` holds the channel's name, for display. */
export async function saveRecognitionChannel(channel: RecognitionChannel, by: string): Promise<void> {
  await upsertAutomation(
    STORE_KEY,
    AUTOMATION_ID,
    {
      enabled: true,
      days_of_week: [],
      hour_local: 0,
      minute_local: 0,
      timezone: "America/Chicago",
      destination: "slack_channel",
      channel_id: channel.id,
      dm_user_id: "",
      workspace_id: SLACK_CHAT[DEFAULT_STORE_ID].teamId,
      template: channel.name,
    },
    by,
    DEFAULT_STORE_ID,
  );
}

/** Where the store's team post goes (its own row): a channel id, the running channel until changed, or its thread. */
export async function recognitionPostChoice(store: StoreId): Promise<string> {
  const row = await getAutomation(store, AUTOMATION_ID);
  return row?.template === IN_THREAD ? IN_THREAD : savedChoice(row ?? { destination: "slack_channel" }, SLACK_CHAT[store], "running");
}

export async function saveRecognitionPostChoice(
  store: StoreId,
  choice: string,
  channelId: string,
  by: string,
): Promise<void> {
  await upsertAutomation(
    store,
    AUTOMATION_ID,
    {
      enabled: true,
      days_of_week: [],
      hour_local: 0,
      minute_local: 0,
      timezone: "America/Chicago",
      destination: "slack_channel",
      channel_id: channelId,
      dm_user_id: "",
      workspace_id: SLACK_CHAT[store].teamId,
      template: choice === IN_THREAD ? IN_THREAD : "channel",
    },
    by,
  );
}
