// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { save } = vi.hoisted(() => ({ save: vi.fn(async (change: unknown) => (void change, { ok: true as const, message: "Saved." })) }));
vi.mock("@/app/automations/google-reviews/actions", () => ({ saveCreatorLookupAction: save }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { CreatorLookupEditor } from "@/app/automations/google-reviews/CreatorLookupEditor";

const common = { days: 21, stories_every: 1, posts_every: 3 };
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const button = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  save.mockClear();
});

describe("creator look-up settings", () => {
  it("saves only the side that changed, and an empty store field follows all stores", async () => {
    render(<CreatorLookupEditor name="Austin" common={common} own={{ days: 7 }} canShare />);
    expect(button().disabled).toBe(true);
    expect(field("Days between post checks, Austin only").placeholder).toBe("3");
    type("Days to look after the visit, Austin only", "");
    fireEvent.click(button());
    await waitFor(() => expect(save).toHaveBeenCalledWith({ common: undefined, own: {} }));
  });

  it("refuses numbers out of range and an empty shared one", () => {
    render(<CreatorLookupEditor name="Austin" common={common} own={{}} canShare />);
    for (const [label, value] of [["Days to look after the visit, all stores", ""], ["Days between story checks, Austin only", "8"]] as const) {
      const before = field(label).value;
      type(label, value);
      expect(button().disabled).toBe(true);
      type(label, before);
    }
  });

  it("shows the shared numbers without letting a store-limited person change them", () => {
    render(<CreatorLookupEditor name="Austin" common={common} own={{}} canShare={false} />);
    expect(field("Days to look after the visit, all stores").disabled).toBe(true);
    expect(field("Days to look after the visit, Austin only").disabled).toBe(false);
  });
});
