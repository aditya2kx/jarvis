"use server";

import { revalidatePath } from "next/cache";
import { operatorEmail, DEFAULT_STORE } from "@/lib/auth/identity";
import { asAck, type ActionAck } from "@/lib/actions/types";
import {
  getAutomation,
  listPayPeriodsWithPaidStatus,
  reviewBonusLeaderboardForPeriod,
  type ReviewBonusLeaderboardRow,
} from "@/lib/bq/queries";
import {
  insertAutomationPost,
  upsertAutomation,
  type AutomationUpsert,
} from "@/lib/bq/writes";
import { parseSlackDestination, type SlackDestination } from "@/lib/automations/slackDestination";
import { SLACK_CHAT } from "@/lib/config/stores";
import { postSlack, slackUsers } from "@/lib/slack/api";
import { toMrkdwn } from "@/lib/slack/format";
import { savedAccounts } from "@/lib/slack/accounts";
import { mentionFor, resolveMember, type SlackUser } from "@/lib/slack/match";
import {
  AUTOMATION_ID,
  chicagoTodayIso,
  composeMessage,
  DEFAULT_TEMPLATE,
  displayName,
  formatLeaderboard,
  type PayCycleContext,
} from "@/lib/automations/teamPulse";
import { varyMotivationalCopy } from "@/lib/automations/varyCopy";
import { actionDenied } from "@/lib/access/server";

async function payCycleForPeriod(
  periodStart: string,
  rows: ReviewBonusLeaderboardRow[],
): Promise<PayCycleContext> {
  const periods = await listPayPeriodsWithPaidStatus(6);
  const opt = periods.find((p) => p.period_start === periodStart);
  return {
    periodStart,
    periodEnd: opt?.period_end ?? rows[0]?.period_end ?? null,
    isCurrent: Boolean(opt?.is_current),
  };
}

export type TeamPulseConfigInput = {
  enabled: boolean;
  days_of_week: number[];
  hour_local: number;
  minute_local: number;
  timezone: string;
  /** Only `slack_channel` reaches the crew; the channel itself comes from the store profile. */
  destination: SlackDestination;
  template: string;
};

const CHAT = SLACK_CHAT[DEFAULT_STORE];

/** Destination columns: ids always come from the store profile, never from a saved row. */
function delivery(destination: SlackDestination) {
  return {
    destination,
    channel_id: CHAT.runningChannel.id,
    dm_user_id: CHAT.operatorUserId,
    workspace_id: CHAT.teamId,
  };
}

const SEED = {
  enabled: true,
  days_of_week: [1, 3, 6],
  hour_local: 8,
  minute_local: 0,
  timezone: "America/Chicago",
  ...delivery("slack_drafts"),
  template: DEFAULT_TEMPLATE,
};

/** Slack members, or none when Slack can't be read (the post then goes out untagged). */
async function membersOrNone(): Promise<SlackUser[]> {
  try {
    return await slackUsers();
  } catch (e) {
    console.warn(`[team-pulse] Slack members unavailable: ${e instanceof Error ? e.message : e}`);
    return [];
  }
}

export async function saveTeamPulseConfigAction(
  input: TeamPulseConfigInput,
): Promise<ActionAck> {
  const denied = await actionDenied("saveTeamPulseConfigAction");
  if (denied) return denied;
  return asAck(async () => {
    const by = await operatorEmail();
    const cfg: AutomationUpsert = {
      enabled: input.enabled,
      days_of_week: input.days_of_week,
      hour_local: input.hour_local,
      minute_local: input.minute_local,
      timezone: input.timezone || "America/Chicago",
      ...delivery(parseSlackDestination(input.destination)),
      template: input.template,
    };
    await upsertAutomation(DEFAULT_STORE, AUTOMATION_ID, cfg, by);
    revalidatePath("/automations");
    revalidatePath("/automations/team-pulse");
  }, "Team pulse settings saved.");
}

function assertPeriodStart(periodStart: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart)) {
    throw new Error("Invalid pay period.");
  }
}

export async function previewTeamPulseAction(
  periodStart: string,
): Promise<ActionAck<{ content: string; varied: boolean }>> {
  const denied = await actionDenied("previewTeamPulseAction");
  if (denied) return denied;
  return asAck(async () => {
    assertPeriodStart(periodStart);
    const cfg = await getAutomation(DEFAULT_STORE, AUTOMATION_ID);
    const template = cfg?.template || DEFAULT_TEMPLATE;
    const rows = await reviewBonusLeaderboardForPeriod(periodStart);
    const [members, accounts] = await Promise.all([membersOrNone(), savedAccounts(DEFAULT_STORE)]);
    const leaderboard = formatLeaderboard(rows, (employee) => {
      const m = resolveMember(employee, members, accounts);
      return `@${m ? m.username : displayName(employee)}`;
    });
    const cycle = await payCycleForPeriod(periodStart, rows);
    const base = composeMessage(template, leaderboard, cycle);
    const { text, varied } = await varyMotivationalCopy(base, leaderboard);
    return { content: text, varied };
  }, "Preview ready.");
}

export async function postTeamPulseOnceAction(
  periodStart: string,
): Promise<
  ActionAck<{ message_id: string; destination: string; channel_id: string }>
> {
  const denied = await actionDenied("postTeamPulseOnceAction");
  if (denied) return denied;
  return asAck(async () => {
    assertPeriodStart(periodStart);
    const by = await operatorEmail();
    let cfg = await getAutomation(DEFAULT_STORE, AUTOMATION_ID);
    if (!cfg) {
      await upsertAutomation(DEFAULT_STORE, AUTOMATION_ID, SEED, by);
      cfg = await getAutomation(DEFAULT_STORE, AUTOMATION_ID);
    }
    if (!cfg) throw new Error("Failed to load team-pulse config after seed");

    // Manual Post once: no once-per-day cap (operator may re-send / try periods).
    // Scheduled webhook still dedupes via team_pulse.py / hasAutomationPostToday.
    const postDate = chicagoTodayIso();

    const rows = await reviewBonusLeaderboardForPeriod(periodStart);
    if (!rows.some((r) => Number(r.total_bonus) > 0)) {
      console.warn(`[team-pulse] BREADCRUMB skip=empty_leaderboard period=${periodStart}`);
      throw new Error(
        "Nothing posted: there are no review bonuses for this period, so the leaderboard would be empty. New Google reviews are not being collected yet.",
      );
    }
    const [members, accounts] = await Promise.all([membersOrNone(), savedAccounts(DEFAULT_STORE)]);
    const leaderboard = formatLeaderboard(
      rows,
      members.length || accounts.length ? (e) => mentionFor(e, members, accounts) : undefined,
    );
    const cycle = await payCycleForPeriod(periodStart, rows);
    const base = composeMessage(
      cfg.template || DEFAULT_TEMPLATE,
      leaderboard,
      cycle,
    );
    const { text: content } = await varyMotivationalCopy(base, leaderboard);
    const dest = parseSlackDestination(cfg.destination);
    const channelId =
      dest === "slack_channel"
        ? CHAT.runningChannel.id
        : dest === "slack_dm"
          ? CHAT.operatorUserId
          : CHAT.draftsChannel.id;

    const messageId = await postSlack(channelId, toMrkdwn(content));
    await insertAutomationPost({
      store: DEFAULT_STORE,
      automation_id: AUTOMATION_ID,
      post_date_ct: postDate,
      destination: dest,
      channel_id: channelId,
      message_id: messageId,
      content,
      dry_run: false,
      trigger: "once",
      updated_by: by,
    });
    revalidatePath("/automations/team-pulse");
    return {
      message_id: messageId,
      destination: dest,
      channel_id: channelId,
    };
  }, "Posted once.");
}
