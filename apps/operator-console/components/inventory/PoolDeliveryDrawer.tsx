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
import { recordPoolDeliveryAction } from "@/app/inventory/actions";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import type { PoolDeliveryRow } from "@/lib/bq/queries";
import type { PoolDeliveryLine } from "@/lib/bq/writes";

type Line = { austin: string; houston: string; price: string };

/**
 * Record one HQ delivery to the Texas pool — every flavor in one sheet, saved together.
 * Opens on the proposed order; saving a date again replaces its lines.
 */
export function PoolDeliveryDrawer({
  bases,
  proposed,
  prices,
  recorded,
}: {
  bases: readonly string[];
  proposed: Record<string, { austin: number; houston: number }>;
  prices: Record<string, number>;
  recorded: PoolDeliveryRow[];
}) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<Record<string, Line>>({});
  const [status, setStatus] = useState<string | null>(null);
  const { isPending, stage, error, run } = useConsoleAction();

  function linesFor(d: string): Record<string, Line> {
    const onDate = recorded.filter((r) => r.delivery_date === d);
    return Object.fromEntries(
      bases.map((b) => {
        const r = onDate.find((x) => x.item === b);
        const price = r?.unit_price_cents ?? prices[b];
        return [
          b,
          {
            austin: String(r ? r.austin_tubs : (proposed[b]?.austin ?? 0)),
            houston: String(r ? r.houston_tubs : (proposed[b]?.houston ?? 0)),
            price: price == null ? "" : String(Number(price) / 100),
          },
        ];
      }),
    );
  }

  function onOpenChange(next: boolean) {
    if (next) {
      setDate("");
      setNote("");
      setLines(linesFor(""));
      setStatus(null);
    }
    setOpen(next);
  }

  function onDateChange(d: string) {
    setDate(d);
    if (recorded.some((r) => r.delivery_date === d)) setLines(linesFor(d));
  }

  const set = (b: string, k: keyof Line, v: string) =>
    setLines((prev) => ({ ...prev, [b]: { ...prev[b], [k]: v } }));

  const total = bases.reduce(
    (s, b) => s + (Number(lines[b]?.austin) || 0) + (Number(lines[b]?.houston) || 0),
    0,
  );

  async function save() {
    if (!date) {
      setStatus("Pick the delivery date.");
      return;
    }
    const onDate = new Set(recorded.filter((r) => r.delivery_date === date).map((r) => r.item));
    const out: PoolDeliveryLine[] = [];
    for (const b of bases) {
      const l = lines[b];
      const austinTubs = Number(l?.austin || 0);
      const houstonTubs = Number(l?.houston || 0);
      if (austinTubs + houstonTubs === 0 && !onDate.has(b)) continue;
      const dollars = Number(l?.price);
      if (austinTubs + houstonTubs > 0 && (!l?.price || !Number.isFinite(dollars))) {
        setStatus(`${b}: enter the price per tub.`);
        return;
      }
      out.push({ item: b, austinTubs, houstonTubs, unitPriceCents: Math.round((dollars || 0) * 100) });
    }
    const ack = await run(() => recordPoolDeliveryAction(date, out, note), {
      saving: "Saving…",
      done: "Delivery recorded.",
    });
    if (ack.ok) setOpen(false);
  }

  const feedback = stage || error || status;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetTrigger
        render={
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
            Record HQ delivery…
          </Button>
        }
      />
      <SheetContent className="w-full max-w-lg overflow-y-auto">
        <SheetHeader>
          <SheetTitle>HQ delivery to the Houston walk-in</SheetTitle>
          <SheetDescription>
            Tubs as HQ invoiced them to each store. Starts from the proposed order; picking a date
            already recorded loads it, and saving replaces it (0 + 0 removes a flavor).
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-4 px-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pool-date">Delivery date</Label>
            <Input id="pool-date" type="date" value={date} onChange={(e) => onDateChange(e.target.value)} />
          </div>

          <div className="grid grid-cols-[1fr_repeat(3,5rem)] items-center gap-x-2 gap-y-1.5 text-sm">
            <span className="text-xs text-muted-foreground">Flavor</span>
            <span className="text-xs text-muted-foreground">Austin</span>
            <span className="text-xs text-muted-foreground">Houston</span>
            <span className="text-xs text-muted-foreground">$ / tub</span>
            {bases.map((b) => (
              <div key={b} className="contents">
                <span>{b}</span>
                <Input
                  aria-label={`${b} Austin tubs`}
                  inputMode="decimal"
                  value={lines[b]?.austin ?? ""}
                  onChange={(e) => set(b, "austin", e.target.value)}
                />
                <Input
                  aria-label={`${b} Houston tubs`}
                  inputMode="decimal"
                  value={lines[b]?.houston ?? ""}
                  onChange={(e) => set(b, "houston", e.target.value)}
                />
                <Input
                  aria-label={`${b} price per tub`}
                  inputMode="decimal"
                  value={lines[b]?.price ?? ""}
                  onChange={(e) => set(b, "price", e.target.value)}
                />
              </div>
            ))}
            <span className="font-medium">Total</span>
            <span className="col-span-3 font-medium">{total} tubs</span>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pool-note">Note</Label>
            <Input
              id="pool-note"
              value={note}
              placeholder="e.g. invoice number, freight"
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </div>

        <SheetFooter>
          {feedback ? (
            <p className={`text-xs ${error || status ? "text-destructive" : "text-muted-foreground"}`}>
              {feedback}
            </p>
          ) : null}
          <Button disabled={isPending} onClick={() => void save()} className="min-h-11 sm:min-h-9">
            {isPending ? "Saving…" : "Save delivery"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
