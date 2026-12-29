/**
 * Read-only preview mode (`CONSOLE_PREVIEW=1`): renders prod data but every
 * server action is refused in middleware.ts and render-time self-heals skip
 * their writes. Set only on preview / review deploys, never on `operator-console`.
 */
export function isConsolePreview(): boolean {
  return process.env.CONSOLE_PREVIEW === "1";
}

/**
 * Table the scheduling rules are read from. A preview may point at its own copy
 * (`CONSOLE_RULES_TABLE`, set by operator-console-preview.yml when that copy exists) to show
 * unreleased settings the live console could not parse; anywhere else the setting is ignored.
 */
export function scheduleRulesTable(): string {
  return (isConsolePreview() && process.env.CONSOLE_RULES_TABLE?.trim()) || "labor_schedule_rules";
}

export const PREVIEW_ACTION_REFUSAL = "Preview mode — changes are disabled. Nothing was saved.";

/**
 * A preview whose access grants live in their own sandbox table (`CONSOLE_ACCESS_TABLE`,
 * set by operator-console-preview.yml) may save access there — the one write a preview allows.
 */
export function accessSandboxWritable(): boolean {
  const table = process.env.CONSOLE_ACCESS_TABLE?.trim();
  return Boolean(table) && table !== "console_access_grants";
}
