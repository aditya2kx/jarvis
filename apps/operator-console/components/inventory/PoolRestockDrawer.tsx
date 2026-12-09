"use client";

import { useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  movePoolDateAction,
  recordPoolDeliveryAction,
  registerPoolDateAction,
  removePoolDateAction,
  resetPoolDateAction,
  setPoolPinsAction,
} from "@/app/inventory/actions";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { formatDate } from "@/lib/format";
import type { PoolDeliveryRow } from "@/lib/bq/queries";
import type { PoolDeliveryLine } from "@/lib/bq/writes";

export type PoolRestockAction =
  | "add-actuals"
  | "edit-estimates"
  | "register-only"
  | "reset-to-estimated"
  | "move-date"
  | "remove-date";

const ACTION_LABELS: Record<PoolRestockAction, string> = {
  "add-actuals": "Add / update actuals",
  "edit-estimates": "Edit estimates (pin tubs)",
  "register-only": "Register date only (estimated)",
  "reset-to-estimated": "Reset to estimated",
  "move-date": "Move date",
  "remove-date": "Remove date",
};

export interface PoolSlotInfo {
  date: string;
  recorded: boolean;
  /** Per base: the order shown in the table and where it came from. */
  tubs: Record<string, { tubs: number; source: "Estimated" | "Manual" | "Actuals" }>;
  /** Per base: the proposed order split between the stores. */
  split: Record<string, { austin: number; houston: number }>;
}

type Line = { austin: string; houston: string; price: string };
type Pin = { mode: "estimated" | "manual"; tubs: string };

/**
 * Restock for the Texas pool, with the same actions as Austin's Restock plus the Order tubs
 * editor: actuals are HQ deliveries as invoiced per store; estimates can be pinned per base.
 */
export function PoolRestockDrawer(props: Props) {
  // Mounted only while open, so each opening starts from its own initial action and date.
  return props.open ? <RestockForm {...props} /> : null;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: { action: PoolRestockAction; date: string };
  bases: readonly string[];
  slots: PoolSlotInfo[];
  recorded: PoolDeliveryRow[];
  prices: Record<string, number>;
}

function RestockForm({
  onOpenChange,
  initial,
  bases,
  slots,
  recorded,
  prices,
}: Props) {
  const [action, setAction] = useState<PoolRestockAction>(initial.action);
  const [date, setDate] = useState(initial.date);
  const [toDate, setToDate] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<Record<string, Line>>(() => linesFor(initial.date));
  const [pins, setPins] = useState<Record<string, Pin>>(() => pinsFor(initial.date));
  const [confirmed, setConfirmed] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const { isPending, stage, error, run } = useConsoleAction();

  const slot = slots.find((s) => s.date === date);
  const pickable = slots.map((s) => s.date);

  function linesFor(d: string): Record<string, Line> {
    const onDate = recorded.filter((r) => r.delivery_date === d);
    const info = slots.find((s) => s.date === d);
    return Object.fromEntries(
      bases.map((b) => {
        const r = onDate.find((x) => x.item === b);
        const price = r?.unit_price_cents ?? prices[b];
        return [
          b,
          {
            austin: String(r ? r.austin_tubs : (info?.split[b]?.austin ?? 0)),
            houston: String(r ? r.houston_tubs : (info?.split[b]?.houston ?? 0)),
            price: price == null ? "" : String(Number(price) / 100),
          },
        ];
      }),
    );
  }

  function pinsFor(d: string): Record<string, Pin> {
    const info = slots.find((s) => s.date === d);
    return Object.fromEntries(
      bases.map((b) => {
        const t = info?.tubs[b];
        return [b, { mode: t?.source === "Manual" ? "manual" : "estimated", tubs: String(t?.tubs ?? 0) } as Pin];
      }),
    );
  }

  function onDate(d: string) {
    setDate(d);
    setConfirmed(false);
    setLines(linesFor(d));
    setPins(pinsFor(d));
  }

  const total = bases.reduce(
    (s, b) => s + (Number(lines[b]?.austin) || 0) + (Number(lines[b]?.houston) || 0),
    0,
  );

  async function submit() {
    setStatus(null);
    if (!date) {
      setStatus("Pick a delivery date.");
      return;
    }
    if (action === "add-actuals") {
      const had = new Set(recorded.filter((r) => r.delivery_date === date).map((r) => r.item));
      const out: PoolDeliveryLine[] = [];
      for (const b of bases) {
        const l = lines[b];
        const austinTubs = Number(l?.austin || 0);
        const houstonTubs = Number(l?.houston || 0);
        if (austinTubs + houstonTubs === 0 && !had.has(b)) continue;
        const dollars = Number(l?.price);
        if (austinTubs + houstonTubs > 0 && (!l?.price || !Number.isFinite(dollars))) {
          setStatus(`${b}: enter the price per tub.`);
          return;
        }
        out.push({ item: b, austinTubs, houstonTubs, unitPriceCents: Math.round((dollars || 0) * 100) });
      }
      const ack = await run(() => recordPoolDeliveryAction(date, out, note), { saving: "Saving…", done: "Saved." });
      if (ack.ok) onOpenChange(false);
      return;
    }
    if (action === "edit-estimates") {
      const rows = bases.map((b) => {
        const p = pins[b];
        return { item: b, tubs: p?.mode === "manual" ? Number(p.tubs) : null };
      });
      const ack = await run(() => setPoolPinsAction(date, rows), { saving: "Saving…", done: "Pins saved." });
      if (ack.ok) onOpenChange(false);
      return;
    }
    if (action === "move-date" && !toDate) {
      setStatus("Pick the new delivery date.");
      return;
    }
    if (action === "remove-date" && !confirmed) {
      setStatus("Confirm removal before submitting.");
      return;
    }
    const call = {
      "register-only": () => registerPoolDateAction(date),
      "reset-to-estimated": () => resetPoolDateAction(date),
      "move-date": () => movePoolDateAction(date, toDate),
      "remove-date": () => removePoolDateAction(date),
    }[action];
    const ack = await run(call, { saving: "Saving…", done: "Done." });
    if (ack.ok) onOpenChange(false);
  }

  const needsExistingDate = action !== "register-only" && action !== "add-actuals";
  const feedback = stage || error || status;
  const setLine = (b: string, k: keyof Line, v: string) =>
    setLines((prev) => ({ ...prev, [b]: { ...prev[b], [k]: v } }));

  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>Restock — Texas pool</SheetTitle>
          <SheetDescription>
            HQ deliveries to the Houston walk-in for both stores. Add actuals as HQ invoiced them,
            pin estimated tubs, or move / remove a date — nothing saves until you submit.
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
          <div className="flex flex-col gap-1.5">
            <Label>Action</Label>
            <Select
              value={action}
              onValueChange={(v) => {
                setAction(v as PoolRestockAction);
                setStatus(null);
                setConfirmed(false);
              }}
            >
              <SelectTrigger className="h-10">
                <SelectValue>{(v: string | null) => (v ? ACTION_LABELS[v as PoolRestockAction] : "Select action")}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {Object.entries(ACTION_LABELS).map(([value, label]) => (
                  <SelectItem key={value} value={value} disabled={value !== "register-only" && value !== "add-actuals" && pickable.length === 0}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pool-date">
              {action === "move-date" ? "Current date" : action === "remove-date" ? "Date to remove" : "Delivery date"}
            </Label>
            {needsExistingDate ? (
              <Select value={date} onValueChange={(v) => onDate(v ?? "")}>
                <SelectTrigger className="h-10">
                  <SelectValue placeholder="Select date" />
                </SelectTrigger>
                <SelectContent>
                  {slots.map((s) => (
                    <SelectItem key={s.date} value={s.date}>
                      {formatDate(s.date)}
                      {s.recorded ? " · Actuals" : " · Estimated"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input id="pool-date" type="date" className="h-10" value={date} onChange={(e) => onDate(e.target.value)} />
            )}
          </div>

          {action === "move-date" ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pool-to">New delivery date</Label>
              <Input id="pool-to" type="date" className="h-10" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </div>
          ) : null}

          {action === "remove-date" ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-4 accent-foreground"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              <span>
                Remove this date from the schedule{slot?.recorded ? " and clear its recorded delivery" : ""}. Every
                change is kept in the history table.
              </span>
            </label>
          ) : null}

          {action === "add-actuals" ? (
            <>
              <div className="grid grid-cols-[1fr_repeat(3,5rem)] items-center gap-x-2 gap-y-1.5 text-sm">
                <span className="text-xs text-muted-foreground">Base</span>
                <span className="text-xs text-muted-foreground">Austin</span>
                <span className="text-xs text-muted-foreground">Houston</span>
                <span className="text-xs text-muted-foreground">$ / tub</span>
                {bases.map((b) => (
                  <div key={b} className="contents">
                    <span>{b}</span>
                    <Input aria-label={`${b} Austin tubs`} className="h-10" inputMode="decimal" value={lines[b]?.austin ?? ""} onChange={(e) => setLine(b, "austin", e.target.value)} />
                    <Input aria-label={`${b} Houston tubs`} className="h-10" inputMode="decimal" value={lines[b]?.houston ?? ""} onChange={(e) => setLine(b, "houston", e.target.value)} />
                    <Input aria-label={`${b} price per tub`} className="h-10" inputMode="decimal" value={lines[b]?.price ?? ""} onChange={(e) => setLine(b, "price", e.target.value)} />
                  </div>
                ))}
                <span className="font-medium">Total</span>
                <span className="col-span-3 font-medium">{total} tubs</span>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="pool-note">Note</Label>
                <Input id="pool-note" className="h-10" value={note} placeholder="e.g. invoice number, freight" onChange={(e) => setNote(e.target.value)} />
              </div>
            </>
          ) : null}

          {action === "edit-estimates" ? (
            <div className="flex flex-col gap-2">
              {slot?.recorded ? (
                <p className="text-xs text-muted-foreground">
                  This date has recorded actuals — use Add / update actuals to change them.
                </p>
              ) : (
                bases.map((b) => {
                  const p = pins[b] ?? { mode: "estimated", tubs: "0" };
                  return (
                    <div key={b} className="flex flex-wrap items-end gap-2 rounded-md border border-border/60 p-2">
                      <div className="min-w-[6rem] flex-1">
                        <Label className="text-xs text-muted-foreground">{b}</Label>
                        <p className="text-xs text-muted-foreground">Now: {slot?.tubs[b]?.tubs ?? 0} · {slot?.tubs[b]?.source ?? "Estimated"}</p>
                      </div>
                      <div className="w-[8.5rem]">
                        <Label className="text-xs text-muted-foreground">Mode</Label>
                        <Select value={p.mode} onValueChange={(v) => v && setPins((prev) => ({ ...prev, [b]: { ...p, mode: v as Pin["mode"] } }))}>
                          <SelectTrigger className="h-10">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="estimated">Estimated</SelectItem>
                            <SelectItem value="manual">Manual</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="w-20">
                        <Label className="text-xs text-muted-foreground">Tubs</Label>
                        <Input
                          type="number"
                          min={0}
                          step={1}
                          className="h-10"
                          disabled={p.mode !== "manual"}
                          aria-label={`${b} tubs`}
                          value={p.tubs}
                          onChange={(e) => setPins((prev) => ({ ...prev, [b]: { ...p, tubs: e.target.value } }))}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : null}

          {feedback ? (
            <p className={`text-sm ${error || status ? "text-destructive" : "text-muted-foreground"}`}>{feedback}</p>
          ) : null}
        </div>

        <SheetFooter className="gap-2 border-t border-border/60 pt-3">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={isPending} className="h-10">
            {isPending ? "Saving…" : action === "remove-date" ? "Remove" : action === "move-date" ? "Move" : "Submit"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
