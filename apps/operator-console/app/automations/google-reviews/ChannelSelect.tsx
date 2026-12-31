import { DRAFTS_CHANNEL, type SlackChannels } from "@/lib/automations/dutySummaries";
import type { ReviewPostSettings } from "@/lib/automations/reviewPosts";

export const selectClass =
  "min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type Channel = Pick<ReviewPostSettings, "channel_id" | "channel_name">;

/** The Slack channels the bot is in, drafts first. A saved one it has left stays visible. */
export function ChannelSelect({ id, value, channels, onChange }: { id: string; value: Channel; channels: SlackChannels["channels"]; onChange: (c: Channel) => void }) {
  const missing = value.channel_id && !channels.some((c) => c.id === value.channel_id);
  return (
    <select
      id={id}
      className={selectClass}
      value={value.channel_id ?? ""}
      onChange={(e) => {
        const picked = channels.find((c) => c.id === e.target.value);
        onChange({ channel_id: picked?.id ?? null, channel_name: picked?.name ?? null });
      }}
    >
      <option value="">#{DRAFTS_CHANNEL}</option>
      {missing && <option value={value.channel_id!}>#{value.channel_name} (bot not in it)</option>}
      {channels.map((c) => (
        <option key={c.id} value={c.id}>
          #{c.name}
        </option>
      ))}
    </select>
  );
}
