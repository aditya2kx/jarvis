/** Duty summaries: Opening / Shift Change / Closing progress posted to a store's Slack channel. */
export type SummaryMode = "after_due" | "fixed";

export interface SummarySettings {
  enabled: boolean;
  mode: SummaryMode;
  /** Minutes after the shift's last task is due (`after_due`). */
  minutes: number;
  /** HH:MM Central (`fixed`). */
  at: string | null;
  /** Null = the store's usual channel. */
  channel_id: string | null;
  channel_name: string | null;
}

export interface SummaryShift extends SummarySettings {
  id: string;
  label: string;
  /** When a task without its own time is due. */
  due: string;
  post_at: string | null;
  summary: Record<string, unknown> | null;
}

export interface DutyTask {
  id: string;
  shift: string;
  title: string;
  /** Its own due time; null = its shift's. */
  due: string | null;
  /** On that day's list (weekly tasks are not on every day's). */
  today: boolean;
}

export interface DutyOverview {
  store: string;
  name: string;
  date: string;
  shifts: SummaryShift[];
  tasks: DutyTask[];
  sent: { shift: string; at: string }[];
}

export interface SlackChannels {
  channels: { id: string; name: string }[];
  /** Store → the channel its posts go to when none is picked. */
  defaults: Record<string, string>;
}

export const MAX_MINUTES = 240;
export const DRAFTS_CHANNEL = "palmetto-app-drafts";

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** "14:30" → "2:30 PM". */
export function clock(hhmm: string): string {
  const m = minutesOf(hhmm);
  const h = Math.floor(m / 60) % 24;
  return `${h % 12 || 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** The last due time among a shift's tasks that day, and the task that sets it. */
export function lastDue(shift: SummaryShift, tasks: DutyTask[]): { at: string; title: string | null } {
  let last = { at: shift.due, title: null as string | null };
  const mine = tasks.filter((t) => t.shift === shift.id && t.today);
  if (mine.length && mine.every((t) => t.due)) last = { at: "00:00", title: null };
  for (const t of mine) if (t.due && t.due > last.at) last = { at: t.due, title: t.title };
  return last;
}

/** When the post goes out with these settings and due times, HH:MM. */
export function postTime(shift: SummaryShift, tasks: DutyTask[]): string {
  if (shift.mode === "fixed") return shift.at ?? "";
  const m = minutesOf(lastDue(shift, tasks).at) + shift.minutes;
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** Only the due times that changed; blank or the shift's own time clears a task's. */
export function changedDue(before: DutyTask[], after: DutyTask[]): Record<string, string | null> {
  const was = new Map(before.map((t) => [t.id, t.due]));
  return Object.fromEntries(after.filter((t) => (t.due || null) !== (was.get(t.id) || null)).map((t) => [t.id, t.due || null]));
}
