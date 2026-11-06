/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Cards in tabs (private-repo/1p/plans/panels/ phase 3, ruling 45): a card the agent put in
// a tab beside the chat stands in the transcript as one line pointing to it,
// and the tab draws the card with the chat's own mount.

const composer = vi.hoisted(() => ({ current: { sessionKey: "agent:main:aa:quiz", sendMessage: vi.fn() } }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatComposer: () => composer.current }));

const panelsApi = vi.hoisted(() => ({
  tabs: [] as Array<{ id: string; kind: string; title: string; source: { uiId?: string }; openedBy: string; openedAt: number }>,
  focus: vi.fn(),
  open: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({
    state: { tabs: panelsApi.tabs, activeTabId: panelsApi.tabs[0]?.id ?? null, rev: 1 },
    loaded: true,
    activeTab: null,
    open: panelsApi.open,
    focus: panelsApi.focus,
    close: vi.fn(),
    saveView: vi.fn(),
    fileSaved: vi.fn(),
  }),
}));

import { UiCardEntry, readShowTabId } from "@/components/ui-cards/chat/UiCardEntry";
import { onPanelsReveal } from "@/lib/panels-reveal";

const UI_ID = "ui_quiz00000000000001";
const tabResult = JSON.stringify({ uiId: UI_ID, status: "waiting", actions: [], final: ["answer"], tabId: "t2", message: "Card shown in a tab beside the chat." });

beforeEach(() => {
  panelsApi.tabs = [];
  panelsApi.focus.mockClear();
  panelsApi.open.mockClear();
});
afterEach(() => cleanup());

describe("a card in a tab, in the transcript", () => {
  it("reads the tab from the call's result, and nothing from a card in the chat", () => {
    expect(readShowTabId(tabResult)).toBe("t2");
    expect(readShowTabId(JSON.stringify({ uiId: UI_ID, status: "shown" }))).toBeNull();
    expect(readShowTabId("no card here")).toBeNull();
  });

  it("is one line naming the card, which brings its tab forward, with no card markers for the shell to wait on", () => {
    panelsApi.tabs = [{ id: "t2", kind: "card", title: "Capitals quiz", source: { uiId: UI_ID }, openedBy: "agent", openedAt: 1 }];
    const revealed = vi.fn();
    const off = onPanelsReveal("agent:main:aa:quiz", revealed);
    render(<UiCardEntry args={{ title: "Capitals" }} result={tabResult} isRunning={false} />);
    expect(screen.getByText("Capitals quiz")).toBeTruthy();
    expect(document.querySelector('[data-ui-cards="skeleton"]')).toBeNull();
    expect(document.querySelector('[data-ui-cards="mount"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(panelsApi.focus).toHaveBeenCalledWith("t2");
    expect(revealed).toHaveBeenCalledTimes(1);
    off();
  });

  it("opens the card's tab again when the person closed it", () => {
    render(<UiCardEntry args={{ title: "Capitals" }} result={tabResult} isRunning={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Open again" }));
    expect(panelsApi.open).toHaveBeenCalledWith({ kind: "card", title: "Capitals", source: { uiId: UI_ID } });
  });
});
