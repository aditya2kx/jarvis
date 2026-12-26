import { sectionPageDenied } from "@/components/access/guards";
import { PageHeader } from "@/components/shell/PageHeader";
import type { DutyOverview, SlackChannels } from "@/lib/automations/dutySummaries";
import { chicagoTodayIso } from "@/lib/automations/teamPulse";
import { currentStore } from "@/lib/config/current-store";
import { storeTasks } from "@/lib/storeTasks";
import { DutySummariesEditor } from "./DutySummariesEditor";

export const dynamic = "force-dynamic";

export default async function DutySummariesPage() {
  const denied = await sectionPageDenied("automations", "duty-summaries");
  if (denied) return denied;
  const store = await currentStore();
  let error: string | undefined;
  let data: DutyOverview | null = null;
  let slack: SlackChannels = { channels: [], defaults: {} };
  try {
    [data, slack] = await Promise.all([
      storeTasks<DutyOverview>("api", `/internal/stores/${store}/duty-summaries`),
      storeTasks<SlackChannels>("slack", "/internal/channels"),
    ]);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Duty summaries"
        subtitle="Opening, Shift Change and Closing progress with shoutouts, posted to the store's Slack channel"
      />
      {data ? (
        // A save or a store switch brings new data: start the form again from it.
        <DutySummariesEditor key={JSON.stringify([data.store, data.shifts, data.tasks])} data={data} slack={slack} todayIso={chicagoTodayIso()} />
      ) : (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}.</p>
      )}
    </div>
  );
}
