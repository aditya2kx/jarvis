/**
 * "Is it safe to run payroll?" for one unpaid period (Issue #579).
 *
 * Three checks, each read live on page load: punches resolved, the ADP draft
 * matches /payroll, and the last ADP run reached Preview. ADP is only read by
 * a draft run, so the ADP figures are the last Preview reading and say when.
 */
import { formatDateTime } from "@/lib/format";
import { isOpenGap, type PunchGap } from "@/lib/labor/punch-gaps";
import { previewLine } from "@/lib/payroll/previewDiff";

export const DRAFT_ATTEMPTS = 3;
/** A run still "running" after this long died with its job (Cloud Run timeout). */
export const STUCK_RUN_MS = 2 * 60 * 60 * 1000;

export type ReadinessLevel = "ok" | "bad" | "pending";
export type ReadinessCheckId = "punches" | "adp" | "run";

export interface ReadinessCheck {
  id: ReadinessCheckId;
  level: ReadinessLevel;
  title: string;
  detail: string;
}

export type ReadinessVerdict = "safe" | "not_yet" | "checking";

export interface Readiness {
  verdict: ReadinessVerdict;
  label: string;
  checks: ReadinessCheck[];
}

export interface DraftRunSnapshot {
  status: string | null;
  error: string | null;
  preview_hours: number | null;
  preview_gross: number | null;
  preview_at_utc?: string | null;
  started_at_utc?: string | null;
  finished_at_utc?: string | null;
  fail_count?: number | null;
}

export interface ReadinessInput {
  undecidedPunches: number;
  notInHoursPunches: number;
  otherOpenPunches: number;
  consoleHours: number;
  consolePay: number;
  run: DraftRunSnapshot | null;
  /** Defaults to the current time; tests pin it. */
  nowMs?: number;
  /** When hours were last read from ADP; an edit made in ADP after it is not here yet. */
  hoursReadAt?: string | null;
  /** Period still running ("Current"): the draft is only keyed after it closes. */
  periodOpen?: boolean;
  periodEnd?: string;
}

/** The /labor Punches "Needs review" rows, split by what is left to do. A shift still clocked in is not a gap. */
export function openPunchCounts(
  gaps: PunchGap[],
): Pick<ReadinessInput, "undecidedPunches" | "notInHoursPunches" | "otherOpenPunches"> {
  const open = gaps.filter((g) => g.kind !== "in_progress" && isOpenGap(g));
  const undecided = open.filter((g) => !g.decision).length;
  const notInHours = open.filter((g) => g.decision?.status === "not_in_hours").length;
  return {
    undecidedPunches: undecided,
    notInHoursPunches: notInHours,
    otherOpenPunches: open.length - undecided - notInHours,
  };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function money(v: number): string {
  return v.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function tsMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value.replace(" ", "T").replace(/\+00$/, "Z").replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(ms) ? null : ms;
}

/** Only Preview failed to load; the hourly check retries these (others wait for Sync ADP). */
export function failedAtPreview(error: string | null | undefined): boolean {
  const e = (error ?? "").trim();
  return e === "no_preview" || e.includes("preview_wait_timeout");
}

/** Plain reason for a failed run; the raw error stays in the job logs. */
export function failReason(error: string | null | undefined): string {
  if (failedAtPreview(error)) return "ADP Preview did not load";
  if (/otp|login|sign.?in|auth/i.test(error ?? "")) return "ADP sign-in did not finish";
  return "ADP page error (see job logs)";
}

export function punchesCheck(input: ReadinessInput): ReadinessCheck {
  const { undecidedPunches: u, notInHoursPunches: n, otherOpenPunches: o } = input;
  const open = u + n + o;
  const read = input.hoursReadAt
    ? ` · hours read from ADP ${formatDateTime(input.hoursReadAt)}`
    : "";
  if (!open) {
    return {
      id: "punches",
      level: "ok",
      title: "All punches resolved",
      detail: `No open punch gaps this period${read}`,
    };
  }
  const parts = [
    u ? `${u} need${u === 1 ? "s" : ""} a decision` : null,
    o ? `${o} waiting to be written to ADP` : null,
    n ? `${n} in ADP but not in hours yet — Sync ADP pulls ${n === 1 ? "it" : "them"} in` : null,
  ].filter(Boolean);
  return {
    id: "punches",
    level: "bad",
    title: `${plural(open, "punch", "punches")} still open`,
    detail: parts.join(" · ") + read,
  };
}

function closeDay(periodEnd: string): string {
  const d = new Date(`${periodEnd}T12:00:00Z`);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(d);
}

export function runCheck(
  run: DraftRunSnapshot | null,
  nowMs: number,
  open?: { periodOpen?: boolean; periodEnd?: string },
): ReadinessCheck {
  const status = run?.status ?? null;
  if ((!run || !status) && open?.periodOpen) {
    return {
      id: "run",
      level: "pending",
      title: "Period still open",
      detail: open.periodEnd
        ? `The ADP draft is keyed once it closes on ${closeDay(open.periodEnd)}`
        : "The ADP draft is keyed once it closes",
    };
  }
  if (!run || !status) {
    return {
      id: "run",
      level: "bad",
      title: "No ADP draft yet",
      detail: "Run ADP Preview to key this period into ADP",
    };
  }
  if (status === "running") {
    const started = tsMs(run.started_at_utc);
    if (started != null && nowMs - started > STUCK_RUN_MS) {
      return {
        id: "run",
        level: "bad",
        title: "Last ADP run stopped without finishing",
        detail: `Started ${formatDateTime(run.started_at_utc)} · the hourly check runs it again`,
      };
    }
    return {
      id: "run",
      level: "pending",
      title: "Updating the ADP draft now",
      detail: run.started_at_utc ? `Started ${formatDateTime(run.started_at_utc)}` : "Started",
    };
  }
  if (status === "ok") {
    return {
      id: "run",
      level: "ok",
      title: "Last ADP run reached Preview",
      detail: formatDateTime(run.preview_at_utc ?? run.finished_at_utc),
    };
  }
  if (status === "no_draft") {
    return {
      id: "run",
      level: "bad",
      title: "No In Progress draft in ADP",
      detail: "Run ADP Preview to start one",
    };
  }
  const fails = Math.max(1, Number(run.fail_count) || 1);
  const when = formatDateTime(run.finished_at_utc);
  if (fails >= DRAFT_ATTEMPTS) {
    return {
      id: "run",
      level: "bad",
      title: `ADP draft failed ${DRAFT_ATTEMPTS} times in a row`,
      detail: `${failReason(run.error)} · last try ${when} · press Run ADP Preview to try again`,
    };
  }
  return {
    id: "run",
    level: "bad",
    title: "Last ADP run stopped before Preview",
    detail: `${failReason(run.error)} · ${when} · attempt ${fails} of ${DRAFT_ATTEMPTS}, ${
      failedAtPreview(run.error) ? "retries within the hour" : "retries at the next Sync ADP"
    }`,
  };
}

export function adpCheck(input: ReadinessInput): ReadinessCheck {
  const { run, consoleHours, consolePay } = input;
  const hours = previewLine(consoleHours, run?.preview_hours, "hours");
  const pay = previewLine(consolePay, run?.preview_gross, "pay");
  if (!run || !hours || !pay) {
    return {
      id: "adp",
      level: "pending",
      title: "No ADP reading yet",
      detail: "The first ADP Preview shows its hours and gross here",
    };
  }
  // Legacy rows (before migration 101) carry no reading time; an ok row's
  // finish is when it was read, a failed row's finish is not.
  const readAt =
    run.preview_at_utc ?? (run.status === "ok" ? run.finished_at_utc : null);
  const reading = `ADP ${hours.preview.toFixed(2)}h · ${money(pay.preview)}`;
  const read = readAt ? `read ${formatDateTime(readAt)}` : "read at an earlier run";
  if (!hours.match || !pay.match) {
    const diffs = [
      hours.match ? null : `${Math.abs(hours.delta).toFixed(2)}h ${hours.delta > 0 ? "more" : "fewer"}`,
      pay.match ? null : `${money(Math.abs(pay.delta))} ${pay.delta > 0 ? "more" : "less"}`,
    ].filter(Boolean);
    return {
      id: "adp",
      level: "bad",
      title: "ADP differs from /payroll",
      detail: `${reading} · /payroll ${consoleHours.toFixed(2)}h · ${money(consolePay)}, ${diffs.join(" and ")} · ${read}`,
    };
  }
  if (run.status !== "ok") {
    return {
      id: "adp",
      level: "bad",
      title: "Matched at the last reading",
      detail: `${reading} · ${read} · the run since did not finish, so ADP may have changed`,
    };
  }
  return {
    id: "adp",
    level: "ok",
    title: "ADP matches /payroll",
    detail: `${reading} · ${read}`,
  };
}

export function payrollReadiness(input: ReadinessInput): Readiness {
  const run = runCheck(input.run, input.nowMs ?? Date.now(), input);
  const checks = [punchesCheck(input), adpCheck(input), run];
  if (checks.every((c) => c.level === "ok")) {
    return { verdict: "safe", label: "Safe to run payroll", checks };
  }
  if (input.periodOpen && !input.run?.status) {
    return { verdict: "not_yet", label: "Period still open", checks };
  }
  if (run.level === "pending") {
    return { verdict: "checking", label: "Checking ADP…", checks };
  }
  return { verdict: "not_yet", label: "Not safe to run payroll yet", checks };
}
