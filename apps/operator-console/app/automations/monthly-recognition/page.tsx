import { PageHeader } from "@/components/shell/PageHeader";
import { sectionPageDenied } from "@/components/access/guards";
import { FilterSelect } from "@/components/filters/FilterSelect";
import { FEATURES } from "@/lib/config/features";
import { currentStore } from "@/lib/config/current-store";
import { RECOGNITION_GIFT_CARD_STORES, SLACK_CHAT, storeDisplayName } from "@/lib/config/stores";
import { recognitionChannel, recognitionPostTarget, type RecognitionChannel } from "@/lib/recognition/channel";
import { POST_TRIGGER, type PostTarget } from "@/lib/recognition/destination";
import { listAutomationPosts } from "@/lib/bq/queries";
import { recognitionChannelChoices } from "@/lib/slack/api";
import { senderEmail } from "@/lib/recognition/gmail";
import { awardMonthForPeriod, isAwardMonth, monthLabel, recentAwardMonths } from "@/lib/recognition/month";
import { giftCardScopeProblem } from "@/lib/recognition/square";
import { members as loadMembers } from "@/lib/recognition/store";
import { loadRecognitionView, type RecognitionView } from "@/lib/recognition/view";
import type { Member } from "@/lib/recognition/parse";
import { RecognitionEditor } from "./RecognitionEditor";

export const dynamic = "force-dynamic";

const BASE = "/automations/monthly-recognition";

export default async function MonthlyRecognitionPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string }>;
}) {
  const denied = await sectionPageDenied("automations", "monthly-recognition");
  if (denied) return denied;
  const store = await currentStore();
  const storeName = storeDisplayName(store);
  const sp = await searchParams;
  let error: string | undefined;
  let view: RecognitionView | null = null;
  let memberList: Member[] = [];
  let channel: RecognitionChannel | null = null;
  let channels: RecognitionChannel[] = [];
  let slackError: string | null = null;
  let postTarget: PostTarget = "running";
  let posted: Record<PostTarget, string | null> = { running: null, thread: null };

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const defaultMonth = awardMonthForPeriod(today);
  const awardMonth = isAwardMonth(sp.month) ? sp.month : defaultMonth;

  const [squareProblem, sender] = await Promise.all([
    FEATURES.recognitionGiftCards && RECOGNITION_GIFT_CARD_STORES.includes(store) ? giftCardScopeProblem() : Promise.resolve(null),
    senderEmail(),
  ]);

  if (!error && awardMonth) {
    try {
      channel = await recognitionChannel();
      const [loaded, people, target, posts] = await Promise.all([
        loadRecognitionView(store, awardMonth, channel?.id ?? null),
        loadMembers(SLACK_CHAT[store].teamId),
        recognitionPostTarget(store),
        listAutomationPosts(store, `monthly-recognition-${awardMonth}`),
      ]);
      const sentOn = (t: PostTarget) => posts.find((p) => p.trigger === POST_TRIGGER[t])?.post_date_ct ?? null;
      [view, memberList, postTarget] = [loaded, people, target];
      posted = { running: sentOn("running"), thread: sentOn("thread") };
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  try {
    channels = await recognitionChannelChoices();
  } catch (e) {
    slackError = e instanceof Error ? e.message : String(e);
  }

  const monthOptions = (defaultMonth ? recentAwardMonths(defaultMonth, 6) : []).map((m) => ({
    value: m,
    label: m === defaultMonth ? `${monthLabel(m)} · last month` : monthLabel(m),
  }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Monthly recognition"
        subtitle={`${storeName} MVP + High Five from Payroll · Slack nominations → gift cards, email, and the team post`}
        right={
          <>
            {monthOptions.length && awardMonth ? (
              <FilterSelect
                label="Award month"
                param="month"
                value={awardMonth}
                options={monthOptions}
                basePath={BASE}
              />
            ) : null}
          </>
        }
      />
      {error || !view ? (
        <p className="text-sm text-muted-foreground">
          Data unavailable: {error ?? "no recognition data"}. If tables are missing, apply migrations 087, 110, 111 and 112 (
          <code className="rounded bg-muted px-1">ensure_schema</code>).
        </p>
      ) : (
        <RecognitionEditor
          key={`${store}:${view.awardMonth}:${view.winners.map(w => `${w.key}:${w.match.userId}`).join("|")}`}
          view={view}
          members={memberList}
          storeName={storeName}
          channel={channel}
          channels={channels}
          slackError={slackError}
          runningChannelName={SLACK_CHAT[store].runningChannel.name}
          initialPostTarget={postTarget}
          posted={posted}
          draftsChannelName={SLACK_CHAT[store].draftsChannel.name}
          giftCardStore={RECOGNITION_GIFT_CARD_STORES.includes(store)}
          giftCardsEnabled={FEATURES.recognitionGiftCards}
          squareProblem={squareProblem}
          senderEmail={sender}
        />
      )}
    </div>
  );
}
