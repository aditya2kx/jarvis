"use client";

import { useState, type FormEvent } from "react";
import { ExternalLink, Star } from "lucide-react";
import { saveReviewNoteAction } from "@/app/reputation/actions";
import { BarChartCard } from "@/components/charts/BarChartCard";
import { LocalMultiSelect } from "@/components/filters/LocalMultiSelect";
import { StatGrid } from "@/components/kpi/StatGrid";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import type { DateWindow, Grain } from "@/lib/filters/range";
import { buckets, GRAIN_TITLE, hasText, isLow, mentions, STARS, starsOf, themes, within, type Reputation, type Review } from "@/lib/reputation/data";
import type { LocalMultiSelection } from "@/lib/tables/localMultiFilter";
import { cn } from "@/lib/utils";
import { day, n } from "./parts";
import { FIRST, Heading, Quiet } from "./shared";

function Stars({ v }: { v: number | null }) {
  return (
    <span role="img" className="inline-flex" aria-label={v == null ? "No stars" : `${v} of 5 stars`}>
      {[1, 2, 3, 4, 5].map((i) => <Star key={i} aria-hidden className={cn("size-3.5", i <= (v ?? 0) ? "fill-amber-400 text-amber-400" : "text-muted-foreground/40")} />)}
    </span>
  );
}

/** Long enough to be cut at four lines on a phone. */
const LONG = 180;

/** A long comment opens where it is, so the next section stays a short scroll away. */
function Comment({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG || text.split("\n").length > 4;
  if (!text) return <p className="text-sm text-muted-foreground">No comment</p>;
  return (
    <div className="text-sm">
      <p className={cn("whitespace-pre-wrap break-words", long && !open && "line-clamp-4")}>{text}</p>
      {long ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="min-h-9 rounded-md font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11">{open ? "Show less" : "Read all"}</button> : null}
    </div>
  );
}

/** One line under a low review: what the store will change because of it. */
function Note({ review }: { review: Review }) {
  const saved = review.note?.text ?? "";
  const [text, setText] = useState<string | null>(null);
  const { isPending, run } = useConsoleAction();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (text !== null && (await run(() => saveReviewNoteAction(review.id, text.trim()))).ok) setText(null);
  };
  if (text === null) {
    return saved ? (
      <div className="flex items-start justify-between gap-2 rounded-lg bg-muted/60 px-3 py-2 text-sm">
        <span className="min-w-0 break-words"><span className="font-medium">What we&apos;ll change: </span>{saved}</span>
        <Button variant="ghost" size="sm" className="shrink-0 max-md:min-h-11" onClick={() => setText(saved)}>Edit</Button>
      </div>
    ) : (
      <Button variant="outline" size="sm" className="w-fit max-md:min-h-11" onClick={() => setText("")}>Note what we&apos;ll change</Button>
    );
  }
  return (
    <form onSubmit={save} className="flex flex-wrap gap-2">
      <Input autoFocus aria-label="What we'll change" placeholder="What will we change?" maxLength={500} value={text} disabled={isPending} onChange={(e) => setText(e.target.value)} className="min-h-11 min-w-48 flex-1 md:min-h-9" />
      <Button type="submit" disabled={isPending || text.trim() === saved} className="min-h-11 md:min-h-9">Save</Button>
      <Button type="button" variant="ghost" disabled={isPending} className="min-h-11 md:min-h-9" onClick={() => setText(null)}>Cancel</Button>
    </form>
  );
}

export function ReviewsSection({ data, win, grain, today }: { data: Reputation; win: DateWindow; grain: Grain; today: string }) {
  const [stars, setStars] = useState<LocalMultiSelection>(null);
  const [text, setText] = useState("");
  const [theme, setTheme] = useState<string | null>(null);
  const [limit, setLimit] = useState(FIRST);
  const mine = data.reviews.filter((r) => within(win, r.day));
  const low = mine.filter(isLow);
  const about = themes(mine);
  const picked = about.find((t) => t.id === theme);
  const list = mine.filter((r) => (!stars || stars.includes(starsOf(r))) && (!picked || mentions(r, picked.id)) && hasText(r, text));
  const narrowed = Boolean(stars || picked || text.trim());
  /** Topics are counted on low reviews, so picking one sets the stars to match, where they can be seen and changed. */
  const pick = (id: string | null) => { setTheme(id); setStars(id ? STARS.slice(2) : null); setLimit(FIRST); };
  return (
    <>
      <StatGrid stats={[
        { label: "Rating on Google", value: data.rating == null ? "—" : `${data.rating.toFixed(1)} ★` },
        { label: "Reviews in total", value: data.total == null ? "—" : n(data.total) },
        { label: "New in this period", value: n(mine.length) },
        { label: "Of these, 3 stars or fewer", value: n(low.length) },
      ]} />
      {mine.length ? (
        <>
          <BarChartCard title={`New reviews ${GRAIN_TITLE[grain]}`} xKey="date" stacked barTotals valueFormat="number"
            data={buckets(win, grain, today, mine, (rows) => ({ five: rows.filter((r) => r.rating === 5).length, four: rows.filter((r) => r.rating === 4).length, low: rows.filter(isLow).length }))}
            series={[{ key: "five", label: "5 stars", color: "#f59e0b" }, { key: "four", label: "4 stars", color: "#0ea5e9" }, { key: "low", label: "3 or fewer", color: "#64748b" }]} />
          {about.length ? (
            <div className="flex flex-col gap-2">
              <Heading note="Tap one to read those reviews.">What low reviews are about</Heading>
              <div role="group" aria-label="What low reviews are about" className="flex flex-wrap gap-2">
                {about.map((t) => (
                  <Button key={t.id} variant={theme === t.id ? "default" : "outline"} size="sm" aria-pressed={theme === t.id} className="max-md:min-h-11" onClick={() => pick(theme === t.id ? null : t.id)}>
                    {t.label} <span className="tabular-nums opacity-70">{t.count}</span>
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
          <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
            <h3 className="text-sm font-semibold">
              {picked ? `Reviews about: ${picked.label.toLowerCase()}` : "Reviews"}
              {narrowed ? <span role="status" className="ml-2 font-normal tabular-nums text-muted-foreground">{n(list.length)} of {n(mine.length)}</span> : null}
            </h3>
            <div className="flex items-center gap-3">
              <Input type="search" aria-label="Search reviews" placeholder="Search reviews" value={text} onChange={(e) => { setText(e.target.value); setLimit(FIRST); }} className="min-h-11 min-w-0 flex-1 md:min-h-9 md:w-56" />
              <LocalMultiSelect label="Stars" selected={stars} options={STARS} onChange={(v) => { setStars(v); setLimit(FIRST); }} />
            </div>
          </div>
          {list.length ? (
            <Card className="py-0">
              <CardContent className="divide-y divide-border px-4">
                {list.slice(0, limit).map((r) => (
                  <article key={r.id} className="flex flex-col gap-2 py-3">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                      <Stars v={r.rating} />
                      <span className="font-medium">{r.reviewer}</span>
                      <span className="text-muted-foreground">{day(r.day)}</span>
                      {r.url ? <a href={r.url} target="_blank" rel="noreferrer" className="ml-auto inline-flex min-h-9 items-center gap-1 text-primary hover:underline max-md:min-h-11">Google <ExternalLink aria-hidden className="size-3.5" /></a> : null}
                    </div>
                    <Comment text={r.comment} />
                    {isLow(r) ? <Note review={r} /> : null}
                  </article>
                ))}
              </CardContent>
            </Card>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Quiet>No reviews match in this period.</Quiet>
              <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={() => { pick(null); setText(""); }}>Show all</Button>
            </div>
          )}
          {list.length > limit ? <Button variant="outline" className="min-h-11 self-center md:min-h-9" onClick={() => setLimit(limit + 20)}>Show more ({list.length - limit})</Button> : null}
        </>
      ) : <Quiet>No new reviews in this period. Pick a longer one to see earlier ones.</Quiet>}
    </>
  );
}
