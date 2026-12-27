import "server-only";

import { SLACK_CHAT, storeDisplayName, type StoreId } from "@/lib/config/stores";
import { isStoreThread, monthOfThread } from "@/lib/recognition/parse";
import {
  hasAnyMessages,
  insertSyncRun,
  latestSyncRun,
  storedReplyCounts,
  upsertChatMessages,
  upsertMembers,
  type ChatUpsertRow,
  type SyncRun,
} from "@/lib/recognition/store";
import { slackMessages, slackUsers, type SlackMessage } from "@/lib/slack/api";

// Incremental Slack → BQ copy for Monthly recognition (Issue #369).
// The Texas recognition channel is small and synced in full (replies only for this
// store's threads); the store's running and Shift Coverage channels page back
// LOOKBACK_DAYS (FIRST_SYNC_DAYS on an empty table). Threads are re-fetched when
// their reply count changed or they are recent.

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 35;
const FIRST_SYNC_DAYS = 75;
const RECENT_THREAD_DAYS = 14;
const MAX_PAGES = 40;
const RUNNING_STALE_MS = 10 * 60_000;
export const AUTO_SYNC_AFTER_MS = 60 * 60_000;

const slackDate = (ts: string) => new Date(Math.round(Number(ts) * 1000)).toISOString();

/** Slack escapes &, < and > in message text; mention tags stay as they are. */
const decode = (text: string) => text.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");

function toRow(channelId: string, m: SlackMessage, parent: string | null): ChatUpsertRow {
  return {
    channel_id: channelId,
    message_id: m.ts,
    parent_message_id: parent ?? "",
    user_id: m.user,
    posted_at: slackDate(m.ts),
    content: decode(m.text),
    reply_count: m.reply_count,
  };
}

async function allMessages(channelId: string, opts: { threadTs?: string; oldest?: string }): Promise<SlackMessage[]> {
  const out: SlackMessage[] = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await slackMessages(channelId, { ...opts, cursor });
    out.push(...res.messages);
    cursor = res.next_cursor;
    if (!cursor) break;
  }
  return out;
}

/** `wantThread` limits which top-level messages have their replies copied. */
async function syncChannel(
  channelId: string,
  full: boolean,
  wantThread: (m: SlackMessage) => boolean = () => true,
): Promise<ChatUpsertRow[]> {
  const firstSync = !(await hasAnyMessages(channelId));
  const days = firstSync ? FIRST_SYNC_DAYS : LOOKBACK_DAYS;
  const oldest = full ? "" : String((Date.now() - days * DAY_MS) / 1000);
  const known = await storedReplyCounts(channelId);
  // One row per message: a reply also sent to the channel comes back from both the
  // history and its thread, and the MERGE rejects two source rows with one key.
  const rows = new Map<string, ChatUpsertRow>();
  for (const m of await allMessages(channelId, { oldest })) {
    rows.set(m.ts, toRow(channelId, m, m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null));
    const recent = Date.now() - Number(m.ts) * 1000 < RECENT_THREAD_DAYS * DAY_MS;
    if (m.reply_count > 0 && wantThread(m) && (known.get(m.ts) !== m.reply_count || recent)) {
      for (const r of await allMessages(channelId, { threadTs: m.ts })) {
        if (r.ts !== m.ts) rows.set(r.ts, toRow(channelId, r, m.ts));
      }
    }
  }
  return [...rows.values()];
}

export type SyncResult =
  | { ok: true; skipped: false; run: SyncRun }
  | { ok: true; skipped: true; reason: string; run: SyncRun | null }
  | { ok: false; error: string; run: SyncRun | null };

export async function syncRecognitionSources(
  store: StoreId,
  recognitionChannelId: string,
  trigger: "console" | "auto" | "nightly",
  updatedBy: string,
): Promise<SyncResult> {
  const chat = SLACK_CHAT[store];
  const storeName = storeDisplayName(store);

  const last = await latestSyncRun(store);
  if (
    last?.status === "running" &&
    Date.now() - Date.parse(last.started_at) < RUNNING_STALE_MS
  ) {
    return { ok: true, skipped: true, reason: "A sync is already running", run: last };
  }

  const run: SyncRun = {
    run_id: `sync-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    trigger,
    started_at: new Date().toISOString(),
    finished_at: null,
    status: "running",
    messages_upserted: null,
    members_upserted: null,
    error: null,
  };
  await insertSyncRun(store, { ...run, finished: false }, updatedBy);

  try {
    const memberList = (await slackUsers()).map((u) => ({ userId: u.id, username: u.username, email: u.email || null }));
    const membersUpserted = await upsertMembers(chat.teamId, memberList);
    const isOurs = (m: SlackMessage) => {
      const posted = slackDate(m.ts);
      const month = monthOfThread(decode(m.text).split("\n")[0], posted);
      return month !== null && isStoreThread(decode(m.text), posted, storeName, month);
    };
    let messagesUpserted = 0;
    for (const [channelId, full, wantThread] of [
      [recognitionChannelId, true, isOurs],
      [chat.runningChannel.id, false, undefined],
      [chat.coverageChannel.id, false, undefined],
    ] as const) {
      const rows = await syncChannel(channelId, full, wantThread);
      messagesUpserted += await upsertChatMessages(store, rows);
    }
    const done: SyncRun = {
      ...run,
      status: "ok",
      finished_at: new Date().toISOString(),
      messages_upserted: messagesUpserted,
      members_upserted: membersUpserted,
    };
    await insertSyncRun(store, { ...done, finished: true }, updatedBy);
    return { ok: true, skipped: false, run: done };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    console.error(`[recognition] BREADCRUMB step=sync run=${run.run_id} err=${error}`);
    const failed: SyncRun = { ...run, status: "failed", finished_at: new Date().toISOString(), error };
    await insertSyncRun(store, { ...failed, finished: true }, updatedBy).catch(() => {});
    return { ok: false, error, run: failed };
  }
}
