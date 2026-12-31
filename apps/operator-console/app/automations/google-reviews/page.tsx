import { sectionPageDenied } from "@/components/access/guards";
import { PageHeader } from "@/components/shell/PageHeader";
import type { SlackChannels } from "@/lib/automations/dutySummaries";
import type { ReviewOverview, SocialPostSettings } from "@/lib/automations/reviewPosts";
import { currentStore } from "@/lib/config/current-store";
import { storeTasks } from "@/lib/storeTasks";
import { ReviewPostsEditor } from "./ReviewPostsEditor";
import { SocialPostsEditor } from "./SocialPostsEditor";

export const dynamic = "force-dynamic";

export default async function GoogleReviewsPage() {
  const denied = await sectionPageDenied("automations", "google-reviews");
  if (denied) return denied;
  const store = await currentStore();
  let error: string | undefined;
  let data: ReviewOverview | null = null;
  let social: SocialPostSettings | null = null;
  let slack: SlackChannels = { channels: [], defaults: {} };
  try {
    let got: { settings: SocialPostSettings };
    [data, got, slack] = await Promise.all([
      storeTasks<ReviewOverview>("api", `/internal/stores/${store}/review-settings`),
      storeTasks<{ settings: SocialPostSettings }>("api", `/internal/stores/${store}/social-settings`),
      storeTasks<SlackChannels>("slack", "/internal/channels"),
    ]);
    social = got.settings;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Reviews and Instagram" subtitle="New reviews and creator posts, sent once to Slack" />
      {data && social ? (
        <>
        // A save or a store switch brings new data: start the form again from it.
        <ReviewPostsEditor key={JSON.stringify([data.store, data.settings])} data={data} slack={slack} />
        <SocialPostsEditor key={JSON.stringify([data.store, social])} store={data.store} settings={social} slack={slack} />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}.</p>
      )}
    </div>
  );
}
