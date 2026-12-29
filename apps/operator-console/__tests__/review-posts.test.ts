import { describe, expect, it } from "vitest";
import { reviewChannels, reviewPostState } from "@/lib/automations/reviewPosts";

describe("review post channels", () => {
  it("lists the store's own channel first and leaves drafts to its own option", () => {
    const slack = {
      channels: [{ id: "C1", name: "austin" }, { id: "C2", name: "drafts" }, { id: "C3", name: "houston" }],
      defaults: { houston: "C3" },
    };
    expect(reviewChannels(slack, "houston", "drafts").map((c) => c.name)).toEqual(["houston", "austin"]);
  });
});

it("an old review is saved only, a new one is still to post", () => {
  const now = new Date("2027-01-05T18:00:00Z");
  const say = (seen_at: string, slack_at: string | null = null, tried_at: string | null = null) => reviewPostState({ seen_at, slack_at, tried_at }, now, (iso) => iso.slice(0, 10));
  expect(say("2026-10-30T12:00:00Z")).toBe("From 2026-10-30, saved only");
  expect(say("2027-01-05T12:00:00Z")).toBe("Not posted yet");
  expect(say("2027-01-05T12:00:00Z", "2027-01-05T12:15:00Z")).toBe("Posted 2027-01-05");
  expect(say("2026-12-30T12:00:00Z", null, "2026-12-30T12:15:00Z")).toBe("Slack has not taken it yet, still trying");
});
