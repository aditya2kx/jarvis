"use server";

import { revalidatePath } from "next/cache";
import { actionDenied } from "@/lib/access/server";
import { asAck, type ActionAck } from "@/lib/actions/types";
import { operatorEmail } from "@/lib/auth/identity";
import { DRAFTS_CHANNEL, type DutyOverview, type SlackChannels, type SummarySettings } from "@/lib/automations/dutySummaries";
import { currentStore } from "@/lib/config/current-store";
import { storeTasks } from "@/lib/storeTasks";

const PATH = "/automations/duty-summaries";

export async function saveDutySummariesAction(input: {
  shifts: Record<string, SummarySettings>;
  due: Record<string, string | null>;
}): Promise<ActionAck> {
  const denied = await actionDenied("saveDutySummariesAction");
  if (denied) return denied;
  return asAck(async () => {
    const store = await currentStore();
    await storeTasks("api", `/internal/stores/${store}/duty-summaries`, "PUT", { ...input, by: await operatorEmail() });
    revalidatePath("/automations");
    revalidatePath(PATH);
  }, "Duty summaries saved.");
}

async function compose(date: string, shift: string, channel?: string): Promise<{ text: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Pick a day.");
  const store = await currentStore();
  const day = await storeTasks<DutyOverview>("api", `/internal/stores/${store}/duty-summaries?date=${date}`);
  const summary = day.shifts.find((s) => s.id === shift)?.summary;
  if (!summary) throw new Error("Nobody opened that day's list, so nothing would post.");
  return storeTasks<{ text: string }>("slack", "/internal/summary", "POST", { event: { ...summary, store }, channel });
}

export async function previewDutySummaryAction(date: string, shift: string): Promise<ActionAck<{ text: string }>> {
  const denied = await actionDenied("previewDutySummaryAction");
  if (denied) return denied;
  return asAck(() => compose(date, shift), "Preview ready.");
}

/** Always to the drafts channel, never the crew's. */
export async function testDutySummaryAction(date: string, shift: string): Promise<ActionAck<{ text: string }>> {
  const denied = await actionDenied("testDutySummaryAction");
  if (denied) return denied;
  return asAck(async () => {
    const { channels } = await storeTasks<SlackChannels>("slack", "/internal/channels");
    const drafts = channels.find((c) => c.name === DRAFTS_CHANNEL);
    if (!drafts) throw new Error(`The bot is not in #${DRAFTS_CHANNEL}.`);
    return compose(date, shift, drafts.id);
  }, `Test sent to #${DRAFTS_CHANNEL}.`);
}
