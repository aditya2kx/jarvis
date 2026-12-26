// Pure parsing for the Monthly recognition automation (Issue #369): nomination
// thread titles, results lines, and winner → Slack member / payroll roster
// matching on Slack message text. No IO.

import { DEFAULT_STORE_ID, STORE_DISPLAY } from "@/lib/config/stores";
import { nameParts, type SavedAccount } from "@/lib/slack/match";

export type Award = "MVP" | "High Five";

/** `mentionIds[i]` belongs to `names[i]`; a tagged person has an empty name. */
export type ResultLine = { award: Award; names: string[]; mentionIds: (string | null)[] };

export type Member = { userId: string; username: string; email: string | null };

export type MatchHow = "saved" | "mention" | "exact" | "prefix" | "ambiguous" | "none";

export type MemberMatch = {
  name: string;
  userId: string | null;
  first: string;
  last: string;
  email: string | null;
  how: MatchHow;
};

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;

/** Replace Slack mentions with `@Name` (names by user id). */
export function stripMentions(content: string, names: Record<string, string> = {}): string {
  return content.replace(MENTION_RE, (_, id: string, label?: string) => `@${names[id] ?? label ?? id}`);
}

/** Mentioned user ids in order of appearance. */
export function mentionIds(content: string): string[] {
  return [...content.matchAll(MENTION_RE)].map((m) => m[1]);
}

/** The title the console gives a store's thread for a month. */
export function threadTitle(storeName: string, awardMonth: string): string {
  const [year, month] = awardMonth.split("-").map(Number);
  const name = MONTHS[month - 1];
  return `🧵 ${storeName} · ${name[0].toUpperCase()}${name.slice(1)} ${year} Recognition`;
}

/**
 * A message relayed into Slack by someone else ends with "*Sent using* <app>" and may open with
 * "From <name>:". `from` is that name (the nominator), `text` what they said.
 */
export function unrelay(content: string): { from: string | null; text: string } {
  const body = content.replace(/\s*\*Sent using\*[\s\S]*$/i, "").trim();
  const m = body.match(/^From\s+([^:\n]{2,40}):\s*/i);
  return m ? { from: m[1].trim(), text: body.slice(m[0].length).trim() } : { from: null, text: body };
}

/** "Alex for …" / "Alex: …" → "Alex", the person a nomination is about. Null for free-form text. */
export function leadName(text: string): string | null {
  return text.match(/^@?(\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+)?)(?=\s*:|\s+for\b)/u)?.[1] ?? null;
}

/**
 * True when `content` opens `storeName`'s thread for `awardMonth` (console-started or by hand).
 * A nomination thread that names no store is the default store's.
 */
export function isStoreThread(content: string, postedAtIso: string, storeName: string, awardMonth: string): boolean {
  const head = unrelay(content).text.split("\n")[0];
  const named = Object.values(STORE_DISPLAY).filter((s) => head.toLowerCase().includes(s.toLowerCase()));
  const mine = named.length ? named.includes(storeName) : storeName === STORE_DISPLAY[DEFAULT_STORE_ID];
  return mine && monthOfThread(head, postedAtIso) === awardMonth;
}

/**
 * 'YYYY-MM' for a nomination thread top-level ("🧵 September Nominations",
 * "🧵to capture nominations for May", "🧵 October Recognition"), else null.
 * Year comes from the post date; a month name more than 6 months before the
 * post month belongs to the next year (a thread opened in December for January).
 */
export function monthOfThread(content: string, postedAtIso: string): string | null {
  const text = content.toLowerCase().replace(/:thread:/g, "🧵");
  if (!/nominat|recognition/.test(text)) return null;
  if (!text.includes("🧵") && !/nominations? for|nominations\b/.test(text)) return null;
  const idx = MONTHS.findIndex((m) => new RegExp(`\\b${m}\\b`).test(text));
  if (idx < 0) return null;
  const posted = new Date(postedAtIso);
  let year = posted.getUTCFullYear();
  if (idx < posted.getUTCMonth() - 6) year += 1;
  if (idx > posted.getUTCMonth() + 6) year -= 1;
  return `${year}-${String(idx + 1).padStart(2, "0")}`;
}

function awardOf(token: string): Award | null {
  const t = token.toLowerCase().replace(/[^a-z ]/g, "").trim();
  if (t === "mvp") return "MVP";
  if (t === "high five" || t === "highfive") return "High Five";
  return null;
}

function splitNames(raw: string): string[] {
  return raw
    .split(/\s*(?:\+|,|&|\band\b)\s*/i)
    .map((s) => s.replace(/^@/, "").replace(/[.!]+$/, "").trim())
    .filter(Boolean);
}

/**
 * Parse a results message. Accepts both directions:
 *   "1. Jacob → MVP" / "2. Dolce → High Five"
 *   "MVP → <@U…>" / "High Five → Kenya + Dolce"
 * A tagged person carries their user id; a typed name has none. Returns [] when the
 * message is not a results line.
 */
export function parseResults(content: string): ResultLine[] {
  const out = new Map<Award, ResultLine>();
  for (const rawLine of unrelay(content).text.split(/\n/)) {
    // Each mention becomes its own placeholder name, so "<@A> <@B>" is two people.
    const marked = rawLine.replace(MENTION_RE, (_, id: string) => `,\u0001${id},`);
    const line = marked.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim();
    const parts = line.split(/\s*(?:→|->|—|:)\s*/);
    if (parts.length < 2) continue;
    let award = awardOf(parts[0]);
    let namesRaw = parts.slice(1).join(" ");
    if (!award) {
      award = awardOf(parts[parts.length - 1]);
      namesRaw = parts.slice(0, -1).join(" ");
    }
    if (!award) continue;
    const names = splitNames(namesRaw.replace(/[*_]/g, ""));
    if (!names.length) continue;
    const prev = out.get(award) ?? { award, names: [], mentionIds: [] };
    for (const name of names) {
      const tagged = name.startsWith("\u0001");
      prev.names.push(tagged ? "" : name);
      prev.mentionIds.push(tagged ? name.slice(1) : null);
    }
    out.set(award, prev);
  }
  return [...out.values()];
}

function splitUsername(username: string): { first: string; last: string } {
  const parts = username.trim().split(/\s+/);
  if (parts.length <= 1) return { first: parts[0] ?? "", last: "" };
  return { first: parts[0], last: parts.slice(1).join(" ") };
}

/** Resolve a results-line name to a Slack member. */
export function matchMember(
  name: string,
  mentionId: string | null,
  members: Member[],
): MemberMatch {
  const fromMember = (m: Member, how: MatchHow): MemberMatch => ({
    name,
    userId: m.userId,
    ...splitUsername(m.username),
    email: m.email,
    how,
  });
  if (mentionId) {
    const m = members.find((x) => x.userId === mentionId);
    if (m) return { ...fromMember(m, "mention"), name: name || m.username };
  }
  const needle = name.trim().toLowerCase();
  const full = members.filter((m) => m.username.trim().toLowerCase() === needle);
  if (full.length === 1) return fromMember(full[0], "exact");
  const firsts = members.filter(
    (m) => splitUsername(m.username).first.toLowerCase() === needle,
  );
  if (firsts.length === 1) return fromMember(firsts[0], "exact");
  if (firsts.length > 1) {
    return { name, userId: null, first: name, last: "", email: null, how: "ambiguous" };
  }
  const prefix = members.filter((m) =>
    splitUsername(m.username).first.toLowerCase().startsWith(needle),
  );
  if (prefix.length === 1) return fromMember(prefix[0], "prefix");
  if (prefix.length > 1) {
    return { name, userId: null, first: name, last: "", email: null, how: "ambiguous" };
  }
  return { name, userId: null, first: name, last: "", email: null, how: "none" };
}

/**
 * Like `matchMember`, but a person's saved Slack account (Store Tasks) wins over name matching.
 * A typed name counts when exactly one saved person goes by it.
 */
export function matchPerson(
  name: string,
  mentionId: string | null,
  members: Member[],
  accounts: SavedAccount[],
): MemberMatch {
  const needle = name.trim().toLowerCase();
  if (!mentionId && needle) {
    const calledBy = (a: SavedAccount) =>
      [a.name, a.adp_name].filter(Boolean).map((n) => nameParts(n));
    for (const fits of [
      (first: string, last: string) => first === needle || `${first} ${last}` === needle,
      (first: string) => needle.length >= 3 && first.startsWith(needle),
    ]) {
      const ids = new Set(accounts.filter((a) => calledBy(a).some(([f, l]) => fits(f, l))).map((a) => a.slack_id));
      if (ids.size > 1) break;
      const m = members.find((x) => ids.has(x.userId));
      if (m) return { name, userId: m.userId, ...splitUsername(m.username), email: m.email, how: "saved" };
    }
  }
  return matchMember(name, mentionId, members);
}

/** The payroll name Store Tasks links to a Slack account, when it is on the roster. */
export function savedRosterName(userId: string | null, accounts: SavedAccount[], roster: string[]): string | null {
  const key = (n: string) => n.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 1).sort().join(" ");
  const adp = accounts.find((a) => a.slack_id === userId && a.adp_name)?.adp_name;
  return (userId && adp && roster.find((r) => key(r) === key(adp))) || null;
}

/**
 * Map a Slack first/last name to a payroll canonical name ("Last, First M").
 * "last-name" = only the last name matched (e.g. Slack "Alexandra Doe" vs
 * payroll "Huynh, Hillary") — shown so the operator can confirm.
 */
export function matchRoster(
  first: string,
  last: string,
  roster: string[],
): { canonical: string | null; how: "exact" | "last-name" | "none" } {
  const f = first.trim().toLowerCase();
  const l = last.trim().toLowerCase();
  if (!f) return { canonical: null, how: "none" };
  const parsed = roster.map((c) => {
    const [lastPart, firstPart = ""] = c.split(",").map((s) => s.trim().toLowerCase());
    return { c, last: lastPart, first: firstPart.split(/\s+/)[0] ?? "" };
  });
  const exact = parsed.filter((p) => p.first === f && (!l || p.last === l));
  if (exact.length === 1) return { canonical: exact[0].c, how: "exact" };
  if (l) {
    const byLast = parsed.filter((p) => p.last === l);
    if (byLast.length === 1) return { canonical: byLast[0].c, how: "last-name" };
  }
  return { canonical: null, how: "none" };
}
