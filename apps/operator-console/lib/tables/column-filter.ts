/** Shared by DataTable — text substring or multi-select exact match. */
export function filterTextOrMulti(
  rowValue: unknown,
  filterValue: unknown,
): boolean {
  if (Array.isArray(filterValue)) {
    if (!filterValue.length) return true;
    const cell = rowValue == null || rowValue === "" ? "" : String(rowValue);
    return filterValue.map(String).includes(cell);
  }
  const needle = String(filterValue ?? "")
    .trim()
    .toLowerCase();
  if (!needle) return true;
  if (rowValue == null || rowValue === "") return false;
  return String(rowValue).toLowerCase().includes(needle);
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
): string[] {
  const vals = new Set<string>();
  for (const row of rows) {
    let ok = true;
    for (const f of filters) {
      if (f.id === forCol) continue;
      if (!filterTextOrMulti(row[f.id], f.value)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const v = row[forCol];
    vals.add(v == null || v === "" ? "" : String(v));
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

/** Column filter for ISO date cells: a typed filter also matches month names; a checklist stays exact. */
export function filterDate(rowValue: unknown, filterValue: unknown): boolean {
  return Array.isArray(filterValue)
    ? filterTextOrMulti(rowValue, filterValue)
    : filterTextOrMulti(dateFilterText(rowValue), filterValue);
}
