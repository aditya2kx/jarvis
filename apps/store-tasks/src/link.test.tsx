import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";
import { App, NEXT_KEY, takeSignIn, takeTarget } from "./App";

describe("a link to a store's day and list", () => {
  beforeEach(() => {
    localStorage.clear();
    history.replaceState(null, "", "/");
  });

  it("is read once and leaves the store for the app to pick up", () => {
    history.replaceState(null, "", "/?store=houston&date=2026-12-26&shift=opening");
    expect(takeTarget()).toEqual({ date: "2026-12-26", shift: "opening" });
    expect(location.search).toBe("?store=houston");
    expect(takeTarget()).toEqual({ date: null, shift: null });
    history.replaceState(null, "", "/?date=nonsense");
    expect(takeTarget().date).toBeNull();
  });

  it("is still there after Google sign-in", async () => {
    vi.spyOn(api, "bootstrap").mockRejectedValue(new ApiError("sign in", 401));
    history.replaceState(null, "", "/?store=houston&date=2026-12-26&shift=opening");
    render(<App signInError="" link={takeTarget()} />);
    const button = await screen.findByText("Sign in with Google");
    button.addEventListener("click", (e) => e.preventDefault());
    fireEvent.click(button);
    expect(localStorage.getItem(NEXT_KEY)).toBe("/?store=houston&date=2026-12-26&shift=opening");

    history.replaceState(null, "", "/#signin=token");
    const replace = vi.fn();
    vi.stubGlobal("location", { ...location, hash: "#signin=token", pathname: "/", search: "", replace });
    takeSignIn();
    expect(replace).toHaveBeenCalledWith("/?store=houston&date=2026-12-26&shift=opening");
    vi.unstubAllGlobals();
  });
});
