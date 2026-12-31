import type { StoreId } from "@/lib/config/stores";
import { enumerateBucketStarts, formatBucket, truncateToGrain, type DateWindow, type Grain } from "@/lib/filters/range";

/** What Store Tasks holds about one store's Google reviews and Instagram posts (`/internal/stores/<s>/reputation`). */
export type Kind = "reel" | "carousel" | "image" | "story";
export const KINDS: { key: Kind; label: string; one: string }[] = [
  { key: "reel", label: "Reels", one: "Reel" },
  { key: "carousel", label: "Carousels", one: "Carousel" },
  { key: "image", label: "Photos", one: "Photo" },
  { key: "story", label: "Stories", one: "Story" },
];

export interface Post {
  id: string; by: string; own: boolean; collab: boolean; type: Kind; day: string; caption: string; url: string;
  stores: StoreId[]; why: string; check: string | null; set_by: string | null; added_by: string | null;
  /** Null = Instagram doesn't show it. */
  likes: number | null; views: number | null; comments: number | null;
}
export interface Review {
  id: string; reviewer: string; rating: number | null; comment: string; url: string | null; day: string;
  note: { text: string; by: string; at: string } | null;
}
export interface Reputation {
  store: StoreId; name: string; posts: Post[]; reviews: Review[]; total: number | null; rating: number | null; read_at: string | null;
}

/** Whose posts: the goal is about creators, so ours are looked at apart. */
export type From = "creators" | "palmetto" | "all";
export const FROM: { value: From; label: string }[] = [
  { value: "creators", label: "Creators" },
  { value: "palmetto", label: "Palmetto" },
  { value: "all", label: "All" },
];
export const isFrom = (p: Post, from: From) => from === "all" || p.own === (from === "palmetto");

export const within = (win: DateWindow, day: string) => day >= win.start && day <= win.end;
const sum = (v: (number | null)[]) => v.reduce<number>((a, x) => a + (x ?? 0), 0);

export function postTotals(posts: Post[]) {
  return { posts: posts.length, creators: new Set(posts.filter((p) => !p.own).map((p) => p.by)).size, views: sum(posts.map((p) => p.views)), likes: sum(posts.map((p) => p.likes)) };
}

export interface Creator { by: string; posts: number; views: number; likes: number; best: Post }
/** Creators by the views their posts brought, likes deciding between equals. */
export function creators(posts: Post[]): Creator[] {
  const by = new Map<string, Post[]>();
  for (const p of posts) if (!p.own) by.set(p.by, [...(by.get(p.by) ?? []), p]);
  const reach = (p: Post) => (p.views ?? 0) + (p.likes ?? 0);
  return [...by].map(([name, ps]) => ({
    by: name, posts: ps.length, views: sum(ps.map((p) => p.views)), likes: sum(ps.map((p) => p.likes)),
    best: ps.reduce((a, b) => (reach(b) > reach(a) ? b : a)),
  })).sort((a, b) => b.views - a.views || b.likes - a.likes || a.by.localeCompare(b.by));
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
/** How many times the views a reel shared with Palmetto gets; null until there are enough of both to say. */
export function collabLift(posts: Post[]): number | null {
  const reels = posts.filter((p) => !p.own && p.type === "reel" && p.views != null);
  const [together, alone] = [reels.filter((p) => p.collab), reels.filter((p) => !p.collab)].map((g) => g.map((p) => p.views!));
  if (together.length < 5 || alone.length < 5 || !median(alone)) return null;
  return median(together) / median(alone);
}

/** The choices of the star filter, best first. */
export const STARS = ["5 stars", "4 stars", "3 stars", "2 stars", "1 star"];
export const starsOf = (r: Review) => (r.rating == null ? "" : STARS[5 - r.rating]);
/** Every word typed is somewhere in the review, its writer's name or our note on it. */
export const hasText = (r: Review, typed: string) => {
  const all = `${r.comment} ${r.reviewer} ${r.note?.text ?? ""}`.toLowerCase();
  return typed.toLowerCase().split(/\s+/).every((w) => all.includes(w));
};
export const isLow = (r: Review) => r.rating != null && r.rating <= 3;

const THEMES: { id: string; label: string; words: RegExp }[] = [
  { id: "welcome", label: "Welcome and staff", words: /friendl|greet|welcom|acknowledg|rude|attitude|ignor|staff|employee|service|unprofessional/i },
  { id: "wait", label: "Wait", words: /\bwait|slow|\blines?\b|took (forever|so long|too long)|\d+ ?min/i },
  { id: "food", label: "Food and portions", words: /portion|small|tast|fresh|frozen|melt|water|bland|bowl|smoothie|a[cç]a[ií]|topping|flavor/i },
  { id: "price", label: "Price", words: /pric|expensive|overcharg|worth|\$\d/i },
  { id: "order", label: "Wrong order", words: /wrong|missing|forgot|incorrect|mistake|refund/i },
  { id: "clean", label: "Cleanliness", words: /dirty|clean|messy|sticky|trash|smell|flies|\bbugs?\b/i },
];
/** What low reviews talk about, most mentioned first. A review can be about several things. */
export function themes(reviews: Review[]): { id: string; label: string; count: number }[] {
  const low = reviews.filter((r) => isLow(r) && r.comment);
  return THEMES.map((t) => ({ id: t.id, label: t.label, count: low.filter((r) => t.words.test(r.comment)).length }))
    .filter((t) => t.count).sort((a, b) => b.count - a.count);
}
export const mentions = (r: Review, theme: string) => THEMES.find((t) => t.id === theme)?.words.test(r.comment) ?? false;

/** One bar per bucket of the Period, empty ones included, up to today. */
export function buckets<T extends { day: string }>(win: DateWindow, grain: Grain, today: string, rows: T[], count: (rows: T[]) => Record<string, number>) {
  const by = new Map<string, T[]>();
  for (const r of rows) {
    const k = truncateToGrain(r.day, grain);
    by.set(k, [...(by.get(k) ?? []), r]);
  }
  return enumerateBucketStarts({ ...win, end: win.end > today ? today : win.end }, grain).map((b) => ({ date: formatBucket(b, grain), ...count(by.get(b) ?? []) }));
}
export const GRAIN_TITLE: Record<Grain, string> = { day: "by day", week: "by week", month: "by month", weekday: "by weekday", hour: "by hour", all: "in the period" };
