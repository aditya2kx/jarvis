import { useEffect, useState } from "react";
import { api, isOffline, SHOP, type Bootstrap, type Count, type CountItem, type Session } from "./api";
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

export function CountForm({ boot, session, date, names, readOnly, tryout, onClose }: Props) {
  const [draft, setDraft] = useState<Draft>(() => (readOnly ? null : JSON.parse(localStorage.getItem(draftKey(boot.store.id, date)) ?? "null")) ?? EMPTY);
  const [saved, setSaved] = useState<Count | null>(null);
  const [yesterday, setYesterday] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const me = session.staff.id;
  const shop = me === SHOP;
  const [assigneeId, setAssigneeId] = useState<string | null>(shop ? null : me);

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

  const filled = boot.store.count_items.filter((i) => draft.items[i.id]?.trim()).length;
  const photos = saved?.photos ?? [];
  const whoName = assigneeId ? names.get(assigneeId) : undefined;

  const submit = async () => {
    if (!assigneeId) {
      setPicking(true);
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

  const fieldLabel = (i: CountItem) => {
    const bits = [i.unit, i.example ? `e.g. ${i.example}` : ""].filter(Boolean).join(" · ");
    return (
      <span className="block">
        <span>{i.name}</span>
        {bits && <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{bits}</span>}
      </span>
    );
  };

  return (
    <Sheet title={`Closing count · ${dayLabel(date)}`} onClose={onClose}>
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
          {!assigneeId && !readOnly && <Notice>Pick who is counting — then fill the numbers and send.</Notice>}
        </section>
        {sections(boot.store.count_items).map(([section, items]) => (
          <section key={section} className="space-y-2">
            {section && <h3 className="text-sm font-medium text-muted-foreground">{section}</h3>}
            <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
              {items.map((i) => (
                <Field key={i.id} label={fieldLabel(i)}>
                  <div className="flex items-center gap-2">
                    <Input
                      inputMode={i.kind === "number" ? "decimal" : "text"}
                      autoComplete="off"
                      autoCapitalize="off"
                      disabled={readOnly}
                      placeholder={i.example || undefined}
                      value={draft.items[i.id] ?? ""}
                      onChange={(e) => setDraft((d) => ({ ...d, items: { ...d.items, [i.id]: e.target.value } }))}
                      className="flex-1"
                    />
                    {yesterday[i.id] && (
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title="Yesterday">
                        yday {yesterday[i.id]}
                      </span>
                    )}
                  </div>
                </Field>
              ))}
            </div>
          </section>
        ))}
        <Field label="Tips ($)">
          <Input inputMode="decimal" disabled={readOnly} value={draft.tips ?? ""} onChange={(e) => setDraft((d) => ({ ...d, tips: e.target.value }))} />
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
          <Button onClick={submit} disabled={busy || filled === 0} className="w-full">
            {busy ? "Sending…" : `Send count (${filled}/${boot.store.count_items.length} filled)`}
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
