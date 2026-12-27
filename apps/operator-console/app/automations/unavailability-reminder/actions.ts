"use server";

import { revalidatePath } from "next/cache";
import { operatorEmail } from "@/lib/auth/identity";
import { currentStore } from "@/lib/config/current-store";
import { SLACK_CHAT } from "@/lib/config/stores";
import { parseSlackDestination, type SlackDestination } from "@/lib/automations/slackDestination";
import { asAck, type ActionAck } from "@/lib/actions/types";
import { adpDirectoryRoster, adpUnavailability, getAutomation } from "@/lib/bq/queries";
import { upsertAutomation } from "@/lib/bq/writes";
import { triggerUnavailabilityReminder } from "@/lib/bhaga/recompute";
import { chicagoTodayIso, displayName, parseDays } from "@/lib/automations/teamPulse";
import {
  checkWeeks,
  clampLeadWeeks,
  composeReminder,
  reminderKind,
  REMINDER_AUTOMATION_ID,
  REMINDER_DEFAULT_DAYS,
  REMINDER_DEFAULT_FOLLOWUP,
  REMINDER_DEFAULT_TEMPLATE,
  REMINDER_MAX_LEAD_WEEKS,
  REMINDER_MIN_LEAD_WEEKS,
  unmarkedPeople,
} from "@/lib/automations/unavailabilityReminder";
import { savedAccounts } from "@/lib/slack/accounts";
import { slackUsers } from "@/lib/slack/api";
import { resolveMember } from "@/lib/slack/match";
import { actionDenied } from "@/lib/access/server";

const PATH = "/automations/unavailability-reminder";

export type ReminderConfigInput = {
  enabled: boolean;
  days_of_week: number[];
  hour_local: number;
  minute_local: number;
  lead_weeks: number;
  template: string;
  followup_template: string;
  destination?: SlackDestination;
};

function check(input: ReminderConfigInput): void {
  if (!input.days_of_week.length) throw new Error("Pick at least one day.");
  if (!Number.isInteger(input.hour_local) || input.hour_local < 0 || input.hour_local > 23) {
    throw new Error("Hour must be 0–23.");
  }
  if (!Number.isInteger(input.minute_local) || input.minute_local < 0 || input.minute_local > 59) {
    throw new Error("Minute must be 0–59.");
  }
  if (
    !Number.isInteger(input.lead_weeks) ||
    input.lead_weeks < REMINDER_MIN_LEAD_WEEKS ||
    input.lead_weeks > REMINDER_MAX_LEAD_WEEKS
  ) {
    throw new Error(`Weeks ahead must be ${REMINDER_MIN_LEAD_WEEKS}–${REMINDER_MAX_LEAD_WEEKS}.`);
  }
  if (!input.template.trim() || !input.followup_template.trim()) {
    throw new Error("Both messages need text.");
  }
}

export async function saveReminderConfigAction(input: ReminderConfigInput): Promise<ActionAck> {
  const denied = await actionDenied("saveReminderConfigAction");
  if (denied) return denied;
  return asAck(async () => {
    check(input);
    const store = await currentStore();
    const slack = SLACK_CHAT[store];
    const prev = await getAutomation(store, REMINDER_AUTOMATION_ID);
    await upsertAutomation(
      store,
      REMINDER_AUTOMATION_ID,
      {
        enabled: input.enabled,
        days_of_week: [...input.days_of_week].sort(),
        hour_local: input.hour_local,
        minute_local: input.minute_local,
        timezone: "America/Chicago",
        destination: parseSlackDestination(input.destination ?? prev?.destination),
        channel_id: slack.coverageChannel.id,
        dm_user_id: slack.operatorUserId,
        workspace_id: slack.teamId,
        template: input.template,
        followup_template: input.followup_template,
        lead_weeks: input.lead_weeks,
      },
      await operatorEmail(),
    );
    revalidatePath("/automations");
    revalidatePath(PATH);
  }, "Reminder settings saved.");
}

/** Roster people with a blank week in this Friday's publish horizon, as `@First Last`. */
async function flaggedNames(store: string, todayIso: string, leadWeeks: number): Promise<string[]> {
  const [roster, rows] = await Promise.all([adpDirectoryRoster(store), adpUnavailability(store)]);
  const active = roster.filter((r) => r.employment_status === "Active").map((r) => r.employee);
  const [members, accounts] = await Promise.all([slackUsers().catch(() => []), savedAccounts(store)]);
  return unmarkedPeople(active, rows, checkWeeks(todayIso, leadWeeks)).map(
    (n) => `@${resolveMember(n, members, accounts)?.username ?? displayName(n)}`,
  );
}

/** Compose for a CT date (default today) from the saved config, or `draft` when given. */
async function composeFor(dateIso: string | undefined, draft?: ReminderConfigInput) {
  const store = await currentStore();
  const cfg = await getAutomation(store, REMINDER_AUTOMATION_ID);
  const today = dateIso && /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : chicagoTodayIso();
  const days = draft?.days_of_week ?? (cfg ? parseDays(cfg.days_of_week) : REMINDER_DEFAULT_DAYS);
  const lead = clampLeadWeeks(draft?.lead_weeks ?? cfg?.lead_weeks);
  const template = draft?.template ?? (cfg?.template || REMINDER_DEFAULT_TEMPLATE);
  const followup = draft?.followup_template ?? (cfg?.followup_template || REMINDER_DEFAULT_FOLLOWUP);
  const text = reminderKind(today, days) === "reminder" ? template : followup;
  const flagged = text.includes("{flagged}") ? await flaggedNames(store, today, lead) : [];
  return { store, today, cfg, flagged, ...composeReminder(today, days, template, followup, lead, flagged) };
}

export async function previewReminderAction(
  dateIso: string,
  draft: ReminderConfigInput,
): Promise<ActionAck<{ kind: string; content: string; flagged: string[] }>> {
  const denied = await actionDenied("previewReminderAction");
  if (denied) return denied;
  return asAck(async () => {
    const { kind, content, flagged } = await composeFor(dateIso, draft);
    return { kind, content, flagged };
  }, "Preview ready.");
}

/**
 * Send today's saved message now; it counts as today's send, so the scheduled tick then skips
 * today. Starts the Cloud Run job, which posts through the Palmetto Texas Operator bot to the
 * saved destination.
 */
export async function sendReminderOnceAction(): Promise<ActionAck<{ message_id: string }>> {
  const denied = await actionDenied("sendReminderOnceAction");
  if (denied) return denied;
  return asAck(async () => {
    const { executionName } = await triggerUnavailabilityReminder(await currentStore());
    revalidatePath(PATH);
    return { message_id: executionName };
  }, "Sent.");
}
