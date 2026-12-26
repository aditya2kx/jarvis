import { describe, expect, it } from "vitest";

import type { ChatRow } from "@/lib/recognition/context";
import { awardMonthForPeriod, monthBounds, recentAwardMonths } from "@/lib/recognition/month";
import {
  matchMember,
  matchRoster,
  monthOfThread,
  isStoreThread,
  threadTitle,
  parseResults,
  type Member,
} from "@/lib/recognition/parse";
import { resolveMonth } from "@/lib/recognition/resolve";

// Message formats as Slack returns them; names are synthetic.
const members: Member[] = [
  { userId: "U1", username: "Avery Stone", email: "avery@example.com" },
  { userId: "U2", username: "Brooklyn Reyes", email: "brooklyn@example.com" },
  { userId: "U3", username: "Carmelita Nguyen", email: "carm@example.com" },
  { userId: "U4", username: "Dario Park", email: null },
  { userId: "U5", username: "Dario Lee", email: "dlee@example.com" },
];

describe("monthOfThread", () => {
  it.each([
    ["🧵 September Nominations", "2026-09-07T15:00:00Z", "2026-09"],
    ["🧵to capture nominations for May", "2026-04-17T15:00:00Z", "2026-05"],
    ["🧵 October Recognition. FYI <@U1>", "2026-10-06T15:00:00Z", "2026-10"],
    ["🧵 January Nominations", "2026-12-28T15:00:00Z", "2027-01"],
  ])("%s → %s", (content, at, want) => {
    expect(monthOfThread(content, at)).toBe(want);
  });

  it("belongs to one store: the console's title, or a hand-started thread naming it", () => {
    const at = "2026-12-01T15:00:00Z";
    expect(isStoreThread(threadTitle("Austin", "2026-12"), at, "Austin", "2026-12")).toBe(true);
    expect(isStoreThread(threadTitle("Austin", "2026-12"), at, "Houston", "2026-12")).toBe(false);
    expect(isStoreThread(":thread: Houston December nominations", at, "Houston", "2026-12")).toBe(true);
    expect(isStoreThread("December recognition ideas for Austin?", at, "Austin", "2026-12")).toBe(false);
  });

  it("ignores reminders and chatter", () => {
    expect(
      monthOfThread(
        "Reminder to select Winners for Values of the Month and create new thread to track nominations",
        "2026-09-15T15:00:00Z",
      ),
    ).toBeNull();
    expect(monthOfThread("I am thinking of calling the bigger prize MVP", "2026-04-17T15:00:00Z")).toBeNull();
  });
});

describe("parseResults", () => {
  it("numbered name → award (August format)", () => {
    expect(parseResults("Results:\n1. Avery → MVP\n2. Brooklyn → High Five")).toEqual([
      { award: "MVP", names: ["Avery"], mentionIds: [null] },
      { award: "High Five", names: ["Brooklyn"], mentionIds: [null] },
    ]);
  });

  it("award → names with + (September format)", () => {
    expect(parseResults("MVP → Carm\nHigh Five → Dario + Brooklyn")).toEqual([
      { award: "MVP", names: ["Carm"], mentionIds: [null] },
      { award: "High Five", names: ["Dario", "Brooklyn"], mentionIds: [null, null] },
    ]);
  });

  it("tagged people, two on one line, and typed names keep their own ids", () => {
    expect(parseResults("• *High Five* → <@U2> <@U5>\n• *MVP* -> <@U1> + Carm")).toEqual([
      { award: "High Five", names: ["", ""], mentionIds: ["U2", "U5"] },
      { award: "MVP", names: ["", "Carm"], mentionIds: ["U1", null] },
    ]);
  });

  it("ignores nomination replies", () => {
    expect(parseResults("Monthly Nomination from Brooklyn: Avery had a customer compliment")).toEqual([]);
    expect(parseResults("Carm for offering to close and having tons of referrals")).toEqual([]);
  });
});

describe("matchMember", () => {
  it("mention id wins", () => {
    expect(matchMember("", "U1", members)).toMatchObject({ userId: "U1", name: "Avery Stone", how: "mention" });
  });
  it("unique first name → exact", () => {
    expect(matchMember("Brooklyn", null, members)).toMatchObject({
      userId: "U2",
      first: "Brooklyn",
      last: "Reyes",
      email: "brooklyn@example.com",
      how: "exact",
    });
  });
  it("nickname prefix (Linh → Linhchi)", () => {
    expect(matchMember("Carm", null, members)).toMatchObject({ userId: "U3", how: "prefix" });
  });
  it("duplicate first names are ambiguous", () => {
    expect(matchMember("Dario", null, members)).toMatchObject({ userId: null, how: "ambiguous" });
  });
  it("unknown → none", () => {
    expect(matchMember("Zed", null, members).how).toBe("none");
  });
});

describe("matchRoster", () => {
  const roster = ["Reyes, Brooklyn", "Nguyen, Hillary", "Stone, Avery J"];
  it("exact first+last", () => {
    expect(matchRoster("Avery", "Stone", roster)).toEqual({ canonical: "Stone, Avery J", how: "exact" });
  });
  it("last-name only when payroll uses a different first name", () => {
    expect(matchRoster("Carmelita", "Nguyen", roster)).toEqual({ canonical: "Nguyen, Hillary", how: "last-name" });
  });
  it("none", () => {
    expect(matchRoster("Zed", "Q", roster)).toEqual({ canonical: null, how: "none" });
  });
});

describe("month helpers", () => {
  it("award month is the month before period_end", () => {
    expect(awardMonthForPeriod("2026-10-04")).toBe("2026-09");
    expect(awardMonthForPeriod("2027-01-10")).toBe("2026-12");
  });
  it("bounds + recent list", () => {
    expect(monthBounds("2026-02")).toEqual({ start: "2026-02-01", end: "2026-02-28" });
    expect(recentAwardMonths("2026-01", 3)).toEqual(["2026-01", "2025-12", "2025-11"]);
  });
});

describe("resolveMonth", () => {
  const row = (id: string, at: string, content: string, parent: string | null = null, user = "U9"): ChatRow => ({
    channel_id: "rec",
    message_id: id,
    parent_message_id: parent,
    user_id: user,
    posted_at: at,
    content,
  });
  const rows = [
    row("t9", "2026-09-07T15:00:00Z", "🧵 Austin · September 2026 Recognition", null, ""),
    row("t9r1", "2026-10-02T15:00:00Z", "Dario on picking bunch of closing shifts", "t9"),
    row("t9res", "2026-10-04T15:00:00Z", "MVP → Carm\nHigh Five → Dario + Brooklyn", "t9"),
    row("t9post", "2026-10-05T15:00:00Z", "MVP → Carm", "t9", ""),
    row("h9", "2026-09-07T16:00:00Z", "🧵 Houston · September 2026 Recognition", null, ""),
    row("t10", "2026-10-06T15:00:00Z", "🧵 Austin · October 2026 Recognition", null, ""),
  ];

  it("takes this store's thread and the newest results reply a person wrote", () => {
    const r = resolveMonth({ awardMonth: "2026-09", storeName: "Austin", recognitionRows: rows });
    expect(r.thread?.message_id).toBe("t9");
    expect(r.resultsMessage?.message_id).toBe("t9res");
    expect(r.results[1]).toMatchObject({ award: "High Five", names: ["Dario", "Brooklyn"] });
    expect(resolveMonth({ awardMonth: "2026-09", storeName: "Houston", recognitionRows: rows }).thread?.message_id).toBe("h9");
  });

  it("no results yet → thread only", () => {
    const r = resolveMonth({ awardMonth: "2026-10", storeName: "Austin", recognitionRows: rows });
    expect(r.thread?.message_id).toBe("t10");
    expect(r.results).toEqual([]);
  });
});
