import { describe, expect, it, vi } from "vitest";
import { appPageAt, currentPlace, goInMainWindow, openAppWindow } from "@/components/apps/app-place-moves";

/** The app menu's moves between an app's places (Frank, 25 Nov 2026, 15:00): one place at a time, never two. */
describe("moving an app between its places", () => {
  it("names the place the app is in", () => {
    expect(currentPlace("panel")).toBe("panel");
    expect(currentPlace("page")).toBe("page");
    expect(currentPlace("window")).toBe("window");
  });

  it("opens its own window at the view it shows, on its chat, as a popup the window can hand opens back from", () => {
    const open = vi.fn(() => ({}) as Window);
    expect(openAppWindow("arc-live", "tab=decisions", "agent:main:main", { open } as unknown as Window)).toBe(true);
    expect(open).toHaveBeenCalledWith("/apps/window/arc/arc-live/?tab=decisions&Chat=agent%3Amain%3Amain", "_blank", "popup,width=1200,height=800");
    expect(openAppWindow("arc-live", "", null, { open: () => null } as unknown as Window)).toBe(false);
    expect(openAppWindow("../admin", "", null, { open } as unknown as Window)).toBe(false);
  });

  it("goes to the app's page at its view, and nowhere for a name that is not an app's", () => {
    expect(appPageAt("arc-live", "chat=agent%3Amain%3Amain")).toBe("/apps/arc/arc-live?chat=agent%3Amain%3Amain");
    expect(appPageAt("arc-live", "")).toBe("/apps/arc/arc-live");
    expect(appPageAt("Arc-Live", "")).toBeNull();
  });

  it("goes there in this window from a page or a tab, and from a window in the Arc window that opened it, which then is left", () => {
    const navigate = vi.fn();
    goInMainWindow("/apps/arc/arc-live", "panel", navigate);
    expect(navigate).toHaveBeenCalledWith("/apps/arc/arc-live");

    const opener = { closed: false, location: { origin: "https://arc.example", assign: vi.fn() }, focus: vi.fn() };
    const win = { opener, location: { origin: "https://arc.example" }, open: vi.fn(), close: vi.fn() };
    goInMainWindow("/chat/x", "window", navigate, win as unknown as Window);
    expect(opener.location.assign).toHaveBeenCalledWith("/chat/x");
    expect(win.close).toHaveBeenCalled();
    expect(win.open).not.toHaveBeenCalled();
  });

  it("opens Arc in a new tab from a window with no Arc window behind it, or another origin's", () => {
    for (const opener of [null, { closed: true }, { closed: false, location: { origin: "https://evil.example" } }]) {
      const win = { opener, location: { origin: "https://arc.example" }, open: vi.fn(), close: vi.fn() };
      goInMainWindow("/apps/arc/arc-live", "window", vi.fn(), win as unknown as Window);
      expect(win.open, JSON.stringify(opener)).toHaveBeenCalledWith("/apps/arc/arc-live", "_blank");
      expect(win.close).toHaveBeenCalled();
    }
  });
});
