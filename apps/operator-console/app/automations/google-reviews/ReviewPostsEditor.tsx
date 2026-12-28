"use client";

import { useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { clock, DRAFTS_CHANNEL, type SlackChannels } from "@/lib/automations/dutySummaries";
import { reviewChannels, type ReviewMode, type ReviewOverview, type ReviewPostSettings } from "@/lib/automations/reviewPosts";
import { formatDateTime } from "@/lib/format";
import { saveReviewPostsAction } from "./actions";

const selectClass =
  "min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ReviewPostsEditor({ data, slack }: { data: ReviewOverview; slack: SlackChannels }) {
  const { run, isPending, stage, error } = useConsoleAction();
  const [form, setForm] = useState(data.settings);
  const patch = (change: Partial<ReviewPostSettings>) => setForm((f) => ({ ...f, ...change }));

  const channels = reviewChannels(slack, data.store, DRAFTS_CHANNEL);
  const missing = form.channel_id && !channels.some((c) => c.id === form.channel_id);
  const dirty = JSON.stringify(form) !== JSON.stringify(data.settings);
  const live = data.settings;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <Link href="/automations" className="rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Automations
        </Link>
        <span>/</span>
        <span className="text-foreground">Google reviews · {data.name}</span>
      </div>

      <Card data-testid="review-posts">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <CardTitle className="text-base">{data.name}</CardTitle>
          <Badge variant={live.enabled ? "default" : "secondary"}>
            {live.enabled ? `Now in #${live.channel_name ?? DRAFTS_CHANNEL}` : "Off"}
          </Badge>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
            <input type="checkbox" className="size-4 accent-primary" checked={form.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
            Post new reviews
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="review-channel">Slack channel</Label>
              <select
                id="review-channel"
                className={selectClass}
                value={form.channel_id ?? ""}
                onChange={(e) => {
                  const picked = channels.find((c) => c.id === e.target.value);
                  patch({ channel_id: picked?.id ?? null, channel_name: picked?.name ?? null });
                }}
              >
                <option value="">#{DRAFTS_CHANNEL}</option>
                {missing && <option value={form.channel_id!}>#{form.channel_name} (bot not in it)</option>}
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    #{c.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="review-mode">When</Label>
              <select id="review-mode" className={selectClass} value={form.mode} onChange={(e) => patch({ mode: e.target.value as ReviewMode })}>
                <option value="right_away">Right away, one post each</option>
                <option value="daily">Once a day, together</option>
              </select>
            </div>
            {form.mode === "daily" && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="review-at">Time (CT)</Label>
                <Input id="review-at" type="time" className="min-h-11" value={form.at} onChange={(e) => patch({ at: e.target.value })} />
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              className="min-h-11"
              disabled={isPending || !dirty || !form.at}
              onClick={() => void run(() => saveReviewPostsAction(form), { saving: "Saving…", done: "Saved." })}
            >
              Save
            </Button>
            {(stage || error) && <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}>{error ?? stage}</p>}
          </div>
          <p className="text-xs text-muted-foreground">
            {form.mode === "daily" && form.at ? `Posts after ${clock(form.at)} on days with a new review. ` : ""}
            While off, reviews are still saved; turning it back on posts the ones from the last 3 days. To add a channel here, invite the
            Palmetto bot to it in Slack.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Latest reviews</CardTitle>
        </CardHeader>
        <CardContent>
          {data.recent.length === 0 ? (
            <p className="text-sm text-muted-foreground">None yet. New ones show here within 15 minutes of Google&apos;s email.</p>
          ) : (
            <ul className="divide-y text-sm">
              {data.recent.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                  <span>
                    {r.rating ? `${r.rating}★ ` : ""}
                    {r.url ? (
                      <a href={r.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                        {r.reviewer}
                      </a>
                    ) : (
                      r.reviewer
                    )}
                  </span>
                  <span className="text-muted-foreground">{r.slack_at ? `Posted ${formatDateTime(r.slack_at)}` : "Not posted"}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
