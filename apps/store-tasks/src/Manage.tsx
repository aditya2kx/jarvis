import { ArrowDown, ArrowUp, ChevronLeft, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type Bootstrap, type Account, type CountItem, type HistoryDay, type Session, type SlackPeople, type Staff, type Template } from "./api";
import { UNIT_PRESETS } from "./countEntry";
import { FeedbackButton, FeedbackList } from "./Feedback";
import { repeatLabel } from "./Repeat";
import { ShopCodeCard } from "./ShopCodeCard";
import { setWhere } from "./steps";
import { blankDraft, TaskForm, type TaskDraft } from "./TaskForm";
import { addDays, Button, cx, dayLabel, Field, Input, inputClass, Notice, Sheet } from "./ui";

const TABS = ["Tasks", "Counts", "People", "Sign-in", "History", "Feedback"] as const;
type Tab = (typeof TABS)[number];
const HISTORY_DAYS = 14;

interface Props {
  boot: Bootstrap;
  session: Session;
  onBack: () => void;
}

export function Manage({ boot, session, onBack }: Props) {
  const [tab, setTab] = useState<Tab>("Tasks");
  useEffect(() => setWhere({ screen: `Manage · ${tab}` }), [tab]);
  return (
    <div className="mx-auto flex h-full max-w-4xl flex-col">
      <header className="space-y-3 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6">
        <div className="flex items-center justify-between">
          <button onClick={onBack} className="-ml-2 flex items-center gap-1 rounded-lg p-2 text-muted-foreground active:bg-muted">
            <ChevronLeft className="size-5" />
            Back to today
          </button>
          <FeedbackButton session={session} />
        </div>
        <div role="tablist" className="grid grid-cols-3 gap-1 rounded-xl bg-muted p-1 sm:grid-cols-6">
          {TABS.map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={t === tab}
              onClick={() => setTab(t)}
              className={cx("min-h-10 rounded-lg text-[13px] font-medium sm:text-[15px]", t === tab ? "bg-card shadow-sm" : "text-muted-foreground")}
            >
              {t}
            </button>
          ))}
        </div>
      </header>
      <main className="flex-1 overflow-y-auto px-4 pb-10 pt-4 sm:px-6">
        {tab === "Tasks" && <Templates boot={boot} session={session} />}
        {tab === "Counts" && <CountFields token={session.token} />}
        {tab === "People" && <People token={session.token} />}
        {tab === "Sign-in" && (
          <div className="space-y-8">
            <ShopCodeCard token={session.token} />
            <Accounts token={session.token} mine={boot.account.email} />
          </div>
        )}
        {tab === "History" && <History boot={boot} token={session.token} />}
        {tab === "Feedback" && <FeedbackList token={session.token} />}
      </main>
    </div>
  );
}

function useLoad<T>(load: () => Promise<T>): [T | null, string, () => void] {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const run = useCallback(() => {
    load()
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e: Error) => setError(e.message || "Could not load. Check the connection."));
  }, [load]);
  useEffect(run, [run]);
  return [data, error, run];
}

function Card({ children }: { children: React.ReactNode }) {
  return <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">{children}</ul>;
}

function RowButton({ onClick, title, meta, dim }: { onClick: () => void; title: string; meta?: string; dim?: boolean }) {
  return (
    <li>
      <button onClick={onClick} className={cx("flex min-h-14 w-full items-center justify-between gap-4 px-4 py-2 text-left active:bg-muted", dim && "opacity-50")}>
        <span className="text-[16px]">{title}</span>
        {meta && <span className="shrink-0 text-sm text-muted-foreground">{meta}</span>}
      </button>
    </li>
  );
}

function Templates({ boot, session }: { boot: Bootstrap; session: Session }) {
  const token = session.token;
  const load = useCallback(() => api.templates(token).then((r) => r.templates), [token]);
  const [templates, error, reload] = useLoad(load);
  const [editing, setEditing] = useState<TaskDraft | null>(null);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState("");

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!templates) return <p className="text-muted-foreground">Loading…</p>;
  const move = async (top: Template[], i: number, by: -1 | 1) => {
    const ids = top.map((t) => t.id);
    [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
    setMoving(true);
    setMoveError("");
    try {
      await api.reorderTemplates(token, top[i].shift, ids);
      reload();
    } catch (e) {
      setMoveError((e as Error).message || "The order was not saved");
    } finally {
      setMoving(false);
    }
  };
  const when = (t: Template) => [repeatLabel(t, boot.today), t.needs_photo ? "Photo needed" : ""].filter(Boolean).join(" · ");

  return (
    <div className="space-y-6">
      <Notice>Tasks that repeat, in the order the crew does them. Changes show from today on tasks not done yet; earlier versions are kept. To copy a task, open it on a day's list and choose Duplicate.</Notice>
      {moveError && <Notice tone="error">{moveError}</Notice>}
      {boot.store.shifts.map((s) => {
        const mine = templates.filter((t) => t.shift === s.id).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
        const top = mine.filter((t) => !t.parent_id);
        return (
          <section key={s.id}>
            <div className="mb-2 flex items-center justify-between">
              <h2 className="font-semibold">{s.label} <span className="font-normal text-muted-foreground">· {mine.filter((t) => t.active).length}</span></h2>
              <Button variant="ghost" onClick={() => setEditing(blankDraft(s.id))}>
                <Plus className="size-4" />
                Add
              </Button>
            </div>
            <Card>
              {top.map((t, i) => (
                <div key={t.id}>
                  <div className="flex items-stretch">
                    <div className="min-w-0 flex-1">
                      <RowButton onClick={() => setEditing(t)} title={t.title} meta={when(t)} dim={!t.active} />
                    </div>
                    <div className="flex shrink-0 items-center gap-1 pr-2">
                      <MoveButton label={`Move ${t.title} up`} disabled={moving || i === 0} onClick={() => move(top, i, -1)}>
                        <ArrowUp className="size-4" />
                      </MoveButton>
                      <MoveButton label={`Move ${t.title} down`} disabled={moving || i === top.length - 1} onClick={() => move(top, i, 1)}>
                        <ArrowDown className="size-4" />
                      </MoveButton>
                    </div>
                  </div>
                  {mine.filter((c) => c.parent_id === t.id).map((c) => (
                    <div key={c.id} className="border-t border-border bg-muted/40 pl-6">
                      <RowButton onClick={() => setEditing(c)} title={c.title} meta={when(c)} dim={!c.active} />
                    </div>
                  ))}
                </div>
              ))}
            </Card>
          </section>
        );
      })}
      {editing && (
        <TaskForm
          boot={boot}
          session={session}
          date={boot.today}
          title={editing.id ? "Edit task" : "New repeating task"}
          initial={editing}
          once={false}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
          onDeleted={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function CountFields({ token }: { token: string }) {
  const load = useCallback(() => api.countItems(token).then((r) => r.items), [token]);
  const [items, error, reload] = useLoad(load);
  const [draft, setDraft] = useState<CountItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const rows = draft ?? items;

  useEffect(() => {
    if (items && draft === null) setDraft(items.map((i) => ({ ...i })));
  }, [items, draft]);

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!rows) return <p className="text-muted-foreground">Loading…</p>;

  const setRow = (i: number, patch: Partial<CountItem>) =>
    setDraft((d) => (d ? d.map((row, n) => (n === i ? { ...row, ...patch } : row)) : d));

  const save = async () => {
    setBusy(true);
    setFailed("");
    try {
      const saved = await api.saveCountItems(token, rows);
      setDraft(saved.items);
      reload();
    } catch (e) {
      setFailed((e as Error).message || "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Notice>
        Staff only type quantities — the unit you pick here is shown on the form (tubs + % open, boxes + stacks, …). Yesterday’s count sits beside each field. Changes apply the next time someone opens the count.
      </Notice>
      {failed && <Notice tone="error">{failed}</Notice>}
      <ul className="space-y-3">
        {rows.map((row, i) => (
          <li key={row.id || i} className="space-y-2 rounded-xl border border-border bg-card p-3">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Name">
                <Input value={row.name} onChange={(e) => setRow(i, { name: e.target.value })} />
              </Field>
              <Field label="Section">
                <Input value={row.section ?? ""} onChange={(e) => setRow(i, { section: e.target.value || null })} placeholder="Bases, Granola…" />
              </Field>
              <Field label="Unit">
                <select
                  className={inputClass}
                  value={row.unit ?? ""}
                  onChange={(e) => setRow(i, { unit: e.target.value || null })}
                >
                  <option value="">Auto from section</option>
                  {UNIT_PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Example (optional)">
                <Input value={row.example ?? ""} onChange={(e) => setRow(i, { example: e.target.value || null })} placeholder="31+95%" />
              </Field>
            </div>
            <button
              type="button"
              onClick={() => setDraft((d) => (d ? d.filter((_, n) => n !== i) : d))}
              className="flex items-center gap-1.5 text-sm text-destructive"
            >
              <Trash2 className="size-3.5" />
              Remove field
            </button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          onClick={() => setDraft((d) => [...(d ?? []), { id: "", name: "", kind: "text", unit: "", example: "" }])}
        >
          <Plus className="size-4" />
          Add field
        </Button>
        <Button disabled={busy || rows.some((r) => !r.name.trim())} onClick={save}>
          {busy ? "Saving…" : "Save count fields"}
        </Button>
      </div>
    </div>
  );
}

function MoveButton({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-10 items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground active:scale-90 disabled:opacity-25"
    >
      {children}
    </button>
  );
}

function People({ token }: { token: string }) {
  const load = useCallback(() => api.staff(token).then((r) => r.staff), [token]);
  const [staff, error, reload] = useLoad(load);
  const loadSlack = useCallback(() => api.slackPeople(token), [token]);
  const [slack, slackError, reloadSlack] = useLoad(loadSlack);
  const [editing, setEditing] = useState<Partial<Staff> | null>(null);

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!staff) return <p className="text-muted-foreground">Loading…</p>;

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button variant="outline" onClick={() => setEditing({ role: "crew", active: true })}>
          <Plus className="size-4" />
          Add person
        </Button>
      </div>
      {slackError && <Notice tone="error">{slackError}</Notice>}
      {slack && <SlackGaps slack={slack} staff={staff} />}
      <Card>
        {staff.map((s) => (
          <RowButton
            key={s.id}
            onClick={() => setEditing(s)}
            title={s.name}
            meta={[s.role === "manager" ? "Manager" : "Crew", s.active ? (s.has_pin ? "" : "No PIN yet") : "Inactive", slack?.people.includes(s.id) ? "No Slack account" : ""].filter(Boolean).join(" · ")}
            dim={!s.active}
          />
        ))}
      </Card>
      {editing && (
        <PersonForm
          token={token}
          value={editing}
          slack={slack}
          staff={staff}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
            reloadSlack();
          }}
        />
      )}
    </div>
  );
}

/** Everyone in ADP should have one Slack account, and everyone in the store's channel should be in ADP. */
function SlackGaps({ slack, staff }: { slack: SlackPeople; staff: Staff[] }) {
  const names = new Map(staff.map((s) => [s.id, s.name]));
  const accounts = new Map(slack.accounts.map((a) => [a.id, a.name]));
  if (!slack.people.length && !slack.strangers.length) return null;
  return (
    <Notice>
      {slack.people.length > 0 && <span className="block">No Slack account linked: {slack.people.map((id) => names.get(id) ?? id).join(", ")}. Open the person to pick theirs.</span>}
      {slack.strangers.length > 0 && <span className="block">In the store's Slack channel but not linked to anyone here: {slack.strangers.map((id) => accounts.get(id) ?? id).join(", ")}.</span>}
    </Notice>
  );
}

interface PersonFormProps {
  token: string;
  value: Partial<Staff>;
  slack: SlackPeople | null;
  staff: Staff[];
  onClose: () => void;
  onSaved: () => void;
}

function PersonForm({ token, value, slack, staff, onClose, onSaved }: PersonFormProps) {
  const taken = new Set(staff.filter((p) => p.id !== value.id && p.slack_id).map((p) => p.slack_id));
  const [s, setS] = useState(value);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const pinLength = s.role === "manager" ? 6 : 4;
  const roleChanged = Boolean(value.id) && s.role !== value.role;
  const pinOk = pin.length === 0 || pin.length === pinLength;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const saved = (await api.saveStaff(token, s)).staff;
      if (pin) await api.setPin(token, saved.id, pin);
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <Sheet title={value.id ? "Edit person" : "Add person"} onClose={onClose}>
      <form onSubmit={save} className="space-y-4">
        <Field label="Name">
          <Input autoFocus={!value.id} value={s.name ?? ""} onChange={(e) => setS({ ...s, name: e.target.value })} />
        </Field>
        <Field label="Name on the ADP schedule (if different)">
          <Input placeholder="Last, First" value={s.adp_name ?? ""} onChange={(e) => setS({ ...s, adp_name: e.target.value })} />
        </Field>
        {slack && (
          <Field label="Slack account">
            <select value={s.slack_id ?? ""} onChange={(e) => setS({ ...s, slack_id: e.target.value || null })} className={inputClass}>
              <option value="">Not linked</option>
              {s.slack_id && !slack.accounts.some((a) => a.id === s.slack_id) && <option value={s.slack_id}>No longer in Slack</option>}
              {slack.accounts.filter((a) => !taken.has(a.id)).map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Role">
          <select value={s.role} onChange={(e) => setS({ ...s, role: e.target.value as Staff["role"] })} className={inputClass}>
            <option value="crew">Crew</option>
            <option value="manager">Manager</option>
          </select>
        </Field>
        <Field label={`${value.has_pin && !roleChanged ? "New PIN (leave empty to keep)" : "PIN"} · ${pinLength} digits`}>
          <Input inputMode="numeric" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, pinLength))} />
        </Field>
        {roleChanged && <Notice>Changing the role clears the PIN. Set a new one here.</Notice>}
        <label className="flex min-h-11 items-center gap-3">
          <input type="checkbox" checked={s.active !== false} onChange={(e) => setS({ ...s, active: e.target.checked })} className="size-5 accent-primary" />
          Can sign in
        </label>
        {error && <Notice tone="error">{error}</Notice>}
        <Button type="submit" disabled={!s.name?.trim() || !pinOk} className="w-full">Save</Button>
      </form>
    </Sheet>
  );
}

function Accounts({ token, mine }: { token: string; mine: string }) {
  const load = useCallback(() => Promise.all([api.accounts(token), api.staff(token)]).then(([a, s]) => ({ accounts: a.accounts, staff: s.staff })), [token]);
  const [data, error, reload] = useLoad(load);
  const [email, setEmail] = useState("");
  const [staffId, setStaffId] = useState("");
  const [label, setLabel] = useState("");
  const [removing, setRemoving] = useState<Account | null>(null);
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!data) return <p className="text-muted-foreground">Loading…</p>;
  const names = new Map(data.staff.map((s) => [s.id, s.name]));
  const managers = new Set(data.staff.filter((s) => s.role === "manager").map((s) => s.id));

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFailed("");
    try {
      await api.saveAccount(token, { email, staff_id: staffId || null, label: staffId ? "" : label });
      setEmail("");
      setLabel("");
      setStaffId("");
      reload();
    } catch (err) {
      setFailed((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Notice>Only these Google accounts can open Store Tasks. A shared account (a store iPad) asks each person for their name and PIN; a person's own account signs them straight in. To make a shop manager, set their role to Manager under People, then give their Google account access here — they can then add and change tasks.</Notice>
      <form onSubmit={add} className="space-y-3 rounded-xl border border-border bg-card p-4">
        <Field label="Google account">
          <Input type="email" inputMode="email" autoCapitalize="off" placeholder="name@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Belongs to">
            <select value={staffId} onChange={(e) => setStaffId(e.target.value)} className={inputClass}>
              <option value="">Shared (store iPad)</option>
              {data.staff.filter((s) => s.active).map((s) => (
                <option key={s.id} value={s.id}>{s.role === "manager" ? `${s.name} · Manager` : s.name}</option>
              ))}
            </select>
          </Field>
          {!staffId && (
            <Field label="Name for this device">
              <Input placeholder="Front iPad" value={label} onChange={(e) => setLabel(e.target.value)} />
            </Field>
          )}
        </div>
        {failed && <Notice tone="error">{failed}</Notice>}
        <Button type="submit" disabled={!email.includes("@") || busy} className="w-full">{busy ? "Adding…" : "Give access"}</Button>
      </form>
      <Card>
        {data.accounts.map((a) => (
          <RowButton
            key={a.email}
            onClick={() => a.email !== mine && setRemoving(a)}
            title={a.email}
            meta={[a.staff_id ? names.get(a.staff_id) ?? "Person" : a.label || "Shared", a.staff_id && managers.has(a.staff_id) ? "Manager" : "", a.email === mine ? "this one" : ""].filter(Boolean).join(" · ")}
          />
        ))}
      </Card>
      {removing && (
        <Sheet title={`Remove ${removing.email}?`} onClose={() => setRemoving(null)}>
          <p className="mb-4 text-muted-foreground">It loses access straight away.</p>
          <Button
            variant="danger"
            className="w-full"
            onClick={async () => {
              await api.removeAccount(token, removing.email).catch((e: Error) => setFailed(e.message));
              setRemoving(null);
              reload();
            }}
          >
            Remove access
          </Button>
        </Sheet>
      )}
    </div>
  );
}

function History({ boot, token }: { boot: Bootstrap; token: string }) {
  const load = useCallback(() => api.history(token, addDays(boot.today, -HISTORY_DAYS + 1), boot.today).then((r) => r.days), [token, boot.today]);
  const [days, error] = useLoad(load);

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!days) return <p className="text-muted-foreground">Loading…</p>;

  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-card">
      <table className="w-full text-left text-[15px] tabular-nums">
        <thead className="text-sm text-muted-foreground">
          <tr>
            <th className="px-4 py-3 font-medium">Day</th>
            {boot.store.shifts.map((s) => (
              <th key={s.id} className="px-4 py-3 font-medium">{s.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {[...days].reverse().map((d: HistoryDay) => (
            <tr key={d.date}>
              <td className="px-4 py-3">{dayLabel(d.date)}</td>
              {boot.store.shifts.map((s) => {
                const c = d.shifts[s.id] ?? { total: 0, done: 0, late: 0 };
                return (
                  <td key={s.id} className={cx("px-4 py-3", c.total > 0 && c.done < c.total && "text-destructive")}>
                    {c.total ? `${c.done}/${c.total}` : "—"}
                    {c.late > 0 && <span className="text-muted-foreground"> · {c.late} late</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
