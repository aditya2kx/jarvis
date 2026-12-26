import { beforeEach, describe, expect, it, vi } from "vitest";

const upserts: { channel_id: string; message_id: string; parent_message_id: string }[][] = [];
const slackMessages = vi.fn();

vi.mock("server-only", () => ({}));
vi.mock("@/lib/slack/api", () => ({ slackMessages, slackUsers: vi.fn(async () => []) }));
vi.mock("@/lib/recognition/store", () => ({
  hasAnyMessages: vi.fn(async () => true),
  storedReplyCounts: vi.fn(async () => new Map()),
  latestSyncRun: vi.fn(async () => null),
  insertSyncRun: vi.fn(async () => {}),
  upsertMembers: vi.fn(async () => 0),
  upsertChatMessages: vi.fn(async (_store: string, rows: (typeof upserts)[number]) => {
    upserts.push(rows);
    return rows.length;
  }),
}));

const message = (ts: string, thread_ts = "", reply_count = 0) => ({ ts, user: "U0FAKE0001", text: "hi", thread_ts, reply_count });

describe("recognition Slack sync", () => {
  beforeEach(() => {
    upserts.length = 0;
    slackMessages.mockReset();
  });

  it("stores a reply also sent to the channel once, under its thread", async () => {
    const now = Math.floor(Date.now() / 1000);
    const [parent, reply] = [`${now - 100}.000100`, `${now - 50}.000200`];
    slackMessages.mockImplementation(async (_channel: string, opts: { threadTs?: string }) => ({
      messages: opts.threadTs
        ? [message(parent, parent, 1), message(reply, parent)]
        : [message(reply, parent), message(parent, parent, 1)],
      next_cursor: "",
    }));
    const { syncRecognitionSources } = await import("@/lib/recognition/sync");

    const res = await syncRecognitionSources("palmetto", "C0FAKE", "console", "test");

    expect(res.ok).toBe(true);
    for (const rows of upserts) {
      const ids = rows.map((r) => r.message_id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(upserts[1].find((r) => r.message_id === reply)?.parent_message_id).toBe(parent);
    expect(upserts[1].find((r) => r.message_id === parent)?.parent_message_id).toBe("");
  });
});
