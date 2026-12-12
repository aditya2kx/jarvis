import { expenseCategoryColor } from "@/lib/charts/palette";
import { formatBucket, truncateToGrain, type Grain } from "@/lib/filters/range";

export type SpendChartGrain = "category" | "subcategory";

/** Series drawn in their own colour; everything smaller is grouped into one bar segment. */
export const TOP_SPEND_SERIES = 8;

export interface SpendChartRow {
  date: string;
  spend: number | null;
  excluded: boolean;
  category: string;
  category_detail: string;
}

export interface SpendChartBucket {
  iso: string;
  date: string;
  /** Bank spend; empty for a month that is all forecast. */
  values: Record<string, number>;
  /** The whole month with the forecast: bank spend so far plus the forecast rest. */
  forecast?: Record<string, number>;
}

function spendSeriesLabel(row: SpendChartRow, grain: SpendChartGrain): string {
  const cat = row.category || "Uncategorized";
  if (grain === "category") return cat;
  const sub = row.category_detail;
  if (!sub || sub === "—") return `${cat} · (no subcategory)`;
  return `${cat} · ${sub}`;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Stacked spend per bucket. The grouped segment holds categorized spend that is
 * too small for its own colour — it is named for what it is ("26 smaller
 * subcategories"), never "Other", and `rest` lists what it holds.
 */
export function spendByCategoryGrain(
  rows: SpendChartRow[],
  grain: Grain,
  seriesGrain: SpendChartGrain = "category",
  /** Forecast spend rows, by month: they rank the series with the bank's and fill `forecast`. */
  forecastRows: SpendChartRow[] = [],
): {
  data: SpendChartBucket[];
  series: { key: string; label: string; color: string }[];
  restLabel: string | null;
  /** What the grouped segment holds over the whole period, largest first. */
  rest: { label: string; amount: number }[];
} {
  const totals = new Map<string, number>();
  const byBucket = new Map<string, Map<string, number>>();

  for (const r of rows) {
    if (r.excluded) continue;
    if (!(typeof r.spend === "number" && r.spend > 0)) continue;
    const cat = spendSeriesLabel(r, seriesGrain);
    totals.set(cat, (totals.get(cat) || 0) + r.spend);
    const bucket = truncateToGrain(r.date, grain);
    let cats = byBucket.get(bucket);
    if (!cats) {
      cats = new Map();
      byBucket.set(bucket, cats);
    }
    cats.set(cat, (cats.get(cat) || 0) + r.spend);
  }

  const forecastBy = new Map<string, Map<string, number>>();
  const ranking = new Map(totals);
  for (const r of forecastRows) {
    if (r.excluded || !(typeof r.spend === "number" && r.spend > 0)) continue;
    const cat = spendSeriesLabel(r, seriesGrain);
    ranking.set(cat, (ranking.get(cat) || 0) + r.spend);
    const bucket = truncateToGrain(r.date, "month");
    let cats = forecastBy.get(bucket);
    if (!cats) {
      cats = new Map(byBucket.get(bucket));
      forecastBy.set(bucket, cats);
    }
    cats.set(cat, (cats.get(cat) || 0) + r.spend);
  }

  const ranked = [...ranking.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, TOP_SPEND_SERIES).map(([c]) => c);
  const topSet = new Set(top);
  const restCount = ranked.length - top.length;
  const noun = seriesGrain === "subcategory" ? "subcategories" : "categories";
  const restLabel = restCount > 0 ? `${restCount} smaller ${noun}` : null;
  const series = [
    ...top.map((c, i) => ({ key: c, label: c, color: expenseCategoryColor(i) })),
    ...(restLabel ? [{ key: restLabel, label: restLabel, color: expenseCategoryColor(0, true) }] : []),
  ];

  const fold = (cats: Map<string, number>) => {
    const values: Record<string, number> = {};
    for (const s of series) values[s.key] = 0;
    for (const [cat, amt] of cats) {
      if (topSet.has(cat)) {
        values[cat] = round2(amt);
      } else if (restLabel) {
        values[restLabel] = round2(values[restLabel]! + amt);
      }
    }
    return values;
  };
  const isos = [...new Set([...byBucket.keys(), ...forecastBy.keys()])].sort();
  const data = isos.map((iso) => {
    const cats = byBucket.get(iso);
    const ahead = forecastBy.get(iso);
    return {
      iso,
      date: formatBucket(iso, grain),
      values: cats ? fold(cats) : {},
      ...(ahead ? { forecast: fold(ahead) } : {}),
    };
  });

  const rest = [...ranking.entries()]
    .filter(([label]) => !topSet.has(label))
    .sort((a, b) => b[1] - a[1])
    .map(([label, amount]) => ({ label, amount: round2(amount) }));
  return { data, series, restLabel, rest };
}
