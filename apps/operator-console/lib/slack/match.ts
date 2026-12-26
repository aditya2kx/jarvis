/** Who on Slack a payroll name is, for @mentions — mirrors skills/slack_chat/match.py. */

export type SlackUser = { id: string; username: string; email?: string | null };

/** ["first", "last"] from payroll "Last, First M" (or "First Last"). */
export function nameParts(canonical: string): [string, string] {
  const raw = canonical.trim().toLowerCase();
  const comma = raw.indexOf(",");
  if (comma >= 0) {
    return [raw.slice(comma + 1).trim().split(/\s+/)[0] ?? "", raw.slice(0, comma).trim()];
  }
  const parts = raw.split(/\s+/).filter(Boolean);
  return [parts[0] ?? "", parts.length > 1 ? parts[parts.length - 1] : ""];
}

export function displayName(canonical: string): string {
  const raw = canonical.trim();
  const comma = raw.indexOf(", ");
  return comma >= 0 ? `${raw.slice(comma + 2).trim()} ${raw.slice(0, comma).trim()}`.trim() : raw;
}

/**
 * The one member for a payroll name: full name, then first+last words, a unique first name,
 * then a unique last name (nickname in Slack). Null when nobody or more than one fits.
 */
export function matchMember<M extends SlackUser>(canonical: string, members: M[]): M | null {
  const [first, last] = nameParts(canonical);
  if (!first) return null;
  const words = members.map((m) => ({ m, w: m.username.toLowerCase().split(/\s+/).filter(Boolean) }));
  const tests: ((w: string[]) => boolean)[] = [
    (w) => (last ? w.length === 2 && w[0] === first && w[1] === last : w.length === 1 && w[0] === first),
    (w) => w.includes(first) && (!last || w.includes(last)),
    (w) => w[0] === first,
  ];
  for (const test of tests) {
    const hits = words.filter(({ w }) => test(w));
    if (hits.length === 1) return hits[0].m;
    if (hits.length > 1) return null;
  }
  const plain = (s: string) => s.replace(/[^a-z]/g, "");
  const want = plain(last);
  const hits = words.filter(({ w }) => want && w.length && plain(w[w.length - 1]) === want);
  return hits.length === 1 ? hits[0].m : null;
}

/** A person's saved Slack account in Store Tasks (the 1:1 link of Issue #648). */
export type SavedAccount = { name: string; adp_name: string; slack_id: string };

const tokens = (name: string) => [...new Set(name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 1))].sort().join(" ");

/** The saved Slack id for a payroll name: by ADP name, else by the person's own name. */
export function savedAccount(canonical: string, accounts: SavedAccount[]): string | null {
  const want = tokens(canonical);
  const [first, last] = nameParts(canonical);
  const hit =
    accounts.find((a) => want && tokens(a.adp_name) === want) ??
    accounts.find((a) => {
      const [f, l] = nameParts(a.name);
      return Boolean(last) && f === first && l === last;
    });
  return hit?.slack_id ?? null;
}

/**
 * The saved account first; a name match only for people without one, and never onto an
 * account saved for somebody else.
 */
export function resolveMember(canonical: string, members: SlackUser[], accounts: SavedAccount[] = []): SlackUser | null {
  const id = savedAccount(canonical, accounts);
  if (id) return members.find((m) => m.id === id) ?? { id, username: displayName(canonical) };
  const taken = new Set(accounts.map((a) => a.slack_id));
  return matchMember(canonical, members.filter((m) => !taken.has(m.id)));
}

/** `<@id>`, or plain `@First Last` when there is no saved account and no single name match. */
export function mentionFor(canonical: string, members: SlackUser[], accounts: SavedAccount[] = []): string {
  const m = resolveMember(canonical, members, accounts);
  return m ? `<@${m.id}>` : `@${displayName(canonical)}`;
}
