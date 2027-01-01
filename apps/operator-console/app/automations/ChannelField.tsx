import { Label } from "@/components/ui/label";
import { choiceLabel, type Channel, type ChannelGroup } from "@/lib/automations/channels";

export const selectClass =
  "min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The one channel picker of every automation page: pick, press the page's Save, then it reads "Now in …". */
export function ChannelField({
  id,
  label = "Slack channel",
  value,
  saved,
  groups,
  channels,
  empty,
  savedName,
  onChange,
}: {
  id: string;
  label?: string;
  value: string;
  /** What is saved now; "" when nothing is. */
  saved: string;
  groups: ChannelGroup[];
  channels: Channel[];
  /** Shown for "" (nothing picked). */
  empty?: string;
  /** Name kept with the setting, for a saved channel the bot has left. */
  savedName?: string | null;
  onChange: (value: string) => void;
}) {
  const options = groups.flatMap((g) => g.options);
  const name = (v: string) =>
    options.find((o) => o.value === v)?.label ?? (v === saved && savedName ? `#${savedName}` : choiceLabel(v, channels));
  const unlisted = [...new Set([saved, value])].filter((v) => v && !options.some((o) => o.value === v));
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <select id={id} className={selectClass} value={value} onChange={(e) => onChange(e.target.value)}>
        {empty && <option value="">{empty}</option>}
        {unlisted.map((v) => (
          <option key={v} value={v}>
            {name(v)}
            {channels.length ? " (bot not in it)" : ""}
          </option>
        ))}
        {groups.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <p className="text-xs text-muted-foreground" data-testid={`${id}-saved`}>
        {value !== saved ? "Not saved yet. " : ""}
        {saved ? `${name(saved).startsWith("#") ? "Now in" : "Now:"} ${name(saved)}` : "No channel saved"}
      </p>
    </div>
  );
}
