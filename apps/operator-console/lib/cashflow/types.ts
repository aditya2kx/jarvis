import { STORE_IDS, type StoreId } from "@/lib/config/stores";

/** How sure an estimate is: committed (invoice, rule you set) → recurring (seen in the bank) → modeled (sales-driven). */
export type Certainty = "committed" | "recurring" | "modeled";

/** An estimate you entered (an installment, a one-off). Signed: + money in, − money out. */
export interface CashEstimate {
  id: string;
  store: StoreId;
  date: string;
  amountCents: number;
  categoryId: string;
  subcategoryId: string | null;
  name: string;
  note: string | null;
}

/** A repeating estimate: `amountCents` every `everyMonths` on `dayOfMonth`, from start to end. */
export interface CashRule {
  id: string;
  store: StoreId;
  name: string;
  categoryId: string;
  subcategoryId: string | null;
  /** The bank counterparty this rule stands for — its detected recurring line is dropped. */
  counterparty: string | null;
  amountCents: number;
  everyMonths: number;
  dayOfMonth: number;
  startDate: string | null;
  endDate: string | null;
  enabled: boolean;
}

export interface CashSettings {
  /** Austin's share of each HQ frozen-tub invoice; Houston pays the rest. Dry goods are invoiced per store. */
  hqSplitAustinPct: number;
  /** HQ invoices are due this many business days after delivery. */
  hqTermsBusinessDays: number;
  dryGoodsEveryMonths: number;
  /** The last HQ dry-goods order; the next is `dryGoodsEveryMonths` after it. */
  dryGoodsLastOrder: string;
  dryGoodsCents: Record<StoreId, number>;
  /** One Houston → Austin run, paid by Austin. */
  runCostCents: number;
  /** Days from a sale to its deposit. */
  depositLagDays: number;
}

export const CASH_SETTING_KEYS = {
  hqSplitAustinPct: "hq_split_austin_pct",
  hqTermsBusinessDays: "hq_terms_business_days",
  dryGoodsEveryMonths: "dry_goods_every_months",
  dryGoodsLastOrder: "dry_goods_last_order",
  runCostCents: "run_cost_cents",
  depositLagDays: "deposit_lag_days",
} as const;

export const dryGoodsKey = (store: StoreId) => `dry_goods_cents_${store}`;

export const DEFAULT_CASH_SETTINGS: CashSettings = {
  hqSplitAustinPct: 75,
  hqTermsBusinessDays: 7,
  dryGoodsEveryMonths: 3,
  dryGoodsLastOrder: "2026-11-26",
  dryGoodsCents: { palmetto: 392000, houston: 580600 },
  runCostCents: 60000,
  depositLagDays: 1,
};

export function cashSettings(rows: { key: string; value: string }[]): CashSettings {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: string, fallback: number, min = 0) => {
    const n = Number(byKey.get(key));
    return byKey.has(key) && Number.isFinite(n) && n >= min ? n : fallback;
  };
  const d = DEFAULT_CASH_SETTINGS;
  return {
    hqSplitAustinPct: Math.min(100, num(CASH_SETTING_KEYS.hqSplitAustinPct, d.hqSplitAustinPct)),
    hqTermsBusinessDays: num(CASH_SETTING_KEYS.hqTermsBusinessDays, d.hqTermsBusinessDays),
    dryGoodsEveryMonths: num(CASH_SETTING_KEYS.dryGoodsEveryMonths, d.dryGoodsEveryMonths, 1),
    dryGoodsLastOrder: /^\d{4}-\d{2}-\d{2}$/.test(byKey.get(CASH_SETTING_KEYS.dryGoodsLastOrder) ?? "")
      ? byKey.get(CASH_SETTING_KEYS.dryGoodsLastOrder)!
      : d.dryGoodsLastOrder,
    dryGoodsCents: Object.fromEntries(
      STORE_IDS.map((s) => [s, num(dryGoodsKey(s), d.dryGoodsCents[s])]),
    ) as Record<StoreId, number>,
    runCostCents: num(CASH_SETTING_KEYS.runCostCents, d.runCostCents),
    depositLagDays: num(CASH_SETTING_KEYS.depositLagDays, d.depositLagDays),
  };
}
