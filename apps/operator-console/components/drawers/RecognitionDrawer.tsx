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
import { EmployeeCombobox } from "@/components/filters/EmployeeCombobox";
import type { RecognitionBonusRow } from "@/lib/bq/queries";
import { awardMonthForPeriod } from "@/lib/recognition/month";
import { addRecognitionBonusAction } from "@/app/payroll/actions";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";

// A recognition bonus is a richer, less-frequent write (period + employee +
// dollar amount + reason) — drawer, not inline, per the write-UX hybrid
// pattern. Amount is entered in dollars and converted to integer cents in
// the server action (migration 033's amount_cents invariant).
export function RecognitionDrawer({
  defaultPayPeriod,
  existing,
  employees,
}: {
  /** `YYYY-MM-DD..YYYY-MM-DD` from the page Period selector. */
  defaultPayPeriod: string;
  employees: string[];
  existing: RecognitionBonusRow[];
}) {
  const [open, setOpen] = useState(false);
  const [payPeriod, setPayPeriod] = useState(defaultPayPeriod);
  const [employee, setEmployee] = useState("");
  const [award, setAward] = useState("Other");
  const [month, setMonth] = useState("");
  const [tagOnly, setTagOnly] = useState(false);
  const saved = existing.find(r => r.employee === employee);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const { isPending, stage, error, run } = useConsoleAction();

  function changeOpen(next: boolean) {
    setOpen(next);
    if (next) {
      setStatus(null);
      setPayPeriod(defaultPayPeriod);
      setEmployee("");
      setAmount("");
      setReason("");
      setAward("Other");
      setMonth(awardMonthForPeriod(defaultPayPeriod.slice(-10)));
      setTagOnly(false);
    }
  }

  async function handleSubmit() {
    const n = Number(amount);
    if (!employee.trim() || !payPeriod.trim() || Number.isNaN(n) || n <= 0) {
      setStatus("Employee, pay period, and a positive amount are required.");
      return;
    }
    const ack = await run(
      () => addRecognitionBonusAction(payPeriod.trim(), employee.trim(), n, reason.trim(), award, month, tagOnly),
      { saving: "Saving…", done: "Saved." },
    );
    if (ack.ok) {
      setOpen(false);
      setEmployee("");
      setAmount("");
      setReason("");
      setStatus(null);
    }
  }

  const feedback = stage || error || status;

  return (
    <Sheet open={open} onOpenChange={changeOpen}>
      <SheetTrigger render={<Button variant="outline" size="sm">Add or tag recognition bonus…</Button>} />
      <SheetContent className="w-full max-w-lg overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Recognition bonus</SheetTitle>
          <SheetDescription>
            Manual bonus, separate from the automated Google-review bonus below —
            reconciled against the ADP bonus earnings line.
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-4 px-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rec-period">Pay period</Label>
            <Input
              id="rec-period"
              placeholder="2026-07-13..2026-07-26"
              value={payPeriod}
              onChange={(e) => setPayPeriod(e.target.value)}
              readOnly
              className="bg-muted/40"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rec-employee">Employee</Label>
            <EmployeeCombobox
              id="rec-employee"
              value={employee}
              options={[...new Set([...employees, ...existing.map(row => row.employee)])]}
              onChange={(name) => {
                setEmployee(name);
                const row = existing.find(r => r.employee === name);
                setTagOnly(Boolean(row));
                setAmount(row ? String(row.amount_cents / 100) : "");
                setReason(row?.reason ?? "");
                setAward(row?.award_type ?? "Other");
                setMonth(row?.award_month ?? awardMonthForPeriod(payPeriod.slice(-10)));
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rec-award">Award</Label>
            <select id="rec-award" className="rounded-md border bg-background p-2 text-sm" value={award} onChange={e => setAward(e.target.value)}>
              <option value="Other">Other (not announced)</option>
              <option>MVP</option>
              <option>High Five</option>
            </select>
            {award !== "Other" && <>
              <Label htmlFor="rec-month">Award month · Monthly recognition</Label>
              <Input id="rec-month" type="month" value={month} onChange={e => setMonth(e.target.value)} />
            </>}
            {saved && <label className="text-sm">
              <input type="checkbox" checked={tagOnly} onChange={e => setTagOnly(e.target.checked)} /> Only update the award on this existing bonus
            </label>}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rec-amount">Amount ($)</Label>
            <Input
              id="rec-amount" readOnly={tagOnly}
              type="number"
              min={0}
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rec-reason">Reason</Label>
            <Input id="rec-reason" readOnly={tagOnly} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>

          {feedback ? (
            <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}>
              {feedback}
            </p>
          ) : null}
        </div>

        <SheetFooter>
          <Button onClick={() => void handleSubmit()} disabled={isPending}>
            {isPending ? "Saving…" : tagOnly ? "Save award only" : "Save bonus"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
