"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { schedulePushStatusAction, sendPublishMessageAction, type ScheduleWriteRun } from "@/app/labor/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import {
  MAX_CHANGES,
  paidHoursOfChanges,
  SHIFT_LABEL,
  shiftsInChange,
  timeText,
  type ShiftChange,
} from "@/lib/labor/adp-changes";
import type { MealRule } from "@/lib/labor/shift-draft";
import { cn } from "@/lib/utils";

const POLL_MS = 5000;
const GRACE_MS = 90 * 1000;
const graceDeadline = () => Date.now() + GRACE_MS;

function dayLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** "Oct 12–18", or "Oct 26 – Nov 1" across a month boundary. */
export function weekRangeLabel(weekStart: string): string {
  const [y, m, d] = weekStart.split("-").map(Number);
  const start = new Date(y!, m! - 1, d!);
  const end = new Date(y!, m! - 1, d! + 6);
  const month = (x: Date) => x.toLocaleDateString("en-US", { month: "short" });
  return start.getMonth() === end.getMonth()
    ? `${month(start)} ${start.getDate()}–${end.getDate()}`
    : `${month(start)} ${start.getDate()} – ${month(end)} ${end.getDate()}`;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const listLabel = (weeks: string[]) =>
  weeks.length > 1
    ? `${weeks.slice(0, -1).map(weekRangeLabel).join(", ")} and ${weekRangeLabel(weeks.at(-1)!)}`
    : weeks.map(weekRangeLabel).join("");

function ChangeList({ changes, meal }: { changes: ShiftChange[]; meal?: MealRule }) {
  const byDay = new Map<string, ShiftChange[]>();
  for (const c of changes) byDay.set(c.date, [...(byDay.get(c.date) ?? []), c]);
  return (
    <div className="flex flex-col gap-3 px-4">
      {[...byDay].map(([date, list]) => (
        <div key={date} className="flex flex-col gap-1">
          <p className="flex justify-between text-xs font-medium text-muted-foreground">
            <span>{dayLabel(date)}</span>
            <span className="tabular-nums">
              {plural(list.reduce((n, c) => n + shiftsInChange(c), 0), "shift")} ·{" "}
              {paidHoursOfChanges(list, meal).toFixed(1)}h
            </span>
          </p>
          <ul className="flex flex-col divide-y rounded-md border">
            {list.map((c, i) => (
              <li
                key={`${c.kind}-${"employee" in c ? c.employee : "open"}-${c.startMin}-${c.endMin}-${i}`}
                className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm"
              >
                <span className="tabular-nums">
                  {timeText(c)}
                  {c.kind === "shift-edit" || c.kind === "open-edit" ? (
                    <span className="text-muted-foreground"> → {timeText(c.to)}</span>
                  ) : null}
                </span>
                <span className="flex min-w-0 items-center gap-2">
                  {c.kind === "open-add" || c.kind === "open-delete" || c.kind === "open-edit" ? (
                    <Badge variant="outline" className={cn("font-normal", c.kind === "open-delete" && "line-through")}>
                      {c.kind === "open-add" && c.count > 1 ? `${c.count} open shifts` : "Open shift"}
                    </Badge>
                  ) : (
                    <span className={cn("truncate font-medium", c.kind === "shift-delete" && "text-muted-foreground line-through")}>
                      {c.kind === "open-assign" ? "Open shift" : "employee" in c ? c.employee : ""}
                      {c.kind === "shift-reassign" || c.kind === "open-assign" ? (
                        <span className="font-normal text-muted-foreground"> → </span>
                      ) : null}
                      {c.kind === "shift-reassign" ? c.toEmployee : c.kind === "open-assign" ? c.employee : null}
                      {c.kind === "shift-to-open" ? <span className="font-normal text-muted-foreground"> → Open shift</span> : null}
                    </span>
                  )}
                  {c.kind === "shift-edit" || c.kind === "open-edit" || c.kind === "shift-reassign" || c.kind === "shift-to-open" || c.kind === "open-assign" ? (
                    <Badge variant="outline" className="font-normal">
                      {SHIFT_LABEL[c.kind]}
                    </Badge>
                  ) : null}
                  {c.kind === "shift-publish" ? (
                    <Badge variant="secondary" className="font-normal">
                      ADP draft
                    </Badge>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** One bordered, ≥44px row per week; a row with nothing to pick is shown but can't be checked. */
function WeekPicker({
  weeks,
  picked,
  onToggle,
  detail,
}: {
  weeks: string[];
  picked: Set<string>;
  onToggle: (week: string, on: boolean) => void;
  detail: (week: string) => { text: string; disabled?: boolean };
}) {
  return (
    <fieldset className="flex flex-col gap-1.5 px-4">
      <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Weeks</legend>
      {weeks.map((w) => {
        const { text, disabled } = detail(w);
        return (
          <label
            key={w}
            data-testid={`week-${w}`}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50 has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-60"
          >
            <Checkbox
              checked={picked.has(w) && !disabled}
              disabled={disabled}
              onCheckedChange={(on) => onToggle(w, on === true)}
              aria-label={`Week of ${weekRangeLabel(w)}`}
            />
            <span className="font-medium">{weekRangeLabel(w)}</span>
            <span className="ml-auto text-xs text-muted-foreground tabular-nums">{text}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

/**
 * `published`: how many of `changes` delete shifts staff can already see. `inChanges`: ADP shifts
 * whose delete is already in the tray (e.g. one a past Apply couldn't make) — still in ADP.
 */
export type ClearWeek = SuggestedWeek & { published: number; inChanges?: number };

/** One upcoming week re-planned under the current rules: the ADP changes that get there. */
export type UpdateWeek = SuggestedWeek & {
  /** How many of `changes` move or remove a shift staff can already see. */
  published: number;
  /** Paid hours the week gains (or, negative, loses). */
  hoursDelta: number;
};

export type SuggestedWeek = {
  weekStart: string;
  /** Suggested shifts ADP doesn't have yet, and ADP drafts to publish — minus what's already in the tray. */
  changes: ShiftChange[];
};

/**
 * The suggested weeks (Issue #337) go to ADP through the one "Changes to ADP" tray (Issue #434):
 * this card only adds their shifts to the tray, and sends one schedule message for the weeks picked.
 */
export function AdpScheduleFinalize({
  weekStart,
  weeks,
  onStage,
  clearWeeks = [],
  onClear,
  planUpdates,
  onUpdate,
  enabled,
  meal,
}: {
  /** The week of the selected day; the card's status line is about it. */
  weekStart: string;
  /** Every upcoming week with a suggested schedule, ascending (includes `weekStart`). */
  weeks: SuggestedWeek[];
  onStage: (changes: ShiftChange[]) => void;
  /** Per upcoming week, the deletes that would clear its ADP shifts (published, drafts, open) from tomorrow on. */
  clearWeeks?: ClearWeek[];
  onClear?: (changes: ShiftChange[]) => void;
  /** Re-plans every upcoming week under the current rules (slow: called when the Update sheet opens). */
  planUpdates?: () => UpdateWeek[];
  onUpdate?: (changes: ShiftChange[]) => void;
  /** CONSOLE_ADP_SCHEDULE_WRITE: gates the schedule message (the tray gates Apply itself). */
  enabled: boolean;
  /** Staffing meal rule — hour totals match the chart / weekly goal (paid, not wall-clock). */
  meal?: MealRule;
}) {
  const [running, setRunning] = useState<ScheduleWriteRun | null>(null);
  // Right after a click the Cloud Run execution may not be listed yet; keep polling meanwhile.
  const [graceUntil, setGraceUntil] = useState(0);
  const [sentTo, setSentTo] = useState<"dm" | "channel" | null>(null);
  const [sheet, setSheet] = useState<"add" | "message" | "update" | null>(null);
  const [mode, setMode] = useState<"replan" | "clear">("replan");
  // Updating moves or deletes shifts, so no week starts ticked.
  const [clearPicked, setClearPicked] = useState<Set<string>>(() => new Set());
  const updates = useMemo(() => (sheet === "update" && planUpdates ? planUpdates() : []), [sheet, planUpdates]);
  // One week selection for both sheets: the weeks just added are the weeks to announce.
  const [picked, setPicked] = useState<Set<string>>(() => new Set([weekStart]));
  const [pickedFor, setPickedFor] = useState(weekStart);
  if (pickedFor !== weekStart) {
    setPickedFor(weekStart);
    if (picked.size <= 1) setPicked(new Set([weekStart]));
  }
  const { isPending, run } = useConsoleAction();

  const refresh = useCallback(async () => {
    // A refused or failed status read (network, read-only preview) must not throw.
    const ack = await schedulePushStatusAction().catch(() => null);
    if (ack?.ok && ack.data) setRunning(ack.data.running);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const polling = running != null || graceUntil > 0;
  useEffect(() => {
    if (!polling) return;
    const id = setInterval(() => {
      if (graceUntil && Date.now() > graceUntil) setGraceUntil(0);
      void refresh();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [polling, graceUntil, refresh]);

  const messaging = running?.mode === "dm" || (graceUntil > 0 && sentTo != null);
  const toChannel = running?.mode === "dm" ? running.to === "channel" : sentTo === "channel";

  const byWeek = new Map(weeks.map((w) => [w.weekStart, w.changes]));
  const allWeeks = weeks.map((w) => w.weekStart);
  const changes = byWeek.get(weekStart) ?? [];
  const otherWeeksWithChanges = weeks.filter((w) => w.weekStart !== weekStart && w.changes.length).length;
  const addable = allWeeks.filter((w) => byWeek.get(w)?.length);
  const addWeeks = addable.filter((w) => picked.has(w));
  const addChanges = addWeeks.flatMap((w) => byWeek.get(w) ?? []);
  const messageWeeks = allWeeks.filter((w) => picked.has(w));

  const clearBy = new Map(clearWeeks.map((w) => [w.weekStart, w.changes]));
  const clearable = clearWeeks.filter((w) => w.changes.length).map((w) => w.weekStart);
  const clearChanges = clearWeeks.filter((w) => clearPicked.has(w.weekStart)).flatMap((w) => w.changes);
  const clearCount = clearChanges.reduce((n, c) => n + shiftsInChange(c), 0);
  const clearPublished = clearWeeks.filter((w) => clearPicked.has(w.weekStart)).reduce((n, w) => n + w.published, 0);
  const publishedBy = new Map(clearWeeks.map((w) => [w.weekStart, w.published]));
  const inChangesBy = new Map(clearWeeks.map((w) => [w.weekStart, w.inChanges ?? 0]));
  const updateBy = new Map(updates.map((w) => [w.weekStart, w]));
  const updateWeeks = updates.filter((w) => clearPicked.has(w.weekStart));
  const updateChanges = updateWeeks.flatMap((w) => w.changes);
  const updatePublished = updateWeeks.reduce((n, w) => n + w.published, 0);
  const replanning = mode === "replan" && planUpdates != null;
  const tooMany = (replanning ? updateChanges : clearChanges).length > MAX_CHANGES;
  const toggleClear = (week: string, on: boolean) =>
    setClearPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(week);
      else next.delete(week);
      return next;
    });

  const toggle = (week: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(week);
      else next.delete(week);
      return next;
    });

  const openAdd = () => {
    // Nothing picked can be added (e.g. this week is all in ADP): start from the first week that has suggestions.
    if (!addable.some((w) => picked.has(w)) && addable.length) setPicked(new Set([addable[0]!]));
    setSheet("add");
  };

  const sendMessage = async (to: "dm" | "channel") => {
    const ack = await run(() => sendPublishMessageAction(messageWeeks, to), {
      saving: "Starting…",
      queued:
        to === "channel"
          ? "Posting to Shift Coverage in the background."
          : "Sending your draft to #palmetto-app-drafts in the background.",
    });
    if (ack.ok) {
      setSheet(null);
      setSentTo(to);
      setGraceUntil(graceDeadline());
    }
  };

  const range = weekRangeLabel(weekStart);
  const adds = changes.filter((c) => c.kind !== "shift-publish");
  const publishes = changes.filter((c) => c.kind === "shift-publish");
  const addCount = adds.reduce((n, c) => n + shiftsInChange(c), 0);
  const openCount = adds.reduce((n, c) => n + (c.kind === "open-add" ? c.count : 0), 0);
  const lineCount = changes.length;

  const sheetAdds = addChanges.filter((c) => c.kind !== "shift-publish");
  const sheetAddCount = sheetAdds.reduce((n, c) => n + shiftsInChange(c), 0);
  const sheetPublishes = addChanges.length - sheetAdds.length;

  return (
    <div
      data-testid="adp-finalize"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2.5"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h4 className="text-sm font-medium text-foreground">Suggested schedule for {range}</h4>
        <p data-testid="adp-finalize-status" className="text-xs text-muted-foreground">
          {[
            lineCount
              ? [
                  addCount
                    ? `${plural(addCount, "suggested shift")} (${paidHoursOfChanges(adds, meal).toFixed(1)}h${openCount ? `, ${openCount} open` : ""}) ${addCount === 1 ? "isn't" : "aren't"} in ADP yet.`
                    : "",
                  publishes.length === 1
                    ? "1 shift in ADP is still a draft staff can't see."
                    : publishes.length
                      ? `${publishes.length} shifts in ADP are still drafts staff can't see.`
                      : "",
                  "Add them to your changes, then Apply to ADP.",
                ]
                  .filter(Boolean)
                  .join(" ")
              : "Everything suggested for this week is in ADP or in your changes.",
            otherWeeksWithChanges
              ? `${plural(otherWeeksWithChanges, "other week")} ${otherWeeksWithChanges === 1 ? "has" : "have"} suggestions too.`
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
        </p>
        {messaging ? (
          <p className="text-xs text-muted-foreground">
            {toChannel
              ? "Re-reading open shifts from ADP, then posting to Shift Coverage (about 3 min)."
              : "Re-reading open shifts from ADP, then sending your draft to #palmetto-app-drafts (about 3 min)."}{" "}
            Safe to leave or reload this page.
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={addable.length === 0} onClick={openAdd}>
          Review &amp; add to changes
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!enabled || messaging || isPending}
          title={enabled ? "A draft for you, or a post to Shift Coverage" : "ADP schedule writes are off (CONSOLE_ADP_SCHEDULE_WRITE)"}
          onClick={() => setSheet("message")}
        >
          {messaging ? (toChannel ? "Posting to Shift Coverage…" : "Sending schedule message…") : "Send schedule message"}
        </Button>
        {onClear || planUpdates ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={planUpdates ? clearWeeks.length === 0 : clearable.length === 0 && !clearWeeks.some((w) => w.inChanges)}
            title="Re-plan the weeks you pick with the current rules, or clear them, changing only what's needed in ADP"
            onClick={() => {
              setClearPicked(new Set());
              setMode(planUpdates ? "replan" : "clear");
              setSheet("update");
            }}
          >
            Update weeks
          </Button>
        ) : null}
      </div>

      <Sheet open={sheet != null} onOpenChange={(o) => !o && setSheet(null)}>
        <SheetContent className="w-full max-w-md overflow-y-auto">
          {sheet === "add" ? (
            <>
              <SheetHeader>
                <SheetTitle>Suggested shifts</SheetTitle>
                <SheetDescription>
                  {addChanges.length
                    ? `To add: ${[
                        sheetAddCount
                          ? `${plural(sheetAddCount, "new shift")} (${paidHoursOfChanges(sheetAdds, meal).toFixed(1)}h)`
                          : "",
                        sheetPublishes ? `${plural(sheetPublishes, "ADP draft")} to publish` : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}. `
                    : "Pick the weeks to add. "}
                  Nothing changes in ADP until you press Apply to ADP; then each shift goes live and staff
                  see it. You can undo any line before that.
                </SheetDescription>
              </SheetHeader>
              <WeekPicker
                weeks={allWeeks}
                picked={picked}
                onToggle={toggle}
                detail={(w) => {
                  const list = byWeek.get(w) ?? [];
                  const n = list.reduce((a, c) => a + shiftsInChange(c), 0);
                  return list.length
                    ? { text: `${plural(n, "shift")} · ${paidHoursOfChanges(list, meal).toFixed(1)}h` }
                    : { text: "In ADP or your changes", disabled: true };
                }}
              />
              <ChangeList changes={addChanges} meal={meal} />
              <SheetFooter>
                <Button
                  disabled={addChanges.length === 0}
                  onClick={() => {
                    onStage(addChanges);
                    setPicked(new Set(addWeeks));
                    setSheet(null);
                  }}
                >
                  Add {plural(addChanges.length, "line")} to changes
                  {addWeeks.length > 1 ? ` · ${addWeeks.length} weeks` : ""}
                </Button>
                <SheetClose render={<Button variant="outline">Cancel</Button>} />
              </SheetFooter>
            </>
          ) : sheet === "update" ? (
            <>
              <SheetHeader>
                <SheetTitle>Update weeks in ADP</SheetTitle>
                <SheetDescription>
                  {replanning
                    ? "Re-plans the weeks you pick with the current scheduling rules, from tomorrow on, and lists only what ADP needs: new times, swaps, adds and removals. Shifts that already fit stay as they are."
                    : "Removes every shift ADP has in the weeks you pick, from tomorrow on: published, drafts and open shifts. After Apply the suggestions for those weeks start fresh, and you add them with Review & add."}{" "}
                  Nothing changes in ADP until you press Apply to ADP.
                </SheetDescription>
              </SheetHeader>
              {planUpdates && onClear ? (
                <div role="radiogroup" aria-label="How to update" className="mx-4 grid grid-cols-2 gap-1 rounded-lg border p-1">
                  {(
                    [
                      ["replan", "Re-plan"],
                      ["clear", "Clear everything"],
                    ] as const
                  ).map(([m, text]) => (
                    <Button
                      key={m}
                      role="radio"
                      aria-checked={mode === m}
                      size="sm"
                      variant={mode === m ? "secondary" : "ghost"}
                      className="min-h-11 sm:min-h-8"
                      onClick={() => setMode(m)}
                    >
                      {text}
                    </Button>
                  ))}
                </div>
              ) : null}
              {replanning ? (
                <>
                  <WeekPicker
                    weeks={updates.map((w) => w.weekStart)}
                    picked={clearPicked}
                    onToggle={toggleClear}
                    detail={(w) => {
                      const u = updateBy.get(w);
                      if (!u?.changes.length) return { text: "Already fits the rules", disabled: true };
                      const d = Math.round(u.hoursDelta * 10) / 10;
                      return {
                        text: [
                          plural(u.changes.length, "change"),
                          d ? `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}h` : "same hours",
                          u.published ? `${u.published} published` : "",
                        ]
                          .filter(Boolean)
                          .join(" · "),
                      };
                    }}
                  />
                  {tooMany ? (
                    <p className="px-4 text-xs text-destructive">
                      One Apply takes at most {MAX_CHANGES} changes — pick fewer weeks, Apply, then update the rest.
                    </p>
                  ) : null}
                  {updatePublished ? (
                    <p className="px-4 text-xs text-muted-foreground" data-testid="update-published">
                      {plural(updatePublished, "published shift")} change{updatePublished === 1 ? "s" : ""} — staff see the
                      new schedule when you Apply.
                    </p>
                  ) : null}
                  <ChangeList changes={updateChanges} meal={meal} />
                  <SheetFooter>
                    <Button
                      disabled={updateChanges.length === 0 || tooMany}
                      onClick={() => {
                        onUpdate!(updateChanges);
                        setSheet(null);
                      }}
                    >
                      {updateChanges.length
                        ? `Add ${plural(updateChanges.length, "change")} to changes${updateWeeks.length > 1 ? ` · ${updateWeeks.length} weeks` : ""}`
                        : "Pick weeks to update"}
                    </Button>
                    <SheetClose render={<Button variant="outline">Cancel</Button>} />
                  </SheetFooter>
                </>
              ) : (
                <>
                  <WeekPicker
                    weeks={clearWeeks.map((w) => w.weekStart)}
                    picked={clearPicked}
                    onToggle={toggleClear}
                    detail={(w) => {
                      const list = clearBy.get(w) ?? [];
                      const n = list.reduce((a, c) => a + shiftsInChange(c), 0);
                      const published = publishedBy.get(w) ?? 0;
                      const staged = inChangesBy.get(w) ?? 0;
                      const stagedText = `${staged} already in your changes`;
                      if (list.length) {
                        return {
                          text: [
                            `${plural(n, "shift")} · ${paidHoursOfChanges(list, meal).toFixed(1)}h`,
                            published ? `${published} published` : "",
                            staged ? stagedText : "",
                          ]
                            .filter(Boolean)
                            .join(" · "),
                        };
                      }
                      return staged
                        ? { text: `${plural(staged, "shift")} in your changes — Apply to remove`, disabled: true }
                        : { text: "Nothing in ADP to clear", disabled: true };
                    }}
                  />
                  {tooMany ? (
                    <p className="px-4 text-xs text-destructive">
                      One Apply takes at most {MAX_CHANGES} changes — pick fewer weeks, Apply, then clear the rest.
                    </p>
                  ) : null}
                  {clearPublished ? (
                    <p className="px-4 text-xs text-destructive" data-testid="clear-published">
                      {plural(clearPublished, "published shift")} — staff see {clearPublished === 1 ? "it" : "them"} leave
                      their schedule when you Apply.
                    </p>
                  ) : null}
                  {clearChanges.length ? (
                    <p className="px-4 text-xs text-muted-foreground">
                      These come back as suggestions after Apply, so Review &amp; add can re-plan them.
                    </p>
                  ) : null}
                  <ChangeList changes={clearChanges} meal={meal} />
                  <SheetFooter>
                    <Button
                      variant="destructive"
                      disabled={clearChanges.length === 0 || tooMany}
                      onClick={() => {
                        onClear!(clearChanges);
                        setSheet(null);
                      }}
                    >
                      {clearChanges.length ? `Add ${plural(clearCount, "delete")} to changes` : "Pick weeks to clear"}
                    </Button>
                    <SheetClose render={<Button variant="outline">Cancel</Button>} />
                  </SheetFooter>
                </>
              )}
            </>
          ) : sheet === "message" ? (
            <>
              <SheetHeader>
                <SheetTitle>Send the schedule message</SheetTitle>
                <SheetDescription>
                  One note for the weeks you pick: how many open shifts are left, and one line tagging each
                  person with no unavailability marked in a picked week. It re-reads open shifts from ADP (about
                  3 min), then posts the note with real @mentions. Your draft goes to
                  the private drafts channel with a &quot;copy and post&quot; header; Shift Coverage starts at @everyone
                  and notifies the team. An Apply that adds or publishes shifts already sends you the draft.
                </SheetDescription>
              </SheetHeader>
              <WeekPicker weeks={allWeeks} picked={picked} onToggle={toggle} detail={() => ({ text: "" })} />
              <p className="px-4 text-xs text-muted-foreground">
                {messageWeeks.length ? `Covers ${listLabel(messageWeeks)}.` : "Pick at least one week."}
              </p>
              <SheetFooter>
                <Button onClick={() => void sendMessage("dm")} disabled={isPending || !messageWeeks.length}>
                  {isPending ? "Starting…" : "Send me a draft"}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => void sendMessage("channel")}
                  disabled={isPending || !messageWeeks.length}
                >
                  Post to Shift Coverage
                </Button>
                <SheetClose render={<Button variant="ghost">Cancel</Button>} />
              </SheetFooter>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
