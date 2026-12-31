const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Shared by DataTable — text substring or multi-select exact match. */
export type FilterGroup = "month";

/** The checklist value a cell stands for: its month for ISO dates, otherwise the cell itself. */
export function groupValue(value: unknown, group?: FilterGroup): string {
  const cell = value == null || value === "" ? "" : String(value);
  return group === "month" && ISO_DATE.test(cell) ? cell.slice(0, 7) : cell;
}

/** From / to on a number column; either end can be left open. */
export type RangeFilter = { min?: number; max?: number };
export const isRange = (v: unknown): v is RangeFilter => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a column filter narrows anything. */
export function isFilterSet(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isRange(v)) return v.min != null || v.max != null;
  return String(v ?? "").trim().length > 0;
}

/** Every word typed is somewhere in the text, in any order. */
export function hasWords(text: string, typed: string): boolean {
  const all = text.toLowerCase();
  return typed.toLowerCase().split(/\s+/).every((w) => all.includes(w));
}

export function filterTextOrMulti(
  rowValue: unknown,
  filterValue: unknown,
  group?: FilterGroup,
): boolean {
  if (Array.isArray(filterValue)) {
    if (!filterValue.length) return true;
    return filterValue.map(String).includes(groupValue(rowValue, group));
  }
  if (isRange(filterValue)) {
    if (!isFilterSet(filterValue)) return true;
    // A blank cell is unknown, not zero, so no range includes it.
    if (typeof rowValue !== "number") return false;
    return rowValue >= (filterValue.min ?? -Infinity) && rowValue <= (filterValue.max ?? Infinity);
  }
  const needle = String(filterValue ?? "")
    .trim()
    .toLowerCase();
  if (!needle) return true;
  if (rowValue == null || rowValue === "") return false;
  const cell = String(rowValue);
  return (ISO_DATE.test(cell) ? dateFilterText(cell) : cell).toLowerCase().includes(needle);
}

export type ColumnFilterLike = { id: string; value: unknown };

/**
 * Faceted option values for `forCol`: unique cell values among rows that still
 * match every OTHER column filter. Selected values are always retained so a
 * choice does not vanish from the popover mid-edit.
 */
export function facetedMultiOptions(
  rows: Record<string, unknown>[],
  forCol: string,
  filters: ColumnFilterLike[],
  selected?: unknown,
  groups: Partial<Record<string, FilterGroup>> = {},
): string[] {
  const vals = new Set<string>();
  for (const row of rows) {
    let ok = true;
    for (const f of filters) {
      if (f.id === forCol) continue;
      if (!filterTextOrMulti(row[f.id], f.value, groups[f.id])) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    vals.add(groupValue(row[forCol], groups[forCol]));
  }
  if (Array.isArray(selected)) {
    for (const s of selected) vals.add(String(s));
  }
  return [...vals].sort((a, b) => a.localeCompare(b));
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** What a typed date filter matches: the ISO date plus the month as shown ("Dec 2026") and spelled out ("December"). */
export function dateFilterText(iso: unknown): string {
  const d = String(iso ?? "");
  const m = /^(\d{4})-(\d{2})/.exec(d);
  if (!m) return d;
  const name = MONTHS[Number(m[2]) - 1] ?? "";
  return `${d} ${name.slice(0, 3)} ${m[1]} ${name} ${m[1]}`;
}
