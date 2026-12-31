"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { DRAFTS_CHANNEL, type SlackChannels } from "@/lib/automations/dutySummaries";
import { reviewChannels, type SocialPostSettings } from "@/lib/automations/reviewPosts";
import { saveSocialPostsAction } from "./actions";
import { ChannelSelect } from "./ChannelSelect";

export function SocialPostsEditor({ store, settings, slack }: { store: string; settings: SocialPostSettings; slack: SlackChannels }) {
  const { run, isPending, stage, error } = useConsoleAction();
  const [form, setForm] = useState(settings);
  const patch = (change: Partial<SocialPostSettings>) => setForm((f) => ({ ...f, ...change }));
  return (
    <Card data-testid="social-posts">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-base">Instagram</CardTitle>
        <Badge variant={settings.enabled ? "default" : "secondary"}>{settings.enabled ? `Now in #${settings.channel_name ?? DRAFTS_CHANNEL}` : "Off"}</Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
          <input type="checkbox" className="size-4 accent-primary" checked={form.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
          Post new creator and customer posts
        </label>
        <div className="flex flex-col gap-1.5 sm:max-w-xs">
          <Label htmlFor="social-channel">Slack channel</Label>
          <ChannelSelect id="social-channel" value={form} channels={reviewChannels(slack, store, DRAFTS_CHANNEL)} onChange={patch} />
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
          <input type="checkbox" className="size-4 accent-primary" checked={form.managers} onChange={(e) => patch({ managers: e.target.checked })} />
          Show managers the Reviews &amp; Instagram link on their goals in the task app
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" className="min-h-11" disabled={isPending || JSON.stringify(form) === JSON.stringify(settings)} onClick={() => void run(() => saveSocialPostsAction(form))}>
            Save
          </Button>
          {(stage || error) && <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}>{error ?? stage}</p>}
        </div>
        <p className="text-xs text-muted-foreground">
          Instagram is checked at 7 AM and 7 PM; the new posts of one check go out together. Palmetto&apos;s own posts are never sent. The
          link needs console access too: give it on Reviews &amp; Instagram, for that store only.
        </p>
      </CardContent>
    </Card>
  );
}
