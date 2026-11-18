/** @vitest-environment jsdom */

// Which side of the chat the tabs open on (Frank, 2026-11-18: "i would also like a new ability to put the preview tabs on
// the left, it should be an option - so you can flip sides"). It is the person's one setting for every chat: Chat
// settings › All chats › Display › Layout, kept on the instance's ui.prefs (`panels.side`) and in this browser for the
// first paint, followed live from another browser or an agent (the panels tool's `side` action). A phone shows the tabs
// as a tab of its own, so the setting is left out there. What the sides do to the chat is in chat-panels-collapse.test
// (the order), panels.test (the band) and thread-phone-bands.test (the narrow chat's band), and measured in a browser
// (dev-cards/gallery-panels-side).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    handlers,
    prefs: {} as Record<string, unknown>,
    mobile: false,
    gateway: {
      status: "connected",
      error: null,
      request: vi.fn(),
      on: (event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
        return () => handlers.delete(event);
      },
      onStatus: () => () => {},
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => fake.gateway,
  useGatewayStatus: () => ({ status: fake.gateway.status, error: null }),
}));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorTeamChatDisplay: () => ({ mode: "show", setMode: vi.fn(async () => true) }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => fake.mobile }));

import AllChatsDisplayPage from "@/components/chat-settings/all-chats/AllChatsDisplayPage";
import { PanelsSideSync } from "@/components/panels/PanelsSideSync";
import { SubagentInlineProvider } from "@/contexts/SubagentInlineContext";
import { clearUiPrefsCache } from "@/gateway/uiPrefsCache";
import type { GatewayClient } from "@/gateway/client";
import {
  DEFAULT_PANELS_SIDE,
  getPanelsSide,
  PANELS_SIDE_STORAGE_KEY,
  PANELS_SIDE_UNSENT_KEY,
  readPanelsSide,
  showPanelsSide,
} from "@/lib/panels-side";

const prefsWrites = () =>
  fake.gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set").map(([, params]) => params);

beforeEach(() => {
  window.localStorage.clear();
  clearUiPrefsCache(fake.gateway as unknown as GatewayClient);
  showPanelsSide("right");
  fake.prefs = {};
  fake.mobile = false;
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string) =>
    method === "ui.prefs.get" ? { ok: true, payload: { prefs: fake.prefs } } : { ok: true, payload: {} },
  );
});

afterEach(() => {
  cleanup();
  showPanelsSide("right");
});

function renderDisplay() {
  return render(
    <SubagentInlineProvider>
      <AllChatsDisplayPage sessionKey="agent:main:thread-1" readOnly={false} />
    </SubagentInlineProvider>,
  );
}

const row = () => screen.getByRole("region", { name: "Tabs beside the chat" });

describe("All chats › Display › Layout", () => {
  it("offers Right and Left for the tabs, Right chosen, which is where they have always opened", () => {
    renderDisplay();
    const side = within(row());
    expect(side.getAllByRole("radio").map((choice) => choice.textContent)).toEqual(["Right", "Left"]);
    expect(side.getByRole("radio", { name: "Right" })).toHaveAttribute("aria-checked", "true");
    expect(DEFAULT_PANELS_SIDE).toBe("right");
  });

  it("puts a choice on the layout at once, remembers it in this browser and keeps it on the instance", () => {
    renderDisplay();
    fireEvent.click(within(row()).getByRole("radio", { name: "Left" }));
    expect(getPanelsSide()).toBe("left");
    expect(within(row()).getByRole("radio", { name: "Left" })).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem(PANELS_SIDE_STORAGE_KEY)).toBe("left");
    expect(prefsWrites()).toEqual([expect.objectContaining({ prefs: { "panels.side": "left" } })]);

    // Right is where they always were: nothing left in this browser, but kept on the instance as a choice.
    fireEvent.click(within(row()).getByRole("radio", { name: "Right" }));
    expect(getPanelsSide()).toBe("right");
    expect(window.localStorage.getItem(PANELS_SIDE_STORAGE_KEY)).toBeNull();
    expect(prefsWrites().at(-1)).toEqual(expect.objectContaining({ prefs: { "panels.side": "right" } }));
  });

  it("is left out on a phone, where the tabs are a tab of their own beside Chat and have no side", () => {
    fake.mobile = true;
    renderDisplay();
    expect(screen.queryByRole("region", { name: "Tabs beside the chat" })).toBeNull();
    // The rest of the page is still there.
    expect(screen.getByRole("region", { name: "Text size" })).toBeInTheDocument();
  });
});

describe("the tab side on the instance", () => {
  it("reads any stored value as a side, Right for anything else", () => {
    expect(readPanelsSide("left")).toBe("left");
    for (const junk of ["top", "", null, undefined, 2, { side: "left" }]) expect(readPanelsSide(junk)).toBe("right");
  });

  it("takes the instance's side once connected, so a browser that never chose one follows the person", async () => {
    fake.prefs = { "panels.side": "left" };
    render(<PanelsSideSync />);
    await waitFor(() => expect(getPanelsSide()).toBe("left"));
    expect(window.localStorage.getItem(PANELS_SIDE_STORAGE_KEY)).toBe("left");
  });

  it("hands this browser's side to an instance that holds none, so an earlier choice is not lost", async () => {
    showPanelsSide("left");
    render(<PanelsSideSync />);
    await waitFor(() => expect(prefsWrites()).toEqual([expect.objectContaining({ prefs: { "panels.side": "left" } })]));
    expect(getPanelsSide()).toBe("left");
  });

  it("keeps a side the instance did not take as unsent, and forgets it once the instance takes one", async () => {
    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "ui.prefs.set" ? Promise.reject(new Error("Not connected")) : { ok: true, payload: { prefs: {} } },
    );
    renderDisplay();
    fireEvent.click(within(row()).getByRole("radio", { name: "Left" }));
    await waitFor(() => expect(prefsWrites()).toHaveLength(1));
    expect(window.localStorage.getItem(PANELS_SIDE_UNSENT_KEY)).toBe("left");

    fake.gateway.request.mockImplementation(async () => ({ ok: true, payload: {} }));
    fireEvent.click(within(row()).getByRole("radio", { name: "Right" }));
    await waitFor(() => expect(window.localStorage.getItem(PANELS_SIDE_UNSENT_KEY)).toBeNull());
  });

  it("sends a side this browser chose that the instance never took, instead of taking the instance's older one", async () => {
    fake.prefs = { "panels.side": "right" };
    showPanelsSide("left");
    window.localStorage.setItem(PANELS_SIDE_UNSENT_KEY, "left");
    render(<PanelsSideSync />);
    await waitFor(() => expect(prefsWrites()).toEqual([expect.objectContaining({ prefs: { "panels.side": "left" } })]));
    await waitFor(() => expect(window.localStorage.getItem(PANELS_SIDE_UNSENT_KEY)).toBeNull());
    expect(getPanelsSide()).toBe("left");
  });

  it("does not take a failed read for an instance with no choice, so it never sends over a choice it could not see", async () => {
    showPanelsSide("left");
    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "ui.prefs.get" ? { ok: false, error: { message: "unavailable" } } : { ok: true, payload: {} },
    );
    render(<PanelsSideSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    await act(async () => {});
    expect(prefsWrites()).toEqual([]);
    expect(getPanelsSide()).toBe("left");
  });

  it("leaves Right alone, and writes nothing, when neither side has chosen", async () => {
    render(<PanelsSideSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    await act(async () => {});
    expect(getPanelsSide()).toBe("right");
    expect(prefsWrites()).toEqual([]);
  });

  it("follows another browser's or an agent's change live, and not this tab's own echo", async () => {
    render(<PanelsSideSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    const updated = fake.handlers.get("ui.prefs.updated");
    // The panels tool writes with no source: every open browser takes it.
    act(() => updated?.({ prefs: { "panels.side": "left" } }));
    expect(getPanelsSide()).toBe("left");
    act(() => updated?.({ prefs: { "panels.side": "right" }, sourceId: "another-tab" }));
    expect(getPanelsSide()).toBe("right");
    // Another key's change leaves the side alone.
    act(() => updated?.({ prefs: { "chat.textSize": "large" }, sourceId: "another-tab" }));
    expect(getPanelsSide()).toBe("right");
  });

  it("keeps a side chosen while the instance's is still being read", async () => {
    let answer: (value: unknown) => void = () => {};
    fake.gateway.request.mockImplementation((method: string) =>
      method === "ui.prefs.get" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ ok: true, payload: {} }),
    );
    render(<PanelsSideSync />);
    act(() => showPanelsSide("left"));
    await act(async () => answer({ ok: true, payload: { prefs: { "panels.side": "right" } } }));
    expect(getPanelsSide()).toBe("left");
  });
});
