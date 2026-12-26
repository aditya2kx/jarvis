import "server-only";

import { SLACK_CHAT, storeDisplayName, type StoreId } from "@/lib/config/stores";
import { buildWhyPanel, messageUrl, type ChatRow, type WhyPanel } from "@/lib/recognition/context";
import { DEFAULT_PRIZES, fallbackBlurb, type Prize } from "@/lib/recognition/draft";
import { monthBounds, monthLabel } from "@/lib/recognition/month";
import { matchPerson, matchRoster, savedRosterName, type Award, type MemberMatch } from "@/lib/recognition/parse";
import { resolveMonth } from "@/lib/recognition/resolve";
import {
  chatRows,
  giftCardsForMonth,
  latestSyncRun,
  members as loadMembers,
  rosterNames,
  shiftAggs,
  type GiftCardRow,
  type SyncRun,
} from "@/lib/recognition/store";
import { savedAccounts } from "@/lib/slack/accounts";
import { nameParts } from "@/lib/slack/match";

// Assembles everything the Monthly recognition page needs for one award month
// from BQ (no live Slack calls on page load) plus the Slack accounts saved in Store Tasks.

export type WinnerView = {
  key: string;
  award: Award;
  resultName: string;
  match: MemberMatch;
  rosterName: string | null;
  rosterHow: "exact" | "last-name" | "none";
  why: WhyPanel;
  prize: Prize;
  blurb: string;
};

export type RecognitionView = {
  awardMonth: string;
  label: string;
  thread: { ts: string; url: string; postedAt: string; replies: number } | null;
  resultsUrl: string | null;
  resultsAt: string | null;
  winners: WinnerView[];
  lastSync: SyncRun | null;
  giftCards: GiftCardRow[];
};

/** The name the team uses in copy — the results-line name ("Alex"), not the Slack first name ("Alexandra"). */
export function spokenName(resultName: string): string {
  return resultName.trim().split(/\s+/)[0] ?? resultName;
}

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function loadRecognitionView(
  store: StoreId,
  awardMonth: string,
  recognitionChannelId: string | null,
): Promise<RecognitionView> {
  const chat = SLACK_CHAT[store];
  const { start, end } = monthBounds(awardMonth);
  // With no recognition channel set, nothing is read from chat.
  if (!recognitionChannelId) {
    return {
      awardMonth,
      label: monthLabel(awardMonth),
      thread: null,
      resultsUrl: null,
      resultsAt: null,
      winners: [],
      lastSync: null,
      giftCards: await giftCardsForMonth(store, awardMonth),
    };
  }
  const monthStartMs = Date.parse(`${start}T05:00:00Z`);
  const monthEndMs = Date.parse(`${end}T05:00:00Z`) + DAY_MS;
  const nowIso = new Date().toISOString();

  const [recRows, auxRows, memberList, roster, lastSync, giftCards, accounts] = await Promise.all([
    chatRows([recognitionChannelId], new Date(monthStartMs - 75 * DAY_MS).toISOString(), nowIso),
    chatRows(
      [chat.runningChannel.id, chat.coverageChannel.id],
      new Date(monthStartMs).toISOString(),
      new Date(monthEndMs + 21 * DAY_MS).toISOString(),
    ),
    loadMembers(chat.teamId),
    rosterNames(),
    latestSyncRun(store),
    giftCardsForMonth(store, awardMonth),
    savedAccounts(store),
  ]);

  const resolved = resolveMonth({ awardMonth, storeName: storeDisplayName(store), recognitionRows: recRows });

  const resultsAtMs = resolved.resultsMessage ? Date.parse(resolved.resultsMessage.posted_at) : null;
  const windowEndMs = Math.max(resultsAtMs ?? monthEndMs + 7 * DAY_MS, monthEndMs);
  const afterStart = isoDay(monthEndMs + DAY_MS / 2);
  const afterEnd = isoDay(windowEndMs);
  const [inMonth, afterMonth] = await Promise.all([
    shiftAggs(start, end),
    afterEnd >= afterStart ? shiftAggs(afterStart, afterEnd) : Promise.resolve({}),
  ]);

  const memberNames = Object.fromEntries(memberList.map((m) => [m.userId, m.username]));
  const auxWithRole = auxRows.map((r: ChatRow) => ({
    ...r,
    role: r.channel_id === chat.coverageChannel.id ? ("coverage" as const) : ("running" as const),
  }));

  const winners: WinnerView[] = [];
  for (const line of resolved.results) {
    line.names.forEach((typed, i) => {
      const match = matchPerson(typed, line.mentionIds[i] ?? null, memberList, accounts);
      const name = typed || match.name || "Unknown";
      const linked = savedRosterName(match.userId, accounts, roster);
      const roster_ = linked ? { canonical: linked, how: "exact" as const } : matchRoster(match.first, match.last, roster);
      const aliases = [...accounts.filter((a) => a.slack_id === match.userId).map((a) => a.name), roster_.canonical ?? ""]
        .filter(Boolean)
        .map((n) => nameParts(n)[0]);
      const winner = { award: line.award, resultName: name, match: { ...match, name, first: match.first || name }, rosterName: roster_.canonical, rosterHow: roster_.how, aliases };
      const why = buildWhyPanel({
        winner,
        nominationReplies: resolved.replies,
        auxMessages: auxWithRole,
        memberNames,
        windowStartIso: new Date(monthStartMs).toISOString(),
        windowEndIso: new Date(windowEndMs).toISOString(),
        shiftsInMonth: roster_.canonical ? (inMonth as Record<string, WhyPanel["shiftsInMonth"]>)[roster_.canonical] ?? null : null,
        shiftsAfterMonth: roster_.canonical ? (afterMonth as Record<string, WhyPanel["shiftsAfterMonth"]>)[roster_.canonical] ?? null : null,
        resultsMessageIds: resolved.resultsMessage ? [resolved.resultsMessage.message_id] : [],
      });
      winners.push({
        key: `${line.award}:${match.userId ?? name}`,
        ...winner,
        why,
        prize: DEFAULT_PRIZES[line.award],
        blurb: fallbackBlurb(
          spokenName(name),
          why.items.filter((x) => x.source === "nomination").map((x) => x.text),
        ),
      });
    });
  }

  return {
    awardMonth,
    label: monthLabel(awardMonth),
    thread: resolved.thread
      ? { ts: resolved.thread.message_id, url: messageUrl(resolved.thread), postedAt: resolved.thread.posted_at, replies: resolved.replies.length }
      : null,
    resultsUrl: resolved.resultsMessage ? messageUrl(resolved.resultsMessage) : null,
    resultsAt: resolved.resultsMessage?.posted_at ?? null,
    winners,
    lastSync,
    giftCards,
  };
}
