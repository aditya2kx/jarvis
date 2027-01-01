import { beforeEach, expect, it, vi } from "vitest";
import { postRecognitionAction, saveRecognitionPostChannelAction } from "@/app/automations/monthly-recognition/actions";
import { recognitionPostChoice } from "@/lib/recognition/channel";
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
vi.mock("@/lib/slack/api", () => ({
  postSlack: s.slack,
  slackChannels: async () => [{ id: "C0PICKED001", name: "leads" }],
}));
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

const post = (channel: string, awardMonth = "2026-12") =>
  postRecognitionAction({ channel, awardMonth, post: "Congratulations!", recipients: [{ key: "k", award: "MVP", recipientId: "U1" }] });
const save = saveRecognitionPostChannelAction;

beforeEach(() => {
  Object.assign(s, { store: "palmetto", thread: true, shared: true, posts: [] });
  s.saved.clear();
  s.slack.mockClear();
});

it.each(["palmetto", "houston"] as StoreId[])("%s posts to its own running channel until another place is saved", async (store) => {
  s.store = store;
  const running = SLACK_CHAT[store].runningChannel.id;
  expect(await recognitionPostChoice(store)).toBe(running);
  expect(await post(running)).toMatchObject({ ok: true });
  expect(s.slack).toHaveBeenLastCalledWith(running, "Congratulations!", undefined);
  expect(await save("thread")).toMatchObject({ ok: true });
  expect(await post("thread")).toMatchObject({ ok: true });
  expect(s.slack).toHaveBeenLastCalledWith("CSHARED", "Congratulations!", "111.1");
  expect(await save("C0PICKED001")).toMatchObject({ ok: true });
  expect(await post("C0PICKED001")).toMatchObject({ ok: true });
  expect(s.posts.map((p) => [p.channel_id, p.trigger])).toEqual([[running, "channel"], ["CSHARED", "thread"], ["C0PICKED001", "channel"]]);
});

it("refuses a second post to the same place in a month, but not the next month", async () => {
  const running = SLACK_CHAT.palmetto.runningChannel.id;
  await post(running);
  expect(await post(running)).toMatchObject({ ok: false, error: expect.stringContaining("already in that channel") });
  await save("thread");
  await post("thread");
  expect(await post("thread")).toMatchObject({ ok: false, error: expect.stringContaining("already in the thread") });
  expect(s.slack).toHaveBeenCalledTimes(2);
  expect(await post("thread", "2027-01")).toMatchObject({ ok: true });
});

it("posts only to the saved place", async () => {
  expect(await post("C0PICKED001")).toMatchObject({ ok: false, error: expect.stringContaining("was changed") });
  await save("thread");
  s.thread = false;
  expect(await post("thread")).toMatchObject({ ok: false, error: expect.stringContaining("Start this month") });
  expect(s.slack).not.toHaveBeenCalled();
});

it("remembers the choice per store and refuses a channel the bot is not in", async () => {
  await save("thread");
  expect(await recognitionPostChoice("palmetto")).toBe("thread");
  expect(await recognitionPostChoice("houston")).toBe(SLACK_CHAT.houston.runningChannel.id);
  expect(await save("C0NOTJOINED")).toMatchObject({ ok: false });
  expect(await save("")).toMatchObject({ ok: false });
  expect(await recognitionPostChoice("palmetto")).toBe("thread");
  await save(SLACK_CHAT.palmetto.runningChannel.id);
  expect(await recognitionPostChoice("palmetto")).toBe(SLACK_CHAT.palmetto.runningChannel.id);
});
