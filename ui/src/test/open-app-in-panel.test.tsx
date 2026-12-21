/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const panelsApi = vi.hoisted(() => ({
  tabs: [] as Array<{ id: string; kind: string; title: string; source: { appName?: string; query?: string } }>,
  open: vi.fn(async () => ({ ok: true }) as { ok: boolean; message?: string }),
  focus: vi.fn(),
}));
const choice = vi.hoisted(() => ({ view: { panel: "whole" } as { panel: "whole" } | { panel: "tab"; tab: string } }));
vi.mock("@/lib/app-panel-view", async (load) => ({
  ...(await load<typeof import("@/lib/app-panel-view")>()),
  loadArcAppPanelView: async () => choice.view,
}));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({ state: { tabs: panelsApi.tabs, activeTabId: null, rev: 1 }, open: panelsApi.open, focus: panelsApi.focus }),
}));

import { useOpenAppInPanel } from "@/components/apps/useOpenAppInPanel";
import { onPanelsReveal } from "@/lib/panels-reveal";

const KEY = "agent:main:chat:a";

beforeEach(() => {
  choice.view = { panel: "whole" };
  panelsApi.tabs = [];
  panelsApi.open.mockClear();
  panelsApi.open.mockImplementation(async () => ({ ok: true }));
  panelsApi.focus.mockClear();
});

/** Full map opens Live arc in the side panel beside the chat (A-1123-01; Frank, 23 Nov 2026, 21:34). */
describe("opening an app in the side panel", () => {
  it("opens the app's tab beside the chat and brings the tabs forward", async () => {
    const revealed = vi.fn();
    const stop = onPanelsReveal(KEY, revealed);
    const { result } = renderHook(() => useOpenAppInPanel(KEY));
    let opened = false;
    await act(async () => {
      opened = await result.current("arc-live", "Live arc");
    });
    stop();
    expect(opened).toBe(true);
    expect(panelsApi.open).toHaveBeenCalledWith({ kind: "app", title: "Live arc", source: { appName: "arc-live" }, fresh: true });
    expect(revealed).toHaveBeenCalledTimes(1);
  });

  it("focuses the app's tab when one is open already, rather than opening a second", async () => {
    panelsApi.tabs = [{ id: "t3", kind: "app", title: "Live arc", source: { appName: "arc-live" } }];
    const { result } = renderHook(() => useOpenAppInPanel(KEY));
    await act(async () => {
      await result.current("arc-live", "Live arc");
    });
    expect(panelsApi.focus).toHaveBeenCalledWith("t3");
    expect(panelsApi.open).not.toHaveBeenCalled();
  });

  it("answers no with no chat to open it beside, or when the runtime refuses the tab, so the caller falls back", async () => {
    const none = renderHook(() => useOpenAppInPanel(undefined));
    await expect(none.result.current("arc-live", "Live arc")).resolves.toBe(false);
    panelsApi.open.mockImplementation(async () => ({ ok: false, message: "no" }));
    const refused = renderHook(() => useOpenAppInPanel(KEY));
    let opened = true;
    await act(async () => {
      opened = await refused.result.current("arc-live", "Live arc");
    });
    expect(opened).toBe(false);
  });

  // Frank, 25 Nov 2026, 13:08: the whole app or one tab, "so people can decide with their agents".
  it("opens one tab alone when the person chose that, as a tab of its own beside the whole app", async () => {
    choice.view = { panel: "tab", tab: "decisions" };
    panelsApi.tabs = [{ id: "t3", kind: "app", title: "Live arc", source: { appName: "arc-live" } }];
    const { result } = renderHook(() => useOpenAppInPanel(KEY));
    await act(async () => {
      await result.current("arc-live", "Live arc");
    });
    expect(panelsApi.focus).not.toHaveBeenCalled();
    expect(panelsApi.open).toHaveBeenCalledWith({
      kind: "app",
      title: "Live arc: Decisions",
      source: { appName: "arc-live", query: "tab=decisions&single=1" },
      // A tab of its own: the runtime keeps one tab per app unless an open asks for a fresh one (panels/state.ts).
      fresh: true,
    });
  });

  it("opens a view chosen in the app menu as given, without reading the store it is being saved to", async () => {
    choice.view = { panel: "whole" };
    const { result } = renderHook(() => useOpenAppInPanel(KEY));
    await act(async () => {
      await result.current("arc-live", "Live arc", { panel: "tab", tab: "activity" });
    });
    expect(panelsApi.open).toHaveBeenCalledWith({
      kind: "app",
      title: "Live arc: Activity",
      source: { appName: "arc-live", query: "tab=activity&single=1" },
      fresh: true,
    });
  });
});
