/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  opens: { chats: {} } as { all?: string; chats: Record<string, string> },
  sidebar: false,
  panelOpens: true,
}));
const openAppInPanel = vi.hoisted(() => vi.fn(async () => state.panelOpens));
vi.mock("@/lib/app-panel-view", async (load) => ({
  ...(await load<typeof import("@/lib/app-panel-view")>()),
  loadFullMapOpens: async () => state.opens,
}));
vi.mock("@/contexts/PresentationContext", () => ({ usePresentation: () => ({ sidebar: state.sidebar }) }));
vi.mock("@/components/apps/useOpenAppInPanel", () => ({ useOpenAppInPanel: () => openAppInPanel }));

import { useOpenFullMap } from "@/components/apps/useOpenFullMap";

const CHAT = "agent:main:main";
let opened: Array<[string | URL | undefined, string | undefined, string | undefined]>;

beforeEach(() => {
  state.opens = { chats: {} };
  state.sidebar = false;
  state.panelOpens = true;
  openAppInPanel.mockClear();
  opened = [];
  vi.spyOn(window, "open").mockImplementation((url, target, features) => {
    opened.push([url, target, features]);
    return null;
  });
});
afterEach(() => vi.restoreAllMocks());

async function fullMap(sessionKey: string | undefined) {
  const { result } = renderHook(() => useOpenFullMap(sessionKey));
  let where = "";
  await act(async () => {
    where = await result.current();
  });
  return where;
}

/**
 * Open full map (Frank, 25 Nov 2026, 14:48): "it should open in preview pane", with a setting for where. It never
 * becomes a page in this window: where the pane cannot take it, a pop-out window does.
 */
describe("Open full map", () => {
  it("opens Live arc in the preview pane beside the chat, by default", async () => {
    expect(await fullMap(CHAT)).toBe("panel");
    expect(openAppInPanel).toHaveBeenCalledWith("arc-live", "Live arc");
    expect(opened).toEqual([]);
  });

  it.each([
    ["no chat on screen", undefined, false, true],
    ["the runtime refused the tab", CHAT, false, false],
    ["the Sidekick panel, which draws no tabs beside its chat", CHAT, true, true],
  ])("opens a pop-out window when the pane cannot take it: %s", async (_why, chat, sidebar, panelOpens) => {
    state.sidebar = sidebar;
    state.panelOpens = panelOpens;
    expect(await fullMap(chat)).toBe("window");
    expect(String(opened[0]?.[0])).toMatch(/^\/apps\/window\/arc\/arc-live/);
    expect(opened[0]?.[2]).toContain("popup");
  });

  it("opens where the person chose for every chat, and a chat's own choice over it", async () => {
    state.opens = { all: "window", chats: {} };
    expect(await fullMap(CHAT)).toBe("window");
    expect(openAppInPanel).not.toHaveBeenCalled();
    expect(String(opened[0]?.[0])).toBe(`/apps/window/arc/arc-live/?chat=${encodeURIComponent(CHAT)}&Chat=${encodeURIComponent(CHAT)}`);
    opened = [];
    state.opens = { all: "window", chats: { [CHAT]: "browser" } };
    expect(await fullMap(CHAT)).toBe("browser");
    expect(opened[0]).toEqual([`/apps/arc/arc-live?chat=${encodeURIComponent(CHAT)}`, "_blank", "noopener"]);
    state.opens = { all: "browser", chats: { [CHAT]: "panel" } };
    expect(await fullMap(CHAT)).toBe("panel");
  });
});
