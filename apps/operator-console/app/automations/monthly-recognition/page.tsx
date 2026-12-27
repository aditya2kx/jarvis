import { PageHeader } from "@/components/shell/PageHeader";
import { sectionPageDenied } from "@/components/access/guards";
import { FilterSelect } from "@/components/filters/FilterSelect";
import { listPayPeriodsWithPaidStatus, type PayPeriodOption } from "@/lib/bq/queries";
import { formatDate } from "@/lib/format";
import { FEATURES } from "@/lib/config/features";
import { currentStore } from "@/lib/config/current-store";
import { RECOGNITION_GIFT_CARD_STORES, SLACK_CHAT, storeDisplayName } from "@/lib/config/stores";
import { recognitionChannel, type RecognitionChannel } from "@/lib/recognition/channel";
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

function pickPeriod(value: string | undefined, options: PayPeriodOption[]): PayPeriodOption | null {
  return (
    options.find((o) => o.period_start === value) ??
    options.find((o) => o.is_current) ??
    options[0] ??
    null
  );
}

export default async function MonthlyRecognitionPage({
  searchParams,
}: {
  searchParams: Promise<{ period?: string; month?: string }>;
}) {
  const denied = await sectionPageDenied("automations", "monthly-recognition");
  if (denied) return denied;
  const store = await currentStore();
  const storeName = storeDisplayName(store);
  const sp = await searchParams;
  let error: string | undefined;
  let periods: PayPeriodOption[] = [];
  let view: RecognitionView | null = null;
  let memberList: Member[] = [];
  let channel: RecognitionChannel | null = null;
  let channels: RecognitionChannel[] = [];
  let slackError: string | null = null;

  try {
    periods = await listPayPeriodsWithPaidStatus(6);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const period = pickPeriod(sp.period, periods);
  const defaultMonth = period ? awardMonthForPeriod(period.period_end) : null;
  const awardMonth = isAwardMonth(sp.month) ? sp.month : defaultMonth;

  const [squareProblem, sender] = await Promise.all([
    FEATURES.recognitionGiftCards && RECOGNITION_GIFT_CARD_STORES.includes(store) ? giftCardScopeProblem() : Promise.resolve(null),
    senderEmail(),
  ]);

  if (!error && awardMonth) {
    try {
      channel = await recognitionChannel();
      [view, memberList] = await Promise.all([
        loadRecognitionView(store, awardMonth, channel?.id ?? null),
        loadMembers(SLACK_CHAT[store].teamId),
      ]);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  try {
    channels = await recognitionChannelChoices();
  } catch (e) {
    slackError = e instanceof Error ? e.message : String(e);
  }

  const periodOptions = periods.map((o) => ({
    value: o.period_start,
    label: `${formatDate(o.period_start)} – ${formatDate(o.period_end)}${o.is_current ? " · Current" : ""}`,
  }));
  const monthOptions = (defaultMonth ? recentAwardMonths(defaultMonth, 6) : []).map((m) => ({
    value: m,
    label: m === defaultMonth ? `${monthLabel(m)} · this cycle` : monthLabel(m),
  }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Monthly recognition"
        subtitle={`${storeName} MVP + High Five from the Texas recognition channel → gift cards, email, and the team post`}
        right={
          <>
            {periodOptions.length ? (
              <FilterSelect
                label="Payroll cycle"
                param="period"
                value={period?.period_start ?? periodOptions[0].value}
                options={periodOptions}
                basePath={BASE}
              />
            ) : null}
            {monthOptions.length && awardMonth ? (
              <FilterSelect
                label="Award month"
                param="month"
                value={awardMonth}
                options={monthOptions}
                basePath={BASE}
                extraParams={period ? { period: period.period_start } : {}}
              />
            ) : null}
          </>
        }
      />
      {error || !view ? (
        <p className="text-sm text-muted-foreground">
          Data unavailable: {error ?? "no payroll cycles"}. If tables are missing, apply migrations 087 and 110 (
          <code className="rounded bg-muted px-1">ensure_schema</code>).
        </p>
      ) : (
        <RecognitionEditor
          key={`${store}:${view.awardMonth}`}
          view={view}
          members={memberList}
          storeName={storeName}
          channel={channel}
          channels={channels}
          slackError={slackError}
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
