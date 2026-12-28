import { CalendarDays, Flag } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cx } from "./ui";

/** A date picker reports every step (each month, each digit typed), so the date is sent once it settles. */
export const SETTLE_MS = 1200;

const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const pill = "relative flex min-h-10 w-24 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium transition hover:bg-muted has-focus-visible:outline-2 has-focus-visible:outline-ring";
const cover = "absolute inset-0 size-full cursor-pointer opacity-0";

/** The due date on a list row: a tap opens the calendar right there. */
export function RowDue({ title, due, late, onSave }: { title: string; due: string | null; late: boolean; onSave: (due: string) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const latest = useRef({ picked, due, onSave });
  latest.current = { picked, due, onSave };
  const send = () => {
    const now = latest.current;
    if (now.picked === null) return;
    latest.current = { ...now, picked: null };
    setPicked(null);
    if (now.picked !== now.due) now.onSave(now.picked);
  };
  useEffect(() => {
    if (picked === null) return;
    const timer = window.setTimeout(send, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [picked]);
  // Leaving the list before it settles still saves it.
  useEffect(() => send, []);
  const shown = picked ?? due;
  return (
    <span className={cx(pill, late && picked === null && "border-destructive/40 text-destructive", !shown && "border-dashed text-muted-foreground")}>
      <CalendarDays aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate tabular-nums">{shown ? short(shown) : "Set date"}</span>
      <input
        type="date"
        aria-label={`Due date of ${title}`}
        className={cover}
        value={shown ?? ""}
        onClick={(e) => {
          try {
            e.currentTarget.showPicker();
          } catch {
            // Older browsers open it themselves, or let the date be typed.
          }
        }}
        // Every task has a due date, so clearing the calendar leaves it as it was. A year still being typed isn't one yet.
        onChange={(e) => e.target.value >= "2000" && setPicked(e.target.value)}
        onBlur={send}
      />
    </span>
  );
}

/** The priority on a list row, picked from a menu right there. */
export function RowPriority<T extends string>({ title, value, options, tone, onSave }: {
  title: string;
  value: T | null;
  options: { id: T; label: string }[];
  tone?: string;
  onSave: (value: T) => void;
}) {
  return (
    <span className={cx(pill, tone ?? "text-muted-foreground")}>
      <Flag aria-hidden className={cx("size-3.5 shrink-0", value && "fill-current")} />
      <span className="truncate">{options.find((o) => o.id === value)?.label ?? "Priority"}</span>
      <select aria-label={`Priority of ${title}`} className={cover} value={value ?? ""} onChange={(e) => onSave(e.target.value as T)}>
        {!value && <option value="" disabled>Pick a priority</option>}
        {options.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </select>
    </span>
  );
}
