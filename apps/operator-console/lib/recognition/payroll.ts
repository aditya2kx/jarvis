import { displayName, nameParts, type SavedAccount } from "@/lib/slack/match";
import type { Award, Member, MemberMatch } from "./parse";

export type PayrollAward = {
  employee: string;
  pay_period: string;
  award_type: Award;
  amount_cents: number;
};

export function payrollMatch(employee: string, members: Member[], accounts: SavedAccount[]): MemberMatch {
  const name = displayName(employee);
  const [first, ...rest] = name.split(/\s+/);
  const same = (s: string) => s.trim().toLowerCase() === employee.trim().toLowerCase();
  const links = new Set(accounts.filter(a => same(a.adp_name)).map(a => a.slack_id));
  const [given, family] = nameParts(employee);
  const candidates = members.filter(m => {
    if (links.size) return links.has(m.userId);
    const [f, l] = nameParts(m.username);
    return family && f === given && l === family;
  });
  const member = candidates.length === 1 && links.size <= 1 ? candidates[0] : null;
  const conflict = member && accounts.some(a => a.slack_id === member.userId && a.adp_name && !same(a.adp_name));
  if (!member || conflict) {
    return { name, first, last: rest.join(" "), userId: null, email: null,
      how: candidates.length || links.size > 1 ? "ambiguous" : "none" };
  }
  return { name, first, last: rest.join(" "), userId: member.userId, email: member.email,
    how: links.size ? "saved" : "exact" };
}

export function periodLabel(period: string) {
  return period.split("..").map(day => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
  })).join("–");
}

export function assertRecipients(
  winners: { key: string; award: Award; match: MemberMatch }[],
  recipients: { key: string; award: Award; recipientId: string }[],
) {
  if (!winners.length || recipients.length !== winners.length ||
      new Set(recipients.map(r => r.recipientId)).size !== winners.length ||
      winners.some(w => !recipients.some(r => r.key === w.key && r.award === w.award &&
        r.recipientId && (!w.match.userId || w.match.userId === r.recipientId)))) {
    throw new Error("Check each payroll winner’s Slack account and refresh before continuing.");
  }
}
