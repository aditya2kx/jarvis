import { createRequire } from "node:module";
import { beforeEach, expect, it, vi } from "vitest";
import { addRecognitionBonus } from "@/lib/bq/writes";
import { loadRecognitionView } from "@/lib/recognition/view";
import { channelPost, claimsCardsEmailed } from "@/lib/recognition/draft";
import { assertNoOtherCards, assertRecipients, payrollMatch } from "@/lib/recognition/payroll";
import { threadTitle } from "@/lib/recognition/parse";
import { storeDisplayName } from "@/lib/config/stores";
import {
  approveRecognitionAction,
  markGiftCardsIssuedAction,
  postRecognitionAction,
  sendRecognitionDraftAction,
} from "@/app/automations/monthly-recognition/actions";

// Run the tag UPDATE and the monthly SELECT against an isolated local ledger.
// CI uses Node 22; the app still targets Node 20 type definitions.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const db = new DatabaseSync(":memory:");
vi.mock("server-only", () => ({}));
vi.mock("@/lib/bq/client", () => ({
  fq: (table: string) => table,
  mutate: async (sql: string, params: Record<string, string>) => {
    const result = db.prepare(sql.split(";")[0].replace("CURRENT_TIMESTAMP()", "CURRENT_TIMESTAMP")).run(params);
    expect(result.changes).toBe(1);
  },
  q: async (sql: string, params: Record<string, string>) => db.prepare(sql).all(params),
}));
vi.mock("@/lib/slack/accounts", () => ({ savedAccounts: async () => [] }));
const sends = vi.hoisted(() => ({ slack: vi.fn(async () => "sent"), pending: vi.fn(), create: vi.fn() }));
const ledger = vi.hoisted(() => ({ cards: [] as Record<string, unknown>[] }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth/identity", () => ({ operatorEmail: async () => "operator@example.com" }));
vi.mock("@/lib/access/server", () => ({ actionDenied: async () => null }));
vi.mock("@/lib/config/current-store", () => ({ currentStore: async () => "palmetto" }));
vi.mock("@/lib/recognition/channel", () => ({ CHANNEL_UNSET: "unset", recognitionChannel: async () => ({ id: "C1", name: "recognition" }) }));
vi.mock("@/lib/slack/api", () => ({ postSlack: sends.slack }));
vi.mock("@/lib/recognition/square", () => ({ createGiftCard: sends.create }));
vi.mock("@/lib/recognition/gmail", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/recognition/sync", () => ({}));
vi.mock("@/lib/recognition/blurbs", () => ({}));
vi.mock("@/lib/bq/queries", async (real) => ({ ...(await real<object>()), listAutomationPosts: async () => [] }));
vi.mock("@/lib/bq/writes", async (real) => ({ ...(await real<object>()), insertAutomationPost: async () => {} }));
const member = { userId: "U1", username: "Avery Stone", email: "avery@example.com" };
vi.mock("@/lib/recognition/store", () => ({
  members: async () => [member],
  giftCardsForMonth: async () => ledger.cards,
  insertPendingGiftCard: sends.pending,
  latestSyncRun: async () => null,
  shiftAggs: async () => ({}),
  chatRows: async (channels: string[]) => {
    const message = { channel_id: "C1", posted_at: "2026-12-20T12:00:00Z", user_id: "U2" };
    return channels[0] !== "C1" ? [] : [
      { ...message, message_id: "1", parent_message_id: null, content: threadTitle(storeDisplayName("palmetto"), "2026-12") },
      { ...message, message_id: "2", parent_message_id: "1", content: "MVP → <@U9>" },
      { ...message, message_id: "3", parent_message_id: "1", content: "<@U1> for helping close the store" },
    ];
  },
}));

const period = "2026-12-28..2027-01-10";
beforeEach(() => {
  ledger.cards = [];
  vi.clearAllMocks();
  db.exec(`DROP TABLE IF EXISTS recognition_bonuses;
    CREATE TABLE recognition_bonuses (store, employee, pay_period, amount_cents, reason, award_type, award_month, updated_by, updated_at);
    INSERT INTO recognition_bonuses VALUES
      ('palmetto','Stone, Avery','${period}',4200,'original',NULL,NULL,NULL,NULL),
      ('other','Wrong store','${period}',100,'','MVP','2026-12',NULL,NULL),
      ('palmetto','Wrong month','${period}',100,'','MVP','2026-11',NULL,NULL),
      ('palmetto','Unrelated','${period}',100,'','Other','2026-12',NULL,NULL);`);
});

it("uses only Austin's tagged December bonuses despite conflicting Slack results", async () => {
  const load = () => loadRecognitionView("palmetto", "2026-12", "C1");
  expect((await load()).winners).toEqual([]);
  for (let i = 0; i < 2; i++) {
    await addRecognitionBonus("palmetto", period, "Stone, Avery", 999, "ignored", "operator", "MVP", "2026-12", true);
  }
  expect(db.prepare("SELECT amount_cents, reason FROM recognition_bonuses WHERE employee='Stone, Avery'").all())
    .toEqual([{ amount_cents: 4200, reason: "original" }]);
  const view = await load();
  expect(view.winners).toHaveLength(1);
  const [winner] = view.winners;
  expect(winner.match.userId).toBe("U1");
  expect(winner.prize.bonusDollars).toBe(42);
  expect(winner.blurb).toContain("helping close");
  expect(() => assertRecipients(view.winners, [{ key: winner.key, award: "MVP", recipientId: "U9" }])).toThrow();
  for (const emailed of [false, true]) {
    const post = channelPost({
      awardMonth: view.awardMonth, payPeriod: view.payPeriod!, today: "2027-01-01",
      giftCardsEmailed: emailed,
      winners: [{ ...winner.match, displayName: winner.resultName, award: winner.award, blurb: winner.blurb }],
    });
    expect(post).toContain("December Recognition");
    expect(post).toContain("next payroll run for Dec 28, 2026–Jan 10, 2027");
    expect(post).toContain("<@U1>");
    expect(post).toContain("inbox");
    expect(post).not.toMatch(/U9|shift lead/);
    expect(claimsCardsEmailed(post)).toBe(emailed);
    if (process.env.RECOGNITION_EVIDENCE === "1") {
      const rows = db.prepare("SELECT employee, amount_cents, reason FROM recognition_bonuses WHERE award_month='2026-12' AND store='palmetto' AND award_type='MVP'").all();
      console.log(JSON.stringify({ rowsAfterTwoTags: rows, conflictingSlackId: "U9", emailed }), post);
    }
  }
});

it("requires review for ambiguous or first-name-only Slack matches", () => {
  expect(payrollMatch("Stone, Avery", [member, { ...member, userId: "U2" }], []).how).toBe("ambiguous");
  expect(payrollMatch("Stone, Avery", [{ ...member, username: "Avery" }], []).userId).toBeNull();
});

it("re-checks payroll winners and recorded cards inside every sending action", async () => {
  await addRecognitionBonus("palmetto", period, "Stone, Avery", 0, "", "operator", "MVP", "2026-12", true);
  const [winner] = (await loadRecognitionView("palmetto", "2026-12", "C1")).winners;
  const good = {
    key: winner.key, award: "MVP" as const, recipientId: "U1", displayName: "Avery Stone",
    first: "Avery", last: "Stone", email: "avery@example.com", cards: 1, cardCents: 2500,
  };
  const base = { awardMonth: "2026-12", post: "Congratulations!", giftCardSummary: [] };
  for (const recipients of [[], [{ ...good, recipientId: "U9" }]]) {
    for (const ack of [
      await sendRecognitionDraftAction({ ...base, recipients }),
      await postRecognitionAction({ ...base, channel: "C0CMU7EC3JQ", recipients }),
      await markGiftCardsIssuedAction({ ...base, recipients }),
      await approveRecognitionAction({ ...base, recipients }),
    ]) expect(ack.ok).toBe(false);
  }
  const claim = { ...base, post: "Your Palmetto gift cards have been emailed to you.", recipients: [good] };
  expect((await sendRecognitionDraftAction(claim)).ok).toBe(false);

  ledger.cards = [{ recipient_id: "UOTHER99", recipient_first: "Blair", recipient_last: "Reed", status: "emailed", square_gift_card_id: "g1" }];
  for (const action of [approveRecognitionAction, markGiftCardsIssuedAction]) {
    expect(JSON.stringify(await action({ ...base, recipients: [good] }))).toContain("already recorded for Blair Reed");
  }
  for (const send of Object.values(sends)) expect(send).not.toHaveBeenCalled();

  ledger.cards = [];
  expect(await sendRecognitionDraftAction({ ...base, recipients: [good] })).toMatchObject({ ok: true });
  expect(sends.slack).toHaveBeenCalledTimes(2);
});

it("blocks a second person's cards but allows a retry or a card that was never created", () => {
  const card = { recipient_id: "U2", recipient_first: "Blair", recipient_last: null, status: "failed" as const, square_gift_card_id: null };
  const to = [{ recipientId: "U1" }];
  expect(() => assertNoOtherCards([card], to)).not.toThrow();
  expect(() => assertNoOtherCards([{ ...card, recipient_id: "U1", status: "emailed" }], to)).not.toThrow();
  expect(() => assertNoOtherCards([{ ...card, square_gift_card_id: "g1" }], to)).toThrow("Blair");
  expect(() => assertNoOtherCards([{ ...card, status: "external" }], to)).toThrow("Blair");
});

it("stops an award month that spans two pay periods", async () => {
  db.exec(`UPDATE recognition_bonuses SET award_type='MVP', award_month='2026-12' WHERE employee='Stone, Avery';
    INSERT INTO recognition_bonuses VALUES ('palmetto','Reed, Blair','2026-12-14..2026-12-27',100,'','High Five','2026-12',NULL,NULL);`);
  await expect(loadRecognitionView("palmetto", "2026-12", "C1")).rejects.toThrow("different pay periods");
});
