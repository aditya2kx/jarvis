import { describe, expect, it } from "vitest";
import { payrollReadiness, type DraftRunSnapshot, type ReadinessInput } from "./readiness";

const NOW = Date.parse("2026-12-01T23:00:00Z");

const OK_RUN: DraftRunSnapshot = {
  status: "ok",
  error: null,
  preview_hours: 390.19,
  preview_gross: 9876.4,
  preview_at_utc: "2026-12-01T22:10:00Z",
  finished_at_utc: "2026-12-01T22:10:00Z",
  started_at_utc: "2026-12-01T21:58:00Z",
  fail_count: 0,
};

function input(over: Partial<ReadinessInput> = {}): ReadinessInput {
  return {
    undecidedPunches: 0,
    notInHoursPunches: 0,
    otherOpenPunches: 0,
    consoleHours: 390.19,
    consolePay: 9876.4,
    run: OK_RUN,
    nowMs: NOW,
    ...over,
  };
}

const byId = (r: ReturnType<typeof payrollReadiness>, id: string) =>
  r.checks.find((c) => c.id === id)!;

describe("payrollReadiness", () => {
  it("is safe when punches are resolved and ADP matches a finished Preview", () => {
    const r = payrollReadiness(input());
    expect(r.verdict).toBe("safe");
    expect(r.label).toBe("Safe to run payroll");
    expect(byId(r, "adp").detail).toBe("ADP 390.19h · $9,876.40 · read Dec 1, 4:10 PM CT");
  });

  it("says when hours were last read from ADP", () => {
    const r = payrollReadiness(input({ hoursReadAt: "2026-12-01T04:41:27Z" }));
    expect(byId(r, "punches").detail).toBe(
      "No open punch gaps this period · hours read from ADP Nov 30, 10:41 PM CT",
    );
  });

  it("flags open punches by kind", () => {
    const r = payrollReadiness(input({ undecidedPunches: 1, notInHoursPunches: 2 }));
    expect(r.verdict).toBe("not_yet");
    const p = byId(r, "punches");
    expect(p.title).toBe("3 punches still open");
    expect(p.detail).toBe(
      "1 needs a decision · 2 in ADP but not in hours yet — Sync ADP pulls them in",
    );
  });

  // Prod 2026-12-01: the re-run keyed 390.19h but Preview hung, ADP kept 383.79h.
  it("shows the stale ADP reading and the hung run as two problems", () => {
    const run: DraftRunSnapshot = {
      ...OK_RUN,
      status: "fail",
      error: "no_preview",
      preview_hours: 383.79,
      preview_gross: 9700,
      preview_at_utc: "2026-11-30T13:20:00Z",
      finished_at_utc: "2026-12-01T15:05:00Z",
      fail_count: 1,
    };
    const r = payrollReadiness(input({ run }));
    expect(r.verdict).toBe("not_yet");
    const adp = byId(r, "adp");
    expect(adp.level).toBe("bad");
    expect(adp.detail).toBe(
      "ADP 383.79h · $9,700.00 · /payroll 390.19h · $9,876.40, 6.40h more and $176.40 more · read Nov 30, 7:20 AM CT",
    );
    const run_ = byId(r, "run");
    expect(run_.title).toBe("Last ADP run stopped before Preview");
    expect(run_.detail).toBe(
      "ADP Preview did not load · Dec 1, 9:05 AM CT · attempt 1 of 3, retries within the hour",
    );
  });

  it("a match from before a failed run is not vouched for", () => {
    const r = payrollReadiness(
      input({ run: { ...OK_RUN, status: "fail", error: "RuntimeError('login')", fail_count: 1 } }),
    );
    expect(byId(r, "adp").title).toBe("Matched at the last reading");
    expect(byId(r, "run").detail).toContain("ADP sign-in did not finish");
    expect(byId(r, "run").detail).toContain("retries at the next Sync ADP");
    expect(r.verdict).toBe("not_yet");
  });

  it("says when it gave up after three attempts", () => {
    const r = payrollReadiness(
      input({ run: { ...OK_RUN, status: "fail", error: "no_preview", fail_count: 3 } }),
    );
    expect(byId(r, "run").title).toBe("ADP draft failed 3 times in a row");
    expect(byId(r, "run").detail).toContain("press Run ADP Preview");
  });

  it("is checking while a run is in flight", () => {
    const r = payrollReadiness(
      input({ run: { ...OK_RUN, status: "running", started_at_utc: "2026-12-01T22:55:00Z" } }),
    );
    expect(r.verdict).toBe("checking");
    expect(byId(r, "run").level).toBe("pending");
  });

  it("a run stuck in running past 2h is a failure", () => {
    const r = payrollReadiness(
      input({ run: { ...OK_RUN, status: "running", started_at_utc: "2026-12-01T19:00:00Z" } }),
    );
    expect(r.verdict).toBe("not_yet");
    expect(byId(r, "run").title).toBe("Last ADP run stopped without finishing");
  });

  it("Houston before its first draft: no draft, no reading", () => {
    const r = payrollReadiness(input({ run: null }));
    expect(r.verdict).toBe("not_yet");
    expect(byId(r, "run").title).toBe("No ADP draft yet");
    expect(byId(r, "adp").level).toBe("pending");
  });

  it("an open period says when its draft is keyed instead of asking for a button it does not have", () => {
    const r = payrollReadiness(input({ run: null, periodOpen: true, periodEnd: "2026-12-13" }));
    expect(r.label).toBe("Period still open");
    expect(byId(r, "run").detail).toBe(
      "The ADP draft is keyed once it closes on Sun, Dec 13",
    );
  });

  it("legacy ok row without preview_at_utc reads its finish time", () => {
    const r = payrollReadiness(input({ run: { ...OK_RUN, preview_at_utc: undefined } }));
    expect(r.verdict).toBe("safe");
    expect(byId(r, "adp").detail).toContain("read Dec 1, 4:10 PM CT");
  });

  it("within the Preview tolerances still matches", () => {
    const r = payrollReadiness(input({ consoleHours: 390.5, consolePay: 9877.2 }));
    expect(r.verdict).toBe("safe");
  });
});
