import { beforeEach, expect, it, vi } from "vitest";
import { postRecognitionAction, saveRecognitionPostTargetAction } from "@/app/automations/monthly-recognition/actions";
import { recognitionPostTarget } from "@/lib/recognition/channel";
import type { PostTarget } from "@/lib/recognition/destination";
import { SLACK_CHAT, type StoreId } from "@/lib/config/stores";

type Row = Record<string, unknown>;
const s = vi.hoisted(() => ({
  store: "palmetto", thread: true, shared: true,
  saved: new Map<string, Row>(), posts: [] as Row[], slack: vi.fn(async () => "ts1"),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth/identity", () => ({ operatorEmail: async () => "operator@example.com" }));
vi.mock("@/lib/access/server", () => ({ actionDenied: async () => null }));
vi.mock("@/lib/config/current-store", () => ({ currentStore: async () => s.store }));
vi.mock("@/lib/slack/api", () => ({ postSlack: s.slack }));
vi.mock("@/lib/recognition/square", () => ({}));
vi.mock("@/lib/recognition/gmail", () => ({}));
vi.mock("@/lib/recognition/sync", () => ({}));
vi.mock("@/lib/recognition/blurbs", () => ({}));
vi.mock("@/lib/recognition/store", () => ({}));
vi.mock("@/lib/recognition/view", () => ({
  loadRecognitionView: async () => ({
    winners: [{ key: "k", award: "MVP", match: { userId: "U1" } }],
    thread: s.thread ? { ts: "111.1" } : null,
  }),
}));
vi.mock("@/lib/bq/client", () => ({
  fq: (t: string) => t,
  qStore: async () => (s.shared ? [{ channel_id: "CSHARED", template: "recognition" }] : []),
}));
vi.mock("@/lib/bq/queries", () => ({
  getAutomation: async (store: string, id: string) => s.saved.get(`${store}/${id}`) ?? null,
  listAutomationPosts: async (store: string, id: string) => s.posts.filter((p) => p.store === store && p.automation_id === id),
}));
vi.mock("@/lib/bq/writes", () => ({
  upsertAutomation: async (store: string, id: string, cfg: Row) => void s.saved.set(`${store}/${id}`, cfg),
  insertAutomationPost: async (row: Row) => void s.posts.push(row),
}));

const post = (target: PostTarget, awardMonth = "2026-12") =>
  postRecognitionAction({ target, awardMonth, post: "Congratulations!", recipients: [{ key: "k", award: "MVP", recipientId: "U1" }] });

beforeEach(() => {
  Object.assign(s, { store: "palmetto", thread: true, shared: true, posts: [] });
  s.saved.clear();
  s.slack.mockClear();
});

it.each(["palmetto", "houston"] as StoreId[])("%s posts to its own running channel, or replies in its thread", async (store) => {
  s.store = store;
  const running = SLACK_CHAT[store].runningChannel.id;
  expect(await post("running")).toMatchObject({ ok: true });
  expect(s.slack).toHaveBeenLastCalledWith(running, "Congratulations!", undefined);
  expect(await post("thread")).toMatchObject({ ok: true });
  expect(s.slack).toHaveBeenLastCalledWith("CSHARED", "Congratulations!", "111.1");
  expect(s.posts.map((p) => [p.channel_id, p.trigger])).toEqual([[running, "channel"], ["CSHARED", "thread"]]);
});

it("refuses a second post to the same place in a month, but not the next month", async () => {
  await post("running");
  expect(await post("running")).toMatchObject({ ok: false, error: expect.stringContaining("already in #running-austin") });
  await post("thread");
  expect(await post("thread")).toMatchObject({ ok: false, error: expect.stringContaining("already in the thread") });
  expect(s.slack).toHaveBeenCalledTimes(2);
  expect(await post("running", "2027-01")).toMatchObject({ ok: true });
});

it("needs a thread only when replying in one, and refuses an unknown place", async () => {
  s.thread = false;
  expect(await post("thread")).toMatchObject({ ok: false });
  expect(await post("C0ANYTHING" as PostTarget)).toMatchObject({ ok: false });
  expect(s.slack).not.toHaveBeenCalled();
  s.shared = false;
  expect(await post("running")).toMatchObject({ ok: true });
});

it("starts on the running channel and remembers the choice per store", async () => {
  expect(await recognitionPostTarget("palmetto")).toBe("running");
  expect(await saveRecognitionPostTargetAction("thread")).toMatchObject({ ok: true });
  expect(await recognitionPostTarget("palmetto")).toBe("thread");
  expect(await recognitionPostTarget("houston")).toBe("running");
  expect(await saveRecognitionPostTargetAction("running")).toMatchObject({ ok: true });
  expect(await recognitionPostTarget("palmetto")).toBe("running");
  expect(await saveRecognitionPostTargetAction("nope" as PostTarget)).toMatchObject({ ok: false });
});
