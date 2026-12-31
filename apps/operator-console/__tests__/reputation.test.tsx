// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), unstable_isUnrecognizedActionError: () => false }));
vi.mock("@/lib/actions/ActionToast", () => ({ useActionToast: () => ({ push: vi.fn() }) }));
vi.mock("@/components/charts/BarChartCard", () => ({ BarChartCard: ({ title }: { title: string }) => <div>{title}</div> }));
const act = vi.hoisted(() => ({ note: vi.fn(async () => ({ ok: true })), add: vi.fn(async () => ({ ok: true, data: { id: "OLD", already: false } })), store: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/app/reputation/actions", () => ({ saveReviewNoteAction: act.note, addPostAction: act.add, setPostStoreAction: act.store, undoPostAction: vi.fn() }));

import { InstagramSection } from "@/components/reputation/InstagramSection";
import { ReviewsSection } from "@/components/reputation/ReviewsSection";
import { buckets, collabLift, creators, themes, type Post, type Reputation, type Review } from "@/lib/reputation/data";
import type { DateWindow } from "@/lib/filters/range";

const post = (id: string, over: Partial<Post> = {}): Post => ({
  id, by: "ana", own: false, collab: false, type: "reel", day: "2026-12-05", caption: "", url: `https://ig.example/${id}`, stores: ["palmetto"],
  why: "Tagged Austin", check: null, set_by: null, added_by: null, likes: 1, views: 10, comments: 0, ...over,
});
const review = (id: string, over: Partial<Review> = {}): Review => ({ id, reviewer: `Guest ${id}`, rating: 5, comment: "Lovely", url: null, day: "2026-12-05", note: null, ...over });
const win = { start: "2026-12-01", end: "2026-12-31", label: "December", preset: "custom" } as unknown as DateWindow;
const props = { win, grain: "month" as const, today: "2026-12-30" };
const data = (over: Partial<Reputation>): Reputation => ({ store: "palmetto", name: "Austin", posts: [], reviews: [], total: 100, rating: 4.8, read_at: null, ...over });

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(cleanup);

describe("numbers", () => {
  it("ranks creators by views and leaves Palmetto out", () => {
    const got = creators([post("1"), post("2", { views: 50 }), post("3", { by: "bo", views: 55 }), post("4", { by: "palmettosuperfoods", own: true, views: 999 })]);
    expect(got.map((c) => [c.by, c.posts, c.views])).toEqual([["ana", 2, 60], ["bo", 1, 55]]);
  });
  it("compares collab reels only with enough of both", () => {
    const five = (collab: boolean, views: number) => Array.from({ length: 5 }, (_, i) => post(`${collab}${i}`, { collab, views }));
    expect(collabLift([...five(true, 300), ...five(false, 100)])).toBe(3);
    expect(collabLift(five(true, 300))).toBeNull();
  });
  it("counts low-review themes only", () => {
    expect(themes([review("1", { rating: 2, comment: "Rude staff and a long wait" }), review("2", { comment: "Friendly staff" })]).map((t) => [t.id, t.count])).toEqual([["welcome", 1], ["wait", 1]]);
  });
  it("draws no bar after today", () => {
    expect(buckets({ ...win, start: "2026-11-01", end: "2027-01-31" }, "month", "2026-12-30", [post("1")], (r) => ({ n: r.length })).map((b) => (b as unknown as { n: number }).n)).toEqual([0, 1]);
  });
});

describe("Instagram", () => {
  const posts = [post("A"), post("P", { by: "palmettosuperfoods", own: true, views: 5000 }), post("OLD", { by: "zed", day: "2026-06-01" })];
  const views = () => within(screen.getByTestId("stat-grid")).getByText("Views on these posts").parentElement!.textContent;

  it("starts with creators, and Palmetto's own posts are one tap away", () => {
    render(<InstagramSection data={data({ posts })} {...props} />);
    expect(views()).toContain("10");
    expect(screen.queryAllByText("@palmettosuperfoods")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Palmetto" }));
    expect(views()).toContain("5,000");
  });

  it("shows an added post first even when the Period leaves it out", async () => {
    render(<InstagramSection data={data({ posts })} {...props} />);
    expect(screen.queryByText("@zed")).toBeNull();
    fireEvent.change(screen.getByLabelText(/Instagram link/), { target: { value: "https://www.instagram.com/p/OLD/" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getAllByText("Added").length).toBeGreaterThan(0));
    expect(screen.getAllByText("@zed").length).toBeGreaterThan(0);
  });

  it("narrows creators by a views range, and posts by picked names, type and words", () => {
    const many = [post("A", { caption: "Acai morning" }), post("B", { by: "bo", views: 5000, caption: "Green bowl" }), post("C", { by: "cy", views: 900, type: "image" }), post("D", { by: "cy", views: null, type: "story" })];
    render(<InstagramSection data={data({ posts: many })} {...props} />);
    const [who, list] = screen.getAllByTestId("data-table").map((t) => within(t));
    fireEvent.click(who.getByRole("button", { name: "Filter Views" }));
    fireEvent.change(screen.getByLabelText("Views from"), { target: { value: "1,000" } });
    expect(who.getByText(/Showing 1 of 3 creators/)).toBeTruthy();
    expect(list.getByText(/Showing 4 of 4 posts/)).toBeTruthy();
    fireEvent.click(who.getByText("Clear filters"));
    fireEvent.click(who.getByRole("button", { name: "@bo" }));
    fireEvent.click(who.getByRole("button", { name: "@cy" }));
    expect(screen.getByText("Posts by 2 creators")).toBeTruthy();
    expect(list.getByText(/Showing 3 of 4 posts/)).toBeTruthy();
    fireEvent.change(list.getByLabelText("Search posts"), { target: { value: "bowl GREEN" } });
    expect(list.getByText(/Showing 1 of 4 posts/)).toBeTruthy();
    fireEvent.click(list.getByText("Clear filters"));
    expect(list.getByText(/Showing 4 of 4 posts/)).toBeTruthy();
    fireEvent.click(within(list.getByRole("table")).getByRole("button", { name: "Filter Type" }));
    fireEvent.click(screen.getByRole("option", { name: "Story" }));
    expect(list.getByText(/Showing 1 of 4 posts/)).toBeTruthy();
  });

  it("keeps a picked creator when the Period leaves their posts out, and clears back", () => {
    const d = data({ posts: [post("A"), post("B", { by: "bo", day: "2026-06-05" }), post("C", { day: "2026-06-06" })] });
    const { rerender } = render(<InstagramSection data={d} {...props} win={{ ...win, start: "2026-06-01" }} />);
    const list = () => within(screen.getAllByTestId("data-table")[1]);
    fireEvent.click(screen.getByRole("button", { name: "@bo" }));
    expect(list().getByText(/Showing 1 of 3 posts/)).toBeTruthy();
    rerender(<InstagramSection data={d} {...props} />);
    expect(list().getByText(/Showing 0 of 1 posts/)).toBeTruthy();
    fireEvent.click(list().getByText("Clear filters"));
    expect(list().getByText(/Showing 1 of 1 posts/)).toBeTruthy();
  });

  it("asks where an unclear post belongs", () => {
    render(<InstagramSection data={data({ posts: [post("Q", { check: "Two cities in the caption", stores: [] })] })} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Houston" }));
    expect(act.store).toHaveBeenCalledWith("Q", ["houston"]);
  });
});

describe("Reviews", () => {
  it("goes from a theme to its low reviews and saves what will change", async () => {
    render(<ReviewsSection data={data({ reviews: [review("1"), review("2", { rating: 1, comment: "No one greeted us" }), review("3", { rating: 2, comment: "Too expensive" })] })} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /Welcome and staff/ }));
    expect(screen.getByText("No one greeted us")).toBeTruthy();
    expect(screen.queryByText("Too expensive")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Note what we'll change" }));
    fireEvent.change(screen.getByLabelText("What we'll change"), { target: { value: "Greet at the door" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(act.note).toHaveBeenCalledWith("2", "Greet at the door"));
  });

  it("narrows by stars and words together, and shows all again", () => {
    render(<ReviewsSection data={data({ reviews: [review("1"), review("2", { rating: 4, comment: "Slow line, great bowl" }), review("3", { rating: 2, comment: "Slow and pricey" })] })} {...props} />);
    fireEvent.change(screen.getByLabelText("Search reviews"), { target: { value: "SLOW" } });
    expect(screen.getByText("2 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filter Stars" }));
    fireEvent.click(screen.getByRole("option", { name: "2 stars" }));
    expect(screen.queryByText("Slow and pricey")).toBeNull();
    expect(screen.getByText("Slow line, great bowl")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search reviews"), { target: { value: "pricey" } });
    fireEvent.click(screen.getByText("Show all"));
    expect(screen.getByText("Lovely")).toBeTruthy();
    expect(screen.getByText("Slow and pricey")).toBeTruthy();
  });
});
