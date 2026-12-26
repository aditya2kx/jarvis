"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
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
import { savePremiumPayRuleAction } from "@/app/payroll/actions";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { formatCents, formatDateTime } from "@/lib/format";
import { formatRuleDates, rateCentsFromInput, ruleProblems, type PremiumPayRule } from "@/lib/payroll/premium-pay";

/** Add a premium pay rule, or (with `rule`) edit or delete one and see its history. */
export function PremiumPayDrawer({
  today,
  rule,
  storeName,
}: {
  today: string;
  rule?: PremiumPayRule;
  storeName: string;
}) {
  const router = useRouter();
  const editing = Boolean(rule);
  const initial = () => ({
    label: rule?.label ?? "",
    startDate: rule?.startDate ?? today,
    endDate: rule?.endDate ?? today,
    rate: rule ? (rule.rateCents / 100).toFixed(2) : "",
    note: rule?.note ?? "",
  });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { run, isPending: pending, stage, error } = useConsoleAction();
  const set = (patch: Partial<ReturnType<typeof initial>>) => setForm((f) => ({ ...f, ...patch }));

  const details = () => ({
    label: form.label,
    startDate: form.startDate,
    endDate: form.endDate,
    rateCents: rateCentsFromInput(form.rate),
    note: form.note,
  });

  function send(intent: "create" | "update" | "delete") {
    const d = details();
    const problems = intent === "delete" ? [] : ruleProblems(d);
    setProblem(problems.length ? problems.join(" ") : null);
    if (problems.length) return;
    void run(() => savePremiumPayRuleAction(intent, d, rule?.ruleId), {
      saving: intent === "delete" ? "Deleting…" : "Saving…",
      queued: "Rule saved — pay for its past dates is being recalculated.",
    }).then((ack) => {
      if (!ack.ok) return;
      setOpen(false);
      router.refresh();
    });
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) {
          setForm(initial());
          setConfirmDelete(false);
          setProblem(null);
        }
      }}
    >
      <SheetTrigger
        render={
          editing ? (
            <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-7">
              Edit
            </Button>
          ) : (
            <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
              Add premium pay…
            </Button>
          )
        }
      />
      <SheetContent className="w-full max-w-lg overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{editing ? "Edit premium pay" : "Premium pay"}</SheetTitle>
          <SheetDescription>
            Everyone who works these dates at {storeName} is paid at least this hourly rate. Anyone
            already paid more keeps their rate, salaried staff are not included, and it replaces the
            solo rate on those days rather than adding to it. The ADP draft keys it as its own rate
            line.
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-4 px-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pp-label">Name</Label>
            <Input
              id="pp-label"
              placeholder="Holiday 2026"
              value={form.label}
              onChange={(e) => set({ label: e.target.value })}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pp-start">First date</Label>
              <Input
                id="pp-start"
                type="date"
                value={form.startDate}
                onChange={(e) =>
                  set({
                    startDate: e.target.value,
                    endDate: form.endDate < e.target.value ? e.target.value : form.endDate,
                  })
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pp-end">Last date</Label>
              <Input
                id="pp-end"
                type="date"
                min={form.startDate}
                value={form.endDate}
                onChange={(e) => set({ endDate: e.target.value })}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pp-rate">Hourly rate ($)</Label>
            <Input
              id="pp-rate"
              type="number"
              inputMode="decimal"
              min={1}
              step="0.01"
              placeholder="18.25"
              value={form.rate}
              onChange={(e) => set({ rate: e.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pp-note">Note (optional)</Label>
            <Input
              id="pp-note"
              placeholder="Announced to staff on Dec 20"
              value={form.note}
              onChange={(e) => set({ note: e.target.value })}
            />
          </div>

          {problem || error ? (
            <p role="alert" className="text-sm text-destructive">
              {problem ?? error}
            </p>
          ) : pending && stage ? (
            <p role="status" className="text-sm text-muted-foreground">
              {stage}
            </p>
          ) : null}

          {rule && rule.history.length ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-sm font-medium">History</p>
              <ul className="flex flex-col divide-y rounded-md border text-xs">
                {rule.history.map((v) => (
                  <li key={v.created_at} className="flex flex-col gap-0.5 px-3 py-2">
                    <span className="tabular-nums">
                      {formatRuleDates(v.start_date, v.end_date)} ·{" "}
                      {formatCents(Number(v.rate_cents))}/h · {v.label}
                      {v.deleted ? " · deleted" : ""}
                    </span>
                    <span className="text-muted-foreground">
                      {v.created_by ?? "unknown"} · {formatDateTime(v.created_at)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <SheetFooter>
          <Button
            onClick={() => send(editing ? "update" : "create")}
            disabled={pending}
            className="min-h-11 sm:min-h-9"
          >
            {pending ? "Saving…" : editing ? "Save" : "Add premium pay"}
          </Button>
          {editing ? (
            <Button
              variant={confirmDelete ? "destructive" : "outline"}
              onClick={() => (confirmDelete ? send("delete") : setConfirmDelete(true))}
              disabled={pending}
              className="min-h-11 sm:min-h-9"
            >
              {confirmDelete ? "Tap again to delete" : "Delete rule"}
            </Button>
          ) : null}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
