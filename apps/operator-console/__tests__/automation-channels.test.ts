import { beforeEach, expect, it, vi } from "vitest";
import { postTeamPulseOnceAction, saveTeamPulseConfigAction } from "@/app/automations/actions";
import { saveReminderConfigAction } from "@/app/automations/unavailability-reminder/actions";
import { channelGroups, choiceLabel, savedChoice } from "@/lib/automations/channels";
import { fromChoice, toChoice } from "@/lib/automations/reviewPosts";
import { SLACK_CHAT, type StoreId } from "@/lib/config/stores";

type Row = Record<string, string>;
const s = vi.hoisted(() => ({ store: "palmetto", saved: new Map<string, Record<string, string>>(), down: false, slack: vi.fn(async () => "1.1") }));
const stores = ["palmetto", "houston"] as StoreId[];
const PICKED = { id: "C0PICKED001", name: "leads" };
const all = [PICKED, ...stores.flatMap((x) => [SLACK_CHAT[x].coverageChannel, SLACK_CHAT[x].runningChannel]), SLACK_CHAT.palmetto.draftsChannel];

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/access/server", () => ({ actionDenied: async () => null }));
vi.mock("@/lib/auth/identity", () => ({ operatorEmail: async () => "operator@example.com", DEFAULT_STORE: "palmetto" }));
vi.mock("@/lib/config/current-store", () => ({ currentStore: async () => s.store }));
vi.mock("@/lib/bhaga/recompute", () => ({}));
vi.mock("@/lib/slack/accounts", () => ({ savedAccounts: async () => [] }));
vi.mock("@/lib/slack/api", () => ({
  postSlack: s.slack,
  slackUsers: async () => [],
  slackChannels: async () => {
    if (s.down) throw new Error("Slack is down");
    return all;
  },
}));
vi.mock("@/lib/automations/varyCopy", () => ({ varyMotivationalCopy: async (text: string) => ({ text, varied: false }) }));
vi.mock("@/lib/bq/queries", () => ({
  getAutomation: async (store: string, id: string) => s.saved.get(`${store}/${id}`) ?? null,
  listPayPeriodsWithPaidStatus: async () => [],
  reviewBonusLeaderboardForPeriod: async () => [{ employee: "Example, Alex", total_bonus: 40 }],
}));
vi.mock("@/lib/bq/writes", () => ({
  upsertAutomation: async (store: string, id: string, cfg: Row) => void s.saved.set(`${store}/${id}`, cfg),
  insertAutomationPost: async () => {},
}));

const base = { enabled: true, days_of_week: [1], hour_local: 8, minute_local: 0, template: "{leaderboard}" };
const pulse = (channel: string) => saveTeamPulseConfigAction({ ...base, timezone: "America/Chicago", channel });
const reminder = (channel?: string) => saveReminderConfigAction({ ...base, lead_weeks: 3, followup_template: "x", channel });

beforeEach(() => {
  s.saved.clear();
  s.slack.mockClear();
  Object.assign(s, { store: "palmetto", down: false });
});

it.each(stores)("%s lists its own channels first, then drafts, then every other channel", (store) => {
  const chat = SLACK_CHAT[store];
  const groups = channelGroups(all, store, { drafts: [{ value: "dm", label: "My Slack DM" }] });
  expect(groups.map((g) => g.label)).toEqual([store === "palmetto" ? "Austin" : "Houston", "Drafts", "Other channels"]);
  expect(groups[0].options.map((o) => o.value)).toEqual([chat.runningChannel.id, chat.coverageChannel.id]);
  expect(groups[1].options.map((o) => o.value)).toEqual([chat.draftsChannel.id, "dm"]);
  expect(groups.flatMap((g) => g.options)).toHaveLength(all.length + 1);
});

it.each(stores)("%s keeps each saved setting where it was", (store) => {
  const chat = SLACK_CHAT[store];
  for (const destination of ["drafts", "dm", "channel", "slack_drafts", undefined]) {
    expect(savedChoice({ destination, channel_id: "8cr-old" }, chat, "coverage")).toBe(chat.draftsChannel.id);
  }
  expect(savedChoice({ destination: "slack_dm" }, chat, "coverage")).toBe("dm");
  expect(savedChoice({ destination: "slack_channel", channel_id: "8cr-old" }, chat, "coverage")).toBe(chat.coverageChannel.id);
  expect(choiceLabel(chat.coverageChannel.id, [])).toBe(`#${chat.coverageChannel.name}`);
});

it.each(stores)("%s reminder saves any channel the bot is in and reads it back", async (store) => {
  s.store = store;
  const chat = SLACK_CHAT[store];
  const now = () => savedChoice(s.saved.get(`${store}/unavailability-reminder`), chat, "coverage");
  for (const pick of [PICKED.id, "dm", chat.runningChannel.id, chat.draftsChannel.id, chat.coverageChannel.id]) {
    expect(await reminder(pick)).toMatchObject({ ok: true });
    expect(now()).toBe(pick);
  }
  expect(await reminder("C0NOTJOINED")).toMatchObject({ ok: false });
  expect(await reminder()).toMatchObject({ ok: true });
  expect(now()).toBe(chat.coverageChannel.id);
});

it("saves other settings while Slack is down, without moving the channel", async () => {
  await pulse(PICKED.id);
  s.down = true;
  expect(await pulse(PICKED.id)).toMatchObject({ ok: true });
  expect(await pulse("C0ANOTHER001")).toMatchObject({ ok: false });
  expect(s.saved.get("palmetto/team-pulse")).toMatchObject({ destination: "slack_channel", channel_id: PICKED.id });
});

it("Team pulse posts to the saved channel", async () => {
  for (const [pick, to] of [[PICKED.id, PICKED.id], ["dm", SLACK_CHAT.palmetto.operatorUserId]]) {
    await pulse(pick);
    expect(await postTeamPulseOnceAction("2026-12-28")).toMatchObject({ ok: true });
    expect(s.slack).toHaveBeenLastCalledWith(to, expect.any(String));
  }
});

it("shows a page's usual channel for an empty Store Tasks setting, and saves it as empty again", () => {
  const none = { channel_id: null, channel_name: null };
  const left = { channel_id: "C0LEFT00001", channel_name: "old" };
  expect(toChoice(none, "C0USUAL0001")).toBe("C0USUAL0001");
  expect(fromChoice("C0USUAL0001", "C0USUAL0001", all, left)).toEqual(none);
  expect(fromChoice(PICKED.id, "C0USUAL0001", all, none)).toEqual({ channel_id: PICKED.id, channel_name: "leads" });
  expect(fromChoice("C0LEFT00001", "C0USUAL0001", all, left)).toEqual(left);
});
