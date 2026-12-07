import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const q = vi.fn();
const mutate = vi.fn();
vi.mock("@/lib/bq/client", () => ({
  fq: (name: string) => `\`p.d.${name}\``,
  q: (...args: unknown[]) => q(...args),
  mutate: (...args: unknown[]) => mutate(...args),
}));

import { logCategoryChange, logCategoryEdit } from "@/lib/bq/categoryEditLog";

beforeEach(() => {
  q.mockReset();
  mutate.mockReset();
});

describe("category edit log", () => {
  it("records the state before and after a rule edit", async () => {
    q.mockResolvedValueOnce([{ j: JSON.stringify({ id: "r1", enabled: false }) }]);
    mutate.mockResolvedValueOnce(undefined);

    await logCategoryChange(
      { entity: "rule", entityId: "r1", action: "disable", by: "op@example.com" },
      { id: "r1", enabled: true },
    );

    expect(mutate).toHaveBeenCalledTimes(1);
    const [sql, params] = mutate.mock.calls[0];
    expect(sql).toContain("INSERT INTO `p.d.plaid_category_edit_log`");
    expect(params).toMatchObject({
      entity: "rule",
      id: "r1",
      action: "disable",
      by: "op@example.com",
      old: JSON.stringify({ id: "r1", enabled: true }),
      new: JSON.stringify({ id: "r1", enabled: false }),
    });
  });

  it("never fails the edit when the log write fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    mutate.mockRejectedValueOnce(new Error("bq down"));

    await expect(
      logCategoryEdit({ entity: "taxonomy", entityId: "travel", action: "create", by: "op" }),
    ).resolves.toBeUndefined();
    expect(err.mock.calls[0][0]).toContain(
      "plaid_category_edit_log_failed entity=taxonomy id=travel action=create",
    );
    err.mockRestore();
  });

  it("every accounting edit action writes to the log", () => {
    const src = readFileSync(join(__dirname, "../app/accounting/actions.ts"), "utf8");
    for (const fn of [
      "setTxnCategoryOverrideAction",
      "upsertTaxonomyNodeAction",
      "setTaxonomyNodeEnabledAction",
      "setCategoryRuleEnabledAction",
      "commitRuleFromTxnAction",
      "revertRuleEvidenceAction",
      "setTaxonomyExcludeAction",
    ]) {
      const start = src.indexOf(`export async function ${fn}`);
      const next = src.indexOf("\nexport async function ", start + 1);
      const body = src.slice(start, next === -1 ? undefined : next);
      expect(body, fn).toContain("logCategoryChange(");
    }
  });
});

describe("category picker", () => {
  it("does not pick a subcategory when the operator picks a category", () => {
    const src = readFileSync(
      join(__dirname, "../components/accounting/AccountingLedger.tsx"),
      "utf8",
    );
    expect(src).toContain("applyOverride(explain.transaction_id, e.target.value || null, null)");
    expect(src).not.toMatch(/firstChild/);
  });
});
