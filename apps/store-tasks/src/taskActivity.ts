import type { TrackerDraft, TrackerItem } from "./api";
import { repeatLabel } from "./Repeat";

/** One change to a task: who made it, when, and what it changed. */
export interface Activity {
  at: string;
  by: string;
  what: string;
}

const day = (d: string | null | undefined) =>
  d ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "none";
const STATUS_WORD = { open: "Not started", in_progress: "In progress", done: "Done" } as const;

/** Every change to a task, newest first. The log keeps what each field said before a change; what it was
 * changed to is what the next change to it found, or what the task says now. */
export function activityOf(item: TrackerItem, nameOf: (id: string) => string): Activity[] {
  const now: Partial<TrackerItem> = { ...item };
  const people = (ids: string[] | null | undefined) => (ids?.length ? ids.map(nameOf).join(" and ") : "no one");
  const out: Activity[] = [];
  for (const entry of [...(item.log ?? [])].reverse()) {
    const { was } = entry;
    const what: string[] = [];
    if ("due" in was && was.due !== now.due) what.push(was.due ? `moved the due date from ${day(was.due)} to ${day(now.due)}` : `set the due date to ${day(now.due)}`);
    if ("owners" in was && [...(was.owners ?? [])].sort().join() !== [...(now.owners ?? [])].sort().join())
      what.push(was.owners?.length ? `reassigned it from ${people(was.owners)} to ${people(now.owners)}` : `assigned it to ${people(now.owners)}`);
    if (was.status && now.status) what.push(now.status === "done" ? "marked it done" : now.status === "in_progress" && was.status === "open" ? "started it" : `changed it from ${STATUS_WORD[was.status]} to ${STATUS_WORD[now.status]}`);
    if ("priority" in was) what.push(`changed the priority from ${was.priority ?? "none"} to ${now.priority ?? "none"}`);
    if ("repeat" in was) what.push(now.repeat ? `set it to repeat: ${repeatLabel(now.repeat)}` : "stopped it repeating");
    if ("tags" in was) what.push(`changed the store to ${now.tags?.join(" and ") || "none"}`);
    if ("title" in was) what.push(`renamed it from “${was.title}”`);
    if ("detail" in was) what.push("edited the details");
    if (what.length) out.push({ at: entry.at, by: entry.by === "defaults" ? "The app" : nameOf(entry.by), what: what.join(", ") });
    Object.assign(now, was);
  }
  return out;
}

/** A task needs a due date; one that repeats gets its first day from the schedule. */
export const needsDue = (d: Pick<TrackerDraft, "due" | "repeat">) => !d.due && !d.repeat;
