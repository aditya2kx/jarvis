import { ManageAccess } from "@/components/access/ManageAccess";
import { pageDenied, sectionAccess } from "@/components/access/guards";
import { AggregationSelect } from "@/components/filters/AggregationSelect";
import { DateRangePicker } from "@/components/filters/DateRangePicker";
import { FilterSelect } from "@/components/filters/FilterSelect";
import { ReputationView } from "@/components/reputation/ReputationView";
import { PageHeader } from "@/components/shell/PageHeader";
import { currentStore } from "@/lib/config/current-store";
import { storeDisplayName } from "@/lib/config/stores";
import { resolvePageGrain, resolvePageRange } from "@/lib/filters/period";
import { chicagoTodayIso, RANGE_PRESETS, wantsCustom } from "@/lib/filters/range";
import type { Reputation } from "@/lib/reputation/data";
import { storeTasks } from "@/lib/storeTasks";

export const dynamic = "force-dynamic";

const PATH = "/reputation";

/** Google reviews and Instagram posts of one store, as Store Tasks keeps them (Issue #664). */
export default async function ReputationPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const denied = await pageDenied("reputation");
  if (denied) return denied;
  const can = await sectionAccess("reputation");
  const sp = await searchParams;
  const win = await resolvePageRange(sp.range, sp.from, sp.to);
  const wanted = await resolvePageGrain(sp.grain);
  const grain = wanted === "hour" ? "day" : wanted;
  const custom = wantsCustom(sp.range) || win.preset === "custom";
  const store = await currentStore();
  let data: Reputation | null = null;
  let error = "";
  try {
    data = await storeTasks<Reputation>("api", `/internal/stores/${store}/reputation`);
    // A section someone may not see is not sent to their browser either.
    if (!can("reviews")) data = { ...data, reviews: [], rating: null, total: null };
    if (!can("instagram")) data = { ...data, posts: [] };
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const dates: Record<string, string> = win.preset === "custom" ? { from: win.start, to: win.end } : {};
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Reviews & Instagram"
        subtitle={`What people post and say · ${storeDisplayName(store)}`}
        right={
          <>
            <AggregationSelect value={grain} basePath={PATH} extraParams={{ range: win.preset, ...dates }} />
            <FilterSelect label="Period" param="range" value={custom ? "custom" : win.preset} options={RANGE_PRESETS} basePath={PATH} extraParams={{ grain }} />
            {custom ? <DateRangePicker basePath={PATH} from={win.start} to={win.end} committed={win.preset === "custom"} extraParams={{ grain }} /> : null}
          </>
        }
        actions={<ManageAccess page="reputation" />}
      />
      {data ? (
        <ReputationView key={store} data={data} win={win} grain={grain} today={chicagoTodayIso()} reviews={can("reviews")} instagram={can("instagram")} />
      ) : (
        <p className="text-sm text-muted-foreground">Data unavailable: {error}.</p>
      )}
    </div>
  );
}
