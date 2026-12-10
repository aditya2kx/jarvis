"use client";

import { useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { setPoolSettingsAction } from "@/app/inventory/actions";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { MAX_ORDERS_AHEAD, type PoolSettings } from "@/lib/inventory/texasPool";

const FIELDS = [
  { key: "coverWeeks", label: "Each HQ order covers (weeks)", hint: "Weeks of use each estimated delivery orders, plus safety stock", max: 26 },
  { key: "leadDays", label: "HQ lead time (days)", hint: "From placing the order to it landing in the walk-in", max: 90 },
  { key: "safetyDays", label: "Safety stock (days)", hint: "The next delivery lands before any key flavor drops below this", max: 90 },
  { key: "ordersAhead", label: "Deliveries ahead", hint: `How many upcoming HQ deliveries to plan (1–${MAX_ORDERS_AHEAD})`, max: MAX_ORDERS_AHEAD },
] as const;

export function poolSettingsSummary(s: PoolSettings): string {
  return `HQ: ${s.coverWeeks} wks cover · ${s.ordersAhead} ahead`;
}

export function PoolSettingsSheet({ settings }: { settings: PoolSettings }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const { isPending, stage, error, run } = useConsoleAction();

  function onOpenChange(next: boolean) {
    if (next) {
      setValues(Object.fromEntries(FIELDS.map((f) => [f.key, String(settings[f.key])])));
      setStatus(null);
    }
    setOpen(next);
  }

  async function save() {
    const changes: Partial<PoolSettings> = {};
    for (const f of FIELDS) {
      const n = Number(values[f.key]);
      if (!Number.isFinite(n) || n <= 0 || n > f.max) {
        setStatus(`${f.label}: enter a number from 1 to ${f.max}.`);
        return;
      }
      if (f.key === "ordersAhead" && !Number.isInteger(n)) {
        setStatus(`${f.label}: enter a whole number.`);
        return;
      }
      if (n !== settings[f.key]) changes[f.key] = n;
    }
    if (Object.keys(changes).length === 0) {
      setOpen(false);
      return;
    }
    const ack = await run(() => setPoolSettingsAction(changes), { saving: "Saving…", done: "Saved." });
    if (ack.ok) setOpen(false);
  }

  const feedback = stage || error || status;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetTrigger
        render={
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
            {poolSettingsSummary(settings)}
          </Button>
        }
      />
      <SheetContent className="w-full max-w-md overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Texas pool ordering</SheetTitle>
          <SheetDescription>
            When HQ delivers and how much each delivery covers. Applies to both stores; every
            change is kept.
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4">
          {FIELDS.map((f) => (
            <div key={f.key} className="flex flex-col gap-1.5">
              <Label htmlFor={`pool-${f.key}`}>{f.label}</Label>
              <Input
                id={`pool-${f.key}`}
                inputMode="decimal"
                value={values[f.key] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              />
              <p className="text-xs text-muted-foreground">{f.hint}</p>
            </div>
          ))}
        </div>
        <SheetFooter>
          {feedback ? (
            <p className={`text-xs ${error || status ? "text-destructive" : "text-muted-foreground"}`}>
              {feedback}
            </p>
          ) : null}
          <Button disabled={isPending} onClick={() => void save()} className="min-h-11 sm:min-h-9">
            {isPending ? "Saving…" : "Save"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
