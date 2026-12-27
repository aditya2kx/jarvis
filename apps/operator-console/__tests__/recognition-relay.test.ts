import { describe, expect, it } from "vitest";
import { buildWhyPanel, type ChatRow } from "@/lib/recognition/context";
import { claimsCardsEmailed, giftCardsAllEmailed } from "@/lib/recognition/draft";
import { isStoreThread, leadName, matchPerson, parseResults, savedRosterName, unrelay } from "@/lib/recognition/parse";
import { mentionFor, type SavedAccount } from "@/lib/slack/match";

const AT = "2026-12-20T15:00:00Z";
const RELAY = " *Sent using* Grok Build";

describe("nomination threads opened by hand", () => {
  it("gives a title that names no store to Austin only", () => {
    const title = `:thread: December Nominations${RELAY}`;
    expect(isStoreThread(title, AT, "Austin", "2026-12")).toBe(true);
    expect(isStoreThread(title, AT, "Houston", "2026-12")).toBe(false);
  });
  it("gives a Houston title to Houston only", () => {
    const title = `:thread: Houston – December Nominations${RELAY}`;
    expect(isStoreThread(title, AT, "Houston", "2026-12")).toBe(true);
    expect(isStoreThread(title, AT, "Austin", "2026-12")).toBe(false);
  });
});

describe("relayed messages", () => {
  it("splits off the nominator and drops the trailer", () => {
    expect(unrelay(`From Morgan: Alex for closing alone${RELAY}`)).toEqual({ from: "Morgan", text: "Alex for closing alone" });
    expect(leadName("Alex for closing after Jo called out")).toBe("Alex");
    expect(leadName("Riley: helped many times")).toBe("Riley");
    expect(leadName("This is the Austin December thread.")).toBeNull();
    expect(parseResults(`MVP → Alex${RELAY}`)[0].names).toEqual(["Alex"]);
  });

  const reply = (id: string, content: string): ChatRow => ({
    channel_id: "C1",
    message_id: id,
    parent_message_id: "1.0",
    user_id: "UOP",
    posted_at: AT,
    content,
  });
  const names = { UOP: "Sam Owner", UMO: "Morgan Lee", UAL: "Alexandra Stone", UJO: "Jo Park" };
  const why = (userId: string, first: string, resultName: string) =>
    buildWhyPanel({
      winner: {
        award: "MVP",
        resultName,
        match: { name: resultName, userId, first, last: "", email: null, how: "saved" },
        rosterName: null,
        rosterHow: "exact",
      },
      nominationReplies: [reply("1.1", `From Morgan: Alex for taking Jo's shift${RELAY}`)],
      auxMessages: [],
      memberNames: names,
      windowStartIso: AT,
      windowEndIso: AT,
      shiftsInMonth: null,
      shiftsAfterMonth: null,
      resultsMessageIds: [],
    }).items;

  it("credits the person named first, not others in the reason, and the relayed nominator", () => {
    expect(why("UAL", "Alexandra", "Alex")).toMatchObject([{ author: "Morgan Lee", text: "Alex for taking Jo's shift" }]);
    expect(why("UJO", "Jo", "Jo")).toEqual([]);
    expect(why("UMO", "Morgan", "Morgan")).toEqual([]);
  });
});

describe("saved Slack accounts", () => {
  const members = [
    { userId: "U9", username: "Kit Kat", email: null },
    { userId: "U2", username: "Katherine Moss", email: null },
  ];
  const accounts: SavedAccount[] = [{ name: "Katya Vale", adp_name: "Vale, Katherine", slack_id: "U9" }];

  it("beats a name match for typed names and payroll names", () => {
    expect(matchPerson("Katherine", null, members, accounts)).toMatchObject({ userId: "U9", how: "saved" });
    expect(savedRosterName("U9", accounts, ["Vale, Katherine"])).toBe("Vale, Katherine");
    const slack = members.map((m) => ({ id: m.userId, username: m.username }));
    expect(mentionFor("Vale, Katherine", slack, accounts)).toBe("<@U9>");
    expect(mentionFor("Moss, Katherine", slack, accounts)).toBe("<@U2>");
  });
  it("falls back to name matching for people without one", () => {
    expect(matchPerson("Katherine", null, members, [])).toMatchObject({ userId: "U2", how: "exact" });
  });
});

describe("gift-card wording", () => {
  const card = (recipient_id: string, status: string) => ({ recipient_id, status });
  it("is allowed only when every winner was emailed", () => {
    expect(giftCardsAllEmailed([], 2)).toBe(false);
    expect(giftCardsAllEmailed([card("a", "emailed")], 2)).toBe(false);
    expect(giftCardsAllEmailed([card("a", "emailed"), card("b", "external")], 2)).toBe(false);
    expect(giftCardsAllEmailed([card("a", "emailed"), card("b", "emailed")], 2)).toBe(true);
  });
  it("recognises the claim", () => {
    expect(claimsCardsEmailed("your Palmetto gift cards have been emailed to you")).toBe(true);
    expect(claimsCardsEmailed("We emailed your gift cards!")).toBe(true);
    expect(claimsCardsEmailed("reach out to your shift lead to collect your gift cards")).toBe(false);
  });
});

describe("nomination replies posted by the bot", () => {
  const match = { name: "Alex", userId: null, first: "Alex", last: "", email: null, how: "none" as const };
  const reply = (message_id: string, content: string) => ({
    channel_id: "C0FAKE", message_id, parent_message_id: "1.0", user_id: null, posted_at: "2026-11-15T00:00:00Z", content,
  });

  it("counts the ones that say who they are from, and no other bot post", () => {
    const panel = buildWhyPanel({
      winner: { award: "MVP", resultName: "Alex", match, rosterName: null, rosterHow: "none" },
      nominationReplies: [reply("2.0", "From Sam: Alex for covering a sick day"), reply("3.0", "Alex, your card is on the way")],
      auxMessages: [], memberNames: {}, windowStartIso: "2026-11-01T00:00:00Z", windowEndIso: "2026-12-01T00:00:00Z",
      shiftsInMonth: null, shiftsAfterMonth: null, resultsMessageIds: [],
    });
    expect(panel.items.map((i) => [i.author, i.text])).toEqual([["Sam", "Alex for covering a sick day"]]);
  });
});
