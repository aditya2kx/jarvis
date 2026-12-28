import { describe, expect, it } from "vitest";
import { reviewChannels } from "@/lib/automations/reviewPosts";

describe("review post channels", () => {
  it("lists the store's own channel first and leaves drafts to its own option", () => {
    const slack = {
      channels: [{ id: "C1", name: "austin" }, { id: "C2", name: "drafts" }, { id: "C3", name: "houston" }],
      defaults: { houston: "C3" },
    };
    expect(reviewChannels(slack, "houston", "drafts").map((c) => c.name)).toEqual(["houston", "austin"]);
  });
});
