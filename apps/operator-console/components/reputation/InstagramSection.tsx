"use client";

import { useMemo, useState, type FormEvent } from "react";
import { ExternalLink } from "lucide-react";
import type { ColumnDef, ColumnFiltersState } from "@tanstack/react-table";
import { addPostAction, setPostStoreAction, undoPostAction } from "@/app/reputation/actions";
import { BarChartCard } from "@/components/charts/BarChartCard";
import { StatGrid } from "@/components/kpi/StatGrid";
import { DataTable } from "@/components/tables/DataTable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { STORE_IDS, storeDisplayName, type StoreId } from "@/lib/config/stores";
import type { DateWindow, Grain } from "@/lib/filters/range";
import { buckets, collabLift, creators, FROM, GRAIN_TITLE, isFrom, KINDS, postTotals, within, type Creator, type From, type Post, type Reputation } from "@/lib/reputation/data";
import { day, n, Pills, Thumb } from "./parts";
import { FIRST, Heading, Quiet } from "./shared";

const typeOf = (p: Post) => KINDS.find((k) => k.key === p.type)!.one;

/** Every answer to "which store is it about": one of them, all of them, or neither. */
const ANSWERS: { value: string; label: string; stores: StoreId[] }[] = [
  ...STORE_IDS.map((s) => ({ value: s, label: storeDisplayName(s), stores: [s] })),
  { value: "both", label: "Both", stores: [...STORE_IDS] },
  { value: "neither", label: "Neither", stores: [] },
];
const answerOf = (stores: StoreId[]) => (stores.length > 1 ? "both" : stores[0] ?? "neither");

/** A post with the words its Type and Store columns show, which is what their filters list. */
type Row = Post & { kind: string; store: string };
const toRow = (p: Post): Row => ({ ...p, kind: typeOf(p), store: ANSWERS.find((a) => a.value === answerOf(p.stores))!.label });
const SEARCH = { label: "Search posts", text: (p: Row) => `${p.by} ${p.caption}` };

function AddPost({ busy, onAdd }: { busy: boolean; onAdd: (url: string) => Promise<boolean> }) {
  const [url, setUrl] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (url.trim() && (await onAdd(url.trim()))) setUrl("");
  };
  return (
    <form onSubmit={submit} className="flex w-full gap-2 md:max-w-md">
      <Input type="url" inputMode="url" aria-label="Instagram link of a missing post" placeholder="Missing one? Paste its Instagram link" value={url} disabled={busy} onChange={(e) => setUrl(e.target.value)} className="min-h-11 md:min-h-9" />
      <Button type="submit" disabled={busy || !url.trim()} className="min-h-11 md:min-h-9">Add</Button>
    </form>
  );
}

export function InstagramSection({ data, win, grain, today }: { data: Reputation; win: DateWindow; grain: Grain; today: string }) {
  const [from, setFrom] = useState<From>("creators");
  const [filters, setFilters] = useState<ColumnFiltersState>([]);
  const [added, setAdded] = useState<string | null>(null);
  const { isPending, stage, run } = useConsoleAction();

  const sure = useMemo(() => data.posts.filter((p) => !p.check), [data.posts]);
  const doubt = data.posts.filter((p) => p.check);
  const mine = sure.filter((p) => within(win, p.day) && isFrom(p, from));
  // What was just added shows whatever the filters are, and first, so whoever added it sees it land.
  const list = sure
    .filter((p) => p.id === added || (within(win, p.day) && isFrom(p, from)))
    .sort((a, b) => Number(b.id === added) - Number(a.id === added))
    .map(toRow);
  // Tapping names above fills the posts table's own Creator filter, so there is one list of picked creators.
  const picked = (filters.find((f) => f.id === "by")?.value as string[] | undefined) ?? [];
  const toggle = (by: string) => {
    const next = picked.includes(by) ? picked.filter((x) => x !== by) : [...picked, by];
    setFilters([...filters.filter((f) => f.id !== "by"), ...(next.length ? [{ id: "by", value: next }] : [])]);
  };
  const totals = postTotals(mine);
  const ranked = creators(mine);
  const lift = collabLift(sure);

  const setStore = (p: Post, value: string) => {
    const answer = ANSWERS.find((a) => a.value === value);
    if (!answer) return;
    void run(() => setPostStoreAction(p.id, answer.stores), { toastAction: { label: "Undo", onClick: () => void run(() => undoPostAction(p.id)) } });
  };
  const add = async (url: string) => {
    const ack = await run(() => addPostAction(url), { saving: "Reading the post from Instagram. This can take a minute." });
    if (ack.ok && ack.data) { setAdded(ack.data.id); setFilters([]); }
    return ack.ok;
  };

  const creatorColumns: ColumnDef<Creator>[] = [
    {
      accessorKey: "by", header: "Creator", meta: { width: 220, filterVariant: "multi" },
      cell: ({ row: { original: c } }) => (
        <button type="button" aria-pressed={picked.includes(c.by)} onClick={() => toggle(c.by)} className="min-h-9 max-w-full truncate rounded-md text-left font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring aria-pressed:underline max-md:min-h-11">
          @{c.by}
        </button>
      ),
    },
    { accessorKey: "views", header: "Views", meta: { format: { kind: "number" }, width: 110, filterVariant: "range" } },
    { accessorKey: "likes", header: "Likes", meta: { format: { kind: "number" }, width: 110, filterVariant: "range" } },
    { accessorKey: "posts", header: "Posts", meta: { format: { kind: "number" }, width: 100, filterVariant: "range" } },
  ];

  const columns: ColumnDef<Row>[] = [
    {
      accessorKey: "by", header: "Creator", meta: { width: 280, wrap: true, filterVariant: "multi" },
      cell: ({ row: { original: p } }) => {
        const body = (
          <>
            <Thumb post={p} label={typeOf(p)} className="size-11" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="truncate font-medium group-hover:underline">@{p.by}</span>
                {p.id === added ? <Badge variant="secondary">Added</Badge> : p.own ? <Badge variant="outline">Palmetto</Badge> : p.collab ? <Badge variant="outline">Collab</Badge> : null}
              </span>
              <span className="line-clamp-1 text-xs text-muted-foreground">{p.caption || "No caption"}</span>
            </span>
            {p.url ? <ExternalLink aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /> : null}
          </>
        );
        const look = "group flex w-full items-center gap-2.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring";
        return p.url ? <a href={p.url} target="_blank" rel="noreferrer" title="Open in Instagram" className={look}>{body}</a> : <span className={look}>{body}</span>;
      },
    },
    { accessorKey: "views", header: "Views", meta: { format: { kind: "number" }, width: 110, filterVariant: "range" } },
    { accessorKey: "likes", header: "Likes", meta: { format: { kind: "number" }, width: 110, filterVariant: "range" } },
    { accessorKey: "day", header: "Date", meta: { format: { kind: "date" }, width: 90, filterable: false } },
    { accessorKey: "kind", header: "Type", meta: { width: 110, filterVariant: "multi" } },
    {
      accessorKey: "store", header: "Store", enableSorting: false, meta: { width: 130, filterVariant: "multi" },
      cell: ({ row: { original: p } }) => (
        <Select value={answerOf(p.stores)} onValueChange={(v) => { if (v && v !== answerOf(p.stores)) setStore(p, String(v)); }} disabled={isPending}>
          <SelectTrigger aria-label={`Store for the post by ${p.by}`} title={p.set_by ? "Picked by a person" : `Picked automatically: ${p.why}`} className="min-h-9 w-28 max-md:min-h-11">
            <SelectValue>{p.store}</SelectValue>
          </SelectTrigger>
          <SelectContent>{ANSWERS.map((a) => <SelectItem key={a.value} value={a.value}>{a.label}</SelectItem>)}</SelectContent>
        </Select>
      ),
    },
  ];

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Pills label="Posts from" value={from} onChange={(v) => { setFrom(v); setFilters([]); }} options={FROM} />
        {from !== "creators" ? <span className="text-xs text-muted-foreground">Palmetto&apos;s own posts don&apos;t count toward the goals.</span> : null}
      </div>
      <StatGrid stats={[
        { label: "Posts and stories", value: n(totals.posts) },
        ...(from === "palmetto" ? [] : [{ label: "Creators and customers", value: n(totals.creators) }]),
        { label: "Views on these posts", value: n(totals.views) },
        { label: "Likes on these posts", value: n(totals.likes) },
      ]} />
      {doubt.map((p) => (
        <Card key={p.id}>
          <CardContent className="flex flex-col gap-3 md:flex-row md:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <Thumb post={p} label={typeOf(p)} className="size-14" />
              <div className="min-w-0 text-sm">
                <span className="font-medium">Which store is this?</span>
                <span className="block text-muted-foreground">
                  {p.url ? <a href={p.url} target="_blank" rel="noreferrer" className="text-primary hover:underline">@{p.by}</a> : `@${p.by}`}, {day(p.day)}. {p.check}.
                </span>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 md:flex">
              {ANSWERS.map((a) => <Button key={a.value} variant="outline" size="sm" disabled={isPending} className="max-md:min-h-11" onClick={() => setStore(p, a.value)}>{a.label}</Button>)}
            </div>
          </CardContent>
        </Card>
      ))}
      {mine.length ? (
        <BarChartCard title={`Posts ${GRAIN_TITLE[grain]}`} xKey="date" stacked barTotals valueFormat="number"
          data={buckets(win, grain, today, mine, (rows) => Object.fromEntries(KINDS.map((k) => [k.key, rows.filter((p) => p.type === k.key).length])))}
          series={KINDS.map((k) => ({ key: k.key, label: k.label }))} />
      ) : null}
      {ranked.length ? (
        <>
          <Heading note={lift && lift >= 1.2 ? `Tap names to see their posts below. Reels shared with Palmetto as a collab get about ${lift.toFixed(1)} times the views. Ask for it when you invite someone back.` : "Tap names to see their posts below."}>Who brings the most views</Heading>
          <DataTable columns={creatorColumns} data={ranked} firstRows={FIRST} enableColumnFilters noun="creators" getRowId={(c) => c.by} />
        </>
      ) : null}
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <div className="flex min-h-9 flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">{picked.length === 1 ? `Posts by @${picked[0]}` : picked.length ? `Posts by ${picked.length} creators` : "Posts"}</h3>
          {picked.length === 1 ? <Button variant="outline" size="sm" className="max-md:min-h-11" nativeButton={false} render={<a href={`https://www.instagram.com/${picked[0]}/`} target="_blank" rel="noreferrer" />}>Profile <ExternalLink aria-hidden className="size-3.5" /></Button> : null}
        </div>
        <AddPost busy={isPending} onAdd={add} />
      </div>
      {isPending && stage ? <p role="status" className="text-sm text-muted-foreground">{stage}</p> : null}
      {list.length ? <DataTable key={`${from} ${added}`} columns={columns} data={list} firstRows={FIRST} enableColumnFilters filters={filters} onFiltersChange={setFilters} noun="posts" search={SEARCH} phoneStart="cards" getRowId={(p) => p.id} /> : <Quiet>No posts in this period. Pick a longer one to see earlier ones.</Quiet>}
    </>
  );
}
