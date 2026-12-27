// Pure "Why" panel builder for Monthly recognition (Issue #369): collects the
// nomination replies and auxiliary-channel messages that explain each award.
// Inputs are the BQ copy of Slack chat (chat_messages) + adp_shifts
// aggregates; no IO here.

import { leadName, mentionIds, stripMentions, unrelay, type Award, type MemberMatch } from "./parse";

export const SLACK_WORKSPACE_URL = "https://palmettosuperfoods.slack.com";

export type ChannelRole = "recognition" | "running" | "coverage";

export type ChatRow = {
  channel_id: string;
  message_id: string;
  parent_message_id: string | null;
  user_id: string | null;
  posted_at: string; // ISO timestamp
  content: string | null;
};

export type ShiftAgg = {
  days: number;
  hours: number;
  opening: number;
  closing: number;
  first_date: string | null;
  last_date: string | null;
};

export type WhyItem = {
  source: "nomination" | "running" | "coverage";
  at: string;
  author: string;
  text: string;
  url: string;
};

export type WhyPanel = {
  items: WhyItem[];
  shiftsInMonth: ShiftAgg | null;
  shiftsAfterMonth: ShiftAgg | null;
  flags: string[];
};

export type Winner = {
  award: Award;
  resultName: string;
  match: MemberMatch;
  rosterName: string | null;
  rosterHow: "exact" | "last-name" | "none";
  /** Other names the person goes by (their Store Tasks and payroll first names). */
  aliases?: string[];
};

export function messageUrl(row: Pick<ChatRow, "channel_id" | "message_id" | "parent_message_id">): string {
  const link = `${SLACK_WORKSPACE_URL}/archives/${row.channel_id}/p${row.message_id.replace(".", "")}`;
  return row.parent_message_id ? `${link}?thread_ts=${row.parent_message_id}&cid=${row.channel_id}` : link;
}

const MIN_AUTHORED_CHARS = 40;
const MAX_AUX_ITEMS = 30;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Names that identify the winner in free text (first name + the name used in the results line). */
function nameTokens(w: Winner): string[] {
  const tokens = new Set<string>();
  for (const t of [w.match.first, w.resultName.split(/\s+/)[0], ...(w.aliases ?? [])]) {
    if (t && t.length >= 3) tokens.add(t);
  }
  return [...tokens];
}

/** The same first name, allowing a shortened one ("Alex" for "Alexandra"). */
function sameFirstName(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.length >= 3 && y.length >= 3 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * A nomination that opens with who it is about ("Alex for …") is about that person only, so
 * other names in the reason don't count. Anything else counts when it names the winner.
 */
function nominates(content: string, w: Winner, tokens: string[], names: Record<string, string>): boolean {
  const lead = leadName(content)?.split(" ")[0];
  const known = lead && [...Object.values(names), ...tokens].some((n) => sameFirstName(n.split(" ")[0], lead));
  return known ? tokens.some((t) => sameFirstName(t, lead)) : mentionsWinner(content, w, tokens, names);
}

/** The member a relayed "From <name>:" refers to, when exactly one goes by it. */
function memberNamed(name: string, names: Record<string, string>): string | null {
  const needle = name.toLowerCase();
  for (const fits of [(f: string) => f === needle, (f: string) => sameFirstName(f, needle)]) {
    const hits = Object.keys(names).filter((id) => fits(names[id].toLowerCase().split(" ")[0]));
    if (hits.length) return hits.length === 1 ? hits[0] : null;
  }
  return null;
}

/** Who said it and what: a relayed message belongs to the person it was relayed for. */
function spoken(r: ChatRow, names: Record<string, string>) {
  const { from, text } = unrelay(r.content ?? "");
  const userId = from ? memberNamed(from, names) : r.user_id;
  return { userId, text, relayed: from !== null, author: (userId && names[userId]) || from || "Automation" };
}

function mentionsWinner(content: string, w: Winner, tokens: string[], names: Record<string, string>): boolean {
  if (w.match.userId && mentionIds(content).includes(w.match.userId)) return true;
  const plain = stripMentions(content, names);
  return tokens.some((t) => new RegExp(`\\b${escapeRe(t)}\\b`, "i").test(plain));
}

function cleanText(content: string, names: Record<string, string>): string {
  return stripMentions(content, names)
    .replace(/<!(here|channel)>/g, "@$1")
    .replace(/<(https?:[^>|]+)\|([^>]+)>/g, "$2")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .trim();
}

export function buildWhyPanel(input: {
  winner: Winner;
  nominationReplies: ChatRow[];
  auxMessages: (ChatRow & { role: ChannelRole })[];
  memberNames: Record<string, string>;
  windowStartIso: string;
  windowEndIso: string;
  shiftsInMonth: ShiftAgg | null;
  shiftsAfterMonth: ShiftAgg | null;
  resultsMessageIds: string[];
}): WhyPanel {
  const w = input.winner;
  const tokens = nameTokens(w);
  const names = input.memberNames;
  const items: WhyItem[] = [];

  for (const r of input.nominationReplies) {
    if (input.resultsMessageIds.includes(r.message_id)) continue;
    const { text: content, author, relayed } = spoken(r, names);
    // Only people's words are evidence: a bot post carries no user unless it says who it is "From".
    if ((!r.user_id && !relayed) || !nominates(content, w, tokens, names)) continue;
    items.push({
      source: "nomination",
      at: r.posted_at,
      author,
      text: cleanText(content, names),
      url: messageUrl(r),
    });
  }

  const aux: WhyItem[] = [];
  for (const r of input.auxMessages) {
    if (r.posted_at < input.windowStartIso || r.posted_at > input.windowEndIso) continue;
    if (!r.user_id) continue;
    const { text: content, author, userId } = spoken(r, names);
    const byWinner = Boolean(w.match.userId) && userId === w.match.userId;
    const mentioned = mentionsWinner(content, w, tokens, names);
    if (!mentioned && !(byWinner && cleanText(content, names).length >= MIN_AUTHORED_CHARS)) continue;
    aux.push({
      source: r.role === "coverage" ? "coverage" : "running",
      at: r.posted_at,
      author,
      text: cleanText(content, names),
      url: messageUrl(r),
    });
  }
  aux.sort((a, b) => a.at.localeCompare(b.at));
  items.push(...aux.slice(-MAX_AUX_ITEMS));

  const flags: string[] = [];
  if (w.match.how === "prefix") {
    flags.push(`"${w.resultName}" matched Slack member "${w.match.first} ${w.match.last}" by prefix — confirm`);
  }
  if (w.match.how === "ambiguous") flags.push(`"${w.resultName}" matches more than one Slack member — pick one`);
  if (w.match.how === "none") flags.push(`"${w.resultName}" not found in Slack members — enter name and email`);
  if (w.match.userId && !w.match.email) flags.push("No email on the Slack member — enter one");
  if (w.rosterHow === "last-name") {
    flags.push(`Payroll name "${w.rosterName}" matched by last name only — confirm same person`);
  }
  if (w.rosterHow === "none") flags.push("Not found on the payroll roster");
  const inMonth = input.shiftsInMonth?.days ?? 0;
  const after = input.shiftsAfterMonth;
  if (inMonth === 0 && after && after.days > 0) {
    flags.push(
      `No shifts in the award month — ${after.days} shift day(s) ${after.first_date} to ${after.last_date} fall after it`,
    );
  }
  if (!items.some((i) => i.source === "nomination")) flags.push("No nomination reply names this winner");

  return {
    items,
    shiftsInMonth: input.shiftsInMonth,
    shiftsAfterMonth: input.shiftsAfterMonth,
    flags,
  };
}
