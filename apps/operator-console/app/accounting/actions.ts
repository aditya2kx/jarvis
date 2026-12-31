"use server";

import { createHash } from "crypto";
import { revalidatePath } from "next/cache";
import { operatorEmail } from "@/lib/auth/identity";
import { currentStore } from "@/lib/config/current-store";
import { FEATURES } from "@/lib/config/features";
import {
  createLinkToken,
  exchangePublicToken,
  fetchAccounts,
  fetchInstitutionName,
  loadAccessTokenSecret,
  saveAccessTokenSecret,
  transactionsSync,
} from "@/lib/plaid/client";
import {
  dedupePlaidTransactions,
  deletePlaidTransactions,
  markPlaidTransactionsInternal,
  setPlaidTransactionInternal,
  setPlaidTransactionOverride,
  updatePlaidCursor,
  upsertPlaidAccount,
  upsertPlaidItem,
  upsertPlaidTransaction,
  type PlaidTxnWrite,
} from "@/lib/bq/writes";
import { cashEstimates, plaidAccountsForItem, plaidItems, plaidTxnHintsForItem } from "@/lib/bq/queries";
import { saveCashEstimate, saveCashRule, setCashSetting } from "@/lib/bq/writes";
import { STORE_IDS, type StoreId } from "@/lib/config/stores";
import {
  CASH_SETTING_KEYS,
  dryGoodsKey,
  type CashEstimate,
  type CashRule,
  type CashSettings,
} from "@/lib/cashflow/types";
import { suggestInternal } from "@/lib/plaid/internal";
import { reapplyPlaidCategories } from "@/lib/plaid/reapply-categories";
import { mutate } from "@/lib/bq/client";
import { logCategoryChange, snapshotCategoryEntity } from "@/lib/bq/categoryEditLog";
import { asAck, okAck, failAck, type ActionAck } from "@/lib/actions/types";
import { allowedStore } from "@/lib/access/policy";
import { actionDenied, getAccess } from "@/lib/access/server";

/** Production Plaid rejects emails in user.client_user_id (INVALID_FIELD). */
function plaidClientUserId(email: string): string {
  return createHash("sha256").update(`palmetto:${email}`).digest("hex").slice(0, 32);
}

function txnToWrite(txn: Record<string, unknown>, itemId: string): PlaidTxnWrite {
  const pfc = (txn.personal_finance_category || {}) as Record<string, unknown>;
  return {
    transaction_id: String(txn.transaction_id),
    item_id: itemId,
    account_id: txn.account_id != null ? String(txn.account_id) : null,
    date: txn.date != null ? String(txn.date) : null,
    name: txn.name != null ? String(txn.name) : null,
    merchant_name: txn.merchant_name != null ? String(txn.merchant_name) : null,
    amount: typeof txn.amount === "number" ? txn.amount : Number(txn.amount ?? 0),
    iso_currency:
      txn.iso_currency_code != null
        ? String(txn.iso_currency_code)
        : txn.unofficial_currency_code != null
          ? String(txn.unofficial_currency_code)
          : null,
    pending: Boolean(txn.pending),
    pfc_primary: pfc.primary != null ? String(pfc.primary) : null,
    pfc_detailed: pfc.detailed != null ? String(pfc.detailed) : null,
    raw_json: JSON.stringify(txn).slice(0, 10000),
  };
}

async function drainSync(itemId: string, accessToken: string, startCursor: string): Promise<{
  added: number;
  modified: number;
  removed: number;
  cursor: string;
}> {
  const store = await currentStore();
  let cursor = startCursor;
  let added = 0;
  let modified = 0;
  let removed = 0;
  const touchedIds: string[] = [];
  for (;;) {
    const page = await transactionsSync(accessToken, cursor || null);
    for (const t of page.added) {
      const row = txnToWrite(t, itemId);
      await upsertPlaidTransaction(row);
      touchedIds.push(row.transaction_id);
      added += 1;
    }
    for (const t of page.modified) {
      const row = txnToWrite(t, itemId);
      await upsertPlaidTransaction(row);
      touchedIds.push(row.transaction_id);
      modified += 1;
    }
    const ids = page.removed.map((r) => r.transaction_id).filter((id): id is string => !!id);
    await deletePlaidTransactions(ids);
    removed += ids.length;
    cursor = page.next_cursor;
    if (!page.has_more) break;
  }
  await updatePlaidCursor(store, itemId, cursor);
  try {
    const accounts = await fetchAccounts(accessToken);
    for (const a of accounts) {
      await upsertPlaidAccount({ ...a, item_id: itemId });
    }
  } catch (e) {
    console.error(
      `plaid accounts upsert failed item=${itemId}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // Auto-flag checking↔own-card legs among linked accounts. Never clears an
  // operator un-mark (UPDATE only where is_internal is not already true).
  try {
    const linked = await plaidAccountsForItem(itemId);
    const peers = await plaidTxnHintsForItem(itemId);
    const ids = peers
      .filter((t) => !t.is_internal)
      .filter((t) =>
        suggestInternal(
          {
            transaction_id: t.transaction_id,
            account_id: t.account_id,
            name: t.name,
            merchant_name: t.merchant_name,
            amount: Number(t.amount ?? 0),
            date: t.date,
            pfc_primary: t.pfc_primary,
            pfc_detailed: t.pfc_detailed,
          },
          linked,
          peers.map((p) => ({
            transaction_id: p.transaction_id,
            account_id: p.account_id,
            name: p.name,
            merchant_name: p.merchant_name,
            amount: Number(p.amount ?? 0),
            date: p.date,
            pfc_primary: p.pfc_primary,
            pfc_detailed: p.pfc_detailed,
          })),
        ),
      )
      .map((t) => t.transaction_id);
    const n = await markPlaidTransactionsInternal(ids);
    if (n) console.info(`plaid suggestInternal marked=${n} item=${itemId}`);
  } catch (e) {
    console.error(
      `plaid suggestInternal failed item=${itemId}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // Palmetto taxonomy (#160) — categorize touched rows (never clears overrides).
  try {
    const cat = await reapplyPlaidCategories({
      itemId,
      transactionIds: touchedIds.length ? touchedIds : undefined,
    });
    if (cat.updated) {
      console.info(
        `plaid categorize updated=${cat.updated} unchanged=${cat.unchanged} item=${itemId}`,
      );
    }
  } catch (e) {
    console.error(
      `plaid categorize failed item=${itemId}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // Concurrent MERGE races can leave duplicate transaction_id rows (Issue #230).
  try {
    const n = await dedupePlaidTransactions();
    if (n) console.info(`plaid dedupe removed=${n} item=${itemId}`);
  } catch (e) {
    console.error(
      `plaid dedupe failed item=${itemId}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return { added, modified, removed, cursor };
}

export async function createPlaidLinkTokenAction(): Promise<ActionAck<string>> {
  const denied = await actionDenied("createPlaidLinkTokenAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid Link is disabled (FEATURES.writePlaidLink)");
    const email = await operatorEmail();
    const webhook = process.env.PLAID_WEBHOOK_URL?.trim() || undefined;
    // Desktop Link opens Chase OAuth in a popup and returns via postMessage to the
    // opener — do NOT set redirect_uri while the console is behind Cloud Run IAP.
    // A redirect_uri to /accounting/oauth never reaches the app (IAP intercepts),
    // and Plaid surfaces that as Link INTERNAL_SERVER_ERROR / "Something went wrong".
    // Set PLAID_REDIRECT_URI only if the return path is reachable without IAP.
    const redirectUri = process.env.PLAID_REDIRECT_URI?.trim() || undefined;
    return createLinkToken(plaidClientUserId(email), webhook, redirectUri);
  });
}

export async function exchangePlaidPublicTokenAction(publicToken: string): Promise<
  ActionAck<{
    itemId: string;
    sync: { added: number; modified: number; removed: number };
  }>
> {
  const store = await currentStore();
  const denied = await actionDenied("exchangePlaidPublicTokenAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid Link is disabled");
    const by = await operatorEmail();
    const { access_token, item_id } = await exchangePublicToken(publicToken);
    await saveAccessTokenSecret(item_id, access_token);
    const institutionName = await fetchInstitutionName(access_token);
    await upsertPlaidItem(store, item_id, institutionName, by);
    const sync = await drainSync(item_id, access_token, "");
    revalidatePath("/accounting");
    return { itemId: item_id, sync };
  }, "Bank linked.");
}

export async function syncPlaidNowAction(): Promise<
  ActionAck<{
    itemId: string;
    sync: { added: number; modified: number; removed: number };
  }>
> {
  const store = await currentStore();
  const denied = await actionDenied("syncPlaidNowAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid sync is disabled");
    await operatorEmail();
    const items = await plaidItems(store);
    const item = items[0];
    if (!item) throw new Error("No linked Plaid Item — Link a bank first");
    const accessToken = await loadAccessTokenSecret(item.item_id);
    const sync = await drainSync(item.item_id, accessToken, item.cursor || "");
    revalidatePath("/accounting");
    return { itemId: item.item_id, sync };
  }, "Sync complete.");
}

export async function setPlaidInternalAction(
  transactionId: string,
  isInternal: boolean,
): Promise<ActionAck> {
  const denied = await actionDenied("setPlaidInternalAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    await operatorEmail();
    await setPlaidTransactionInternal(transactionId, isInternal);
    revalidatePath("/accounting");
  }, "Internal flag updated.");
}

export async function reapplyPlaidCategoriesAction(): Promise<
  ActionAck<{
    updated: number;
    unchanged: number;
    skipped_override: number;
  }>
> {
  const denied = await actionDenied("reapplyPlaidCategoriesAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    await operatorEmail();
    const result = await reapplyPlaidCategories();
    revalidatePath("/accounting");
    revalidatePath("/home");
    return result;
  }, "Categories reapplied.");
}

export async function setTxnCategoryOverrideAction(
  transactionId: string,
  categoryId: string | null,
  subcategoryId: string | null,
): Promise<ActionAck> {
  const denied = await actionDenied("setTxnCategoryOverrideAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const before = await snapshotCategoryEntity("txn_override", transactionId);
    await dedupePlaidTransactions().catch((e) => {
      console.error(
        `plaid dedupe before category override: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
    await setPlaidTransactionOverride(transactionId, categoryId, subcategoryId);
    // If clearing override, restore rule result immediately.
    if (!categoryId) {
      await reapplyPlaidCategories({ transactionIds: [transactionId] });
    } else {
      // Mirror override into display columns for immediate UI consistency.
      await mutate(
        `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_transactions\`
         SET category_id = @category_id,
             subcategory_id = @subcategory_id,
             rule_id = NULL,
             categorized_at = CURRENT_TIMESTAMP(),
             updated_at = CURRENT_TIMESTAMP()
         WHERE transaction_id = @transaction_id`,
        {
          transaction_id: transactionId,
          category_id: categoryId,
          subcategory_id: subcategoryId,
        },
        { category_id: "STRING", subcategory_id: "STRING" },
      );
    }
    await logCategoryChange(
      { entity: "txn_override", entityId: transactionId, action: categoryId ? "set" : "clear", by },
      before,
    );
    revalidatePath("/accounting");
  }, "Category updated.");
}

export async function upsertTaxonomyNodeAction(node: {
  id: string;
  parent_id: string | null;
  slug: string;
  label: string;
  definition?: string | null;
  enabled?: boolean;
  exclude_from_accounting?: boolean | null;
}): Promise<ActionAck> {
  const denied = await actionDenied("upsertTaxonomyNodeAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const before = await snapshotCategoryEntity("taxonomy", node.id);
    await mutate(
      `MERGE \`jarvis-bhaga-prod.bhaga.plaid_taxonomy_nodes\` T
       USING (SELECT @id AS id) S
       ON T.id = S.id
       WHEN MATCHED THEN UPDATE SET
         parent_id = @parent_id, slug = @slug, label = @label,
         definition = @definition, enabled = @enabled,
         exclude_from_accounting = @exclude_from_accounting,
         updated_at = CURRENT_TIMESTAMP()
       WHEN NOT MATCHED THEN INSERT (
         id, parent_id, slug, label, definition, enabled,
         exclude_from_accounting, sort_order, updated_at
       ) VALUES (
         @id, @parent_id, @slug, @label, @definition, @enabled,
         @exclude_from_accounting, 999, CURRENT_TIMESTAMP()
       )`,
      {
        id: node.id,
        parent_id: node.parent_id,
        slug: node.slug,
        label: node.label,
        definition: node.definition ?? null,
        enabled: node.enabled !== false,
        exclude_from_accounting: node.exclude_from_accounting ?? null,
      },
      {
        parent_id: "STRING",
        definition: "STRING",
        enabled: "BOOL",
        exclude_from_accounting: "BOOL",
      },
    );
    await logCategoryChange(
      { entity: "taxonomy", entityId: node.id, action: before ? "update" : "create", by },
      before,
    );
    revalidatePath("/accounting");
    revalidatePath("/home");
  }, "Taxonomy saved.");
}

export async function setTaxonomyNodeEnabledAction(
  id: string,
  enabled: boolean,
): Promise<ActionAck> {
  const denied = await actionDenied("setTaxonomyNodeEnabledAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const before = await snapshotCategoryEntity("taxonomy", id);
    await mutate(
      `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_taxonomy_nodes\`
       SET enabled = @enabled, updated_at = CURRENT_TIMESTAMP()
       WHERE id = @id`,
      { id, enabled },
      { enabled: "BOOL" },
    );
    await logCategoryChange(
      { entity: "taxonomy", entityId: id, action: enabled ? "enable" : "disable", by },
      before,
    );
    revalidatePath("/accounting");
  }, enabled ? "Node enabled." : "Node disabled.");
}

export async function setCategoryRuleEnabledAction(
  id: string,
  enabled: boolean,
): Promise<ActionAck> {
  const denied = await actionDenied("setCategoryRuleEnabledAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const before = await snapshotCategoryEntity("rule", id);
    await mutate(
      `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_category_rules\`
       SET enabled = @enabled, updated_at = CURRENT_TIMESTAMP()
       WHERE id = @id`,
      { id, enabled },
      { enabled: "BOOL" },
    );
    await logCategoryChange(
      { entity: "rule", entityId: id, action: enabled ? "enable" : "disable", by },
      before,
    );
    revalidatePath("/accounting");
  }, enabled ? "Rule enabled." : "Rule disabled.");
}

export async function dryRunRuleAction(ruleId: string): Promise<ActionAck<number>> {
  const denied = await actionDenied("dryRunRuleAction");
  if (denied) return denied;
  return asAck(async () => {
    await operatorEmail();
    const rows = await (
      await import("@/lib/bq/client")
    ).q<{ n: number }>(
      `WITH r AS (
         SELECT match_pattern, match_operator, amount_sign, account_mask
         FROM \`jarvis-bhaga-prod.bhaga.plaid_category_rules\`
         WHERE id = @id
       )
       SELECT COUNT(*) AS n
       FROM \`jarvis-bhaga-prod.bhaga.plaid_transactions\` t
       LEFT JOIN \`jarvis-bhaga-prod.bhaga.plaid_accounts\` a ON a.account_id = t.account_id
       , r
       WHERE STRPOS(LOWER(CONCAT(IFNULL(t.name,''),' ',IFNULL(t.merchant_name,''))),
                    LOWER(r.match_pattern)) > 0
         AND (
           r.amount_sign IS NULL OR r.amount_sign = 'any'
           OR (r.amount_sign = 'positive' AND t.amount > 0)
           OR (r.amount_sign = 'negative' AND t.amount < 0)
         )
         AND (
           r.account_mask IS NULL OR r.account_mask = ''
           OR RIGHT(REGEXP_REPLACE(IFNULL(a.mask,''), r'[^0-9]', ''), 4)
              = RIGHT(REGEXP_REPLACE(r.account_mask, r'[^0-9]', ''), 4)
         )`,
      { id: ruleId },
    );
    return Number(rows[0]?.n ?? 0);
  });
}

export type RuleDraft = {
  match_pattern: string;
  match_operator?: string;
  amount_sign?: string | null;
  /** Legacy linked-account last-4 filter. */
  account_mask?: string | null;
  from_mask?: string | null;
  to_mask?: string | null;
  category_id: string;
  subcategory_id?: string | null;
};

export type RuleMatchPreview = {
  transaction_id: string;
  date: string;
  name: string | null;
  amount: number;
  has_override: boolean;
};

function draftMask(raw: string | null | undefined): string {
  return (raw || "").replace(/\D/g, "").slice(-4);
}

function draftHasCriteria(draft: RuleDraft): boolean {
  return Boolean(
    (draft.match_pattern || "").trim() ||
      draftMask(draft.from_mask) ||
      draftMask(draft.to_mask) ||
      draftMask(draft.account_mask),
  );
}

export async function previewRuleMatchesAction(
  draft: RuleDraft,
): Promise<ActionAck<RuleMatchPreview[]>> {
  const denied = await actionDenied("previewRuleMatchesAction");
  if (denied) return denied;
  return asAck(async () => {
    await operatorEmail();
    if (!draft.category_id || !draftHasCriteria(draft)) return [];
    await dedupePlaidTransactions().catch((e) => {
      console.error(
        `plaid dedupe before rule preview: ${e instanceof Error ? e.message : String(e)}`,
      );
    });
    const { ruleMatches } = await import("@/lib/plaid/category-rules");
    const pattern = (draft.match_pattern || "").trim();
    const amountSign = draft.amount_sign || "any";
    const accountMask = draftMask(draft.account_mask);
    const fromMask = draftMask(draft.from_mask);
    const toMask = draftMask(draft.to_mask);
    const op = draft.match_operator || (pattern ? "regex" : "contains");

    // Loose SQL prefilter, then exact eval with directional from/to.
    const rows = await (
      await import("@/lib/bq/client")
    ).q<{
      transaction_id: string;
      date: string;
      name: string | null;
      merchant_name: string | null;
      amount: number;
      account_mask: string | null;
      counterparty_name: string | null;
      has_override: boolean;
    }>(
      `SELECT
         t.transaction_id,
         CAST(t.date AS STRING) AS date,
         t.name,
         t.merchant_name,
         t.amount,
         a.mask AS account_mask,
         JSON_VALUE(t.raw_json, '$.counterparties[0].name') AS counterparty_name,
         t.override_category_id IS NOT NULL AS has_override
       FROM \`jarvis-bhaga-prod.bhaga.plaid_transactions\` t
       LEFT JOIN \`jarvis-bhaga-prod.bhaga.plaid_accounts\` a ON a.account_id = t.account_id
       WHERE (
           @pattern = ''
           OR (
             @match_operator = 'regex'
             AND SAFE.REGEXP_CONTAINS(
               CONCAT(IFNULL(t.name,''),' ',IFNULL(t.merchant_name,'')),
               @pattern
             )
           )
           OR (
             @match_operator != 'regex'
             AND STRPOS(
               LOWER(CONCAT(IFNULL(t.name,''),' ',IFNULL(t.merchant_name,''))),
               LOWER(@pattern)
             ) > 0
           )
         )
         AND (
           @amount_sign = 'any'
           OR (@amount_sign = 'positive' AND t.amount > 0)
           OR (@amount_sign = 'negative' AND t.amount < 0)
         )
         AND (
           @account_mask = ''
           OR RIGHT(REGEXP_REPLACE(IFNULL(a.mask,''), r'[^0-9]', ''), 4) = @account_mask
         )
         AND (
           (@from_mask = '' AND @to_mask = '')
           OR (
             @from_mask != ''
             AND (
               RIGHT(REGEXP_REPLACE(IFNULL(a.mask,''), r'[^0-9]', ''), 4) = @from_mask
               OR STRPOS(IFNULL(t.name,''), @from_mask) > 0
             )
           )
           OR (
             @to_mask != ''
             AND (
               RIGHT(REGEXP_REPLACE(IFNULL(a.mask,''), r'[^0-9]', ''), 4) = @to_mask
               OR STRPOS(IFNULL(t.name,''), @to_mask) > 0
             )
           )
         )
       QUALIFY ROW_NUMBER() OVER (
         PARTITION BY t.transaction_id
         ORDER BY t.updated_at DESC NULLS LAST
       ) = 1
       ORDER BY t.date DESC
       LIMIT 2000`,
      {
        pattern,
        match_operator: op,
        amount_sign: amountSign,
        account_mask: accountMask,
        from_mask: fromMask,
        to_mask: toMask,
      },
    );

    const probe = {
      id: "preview",
      priority: 1,
      match_field: "name_or_merchant" as const,
      match_operator: op as "regex" | "contains",
      match_pattern: pattern,
      amount_sign: amountSign as "any" | "positive" | "negative",
      category_id: draft.category_id,
      subcategory_id: draft.subcategory_id ?? null,
      enabled: true,
      account_mask: accountMask || null,
      from_mask: fromMask || null,
      to_mask: toMask || null,
    };

    return rows
      .filter((r) =>
        ruleMatches(
          {
            name: r.name,
            merchant_name: r.merchant_name,
            amount: Number(r.amount),
            account_mask: r.account_mask,
            counterparty_name: r.counterparty_name,
          },
          probe,
        ),
      )
      .slice(0, 500)
      .map((r) => ({
        transaction_id: r.transaction_id,
        date: r.date,
        name: r.name,
        amount: Number(r.amount),
        has_override: Boolean(r.has_override),
      }));
  });
}

export async function commitRuleFromTxnAction(input: {
  draft: RuleDraft;
  selectedTxnIds: string[];
  applyFuture: boolean;
}): Promise<ActionAck<{ ruleId: string; applied: number; skipped_override: number }>> {
  const denied = await actionDenied("commitRuleFromTxnAction");
  if (denied) return denied;
  try {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const pattern = (input.draft.match_pattern || "").trim();
    if (!input.draft.category_id || !draftHasCriteria(input.draft)) {
      throw new Error("category_id and at least one of name pattern / from / to required");
    }
    await dedupePlaidTransactions().catch((e) => {
      console.error(
        `plaid dedupe before rule commit: ${e instanceof Error ? e.message : String(e)}`,
      );
    });

    const selectedIds = [...new Set(input.selectedTxnIds.filter(Boolean))];
    const fromMask = draftMask(input.draft.from_mask) || null;
    const toMask = draftMask(input.draft.to_mask) || null;
    const accountMask = draftMask(input.draft.account_mask) || null;
    const slugSrc = pattern || fromMask || toMask || accountMask || "rule";
    const slug = slugSrc
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 40);
    const ruleId = `op_${slug || "rule"}_${Date.now().toString(36)}`;
    const amountSign = input.draft.amount_sign || "any";
    const matchOperator =
      input.draft.match_operator || (pattern ? "regex" : "contains");

    const priRows = await (
      await import("@/lib/bq/client")
    ).q<{ p: number }>(
      // Catch-all rules (Plaid category code) sit at 90000+ so a rule the operator
      // writes for a merchant always wins over them.
      `SELECT IFNULL(MAX(priority), 0) + 10 AS p
       FROM \`jarvis-bhaga-prod.bhaga.plaid_category_rules\`
       WHERE priority < 90000`,
    );
    const priority = Number(priRows[0]?.p ?? 500);

    await mutate(
      `INSERT INTO \`jarvis-bhaga-prod.bhaga.plaid_category_rules\` (
         id, priority, match_field, match_operator, match_pattern, amount_sign,
         account_mask, from_mask, to_mask, category_id, subcategory_id,
         confidence, enabled, notes, updated_at
       ) VALUES (
         @id, @priority, 'name_or_merchant', @match_operator, @match_pattern, @amount_sign,
         @account_mask, @from_mask, @to_mask, @category_id, @subcategory_id,
         'medium', @enabled, 'Created from Accounting propose-rule', CURRENT_TIMESTAMP()
       )`,
      {
        id: ruleId,
        priority,
        match_operator: matchOperator,
        match_pattern: pattern,
        amount_sign: amountSign,
        account_mask: accountMask,
        from_mask: fromMask,
        to_mask: toMask,
        category_id: input.draft.category_id,
        subcategory_id: input.draft.subcategory_id ?? null,
        enabled: input.applyFuture !== false,
      },
      {
        account_mask: "STRING",
        from_mask: "STRING",
        to_mask: "STRING",
        subcategory_id: "STRING",
        enabled: "BOOL",
      },
    );
    await logCategoryChange(
      { entity: "rule", entityId: ruleId, action: "create", by },
      null,
    );

    let applied = 0;
    let skipped_override = 0;
    if (selectedIds.length) {
      const skipRows = await (
        await import("@/lib/bq/client")
      ).q<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM \`jarvis-bhaga-prod.bhaga.plaid_transactions\`
         WHERE transaction_id IN UNNEST(@ids)
           AND override_category_id IS NOT NULL`,
        { ids: selectedIds },
      );
      skipped_override = Number(skipRows[0]?.n ?? 0);

      await mutate(
        `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_transactions\`
         SET category_id = @category_id,
             subcategory_id = @subcategory_id,
             rule_id = @rule_id,
             is_internal = IF(@category_id = 'internal_transfers', TRUE, is_internal),
             categorized_at = CURRENT_TIMESTAMP(),
             updated_at = CURRENT_TIMESTAMP()
         WHERE transaction_id IN UNNEST(@ids)
           AND override_category_id IS NULL`,
        {
          ids: selectedIds,
          category_id: input.draft.category_id,
          subcategory_id: input.draft.subcategory_id ?? null,
          rule_id: ruleId,
        },
        {
          category_id: "STRING",
          subcategory_id: "STRING",
          rule_id: "STRING",
        },
      );
      applied = Math.max(0, selectedIds.length - skipped_override);
    }

    await dedupePlaidTransactions().catch((e) => {
      console.error(
        `plaid dedupe after rule commit: ${e instanceof Error ? e.message : String(e)}`,
      );
    });

    revalidatePath("/accounting");
    revalidatePath("/home");
    return okAck({
      data: { ruleId, applied, skipped_override },
      message: `Rule committed — applied ${applied}.`,
    });
  } catch (e) {
    return failAck(e);
  }
}

/** Disable a rule and reapply categories (evidence revert / undo). */
export async function revertRuleEvidenceAction(
  ruleId: string,
): Promise<
  ActionAck<{
    disabled: boolean;
    reapply: { updated: number; unchanged: number; skipped_override: number };
  }>
> {
  const denied = await actionDenied("revertRuleEvidenceAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const before = await snapshotCategoryEntity("rule", ruleId);
    await mutate(
      `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_category_rules\`
       SET enabled = FALSE, updated_at = CURRENT_TIMESTAMP()
       WHERE id = @id`,
      { id: ruleId },
    );
    await logCategoryChange(
      { entity: "rule", entityId: ruleId, action: "disable", by },
      before,
    );
    // Clear rule_id on txns that still point at this rule, then reapply.
    await mutate(
      `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_transactions\`
       SET rule_id = NULL, updated_at = CURRENT_TIMESTAMP()
       WHERE rule_id = @id AND override_category_id IS NULL`,
      { id: ruleId },
    );
    const reapply = await reapplyPlaidCategories();
    revalidatePath("/accounting");
    revalidatePath("/home");
    return { disabled: true, reapply };
  }, "Rule reverted.");
}

export async function setTaxonomyExcludeAction(
  id: string,
  excludeFromAccounting: boolean | null,
): Promise<ActionAck> {
  const denied = await actionDenied("setTaxonomyExcludeAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Plaid writes disabled");
    const by = await operatorEmail();
    const before = await snapshotCategoryEntity("taxonomy", id);
    await mutate(
      `UPDATE \`jarvis-bhaga-prod.bhaga.plaid_taxonomy_nodes\`
       SET exclude_from_accounting = @exclude_from_accounting,
           updated_at = CURRENT_TIMESTAMP()
       WHERE id = @id`,
      { id, exclude_from_accounting: excludeFromAccounting },
      { exclude_from_accounting: "BOOL" },
    );
    await logCategoryChange(
      { entity: "taxonomy", entityId: id, action: "update", by },
      before,
    );
    revalidatePath("/accounting");
    revalidatePath("/home");
  }, "Exclude flag updated.");
}

// ── Cash flow forecast (Issue #600): estimates, estimate rules, settings — every change is a new row ──

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

async function checkStore(store: string): Promise<StoreId> {
  if (!(STORE_IDS as readonly string[]).includes(store)) throw new Error(`Unknown store ${store}.`);
  if (allowedStore((await getAccess()).grant, store as StoreId) !== store) throw new Error("You don't have access to that store.");
  return store as StoreId;
}

function checkCents(n: number, what: string): number {
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 100_000_000) throw new Error(`${what} must be a non-zero amount.`);
  return n;
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Add or edit an estimate; an `ovr:<line id>:…` id replaces that forecast line. */
export async function saveCashEstimateAction(
  e: Omit<CashEstimate, "id"> & { id?: string },
): Promise<ActionAck<{ id: string }>> {
  const denied = await actionDenied("saveCashEstimateAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Accounting writes disabled");
    if (!ISO_DATE.test(e.date)) throw new Error("Pick a date.");
    if (!e.categoryId) throw new Error("Pick a category.");
    if (!e.name.trim()) throw new Error("Give the estimate a name.");
    const id = e.id?.trim() || newId("est");
    await saveCashEstimate(
      {
        ...e,
        id,
        store: await checkStore(e.store),
        amountCents: checkCents(e.amountCents, "Amount"),
        name: e.name.trim(),
        note: e.note?.trim() || null,
      },
      "active",
      await operatorEmail(),
    );
    revalidatePath("/accounting");
    return { id };
  }, "Estimate saved.");
}

export async function deleteCashEstimateAction(id: string): Promise<ActionAck> {
  const denied = await actionDenied("deleteCashEstimateAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Accounting writes disabled");
    const row = (await cashEstimates()).find((r) => r.id === id);
    if (!row) throw new Error("That estimate is already gone.");
    await saveCashEstimate(
      {
        id,
        store: await checkStore(row.store),
        date: row.date,
        amountCents: Number(row.amount_cents),
        categoryId: row.category_id,
        subcategoryId: row.subcategory_id,
        name: row.name,
        note: row.note,
      },
      "deleted",
      await operatorEmail(),
    );
    revalidatePath("/accounting");
  }, "Estimate deleted.");
}

/** Add or edit a repeating estimate (e.g. rent every month on the 1st). */
export async function saveCashRuleAction(
  r: Omit<CashRule, "id"> & { id?: string },
): Promise<ActionAck<{ id: string }>> {
  const denied = await actionDenied("saveCashRuleAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Accounting writes disabled");
    if (!r.categoryId) throw new Error("Pick a category.");
    if (!r.name.trim()) throw new Error("Give the rule a name.");
    if (!Number.isInteger(r.everyMonths) || r.everyMonths < 1 || r.everyMonths > 12) throw new Error("Every 1–12 months.");
    if (!Number.isInteger(r.dayOfMonth) || r.dayOfMonth < 1 || r.dayOfMonth > 31) throw new Error("Day of month 1–31.");
    for (const d of [r.startDate, r.endDate]) if (d && !ISO_DATE.test(d)) throw new Error("Dates are YYYY-MM-DD.");
    if (r.startDate && r.endDate && r.endDate < r.startDate) throw new Error("The rule ends before it starts.");
    const id = r.id?.trim() || newId("rule");
    await saveCashRule(
      {
        ...r,
        id,
        store: await checkStore(r.store),
        amountCents: checkCents(r.amountCents, "Amount"),
        name: r.name.trim(),
        counterparty: r.counterparty?.trim() || null,
      },
      await operatorEmail(),
    );
    revalidatePath("/accounting");
    return { id };
  }, "Rule saved.");
}

/** HQ split, payment terms, dry-goods cadence and amounts, run cost — only the changed ones. */
export async function setCashSettingsAction(changes: Partial<CashSettings>): Promise<ActionAck> {
  const denied = await actionDenied("setCashSettingsAction");
  if (denied) return denied;
  return asAck(async () => {
    if (!FEATURES.writePlaidLink) throw new Error("Accounting writes disabled");
    const writes: [string, string][] = [];
    const num = (k: keyof typeof CASH_SETTING_KEYS, min: number, max: number) => {
      const v = changes[k];
      if (v === undefined) return;
      if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new Error(`${k} must be ${min}–${max}.`);
      writes.push([CASH_SETTING_KEYS[k], String(v)]);
    };
    num("hqSplitAustinPct", 0, 100);
    num("hqTermsBusinessDays", 0, 90);
    num("dryGoodsEveryMonths", 1, 12);
    num("runCostCents", 0, 1_000_000);
    num("depositLagDays", 0, 14);
    if (changes.dryGoodsLastOrder !== undefined) {
      if (!ISO_DATE.test(changes.dryGoodsLastOrder)) throw new Error("Last dry-goods order is YYYY-MM-DD.");
      writes.push([CASH_SETTING_KEYS.dryGoodsLastOrder, changes.dryGoodsLastOrder]);
    }
    for (const [store, cents] of Object.entries(changes.dryGoodsCents ?? {})) {
      if (!Number.isInteger(cents) || cents < 0) throw new Error("Dry-goods amounts are whole cents.");
      writes.push([dryGoodsKey(await checkStore(store)), String(cents)]);
    }
    const by = await operatorEmail();
    for (const [key, value] of writes) await setCashSetting(key, value, by);
    revalidatePath("/accounting");
  }, "Saved.");
}
