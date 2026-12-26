"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DataTable } from "@/components/tables/DataTable";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import type { AutomationPostRow, AutomationRow, ReviewBonusOpenMeta } from "@/lib/bq/queries";
import {
  parseSlackDestination,
  SLACK_DESTINATIONS,
  slackDestinationLabel,
  type SlackChat,
  type SlackDestination,
} from "@/lib/automations/slackDestination";
import {
  cadenceSummary,
  DAY_LABELS,
  DEFAULT_TEMPLATE,
  parseDays,
} from "@/lib/automations/teamPulse";
import {
  postTeamPulseOnceAction,
  previewTeamPulseAction,
  saveTeamPulseConfigAction,
} from "@/app/automations/actions";
import type { ColumnDef } from "@tanstack/react-table";

type Props = {
  initial: AutomationRow | null;
  posts: AutomationPostRow[];
  slack: SlackChat;
  reviewMeta?: ReviewBonusOpenMeta | null;
  selectedPeriodStart: string;
  periodEnd: string | null;
};

function formatRollup(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : `${iso}Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(d);
}

export function TeamPulseEditor({
  initial,
  posts,
  slack,
  reviewMeta,
  selectedPeriodStart,
  periodEnd,
}: Props) {
  const { run, isPending, stage, error } = useConsoleAction();
  const [enabled, setEnabled] = useState(() => {
    const v = initial?.enabled as unknown;
    return v === true || v === "true" || v === 1;
  });
  const [days, setDays] = useState<number[]>(
    () => parseDays(initial?.days_of_week ?? "[1,3,6]"),
  );
  const [hour, setHour] = useState(initial?.hour_local ?? 8);
  const [minute, setMinute] = useState(initial?.minute_local ?? 0);
  const [destination, setDestination] = useState<SlackDestination>(() =>
    parseSlackDestination(initial?.destination),
  );
  const [template, setTemplate] = useState(
    initial?.template ?? DEFAULT_TEMPLATE,
  );
  const [preview, setPreview] = useState<string | null>(null);
  const [previewVaried, setPreviewVaried] = useState(false);

  useEffect(() => {
    setPreview(null);
    setPreviewVaried(false);
  }, [selectedPeriodStart]);

  const cadence = useMemo(
    () => cadenceSummary(days, hour, minute, "America/Chicago"),
    [days, hour, minute],
  );

  function toggleDay(d: number) {
    setDays((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort(),
    );
  }

  async function onSave() {
    await run(
      () =>
        saveTeamPulseConfigAction({
          enabled,
          days_of_week: days,
          hour_local: hour,
          minute_local: minute,
          timezone: "America/Chicago",
          destination,
          template,
        }),
      { saving: "Saving…", done: "Saved." },
    );
  }

  async function onPreview() {
    if (!selectedPeriodStart) return;
    const ack = await run(() => previewTeamPulseAction(selectedPeriodStart), {
      saving: "Composing…",
      done: "Preview ready.",
    });
    if (ack.ok && ack.data?.content) {
      setPreview(ack.data.content);
      setPreviewVaried(Boolean(ack.data.varied));
    }
  }

  async function onPostOnce() {
    if (!selectedPeriodStart) return;
    await run(() => postTeamPulseOnceAction(selectedPeriodStart), {
      saving: "Posting…",
      done: "Posted.",
    });
  }

  const postColumns: ColumnDef<AutomationPostRow>[] = [
    { accessorKey: "post_date_ct", header: "Date (CT)" },
    {
      accessorKey: "destination",
      header: "Dest",
      cell: ({ row }) => slackDestinationLabel(parseSlackDestination(row.original.destination), slack, "running"),
    },
    {
      accessorKey: "content",
      header: "Message",
      cell: ({ getValue }) => {
        const v = String(getValue() ?? "");
        return v.length > 120 ? `${v.slice(0, 120)}…` : v;
      },
    },
    { accessorKey: "trigger", header: "Trigger" },
  ];

  const periodLabel =
    selectedPeriodStart && periodEnd
      ? `${selectedPeriodStart} – ${periodEnd}`
      : selectedPeriodStart || "—";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <Link
          href="/automations"
          className="rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Automations
        </Link>
        <span>/</span>
        <span className="text-foreground">Team pulse</span>
        <Badge variant={enabled ? "default" : "secondary"}>
          {enabled ? "Enabled" : "Disabled"}
        </Badge>
        <span>{cadence}</span>
      </div>

      {reviewMeta ? (
        <p className="text-xs text-muted-foreground">
          Selected review-bonus period{" "}
          <Badge variant="outline" className="font-normal">
            {reviewMeta.period_start} – {reviewMeta.period_end}
          </Badge>
          {" · "}
          rollup {formatRollup(reviewMeta.materialized_at_utc)} (CT). New Google
          review bonuses appear after the nightly{" "}
          <code className="rounded bg-muted px-1">process_reviews</code> rollup.
          Preview / Post once use this period; the morning schedule still uses
          the open period only.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          No review-bonus rollup for{" "}
          <Badge variant="outline" className="font-normal">
            {periodLabel}
          </Badge>{" "}
          yet — Preview/Post will show an empty leaderboard until{" "}
          <code className="rounded bg-muted px-1">process_reviews</code> writes
          one. Morning schedule still uses the open period only.
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Schedule</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>
              <span className="font-medium">Automation on</span>
              <span className="block text-xs text-muted-foreground">
                Off = scheduled morning posts stop. Does not mean “skip if
                unchanged.” Preview / Post once still work when off so you can
                test.
              </span>
            </span>
          </label>

          <div>
            <Label className="mb-2 block">Days</Label>
            <div className="flex flex-wrap gap-2">
              {DAY_LABELS.map((label, idx) => {
                const on = days.includes(idx);
                return (
                  <Button
                    key={label}
                    type="button"
                    size="sm"
                    variant={on ? "default" : "outline"}
                    className="min-h-11 min-w-11"
                    aria-pressed={on}
                    onClick={() => toggleDay(idx)}
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:max-w-xs">
            <div>
              <Label htmlFor="tp-hour">Hour (CT)</Label>
              <Input
                id="tp-hour"
                type="number"
                min={0}
                max={23}
                className="min-h-11"
                value={hour}
                onChange={(e) => setHour(Number(e.target.value))}
              />
            </div>
            <div>
              <Label htmlFor="tp-minute">Minute</Label>
              <Input
                id="tp-minute"
                type="number"
                min={0}
                max={59}
                className="min-h-11"
                value={minute}
                onChange={(e) => setMinute(Number(e.target.value))}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Scheduler fires daily at 08:00 CT; posts only on days selected here.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Where to post</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            {SLACK_DESTINATIONS.map((d) => (
              <Button
                key={d}
                type="button"
                variant={destination === d ? "default" : "outline"}
                className="min-h-11"
                aria-pressed={destination === d}
                onClick={() => setDestination(d)}
              >
                {slackDestinationLabel(d, slack, "running")}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Keep it on drafts until the message looks right; only “Post to #{slack.runningChannel.name}”
            reaches the crew. Slack members are @-tagged when a single member matches. Save before
            “Post once now” — it uses the saved destination.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Template</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            Use <code className="rounded bg-muted px-1">{"{leaderboard}"}</code>{" "}
            for the live ranking (always exact),{" "}
            <code className="rounded bg-muted px-1">{"{pay_cycle}"}</code> for
            current vs dated biweek, and{" "}
            <code className="rounded bg-muted px-1">{"{greeting}"}</code> for
            Good Morning / Afternoon / Evening (America/Chicago). Greeting +
            closers are also lightly rewritten by Gemini each Preview / Post.
          </p>
          <textarea
            className="min-h-48 w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
          />
        </CardContent>
      </Card>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className="min-h-11"
          disabled={isPending}
          onClick={() => void onSave()}
        >
          Save
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={isPending || !selectedPeriodStart}
          onClick={() => void onPreview()}
        >
          Preview
        </Button>
        <Button
          type="button"
          variant="secondary"
          className="min-h-11"
          disabled={isPending || !selectedPeriodStart}
          onClick={() => void onPostOnce()}
        >
          Post once now
        </Button>
      </div>
      {(stage || error) && (
        <p
          className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}
        >
          {error ?? stage}
        </p>
      )}

      {preview && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
            <CardTitle className="text-base">Preview</CardTitle>
            <Badge variant={previewVaried ? "default" : "secondary"}>
              {previewVaried ? "Gemini varied" : "Template (no vary)"}
            </Badge>
          </CardHeader>
          <CardContent>
            <pre className="whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-sm">
              {preview}
            </pre>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Posted history</CardTitle>
        </CardHeader>
        <CardContent>
          {posts.length === 0 ? (
            <p className="text-sm text-muted-foreground">No posts yet.</p>
          ) : (
            <DataTable columns={postColumns} data={posts} />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
