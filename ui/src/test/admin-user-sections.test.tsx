/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin › User's two sections: You, the operator as their contact card shows them with the way to that card, and
 * Appearance, holding this browser's Theme segmented control and the synced Compact Sidebar switch.
 */

const state = vi.hoisted(() => {
  const request = vi.fn(async () => ({ ok: true, payload: {} }));
  const gateway = {
    status: "connected",
    error: null,
    request,
    on: () => () => {},
    onStatus: () => () => {},
  };
  return {
    theme: "light" as string,
    setTheme: vi.fn(),
    request,
    gateway,
    identity: {
      displayName: "Ada Example",
      description: "Head of AI",
      initials: "AE",
      cardPath: "/manage/contacts?list=list_main&contact=contact_card",
      ready: true,
    } as Record<string, unknown>,
  };
});

vi.mock("next-themes", () => ({ useTheme: () => ({ theme: state.theme, setTheme: state.setTheme }) }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
// The Gravatar switch as the real context gives it before the card is read: off (03ccf695e8, off by default).
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => state.identity,
  useOperatorGravatar: () => ({ on: false, setOn: async () => false }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import AdminUser from "@/pages/admin/AdminUser";
import { getSidebarLayout, showSidebarLayout } from "@/lib/sidebar-layout";

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/user"]}>
      <AdminUser />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  showSidebarLayout("ribbon");
  state.theme = "light";
  state.setTheme.mockReset();
  state.request.mockReset();
  state.request.mockResolvedValue({ ok: true, payload: {} });
  state.identity = { ...state.identity, ready: true };
});

afterEach(() => {
  showSidebarLayout("ribbon");
  cleanup();
});

describe("Admin › User", () => {
  it("shows the operator as their card does, with a button to the card", () => {
    renderPage();
    const you = screen.getByRole("region", { name: "You" });
    expect(within(you).getByText("Ada Example")).toBeTruthy();
    expect(within(you).getByText("Head of AI")).toBeTruthy();
    expect(within(you).getByText("AE")).toBeTruthy();
    expect(within(you).getByRole("link", { name: "Open your contact card" })).toHaveAttribute(
      "href",
      "/manage/contacts?list=list_main&contact=contact_card",
    );
  });

  it("holds the row's shape while the card is read, with no name in it", () => {
    state.identity = { ...state.identity, ready: false, displayName: "Player One" };
    renderPage();
    const you = screen.getByRole("region", { name: "You" });
    expect(within(you).queryByText("Player One")).toBeNull();
    expect(within(you).getByLabelText("Reading your contact card")).toHaveAttribute("aria-busy", "true");
  });

  it("chooses the theme and toggles Compact Sidebar under Appearance, at once", () => {
    state.theme = "system";
    renderPage();
    const appearance = screen.getByRole("region", { name: "Appearance" });
    const choice = within(appearance).getByRole("group", { name: "Theme" });
    expect(within(choice).getByRole("radio", { name: "System" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(choice).getByRole("radio", { name: "Dark" }));
    expect(state.setTheme).toHaveBeenCalledWith("dark");

    const toggle = within(appearance).getByRole("switch", { name: "Compact Sidebar" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(getSidebarLayout()).toBe("compact");
    expect(state.request).toHaveBeenCalledWith(
      "ui.prefs.set",
      expect.objectContaining({ prefs: { "sidebar.layout": "compact" } }),
    );
  });
});
