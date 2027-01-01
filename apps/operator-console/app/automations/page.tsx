import Link from "next/link";
import { PageHeader } from "@/components/shell/PageHeader";
import { ManageAccess } from "@/components/access/ManageAccess";
import { pageDenied, sectionAccess } from "@/components/access/guards";
import { Badge } from "@/components/ui/badge";
import { OK_BADGE_CLASS } from "@/lib/run-status";
import { formatDateTime } from "@/lib/format";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getAutomation, listAutomationPosts } from "@/lib/bq/queries";
import { currentStore } from "@/lib/config/current-store";
import { DEFAULT_STORE_ID, SLACK_CHAT, storeDisplayName } from "@/lib/config/stores";
import { choiceLabel, savedChoice, type Channel } from "@/lib/automations/channels";
import { slackChannels } from "@/lib/slack/api";
import {
  AUTOMATION_ID,
  cadenceSummary,
  parseDays,
} from "@/lib/automations/teamPulse";
import {
  REMINDER_AUTOMATION_ID,
  REMINDER_DEFAULT_DAYS,
  REMINDER_DEFAULT_HOUR,
} from "@/lib/automations/unavailabilityReminder";

export const dynamic = "force-dynamic";

export default async function AutomationsPage() {
  const denied = await pageDenied("automations");
  if (denied) return denied;
  const can = await sectionAccess("automations");
  const store = await currentStore();
  const slack = SLACK_CHAT[store];
  let error: string | undefined;
  let cfg = null;
  let lastPost: string | null = null;
  let reminder = null;
  let reminderLast: string | null = null;
  try {
    cfg = await getAutomation(store, AUTOMATION_ID);
    const posts = await listAutomationPosts(store, AUTOMATION_ID, 1);
    lastPost = posts[0]?.posted_at ?? null;
    reminder = await getAutomation(store, REMINDER_AUTOMATION_ID);
    const sent = await listAutomationPosts(store, REMINDER_AUTOMATION_ID, 1);
    reminderLast = sent[0]?.posted_at ?? null;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const reminderOn =
    !reminder || reminder.enabled === true || (reminder.enabled as unknown) === "true";
  const reminderCadence = cadenceSummary(
    reminder ? parseDays(reminder.days_of_week) : REMINDER_DEFAULT_DAYS,
    reminder?.hour_local ?? REMINDER_DEFAULT_HOUR,
    reminder?.minute_local ?? 0,
    "America/Chicago",
  );

  const days = parseDays(cfg?.days_of_week ?? "[1,3,6]");
  const cadence = cadenceSummary(
    days,
    cfg?.hour_local ?? 8,
    cfg?.minute_local ?? 0,
    cfg?.timezone ?? "America/Chicago",
  );
  const enabled = cfg?.enabled === true || (cfg?.enabled as unknown) === "true";
  const pulseTo = savedChoice(cfg, slack, "running");
  const reminderTo = savedChoice(reminder, slack, "coverage");
  let channels: Channel[] = [];
  if ([pulseTo, reminderTo].some((c) => choiceLabel(c, []) === `#${c}`)) {
    channels = await slackChannels().catch(() => []); // only for a name the store profiles lack
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Automations"
        subtitle="Scheduled operator automations — start with Team pulse"
        actions={<ManageAccess page="automations" />}
      />

      {error ? (
        <p className="text-sm text-muted-foreground">
          Data unavailable: {error}. Apply migration 054 if tables are missing.
        </p>
      ) : !can("team-pulse") ? null : store !== DEFAULT_STORE_ID ? (
        <NotYetCard
          title="Team pulse (Slack)"
          blurb="Review-bonus leaderboard + motivating closer → Slack"
          reason={`Turns on once Google reviews are connected for ${storeDisplayName(store)}.`}
        />
      ) : (
        <Link
          href="/automations/team-pulse"
          className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="transition-colors hover:bg-muted/40">
            <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="text-base">Team pulse (Slack)</CardTitle>
                <p className="mt-1 text-sm text-muted-foreground">
                  Review-bonus leaderboard + motivating closer → Slack
                </p>
              </div>
              <Badge variant={enabled ? "outline" : "secondary"} className={enabled ? OK_BADGE_CLASS : undefined}>
                {enabled ? "Enabled" : "Off"}
              </Badge>
            </CardHeader>
            <CardContent className="flex flex-col gap-1 text-sm text-muted-foreground">
              <p>{cadence}</p>
              <p>
                Destination:{" "}
                <span className="text-foreground">
                  {choiceLabel(pulseTo, channels)}
                </span>
              </p>
              <p>
                Last post:{" "}
                <span className="text-foreground">{lastPost ? formatDateTime(lastPost) : "—"}</span>
              </p>
            </CardContent>
          </Card>
        </Link>
      )}

      {can("duty-summaries") && (
        <Link
          href="/automations/duty-summaries"
          className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="transition-colors hover:bg-muted/40">
            <CardHeader>
              <CardTitle className="text-base">Duty summaries (Slack)</CardTitle>
              <p className="text-sm text-muted-foreground">
                Opening, Shift Change and Closing progress with shoutouts → the store&apos;s Slack channel
              </p>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground">Set each post&apos;s time and channel, and when tasks are due.</CardContent>
          </Card>
        </Link>
      )}

      {can("google-reviews") && (
        <Link
          href="/automations/google-reviews"
          className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="transition-colors hover:bg-muted/40">
            <CardHeader>
              <CardTitle className="text-base">Reviews and Instagram (Slack)</CardTitle>
              <p className="text-sm text-muted-foreground">New reviews and creator posts → the channel you pick</p>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground">Turn it on or off, and set the channel and when it posts.</CardContent>
          </Card>
        </Link>
      )}

      {!error && can("unavailability-reminder") && (
        <Link
          href="/automations/unavailability-reminder"
          className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="transition-colors hover:bg-muted/40">
            <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="text-base">Unavailability reminder (Slack)</CardTitle>
                <p className="mt-1 text-sm text-muted-foreground">
                  Drafts a ready-to-post nudge for you to update ADP unavailability before the Friday publish
                </p>
              </div>
              <Badge variant={reminderOn ? "outline" : "secondary"} className={reminderOn ? OK_BADGE_CLASS : undefined}>
                {reminderOn ? "Enabled" : "Off"}
              </Badge>
            </CardHeader>
            <CardContent className="flex flex-col gap-1 text-sm text-muted-foreground">
              <p>{reminderCadence}</p>
              <p>
                Destination:{" "}
                <span className="text-foreground">
                  {choiceLabel(reminderTo, channels)}
                </span>
              </p>
              <p>
                Last sent: <span className="text-foreground">{reminderLast ? formatDateTime(reminderLast) : "—"}</span>
              </p>
            </CardContent>
          </Card>
        </Link>
      )}

      {can("monthly-recognition") && (
        <Link
          href="/automations/monthly-recognition"
          className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="transition-colors hover:bg-muted/40">
            <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="text-base">Monthly recognition</CardTitle>
                <p className="mt-1 text-sm text-muted-foreground">
                  {storeDisplayName(store)} winners from Payroll, with nominations and the team post in Slack.
                </p>
              </div>
              <Badge variant="secondary">On demand</Badge>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground">
              Pick an award month and review the winners, pay dates and draft before sending.
            </CardContent>
          </Card>
        </Link>
      )}
    </div>
  );
}

function NotYetCard({ title, blurb, reason }: { title: string; blurb: string; reason: string }) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base">{title}</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">{blurb}</p>
        </div>
        <Badge variant="secondary">Not set up</Badge>
      </CardHeader>
      <CardContent className="text-sm text-muted-foreground">{reason}</CardContent>
    </Card>
  );
}
