import "server-only";

import { SLACK_CHAT, storeDisplayName, type StoreId } from "@/lib/config/stores";
import { buildWhyPanel, messageUrl, type ChatRow, type WhyPanel } from "@/lib/recognition/context";
import { DEFAULT_PRIZES, fallbackBlurb, type Prize } from "@/lib/recognition/draft";
import { monthBounds, monthLabel } from "@/lib/recognition/month";
import { monthlyAwards } from "@/lib/bq/queries";
import { payrollMatch } from "./payroll";
import type { Award, MemberMatch } from "@/lib/recognition/parse";
import { resolveMonth } from "@/lib/recognition/resolve";
import {
  chatRows,
  giftCardsForMonth,
  latestSyncRun,
  members as loadMembers,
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
  today: string;
  awardMonth: string;
  label: string;
  thread: { ts: string; url: string; postedAt: string; replies: number } | null;
  payPeriod: string | null;
  winners: WinnerView[];
  lastSync: SyncRun | null;
  giftCards: GiftCardRow[];
};

/** The name the team uses in copy — the first name on the payroll record. */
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
  const monthStartMs = Date.parse(`${start}T05:00:00Z`);
  const monthEndMs = Date.parse(`${end}T05:00:00Z`) + DAY_MS;
  const nowIso = new Date().toISOString();

  const [recRows, auxRows, memberList, bonuses, lastSync, giftCards, accounts] = await Promise.all([
    recognitionChannelId ? chatRows([recognitionChannelId], new Date(monthStartMs - 75 * DAY_MS).toISOString(), nowIso) : [],
    chatRows(
      [chat.runningChannel.id, chat.coverageChannel.id],
      new Date(monthStartMs).toISOString(),
      new Date(monthEndMs + 21 * DAY_MS).toISOString(),
    ),
    loadMembers(chat.teamId),
    monthlyAwards(store, awardMonth),
    latestSyncRun(store),
    giftCardsForMonth(store, awardMonth),
    savedAccounts(store),
  ]);

  const resolved = resolveMonth({ awardMonth, storeName: storeDisplayName(store), recognitionRows: recRows });

  const periods = new Set(bonuses.map(b => b.pay_period));
  if (periods.size > 1 || new Set(bonuses.map(b => b.employee)).size !== bonuses.length) {
    throw new Error("Duplicate winners or different pay periods for this award month. Review the tagged bonuses in Payroll before announcing.");
  }
  const windowEndMs = monthEndMs + 7 * DAY_MS;
  const afterStart = isoDay(monthEndMs + DAY_MS / 2);
  const afterEnd = isoDay(windowEndMs);
  const [inMonth, afterMonth] = await Promise.all([
    shiftAggs(start, end),
    shiftAggs(afterStart, afterEnd),
  ]);

  const memberNames = Object.fromEntries(memberList.map((m) => [m.userId, m.username]));
  const auxWithRole = auxRows.map((r: ChatRow) => ({
    ...r,
    role: r.channel_id === chat.coverageChannel.id ? ("coverage" as const) : ("running" as const),
  }));

  const winners: WinnerView[] = [];
  for (const bonus of bonuses) {
    const match = payrollMatch(bonus.employee, memberList, accounts);
    const name = match.name;
    const aliases = accounts.filter(a => a.slack_id === match.userId).map(a => nameParts(a.name)[0]);
    const winner = { award: bonus.award_type, resultName: name, match, rosterName: bonus.employee, rosterHow: "exact" as const, aliases };
    const why = buildWhyPanel({
      winner,
      nominationReplies: resolved.replies,
      auxMessages: auxWithRole,
      memberNames,
      windowStartIso: new Date(monthStartMs).toISOString(),
      windowEndIso: new Date(windowEndMs).toISOString(),
      shiftsInMonth: inMonth[bonus.employee] ?? null,
      shiftsAfterMonth: afterMonth[bonus.employee] ?? null,
      resultsMessageIds: resolved.resultsMessage ? [resolved.resultsMessage.message_id] : [],
    });
    winners.push({
      key: `${bonus.pay_period}:${bonus.award_type}:${bonus.employee}:${bonus.amount_cents}`,
      ...winner,
      why,
      prize: { ...DEFAULT_PRIZES[bonus.award_type], bonusDollars: bonus.amount_cents / 100 },
      blurb: fallbackBlurb(
        spokenName(name),
        why.items.filter((x) => x.source === "nomination").map((x) => x.text),
      ),
    });
  }

  return {
    awardMonth,
    today: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date()),
    label: monthLabel(awardMonth),
    thread: resolved.thread
      ? { ts: resolved.thread.message_id, url: messageUrl(resolved.thread), postedAt: resolved.thread.posted_at, replies: resolved.replies.length }
      : null,
    payPeriod: bonuses[0]?.pay_period ?? null,
    winners,
    lastSync,
    giftCards,
  };
}
