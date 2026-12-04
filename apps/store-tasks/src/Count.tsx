import { useEffect, useState } from "react";
import { api, isOffline, SHOP, type Bootstrap, type Count, type CountItem, type Session } from "./api";
import { displayEntry, entryComplete, entrySpec, formatEntry, parseEntry, sanitizeQty, withDefaultUnit } from "./countEntry";
import { PersonPicker } from "./People";
import { AddPhotos, PhotoGrid } from "./Photos";
import { TaskSteps, WhoButton } from "./parts";
import { Button, cx, dayLabel, Field, firstName, Input, inputClass, Notice, Sheet, time } from "./ui";

type Draft = Pick<Count, "items" | "notes" | "tips">;

const EMPTY: Draft = { items: {}, notes: { shift: "", low: "", out: "" }, tips: "" };

/** The form's sections in order; fields without one (added since) come last, under "Other". */
function sections(items: CountItem[]): [string, CountItem[]][] {
  const out = new Map<string, CountItem[]>();
  for (const i of items) {
    const key = i.section ?? (items.some((x) => x.section) ? "Other" : "");
    out.set(key, [...(out.get(key) ?? []), i]);
  }
  return [...out];
}
// Austin's drafts predate a second store and keep their key.
const draftKey = (store: string, date: string) => (store === "palmetto" ? `st.count.${date}` : `st.count.${store}.${date}`);

interface Props {
  boot: Bootstrap;
  session: Session;
  date: string;
  names: Map<string, string>;
  /** A day done in ClickUp: the count is shown, not edited. */
  readOnly: boolean;
  /** ClickUp still runs this day: a count sent here is a try-out the ClickUp count replaces. */
  tryout: boolean;
  onClose: () => void;
}

function Qty({
  value,
  disabled,
  onChange,
  ariaLabel,
  narrow,
}: {
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
  ariaLabel: string;
  /** Second quantity (% / stacks) — still tappable, not crushed. */
  narrow?: boolean;
}) {
  return (
    <input
      type="text"
      inputMode="decimal"
      enterKeyHint="next"
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      disabled={disabled}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(sanitizeQty(e.target.value))}
      className={cx(
        "min-h-11 shrink-0 rounded-lg border border-border bg-card px-3 text-base tabular-nums transition-colors hover:border-ring disabled:opacity-60",
        narrow ? "w-16 sm:w-20" : "w-24 sm:w-28",
      )}
    />
  );
}

function CountFieldRow({
  item,
  value,
  yesterday,
  readOnly,
  missing,
  onChange,
}: {
  item: CountItem;
  value: string;
  yesterday?: string;
  readOnly: boolean;
  missing: boolean;
  onChange: (next: string) => void;
}) {
  const field = withDefaultUnit(item);
  const spec = entrySpec(field.unit);
  const parts = parseEntry(value, spec);
  const setPart = (which: "a" | "b", next: string) => {
    const a = which === "a" ? next : parts.a;
    const b = which === "b" ? next : parts.b;
    onChange(formatEntry(a, b, spec));
  };
  const yday = yesterday ? displayEntry(yesterday, spec) || yesterday : "";

  return (
    <Field label={field.name}>
      <div
        className={cx(
          "flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg",
          missing && !readOnly && "ring-1 ring-destructive/40 ring-offset-2 ring-offset-card",
        )}
      >
        {spec.mode === "number" && (
          <>
            <Qty value={parts.a} disabled={readOnly} onChange={(v) => setPart("a", v)} ariaLabel={field.name} />
            {spec.unitA && <span className="shrink-0 text-sm text-muted-foreground">{spec.unitA}</span>}
          </>
        )}
        {spec.mode === "whole_pct" && (
          <>
            <Qty value={parts.a} disabled={readOnly} onChange={(v) => setPart("a", v)} ariaLabel={`${field.name} whole`} />
            <span className="shrink-0 text-sm text-muted-foreground">{spec.unitA}</span>
            <span className="text-muted-foreground">+</span>
            <Qty narrow value={parts.b} disabled={readOnly} onChange={(v) => setPart("b", v)} ariaLabel={`${field.name} open percent`} />
            <span className="shrink-0 text-sm text-muted-foreground">{spec.unitB}</span>
          </>
        )}
        {spec.mode === "pair" && (
          <>
            <Qty value={parts.a} disabled={readOnly} onChange={(v) => setPart("a", v)} ariaLabel={`${field.name} ${spec.unitA}`} />
            <span className="shrink-0 text-sm text-muted-foreground">{spec.unitA}</span>
            <span className="text-muted-foreground">+</span>
            <Qty narrow value={parts.b} disabled={readOnly} onChange={(v) => setPart("b", v)} ariaLabel={`${field.name} ${spec.unitB}`} />
            <span className="shrink-0 text-sm text-muted-foreground">{spec.unitB}</span>
          </>
        )}
        {yday && (
          <span className="basis-full text-xs tabular-nums text-muted-foreground sm:ml-auto sm:basis-auto" title="Last count">
            last {yday}
          </span>
        )}
      </div>
    </Field>
  );
}

export function CountForm({ boot, session, date, names, readOnly, tryout, onClose }: Props) {
  const [draft, setDraft] = useState<Draft>(() => (readOnly ? null : JSON.parse(localStorage.getItem(draftKey(boot.store.id, date)) ?? "null")) ?? EMPTY);
  const [saved, setSaved] = useState<Count | null>(null);
  const [yesterday, setYesterday] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tried, setTried] = useState(false);
  const [picking, setPicking] = useState(false);
  const me = session.staff.id;
  const shop = me === SHOP;
  const [assigneeId, setAssigneeId] = useState<string | null>(shop ? null : me);
  const fields = boot.store.count_items.map(withDefaultUnit);

  // What is typed survives a locked screen or a closed tab until it is sent.
  useEffect(() => {
    if (!readOnly) localStorage.setItem(draftKey(boot.store.id, date), JSON.stringify(draft));
  }, [draft, boot.store.id, date, readOnly]);

  useEffect(() => {
    api
      .count(session.token, date)
      .then(({ count, yesterday: y }) => {
        setYesterday(y || {});
        if (!count) return;
        setSaved(count);
        if (count.submitted_by) setAssigneeId(count.submitted_by);
        if (count.submitted_at && (readOnly || !localStorage.getItem(draftKey(boot.store.id, date)) || Object.keys(draft.items).length === 0)) {
          setDraft({ items: count.items, notes: count.notes, tips: count.tips ?? "" });
        }
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per day
  }, [session.token, date]);

  const complete = fields.filter((i) => entryComplete(draft.items[i.id], entrySpec(i.unit)));
  const missing = fields.filter((i) => !entryComplete(draft.items[i.id], entrySpec(i.unit)));
  const allFilled = missing.length === 0;
  const photos = saved?.photos ?? [];
  const whoName = assigneeId ? names.get(assigneeId) : undefined;

  const submit = async () => {
    if (!assigneeId) {
      setPicking(true);
      return;
    }
    if (!allFilled) {
      setTried(true);
      setError(`Fill every field (${complete.length}/${fields.length} done). Tubs + % and boxes + stacks need both numbers.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.submitCount(session.token, date, { ...draft, assignee_id: assigneeId });
      localStorage.removeItem(draftKey(boot.store.id, date));
      onClose();
    } catch (e) {
      setError(isOffline(e) ? "No connection. Your count is saved on this device — send it when Wi-Fi is back." : (e as Error).message);
      setBusy(false);
    }
  };

  const addPhoto = async (file: Blob) => {
    setError("");
    try {
      setSaved((await api.countPhoto(session.token, date, file)).count);
    } catch (e) {
      setError(isOffline(e) ? "No connection. The photo was not saved — try again when Wi-Fi is back." : (e as Error).message);
    }
  };

  const note = (key: keyof Draft["notes"], label: string) => (
    <Field label={label}>
      <textarea
        rows={2}
        disabled={readOnly}
        value={draft.notes[key]}
        onChange={(e) => setDraft((d) => ({ ...d, notes: { ...d.notes, [key]: e.target.value } }))}
        className={cx(inputClass, "py-2")}
      />
    </Field>
  );

  return (
    <Sheet wide title={`Closing count · ${dayLabel(date)}`} onClose={onClose}>
      <div className="space-y-4">
        {tryout && !readOnly && <Notice>Try it out here. Inventory still reads the count sent in ClickUp, and that count replaces this one.</Notice>}
        {saved?.submitted_at && (
          <Notice>
            Sent{saved.submitted_by && ` by ${firstName(names.get(saved.submitted_by)) || "someone"}`} at {time(saved.submitted_at)}.
            {!readOnly && " Sending again replaces it; the earlier one is kept in history."}
          </Notice>
        )}
        {!readOnly && <TaskSteps who={Boolean(assigneeId)} needsPhoto={false} hasPhoto={false} done={Boolean(saved?.submitted_at)} />}
        <section className="space-y-2">
          <h3 className="text-sm font-medium text-muted-foreground">Who is doing the count</h3>
          <WhoButton
            people={assigneeId && whoName ? [{ id: assigneeId, name: whoName }] : []}
            readOnly={readOnly}
            onClick={() => setPicking(true)}
          />
          {!assigneeId && !readOnly && <Notice>Pick who is counting — then fill every field and send.</Notice>}
        </section>
        <Notice>Every stock field is required. Type numbers only — units stay on the field. “Last” is yesterday’s count.</Notice>
        {sections(fields).map(([section, items]) => (
          <section key={section} className="space-y-3">
            {section && <h3 className="text-sm font-medium text-muted-foreground">{section}</h3>}
            <div className="grid grid-cols-1 gap-y-3 md:grid-cols-2 md:gap-x-8">
              {items.map((i) => (
                <CountFieldRow
                  key={i.id}
                  item={i}
                  value={draft.items[i.id] ?? ""}
                  yesterday={yesterday[i.id]}
                  readOnly={readOnly}
                  missing={tried && missing.some((m) => m.id === i.id)}
                  onChange={(next) => setDraft((d) => ({ ...d, items: { ...d.items, [i.id]: next } }))}
                />
              ))}
            </div>
          </section>
        ))}
        <Field label="Tips ($)">
          <Input
            type="text"
            inputMode="decimal"
            disabled={readOnly}
            value={draft.tips ?? ""}
            onChange={(e) => setDraft((d) => ({ ...d, tips: sanitizeQty(e.target.value) }))}
            className="w-28 tabular-nums"
          />
        </Field>
        {note("low", "Running low")}
        {note("out", "Out of")}
        {note("shift", "Shift notes")}
        <section className="space-y-3">
          <h3 className="text-sm font-medium text-muted-foreground">Photos (deep clean, freezer, anything to flag)</h3>
          <PhotoGrid token={session.token} photos={photos} names={names} />
          {!photos.length && readOnly && <p className="text-muted-foreground">No photos.</p>}
          {!readOnly && <AddPhotos label="Add photo" onFile={addPhoto} />}
        </section>
        {error && <Notice tone="error">{error}</Notice>}
        {!readOnly && (
          <Button onClick={submit} disabled={busy || !allFilled || !assigneeId} className="w-full">
            {busy
              ? "Sending…"
              : allFilled
                ? "Send count"
                : `Send count (${complete.length}/${fields.length} filled)`}
          </Button>
        )}
      </div>
      {picking && (
        <PersonPicker
          title="Who is doing the count?"
          staff={boot.staff}
          me={shop ? "" : me}
          current={assigneeId}
          onClose={() => setPicking(false)}
          onPick={(id) => {
            if (!id) return;
            setAssigneeId(id);
            setPicking(false);
          }}
        />
      )}
    </Sheet>
  );
}
