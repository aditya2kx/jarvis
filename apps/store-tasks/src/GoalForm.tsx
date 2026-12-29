import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { goalProblems, PURCHASES, type Cadence, type EditScope, type Goal, type GoalKind, type Measure, type Part } from "./goalRules";
import { MANAGERS, STORES } from "./goalsMock";
import { Section } from "./parts";
import { Avatar, Button, cx, Field, Input, inputClass, Notice, Sheet } from "./ui";

/** Shift facts are the only ones with a start time to be late for. */
const SHIFTS = "Shift schedule";
const TASKS = "Store Tasks";
export const SOURCES = [SHIFTS, "Timecards", "Store hours", "Event tasks", "Sold-out items", PURCHASES, "Store Tasks", "Content tracker", "Google reviews", "Entered by hand"];

const KINDS: { id: GoalKind; label: string }[] = [
  { id: "coverage", label: "Coverage" },
  { id: "events", label: "Events" },
  { id: "stock", label: "Stock & budget" },
  { id: "tasks", label: "Tasks" },
  { id: "social", label: "Social media" },
  { id: "reviews", label: "Reviews" },
  { id: "other", label: "Other" },
];

const MEASURES: { id: Measure["kind"]; label: string }[] = [
  { id: "zero", label: "No misses" },
  { id: "atLeast", label: "At least" },
  { id: "atMost", label: "At most" },
  { id: "floor", label: "At or above" },
];

interface PartDraft {
  id: string;
  label: string;
  kind: Measure["kind"];
  target: string;
  unit: string;
  source: string;
  grace: string;
  graceDays: string;
}

const toDraft = (p: Part): PartDraft => ({
  id: p.id,
  label: p.label,
  kind: p.measure.kind,
  target: p.measure.kind === "zero" ? "" : String(p.measure.target),
  unit: p.measure.unit,
  source: p.source ?? SOURCES[0],
  grace: String(p.graceMinutes ?? 60),
  graceDays: String(p.graceDays ?? 1),
});

const toPart = (d: PartDraft): Part => ({
  id: d.id,
  label: d.label.trim(),
  source: d.source,
  measure: d.source === PURCHASES ? { kind: "atMost", target: Number(d.target), unit: "$" } : d.kind === "zero" ? { kind: "zero", unit: d.unit.trim() || "miss" } : { kind: d.kind, target: Number(d.target), unit: d.unit.trim() || "item" },
  ...(d.source === SHIFTS && d.kind === "zero" && { graceMinutes: Number(d.grace) || 0 }),
  ...(d.source === TASKS && d.kind === "zero" && { graceDays: Number(d.graceDays) || 0 }),
});

export type GoalDraft = Pick<Goal, "title" | "kind" | "cadence" | "bonus" | "rule" | "parts">;

const selectClass = cx(inputClass, "cursor-pointer appearance-none pr-8");

/** Add a goal or change one: what it pays, how often, what is measured and from where, and who has it. */
export function GoalForm({ goal, people: initialPeople, from, stopAfter, onSave, onRetire, onClose }: {
  goal?: Goal;
  /** Who has this goal today. */
  people: string[];
  onSave: (draft: GoalDraft, people: string[], shared: boolean, scope: EditScope) => void;
  onRetire?: () => void;
  /** "February 2027" / "Q1 2027" for a cadence: when the change takes effect; earlier periods keep their rules. */
  from: (cadence: Cadence) => string;
  /** "February 2027" / "Q1 2027": the last period a stopped goal still pays for. */
  stopAfter?: string;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(goal?.title ?? "");
  const [kind, setKind] = useState<GoalKind>(goal?.kind ?? "other");
  const [cadence, setCadence] = useState<Cadence>(goal?.cadence ?? "monthly");
  const [bonus, setBonus] = useState(goal ? String(goal.bonus) : "");
  const [rule, setRule] = useState(goal?.rule ?? "");
  const [parts, setParts] = useState<PartDraft[]>(
    goal?.parts.map(toDraft) ?? [{ id: `p${Date.now()}`, label: "", kind: "atLeast", target: "", unit: "", source: "Entered by hand", grace: "60", graceDays: "1" }],
  );
  const [people, setPeople] = useState(initialPeople);
  const [shared, setShared] = useState(true);
  const [scope, setScope] = useState<EditScope>("onward");
  const [tried, setTried] = useState(false);

  const draft: GoalDraft = { title: title.trim(), kind, cadence, bonus: Number(bonus), rule: rule.trim() || undefined, parts: parts.map(toPart) };
  const across = new Set(MANAGERS.filter((m) => people.includes(m.id)).map((m) => m.store)).size > 1;
  const problems = goalProblems(draft, people);
  // Who has a goal, and whether it pays by month or quarter, can't switch for one period and then switch back.
  const lasting = !goal || cadence !== goal.cadence || !shared || [...people].sort().join() !== [...initialPeople].sort().join();
  const setPart = (i: number, patch: Partial<PartDraft>) => setParts((all) => all.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const toggle = (id: string) => setPeople((all) => (all.includes(id) ? all.filter((x) => x !== id) : [...all, id]));

  return (
    <Sheet title={goal ? "Edit goal" : "New goal"} onClose={onClose} wide>
      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input autoFocus={!goal} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Catering orders" />
          </Field>
          <Field label="Type">
            <select value={kind} onChange={(e) => setKind(e.target.value as GoalKind)} className={selectClass}>
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>{k.label}</option>
              ))}
            </select>
          </Field>
          <Field label="Bonus">
            <span className="relative block">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
              <Input inputMode="numeric" value={bonus} onChange={(e) => setBonus(e.target.value.replace(/\D/g, ""))} className="pl-7 tabular-nums" placeholder="100" />
            </span>
          </Field>
          <Field label="Paid every">
            <span role="group" aria-label="Paid every" className="flex gap-1 rounded-lg bg-muted p-1">
              {(["monthly", "quarterly"] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={cadence === c}
                  onClick={() => setCadence(c)}
                  className={cx("min-h-9 flex-1 rounded-md text-sm font-medium transition", cadence === c ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground")}
                >
                  {c === "monthly" ? "Month" : "Quarter"}
                </button>
              ))}
            </span>
          </Field>
        </div>
        <Field label="Rule (optional)">
          <Input value={rule} onChange={(e) => setRule(e.target.value)} placeholder="e.g. Anything flagged can be excused with a reason." />
        </Field>

        <Section title="What is measured" action={<span className="text-xs text-muted-foreground">You pick one % for the whole goal</span>}>
          <div className="space-y-3">
            {parts.map((p, i) => (
              <div key={p.id} className="space-y-3 rounded-xl border border-border p-3">
                <div className="flex items-start gap-2">
                  <Input aria-label={`Measure ${i + 1} name`} value={p.label} onChange={(e) => setPart(i, { label: e.target.value })} placeholder="e.g. At least 4 catering orders" className="flex-1" />
                  <Button variant="ghost" aria-label={`Remove measure ${i + 1}`} disabled={parts.length === 1} onClick={() => setParts((all) => all.filter((_, j) => j !== i))} className="px-2">
                    <Trash2 className="size-4" />
                  </Button>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-[1.4fr_0.7fr_1fr_1.2fr]">
                  {p.source !== PURCHASES && (
                    <>
                      <Field label="Judged by">
                        <select value={p.kind} onChange={(e) => setPart(i, { kind: e.target.value as Measure["kind"] })} className={selectClass}>
                          {MEASURES.map((m) => (
                            <option key={m.id} value={m.id}>{m.label}</option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Target">
                        <Input
                          inputMode="decimal"
                          disabled={p.kind === "zero"}
                          value={p.kind === "zero" ? "0" : p.target}
                          onChange={(e) => setPart(i, { target: e.target.value.replace(/[^\d.]/g, "") })}
                          className="tabular-nums disabled:opacity-50"
                          placeholder="4"
                        />
                      </Field>
                      <Field label="Counted in">
                        <Input value={p.unit} onChange={(e) => setPart(i, { unit: e.target.value })} placeholder={p.kind === "zero" ? "late task" : "order"} />
                      </Field>
                    </>
                  )}
                  <Field label="Data from">
                    <select value={p.source} onChange={(e) => setPart(i, { source: e.target.value })} className={selectClass}>
                      {SOURCES.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </Field>
                </div>
                {p.source === PURCHASES && (
                  <label className="flex flex-wrap items-center gap-2 text-[14px]">
                    Spend up to $
                    <span className="w-24"><Input inputMode="numeric" aria-label="Budget in dollars" value={p.target} onChange={(e) => setPart(i, { target: e.target.value.replace(/\D/g, "").slice(0, 6) })} className="min-h-9 text-center tabular-nums" /></span>
                    a {cadence === "monthly" ? "month" : "quarter"}
                  </label>
                )}
                {p.source === SHIFTS && p.kind === "zero" && (
                  <label className="flex flex-wrap items-center gap-2 text-[14px]">
                    Starting up to
                    <span className="w-16"><Input inputMode="numeric" aria-label="Late start grace in minutes" value={p.grace} onChange={(e) => setPart(i, { grace: e.target.value.replace(/\D/g, "").slice(0, 3) })} className="min-h-9 text-center tabular-nums" /></span>
                    minutes late is fine
                  </label>
                )}
                {p.source === TASKS && p.kind === "zero" && (
                  <label className="flex flex-wrap items-center gap-2 text-[14px]">
                    Finishing up to
                    <span className="w-16"><Input inputMode="numeric" aria-label="Days after the due date that are fine" value={p.graceDays} onChange={(e) => setPart(i, { graceDays: e.target.value.replace(/\D/g, "").slice(0, 2) })} className="min-h-9 text-center tabular-nums" /></span>
                    days after the due date is fine
                  </label>
                )}
              </div>
            ))}
            <Button variant="outline" onClick={() => setParts((all) => [...all, { id: `p${Date.now()}`, label: "", kind: "atLeast", target: "", unit: "", source: "Entered by hand", grace: "60", graceDays: "1" }])}>
              <Plus className="size-4" />
              Add a measure
            </Button>
          </div>
        </Section>

        <Section title="Who has this goal">
          <div className="grid gap-2 sm:grid-cols-3">
            {MANAGERS.map((m) => (
              <label key={m.id} className={cx("flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border px-3 transition", people.includes(m.id) ? "border-primary bg-primary/5" : "border-border hover:bg-muted/60")}>
                <input type="checkbox" checked={people.includes(m.id)} onChange={() => toggle(m.id)} className="size-5 accent-[var(--primary)]" />
                <Avatar id={m.id} name={m.name} size="sm" />
                <span className="min-w-0">
                  <span className="block truncate text-[14px] font-medium">{m.name}</span>
                  <span className="block text-[12px] text-muted-foreground">{STORES.find((s) => s.id === m.store)?.name}</span>
                </span>
              </label>
            ))}
          </div>
          {people.length > 1 && (
            <div className="mt-3 space-y-2">
              <span role="group" aria-label="How they have it" className="flex gap-1 rounded-lg bg-muted p-1">
                {[true, false].map((s) => (
                  <button
                    key={String(s)}
                    type="button"
                    aria-pressed={shared === s}
                    onClick={() => setShared(s)}
                    className={cx("min-h-10 flex-1 rounded-md text-sm font-medium transition", shared === s ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground")}
                  >
                    {s ? "One shared goal" : "One each"}
                  </button>
                ))}
              </span>
              <p className="text-[13px] text-muted-foreground">
                {shared
                  ? `Everyone works on the same goal${across ? " across stores, and sees both stores' items in it" : ""}: one set of facts, comments and excuses, and one payout %.`
                  : "Each person has their own copy, with separate comments, excuses and payout %."}{" "}
                Each of them can earn the full bonus.
              </p>
            </div>
          )}
        </Section>

        {goal ? (
          <Section title="Apply changes to">
            {!lasting && (
              <span role="group" aria-label="Apply changes to" className="flex gap-1 rounded-lg bg-muted p-1">
                {(["onward", "once"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={scope === s}
                    onClick={() => setScope(s)}
                    className={cx("min-h-10 flex-1 rounded-md px-2 text-sm font-medium transition", scope === s ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground")}
                  >
                    {s === "once" ? `Only ${from(cadence)}` : `All future ${cadence === "monthly" ? "months" : "quarters"}`}
                  </button>
                ))}
              </span>
            )}
            <p className="mt-2 text-[13px] text-muted-foreground">
              {lasting || scope === "onward" ? `${from(cadence)} and every ${cadence === "monthly" ? "month" : "quarter"} after it.` : `The goal goes back to how it is now after ${from(cadence)}.`} Earlier ones don't change.
            </p>
          </Section>
        ) : (
          <p className="text-[13px] text-muted-foreground">Starts {from(cadence)}.</p>
        )}
        {tried && problems.length > 0 && (
          <Notice tone="error">
            {problems.map((p) => (
              <span key={p} className="block">{p}</span>
            ))}
          </Notice>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {onRetire ? (
            <Button variant="danger" onClick={onRetire}>
              <Trash2 className="size-4" />
              Stop after {stopAfter}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button
              onClick={() => {
                setTried(true);
                if (!problems.length) onSave(draft, people, shared, lasting ? "onward" : scope);
              }}
            >
              {goal ? "Save goal" : "Add goal"}
            </Button>
          </div>
        </div>
      </div>
    </Sheet>
  );
}
