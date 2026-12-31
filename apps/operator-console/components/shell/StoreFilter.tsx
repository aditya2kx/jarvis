"use client";

import { usePathname, useRouter } from "next/navigation";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  DEFAULT_STORE_ID,
  regionsFor,
  scopeDisplayName,
  STORE_COOKIE,
  STORE_IDS,
  type StoreId,
  type StoreScope,
} from "@/lib/config/stores";
import { writeFilterCookie } from "@/lib/filters/range";

/**
 * Top-bar store switcher. The choice is a cookie (like Period), so it follows the
 * operator across every page; the refresh re-renders the current page for that store.
 * A region (Texas) is offered only on the pages that have a view for it; elsewhere the
 * page shows the default store and the switcher says so. Someone limited to one store
 * sees its name and nothing to switch.
 */
export function StoreFilter({ scope, stores }: { scope: StoreScope; stores?: StoreId[] }) {
  const router = useRouter();
  const regions = regionsFor(usePathname() ?? "");
  const options = (stores ?? [...STORE_IDS, ...regions]).map((id) => ({ value: id, label: scopeDisplayName(id) }));
  const value = options.some((o) => o.value === scope) ? scope : DEFAULT_STORE_ID;

  function onChange(next: string | null) {
    if (next == null || next === value) return;
    writeFilterCookie(STORE_COOKIE, next);
    router.refresh();
  }

  if (options.length === 1) return <span className="text-sm font-medium text-foreground">{options[0].label}</span>;
  return (
    <Select value={value} onValueChange={onChange} items={options}>
      <SelectTrigger size="sm" aria-label="Store" className="min-w-24 max-md:h-10 max-md:text-sm">
        <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
