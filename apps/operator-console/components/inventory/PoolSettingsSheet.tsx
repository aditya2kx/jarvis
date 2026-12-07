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
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { setPoolSettingsAction } from "@/app/inventory/actions";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { ACTIVE_BASES } from "@/lib/restock/parse";
import type { PoolSettings } from "@/lib/inventory/texasPool";

const DAY_FIELDS = [
  { key: "reorderDays", label: "Order at (days of cover)" },
  { key: "leadDays", label: "HQ lead time (days)" },
  { key: "targetDays", label: "Order covers (days after it lands)" },
] as const;

export function PoolSettingsSheet({ settings }: { settings: PoolSettings }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<Record<string, string>>({});
  const [triggers, setTriggers] = useState<string[]>(settings.triggerItems);
  const [status, setStatus] = useState<string | null>(null);
  const { isPending, stage, error, run } = useConsoleAction();

  function onOpenChange(next: boolean) {
    if (next) {
      setDays(Object.fromEntries(DAY_FIELDS.map((f) => [f.key, String(settings[f.key])])));
      setTriggers(settings.triggerItems);
      setStatus(null);
    }
    setOpen(next);
  }

  async function save() {
    const changes: Partial<PoolSettings> = {};
    for (const f of DAY_FIELDS) {
      const n = Number(days[f.key]);
      if (!Number.isFinite(n) || n <= 0) {
        setStatus(`${f.label}: enter a number of days.`);
        return;
      }
      if (n !== settings[f.key]) changes[f.key] = n;
    }
    const ordered = ACTIVE_BASES.filter((b) => triggers.includes(b));
    const saved = new Set(settings.triggerItems);
    if (ordered.length !== saved.size || ordered.some((b) => !saved.has(b))) {
      changes.triggerItems = [...ordered];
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
            Order at {settings.reorderDays} days · lead {settings.leadDays}
          </Button>
        }
      />
      <SheetContent className="w-full max-w-md overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Texas pool ordering</SheetTitle>
          <SheetDescription>
            When to order from HQ and how much. Applies to both stores; every change is kept.
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4">
          {DAY_FIELDS.map((f) => (
            <div key={f.key} className="flex flex-col gap-1.5">
              <Label htmlFor={`pool-${f.key}`}>{f.label}</Label>
              <Input
                id={`pool-${f.key}`}
                inputMode="numeric"
                value={days[f.key] ?? ""}
                onChange={(e) => setDays((d) => ({ ...d, [f.key]: e.target.value }))}
              />
            </div>
          ))}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Flavors that set the order date</span>
            {ACTIVE_BASES.map((b) => (
              <label key={b} className="flex min-h-9 items-center gap-2 text-sm">
                <Checkbox
                  checked={triggers.includes(b)}
                  onCheckedChange={(c) =>
                    setTriggers((t) => (c ? [...t, b] : t.filter((x) => x !== b)))
                  }
                />
                {b}
              </label>
            ))}
          </div>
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
