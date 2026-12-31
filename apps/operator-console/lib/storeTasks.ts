import "server-only";

/**
 * Store Tasks owns the checklists and their Slack posts; the console only talks to it over HTTP:
 * the Tasks API for settings and due times, the Slack bridge for channels and message text.
 */
const API_URL = process.env.STORE_TASKS_API_URL ?? "";
const SLACK_URL = process.env.STORE_TASKS_SLACK_URL ?? "";

export async function storeTasks<T>(service: "api" | "slack", path: string, method = "GET", body?: unknown, timeoutMs = 20_000): Promise<T> {
  const base = service === "api" ? API_URL : SLACK_URL;
  const token = process.env.STORE_TASKS_INTERNAL_TOKEN ?? "";
  if (!base || !token) throw new Error("Store Tasks is not connected to this console");
  const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const out = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(out.error ?? `Store Tasks answered ${res.status}`);
  return out;
}
