import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GoalsPage } from "./Goals";
import { goalsApi, type GoalsView } from "./goalsData";
import type { Item } from "./goalRules";

const LONG = "The bowls are great. ".repeat(20).trim();
const reviews: Item[] = Array.from({ length: 8 }, (_, n) => ({
  id: `r${n}`, date: `2027-01-1${n}`, title: `5★ — “${n === 7 ? LONG : `Review ${n}`}”`, detail: "Jane D", source: "Google reviews", store: "austin", state: "counts",
  links: ["https://www.google.com/maps/reviews/x"],
}));
const view = {
  me: { id: "o", name: "Owner", owner: true }, version: 1, today: "2027-01-20", starts: "2027-01", owner: { id: "o", name: "Owner" },
  pay: { anchorEnd: "2026-05-17", days: 14, checkLagDays: 5 }, stores: [{ id: "austin", name: "Austin" }], people: [{ id: "m", name: "Maya Lee", store: "austin", role: "Manager" }],
  goals: [{
    id: "g", kind: "reviews", title: "Google reviews", stores: ["austin"], people: ["m"], cadence: "quarterly", bonus: 150, history: [],
    parts: [
      { id: "rating", label: "Rating", source: "Google reviews", measure: { kind: "floor", target: 4.8, unit: "★" } },
      { id: "count", label: "Total", source: "Google reviews", measure: { kind: "atLeast", target: 250, unit: "review" } },
    ],
  }],
  progress: { "g@2027-Q1": { rating: { items: reviews, value: 4.8, valueNote: "On Google Jan 20" }, count: { items: reviews, value: 158, valueNote: "On Google Jan 20" } } },
  comments: {}, awards: {}, payroll: {}, access: {}, access_history: [],
} as unknown as GoalsView;

afterEach(cleanup);

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.spyOn(goalsApi, "view").mockResolvedValue(view);
});

it("lists each review once, newest first, and starts a long comment short", async () => {
  render(<GoalsPage signInError="" />);
  fireEvent.click(await screen.findByRole("button", { name: /Google reviews.*158 of 250/s }));
  const sheet = within(await screen.findByRole("dialog"));
  const titles = () => sheet.getAllByText(/^5★ — /).map((e) => e.textContent);
  expect(titles()).toHaveLength(6);
  expect(titles()[0]).toContain("The bowls are great");
  expect(titles()[1]).toContain("Review 6");
  expect(sheet.getByText("4.8★ (keep 4.8★)")).toBeTruthy();
  fireEvent.click(sheet.getByText("Show more"));
  expect(sheet.getByText("Show less")).toBeTruthy();
  fireEvent.click(sheet.getByText("Show all 8"));
  expect(titles()).toHaveLength(8);
});

it("names the current month in the period filter", async () => {
  render(<GoalsPage signInError="" />);
  const period = within(await screen.findByRole("combobox", { name: "Period" }));
  expect(period.getAllByRole("option").map((o) => o.textContent)).toEqual(["January 2027 (Current)", "February 2027", "March 2027", "April 2027"]);
});
