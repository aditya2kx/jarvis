import { Camera, Check, ChevronRight, MapPin, Plus, Trash2, X } from "lucide-react";
import { useRef, useState } from "react";
import { eventGap, sameEvent, type Item, type Viewer } from "./goalRules";
import { Notes, OutLink } from "./parts";
import { AddPhotos, PhotoGrid } from "./Photos";
import { Button, cx, dayLabel, Field, Input, inputClass, Notice, Sheet } from "./ui";

interface Props {
  items: Item[];
  /** Events needed; the ones not planned yet are listed as empty tasks. */
  target: number;
  viewer: Viewer;
  /** Who is looking, as named on comments. */
  owner: string;
  today: string;
  /** The period's first and last day: an event belongs to the period it happens in. */
  range: [string, string];
  store?: string;
  when: (iso: string) => string;
  on: EventActions;
}

/** What can be done with an event. Each resolves once it is saved, or rejects after the reason was shown. */
export interface EventActions {
  /** Saves the details and returns the event's id. */
  save: (e: { id?: string; title: string; date: string; address: string; about: string; done?: boolean }) => Promise<string>;
  remove: (id: string) => Promise<void>;
  addPhoto: (id: string, file: Blob) => Promise<void>;
  removePhoto: (id: string, path: string) => Promise<void>;
  drop: (id: string, reason: string) => Promise<void>;
  undrop: (item: Item) => Promise<void>;
  comment: (id: string, text: string) => Promise<void>;
}

const pill = "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium";

function EventPill({ item, today }: { item: Item; today: string }) {
  if (item.state === "dropped") return <span className={cx(pill, "bg-muted text-muted-foreground")}>Doesn't count</span>;
  if (item.state === "counts") return <span className={cx(pill, "inline-flex items-center gap-1 bg-success/12 text-success")}><Check aria-hidden className="size-3" />Done</span>;
  if (item.date > today) return <span className={cx(pill, "bg-muted text-foreground")}>Coming up</span>;
  return <span className={cx(pill, "bg-primary/10 text-primary")}>{item.event?.photos?.length ? "Mark it done" : "Needs photos"}</span>;
}

/** The month's events as tasks: one per event, filled in when it is planned and done once it has photos. */
export function EventTasks({ items, target, viewer, on, ...rest }: Props) {
  const [open, setOpen] = useState<string | null>(null);
  const live = items.filter((i) => i.state !== "dropped").length;
  const empty = Math.max(0, target - live);
  const row = "flex min-h-14 w-full items-center gap-3 px-1 py-2.5 text-left transition hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-muted";
  return (
    <>
      <ul className="-mx-1 divide-y divide-border">
        {items.map((i) => {
          const photos = i.event?.photos?.length ?? 0;
          return (
            <li key={i.id}>
              <button className={row} onClick={() => setOpen(i.id)}>
                <span className="w-14 shrink-0 text-[12px] tabular-nums text-muted-foreground">{dayLabel(i.date).replace(/^\w+, /, "")}</span>
                <span className="min-w-0 flex-1">
                  <span className={cx("block text-[14px]", i.state === "dropped" && "text-muted-foreground")}>{i.title}</span>
                  <span className="flex flex-wrap items-center gap-x-2 text-[12px] text-muted-foreground">
                    {(i.event?.address || i.event?.about || i.detail) && <span className="line-clamp-2">{i.event?.address || i.event?.about || i.detail}</span>}
                    {photos > 0 && <span className="inline-flex items-center gap-1"><Camera aria-hidden className="size-3" />{photos}</span>}
                  </span>
                </span>
                <EventPill item={i} today={rest.today} />
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          );
        })}
        {Array.from({ length: empty }, (_, n) => (
          <li key={`empty-${n}`}>
            <button className={row} onClick={() => setOpen("new")}>
              <span className="w-14 shrink-0 text-[12px] text-muted-foreground">No date</span>
              <span className="min-w-0 flex-1 text-[14px] text-muted-foreground">Event {live + n + 1}, not planned yet</span>
              <span className="shrink-0 text-[13px] font-medium text-primary">Plan it</span>
            </button>
          </li>
        ))}
      </ul>
      {empty === 0 && (
        <Button variant="outline" className="min-h-10" onClick={() => setOpen("new")}>
          <Plus className="size-4" />
          Add another event
        </Button>
      )}
      {open && <EventSheet key={open === "new" ? open : undefined} item={items.find((i) => i.id === open)} items={items} viewer={viewer} on={on} onSaved={setOpen} onClose={() => setOpen(null)} {...rest} />}
    </>
  );
}

function EventSheet({ item, items, viewer, owner, today, range, store, when, on, onSaved, onClose }: Omit<Props, "target"> & { item?: Item; onSaved: (id: string) => void; onClose: () => void }) {
  const [typed, setTyped] = useState<Partial<Item>>({});
  /** Several photos picked for a new event all go to the one event saved for the first. */
  const savedId = useRef(item?.id);
  const [reopened, setReopened] = useState(false);
  const [busy, setBusy] = useState(false);
  const base: Item = item ?? { id: "", date: "", title: "", source: "Event tasks", state: "planned", store };
  // Photos and comments are saved as they are added, so only the typed fields wait for Save.
  const draft: Item = { ...base, ...typed, event: { ...base.event, ...typed.event, photos: base.event?.photos }, state: reopened ? "planned" : base.state };
  const [reason, setReason] = useState("");
  const [dropping, setDropping] = useState(false);
  const event = draft.event ?? {};
  const photos = event.photos ?? [];
  const set = (patch: Partial<Item>) => setTyped((d) => ({ ...d, ...patch }));
  const setEvent = (patch: NonNullable<Item["event"]>) => setTyped((d) => ({ ...d, event: { ...d.event, ...patch } }));
  const twin = sameEvent(items, draft);
  const gap = eventGap(draft, today);
  const inRange = draft.date >= range[0] && draft.date <= range[1];
  const ready = Boolean(draft.title.trim() && inRange && !twin);
  const fields = (done?: boolean) => ({ id: item?.id, title: draft.title.trim(), date: draft.date, address: event.address ?? "", about: event.about ?? "", done });
  /** Runs one change; the sheet stays open when it did not go through, so nothing typed is lost. */
  const run = async (work: () => Promise<unknown>, close = true) => {
    setBusy(true);
    try {
      await work();
      if (close) onClose();
    } catch {
      // The reason is already on screen.
    } finally {
      setBusy(false);
    }
  };
  const comments = item?.comments ?? [];
  const locked = draft.state !== "planned";
  return (
    <Sheet title={item ? item.title : "Plan an event"} onClose={onClose}>
      <div className="space-y-5">
        {(item?.detail || item?.links) && (
          <Notice>
            {item.detail}
            {item.links?.map((url) => <span key={url}> <OutLink url={url} /></span>)}
          </Notice>
        )}
        {draft.state === "dropped" && <Notice>{draft.decision?.by} said this one doesn't count{draft.decision?.reason ? `: ${draft.decision.reason}` : "."}</Notice>}
        <fieldset disabled={locked} className="space-y-4 disabled:opacity-70">
          <Field label="Name">
            <Input value={draft.title} onChange={(e) => set({ title: e.target.value })} placeholder="e.g. Pilates studio anniversary" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-[1fr_1.6fr]">
            <Field label="Date">
              <Input type="date" min={range[0]} max={range[1]} value={draft.date} onChange={(e) => set({ date: e.target.value })} />
            </Field>
            <Field label="Address">
              <Input value={event.address ?? ""} onChange={(e) => setEvent({ address: e.target.value })} placeholder="Street and city, or our store" />
            </Field>
          </div>
          <Field label="Short description">
            <textarea rows={2} value={event.about ?? ""} onChange={(e) => setEvent({ about: e.target.value })} placeholder="What we're bringing and who's going" className={cx(inputClass, "resize-none py-2 leading-snug")} />
          </Field>
        </fieldset>
        <div className="space-y-2">
          <p className="text-sm font-medium">Photos</p>
          <PhotoGrid token="" photos={photos.map((path) => ({ path, by: null, at: null }))} names={new Map()} canRemove={() => !locked} onRemove={async (p) => { if (item) await on.removePhoto(item.id, p.path); }} />
          {!locked && (ready || item ? (
            <AddPhotos
              label="Add photos"
              onFile={async (f) => {
                // A new event is saved first, so the photo has somewhere to go.
                savedId.current ??= await on.save(fields());
                await on.addPhoto(savedId.current, f);
                if (!item) onSaved(savedId.current);
              }}
            />
          ) : <p className="text-[13px] text-muted-foreground">Add the name and date first, then photos.</p>)}
        </div>
        {twin && <Notice tone="error">{twin.title} is already on this day at the same place. One place on one day is one event.</Notice>}
        {draft.date && !inRange && <Notice tone="error">Pick a day in this month. An event counts in the month it happens.</Notice>}
        {draft.state === "planned" && ready && gap && <p className="text-[13px] text-muted-foreground">{gap}</p>}
        {dropping ? (
          <div className="flex gap-2">
            <Input autoFocus aria-label="Why it doesn't count" placeholder="Why it doesn't count (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <Button className="shrink-0 whitespace-nowrap" disabled={busy} onClick={() => item && run(() => on.drop(item.id, reason.trim()))}>Doesn't count</Button>
            <Button variant="ghost" aria-label="Cancel" className="px-2" onClick={() => setDropping(false)}><X className="size-4" /></Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {item && item.state === "planned" && (
              <Button variant="ghost" className="order-last mr-auto" disabled={busy} onClick={() => run(() => on.remove(item.id))}>
                <Trash2 className="size-4" />
                Remove
              </Button>
            )}
            {item && viewer.owner && draft.state !== "dropped" && <Button variant="ghost" className="order-last" onClick={() => setDropping(true)}>Doesn't count</Button>}
            {draft.state === "planned" && (
              <div className="flex w-full gap-2">
                <Button variant="outline" className="flex-1" disabled={!ready || busy} onClick={() => run(() => on.save(fields(reopened ? false : undefined)))}>Save</Button>
                <Button className="flex-1" disabled={!ready || gap !== null || busy} onClick={() => run(() => on.save(fields(true)))}><Check className="size-4" />Mark done</Button>
              </div>
            )}
            {draft.state === "counts" && <Button variant="outline" onClick={() => setReopened(true)}>Change it</Button>}
            {draft.state === "dropped" && viewer.owner && <Button variant="outline" disabled={busy} onClick={() => item && run(() => on.undrop(item))}>Put it back</Button>}
          </div>
        )}
        {event.address && locked && (
          <a href={`https://maps.apple.com/?q=${encodeURIComponent(event.address)}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] font-medium text-primary hover:underline">
            <MapPin aria-hidden className="size-3.5" />
            Open in Maps
          </a>
        )}
        {item && (
          <Notes
            title="Comments"
            placeholder={viewer.owner ? "Add a comment" : `Add a comment for ${owner} and the team`}
            notes={comments.map((c, n) => ({ id: String(n), by: c.by, at: c.at, text: c.reason }))}
            names={new Map(comments.map((c) => [c.by, c.by]))}
            readOnly={false}
            when={when}
            onSend={(text) => on.comment(item.id, text)}
          />
        )}
      </div>
    </Sheet>
  );
}
