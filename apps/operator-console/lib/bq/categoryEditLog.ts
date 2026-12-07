import "server-only";
import { fq, mutate, q } from "./client";

/**
 * Append-only history of edits to accounting categories (Issue #593, migration
 * 102): category rules, taxonomy nodes and per-transaction overrides. Each row
 * keeps the state before and after the edit, so a superseded rule or label is
 * never lost when the live row is updated in place.
 */
export type CategoryEditEntity = "rule" | "taxonomy" | "txn_override";

export type CategoryEdit = {
  entity: CategoryEditEntity;
  entityId: string;
  action: "create" | "update" | "enable" | "disable" | "set" | "clear";
  oldValue?: unknown;
  newValue?: unknown;
  by: string;
};

const SNAPSHOT_SQL: Record<CategoryEditEntity, string> = {
  rule: `SELECT TO_JSON_STRING(t) AS j FROM ${fq("plaid_category_rules")} t WHERE id = @id`,
  taxonomy: `SELECT TO_JSON_STRING(t) AS j FROM ${fq("plaid_taxonomy_nodes")} t WHERE id = @id`,
  txn_override: `SELECT TO_JSON_STRING(STRUCT(
       category_id, subcategory_id, rule_id, override_category_id, override_subcategory_id)) AS j
     FROM ${fq("plaid_transactions")} WHERE transaction_id = @id`,
};

/** Current state of the entity, or null when it does not exist (or the read fails). */
export async function snapshotCategoryEntity(
  entity: CategoryEditEntity,
  id: string,
): Promise<unknown> {
  try {
    const rows = await q<{ j: string }>(SNAPSHOT_SQL[entity], { id });
    return rows[0]?.j ? JSON.parse(rows[0].j) : null;
  } catch (err) {
    console.error(`plaid_category_snapshot_failed entity=${entity} id=${id}: ${String(err)}`);
    return null;
  }
}

/**
 * Best effort: the edit itself has already been written, so a log failure must
 * not report the save as failed. Leaves a greppable breadcrumb instead.
 */
export async function logCategoryEdit(e: CategoryEdit): Promise<void> {
  try {
    await mutate(
      `INSERT INTO ${fq("plaid_category_edit_log")}
         (event_id, entity, entity_id, action, old_value, new_value, edited_by, edited_at, source)
       VALUES (GENERATE_UUID(), @entity, @id, @action, SAFE.PARSE_JSON(@old),
               SAFE.PARSE_JSON(@new), @by, CURRENT_TIMESTAMP(), 'console')`,
      {
        entity: e.entity,
        id: e.entityId,
        action: e.action,
        old: e.oldValue == null ? null : JSON.stringify(e.oldValue),
        new: e.newValue == null ? null : JSON.stringify(e.newValue),
        by: e.by,
      },
      { old: "STRING", new: "STRING" },
    );
  } catch (err) {
    console.error(
      `plaid_category_edit_log_failed entity=${e.entity} id=${e.entityId} action=${e.action}: ${String(err)}`,
    );
  }
}

/** Call after the write, with the snapshot taken before it. */
export async function logCategoryChange(
  edit: Omit<CategoryEdit, "oldValue" | "newValue">,
  oldValue: unknown,
): Promise<void> {
  const newValue = await snapshotCategoryEntity(edit.entity, edit.entityId);
  await logCategoryEdit({ ...edit, oldValue, newValue });
}
