import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const execStatus = vi.fn();
vi.mock("@/lib/bhaga/recompute", () => ({
  getCloudRunExecutionStatus: (...a: unknown[]) => execStatus(...a),
  triggerPayrollDraft: vi.fn(),
}));

const draftRun = vi.fn();
vi.mock("@/lib/bq/queries", () => ({
  payrollDraftRun: (...a: unknown[]) => draftRun(...a),
}));

vi.mock("@/lib/config/current-store", () => ({
  currentStore: async () => "houston",
}));

import { pollPayrollDraft } from "@/lib/bhaga/payroll-draft";

const EXEC = "projects/p/locations/l/jobs/j/executions/bhaga-daily-refresh-ts2rr";
const poll = () =>
  pollPayrollDraft({
    executionName: EXEC,
    mode: "cloud",
    periodStart: "2026-11-16",
    periodEnd: "2026-11-29",
  });
const running = { done: false, succeeded: null, failed: false, message: null };
const finished = { done: true, succeeded: true, failed: false, message: null };

describe("pollPayrollDraft (cloud)", () => {
  beforeEach(() => {
    execStatus.mockReset();
    draftRun.mockReset();
  });

  it("stays running while the execution runs, even if the last run's row is ok", async () => {
    execStatus.mockResolvedValue(running);
    draftRun.mockResolvedValue({ status: "ok", preview_hours: 189.67, preview_gross: 3543.38 });
    const r = await poll();
    expect(r.done).toBe(false);
    expect(r.succeeded).toBeNull();
  });

  it("is done and ok once the execution finishes with an ok row", async () => {
    execStatus.mockResolvedValue(finished);
    draftRun.mockResolvedValue({ status: "ok", preview_hours: 189.67, preview_gross: 4403.38 });
    const r = await poll();
    expect(r).toMatchObject({ done: true, succeeded: true, failed: false, previewGross: 4403.38 });
  });

  it("reports the row's error when the job exits 0 after the draft gave up", async () => {
    execStatus.mockResolvedValue(finished);
    draftRun.mockResolvedValue({ status: "fail", error: "no Preview" });
    const r = await poll();
    expect(r).toMatchObject({ done: true, succeeded: false, failed: true, message: "no Preview" });
  });

  it("reports a failed execution", async () => {
    execStatus.mockResolvedValue({ done: true, succeeded: false, failed: true, message: "boom" });
    draftRun.mockResolvedValue({ status: "ok" });
    const r = await poll();
    expect(r).toMatchObject({ done: true, failed: true, message: "boom" });
  });
});
