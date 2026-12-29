import { Check, ChevronDown, CircleDot, ExternalLink, MousePointerClick, Play, Plus, Search, Send, UserPlus, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { addDays, Avatar, Button, cx, type DoneWindow, firstName, inputClass, Sheet, Tick, time } from "./ui";

/** The pieces every list in the app is built from (a store's shifts, a project), so they look and work alike. */

export interface Person {
  id: string;
  name: string;
}

export interface NoteLike {
  id: string;
  by: string;
  at: string;
  text: string;
  reply_to?: string | null;
}

/** A readable name for a pasted link, so people see "Slack message" rather than a long address. */
export function linkLabel(url: string): string {
  const host = URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : url;
  if (host.endsWith("slack.com")) return "Slack message";
  if (/^(maps\.app\.goo\.gl|g\.page|goo\.gl|maps\.google\.com)$/.test(host) || (host === "google.com" && url.includes("/maps"))) return "Google review";
  if (host.endsWith("instagram.com")) return "Instagram post";
  if (host.endsWith("clickup.com")) return "ClickUp";
  if (host === "amazon.com") return "Amazon order";
  if (host === "webstaurantstore.com") return "Webstaurant order";
  if ((url.startsWith("/p/") || host.startsWith("store-tasks")) && url.includes("?task=")) return "Open task";
  return host;
}

export const OutLink = ({ url }: { url: string }) => (
  <a href={url} target="_blank" rel="noreferrer" className="-my-2 inline-flex items-center py-2 gap-1 font-medium text-primary hover:underline">
    {linkLabel(url)}
    <ExternalLink aria-hidden className="size-3" />
  </a>
);

/** Text with any web address in it turned into a link. */
export const LinkText = ({ text }: { text: string }) => (
  <>{text.split(/(https?:\/\/[^\s<>]+[^\s<>.,;:!?)])/).map((t, i) => (i % 2 ? <OutLink key={i} url={t} /> : t))}</>
);

interface RowProps {
  title: string;
  done: boolean;
  /** Ticked here but not sent yet. */
  pending?: boolean;
  sub?: boolean;
  selected: boolean;
  /** Selected for a bulk action (store day list). When set with onPick, the left control selects. */
  picked?: boolean;
  readOnly?: boolean;
  /** The small grey line under the title (who did it, steps, photos, notes…). */
  meta: ReactNode;
  /** Who is doing it: one person on a shift, one or more on a project. */
  people: Person[];
  /** The show/hide steps button, for a task with steps. */
  expander?: ReactNode;
  /** Fields that can be changed right on the row. */
  fields?: ReactNode;
  /** Projects: left control still marks done. Store day list uses onPick instead. */
  onToggle?: () => void;
  onPick?: () => void;
  onOpen: () => void;
  onAssign: () => void;
}

/** One task in a list: the tick or select box, the title and its details, and who is doing it. */
export function TaskRow({ title, done, pending, sub, selected, picked, readOnly, meta, people, expander, fields, onToggle, onPick, onOpen, onAssign }: RowProps) {
  const who = people.map((p) => firstName(p.name)).join(" + ");
  const selecting = Boolean(onPick);
  return (
    <div className={cx("flex items-stretch transition-colors", sub && "pl-6 sm:pl-8", (selected || picked) && "bg-tone-soft shadow-[inset_3px_0_0_var(--tone)]")}>
      <button
        aria-label={selecting ? (picked ? `Unselect ${title}` : `Select ${title}`) : done ? `Undo ${title}` : `Done: ${title}`}
        aria-pressed={selecting ? Boolean(picked) : done}
        disabled={readOnly && !selecting}
        onClick={selecting ? onPick : onToggle}
        className="flex w-14 shrink-0 items-center justify-center disabled:opacity-60 sm:w-16"
      >
        {selecting ? (
          <span
            className={cx(
              "flex size-7 items-center justify-center rounded-md border-2 transition",
              picked ? "border-primary bg-primary text-primary-foreground" : "border-ring bg-card",
              done && !picked && "opacity-70",
            )}
          >
            {picked ? <Check className="size-4" strokeWidth={3} /> : done ? <Tick done small /> : null}
          </span>
        ) : (
          <Tick done={done} dim={pending} />
        )}
      </button>
      <button onClick={onOpen} className={cx("flex min-h-15 min-w-0 flex-1 flex-col justify-center gap-0.5 py-2.5 pr-2 text-left", !selected && !picked && "hover:bg-muted/70")}>
        <span className={cx("text-[16px] leading-snug", Boolean(fields) && "line-clamp-3 break-words")}>
          <span className="strike" data-done={done}>
            {title}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] text-muted-foreground empty:hidden">{meta}</span>
      </button>
      {expander}
      {fields}
      <button
        disabled={readOnly}
        onClick={onAssign}
        aria-label={who ? `Doing it: ${who}. Change` : "Pick who is doing it"}
        className="group flex shrink-0 items-center gap-2 px-3 sm:px-4"
      >
        {people.length ? (
          <>
            <span className="hidden max-w-36 truncate text-sm text-muted-foreground md:inline">{who}</span>
            <span key={people.map((p) => p.id).join()} className="pop inline-flex -space-x-2 transition-transform group-enabled:group-hover:scale-110">
              {people.map((p) => (
                <span key={p.id} className="rounded-full ring-2 ring-card">
                  <Avatar id={p.id} name={p.name} />
                </span>
              ))}
            </span>
          </>
        ) : (
          <span
            className={cx(
              "flex size-8 items-center justify-center rounded-full border border-dashed border-ring text-muted-foreground transition group-enabled:group-hover:border-primary group-enabled:group-hover:bg-accent group-enabled:group-hover:text-primary",
              readOnly && "opacity-0",
            )}
          >
            <UserPlus className="size-4" />
          </span>
        )}
      </button>
    </div>
  );
}

/** Beside the list on a wide screen (iPad landscape, desktop); a sheet over it on anything narrower. */
export function DetailPane({ wide, title, empty, onClose, children }: { wide: boolean; title: string | null; empty: string; onClose: () => void; children: ReactNode }) {
  if (!wide) {
    return title !== null ? (
      <Sheet title={title} onClose={onClose}>
        {children}
      </Sheet>
    ) : null;
  }
  return (
    <aside className="w-[26rem] shrink-0 overflow-y-auto border-l border-border bg-card xl:w-[30rem]">
      {title !== null ? (
        <div key={title} className="slide-in p-6">
          <div className="mb-4 flex items-start justify-between gap-3">
            <h2 className="text-xl font-semibold leading-snug">{title}</h2>
            <button aria-label="Close" onClick={onClose} className="-m-2 rounded-full p-2 text-muted-foreground hover:bg-muted">
              <X className="size-5" />
            </button>
          </div>
          {children}
        </div>
      ) : (
        <div className="fade flex h-full flex-col items-center justify-center gap-3 p-10 text-center text-muted-foreground">
          <span className="flex size-14 items-center justify-center rounded-full bg-tone-soft text-tone-ink">
            <MousePointerClick className="size-6" />
          </span>
          <p>{empty}</p>
        </div>
      )}
    </aside>
  );
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex min-h-7 items-center justify-between gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Short staff checklist: who → photo (if needed) → done. The current step is highlighted. */
export function TaskSteps({
  who,
  needsPhoto,
  hasPhoto,
  done,
}: {
  who: boolean;
  needsPhoto: boolean;
  hasPhoto: boolean;
  done: boolean;
}) {
  const steps = [
    { id: "who", label: "Who is doing it", ok: who },
    ...(needsPhoto ? [{ id: "photo", label: "Add a photo", ok: hasPhoto }] : []),
    { id: "done", label: "Mark done", ok: done },
  ];
  const next = steps.find((s) => !s.ok)?.id;
  return (
    <ol className="flex flex-wrap gap-2">
      {steps.map((s, i) => (
        <li
          key={s.id}
          className={cx(
            "flex min-h-9 items-center gap-2 rounded-full border px-3 text-sm",
            s.ok ? "border-success/40 bg-success/10 text-success" : s.id === next ? "border-primary bg-accent text-foreground" : "border-border text-muted-foreground",
          )}
        >
          <span className="tabular-nums text-xs opacity-70">{i + 1}</span>
          {s.label}
          {s.ok && <Check className="size-3.5" strokeWidth={3} />}
        </li>
      ))}
    </ol>
  );
}

/** Done (by whom, when, and undo) or the big Mark done button. */
/** Mark done, and Undo. With `onStart`, a task can also be in progress first; `started` says by whom, while it is. */
export function DoneBar({ done, said, readOnly, blocked, onToggle, started, onStart }: {
  done: boolean;
  said: string;
  readOnly: boolean;
  blocked?: boolean;
  onToggle: () => void;
  started?: string | null;
  onStart?: (on: boolean) => void;
}) {
  if (done) {
    return (
      <div className="pop flex items-center justify-between gap-3 rounded-xl bg-success/10 px-4 py-3">
        <p className="flex items-center gap-2 font-medium text-success">
          <Check className="size-5" strokeWidth={3} />
          <span>{said}</span>
        </p>
        {!readOnly && (
          <Button variant="outline" onClick={onToggle}>
            Undo
          </Button>
        )}
      </div>
    );
  }
  const markDone = (
    <Button disabled={blocked} onClick={onToggle} className="min-h-13 w-full text-base">
      <Check className="size-5" />
      Mark done
    </Button>
  );
  if (onStart && started) {
    return (
      <div className="space-y-2">
        <div className="pop flex items-center justify-between gap-3 rounded-xl bg-sky-500/10 px-4 py-3">
          <p className="flex items-center gap-2 font-medium text-sky-700 dark:text-sky-400">
            <CircleDot className="size-5" strokeWidth={2.5} />
            <span>{started}</span>
          </p>
          {!readOnly && (
            <Button variant="outline" onClick={() => onStart(false)}>
              Undo
            </Button>
          )}
        </div>
        {!readOnly && markDone}
      </div>
    );
  }
  if (readOnly) return null;
  if (!onStart) return markDone;
  return (
    <div className="flex gap-2">
      <Button variant="outline" onClick={() => onStart(true)} className="min-h-13 shrink-0 px-5 text-base">
        <Play className="size-4" />
        Start
      </Button>
      {markDone}
    </div>
  );
}

/** "Who is doing it": the people, and a tap to change them. */
export function WhoButton({ people, readOnly, onClick }: { people: Person[]; readOnly: boolean; onClick: () => void }) {
  return (
    <button
      disabled={readOnly}
      onClick={onClick}
      className="flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg border border-border bg-card px-3 text-left transition enabled:hover:border-ring enabled:hover:bg-accent"
    >
      {people.length ? (
        <span key={people.map((p) => p.id).join()} className="pop inline-flex -space-x-2">
          {people.map((p) => (
            <span key={p.id} className="rounded-full ring-2 ring-card">
              <Avatar id={p.id} name={p.name} />
            </span>
          ))}
        </span>
      ) : (
        <span className="flex size-8 items-center justify-center rounded-full border border-dashed border-ring text-muted-foreground">
          <UserPlus className="size-4" />
        </span>
      )}
      <span className={cx("min-w-0 flex-1 truncate text-[16px]", !people.length && "text-muted-foreground")}>
        {people.length ? people.map((p) => (people.length > 1 ? firstName(p.name) : p.name)).join(" + ") : readOnly ? "No one" : "Pick a person"}
      </span>
      {!readOnly && people.length > 0 && <span className="text-sm text-muted-foreground">Change</span>}
    </button>
  );
}

/** The note box grows with what is typed (about 40 characters a line on a phone), up to 8 lines, then scrolls. */
const noteRows = (text: string) => Math.min(8, text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 40)), 0));

/** A task's notes, oldest first, and the box to add one. `onSend` throws to keep the text. */
export function Notes({ notes, names, readOnly, when = time, onSend, title = "Notes", hint, placeholder = "Add a note for the team…" }: {
  notes: NoteLike[];
  title?: string;
  /** Who can read these, shown above the box. */
  hint?: ReactNode;
  placeholder?: string;
  names: Map<string, string>;
  readOnly: boolean;
  when?: (iso: string) => string;
  onSend: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const send = async () => {
    if (!text.trim()) return;
    await onSend(text.trim());
    setText("");
  };
  return (
    <Section title={notes.length ? `${title} · ${notes.length}` : title}>
      <div className="space-y-3">
        {hint && <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">{hint}</p>}
        {notes.length > 0 && (
          <ul className="space-y-3">
            {notes.map((c) => (
              <li key={c.id} className={cx("flex gap-3", c.reply_to && "pl-11")}>
                <Avatar id={c.by} name={names.get(c.by) ?? "?"} />
                <div className="rise min-w-0 flex-1 rounded-lg bg-muted px-3 py-2">
                  <p className="text-sm text-muted-foreground">
                    {firstName(names.get(c.by)) || "Someone"} · {when(c.at)}
                  </p>
                  <p className="whitespace-pre-wrap break-words"><LinkText text={c.text} /></p>
                </div>
              </li>
            ))}
          </ul>
        )}
        {!notes.length && readOnly && <p className="text-muted-foreground">No notes.</p>}
        {!readOnly && (
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              send().catch(() => undefined);
            }}
          >
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                // Enter starts a new line, as in a message; Cmd/Ctrl+Enter sends from a keyboard.
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  send().catch(() => undefined);
                }
              }}
              rows={noteRows(text)}
              aria-label="Add a note"
              placeholder={placeholder}
              className={cx(inputClass, "resize-none py-2 leading-snug")}
            />
            <Button type="submit" aria-label="Send note" disabled={!text.trim()} className="shrink-0 px-3">
              <Send className="size-4" />
            </Button>
          </form>
        )}
      </div>
    </Section>
  );
}

/** "Find a task": matches every word typed, anywhere in the task. */
export function SearchBox({ query, onChange, onDone }: { query: string; onChange: (q: string) => void; onDone?: () => void }) {
  return (
    <div className="relative mb-2">
      <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground" />
      <input
        type="search"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onDone}
        placeholder="Find a task"
        aria-label="Find a task"
        enterKeyHint="search"
        className={cx(inputClass, "pl-10 pr-11 [&::-webkit-search-cancel-button]:hidden")}
      />
      {query && (
        <button aria-label="Clear search" onClick={() => onChange("")} className="absolute right-1 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-muted">
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}

export const searchWords = (query: string) => query.trim().toLowerCase().split(/\s+/).filter(Boolean);
export const matchesWords = (words: string[], ...text: (string | null | undefined)[]) => {
  const hay = text.join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
};

const SEGMENT = "min-h-9 whitespace-nowrap rounded-md px-2.5 text-sm font-medium transition sm:px-3";
const segmentTone = (on: boolean) => (on ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground");

/** The last segment of the filter tabs: "Person ▾" opens the list of people; once one is picked the segment
 * shows their name and count and is the lit one. Another tab puts it back. */
export function PersonSegment({ people, value, active, n, onPick }: {
  people: { id: string; label: string }[];
  value: string;
  active: boolean;
  n: number;
  onPick: (id: string) => void;
}) {
  const picked = people.find((p) => p.id === value);
  return (
    <span className={cx(SEGMENT, "relative flex items-center gap-1 focus-within:outline-2 focus-within:outline-ring", segmentTone(active))}>
      {active && picked ? (
        <>
          {picked.label} <span className="tabular-nums opacity-60">{n}</span>
        </>
      ) : (
        "Person"
      )}
      <ChevronDown aria-hidden className="size-3.5 opacity-60" />
      <select
        aria-label="Show one person's tasks"
        value={picked ? value : ""}
        onChange={(e) => onPick(e.target.value)}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      >
        <option value="" disabled>
          Pick a person
        </option>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
    </span>
  );
}

/** All / Mine / Unassigned with counts, plus `extra` (the person segment) in the same group so who is doing
 * it is one choice. `children` (the narrowings) share one row that fills a phone's width; `below` is a
 * full-width line under it, such as the Done date range. */
export function FilterBar<F extends string>({ options, value, onChange, extra, children, below }: {
  options: { id: F; label: string; n: number }[];
  value: F;
  onChange: (f: F) => void;
  extra?: ReactNode;
  children?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <div className="mb-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div role="group" aria-label="Show" className="flex max-w-full gap-0.5 rounded-lg bg-muted p-1 sm:gap-1">
          {options.map((f) => (
            <button key={f.id} aria-pressed={value === f.id} onClick={() => onChange(f.id)} className={cx(SEGMENT, segmentTone(value === f.id))}>
              {f.label} <span className="tabular-nums opacity-60">{f.n}</span>
            </button>
          ))}
          {extra}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">{children}</div>
      </div>
      {below}
    </div>
  );
}

/** A narrowing beside the filter tabs (who, priority, done). `plain` (the first option unless given) is the
 * resting choice; any other is highlighted so a narrowed list is never mistaken for the whole one. */
export function FilterSelect<V extends string>({ label, value, options, onChange, plain }: {
  label: string;
  value: V;
  options: { id: V; label: string }[];
  onChange: (v: V) => void;
  plain?: V;
}) {
  const narrowed = value !== (plain ?? options[0]?.id);
  return (
    <span className="relative flex min-w-0 flex-auto sm:flex-none">
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value as V)}
        className={cx(
          "h-10 w-full min-w-0 cursor-pointer appearance-none truncate rounded-lg border bg-card pl-3 pr-7 text-sm font-medium shadow-card transition focus-visible:outline-2 focus-visible:outline-ring sm:w-auto",
          narrowed ? "border-primary bg-primary/5 text-primary" : "border-border text-foreground hover:bg-muted/60",
        )}
      >
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown aria-hidden className={cx("pointer-events-none absolute right-2 top-1/2 size-4 -translate-y-1/2", narrowed ? "text-primary" : "text-muted-foreground")} />
    </span>
  );
}

const DONE_WINDOWS: { id: DoneWindow; label: string }[] = [
  { id: "hide", label: "Hide done" },
  { id: "1", label: "Done · 1 day" },
  { id: "3", label: "Done · 3 days" },
  { id: "7", label: "Done · 7 days" },
  { id: "custom", label: "Done · dates" },
  { id: "all", label: "All done" },
];

/** Which done work to list beside the open work, which always shows. Picking dates starts at the last
 * week up to today. */
export function DoneFilter({ value, onChange, from, onRange, today, plain }: {
  value: DoneWindow;
  onChange: (w: DoneWindow) => void;
  from: string;
  onRange: (from: string, to: string) => void;
  today: string;
  plain: DoneWindow;
}) {
  return (
    <FilterSelect
      label="Done tasks"
      value={value}
      plain={plain}
      options={DONE_WINDOWS}
      onChange={(w) => {
        if (w === "custom" && !from) onRange(addDays(today, -6), today);
        onChange(w);
      }}
    />
  );
}

/** The Done date range: From is any past day, To is today unless moved back. */
export function DoneRange({ from, to, today, onRange }: { from: string; to: string; today: string; onRange: (from: string, to: string) => void }) {
  const box = "h-10 w-full min-w-0 rounded-lg border border-border bg-card px-2 text-sm text-foreground sm:w-40";
  const caption = "flex h-5 items-center justify-between text-xs font-medium text-muted-foreground";
  return (
    <div className="fade grid grid-cols-2 gap-2 rounded-xl bg-muted p-2 sm:ml-auto sm:flex sm:w-fit sm:items-end">
      <div className="min-w-0">
        <div className={caption}>Done from</div>
        <input
          type="date"
          aria-label="Done from"
          value={from}
          max={to || today}
          onChange={(e) => onRange(e.target.value, to && e.target.value > to ? e.target.value : to)}
          className={box}
        />
      </div>
      <div className="min-w-0">
        <div className={caption}>
          To
          {to !== today && (
            <button onClick={() => onRange(from, today)} className="rounded px-1 text-primary hover:underline">
              Today
            </button>
          )}
        </div>
        <input
          type="date"
          aria-label="Done to"
          value={to}
          min={from || undefined}
          max={today}
          onChange={(e) => onRange(from, e.target.value || today)}
          className={box}
        />
      </div>
    </div>
  );
}

/** The last row of a list. */
export function AddRow({ onClick }: { onClick: () => void }) {
  return (
    <li>
      <button onClick={onClick} className="group flex min-h-13 w-full items-center gap-3 px-4 text-left font-medium text-primary hover:bg-accent">
        <Plus className="size-5 transition-transform group-hover:rotate-90" />
        Add a task
      </button>
    </li>
  );
}
