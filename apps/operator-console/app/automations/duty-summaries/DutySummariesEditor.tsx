"use client";

import { useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import {
  changedDue,
  clock,
  DRAFTS_CHANNEL,
  lastDue,
  MAX_MINUTES,
  postTime,
  type DutyOverview,
  type SlackChannels,
  type SummaryMode,
  type SummarySettings,
  type SummaryShift,
} from "@/lib/automations/dutySummaries";
import { formatDateTime } from "@/lib/format";
import { previewDutySummaryAction, saveDutySummariesAction, testDutySummaryAction } from "./actions";

const selectClass =
  "min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const settingsOf = ({ enabled, mode, minutes, at, channel_id, channel_name }: SummaryShift): SummarySettings => ({
  enabled,
  mode,
  minutes,
  at,
  channel_id,
  channel_name,
});

export function DutySummariesEditor({ data, slack, todayIso }: { data: DutyOverview; slack: SlackChannels; todayIso: string }) {
  const { run, isPending, stage, error } = useConsoleAction();
  const [shifts, setShifts] = useState(data.shifts);
  const [tasks, setTasks] = useState(data.tasks);
  const [open, setOpen] = useState<string | null>(null);
  const [day, setDay] = useState(todayIso);
  const [preview, setPreview] = useState<{ label: string; text: string } | null>(null);

  const patch = (id: string, change: Partial<SummarySettings>) =>
    setShifts((all) => all.map((s) => (s.id === id ? { ...s, ...change } : s)));
  const setDue = (id: string, due: string) => setTasks((all) => all.map((t) => (t.id === id ? { ...t, due: due || null } : t)));

  const usual = slack.defaults[data.store];
  const usualName = slack.channels.find((c) => c.id === usual)?.name;
  const due = changedDue(data.tasks, tasks);
  const dirty = Object.keys(due).length > 0 || JSON.stringify(shifts) !== JSON.stringify(data.shifts);

  const save = () =>
    run(() => saveDutySummariesAction({ shifts: Object.fromEntries(shifts.map((s) => [s.id, settingsOf(s)])), due }), {
      saving: "Saving…",
      done: "Saved.",
    });
  const show = async (s: SummaryShift, send: boolean) => {
    const ack = await run(() => (send ? testDutySummaryAction(day, s.id) : previewDutySummaryAction(day, s.id)), {
      saving: send ? "Sending…" : "Composing…",
    });
    if (ack.ok && ack.data) setPreview({ label: s.label, text: ack.data.text });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <Link href="/automations" className="rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Automations
        </Link>
        <span>/</span>
        <span className="text-foreground">Duty summaries · {data.name}</span>
      </div>

      {shifts.map((s) => {
        const last = lastDue(s, tasks);
        const at = postTime(s, tasks);
        const mine = tasks.filter((t) => t.shift === s.id);
        const missing = s.channel_id && !slack.channels.some((c) => c.id === s.channel_id);
        return (
          <Card key={s.id} data-testid={`duty-${s.id}`}>
            <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
              <CardTitle className="text-base">{s.label}</CardTitle>
              <Badge variant={s.enabled ? "default" : "secondary"}>{s.enabled ? (at ? `Posts ${clock(at)} CT today` : "Pick a time") : "Off"}</Badge>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
                <input type="checkbox" className="size-4 accent-primary" checked={s.enabled} onChange={(e) => patch(s.id, { enabled: e.target.checked })} />
                Post this summary
              </label>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`mode-${s.id}`}>When</Label>
                  <select
                    id={`mode-${s.id}`}
                    className={selectClass}
                    value={s.mode}
                    onChange={(e) => {
                      const mode = e.target.value as SummaryMode;
                      patch(s.id, { mode, at: mode === "fixed" ? (s.at ?? at) : s.at });
                    }}
                  >
                    <option value="after_due">After the last task is due</option>
                    <option value="fixed">At a set time</option>
                  </select>
                </div>
                {s.mode === "fixed" ? (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`at-${s.id}`}>Time (CT)</Label>
                    <Input id={`at-${s.id}`} type="time" className="min-h-11" value={s.at ?? ""} onChange={(e) => patch(s.id, { at: e.target.value || null })} />
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`min-${s.id}`}>Minutes after</Label>
                    <Input
                      id={`min-${s.id}`}
                      type="number"
                      min={0}
                      max={MAX_MINUTES}
                      step={5}
                      className="min-h-11"
                      value={s.minutes}
                      onChange={(e) => patch(s.id, { minutes: Math.min(MAX_MINUTES, Math.max(0, Math.round(Number(e.target.value) || 0))) })}
                    />
                  </div>
                )}
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`ch-${s.id}`}>Slack channel</Label>
                  <select
                    id={`ch-${s.id}`}
                    className={selectClass}
                    value={s.channel_id ?? ""}
                    onChange={(e) => {
                      const c = slack.channels.find((x) => x.id === e.target.value);
                      patch(s.id, { channel_id: c?.id ?? null, channel_name: c?.name ?? null });
                    }}
                  >
                    <option value="">{usual ? `Store channel${usualName ? ` (#${usualName})` : " (bot not in it yet)"}` : "No channel: does not post"}</option>
                    {missing && <option value={s.channel_id!}>#{s.channel_name} (bot not in it)</option>}
                    {slack.channels.map((c) => (
                      <option key={c.id} value={c.id}>
                        #{c.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {s.mode === "after_due" && (
                <p className="text-xs text-muted-foreground">
                  Today&apos;s last task is due {clock(last.at)}
                  {last.title ? `: ${last.title}` : ""}. A later task moves the post.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" className="min-h-11" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
                  {open === s.id ? "Hide" : "Edit"} due times ({mine.length})
                </Button>
                <Button type="button" variant="outline" className="min-h-11" disabled={isPending} onClick={() => void show(s, false)}>
                  Preview
                </Button>
                <Button type="button" variant="secondary" className="min-h-11" disabled={isPending} onClick={() => void show(s, true)}>
                  Send test to drafts
                </Button>
              </div>
              {open === s.id && (
                <ul className="divide-y rounded-md border">
                  {mine.map((t) => (
                    <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                      <span className="min-w-0">{t.title}{!t.today && <span className="text-muted-foreground"> · not today</span>}</span>
                      <Input
                        type="time"
                        aria-label={`Due time: ${t.title}`}
                        className="min-h-11 w-32 shrink-0"
                        value={t.due ?? s.due}
                        onChange={(e) => setDue(t.id, e.target.value === s.due ? "" : e.target.value)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        );
      })}

      <div className="flex flex-wrap items-end gap-2">
        <Button type="button" className="min-h-11" disabled={isPending || !dirty} onClick={() => void save()}>
          Save
        </Button>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="duty-day" className="text-xs text-muted-foreground">
            Preview and test with the tasks of
          </Label>
          <Input id="duty-day" type="date" max={todayIso} className="min-h-11 w-40" value={day} onChange={(e) => setDay(e.target.value)} />
        </div>
      </div>
      <p className="-mt-2 text-xs text-muted-foreground">
        Checked every 10 minutes. Nothing posts on a day nobody opened the list. Tests go to #{DRAFTS_CHANNEL}, never to the crew.
        To add a channel here, invite the Palmetto bot to it in Slack.
      </p>
      {(stage || error) && <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}>{error ?? stage}</p>}

      {preview && (
        <Card data-testid="duty-preview">
          <CardHeader>
            <CardTitle className="text-base">Preview · {preview.label}</CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="whitespace-pre-wrap rounded-md bg-muted/50 p-3 font-sans text-sm">{preview.text}</pre>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Sent history</CardTitle>
        </CardHeader>
        <CardContent>
          {data.sent.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing sent yet.</p>
          ) : (
            <ul className="flex flex-col gap-1 text-sm">
              {data.sent.map((p) => (
                <li key={`${p.shift}${p.at}`}>
                  {formatDateTime(p.at)} · {data.shifts.find((s) => s.id === p.shift)?.label ?? p.shift}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
