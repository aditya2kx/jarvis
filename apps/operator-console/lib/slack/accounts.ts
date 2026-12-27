import "server-only";

import type { SavedAccount } from "@/lib/slack/match";
import { storeTasks } from "@/lib/storeTasks";

/**
 * The Slack account saved for each person in Store Tasks, `store`'s people first. Empty (tags
 * then fall back to name matching) when Store Tasks does not answer.
 */
export async function savedAccounts(store: string): Promise<SavedAccount[]> {
  try {
    return (await storeTasks<{ accounts: SavedAccount[] }>("api", `/internal/stores/${store}/slack-accounts`)).accounts;
  } catch (e) {
    console.warn(`[slack] BREADCRUMB saved accounts unavailable store=${store} err=${e instanceof Error ? e.message : e}`);
    return [];
  }
}
