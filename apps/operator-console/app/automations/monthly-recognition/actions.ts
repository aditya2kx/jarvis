"use server";

import { revalidatePath } from "next/cache";
import { operatorEmail } from "@/lib/auth/identity";
import { asAck, type ActionAck } from "@/lib/actions/types";
import { listAutomationPosts } from "@/lib/bq/queries";
import { insertAutomationPost } from "@/lib/bq/writes";
import { currentStore } from "@/lib/config/current-store";
import { FEATURES } from "@/lib/config/features";
import {
  RECOGNITION_GIFT_CARD_STORES,
  SLACK_CHAT,
  STORE_SQUARE_LOCATION,
  storeDisplayName,
  type StoreId,
} from "@/lib/config/stores";
import {
  CHANNEL_UNSET,
  recognitionChannel,
  saveRecognitionChannel,
  recognitionPostChoice,
  saveRecognitionPostChoice,
  type RecognitionChannel,
} from "@/lib/recognition/channel";
import { IN_THREAD, postedPlace } from "@/lib/automations/channels";
import { checkedChannel } from "@/lib/automations/saveChannel";
import { reshapePost, writeBlurb } from "@/lib/recognition/blurbs";
import { assertNoOtherCards, assertRecipients } from "@/lib/recognition/payroll";
import { draftDm, recapDm, type RecapLine, claimsCardsEmailed, giftCardsAllEmailed } from "@/lib/recognition/draft";
import { sendEmail } from "@/lib/recognition/gmail";
import {
  cardKey,
  issuedBeforeSlack,
  issueForRecipient,
  MAX_CARDS,
  type IssueDeps,
  type Recipient,
  type RecipientResult,
} from "@/lib/recognition/issue";
import { isAwardMonth, monthLabel } from "@/lib/recognition/month";
import { isStoreThread, threadTitle } from "@/lib/recognition/parse";
import { activateGiftCard, createGiftCard, getGiftCard } from "@/lib/recognition/square";
import {
  giftCardByKey,
  giftCardsForMonth,
  insertPendingGiftCard,
  members as loadMembers,
  updateGiftCard,
} from "@/lib/recognition/store";
import { syncRecognitionSources, type SyncResult } from "@/lib/recognition/sync";
import { loadRecognitionView, spokenName } from "@/lib/recognition/view";
import { actionDenied } from "@/lib/access/server";
import { postSlack, recognitionChannelChoices, slackMessages } from "@/lib/slack/api";
import { toMrkdwn } from "@/lib/slack/format";

const PAGE = "/automations/monthly-recognition";

function assertMonth(m: string): void {
  if (!isAwardMonth(m)) throw new Error("Invalid award month.");
}

function chicagoToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
}

async function requireChannel(): Promise<RecognitionChannel> {
  const channel = await recognitionChannel();
  if (!channel) throw new Error(CHANNEL_UNSET);
  return channel;
}

/** Drafts and recaps go to the operator's drafts channel, never to the crew. */
function toDrafts(store: StoreId, content: string): Promise<string> {
  return postSlack(SLACK_CHAT[store].draftsChannel.id, toMrkdwn(content));
}

/** Refuse wording that says cards were emailed when the ledger does not show it. */
async function assertGiftCardWording(store: StoreId, awardMonth: string, post: string, recipients: PostRecipient[]): Promise<void> {
  if (!claimsCardsEmailed(post)) return;
  const cards = await giftCardsForMonth(store, awardMonth);
  if (recipients.every(r => cards.some(c => c.recipient_id === r.recipientId)) &&
      giftCardsAllEmailed(cards, recipients.length)) return;
  throw new Error("The message says gift cards were emailed, but they have not all been issued. Change that line first.");
}

function assertGiftCardStore(store: StoreId): void {
  if (!RECOGNITION_GIFT_CARD_STORES.includes(store)) {
    throw new Error(`Gift cards are not set up for ${storeDisplayName(store)} — nothing was done.`);
  }
}

/** Never issue for a month whose cards were recorded before recognition moved to Slack. */
async function assertNotIssuedBefore(store: StoreId, awardMonth: string): Promise<void> {
  if (issuedBeforeSlack(await giftCardsForMonth(store, awardMonth))) {
    throw new Error(`Gift cards for ${monthLabel(awardMonth)} were already recorded — nothing was done.`);
  }
}

export async function saveRecognitionChannelAction(channelId: string): Promise<ActionAck<RecognitionChannel>> {
  const denied = await actionDenied("saveRecognitionChannelAction");
  if (denied) return denied;
  return asAck(async () => {
    const channel = (await recognitionChannelChoices()).find((c) => c.id === channelId);
    if (!channel) throw new Error("Pick the recognition channel the Slack bridge allows, with the bot invited.");
    await saveRecognitionChannel(channel, await operatorEmail());
    revalidatePath(PAGE);
    return channel;
  }, "Recognition channel saved.");
}

/** Remember where this store's team post goes: a channel the bot is in, or its recognition thread. */
export async function saveRecognitionPostChannelAction(choice: string): Promise<ActionAck> {
  const denied = await actionDenied("saveRecognitionPostChannelAction");
  if (denied) return denied;
  return asAck(async () => {
    const store = await currentStore();
    const channel =
      choice === IN_THREAD ? await requireChannel() : await checkedChannel(choice, store, await recognitionPostChoice(store));
    await saveRecognitionPostChoice(store, choice, channel.id, await operatorEmail());
    revalidatePath(PAGE);
  }, "Saved.");
}

/** Open the store's thread for a month in the recognition channel, unless it already has one. */
export async function startRecognitionThreadAction(awardMonth: string): Promise<ActionAck<{ created: boolean }>> {
  const denied = await actionDenied("startRecognitionThreadAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(awardMonth);
    const store = await currentStore();
    const channel = await requireChannel();
    const storeName = storeDisplayName(store);
    let cursor = "";
    let exists = false;
    do {
      const page = await slackMessages(channel.id, { cursor });
      exists = page.messages.some((m) =>
        isStoreThread(m.text, new Date(Number(m.ts) * 1000).toISOString(), storeName, awardMonth),
      );
      cursor = page.next_cursor;
    } while (!exists && cursor);
    if (!exists) {
      await postSlack(
        channel.id,
        `${threadTitle(storeName, awardMonth)}\nReply here with nominations: who, and why.`,
      );
    }
    await syncRecognitionSources(store, channel.id, "console", await operatorEmail());
    revalidatePath(PAGE);
    return { created: !exists };
  }, "Thread ready.");
}

export async function syncRecognitionSourcesAction(
  trigger: "console" | "auto",
): Promise<ActionAck<SyncResult>> {
  const denied = await actionDenied("syncRecognitionSourcesAction");
  if (denied) return denied;
  return asAck(async () => {
    const by = await operatorEmail();
    const channel = await requireChannel();
    const res = await syncRecognitionSources(await currentStore(), channel.id, trigger, by);
    if (!res.ok) throw new Error(`Sync failed: ${res.error}`);
    revalidatePath(PAGE);
    return res;
  }, "Slack synced.");
}

/** Gemini-grounded blurbs for each winner (no side effects). */
export async function previewRecognitionAction(
  awardMonth: string,
): Promise<ActionAck<{ blurbs: Record<string, { text: string; source: "gemini" | "template" }> }>> {
  const denied = await actionDenied("previewRecognitionAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(awardMonth);
    const channel = await requireChannel();
    const view = await loadRecognitionView(await currentStore(), awardMonth, channel.id);
    const entries = await Promise.all(
      view.winners.map(async (w) => [
        w.key,
        await writeBlurb({ first: spokenName(w.resultName), award: w.award, awardMonth, why: w.why }),
      ] as const),
    );
    return { blurbs: Object.fromEntries(entries) };
  }, "Draft written.");
}

/** Posts a short summary to the drafts channel, then the post as its own message to review. */
type PostRecipient = Pick<ApproveRecipient, "key" | "award" | "recipientId">;

export async function sendRecognitionDraftAction(input: {
  recipients: PostRecipient[];
  awardMonth: string;
  post: string;
  giftCardSummary: string[];
}): Promise<ActionAck<{ message_id: string }>> {
  const denied = await actionDenied("sendRecognitionDraftAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(input.awardMonth);
    if (!input.post.trim()) throw new Error("Draft is empty.");
    const channel = await requireChannel();
    const store = await currentStore();
    const { winners } = await loadRecognitionView(store, input.awardMonth, channel.id);
    assertRecipients(winners, input.recipients);
    await assertGiftCardWording(store, input.awardMonth, input.post, input.recipients);
    const by = await operatorEmail();
    await toDrafts(store, draftDm({ ...input, storeName: storeDisplayName(store) }));
    const id = await toDrafts(store, input.post);
    await insertAutomationPost({
      store,
      automation_id: `monthly-recognition-${input.awardMonth}`,
      post_date_ct: chicagoToday(),
      destination: "slack_drafts",
      channel_id: SLACK_CHAT[store].draftsChannel.id,
      message_id: id,
      content: input.post,
      dry_run: false,
      trigger: "draft",
      updated_by: by,
    });
    return { message_id: id };
  }, "Draft sent to the drafts channel.");
}

/** The team post, to the saved channel or as a reply in the store's thread. Once per place, store and month. */
export async function postRecognitionAction(input: {
  /** The saved place the operator confirmed. */
  channel: string;
  recipients: PostRecipient[];
  awardMonth: string;
  post: string;
}): Promise<ActionAck<{ message_id: string }>> {
  const denied = await actionDenied("postRecognitionAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(input.awardMonth);
    if (!input.post.trim()) throw new Error("Draft is empty.");
    const store = await currentStore();
    if (input.channel !== (await recognitionPostChoice(store))) {
      throw new Error("Where to post was changed. Refresh, check the channel and post again.");
    }
    const inThread = input.channel === IN_THREAD;
    const recognition = inThread ? await requireChannel() : await recognitionChannel();
    const channelId = inThread ? recognition!.id : input.channel;
    const automationId = `monthly-recognition-${input.awardMonth}`;
    const sent = await listAutomationPosts(store, automationId);
    if (sent.some((p) => postedPlace(p) === input.channel)) {
      throw new Error(`This month's post is already in ${inThread ? "the thread" : "that channel"}.`);
    }
    const view = await loadRecognitionView(store, input.awardMonth, recognition?.id ?? null);
    if (inThread && !view.thread) throw new Error("Start this month's thread first.");
    assertRecipients(view.winners, input.recipients);
    await assertGiftCardWording(store, input.awardMonth, input.post, input.recipients);
    const id = await postSlack(channelId, toMrkdwn(input.post), inThread ? view.thread!.ts : undefined);
    await insertAutomationPost({
      store,
      automation_id: automationId,
      post_date_ct: chicagoToday(),
      destination: "slack_channel",
      channel_id: channelId,
      message_id: id,
      content: input.post,
      dry_run: false,
      trigger: inThread ? "thread" : "channel",
      updated_by: await operatorEmail(),
    });
    revalidatePath(PAGE);
    return { message_id: id };
  }, "Posted.");
}

/** Gemini rewrite of the whole post per the operator's instruction (no side effects). */
export async function reshapeRecognitionPostAction(input: {
  awardMonth: string;
  post: string;
  instruction: string;
}): Promise<ActionAck<{ post: string }>> {
  const denied = await actionDenied("reshapeRecognitionPostAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(input.awardMonth);
    if (!input.instruction.trim()) throw new Error("Type how you want the message changed.");
    if (input.instruction.length > 1000) throw new Error("Instruction is too long.");
    const channel = await requireChannel();
    const view = await loadRecognitionView(await currentStore(), input.awardMonth, channel.id);
    const post = await reshapePost({
      post: input.post,
      instruction: input.instruction,
      awardMonth: input.awardMonth,
      winners: view.winners.map((w) => ({ first: spokenName(w.resultName), award: w.award, why: w.why })),
    });
    return { post };
  }, "Message reshaped.");
}

/** Record cards the operator already bought and sent by hand, so nothing is issued twice. */
export async function markGiftCardsIssuedAction(input: {
  awardMonth: string;
  recipients: ApproveRecipient[];
}): Promise<ActionAck<{ marked: number }>> {
  const denied = await actionDenied("markGiftCardsIssuedAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(input.awardMonth);
    const store = await currentStore();
    assertGiftCardStore(store);
    const view = await loadRecognitionView(store, input.awardMonth, null);
    assertRecipients(view.winners, input.recipients);
    assertNoOtherCards(view.giftCards, input.recipients);
    await assertNotIssuedBefore(store, input.awardMonth);
    const by = await operatorEmail();
    let marked = 0;
    for (const r of input.recipients) {
      if (!r.recipientId) throw new Error(`Pick the Slack member for ${r.displayName} first.`);
      const cards = Math.max(1, Math.min(MAX_CARDS, Math.trunc(r.cards)));
      for (let i = 1; i <= cards; i++) {
        const key = cardKey({ store, awardMonth: input.awardMonth, recipientId: r.recipientId }, i);
        if (await giftCardByKey(key)) continue;
        await insertPendingGiftCard({
          store,
          award_month: input.awardMonth,
          idempotency_key: key,
          recipient_id: r.recipientId,
          award: r.award,
          recipient_first: r.first.trim(),
          recipient_last: r.last.trim(),
          recipient_email: r.email.trim(),
          card_index: i,
          amount_cents: r.cardCents,
          location_id: STORE_SQUARE_LOCATION[store],
          approved_by: by,
          status: "external",
        });
        marked += 1;
      }
    }
    revalidatePath(PAGE);
    return { marked };
  }, "Marked as already issued.");
}

export type ApproveRecipient = {
  key: string;
  recipientId: string;
  award: "MVP" | "High Five";
  displayName: string;
  first: string;
  last: string;
  email: string;
  cards: number;
  cardCents: number;
};

function issueDeps(): IssueDeps {
  return {
    byKey: giftCardByKey,
    insertPending: insertPendingGiftCard,
    update: updateGiftCard,
    create: createGiftCard,
    activate: activateGiftCard,
    get: getGiftCard,
    sendEmail,
    log: (l) => console.error(l),
  };
}

function toRecap(r: RecipientResult, displayName: string): RecapLine {
  return {
    displayName,
    award: r.recipient.award,
    email: r.recipient.email,
    cards: r.cards.map((c) => ({ last4: c.last4, amountCents: c.amountCents, status: c.status })),
    emailed: r.emailed,
    error: r.error,
  };
}

async function issueAll(
  awardMonth: string,
  recipients: (Omit<Recipient, "store" | "locationId" | "approvedBy" | "awardMonth"> & { displayName: string })[],
  resume: boolean,
): Promise<{ results: RecapLine[]; dmId: string | null }> {
  if (!FEATURES.recognitionGiftCards) {
    throw new Error("Gift cards are off (CONSOLE_RECOGNITION_GIFT_CARDS≠1) — no cards were created.");
  }
  const store = await currentStore();
  assertGiftCardStore(store);
  await assertNotIssuedBefore(store, awardMonth);
  const by = await operatorEmail();
  const results: RecapLine[] = [];
  for (const r of recipients) {
    const res = await issueForRecipient(
      { ...r, store, awardMonth, locationId: STORE_SQUARE_LOCATION[store], approvedBy: by },
      issueDeps(),
      { resume },
    );
    results.push(toRecap(res, r.displayName));
  }
  let dmId: string | null = null;
  try {
    dmId = await toDrafts(store, recapDm({ awardMonth, lines: results, isTest: awardMonth.startsWith("test-") }));
  } catch (e) {
    console.error(`[recognition] BREADCRUMB step=dm month=${awardMonth} err=${e instanceof Error ? e.message : e}`);
  }
  revalidatePath(PAGE);
  return { results, dmId };
}

export async function approveRecognitionAction(input: {
  awardMonth: string;
  recipients: ApproveRecipient[];
  resume?: boolean;
}): Promise<ActionAck<{ results: RecapLine[]; dmId: string | null }>> {
  const denied = await actionDenied("approveRecognitionAction");
  if (denied) return denied;
  return asAck(async () => {
    assertMonth(input.awardMonth);
    if (!input.recipients.length) throw new Error("No recipients.");
    const view = await loadRecognitionView(await currentStore(), input.awardMonth, null);
    assertRecipients(view.winners, input.recipients);
    assertNoOtherCards(view.giftCards, input.recipients);
    const out = await issueAll(input.awardMonth, input.recipients, Boolean(input.resume));
    const failed = out.results.filter((r) => r.error);
    if (failed.length) {
      throw new Error(
        `${failed.length} recipient(s) need attention: ${failed.map((f) => `${f.displayName} — ${f.error}`).join("; ")}`,
      );
    }
    return out;
  }, "Gift cards issued and emailed. Recap sent to the drafts channel.");
}

/** One small real card to the signed-in operator — proves Square + Gmail end to end. */
export async function sendTestGiftCardAction(
  cardCents: number,
): Promise<ActionAck<{ results: RecapLine[]; dmId: string | null }>> {
  const denied = await actionDenied("sendTestGiftCardAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!Number.isInteger(cardCents) || cardCents < 100 || cardCents > 500) {
      throw new Error("Test card must be $1–$5.");
    }
    const email = (await operatorEmail()).trim().toLowerCase();
    const me = (await loadMembers(SLACK_CHAT[await currentStore()].teamId)).find((m) => m.email?.toLowerCase() === email);
    if (!me) throw new Error(`No Slack member with email ${email} — sync first.`);
    const [first, ...rest] = me.username.split(/\s+/);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const out = await issueAll(
      `test-${stamp}`,
      [{ recipientId: me.userId, award: "Test", displayName: me.username, first, last: rest.join(" "), email, cards: 1, cardCents }],
      false,
    );
    if (out.results[0]?.error) throw new Error(out.results[0].error);
    return out;
  }, "Test gift card created and emailed to you.");
}
