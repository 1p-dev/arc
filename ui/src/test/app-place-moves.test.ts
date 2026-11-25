import { describe, expect, it, vi } from "vitest";
import { appPageAt, currentPlace, goInMainWindow, openAppWindow } from "@/components/apps/app-place-moves";
import { appAddress, isAppProjectId } from "@/lib/app-routes";

const LIVE = appAddress("arc-live");
const P = "aaaaaaaa-0000-4000-8000-00000000000a";

/** The app menu's moves between an app's places (Frank, 25 Nov 2026, 15:00): one place at a time, never two. */
describe("moving an app between its places", () => {
  it("names the place the app is in", () => {
    expect(currentPlace("panel")).toBe("panel");
    expect(currentPlace("page")).toBe("page");
    expect(currentPlace("window")).toBe("window");
  });

  it("opens its own window at the view it shows, on its chat, as a popup the window can hand opens back from", () => {
    const open = vi.fn(() => ({}) as Window);
    expect(openAppWindow(LIVE, "tab=decisions", "agent:main:main", { open } as unknown as Window)).toBe(true);
    expect(open).toHaveBeenCalledWith("/apps/window/arc/arc-live/?tab=decisions&Chat=agent%3Amain%3Amain", "_blank", "popup,width=1200,height=800");
    expect(openAppWindow(LIVE, "", null, { open: () => null } as unknown as Window)).toBe(false);
    expect(openAppWindow(appAddress("../admin"), "", null, { open } as unknown as Window)).toBe(false);
  });

  it("goes to the app's page at its view, and nowhere for a name that is not an app's", () => {
    expect(appPageAt(LIVE, "chat=agent%3Amain%3Amain")).toBe("/apps/arc/arc-live?chat=agent%3Amain%3Amain");
    expect(appPageAt(LIVE, "")).toBe("/apps/arc/arc-live");
    expect(appPageAt(appAddress("Arc-Live"), "")).toBeNull();
  });

  it("keeps a project's app at its own project's page and window, and nowhere for a project id that is not one (A-1126-04)", () => {
    const mine = appAddress("standup", P);
    expect(appPageAt(mine, "tab=x")).toBe(`/apps/project/${P}/standup?tab=x`);
    const open = vi.fn(() => ({}) as Window);
    expect(openAppWindow(mine, "", "agent:main:main", { open } as unknown as Window)).toBe(true);
    expect(open).toHaveBeenCalledWith(`/apps/window/project/${P}/standup/?Chat=agent%3Amain%3Amain`, "_blank", "popup,width=1200,height=800");
    for (const projectId of ["p1", "../x", P.toUpperCase(), `${P}/x`]) {
      expect([projectId, appPageAt(appAddress("standup", projectId), "")]).toEqual([projectId, null]);
      expect([projectId, openAppWindow(appAddress("standup", projectId), "", null, { open } as unknown as Window)]).toEqual([projectId, false]);
    }
    expect(appAddress("standup", null)).toEqual({ source: "arc", name: "standup" });
    expect([isAppProjectId(P), isAppProjectId("proj-a"), isAppProjectId(7)]).toEqual([true, false, false]);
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
