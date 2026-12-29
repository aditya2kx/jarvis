import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleRulesTable } from "@/lib/config/preview";

afterEach(() => vi.unstubAllEnvs());

describe("scheduleRulesTable", () => {
  it("reads a preview's own copy only in preview mode", () => {
    vi.stubEnv("CONSOLE_RULES_TABLE", "labor_schedule_rules_pv_x");
    vi.stubEnv("CONSOLE_PREVIEW", "");
    expect(scheduleRulesTable()).toBe("labor_schedule_rules");
    vi.stubEnv("CONSOLE_PREVIEW", "1");
    expect(scheduleRulesTable()).toBe("labor_schedule_rules_pv_x");
    vi.stubEnv("CONSOLE_RULES_TABLE", "");
    expect(scheduleRulesTable()).toBe("labor_schedule_rules");
  });
});
