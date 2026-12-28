import { sectionPageDenied } from "@/components/access/guards";
import { PageHeader } from "@/components/shell/PageHeader";
import type { SlackChannels } from "@/lib/automations/dutySummaries";
import type { ReviewOverview } from "@/lib/automations/reviewPosts";
import { currentStore } from "@/lib/config/current-store";
import { storeTasks } from "@/lib/storeTasks";
import { ReviewPostsEditor } from "./ReviewPostsEditor";

export const dynamic = "force-dynamic";

export default async function GoogleReviewsPage() {
  const denied = await sectionPageDenied("automations", "google-reviews");
  if (denied) return denied;
  const store = await currentStore();
  let error: string | undefined;
  let data: ReviewOverview | null = null;
  let slack: SlackChannels = { channels: [], defaults: {} };
  try {
    [data, slack] = await Promise.all([
      storeTasks<ReviewOverview>("api", `/internal/stores/${store}/review-settings`),
      storeTasks<SlackChannels>("slack", "/internal/channels"),
    ]);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Google reviews" subtitle="Each new customer review, posted once to Slack" />
      {data ? (
        // A save or a store switch brings new data: start the form again from it.
        <ReviewPostsEditor key={JSON.stringify([data.store, data.settings])} data={data} slack={slack} />
      ) : (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}.</p>
      )}
    </div>
  );
}
