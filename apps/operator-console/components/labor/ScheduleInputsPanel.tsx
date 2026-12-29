"use client";

import { resolveShiftSet, starterSet } from "@/lib/labor/fixed-shifts";
import { paidHours } from "@/lib/labor/shift-draft";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Check,
  ChevronDown,
  GripVertical,
  History,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { saveScheduleRulesAction } from "@/app/labor/actions";
import { NewHireTrainingRules } from "@/components/labor/NewHireTrainingRules";
import type { TrainingStatus } from "@/lib/labor/new-hire-training";
import { FIRST_MONTH_FROM, type FirstMonth } from "@/lib/labor/first-month";
import { chicagoTodayIso, shiftCalendarDate } from "@/lib/filters/range";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { capLabel, type WeekCap } from "@/lib/labor/demand-trend";
import type { SoloHistory } from "@/lib/labor/hard-cap";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ALL_DAYS,
  DAY_NAMES,
  dayRuleConflicts,
  daysLabel,
  minToTime,
  moveItem,
  staffedWindow,
  uncoveredWindows,
  timeToMin,
  type DayRule,
  type HoursChange,
  type DeliveryMode,
  type RulesVersion,
  type ScheduleRules,
  type StaffingBasics,
  type StaffRule,
  type StaffRuleKind,
  type ShiftSet,
  type ShiftSlot,
  type StoreHours,
  type OpenHours,
  type TimeWindow,
  type TrainingRules,
} from "@/lib/labor/schedule-inputs";
import { cn } from "@/lib/utils";

const DELIVERY: { value: DeliveryMode; label: string }[] = [
  { value: "any", label: "Delivery days too" },
  { value: "skip", label: "Except delivery days" },
  { value: "only", label: "Only delivery days" },
];

const chip = (on: boolean) =>
  cn(
    "h-7 rounded-md border text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    on
      ? "border-primary bg-primary/15 text-foreground"
      : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
  );

type RowRule = Omit<DayRule, "people"> & { people: number | null };

/** One "else" row per uncovered window: what the order-based need covers today, shaped like a rule. */
function elseRows(dayRules: DayRule[], staffing: StaffingBasics, hours: StoreHours | null): RowRule[] {
  const ids = new Set(dayRules.map((r) => r.id));
  const out = uncoveredWindows(dayRules, staffing, hours);
  return out.flatMap((u) =>
    u.groups.flatMap((g) =>
      g.windows.map(([fromMin, toMin]): RowRule => {
        const delivery: DeliveryMode = u.deliveryDays
          ? "only"
          : out.length > 1
            ? "skip"
            : "any";
        let id = `else-${delivery}-${g.days.join("")}-${fromMin}-${toMin}`;
        while (ids.has(id)) id += "~";
        return { id, days: g.days, delivery, fromMin, toMin, people: null };
      }),
    ),
  );
}

/** Drag (grip) or ↑/↓ on the focused grip to reorder a list of rows. */
function useReorder<T>(items: T[], onReorder: (next: T[]) => void) {
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const end = () => {
    setDrag(null);
    setOver(null);
  };
  const move = (from: number, to: number) => {
    if (to >= 0 && to < items.length && from !== to)
      onReorder(moveItem(items, from, to));
  };
  return {
    isDropTarget: (i: number) => drag != null && over === i && drag !== i,
    handle: (i: number) => ({
      draggable: true,
      onDragStart: (e: React.DragEvent<HTMLElement>) => {
        setDrag(i);
        e.dataTransfer.effectAllowed = "move";
        const row = e.currentTarget.closest("[data-reorder-row]");
        if (row) e.dataTransfer.setDragImage(row, 12, 14);
      },
      onDragEnd: end,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        move(i, i + (e.key === "ArrowUp" ? -1 : 1));
      },
    }),
    row: (i: number) => ({
      "data-reorder-row": "",
      onDragOver: (e: React.DragEvent) => {
        if (drag == null) return;
        e.preventDefault();
        setOver(i);
      },
      onDrop: (e: React.DragEvent) => {
        if (drag == null) return;
        e.preventDefault();
        move(drag, i);
        end();
      },
    }),
  };
}

function DragHandle({
  label,
  ...props
}: { label: string } & React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      aria-label={label}
      title="Drag to reorder — or focus and press ↑ / ↓"
      className="flex h-7 w-5 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
      {...props}
    >
      <GripVertical className="size-3.5" />
    </button>
  );
}

function DayRuleRow({
  rule: r,
  label,
  ghost,
  autoHint,
  onPatch,
  onRemove,
  handle,
  rowProps,
  dropTarget,
  children,
}: {
  handle?: React.ReactNode;
  rowProps?: Record<string, unknown>;
  dropTarget?: boolean;
  rule: RowRule;
  label: string;
  ghost: boolean;
  autoHint: string;
  onPatch: (patch: Partial<DayRule>) => void;
  onRemove?: () => void;
  children?: React.ReactNode;
}) {
  const clashing = Boolean(
    children && (Array.isArray(children) ? children.length : true),
  );
  return (
    <div
      {...rowProps}
      className={cn(
        "flex flex-col gap-1 rounded-md transition-shadow",
        clashing && "border border-destructive/50 bg-destructive/5 px-2 py-1.5",
        ghost && "border border-dashed border-border px-2 py-1.5",
        dropTarget && "ring-2 ring-primary/50",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {handle ?? <span className="w-5 shrink-0" aria-hidden />}
        <span
          className={cn(
            "w-8 text-right text-xs tabular-nums",
            ghost ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        >
          {label}
        </span>
        <DayPicker days={r.days} onChange={(days) => onPatch({ days })} />
        <Select
          value={r.delivery}
          onValueChange={(v) => v && onPatch({ delivery: v as DeliveryMode })}
        >
          <SelectTrigger
            className="h-7 w-44 text-xs"
            aria-label="Delivery days"
          >
            <SelectValue>
              {(v: DeliveryMode) => DELIVERY.find((d) => d.value === v)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {DELIVERY.map((d) => (
              <SelectItem key={d.value} value={d.value}>
                {d.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <TimeInput
          value={r.fromMin}
          onChange={(v) => onPatch({ fromMin: v })}
          label="From"
        />
        <span className="text-xs text-muted-foreground">to</span>
        <TimeInput
          value={r.toMin}
          onChange={(v) => onPatch({ toMin: v })}
          label="To"
        />
        <Input
          type="number"
          min={0}
          value={r.people ?? ""}
          placeholder="auto"
          title={r.people == null ? autoHint : undefined}
          onChange={(e) =>
            e.target.value !== "" &&
            onPatch({ people: Math.max(0, Number(e.target.value)) })
          }
          className="h-7 w-16 text-xs tabular-nums"
          aria-label="People"
        />
        <span className="text-xs text-muted-foreground">people</span>
        {onRemove ? (
          <RemoveButton label="Remove day rule" onClick={onRemove} />
        ) : (
          <span className="w-7" aria-hidden />
        )}
      </div>
      {children}
    </div>
  );
}

/** Toggle any set of weekdays; the last selected day can't be turned off. */
function DayPicker({
  days,
  onChange,
}: {
  days: number[];
  onChange: (days: number[]) => void;
}) {
  const label = daysLabel(days);
  return (
    <div
      className="flex items-center gap-1"
      role="group"
      aria-label={`Days: ${label}`}
    >
      {DAY_NAMES.map((name, d) => {
        const on = days.includes(d);
        return (
          <button
            key={name}
            type="button"
            aria-pressed={on}
            aria-label={name}
            title={
              on && days.length === 1 ? "A rule needs at least one day" : name
            }
            onClick={() => {
              if (on && days.length === 1) return;
              onChange(on ? days.filter((x) => x !== d) : [...days, d].sort());
            }}
            className={cn(chip(on), "w-9 px-0 tabular-nums")}
          >
            {name.slice(0, 2)}
          </button>
        );
      })}
    </div>
  );
}

const KINDS: { value: StaffRuleKind; label: string; unit: string; initial: number }[] = [
  { value: "target_week_hours", label: "About … hours / week", unit: "h / week", initial: 30 },
  { value: "min_week_hours", label: "At least … hours / week", unit: "h / week", initial: 10 },
  { value: "max_day_hours", label: "At most … hours / day", unit: "h / day · longest shift for this person", initial: 9 },
  { value: "min_shifts_per_week", label: "At least … shifts / week", unit: "shifts / week · replaces Everyone", initial: 2 },
  { value: "max_shifts_per_week", label: "At most … shifts / week", unit: "shifts / week", initial: 2 },
  { value: "max_shifts_per_period", label: "At most … shifts / pay period", unit: "shifts / pay period", initial: 1 },
  { value: "last_day", label: "Last working day", unit: "not drafted after this day", initial: 0 },
  { value: "unavailable", label: "Unavailable on dates", unit: "not drafted these days · until they can mark it in ADP", initial: 0 },
  { value: "shift_windows", label: "Shifts must fit within", unit: "each shift fits inside one window", initial: 0 },
];
const isDateKind = (k: StaffRuleKind) => k === "last_day" || k === "unavailable";
/** Fields a rule of `kind` starts with (dates from today; shift windows every day, 9 AM–5 PM). */
const kindDefaults = (k: StaffRuleKind, r?: StaffRule): Partial<StaffRule> =>
  isDateKind(k) && !r?.date
    ? { date: todayCt() }
    : k === "shift_windows" && !r?.windows?.length
      ? { days: [...ALL_DAYS], windows: [{ fromMin: 9 * 60, toMin: 17 * 60 }] }
      : {};
const todayCt = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const kindOrder = (k: StaffRuleKind) => KINDS.findIndex((x) => x.value === k);
const valueMax = (k: StaffRuleKind) => (k === "max_day_hours" ? 16 : k === "min_shifts_per_week" || k === "max_shifts_per_week" ? 7 : 80);

/** Staff rules per person (A–Z, rule types in a fixed order); each unassigned rule on its own. */
function staffGroups(rules: StaffRule[]): [string, StaffRule[]][] {
  const named = new Map<string, StaffRule[]>();
  const blank: [string, StaffRule[]][] = [];
  for (const r of rules) {
    if (!r.employee) blank.push(["", [r]]);
    else named.set(r.employee, [...(named.get(r.employee) ?? []), r]);
  }
  return [
    ...[...named.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([n, list]): [string, StaffRule[]] => [n, list.sort((x, y) => kindOrder(x.kind) - kindOrder(y.kind))]),
    ...blank,
  ];
}

function dayLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function savedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function whoSaved(email: string): string {
  return email.split("@")[0] ?? email;
}

function clock(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
}

/** "Every day 9 AM–6 PM" / "Weekdays 7 AM–8 PM · Sat, Sun 8 AM–6 PM · closed …". */
function hoursLabel(days: ([number, number] | null)[]): string {
  const groups = new Map<string, number[]>();
  days.forEach((d, i) => {
    const key = d ? `${clock(d[0])}–${clock(d[1])}` : "closed";
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  return [...groups].map(([hours, ds]) => `${daysLabel(ds)} ${hours}`).join(" · ");
}

const spans = (days: OpenHours[]) => days.map((d): [number, number] | null => (d ? [d.openMin, d.closeMin] : null));

function trainingSummary(t: TrainingRules): string {
  if (!t.experienced.length) return "";
  const marked = t.trained.length ? `, ${t.trained.length} marked trained` : "";
  const need = t.countTowardNeed ? "" : ", on top of need";
  return ` · new hires: ${t.openShifts} openers + ${t.closeShifts} closers + ${t.midShifts} mid${t.midShifts === 1 ? "" : "s"} beside ${t.experienced.length} experienced${marked}${need}`;
}

function staffingSummary(s: StaffingBasics): string {
  return `${s.autoOrdersPerPerson ? "orders/person from history" : `${s.ordersPerPerson} orders/person`} · min ${s.minPeople}${s.soloMaxOrders != null ? ` · alone only ≤${s.soloMaxOrders} orders/h for ≥${s.soloMinMin}m` : ""}${s.laborCapPct != null ? ` · ${s.hardCap ? "hard " : ""}cap ${Math.round(s.laborCapPct * 100)}% of sales` : s.capHoursWeek != null ? ` · ${s.hardCap ? "hard " : ""}cap ${s.capHoursWeek}h/week` : ""}${s.trendWeights ? ` · trend ${s.trendWeights.join("/")}` : ""} · staffed ${s.prepMin}m before open to ${s.closeoutMin}m after close · ${s.minShiftMin / 60}–${s.maxShiftMin / 60}h shifts · ≤${s.maxWeekHours}h/week each${s.firstMonthWeekHours != null ? ` · ≤${s.firstMonthWeekHours}h/week in first month` : ""}${s.minWeekShifts ? ` · ≥${s.minWeekShifts} shifts/week each` : ""}${s.minWeekHours ? ` · ≥${s.minWeekHours}h/week each` : ""}${s.shiftTimes === "need" ? " · follow the need" : s.shiftTimes === "fixed" ? " · fixed shifts" : ""}${s.unpaidMealMin ? ` · ${s.unpaidMealMin}m unpaid meal over ${s.mealAfterMin / 60}h` : ""}${trainingSummary(s.training)}`;
}

function rulesSummary(v: RulesVersion): string {
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  const staffing = v.savedStaffing
    ? staffingSummary(v.rules.staffing)
    : "before staffing basics";
  return `${staffing} · ${n(v.rules.staffRules.length, "staff rule")} · ${n(v.rules.dayRules.length, "day rule")}`;
}

function NumberField({
  label,
  unit,
  value,
  step = 1,
  min,
  onChange,
}: {
  label: string;
  unit: string;
  value: number;
  step?: number;
  min: number;
  onChange: (v: number) => void;
}) {
  // While focused, keep what the user typed: mid-entry can be "" or below `min`
  // (e.g. "3" on the way to "35"), and forcing the saved value back blocks editing.
  const [typing, setTyping] = useState<string | null>(null);
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="flex items-center gap-1.5">
        <Input
          type="number"
          min={min}
          step={step}
          value={typing ?? value}
          onFocus={() => setTyping(String(value))}
          onBlur={() => setTyping(null)}
          onChange={(e) => {
            const raw = e.target.value;
            setTyping(raw);
            const v = Number(raw);
            if (raw !== "" && Number.isFinite(v) && v >= min) onChange(v);
          }}
          className="h-7 w-16 text-xs tabular-nums"
        />
        <span className="text-xs text-muted-foreground">{unit}</span>
      </span>
    </label>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-card/60 p-3">
      <div>
        <h4 className="text-xs font-medium text-foreground">{title}</h4>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      {children}
    </div>
  );
}

function TimeInput({
  value,
  onChange,
  label,
}: {
  value: number;
  onChange: (min: number) => void;
  label: string;
}) {
  // While focused, mirror what the browser reports: mid-entry it reports "",
  // and forcing the saved time back would wipe the half-typed segments.
  const [typing, setTyping] = useState<string | null>(null);
  return (
    <Input
      type="time"
      value={typing ?? minToTime(value)}
      onFocus={() => setTyping(minToTime(value))}
      onBlur={() => setTyping(null)}
      onChange={(e) => {
        setTyping(e.target.value);
        const v = timeToMin(e.target.value);
        if (v != null) onChange(v);
      }}
      className="h-7 w-28 text-xs md:w-36 max-md:[&::-webkit-calendar-picker-indicator]:hidden"
      aria-label={label}
    />
  );
}

/** Opening hours read from Square, plus how long staff are in before open and after close. */
function StoreHoursFields({
  staffing,
  hours,
  onChange,
}: {
  staffing: StaffingBasics;
  hours: StoreHours;
  onChange: (patch: Partial<StaffingBasics>) => void;
}) {
  const quarter = (v: number) => Math.min(180, Math.round(v / 15) * 15);
  const staffed = ALL_DAYS.map((d) => staffedWindow(staffing, hours, d));
  const changed = hours.changed;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">
        Store hours from Square{hours.source === "snapshot" ? ` (copy from ${weekLabel(hours.asOf.slice(0, 10))})` : ""}
      </span>
      <span className="text-xs text-foreground">{hoursLabel(spans(hours.days))}</span>
      <span className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <NumberField
          label="In before open"
          unit="min"
          step={15}
          min={0}
          value={staffing.prepMin}
          onChange={(v) => onChange({ prepMin: quarter(v) })}
        />
        <NumberField
          label="Stay after close"
          unit="min"
          step={15}
          min={0}
          value={staffing.closeoutMin}
          onChange={(v) => onChange({ closeoutMin: quarter(v) })}
        />
      </span>
      <span className="text-xs text-muted-foreground">Staffed: {hoursLabel(staffed)}</span>
      {hours.source === "snapshot" ? (
        <span className="text-xs text-amber-700 dark:text-amber-300">
          Couldn&apos;t reach Square — using last night&apos;s copy.
        </span>
      ) : null}
      {changed ? (
        <span className="text-xs text-amber-700 dark:text-amber-300">
          Square hours changed {weekLabel(changed.on.slice(0, 10))} — were {hoursLabel(spans(changed.before))}.
        </span>
      ) : null}
    </div>
  );
}

const sameOpen = (a: OpenHours | undefined, b: OpenHours) =>
  a !== undefined && a?.openMin === b?.openMin && a?.closeMin === b?.closeMin;

/** What an open-ended change means for Square, which customers see; null when nothing needs doing. */
function squareNote(c: HoursChange, hours: StoreHours | null, todayIso: string): string | null {
  if (c.to || !c.from || !hours) return null;
  if (c.days.every((d) => sameOpen(hours.days[d], c.open))) return "Square has these hours now, so you can remove this row.";
  return c.from <= todayIso
    ? "Square still has other hours. Change them there too, so customers see these."
    : `Change Square on ${dayLabel(c.from)}, so customers see these hours.`;
}

/** Hours for given dates on top of Square's weekly ones: holidays, and new regular hours from a date. */
function HoursChangesEditor({
  staffing,
  hours,
  onChange,
}: {
  staffing: StaffingBasics;
  hours: StoreHours | null;
  onChange: (changes: HoursChange[]) => void;
}) {
  const [showPast, setShowPast] = useState(false);
  const todayIso = chicagoTodayIso();
  const changes = staffing.hoursChanges;
  const isPast = (c: HoursChange) => c.to != null && c.to < todayIso;
  const past = changes.filter(isPast).length;
  const usual = usualHours(staffing, hours);
  const patch = (id: string, next: Partial<HoursChange>) => onChange(changes.map((c) => (c.id === id ? { ...c, ...next } : c)));
  const add = (from: string, to: string | null) =>
    onChange([...changes, { id: `${Date.now()}`, from, to, days: [...ALL_DAYS], open: usual, note: "" }]);
  const tomorrow = shiftCalendarDate(todayIso, "day", 1);
  return (
    <div className="flex flex-col gap-2" data-testid="hours-changes">
      {changes.filter((c) => showPast || !isPast(c)).map((c) => {
        const what = c.from ? dayLabel(c.from) : "new row";
        const note = squareNote(c, hours, todayIso);
        return (
          <div
            key={c.id}
            data-testid="hours-change"
            className={cn("flex flex-col gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2", isPast(c) && "opacity-60")}
          >
            <div className="flex flex-wrap items-center gap-2">
              {c.to == null ? <span className="text-xs text-muted-foreground">From</span> : null}
              <Input
                type="date"
                value={c.from}
                onChange={(e) => {
                  const from = e.target.value;
                  // A one-day row stays one day when its date moves.
                  patch(c.id, { from, ...(c.to != null && (c.to === c.from || c.to < from) ? { to: from } : {}) });
                }}
                className="h-7 w-36 text-xs tabular-nums"
                aria-label={`First date, ${what}`}
              />
              {c.to != null ? (
                <>
                  <span className="text-xs text-muted-foreground">to</span>
                  <Input
                    type="date"
                    min={c.from}
                    value={c.to}
                    onChange={(e) => patch(c.id, { to: e.target.value || c.from })}
                    className="h-7 w-36 text-xs tabular-nums"
                    aria-label={`Last date, ${what}`}
                  />
                </>
              ) : (
                <span className="text-xs text-muted-foreground">onward</span>
              )}
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={c.open != null}
                  onCheckedChange={(on) => patch(c.id, { open: on ? usual : null })}
                  aria-label={`Open, ${what}`}
                />
                {c.open ? "Open" : "Closed"}
              </label>
              {c.open ? (
                <span className="inline-flex max-w-full items-center gap-1">
                  <TimeInput value={c.open.openMin} onChange={(openMin) => patch(c.id, { open: { ...c.open!, openMin } })} label={`Opens, ${what}`} />
                  <span className="text-xs text-muted-foreground">to</span>
                  <TimeInput value={c.open.closeMin} onChange={(closeMin) => patch(c.id, { open: { ...c.open!, closeMin } })} label={`Closes, ${what}`} />
                </span>
              ) : null}
              <Input
                value={c.note}
                maxLength={60}
                placeholder={c.to == null ? "Note (optional)" : "Holiday name (optional)"}
                onChange={(e) => patch(c.id, { note: e.target.value })}
                className="h-7 w-48 text-xs"
                aria-label={`Note, ${what}`}
              />
              <RemoveButton label={`Remove hours, ${what}`} onClick={() => onChange(changes.filter((x) => x.id !== c.id))} />
            </div>
            {c.to !== c.from ? <DayPicker days={c.days} onChange={(days) => patch(c.id, { days })} /> : null}
            {note ? <span className="text-xs text-amber-700 dark:text-amber-300">{note}</span> : null}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="outline" onClick={() => add(tomorrow, tomorrow)}>
          <Plus /> Holiday hours
        </Button>
        <Button size="xs" variant="outline" onClick={() => add(tomorrow, null)}>
          <Plus /> New regular hours
        </Button>
        {past ? (
          <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setShowPast((v) => !v)}>
            {showPast ? "Hide past" : `Show ${past} past`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** "40 / 30 / 20 / 10" (percent, newest week first) ↔ [0.4, 0.3, 0.2, 0.1]. */
function WeightsInput({ value, onChange }: { value: number[]; onChange: (w: number[]) => void }) {
  const shown = value.map((w) => Math.round(w * 100)).join(" / ");
  const [typing, setTyping] = useState<string | null>(null);
  return (
    <Input
      value={typing ?? shown}
      onFocus={() => setTyping(shown)}
      onBlur={() => setTyping(null)}
      onChange={(e) => {
        setTyping(e.target.value);
        const parts = e.target.value.split("/").map((x) => Number(x.trim()));
        if (parts.length >= 1 && parts.length <= 8 && parts.every((x) => Number.isFinite(x) && x >= 0) && parts.some((x) => x > 0)) {
          onChange(parts.map((x) => x / 100));
        }
      }}
      className="h-7 w-40 text-xs tabular-nums"
      aria-label="Recent week weights, newest first"
    />
  );
}

/** Opening hours used on most days, else the fixed staffed window less prep and closeout. */
function usualHours(s: StaffingBasics, hours: StoreHours | null | undefined): { openMin: number; closeMin: number } {
  const days = (hours?.days ?? []).flatMap((d) => (d ? [d] : []));
  const count = (d: { openMin: number; closeMin: number }) =>
    days.filter((x) => x.openMin === d.openMin && x.closeMin === d.closeMin).length;
  return [...days].sort((a, b) => count(b) - count(a))[0] ?? { openMin: s.openMin + s.prepMin, closeMin: s.closeMin - s.closeoutMin };
}

/** One card per store hours: the shifts that run every day the store keeps those hours. */
function ShiftSetsEditor({
  staffing,
  hours,
  onChange,
}: {
  staffing: StaffingBasics;
  hours: StoreHours | null | undefined;
  onChange: (sets: ShiftSet[]) => void;
}) {
  const sets = staffing.shiftSets;
  const todayIso = chicagoTodayIso();
  const upcoming = staffing.hoursChanges.filter((c) => !c.to || c.to >= todayIso).map((c) => c.open);
  const live = [...(hours?.days ?? []), ...upcoming].flatMap((d) => (d ? [{ openMin: d.openMin, closeMin: d.closeMin }] : []));
  const has = (d: { openMin: number; closeMin: number }) => sets.some((x) => x.openMin === d.openMin && x.closeMin === d.closeMin);
  const missing = live.filter((d, i) => !has(d) && live.findIndex((x) => x.openMin === d.openMin && x.closeMin === d.closeMin) === i);
  const patch = (i: number, next: Partial<ShiftSet>) => onChange(sets.map((x, j) => (j === i ? { ...x, ...next } : x)));
  const meal = { afterMin: staffing.mealAfterMin, unpaidMin: staffing.unpaidMealMin };
  return (
    <div className="flex flex-col gap-3" data-testid="shift-sets">
      {sets.map((set, i) => {
        const inUse = live.filter((d) => d.openMin === set.openMin && d.closeMin === set.closeMin).length;
        const week = set.shifts.reduce((h, x) => h + paidHours(x.startMin, x.endMin, meal), 0) * 7;
        const patchShift = (k: number, next: Partial<ShiftSlot>) =>
          patch(i, { shifts: set.shifts.map((x, j) => (j === k ? { ...x, ...next } : x)) });
        return (
          <div key={i} className="flex flex-col gap-2 rounded-md border border-border/80 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">When open</span>
              <TimeInput value={set.openMin} onChange={(openMin) => patch(i, { openMin })} label={`Set ${i + 1} opens`} />
              <span className="text-xs text-muted-foreground">to</span>
              <TimeInput value={set.closeMin} onChange={(closeMin) => patch(i, { closeMin })} label={`Set ${i + 1} closes`} />
              {inUse ? <Badge variant="secondary" className="font-normal">In use</Badge> : null}
              <span className="text-xs tabular-nums text-foreground">{Math.round(week * 10) / 10} h a week</span>
              {sets.length > 1 ? (
                <RemoveButton label={`Remove shift set ${i + 1}`} onClick={() => onChange(sets.filter((_, j) => j !== i))} />
              ) : null}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {set.shifts.map((x, k) => (
                <span key={k} className="inline-flex max-w-full items-center gap-1">
                  <TimeInput value={x.startMin} onChange={(startMin) => patchShift(k, { startMin })} label={`Set ${i + 1} shift ${k + 1} starts`} />
                  <span className="text-xs text-muted-foreground">to</span>
                  <TimeInput value={x.endMin} onChange={(endMin) => patchShift(k, { endMin })} label={`Set ${i + 1} shift ${k + 1} ends`} />
                  {set.shifts.length > 1 ? (
                    <RemoveButton label={`Remove shift ${k + 1}`} onClick={() => patch(i, { shifts: set.shifts.filter((_, j) => j !== k) })} />
                  ) : null}
                </span>
              ))}
              {set.shifts.length < 12 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-muted-foreground"
                  onClick={() => patch(i, { shifts: [...set.shifts, { startMin: set.openMin, endMin: set.openMin + staffing.minShiftMin }] })}
                >
                  <Plus /> Shift
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
      {missing.map((d) => (
        <div key={`${d.openMin}-${d.closeMin}`} className="flex flex-wrap items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
          No shifts set for {clock(d.openMin)}–{clock(d.closeMin)}. The draft adjusts the closest set until you add one.
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              const near = resolveShiftSet(sets, d.openMin, d.closeMin, [d.openMin - staffing.prepMin, d.closeMin + staffing.closeoutMin], staffing.minShiftMin);
              onChange([...sets, { ...d, shifts: near?.shifts.length ? near.shifts : starterSet(d, staffing).shifts }]);
            }}
          >
            Add from closest set
          </Button>
        </div>
      ))}
    </div>
  );
}

/** Weekdays + 1–4 windows; each shift must fit entirely inside one window. */
function ShiftWindowsEditor({ rule, onPatch }: { rule: StaffRule; onPatch: (patch: Partial<StaffRule>) => void }) {
  const windows = rule.windows ?? [];
  const setWindow = (i: number, patch: Partial<TimeWindow>) =>
    onPatch({ windows: windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) });
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="shift-windows">
      <DayPicker days={rule.days ?? [...ALL_DAYS]} onChange={(days) => onPatch({ days })} />
      {windows.map((w, i) => (
        <span key={i} className="inline-flex max-w-full items-center gap-1">
          {i ? <span className="text-xs text-muted-foreground">or</span> : null}
          <TimeInput value={w.fromMin} onChange={(v) => setWindow(i, { fromMin: v })} label={`Window ${i + 1} from`} />
          <span className="text-xs text-muted-foreground">to</span>
          <TimeInput value={w.toMin} onChange={(v) => setWindow(i, { toMin: v })} label={`Window ${i + 1} to`} />
          {windows.length > 1 ? (
            <RemoveButton label={`Remove window ${i + 1}`} onClick={() => onPatch({ windows: windows.filter((_, j) => j !== i) })} />
          ) : null}
        </span>
      ))}
      {windows.length < 4 ? (
        <Button
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          onClick={() => {
            const last = windows[windows.length - 1];
            const from = Math.min(last ? last.toMin : 9 * 60, 22 * 60);
            onPatch({ windows: [...windows, { fromMin: from, toMin: Math.min(from + 4 * 60, 24 * 60) }] });
          }}
        >
          <Plus /> Window
        </Button>
      ) : null}
    </div>
  );
}

function RemoveButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button size="icon-xs" variant="ghost" aria-label={label} onClick={onClick}>
      <X />
    </Button>
  );
}

export type WeekForecast = { weekStart: string; before: number | null; after: number };

function weekLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** "Wk of Oct 12  ~~243~~ → 221h  +11 vs goal" per future week — edits preview before saving. */
function HoursImpact({
  forecast,
  goal,
  dirty,
}: {
  forecast: WeekForecast[];
  goal?: number;
  dirty: boolean;
}) {
  if (!forecast.length) return null;
  const r = (n: number) => Math.round(n);
  const noEffect = dirty && forecast.every((f) => f.before == null || r(f.before) === r(f.after));
  return (
    <div className="flex flex-col gap-1">
    <div data-testid="hours-impact" className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
      <span className="text-muted-foreground">
        {dirty ? "Drafted hours — saved → with your edits" : "Drafted hours per week"}
        {goal != null ? ` (goal ${goal}h)` : ""}
      </span>
      {forecast.map((f) => {
        const changed = dirty && f.before != null && r(f.before) !== r(f.after);
        const delta = f.before != null ? r(f.after) - r(f.before) : 0;
        const vsGoal = goal != null ? r(f.after) - goal : null;
        return (
          <span key={f.weekStart} className="inline-flex items-baseline gap-1 tabular-nums">
            <span className="text-muted-foreground">Wk of {weekLabel(f.weekStart)}</span>
            {changed ? (
              <>
                <span className="text-muted-foreground line-through">{r(f.before!)}</span>
                <span className="text-muted-foreground">→</span>
              </>
            ) : null}
            <span className="font-medium text-foreground">{r(f.after)}h</span>
            {changed ? (
              <span className={delta < 0 ? "text-emerald-600 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}>
                ({delta > 0 ? "+" : "−"}
                {Math.abs(delta)})
              </span>
            ) : null}
            {vsGoal != null ? (
              <span
                className={cn(
                  "rounded px-1 text-[11px]",
                  Math.abs(vsGoal) <= 2
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : vsGoal > 0
                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      : "bg-muted text-muted-foreground",
                )}
              >
                {Math.abs(vsGoal) <= 2 ? "at goal" : vsGoal > 0 ? `${vsGoal}h over` : `${-vsGoal}h under`}
              </span>
            ) : null}
          </span>
        );
      })}
    </div>
    {noEffect ? (
      <p data-testid="hours-impact-none" className="text-xs text-muted-foreground">
        These edits don&apos;t change drafted hours yet — outside a rule, typical orders already need that many
        people, or nobody available can take the extra time.
      </p>
    ) : null}
    </div>
  );
}

export function ScheduleInputsPanel({
  rules,
  onChange,
  employees,
  deliveryDates,
  cap,
  trend,
  dirty,
  onDiscard,
  savedVersion,
  history,
  forecast = [],
  trainees = [],
  firstMonth = [],
  storeHours = null,
  soloOrders = null,
}: {
  /** Orders one person handled alone recently (p90 of solo hours) — offered as orders per person. */
  soloOrders?: SoloHistory | null;
  rules: ScheduleRules;
  onChange: (next: ScheduleRules) => void;
  employees: string[];
  /** Everyone in (or not yet started) their first month from their first ADP shift. */
  firstMonth?: FirstMonth[];
  /** Everyone inside the new-hire window and where their supervised shifts stand. */
  trainees?: TrainingStatus[];
  /** Upcoming frozen deliveries from the Inventory restock schedule (read-only here). */
  deliveryDates: string[];
  /** This week's ceiling on drafted hours (labor % cap, else the weekly hours goal). */
  cap?: WeekCap | null;
  /** Recent-volume factor and next week's forecast sales / labor cost per hour. */
  trend?: { factor: number; sales: number | null; costPerHour: number | null };
  /** Rules differ from the saved version (edits preview in the draft until saved). */
  dirty: boolean;
  onDiscard: () => void;
  savedVersion: number;
  /** Saved versions, newest (live) first. */
  history: RulesVersion[];
  /** Drafted hours per future week: saved rules (before) vs these rules (after). */
  forecast?: WeekForecast[];
  /** Opening hours from Square (or its nightly copy); null = the fixed staffed window below. */
  storeHours?: StoreHours | null;
}) {
  const router = useRouter();
  const { run, isPending } = useConsoleAction();
  const [open, setOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [note, setNote] = useState("");
  const live = history[0];
  const save = async () => {
    const ack = await run(
      () => saveScheduleRulesAction(rules, savedVersion, note),
      { saving: "Saving rules…" },
    );
    if (ack.ok) {
      setNote("");
      router.refresh();
    }
  };
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const conflicts = dayRuleConflicts(rules.dayRules);
  const ghosts = elseRows(rules.dayRules, rules.staffing, storeHours);
  const dayOrder = useReorder(rules.dayRules, (dayRules) =>
    onChange({ ...rules, dayRules }),
  );
  const setDayRule = (id: string, patch: Partial<DayRule>) =>
    onChange({
      ...rules,
      dayRules: rules.dayRules.map((r) =>
        r.id === id ? { ...r, ...patch } : r,
      ),
    });
  const setStaffRule = (id: string, patch: Partial<StaffRule>) =>
    onChange({
      ...rules,
      staffRules: rules.staffRules.map((r) =>
        r.id === id ? { ...r, ...patch } : r,
      ),
    });
  const capMode = rules.staffing.laborCapPct != null ? "pct" : rules.staffing.capHoursWeek != null ? "hours" : "off";
  const setStaffing = (patch: Partial<StaffingBasics>) =>
    onChange({ ...rules, staffing: { ...rules.staffing, ...patch } });
  const setTraining = (patch: Partial<TrainingRules>) =>
    setStaffing({ training: { ...rules.staffing.training, ...patch } });
  const inTraining = rules.staffing.training.experienced.length
    ? trainees.filter((t) => !t.cleared).length
    : 0;

  const plural = (n: number, one: string, many = `${one}s`) =>
    `${n} ${n === 1 ? one : many}`;
  const summary = [
    `${rules.staffing.autoOrdersPerPerson && soloOrders?.p90 ? `${soloOrders.p90} (history)` : rules.staffing.ordersPerPerson} orders/person`,
    cap ? capLabel(cap) : null,
    plural(rules.staffRules.length, "staff rule"),
    inTraining ? plural(inTraining, "new hire in training", "new hires in training") : null,
    plural(rules.dayRules.length, "day rule"),
    plural(deliveryDates.length, "upcoming delivery", "upcoming deliveries"),
  ].filter(Boolean);

  return (
    <div
      data-testid="schedule-inputs"
      className="rounded-lg border border-border"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            Scheduling rules
            {dirty ? (
              <Badge className="h-4 border-amber-500/40 bg-amber-500/15 px-1.5 text-[11px] font-normal text-amber-700 dark:text-amber-300">
                Unsaved changes
              </Badge>
            ) : (
              <Badge
                variant="outline"
                className="h-4 px-1.5 text-[11px] font-normal"
              >
                {live
                  ? `v${live.version} · ${whoSaved(live.createdBy)}, ${savedAt(live.createdAt)}`
                  : "Defaults — not saved yet"}
              </Badge>
            )}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {summary.join(" · ")}
          </span>
        </span>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open ? (
        <div className="grid gap-3 border-t border-border p-3 *:min-w-0 md:grid-cols-2">
          <div className="md:col-span-2">
            <Section
              title="Staffing basics"
              hint={`Needed people each hour = typical orders for that weekday and hour (median of the last 8 weeks${trend && trend.factor !== 1 ? `, × ${trend.factor.toFixed(2)} for how busy recent weeks were` : ""}) ÷ orders per person, rounded up — never below the minimum while staffed.`}
            >
              <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
                <div className="flex flex-col gap-1" data-testid="orders-per-person">
                  {rules.staffing.autoOrdersPerPerson && soloOrders?.p90 ? (
                    <span className="flex flex-col gap-1">
                      <span className="text-xs text-muted-foreground">Orders one person handles</span>
                      <span className="flex h-7 items-center text-sm font-medium tabular-nums text-foreground">
                        {soloOrders.p90} / hour
                      </span>
                    </span>
                  ) : (
                    <NumberField
                      label="Orders one person handles"
                      unit="/ hour"
                      step={0.5}
                      min={1}
                      value={rules.staffing.ordersPerPerson}
                      onChange={(v) => setStaffing({ ordersPerPerson: v })}
                    />
                  )}
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={rules.staffing.autoOrdersPerPerson}
                      onCheckedChange={(on) => setStaffing({ autoOrdersPerPerson: on })}
                      aria-label="Orders per person from history"
                    />
                    From history
                    {soloOrders?.p90
                      ? ` · ${soloOrders.p90}/h, the busy end of ${soloOrders.hours} hours someone worked alone (8 weeks)`
                      : soloOrders
                        ? ` · only ${soloOrders.hours} solo hours in 8 weeks — using ${rules.staffing.ordersPerPerson}`
                        : ""}
                  </label>
                </div>
                <NumberField
                  label="Minimum on the floor"
                  unit="people"
                  min={0}
                  value={rules.staffing.minPeople}
                  onChange={(v) => setStaffing({ minPeople: Math.round(v) })}
                />
                <div className="flex flex-col gap-1" data-testid="solo-rule">
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={rules.staffing.soloMaxOrders != null}
                      onCheckedChange={(on) => setStaffing({ soloMaxOrders: on ? 2 : null })}
                      aria-label="Two on the floor unless it's quiet"
                    />
                    Two on the floor unless it&apos;s quiet
                  </label>
                  {rules.staffing.soloMaxOrders != null ? (
                    <span className="flex flex-wrap items-end gap-x-4 gap-y-2">
                      <NumberField
                        label="Alone only up to"
                        unit="orders / hour"
                        step={0.5}
                        min={0}
                        value={rules.staffing.soloMaxOrders}
                        onChange={(v) => setStaffing({ soloMaxOrders: Math.min(30, v) })}
                      />
                      <NumberField
                        label="Alone for at least"
                        unit="min"
                        step={15}
                        min={0}
                        value={rules.staffing.soloMinMin}
                        onChange={(v) => setStaffing({ soloMinMin: Math.min(240, Math.round(v / 15) * 15) })}
                      />
                    </span>
                  ) : null}
                </div>
                {storeHours ? (
                  <StoreHoursFields staffing={rules.staffing} hours={storeHours} onChange={setStaffing} />
                ) : (
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">
                      Staffed hours (incl. open/close duties)
                    </span>
                    <span className="flex items-center gap-1.5">
                      <TimeInput
                        value={rules.staffing.openMin}
                        onChange={(v) => setStaffing({ openMin: v })}
                        label="Staffed from"
                      />
                      <span className="text-xs text-muted-foreground">to</span>
                      <TimeInput
                        value={rules.staffing.closeMin}
                        onChange={(v) => setStaffing({ closeMin: v })}
                        label="Staffed until"
                      />
                    </span>
                    <span className="text-xs text-amber-700 dark:text-amber-300">
                      Square hours unavailable — using these fixed hours.
                    </span>
                  </div>
                )}
                <NumberField
                  label="Shortest shift"
                  unit="hours"
                  step={0.5}
                  min={1}
                  value={rules.staffing.minShiftMin / 60}
                  onChange={(v) =>
                    setStaffing({ minShiftMin: Math.round(v * 60) })
                  }
                />
                <NumberField
                  label="Longest shift"
                  unit="hours"
                  step={0.5}
                  min={rules.staffing.minShiftMin / 60}
                  value={rules.staffing.maxShiftMin / 60}
                  onChange={(v) =>
                    setStaffing({ maxShiftMin: Math.round(v * 60) })
                  }
                />
                <NumberField
                  label="Handover overlap"
                  unit="min · on top of longest"
                  step={15}
                  min={0}
                  value={rules.staffing.handoverOverlapMin}
                  onChange={(v) =>
                    setStaffing({ handoverOverlapMin: Math.min(180, Math.round(v / 15) * 15) })
                  }
                />
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">Shift times</span>
                  <div
                    role="group"
                    aria-label="Shift times"
                    className="flex items-center gap-1 rounded-lg border border-border p-0.5"
                  >
                    {(
                      [
                        ["history", "Usual handover"],
                        ["need", "Follow the need"],
                        ["fixed", "Fixed shifts"],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={rules.staffing.shiftTimes === value}
                        onClick={() =>
                          setStaffing({
                            shiftTimes: value,
                            ...(value === "fixed" && !rules.staffing.shiftSets.length
                              ? { shiftSets: [starterSet(usualHours(rules.staffing, storeHours), rules.staffing)] }
                              : {}),
                          })
                        }
                        className={cn(
                          "h-6 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          rules.staffing.shiftTimes === value
                            ? "bg-muted text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              {rules.staffing.shiftTimes === "fixed" ? (
                <ShiftSetsEditor staffing={rules.staffing} hours={storeHours} onChange={(shiftSets) => setStaffing({ shiftSets })} />
              ) : null}
              <p className="text-xs text-muted-foreground">
                {rules.staffing.shiftTimes === "fixed"
                  ? "The same shifts every day, even when orders are low. People with their own weekly minimum are placed first, then everyone gets to the weekly minimum where their availability allows. Busy hours can add shifts on top, up to the cap."
                  : rules.staffing.shiftTimes === "need"
                  ? `Each shift starts when someone is first needed and runs until the need ends; stretches longer than ${rules.staffing.maxShiftMin / 60}h split into equal shifts.`
                  : "Openers, mids and closers fit the usual ADP blocks (handover about 2 PM), trimmed to when someone is needed. Longest shift applies to Follow the need."}
                {rules.staffing.handoverOverlapMin > 0
                  ? ` When someone leaves as someone else arrives, the newcomer starts ${rules.staffing.handoverOverlapMin} min earlier so a late arrival never leaves the floor short; if they can't come earlier, the person leaving stays on instead.`
                  : ""}
              </p>
            </Section>
          </div>

          <div className="md:col-span-2">
            <Section
              title="Holiday and future hours"
              hint="Schedules use these instead of Square's weekly hours on the dates you pick. A holiday beats the regular hours around it. This doesn't change Square."
            >
              <HoursChangesEditor staffing={rules.staffing} hours={storeHours} onChange={(hoursChanges) => setStaffing({ hoursChanges })} />
            </Section>
          </div>

          <Section
            title="Weekly cap"
            hint={
              cap && rules.staffing.hardCap
                ? "Hard cap: the draft never goes past it, except for the minimum on the floor (then the week shows Over cap). Within it, in order: day and solo rules, busy hours, then new-hire training — only what's needed; the rest shows as unused. Weeks ADP already has over the cap get suggested cuts."
                : "A ceiling, not a target: order-driven shifts stop at it. The staffing minimum and day rules are always drafted, even past it. Without a cap here, the weekly hours goal from the Home scorecard is the ceiling."
            }
          >
            <div className="flex flex-col gap-2" data-testid="labor-cap">
              <div role="radiogroup" aria-label="Weekly cap" className="flex gap-1">
                {(
                  [
                    ["off", "No cap"],
                    ["pct", "% of sales"],
                    ["hours", "Fixed hours"],
                  ] as const
                ).map(([mode, text]) => (
                  <Button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={capMode === mode}
                    size="sm"
                    variant={capMode === mode ? "default" : "outline"}
                    onClick={() =>
                      setStaffing(
                        mode === "off"
                          ? { laborCapPct: null, capHoursWeek: null }
                          : mode === "pct"
                            ? { laborCapPct: rules.staffing.laborCapPct ?? 0.4, capHoursWeek: null, hardCap: true }
                            : {
                                laborCapPct: null,
                                capHoursWeek: rules.staffing.capHoursWeek ?? (cap ? Math.round(cap.hours) : 150),
                                hardCap: true,
                              },
                      )
                    }
                  >
                    {text}
                  </Button>
                ))}
              </div>
              {capMode === "pct" ? (
                <NumberField
                  label="Labor cost at most"
                  unit="% of forecast net sales"
                  step={1}
                  min={5}
                  value={Math.round((rules.staffing.laborCapPct ?? 0.4) * 100)}
                  onChange={(v) => setStaffing({ laborCapPct: Math.min(100, v) / 100 })}
                />
              ) : null}
              {capMode === "hours" ? (
                <NumberField
                  label="Paid hours at most"
                  unit="hours per week"
                  step={1}
                  min={1}
                  value={rules.staffing.capHoursWeek ?? 150}
                  onChange={(v) => setStaffing({ capHoursWeek: Math.min(2000, v) })}
                />
              ) : null}
              {cap ? (
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Switch
                    checked={rules.staffing.hardCap}
                    onCheckedChange={(on) => setStaffing({ hardCap: on })}
                    aria-label="Hard cap"
                  />
                  Hard cap — only the minimum on the floor goes past it
                </label>
              ) : null}
              <p className="text-sm font-medium tabular-nums text-foreground">{cap ? capLabel(cap) : "Not set"}</p>
              {rules.staffing.laborCapPct != null && cap?.kind === "goal" ? (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  No recent sales or labor history to forecast from — the hours goal applies.
                </p>
              ) : null}
              {cap?.kind === "labor" && trend?.costPerHour ? (
                <p className="text-xs text-muted-foreground">
                  ${trend.costPerHour.toFixed(2)} labor per paid hour (last 4 weeks)
                </p>
              ) : null}
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={rules.staffing.trendWeights != null}
                  onCheckedChange={(on) => setStaffing({ trendWeights: on ? [0.4, 0.3, 0.2, 0.1] : null })}
                  aria-label="Follow recent weeks"
                />
                Follow recent weeks
              </label>
              {rules.staffing.trendWeights != null ? (
                <span className="flex flex-col gap-1">
                  <WeightsInput
                    value={rules.staffing.trendWeights}
                    onChange={(trendWeights) => setStaffing({ trendWeights })}
                  />
                  <span className="text-xs text-muted-foreground">
                    Weight of each recent week, newest first, vs the 8-week average
                    {trend ? ` — now ×${trend.factor.toFixed(2)}` : ""}.
                  </span>
                </span>
              ) : null}
            </div>
          </Section>

          <Section
            title="Frozen deliveries"
            hint="From the Inventory restock schedule — change them on the Inventory page. Day rules can target or skip these days."
          >
            {deliveryDates.length ? (
              <div className="flex flex-wrap gap-1.5">
                {deliveryDates.map((d) => (
                  <Badge key={d} variant="secondary" className="font-normal">
                    {dayLabel(d)}
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                No upcoming deliveries scheduled.
              </p>
            )}
          </Section>

          <div className="md:col-span-2">
            <Section
              title="Staff rules"
              hint="Coverage comes first: every needed shift goes to someone if anyone can take it. Who gets it: an hour target first (until it is reached — never past it, and it replaces the cap), then anyone below the weekly minimum shifts, then regulars (most recent hours) up to the weekly cap. With a labor cap: anyone under their minimum shifts or hours first, then whoever has the smallest share of their hour target so far (no target = the weekly most), so hours grow in proportion to targets. “At most … hours / day” sets that person's longest shift, longer or shorter than the store's. Pay periods are biweekly. A last working day stops someone being drafted or suggested after it."
            >
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2" data-testid="staff-rule-everyone">
                  <span className="flex h-7 w-48 items-center rounded-md border border-dashed border-border px-2.5 text-xs font-medium">
                    Everyone
                  </span>
                  <span className="flex h-7 w-56 items-center px-1 text-xs text-muted-foreground">
                    At most … hours / week
                  </span>
                  <Input
                    type="number"
                    min={1}
                    max={80}
                    value={rules.staffing.maxWeekHours}
                    onChange={(e) =>
                      setStaffing({
                        maxWeekHours: Math.min(80, Math.max(1, Math.round(Number(e.target.value) || 1))),
                      })
                    }
                    className="h-7 w-16 text-xs tabular-nums"
                    aria-label="Most hours per person per week"
                  />
                  <span className="text-xs text-muted-foreground">
                    h / week · ADP scheduled + draft, unless a person&apos;s hour target below says otherwise
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2" data-testid="staff-rule-first-month">
                  <span className="flex h-7 w-48 items-center rounded-md border border-dashed border-border px-2.5 text-xs font-medium">
                    New staff · first month
                  </span>
                  <label className="flex h-7 w-56 items-center gap-2 px-1 text-xs text-muted-foreground">
                    <Switch
                      checked={rules.staffing.firstMonthWeekHours != null}
                      onCheckedChange={(on) => setStaffing({ firstMonthWeekHours: on ? 20 : null })}
                      aria-label="Cap hours in someone's first month"
                    />
                    At most … hours / week
                  </label>
                  {rules.staffing.firstMonthWeekHours != null ? (
                    <Input
                      type="number"
                      min={1}
                      max={80}
                      value={rules.staffing.firstMonthWeekHours}
                      onChange={(e) =>
                        setStaffing({
                          firstMonthWeekHours: Math.min(80, Math.max(1, Math.round(Number(e.target.value) || 1))),
                        })
                      }
                      className="h-7 w-16 text-xs tabular-nums"
                      aria-label="Most hours per week in someone's first month"
                    />
                  ) : null}
                  <span className="text-xs text-muted-foreground">
                    {rules.staffing.firstMonthWeekHours != null ? "h / week · " : ""}for a month from their first ADP shift
                    (not hire date) · first shifts from {dayLabel(FIRST_MONTH_FROM)}
                  </span>
                  {rules.staffing.firstMonthWeekHours != null && firstMonth.length ? (
                    <div className="flex w-full flex-wrap items-center gap-1.5 sm:pl-[27rem]" data-testid="first-month-people">
                      {firstMonth.map((m) => (
                        <Badge key={m.employee} variant="secondary" className="font-normal">
                          {m.employee} ·{" "}
                          {m.until ? `through ${dayLabel(shiftCalendarDate(m.until, "day", -1))}` : "from first shift"}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2" data-testid="staff-rule-everyone-min">
                  <span className="flex h-7 w-48 items-center rounded-md border border-dashed border-border px-2.5 text-xs font-medium">
                    Everyone
                  </span>
                  <span className="flex h-7 w-56 items-center px-1 text-xs text-muted-foreground">
                    At least … shifts / week
                  </span>
                  <Input
                    type="number"
                    min={0}
                    max={7}
                    value={rules.staffing.minWeekShifts}
                    onChange={(e) =>
                      setStaffing({
                        minWeekShifts: Math.min(7, Math.max(0, Math.round(Number(e.target.value) || 0))),
                      })
                    }
                    className="h-7 w-16 text-xs tabular-nums"
                    aria-label="Fewest shifts per person per week"
                  />
                  <span className="text-xs text-muted-foreground">
                    shifts / week · before regulars take more, when they&apos;re available · 0 = off
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2" data-testid="staff-rule-everyone-min-hours">
                  <span className="flex h-7 w-48 items-center rounded-md border border-dashed border-border px-2.5 text-xs font-medium">
                    Everyone
                  </span>
                  <span className="flex h-7 w-56 items-center px-1 text-xs text-muted-foreground">
                    At least … hours / week
                  </span>
                  <Input
                    type="number"
                    min={0}
                    max={60}
                    value={rules.staffing.minWeekHours}
                    onChange={(e) =>
                      setStaffing({
                        minWeekHours: Math.min(60, Math.max(0, Math.round(Number(e.target.value) || 0))),
                      })
                    }
                    className="h-7 w-16 text-xs tabular-nums"
                    aria-label="Fewest hours per person per week"
                  />
                  <span className="text-xs text-muted-foreground">
                    h / week · with a labor cap, shifts go to them first; a miss is listed, not forced · 0 = off
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2" data-testid="staff-rule-everyone-meal">
                  <span className="flex h-7 w-48 items-center rounded-md border border-dashed border-border px-2.5 text-xs font-medium">
                    Everyone
                  </span>
                  <span className="flex h-7 w-56 items-center px-1 text-xs text-muted-foreground">
                    Unpaid meal … min
                  </span>
                  <Input
                    type="number"
                    min={0}
                    max={90}
                    step={5}
                    value={rules.staffing.unpaidMealMin}
                    onChange={(e) =>
                      setStaffing({
                        unpaidMealMin: Math.min(90, Math.max(0, Math.round(Number(e.target.value) || 0))),
                      })
                    }
                    className="h-7 w-16 text-xs tabular-nums"
                    aria-label="Unpaid meal minutes"
                  />
                  <span className="text-xs text-muted-foreground">min on shifts longer than</span>
                  <Input
                    type="number"
                    min={0}
                    max={12}
                    step={0.5}
                    value={rules.staffing.mealAfterMin / 60}
                    onChange={(e) =>
                      setStaffing({
                        mealAfterMin: Math.min(720, Math.max(0, Math.round((Number(e.target.value) || 0) * 60))),
                      })
                    }
                    className="h-7 w-16 text-xs tabular-nums"
                    aria-label="Meal applies to shifts longer than (hours)"
                  />
                  <span className="text-xs text-muted-foreground">
                    h · as in ADP, so drafted hours are paid hours
                  </span>
                </div>
                {staffGroups(rules.staffRules).map(([name, list]) => (
                  <div
                    key={name || list[0]!.id}
                    data-testid="staff-rules-person"
                    className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2"
                  >
                    <div className="flex items-center gap-2">
                      {name ? (
                        <span className="text-sm font-medium text-foreground">{name}</span>
                      ) : (
                        <Select
                          value={null}
                          onValueChange={(v) => v && setStaffRule(list[0]!.id, { employee: String(v) })}
                        >
                          <SelectTrigger className="h-7 w-48 text-xs" aria-label="Employee">
                            <SelectValue placeholder="Pick a person" />
                          </SelectTrigger>
                          <SelectContent>
                            {employees.map((n) => (
                              <SelectItem key={n} value={n}>
                                {n}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      {name ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          className="ml-auto text-muted-foreground"
                          onClick={() => {
                            const k =
                              KINDS.find((x) => x.value !== "unavailable" && !list.some((r) => r.kind === x.value)) ??
                              KINDS.find((x) => x.value === "unavailable")!;
                            onChange({
                              ...rules,
                              staffRules: [
                                ...rules.staffRules,
                                {
                                  id: `${Date.now()}`,
                                  employee: name,
                                  kind: k.value,
                                  value: k.initial,
                                  ...kindDefaults(k.value),
                                },
                              ],
                            });
                          }}
                        >
                          <Plus /> Add rule
                        </Button>
                      ) : null}
                    </div>
                    {list.map((r) => {
                      const kind = KINDS.find((k) => k.value === r.kind);
                      return (
                        <div key={r.id} className="flex flex-wrap items-center gap-2">
                          <Select
                            value={r.kind}
                            onValueChange={(v) =>
                              v &&
                              setStaffRule(r.id, {
                                kind: v as StaffRuleKind,
                                ...kindDefaults(v as StaffRuleKind, r),
                              })
                            }
                          >
                            <SelectTrigger className="h-7 w-56 text-xs" aria-label="Rule">
                              <SelectValue>{(v: StaffRuleKind) => KINDS.find((k) => k.value === v)?.label}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {KINDS.map((k) => (
                                <SelectItem key={k.value} value={k.value}>
                                  {k.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {r.kind === "unavailable" ? (
                            <>
                              <Input
                                type="date"
                                value={r.date ?? ""}
                                onChange={(e) =>
                                  setStaffRule(r.id, {
                                    date: e.target.value,
                                    ...(r.endDate && r.endDate < e.target.value ? { endDate: e.target.value } : {}),
                                  })
                                }
                                className="h-7 w-36 text-xs tabular-nums"
                                aria-label="First day unavailable"
                              />
                              <span className="text-xs text-muted-foreground">to</span>
                              <Input
                                type="date"
                                min={r.date}
                                value={r.endDate ?? r.date ?? ""}
                                onChange={(e) => setStaffRule(r.id, { endDate: e.target.value })}
                                className="h-7 w-36 text-xs tabular-nums"
                                aria-label="Last day unavailable"
                              />
                            </>
                          ) : r.kind === "shift_windows" ? (
                            <ShiftWindowsEditor rule={r} onPatch={(patch) => setStaffRule(r.id, patch)} />
                          ) : r.kind === "last_day" ? (
                            <Input
                              type="date"
                              value={r.date ?? ""}
                              onChange={(e) => setStaffRule(r.id, { date: e.target.value })}
                              className="h-7 w-36 text-xs tabular-nums"
                              aria-label="Last working day"
                            />
                          ) : (
                            <Input
                              type="number"
                              min={0}
                              max={valueMax(r.kind)}
                              step={r.kind === "max_day_hours" ? 0.5 : 1}
                              value={r.value}
                              onChange={(e) =>
                                setStaffRule(r.id, {
                                  value: Math.min(valueMax(r.kind), Math.max(0, Number(e.target.value))),
                                })
                              }
                              className="h-7 w-16 text-xs tabular-nums"
                              aria-label="Value"
                            />
                          )}
                          <span className="text-xs text-muted-foreground">{kind?.unit}</span>
                          <RemoveButton
                            label="Remove staff rule"
                            onClick={() =>
                              onChange({ ...rules, staffRules: rules.staffRules.filter((x) => x.id !== r.id) })
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                ))}
                <Button
                  size="xs"
                  variant="outline"
                  className="self-start"
                  onClick={() =>
                    onChange({
                      ...rules,
                      staffRules: [
                        ...rules.staffRules,
                        { id: `${Date.now()}`, employee: "", kind: "target_week_hours", value: 30 },
                      ],
                    })
                  }
                >
                  <Plus /> Add person
                </Button>
              </div>
            </Section>
          </div>

          <div className="md:col-span-2">
            <Section
              title="New-hire training"
              hint="Every new hire trains beside experienced staff until they have done the supervised openers and closers below, once — the draft gives them an experienced opener or closer to shadow on the earliest days it can. With training counting toward need, other shifts that day start later or end sooner where the new hire covers; switch it off to keep training on top of need. Each kind clears on its own: after their supervised closers they close toward need like anyone, likewise openers. Their first mids go to them only with experienced staff on; after that they work mids with anyone. Mark someone trained to skip it. Hire dates come from ADP; without one, the first ADP shift counts."
            >
              <NewHireTrainingRules
                training={rules.staffing.training}
                employees={employees}
                trainees={trainees}
                onChange={setTraining}
              />
            </Section>
          </div>

          <div className="md:col-span-2">
            <Section
              title="Day & time rules"
              hint="Exactly how many people you want in a window — e.g. opening or closing duties. Each day and time can have only one rule. Else rows are the staffed time no rule covers: people is auto (from typical orders) until you change anything in the row."
            >
              <div className="flex flex-col gap-1.5">
                {[
                  ...rules.dayRules.map((r) => ({
                    rule: r as RowRule,
                    ghost: false,
                  })),
                  ...ghosts.map((g) => ({ rule: g, ghost: true })),
                ].map(({ rule: r, ghost }) => {
                  const clashes = ghost
                    ? []
                    : conflicts.filter((c) => c.a === r.id || c.b === r.id);
                  const idx = rules.dayRules.findIndex((x) => x.id === r.id);
                  const n = idx + 1;
                  return (
                    <DayRuleRow
                      key={r.id}
                      rule={r}
                      label={ghost ? "Else" : `${n}.`}
                      ghost={ghost}
                      handle={
                        ghost ? undefined : (
                          <DragHandle
                            label={`Move rule ${n}`}
                            {...dayOrder.handle(idx)}
                          />
                        )
                      }
                      rowProps={ghost ? undefined : dayOrder.row(idx)}
                      dropTarget={!ghost && dayOrder.isDropTarget(idx)}
                      autoHint={`Auto: typical orders ÷ ${rules.staffing.ordersPerPerson} per person, at least ${rules.staffing.minPeople}. Change anything here to make it a rule.`}
                      onPatch={(patch) =>
                        ghost
                          ? onChange({
                              ...rules,
                              dayRules: [
                                ...rules.dayRules,
                                {
                                  id: r.id,
                                  days: r.days,
                                  delivery: r.delivery,
                                  fromMin: r.fromMin,
                                  toMin: r.toMin,
                                  people: rules.staffing.minPeople,
                                  ...patch,
                                },
                              ],
                            })
                          : setDayRule(r.id, patch)
                      }
                      onRemove={
                        ghost
                          ? undefined
                          : () =>
                              onChange({
                                ...rules,
                                dayRules: rules.dayRules.filter(
                                  (x) => x.id !== r.id,
                                ),
                              })
                      }
                    >
                      {clashes.map((c) => {
                        const other =
                          rules.dayRules.findIndex(
                            (x) => x.id === (c.a === r.id ? c.b : c.a),
                          ) + 1;
                        return (
                          <p
                            key={`${c.a}-${c.b}`}
                            className="pl-12 text-xs text-destructive"
                          >
                            Overlaps rule {other} on {daysLabel(c.days)},{" "}
                            {clock(c.fromMin)}–{clock(c.toMin)} — change the
                            days or times so only one rule applies.
                          </p>
                        );
                      })}
                    </DayRuleRow>
                  );
                })}
                <Button
                  size="xs"
                  variant="outline"
                  className="self-start"
                  onClick={() =>
                    onChange({
                      ...rules,
                      dayRules: [
                        ...rules.dayRules,
                        {
                          id: `${Date.now()}`,
                          days: [...ALL_DAYS],
                          delivery: "any",
                          fromMin: 12 * 60,
                          toMin: 14 * 60,
                          people: 3,
                        },
                      ],
                    })
                  }
                >
                  <Plus /> Add day rule
                </Button>
              </div>
            </Section>
          </div>

          <div className="sticky bottom-0 z-10 -mx-3 -mb-3 flex flex-col gap-2 rounded-b-lg border-t border-border bg-card px-3 py-2.5 md:col-span-2">
          <HoursImpact forecast={forecast} goal={cap ? Math.round(cap.hours) : undefined} dirty={dirty} />
          <div className="flex flex-wrap items-center gap-2">
            {dirty ? (
              <>
                <Input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="What changed? (optional)"
                  maxLength={200}
                  className="h-7 min-w-48 flex-1 text-xs"
                  aria-label="Change note"
                />
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={onDiscard}
                  disabled={isPending}
                >
                  Discard
                </Button>
                {conflicts.length ? (
                  <span className="text-xs text-destructive">
                    Fix overlapping day rules to save
                  </span>
                ) : null}
                <Button
                  size="xs"
                  onClick={save}
                  disabled={isPending || conflicts.length > 0}
                >
                  {isPending ? "Saving…" : "Save rules"}
                </Button>
              </>
            ) : (
              <span className="flex flex-1 items-center gap-1.5 text-xs text-muted-foreground" data-testid="rules-saved">
                {live ? (
                  <>
                    <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
                    Saved as v{live.version} · {savedAt(live.createdAt)}. Draft shifts are rebuilt
                    from v{live.version} on every load, in any browser.
                  </>
                ) : (
                  "Edits preview in the draft right away; save to keep them for every future week."
                )}
              </span>
            )}
            <Button
              size="xs"
              variant="outline"
              aria-expanded={showHistory}
              onClick={() => setShowHistory((v) => !v)}
              disabled={!history.length}
            >
              <History /> History ({history.length})
            </Button>
          </div>
          </div>

          {showHistory && history.length ? (
            <ol className="flex flex-col divide-y divide-border rounded-lg border border-border md:col-span-2">
              {history.map((v, i) => (
                <li
                  key={v.version}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs"
                >
                  <span className="font-medium tabular-nums text-foreground">
                    v{v.version}
                  </span>
                  {i === 0 ? (
                    <Badge
                      variant="secondary"
                      className="h-4 px-1.5 text-[11px]"
                    >
                      Live
                    </Badge>
                  ) : null}
                  <span className="text-muted-foreground">
                    {whoSaved(v.createdBy)} · {savedAt(v.createdAt)}
                  </span>
                  <span className="text-muted-foreground">
                    {rulesSummary(v)}
                  </span>
                  {v.note ? (
                    <span className="italic text-foreground">“{v.note}”</span>
                  ) : null}
                  {i > 0 ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="ml-auto"
                      onClick={() => onChange(v.rules)}
                      title="Load this version into the editor; save to make it live again"
                    >
                      <RotateCcw /> Restore
                    </Button>
                  ) : null}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
