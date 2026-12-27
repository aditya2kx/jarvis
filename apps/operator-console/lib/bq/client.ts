import "server-only";
import { BigQuery, type Query, BigQueryDate, BigQueryDatetime, BigQueryInt, BigQueryTime, BigQueryTimestamp } from "@google-cloud/bigquery";
import { bq, DATASET, forStore, PROJECT } from "./bigquery";
import { noteWrite, readThrough } from "./cache";
import { currentStore } from "@/lib/config/current-store";
import type { StoreId } from "@/lib/config/stores";

const BQ_WRAPPER_CLASSES = [BigQueryDate, BigQueryDatetime, BigQueryInt, BigQueryTime, BigQueryTimestamp];

// Reads the BHAGA warehouse the console is a client of — same project/dataset
// as cloud/webhook/handler.py and core/order_reco.py. See
// docs/operator-console/ARCHITECTURE.md §1 (no metric math here, only
// `SELECT * FROM vw_*` reads and the same MERGE writes the Slack command uses).
export { DATASET, PROJECT };

/**
 * Fully-qualified, backtick-quoted `project.dataset.name` for a BQ object. Always the
 * default dataset here: `q()` / `mutate()` / `submitQuery()` point the finished statement
 * at the selected store's dataset (`forStore`), so no query can skip the store.
 */
export function fq(name: string): string {
  return `\`${PROJECT}.${DATASET}.${name}\``;
}

/** The statement as it must run for the store this request is for. */
async function scoped(sql: string): Promise<string> {
  return forStore(sql, await currentStore());
}

// The BQ client returns DATE/TIME/DATETIME/TIMESTAMP/INT64 columns as
// BigQueryDate/BigQueryTime/BigQueryDatetime/BigQueryTimestamp/BigQueryInt
// class instances (each wrapping `{ value: "<string>" }`). Class instances
// can't cross the Server->Client Component boundary as RSC props, so every
// row read through `q()` is deep-sanitized to plain JSON-safe values here —
// once, centrally — rather than leaving each of the ~10 page/query call
// sites to remember it.
//
// Must discriminate via `instanceof`, not "has a .value property" — a row
// with a column literally named `value` (e.g. store_config.value) is a
// plain object that happens to have a `.value` key, not a BQ wrapper, and
// duck-typing on that shape silently corrupts it into a bare string.
function sanitize(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(sanitize);
  if (BQ_WRAPPER_CLASSES.some((cls) => value instanceof cls)) {
    return (value as { value: string | number }).value;
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, val]) => [k, sanitize(val)]),
    );
  }
  return value;
}

/**
 * Run a parameterized query against BigQuery and return typed, plain-object
 * rows (safe to pass as Server->Client Component props or serialize).
 * Every caller in lib/bq/queries.ts and lib/bq/writes.ts goes through this —
 * never build ad-hoc BigQuery() instances elsewhere. Page-render reads are served
 * through the read-through cache (lib/bq/cache, ARCHITECTURE.md §15).
 */
export async function q<T = Record<string, unknown>>(
  sql: string,
  params?: Record<string, unknown>,
): Promise<T[]> {
  const query = await scoped(sql);
  return readThrough<T>(query, params, async () => {
    const [rows] = await bq().query({ query, params, location: "US" });
    return rows.map((r) => sanitize(r)) as T[];
  });
}

/**
 * `q()` against a named store's dataset rather than the one the request is for — only
 * for views that span stores (the Texas tub pool reads Houston and Austin together).
 */
export async function qStore<T = Record<string, unknown>>(
  store: StoreId,
  sql: string,
  params?: Record<string, unknown>,
): Promise<T[]> {
  const query = forStore(sql, store);
  return readThrough<T>(query, params, async () => {
    const [rows] = await bq().query({ query, params, location: "US" });
    return rows.map((r) => sanitize(r)) as T[];
  });
}

// A DATE-typed param — pass through BigQuery.date() so BQ infers DATE, not
// STRING, when a param is compared against a DATE column (e.g. the MERGE
// USING clauses in lib/bq/writes.ts). Plain strings would bind as STRING and
// silently fail every DATE-column comparison.
export function dateParam(value: string) {
  return BigQuery.date(value);
}

// The Node client infers plain JS numbers as FLOAT64 params. Several TVFs
// (e.g. tvf_order_reco_slot1/2) declare an INT64 argument and reject a
// FLOAT64 with "no matching signature" — force INT64 wherever a param
// binds against an INT64-typed column or TVF argument.
export function intParam(value: number) {
  return BigQuery.int(value);
}

export function timestampParam(value: Date) {
  return BigQuery.timestamp(value);
}

/**
 * Run a write (MERGE/INSERT/DELETE) statement. Same param binding as `q()`
 * (dates must use `dateParam`) but returns nothing — every caller in
 * lib/bq/writes.ts goes through this, mirroring the exact statements
 * `cloud/webhook/handler.py` uses so app writes converge with the Slack path.
 *
 * Pass ``types`` when any param is null — the Node BQ client cannot infer
 * types for nulls (Error: "Parameter types must be provided for null values").
 */
export async function mutate(
  sql: string,
  params?: Record<string, unknown>,
  types?: Query["types"],
): Promise<void> {
  const query = await scoped(sql);
  await bq().query({ query, params, types, location: "US" });
  await noteWrite(query);
}

/** `mutate()` against a named store's dataset — only for settings both stores share. */
export async function mutateStore(store: StoreId, sql: string, params?: Record<string, unknown>): Promise<void> {
  const query = forStore(sql, store);
  await bq().query({ query, params, location: "US" });
  await noteWrite(query);
}

/**
 * Start a query job and return without waiting for it to finish — for long
 * statements (e.g. `CALL sp_refresh_order_reco`) whose progress is tracked
 * through their own status rows rather than by holding the request open.
 */
export async function submitQuery(
  sql: string,
  params?: Record<string, unknown>,
  types?: Query["types"],
): Promise<string> {
  const [job] = await bq().createQueryJob({ query: await scoped(sql), params, types, location: "US" });
  return job.id ?? "";
}
