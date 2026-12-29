import { CalendarDays, Camera, CircleDot, Copy, Flag, ListChecks, MessageSquare, Pencil, Plus, Repeat2, Settings, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, device, isOffline, PRIORITIES, type Priority, type Project, type TrackerDraft, type TrackerItem } from "./api";
import { GoogleSignIn } from "./App";
import { FeedbackButton } from "./Feedback";
import { AddRow, DetailPane, DoneBar, DoneFilter, DoneRange, FilterBar, FilterSelect, matchesWords, Notes, PersonSegment, SearchBox, searchWords, Section, TaskRow, TaskSteps, WhoButton } from "./parts";
import { PersonPicker } from "./People";
import { AddPhotos, PhotoGrid } from "./Photos";
import { ProjectSwitch, usePlaces } from "./Projects";
import { RepeatFields, repeatLabel } from "./Repeat";
import { RowDue, RowPriority } from "./RowFields";
import { setWhere, track } from "./steps";
import { activityOf, needsDue } from "./taskActivity";
import { Avatar, Button, cx, dayLabel, doneShown, type DoneWindow, Field, firstName, Input, inputClass, Notice, Sheet, time, updatedLabel, useWide } from "./ui";

const said = (e: unknown, offline: string) => (isOffline(e) ? offline : (e as Error).message);
const when = (iso: string) =>
  `${new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" })}, ${time(iso)}`;
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const points = (detail: string) => detail.split("\n").filter((l) => l.trim()).length;
/** Enough rows to show the whole text on a phone without scrolling inside the box. */
const rowsFor = (text: string, max: number) => Math.min(max, Math.max(2, text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 34)), 0)));

/** A project's own front door: sign in with Google, or be told this account is not on it. */
export function Door({ next, what = "this project", notice }: { next: string; what?: string; notice: string }) {
  return (
    <div className="flex min-h-full items-center justify-center bg-primary p-6 text-primary-foreground">
      <div className="w-full max-w-xs space-y-8 text-center">
        <div className="rise">
          <span role="img" aria-label="Palmetto Superfoods" className="brand-mark brand-word mx-auto block w-60" />
          <p className="mt-4 text-[15px] text-primary-foreground/80">Sign in with your own Google account to see {what}</p>
        </div>
        {notice && <div className="rounded-lg bg-card"><Notice tone="error">{notice}</Notice></div>}
        <GoogleSignIn next={next} />
      </div>
    </div>
  );
}

const PRIORITY: Record<Priority, { label: string; tone: string; rank: number }> = {
  urgent: { label: "Urgent", tone: "text-destructive", rank: 0 },
  high: { label: "High", tone: "text-amber-600", rank: 1 },
  normal: { label: "Normal", tone: "text-sky-600", rank: 2 },
  low: { label: "Low", tone: "text-muted-foreground", rank: 3 },
};
// No priority sorts with Normal: it is neither pressing nor put off.
const priorityRank = (i: TrackerItem) => (i.priority ? PRIORITY[i.priority].rank : PRIORITY.normal.rank);
type PriorityPick = "any" | Priority | "none";

const FILTERS = ["all", "mine", "unassigned"] as const;
/** Who is doing it is one choice: a tab, or one person's id. */
type Filter = string;
const FILTER_LABEL: Record<(typeof FILTERS)[number], string> = { all: "All", mine: "Mine", unassigned: "Unassigned" };
/** Prefer last change; fall back to created for older items without updated_at. */
const touchedAt = (i: TrackerItem) => i.updated_at || i.created_at;

/** A private project: the same list, detail and people picker as a store's day, apart from the stores. */
export function ProjectScreen({ id, signInError }: { id: string; signInError: string }) {
  const [data, setData] = useState<Project | null>(null);
  const [door, setDoor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("mine");
  // A project never starts over like a day does, so only the last week of done work stays in view.
  const [doneWindow, setDoneWindow] = useState<DoneWindow>("7");
  const [priority, setPriority] = useState<PriorityPick>("any");
  const [doneFrom, setDoneFrom] = useState("");
  const [doneTo, setDoneTo] = useState("");
  // `?task=<id>` opens that task, so a link can point at one.
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(location.search).get("task"));
  // What a task changed on its row said before, so it keeps its place while the rest are gone through.
  const [held, setHeld] = useState<Map<string, TrackerItem>>(() => new Map());
  useEffect(() => setHeld(new Map()), [filter, priority, query]);
  const [picking, setPicking] = useState<TrackerItem | null>(null);
  const [adding, setAdding] = useState<TrackerDraft[] | null>(null);
  const [sharing, setSharing] = useState(false);
  const [justDone, setJustDone] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");
  const wide = useWide();
  const places = usePlaces();
  const names = useMemo(() => new Map((data?.members ?? []).map((m) => [m.id, m.name])), [data?.members]);

  const load = useCallback(() => {
    api
      .project(id)
      .then((p) => {
        if (p.device) device.set(p.device);
        setData(p);
        setDoor(null);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 404) {
          // Signed in, but not on this project: offer another Google account.
          device.set(null);
          setDoor("This Google account is not on this project. Sign in with the one you were added with.");
        } else if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
          device.set(null);
          setDoor(signInError);
        } else setError(said(e, "No connection. The project needs Wi-Fi."));
      });
  }, [id, signInError]);
  useEffect(load, [load]);
  useEffect(() => setWhere({ screen: `Project · ${FILTER_LABEL[filter as keyof typeof FILTER_LABEL] ?? "Person"}`, task_id: open ?? undefined }), [filter, open]);
  const pickDone = (w: DoneWindow) => {
    track("action", `done ${w}`);
    setDoneWindow(w);
  };
  const setRange = (from: string, to: string) => {
    setDoneFrom(from);
    setDoneTo(to);
  };

  const put = (item: TrackerItem) => setData((d) => d && { ...d, items: d.items.map((i) => (i.id === item.id ? item : i)) });
  const save = async (item: TrackerItem, patch: Partial<TrackerDraft>, offline: string) => {
    setError("");
    put({ ...item, ...patch });
    try {
      put(await api.projectUpdate(id, item.id, patch));
    } catch (e) {
      put(item);
      setError(said(e, offline));
    }
  };

  const saveOnRow = (item: TrackerItem, patch: Partial<TrackerDraft>) => {
    track("action", `${Object.keys(patch).join()} of ${item.title} from the list`);
    setHeld((h) => (h.has(item.id) ? h : new Map(h).set(item.id, item)));
    save(item, patch, `No connection. “${item.title}” was not changed.`);
  };

  const setStatus = async (item: TrackerItem, status: TrackerItem["status"]) => {
    if ((status === "done" || status === "in_progress") && !item.owners.length) {
      setPicking(item);
      setError("Pick who is doing it first — then start or mark done.");
      return;
    }
    track("action", `${status === "done" ? "tick" : status === "in_progress" ? "start" : "undo"} project task ${item.title}`);
    setError("");
    if (status === "done") navigator.vibrate?.(12);
    const at = new Date().toISOString();
    const started = status === "open" ? { started_by: null, started_at: null } : status === "in_progress" && !item.started_by ? { started_by: data?.me ?? null, started_at: at } : {};
    put({ ...item, ...started, status, done_by: status === "done" ? (data?.me ?? null) : null, done_at: status === "done" ? at : null });
    setJustDone((s) => new Set(s).add(item.id));
    try {
      put(await api.projectUpdate(id, item.id, { status }));
      if (item.repeat) load(); // its next copy was added, or taken back
    } catch (e) {
      put(item);
      setError(said(e, "No connection. That was not saved."));
    }
  };
  // Undoing a tick goes back to where it was: in progress if someone had started it.
  const toggle = (item: TrackerItem) => setStatus(item, item.status !== "done" ? "done" : item.started_by ? "in_progress" : "open");

  if (door !== null) return <Door next={`/p/${id}`} notice={door} />;
  if (!data) {
    return (
      <div className="flex min-h-full items-center justify-center p-6">
        {error ? <Notice tone="error">{error}</Notice> : <p className="text-muted-foreground">Loading…</p>}
      </div>
    );
  }

  const me = data.me;
  const words = searchWords(query);
  const found = (i: TrackerItem) => matchesWords(words, i.title, i.detail);
  const narrowed = (i: TrackerItem) =>
    (priority === "any" || (priority === "none" ? !i.priority : i.priority === priority));
  const inFilter = (i: TrackerItem, f: Filter) =>
    narrowed(i) && (f === "all" || (f === "mine" ? i.owners.includes(me) : f === "unassigned" ? !i.owners.length : i.owners.includes(f)));
  const person = !(FILTERS as readonly string[]).includes(filter);
  const others = data.members.filter((m) => m.id !== me).map((m) => ({ id: m.id, label: firstName(m.name) }));
  const visible = (i: TrackerItem) =>
    justDone.has(i.id) || doneShown(i.status === "done", i.done_at || touchedAt(i), doneWindow, doneFrom, doneTo);
  const count = (f: Filter) => data.items.filter((i) => found(i) && visible(i) && inFilter(i, f)).length;
  // Open work first, soonest due first (no date last), then most urgent; done work sits below, newest first.
  const byDue = (a: TrackerItem, b: TrackerItem) => (a.due ?? "9999").localeCompare(b.due ?? "9999");
  const at = (i: TrackerItem) => held.get(i.id) ?? i;
  const order = (a: TrackerItem, b: TrackerItem) =>
    Number(a.status === "done") - Number(b.status === "done") ||
    (a.status === "done" ? (b.done_at ?? "").localeCompare(a.done_at ?? "") : byDue(at(a), at(b)) || priorityRank(at(a)) - priorityRank(at(b)));
  const shown = data.items.filter((i) => found(i) && visible(i) && inFilter(i, filter)).sort(order);
  const left = data.items.filter((i) => i.status !== "done" && inFilter(i, filter)).length;
  const item = data.items.find((i) => i.id === open) ?? null;
  const switchable = places.length > 1;
  const seenBy = `Only ${data.members.map((m) => firstName(m.name)).join(", ")} can see this`;
  const meName = names.get(me) ?? "";

  return (
    <div className="mx-auto flex h-full max-w-7xl flex-col">
      <header className="border-b border-border bg-card px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {switchable ? (
              <h1 className="min-w-0">
                <ProjectSwitch places={places} current={data.id} label={data.name} />
              </h1>
            ) : (
              <>
                <span aria-hidden className="brand-mark brand-palm hidden h-9 shrink-0 text-primary sm:inline-block" />
                <h1 className="truncate text-xl font-extrabold leading-tight tracking-tight">{data.name}</h1>
              </>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <FeedbackButton project={data.id} />
            {data.admin && (
              <button aria-label="People on this project" onClick={() => setSharing(true)} className="rounded-full p-2 text-muted-foreground hover:bg-muted sm:p-2.5">
                <Settings className="size-5" />
              </button>
            )}
            <span aria-label={meName} className="hidden items-center gap-2 rounded-full border border-border bg-card py-1 pl-1 pr-3 text-[15px] font-medium sm:flex">
              <Avatar id={me} name={meName} />
              {firstName(meName)}
            </span>
          </div>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <main className="min-w-0 flex-1 overflow-y-auto px-4 pb-10 pt-3 sm:px-6">
          <SearchBox query={query} onChange={setQuery} onDone={() => query.trim() && track("action", `search "${query.trim()}"`)} />
          <FilterBar
            options={FILTERS.map((f) => ({ id: f as Filter, label: FILTER_LABEL[f], n: count(f) }))}
            value={filter}
            onChange={setFilter}
            extra={<PersonSegment people={others} value={filter} active={person} n={person ? count(filter) : 0} onPick={setFilter} />}
            below={doneWindow === "custom" && <DoneRange from={doneFrom} to={doneTo} today={today()} onRange={setRange} />}
          >
            <FilterSelect<PriorityPick>
              label="Priority"
              value={priority}
              onChange={setPriority}
              options={[{ id: "any", label: "Any priority" }, ...PRIORITIES.map((p) => ({ id: p, label: PRIORITY[p].label })), { id: "none", label: "No priority" }]}
            />
            <DoneFilter value={doneWindow} onChange={pickDone} from={doneFrom} onRange={setRange} today={today()} plain="7" />
          </FilterBar>
          <p className="mb-2 text-sm text-muted-foreground">
            {left} left · {seenBy}
          </p>
          {error && (
            <div className="mb-2 flex items-start gap-2">
              <div className="flex-1">
                <Notice tone="error">{error}</Notice>
              </div>
              <button aria-label="Dismiss" onClick={() => setError("")} className="rounded-full p-2 text-muted-foreground hover:bg-muted">
                <X className="size-4" />
              </button>
            </div>
          )}

          <ul key={filter} className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-card">
            {shown.map((i, n) => (
              <li key={i.id} className="rise" style={{ "--i": n } as React.CSSProperties}>
                <ProjectRow
                  item={i}
                  names={names}
                  selected={wide && i.id === open}
                  onToggle={() => toggle(i)}
                  onOpen={() => setOpen(open === i.id && wide ? null : i.id)}
                  onAssign={() => setPicking(i)}
                  onSave={(patch) => saveOnRow(i, patch)}
                />
              </li>
            ))}
            {shown.length === 0 && (
              <li className="px-4 py-12 text-center text-muted-foreground">
                {data.items.length === 0
                  ? "Nothing on this list yet."
                  : words.length
                    ? `No task matches “${query.trim()}”.`
                    : filter === "mine"
                      ? "Nothing open for you. Tap the person icon on a task to take it."
                      : person
                        ? `Nothing here for ${others.find((o) => o.id === filter)?.label ?? "them"}.`
                      : left === 0
                        ? "All done."
                        : "Nothing to show."}
              </li>
            )}
            <AddRow onClick={() => setAdding([])} />
          </ul>
        </main>

        <DetailPane wide={wide} title={item?.title ?? null} empty="Pick a task to see its details, who is doing it and its notes." onClose={() => setOpen(null)}>
          {item && (
            <ProjectDetail
              key={item.id}
              project={data}
              item={item}
              names={names}
              onSave={(patch, offline) => save(item, patch, offline)}
              onChanged={put}
              onToggle={() => toggle(item)}
              onStart={(on) => setStatus(item, on ? "in_progress" : "open")}
              onAssign={() => setPicking(item)}
              onDuplicate={() => setAdding([{ title: item.title, detail: item.detail, owners: item.owners, tags: item.tags, due: item.due, repeat: item.repeat, priority: item.priority }])}
              onRemoved={() => {
                setOpen(null);
                load();
              }}
            />
          )}
        </DetailPane>
      </div>

      {picking && (
        <PersonPicker
          title={`Who is doing “${picking.title}”?`}
          staff={data.members}
          me={me}
          onPick={() => undefined}
          onClose={() => setPicking(null)}
          footnote="Everyone on this project. Someone missing? Whoever runs it adds them with the gear."
          many={{
            picked: picking.owners,
            onSave: (owners) => {
              track("action", `owners of ${picking.title}`);
              save(picking, { owners }, "No connection. Who is doing it was not saved.");
              setPicking(null);
            },
          }}
        />
      )}
      {adding && (
        <AddSheet
          project={data}
          initial={adding}
          onAdded={() => {
            setAdding(null);
            setFilter("all");
            load();
          }}
          onClose={() => setAdding(null)}
        />
      )}
      {sharing && (
        <MembersSheet
          project={data}
          onSaved={(p) => {
            setData(p);
            setSharing(false);
          }}
          onClose={() => setSharing(false)}
        />
      )}
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      aria-pressed={on}
      onClick={onClick}
      className={cx(
        "flex min-h-10 items-center gap-2 rounded-full border px-3 text-[15px] font-medium transition active:scale-95",
        on ? "border-primary bg-accent text-accent-foreground" : "border-border bg-card text-muted-foreground hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

const flip = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

interface RowProps {
  item: TrackerItem;
  names: Map<string, string>;
  selected: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onAssign: () => void;
  onSave: (patch: Partial<TrackerDraft>) => void;
}

function ProjectRow({ item, names, selected, onToggle, onOpen, onAssign, onSave }: RowProps) {
  const done = item.status === "done";
  const sub = points(item.detail);
  const late = !done && item.due !== null && item.due < today();
  const meta = "flex items-center gap-1";
  return (
    <TaskRow
      title={item.title}
      done={done}
      selected={selected}
      people={item.owners.map((o) => ({ id: o, name: names.get(o) ?? "?" }))}
      onToggle={onToggle}
      onOpen={onOpen}
      onAssign={onAssign}
      fields={
        !done && (
          <div className="flex shrink-0 flex-col justify-center gap-1.5 py-2.5 lg:flex-row lg:items-center">
            <RowDue title={item.title} due={item.due} late={late} onSave={(due) => onSave({ due })} />
            <RowPriority
              title={item.title}
              value={item.priority ?? null}
              options={PRIORITIES.map((p) => ({ id: p, label: PRIORITY[p].label }))}
              tone={item.priority ? PRIORITY[item.priority].tone : undefined}
              onSave={(priority) => onSave({ priority })}
            />
          </div>
        )
      }
      meta={
        <>
          {item.status === "in_progress" && (
            <span className={cx(meta, "font-medium text-sky-700 dark:text-sky-400")}>
              <CircleDot className="size-3.5" />
              In progress
            </span>
          )}
          {done && item.done_at && <span className={cx(meta, "text-success")}>{[firstName(names.get(item.done_by ?? "")), when(item.done_at)].filter(Boolean).join(" · ")}</span>}
          {!done && touchedAt(item) && <span className="text-muted-foreground">{updatedLabel(touchedAt(item), today())}</span>}
          {done && item.priority && (
            <span className={cx(meta, "font-medium", PRIORITY[item.priority].tone)}>
              <Flag className="size-3.5 fill-current" />
              {PRIORITY[item.priority].label}
            </span>
          )}
          {item.tags.map((t) => (
            <span key={t} className="rounded-full bg-muted px-1.5 font-medium">
              {t}
            </span>
          ))}
          {done && item.due && (
            <span className={meta}>
              <CalendarDays className="size-3.5" />
              Due {dayLabel(item.due)}
            </span>
          )}
          {item.repeat && (
            <span className={meta}>
              <Repeat2 className="size-3.5" />
              {repeatLabel(item.repeat, today())}
            </span>
          )}
          {sub > 0 && (
            <span className={meta}>
              <ListChecks className="size-3.5" />
              {sub} {sub === 1 ? "point" : "points"}
            </span>
          )}
          {(item.photos?.length ?? 0) > 0 && (
            <span className={meta}>
              <Camera className="size-3.5" />
              {item.photos!.length}
            </span>
          )}
          {item.notes.length > 0 && (
            <span className={meta}>
              <MessageSquare className="size-3.5" />
              {item.notes.length}
            </span>
          )}
        </>
      }
    />
  );
}

interface DetailProps {
  project: Project;
  item: TrackerItem;
  names: Map<string, string>;
  onSave: (patch: Partial<TrackerDraft>, offline: string) => Promise<void>;
  onChanged: (item: TrackerItem) => void;
  onToggle: () => void;
  onStart: (on: boolean) => void;
  onAssign: () => void;
  onDuplicate: () => void;
  onRemoved: () => void;
}

/** Laid out like a store task's detail: done, who, details, store and due date, notes. */
function ProjectDetail({ project, item, names, onSave, onChanged, onToggle, onStart, onAssign, onDuplicate, onRemoved }: DetailProps) {
  const { me, tags } = project;
  const [editing, setEditing] = useState<{ title: string; detail: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const done = item.status === "done";
  const owners = item.owners.map((o) => ({ id: o, name: names.get(o) ?? "?" }));
  const photos = item.photos ?? [];

  const run = async (offline: string, work: () => Promise<void>) => {
    setError("");
    try {
      await work();
    } catch (e) {
      setError(said(e, offline));
    }
  };

  const saveText = async () => {
    if (!editing?.title.trim()) return;
    setBusy(true);
    await onSave(editing, "No connection. Your changes are not saved yet.");
    setBusy(false);
    setEditing(null);
  };
  const sendNote = async (text: string) => {
    setError("");
    try {
      onChanged(await api.projectNote(project.id, item.id, text));
    } catch (e) {
      setError(said(e, "No connection. The note was not saved."));
      throw e;
    }
  };
  const remove = async () => {
    if (!window.confirm("Delete this task?")) return;
    setError("");
    try {
      await api.projectRemove(project.id, item.id);
      onRemoved();
    } catch (e) {
      setError(said(e, "No connection. It was not deleted."));
    }
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Added by {firstName(names.get(item.created_by)) || "someone"} on {when(item.created_at)}
        </p>
        {error && <Notice tone="error">{error}</Notice>}
        <TaskSteps who={item.owners.length > 0} needsPhoto={false} hasPhoto={false} done={done} />
        <DoneBar
          done={done}
          readOnly={false}
          blocked={!done && item.owners.length === 0}
          onToggle={onToggle}
          onStart={onStart}
          started={item.status === "in_progress" ? `In progress${item.started_by ? ` · ${firstName(names.get(item.started_by)) || "someone"}` : ""}${item.started_at ? ` since ${when(item.started_at)}` : ""}` : null}
          said={`Done${item.done_by ? ` by ${firstName(names.get(item.done_by)) || "someone"}` : ""}${item.done_at ? ` on ${when(item.done_at)}` : ""}`}
        />
        {!done && item.owners.length === 0 && <Notice>Pick who is doing it first — then start or mark done.</Notice>}
      </div>

      <Section title="Who is doing it">
        <div className="flex gap-2">
          <WhoButton people={owners} readOnly={false} onClick={onAssign} />
          {!item.owners.includes(me) && (
            <Button variant="outline" onClick={() => onSave({ owners: [...item.owners, me] }, "No connection. Who is doing it was not saved.")} className="min-h-12 shrink-0">
              I'll do it
            </Button>
          )}
        </div>
      </Section>

      <Section
        title="Details"
        action={
          editing === null ? (
            <button onClick={() => setEditing({ title: item.title, detail: item.detail })} className="flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-primary hover:bg-accent">
              <Pencil className="size-3.5" />
              Edit
            </button>
          ) : undefined
        }
      >
        {editing !== null ? (
          <div className="space-y-2">
            <Field label="What needs doing">
              <textarea rows={rowsFor(editing.title, 6)} value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} className={cx(inputClass, "py-2 leading-snug")} />
            </Field>
            <Field label="Points">
              <textarea
                rows={rowsFor(editing.detail, 12)}
                value={editing.detail}
                onChange={(e) => setEditing({ ...editing, detail: e.target.value })}
                placeholder="One point per line"
                className={cx(inputClass, "py-2 leading-relaxed")}
              />
            </Field>
            <div className="flex gap-2">
              <Button disabled={busy || !editing.title.trim()} onClick={saveText}>
                {busy ? "Saving…" : "Save"}
              </Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : item.detail ? (
          <p className="whitespace-pre-wrap break-words text-[16px] leading-relaxed">{item.detail}</p>
        ) : (
          <p className="text-muted-foreground">No details yet.</p>
        )}
      </Section>

      <Section title="Priority">
        <div className="flex flex-wrap gap-2">
          {PRIORITIES.map((p) => (
            <Chip key={p} on={item.priority === p} onClick={() => onSave({ priority: item.priority === p ? null : p }, "No connection. The priority was not saved.")}>
              <Flag className={cx("size-4 fill-current", PRIORITY[p].tone)} />
              {PRIORITY[p].label}
            </Chip>
          ))}
        </div>
      </Section>

      <Section title={tags.length ? "Store, due date and repeat" : "Due date and repeat"}>
        <div className="flex flex-wrap items-center gap-2">
          {tags.map((t) => (
            <Chip key={t} on={item.tags.includes(t)} onClick={() => onSave({ tags: tags.filter((x) => flip(item.tags, t).includes(x)) }, "No connection. The store was not saved.")}>
              {t}
            </Chip>
          ))}
          <Input
            type="date"
            aria-label="Due date"
            required
            value={item.due ?? ""}
            // A task always has a due date: clearing the box leaves the one it had.
            onChange={(e) => e.target.value && onSave({ due: e.target.value }, "No connection. The due date was not saved.")}
            className="w-44"
          />
        </div>
        <div className="mt-4">
          <RepeatFields
            key={item.id}
            value={item.repeat ?? null}
            onChange={(repeat) => onSave({ repeat }, "No connection. How often it repeats was not saved.")}
            date={item.due ?? today()}
            allowOnce
            onceLabel="Once"
            onceHint="Open until it is done."
            repeatHint="When it is ticked, a fresh copy is added for the next time."
          />
        </div>
      </Section>

      <Section title="Photos">
        <div className="space-y-3">
          <PhotoGrid
            token=""
            photos={photos}
            names={names}
            canRemove={(p) => project.admin || p.by === me}
            onRemove={(p) => run("No connection. The photo was not removed.", async () => onChanged(await api.projectRemovePhoto(project.id, item.id, p.path)))}
          />
          <AddPhotos label="Add photo" onFile={(f) => run("No connection. The photo was not saved.", async () => onChanged(await api.projectPhoto(project.id, item.id, f)))} />
        </div>
      </Section>

      <Notes notes={item.notes} names={names} readOnly={false} when={when} onSend={sendNote} />

      <ActivityList item={item} names={names} />

      <div className="flex flex-wrap gap-2 border-t border-border pt-5">
        <Button variant="outline" onClick={onDuplicate}>
          <Copy className="size-4" />
          Duplicate
        </Button>
        {(project.admin || item.created_by === me) && (
          <Button variant="danger" onClick={remove}>
            <Trash2 className="size-4" />
            Delete task
          </Button>
        )}
      </div>
    </div>
  );
}

/** What changed on a task, newest first, ending with who added it. */
function ActivityList({ item, names }: { item: TrackerItem; names: Map<string, string> }) {
  const [all, setAll] = useState(false);
  const nameOf = (id: string) => firstName(names.get(id)) || "Someone";
  const rows = [...activityOf(item, nameOf), { at: item.created_at, by: nameOf(item.created_by), what: "added it" }];
  const shown = all ? rows : rows.slice(0, 5);
  return (
    <Section title="Activity">
      <ul className="space-y-2 text-[14px]">
        {shown.map((a, i) => (
          <li key={i} className="break-words">
            <span className="font-medium">{a.by}</span> {a.what} <span className="whitespace-nowrap text-[12px] text-muted-foreground">· {when(a.at)}</span>
          </li>
        ))}
      </ul>
      {rows.length > shown.length && (
        <button onClick={() => setAll(true)} className="mt-1 min-h-9 text-[13px] font-medium text-primary hover:underline">Show all {rows.length}</button>
      )}
    </Section>
  );
}

interface AddSheetProps {
  project: Project;
  /** Duplicate fills the one-task form; several drafts open the review step. Empty starts a blank form. */
  initial: TrackerDraft[];
  onAdded: () => void;
  onClose: () => void;
}

const blankDraft = (me: string): TrackerDraft => ({
  title: "",
  detail: "",
  owners: [me],
  tags: [],
  due: null,
  priority: null,
  repeat: null,
});

/** One full form by default. Paste-several is opt-in for meeting notes. */
function AddSheet({ project, initial, onAdded, onClose }: AddSheetProps) {
  const { members, tags, me } = project;
  const [mode, setMode] = useState<"form" | "paste" | "review">(initial.length > 1 ? "review" : "form");
  const [draft, setDraft] = useState<TrackerDraft>(() =>
    initial.length === 1 ? { ...blankDraft(me), ...initial[0], owners: initial[0].owners.length ? initial[0].owners : [me] } : blankDraft(me),
  );
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<TrackerDraft[] | null>(initial.length > 1 ? initial : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const example = members.length > 1 ? `${firstName(members[0].name)} + ${firstName(members[1].name)}` : "a name";
  const patch = (p: Partial<TrackerDraft>) => setDraft((d) => ({ ...d, ...p }));

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(said(e, "No connection. Nothing was added; try again when Wi-Fi is back."));
    } finally {
      setBusy(false);
    }
  };
  const reviewPaste = () =>
    run(async () => {
      const { items } = await api.projectParse(project.id, text);
      if (!items.length) throw new Error("No tasks found. Put each task on its own line, or indent lines under a title for points.");
      setDrafts(items);
      setMode("review");
    });
  const addOne = () =>
    run(async () => {
      await api.projectAdd(project.id, [draft]);
      track("action", "add 1 project task");
      onAdded();
    });
  const addMany = () =>
    run(async () => {
      await api.projectAdd(project.id, drafts ?? []);
      track("action", `add ${drafts?.length} project tasks`);
      onAdded();
    });
  const editMany = (n: number, p: Partial<TrackerDraft>) => setDrafts((d) => d && d.map((x, i) => (i === n ? { ...x, ...p } : x)));

  if (mode === "paste") {
    return (
      <Sheet title="Add several from notes" onClose={onClose}>
        <div className="space-y-4">
          <Notice>
            Each numbered or plain line becomes its own task. Indent a line (or put it under a title) to make it a point of the task above — not a new task.
          </Notice>
          <textarea
            rows={9}
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Meeting notes to split into tasks"
            placeholder={`${example}\n1. First task\n   - a point of the first\n2. Second task`}
            className={cx(inputClass, "py-2.5 leading-relaxed")}
          />
          <p className="text-sm text-muted-foreground">
            A line with only names ({example}) sets who owns the tasks under it. Without one, they are yours.
          </p>
          {error && <Notice tone="error">{error}</Notice>}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button variant="outline" className="sm:flex-1" onClick={() => { setMode("form"); setError(""); }}>
              Back to one task
            </Button>
            <Button className="min-h-12 flex-1 text-base" disabled={busy || !text.trim()} onClick={reviewPaste}>
              {busy ? "Reading…" : "Review tasks"}
            </Button>
          </div>
        </div>
      </Sheet>
    );
  }

  if (mode === "review" && drafts) {
    return (
      <Sheet title={`Review ${drafts.length} ${drafts.length === 1 ? "task" : "tasks"}`} onClose={onClose}>
        <div className="space-y-4">
          <ul className="space-y-3">
            {drafts.map((d, n) => (
              <li key={n} className="space-y-2 rounded-xl border border-border p-3">
                <div className="flex items-start gap-2">
                  <textarea rows={rowsFor(d.title, 6)} aria-label="Task" value={d.title} onChange={(e) => editMany(n, { title: e.target.value })} className={cx(inputClass, "flex-1 py-2 leading-snug")} />
                  <button aria-label="Leave this one out" onClick={() => setDrafts(drafts.filter((_, i) => i !== n))} className="rounded-full p-2.5 text-muted-foreground hover:bg-muted">
                    <X className="size-4" />
                  </button>
                </div>
                {d.detail && <p className="whitespace-pre-wrap pl-1 text-sm text-muted-foreground">{d.detail}</p>}
                <Field label="Due date">
                  <Input type="date" required value={d.due ?? ""} onChange={(e) => editMany(n, { due: e.target.value || null })} className="w-44" />
                </Field>
                <div className="flex flex-wrap gap-2">
                  {members.map((m) => (
                    <Chip key={m.id} on={d.owners.includes(m.id)} onClick={() => editMany(n, { owners: flip(d.owners, m.id) })}>
                      {firstName(m.name)}
                    </Chip>
                  ))}
                  {d.tags.map((t) => (
                    <span key={t} className="flex min-h-10 items-center rounded-full bg-muted px-3 text-sm font-medium text-muted-foreground">
                      {t}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          {error && <Notice tone="error">{error}</Notice>}
          {drafts.some(needsDue) && <p className="text-sm text-muted-foreground">Every task needs a due date.</p>}
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setDrafts(null);
                setMode(text.trim() ? "paste" : "form");
              }}
            >
              Back
            </Button>
            <Button className="min-h-12 flex-1 text-base" disabled={busy || drafts.length === 0 || drafts.some((d) => !d.title.trim() || needsDue(d))} onClick={addMany}>
              {busy ? "Adding…" : `Add ${drafts.length} ${drafts.length === 1 ? "task" : "tasks"}`}
            </Button>
          </div>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet wide title="Add a task" onClose={onClose}>
      <div className="space-y-4">
        <Field label="What needs doing">
          <textarea
            rows={rowsFor(draft.title, 4)}
            autoFocus
            value={draft.title}
            onChange={(e) => patch({ title: e.target.value })}
            placeholder="Short title"
            className={cx(inputClass, "py-2 leading-snug")}
          />
        </Field>
        <Field label="Points (optional)">
          <textarea
            rows={rowsFor(draft.detail, 10)}
            value={draft.detail}
            onChange={(e) => patch({ detail: e.target.value })}
            placeholder={"One point per line\n- Improve guidance\n- Decide which tasks need a photo"}
            className={cx(inputClass, "py-2 leading-relaxed")}
          />
        </Field>
        <Section title="Who is doing it">
          <div className="flex flex-wrap gap-2">
            {members.map((m) => (
              <Chip key={m.id} on={draft.owners.includes(m.id)} onClick={() => patch({ owners: flip(draft.owners, m.id) })}>
                {firstName(m.name)}
              </Chip>
            ))}
          </div>
        </Section>
        <Section title="Priority">
          <div className="flex flex-wrap gap-2">
            {PRIORITIES.map((p) => (
              <Chip key={p} on={draft.priority === p} onClick={() => patch({ priority: draft.priority === p ? null : p })}>
                <Flag className={cx("size-4 fill-current", PRIORITY[p].tone)} />
                {PRIORITY[p].label}
              </Chip>
            ))}
          </div>
        </Section>
        <Section title={tags.length ? "Store, due date and repeat" : "Due date and repeat"}>
          <div className="flex flex-wrap items-center gap-2">
            {tags.map((t) => (
              <Chip key={t} on={draft.tags.includes(t)} onClick={() => patch({ tags: flip(draft.tags, t) })}>
                {t}
              </Chip>
            ))}
            <Input type="date" required aria-label="Due date" value={draft.due ?? ""} onChange={(e) => patch({ due: e.target.value || null })} className="w-44" />
          </div>
          <div className="mt-4">
            <RepeatFields
              value={draft.repeat ?? null}
              onChange={(repeat) => patch({ repeat })}
              date={draft.due ?? today()}
              allowOnce
              onceLabel="Once"
              onceHint="Open until it is done."
              repeatHint="When it is ticked, a fresh copy is added for the next time."
            />
          </div>
        </Section>
        {error && <Notice tone="error">{error}</Notice>}
        {draft.title.trim() && needsDue(draft) && <p className="text-sm text-muted-foreground">Pick a due date to add it.</p>}
        <Button className="min-h-12 w-full text-base" disabled={busy || !draft.title.trim() || needsDue(draft)} onClick={addOne}>
          {busy ? "Adding…" : "Add task"}
        </Button>
        <button
          type="button"
          onClick={() => { setMode("paste"); setError(""); }}
          className="w-full text-center text-sm font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          Or add several from meeting notes…
        </button>
      </div>
    </Sheet>
  );
}

interface MembersSheetProps {
  project: Project;
  onSaved: (p: Project) => void;
  onClose: () => void;
}

/** Who is on the project, by their own Google account. Whoever runs it always stays. */
function MembersSheet({ project, onSaved, onClose }: MembersSheetProps) {
  const [people, setPeople] = useState(project.members.map((m) => ({ id: m.id, name: m.name, emails: m.emails ?? [] })));
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = name.trim() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const changed = JSON.stringify(people) !== JSON.stringify(project.members.map((m) => ({ id: m.id, name: m.name, emails: m.emails ?? [] })));

  const add = () => {
    setPeople((p) => [...p, { id: "", name: name.trim(), emails: [email.trim().toLowerCase()] }]);
    setName("");
    setEmail("");
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      onSaved(await api.projectMembers(project.id, people.map(({ id, ...p }) => (id ? { id, ...p } : p))));
    } catch (e) {
      setError(said(e, "No connection. Nothing was changed."));
      setBusy(false);
    }
  };

  return (
    <Sheet title="People on this project" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">Each person signs in with their own Google account. Store staff and the shop iPad never see this project.</p>
        <ul className="divide-y divide-border rounded-xl border border-border">
          {people.map((p) => (
            <li key={p.id || p.emails[0]} className="flex min-h-14 items-center gap-3 px-3 py-2">
              <Avatar id={p.id || p.emails[0]} name={p.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[16px]">{p.name}</span>
                <span className="block truncate text-sm text-muted-foreground">{p.emails.join(", ")}</span>
              </span>
              {project.admins.includes(p.id) ? (
                <span className="text-sm text-muted-foreground">Runs it</span>
              ) : (
                <button aria-label={`Remove ${p.name}`} onClick={() => setPeople((all) => all.filter((x) => x !== p))} className="rounded-full p-2.5 text-muted-foreground hover:bg-muted">
                  <X className="size-4" />
                </button>
              )}
            </li>
          ))}
        </ul>
        <div className="space-y-2">
          <p className="text-sm font-medium text-muted-foreground">Add someone</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} className="sm:w-40" />
            <Input type="email" placeholder="Their Google account email" value={email} onChange={(e) => setEmail(e.target.value)} className="flex-1" />
            <Button variant="outline" disabled={!ready} onClick={add}>
              <Plus className="size-4" />
              Add
            </Button>
          </div>
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        <Button className="min-h-12 w-full text-base" disabled={busy || !changed} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </Sheet>
  );
}
