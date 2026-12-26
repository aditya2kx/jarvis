// Pure: locate a store's thread for a month and its results in the BQ copy of the
// Texas recognition channel (one thread per store per month).

import type { ChatRow } from "./context";
import { isStoreThread, parseResults, type ResultLine } from "./parse";

export type ResolvedMonth = {
  thread: ChatRow | null;
  replies: ChatRow[];
  results: ResultLine[];
  resultsMessage: ChatRow | null;
};

export function resolveMonth(input: {
  awardMonth: string;
  storeName: string;
  recognitionRows: ChatRow[];
}): ResolvedMonth {
  const withReplies = (t: ChatRow) =>
    input.recognitionRows.filter((r) => r.parent_message_id === t.message_id);
  // Two threads for one month should not happen; the busier one is the real one.
  const thread =
    input.recognitionRows
      .filter((r) => !r.parent_message_id)
      .filter((r) => isStoreThread(r.content ?? "", r.posted_at, input.storeName, input.awardMonth))
      .sort((a, b) => withReplies(b).length - withReplies(a).length || b.posted_at.localeCompare(a.posted_at))[0] ??
    null;
  const replies = thread
    ? withReplies(thread).sort((a, b) => a.posted_at.localeCompare(b.posted_at))
    : [];

  // Newest results reply wins; the bot's own team post is never read back as results.
  for (const r of [...replies].reverse()) {
    if (!r.user_id) continue;
    const results = parseResults(r.content ?? "");
    if (results.length) return { thread, replies, results, resultsMessage: r };
  }
  return { thread, replies, results: [], resultsMessage: null };
}
