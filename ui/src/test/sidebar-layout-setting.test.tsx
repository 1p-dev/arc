/** @vitest-environment jsdom */

// Compact Sidebar choice under Admin › User › Appearance: off by default (left icon ribbon active),
// synced via instance ui.prefs (`sidebar.layout`) and mirrored in localStorage (`aa:sidebarLayout`)
// for flash-free first paint and offline resilience.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    handlers,
    prefs: {} as Record<string, unknown>,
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
vi.mock("next-themes", () => ({ useTheme: () => ({ theme: "light", setTheme: vi.fn() }) }));

import { SidebarLayoutSync } from "@/components/sidebar/SidebarLayoutSync";
import type { GatewayClient } from "@/gateway/client";
import { clearUiPrefsCache } from "@/gateway/uiPrefsCache";
import { SIDEBAR_LAYOUT_SOURCE_ID } from "@/hooks/useSidebarLayout";
import {
  DEFAULT_SIDEBAR_LAYOUT,
  getSidebarLayout,
  readSidebarLayout,
  showSidebarLayout,
  SIDEBAR_LAYOUT_STORAGE_KEY,
  SIDEBAR_LAYOUT_UNSENT_KEY,
} from "@/lib/sidebar-layout";
import { UserThemeSection } from "@/pages/admin/user/UserThemeSection";

const prefsWrites = () =>
  fake.gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set").map(([, params]) => params);

beforeEach(() => {
  window.localStorage.clear();
  clearUiPrefsCache(fake.gateway as unknown as GatewayClient);
  showSidebarLayout("ribbon");
  fake.prefs = {};
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string) =>
    method === "ui.prefs.get" ? { ok: true, payload: { prefs: fake.prefs } } : { ok: true, payload: {} },
  );
});

afterEach(() => {
  cleanup();
  showSidebarLayout("ribbon");
});

const section = () => screen.getByRole("region", { name: "Appearance" });

describe("Admin › User › Appearance › Compact Sidebar", () => {
  it("defaults to off (ribbon active) with the exact label and help wording", () => {
    render(<UserThemeSection />);
    const appearance = within(section());
    const toggle = appearance.getByRole("switch", { name: "Compact Sidebar" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(
      appearance.getByText(
        "One column with the menu above your chats, instead of the bar of icons on the left. It applies in every browser you use.",
      ),
    ).toBeInTheDocument();
    expect(DEFAULT_SIDEBAR_LAYOUT).toBe("ribbon");
  });

  it("applies immediately, mirrors in localStorage, and persists to ui.prefs", () => {
    render(<UserThemeSection />);
    const toggle = within(section()).getByRole("switch", { name: "Compact Sidebar" });

    fireEvent.click(toggle);
    expect(getSidebarLayout()).toBe("compact");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem(SIDEBAR_LAYOUT_STORAGE_KEY)).toBe("compact");
    expect(prefsWrites()).toEqual([expect.objectContaining({ prefs: { "sidebar.layout": "compact" } })]);

    fireEvent.click(toggle);
    expect(getSidebarLayout()).toBe("ribbon");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(window.localStorage.getItem(SIDEBAR_LAYOUT_STORAGE_KEY)).toBeNull();
    expect(prefsWrites().at(-1)).toEqual(expect.objectContaining({ prefs: { "sidebar.layout": "ribbon" } }));
  });
});

describe("sidebar layout instance sync", () => {
  it("reads any stored value as a layout, ribbon for anything else", () => {
    expect(readSidebarLayout("compact")).toBe("compact");
    for (const junk of ["classic", "", null, undefined, 2, { layout: "compact" }]) {
      expect(readSidebarLayout(junk)).toBe("ribbon");
    }
  });

  it("adopts the instance value on connect so new browsers follow the person", async () => {
    fake.prefs = { "sidebar.layout": "compact" };
    render(<SidebarLayoutSync />);
    await waitFor(() => expect(getSidebarLayout()).toBe("compact"));
    expect(window.localStorage.getItem(SIDEBAR_LAYOUT_STORAGE_KEY)).toBe("compact");
  });

  it("migrates a local compact choice to an instance with no saved layout", async () => {
    showSidebarLayout("compact");
    render(<SidebarLayoutSync />);
    await waitFor(() => expect(prefsWrites()).toEqual([expect.objectContaining({ prefs: { "sidebar.layout": "compact" } })]));
    expect(getSidebarLayout()).toBe("compact");
  });

  it("tracks failed writes as unsent and flushes them on connect instead of overwriting with an older server value", async () => {
    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "ui.prefs.set" ? Promise.reject(new Error("Not connected")) : { ok: true, payload: { prefs: {} } },
    );
    const ui = render(<UserThemeSection />);
    fireEvent.click(within(section()).getByRole("switch", { name: "Compact Sidebar" }));
    await waitFor(() => expect(prefsWrites()).toHaveLength(1));
    expect(window.localStorage.getItem(SIDEBAR_LAYOUT_UNSENT_KEY)).toBe("compact");
    ui.unmount();

    fake.gateway.request.mockReset();
    fake.prefs = { "sidebar.layout": "ribbon" };
    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "ui.prefs.get" ? { ok: true, payload: { prefs: fake.prefs } } : { ok: true, payload: {} },
    );
    render(<SidebarLayoutSync />);
    await waitFor(() => expect(prefsWrites()).toEqual([expect.objectContaining({ prefs: { "sidebar.layout": "compact" } })]));
    await waitFor(() => expect(window.localStorage.getItem(SIDEBAR_LAYOUT_UNSENT_KEY)).toBeNull());
    expect(getSidebarLayout()).toBe("compact");
  });

  it("does not overwrite the server after a failed ui.prefs.get read", async () => {
    showSidebarLayout("compact");
    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "ui.prefs.get" ? { ok: false, error: { message: "unavailable" } } : { ok: true, payload: {} },
    );
    render(<SidebarLayoutSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    await act(async () => {});
    expect(prefsWrites()).toEqual([]);
    expect(getSidebarLayout()).toBe("compact");
  });

  it("follows ui.prefs.updated from other browsers and ignores its own echo", async () => {
    render(<SidebarLayoutSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    const updated = fake.handlers.get("ui.prefs.updated");

    act(() => updated?.({ prefs: { "sidebar.layout": "compact" }, sourceId: "another-tab" }));
    expect(getSidebarLayout()).toBe("compact");

    // Own echo is ignored.
    act(() => updated?.({ prefs: { "sidebar.layout": "ribbon" }, sourceId: SIDEBAR_LAYOUT_SOURCE_ID }));
    expect(getSidebarLayout()).toBe("compact");

    // Unrelated pref changes leave the layout alone.
    act(() => updated?.({ prefs: { "panels.side": "left" }, sourceId: "another-tab" }));
    expect(getSidebarLayout()).toBe("compact");

    // Another browser switching back to ribbon takes effect live.
    act(() => updated?.({ prefs: { "sidebar.layout": "ribbon" }, sourceId: "another-tab" }));
    expect(getSidebarLayout()).toBe("ribbon");
  });

  it("keeps a choice made while the initial read is still in flight", async () => {
    let answer: (value: unknown) => void = () => {};
    fake.gateway.request.mockImplementation((method: string) =>
      method === "ui.prefs.get" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ ok: true, payload: {} }),
    );
    render(<SidebarLayoutSync />);
    act(() => showSidebarLayout("compact"));
    await act(async () => answer({ ok: true, payload: { prefs: { "sidebar.layout": "ribbon" } } }));
    expect(getSidebarLayout()).toBe("compact");
  });
});
