/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin › User's two sections: You, the operator as their contact card shows them with the way to that card, and
 * Theme, the house's segmented control over this browser's theme.
 */

const state = vi.hoisted(() => ({
  theme: "light" as string,
  setTheme: vi.fn(),
  identity: {
    displayName: "Ada Example",
    description: "Head of AI",
    initials: "AE",
    cardPath: "/manage/contacts?list=list_main&contact=contact_card",
    ready: true,
  } as Record<string, unknown>,
}));

vi.mock("next-themes", () => ({ useTheme: () => ({ theme: state.theme, setTheme: state.setTheme }) }));
// The Gravatar switch as the real context gives it before the card is read: off (03ccf695e8, off by default).
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => state.identity,
  useOperatorGravatar: () => ({ on: false, setOn: async () => false }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import AdminUser from "@/pages/admin/AdminUser";

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/user"]}>
      <AdminUser />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.theme = "light";
  state.setTheme.mockReset();
  state.identity = { ...state.identity, ready: true };
});

afterEach(() => cleanup());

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

  it("chooses the theme with the segmented control, at once", () => {
    state.theme = "system";
    renderPage();
    const theme = screen.getByRole("region", { name: "Theme" });
    const choice = within(theme).getByRole("group", { name: "Theme" });
    expect(within(choice).getByRole("radio", { name: "System" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(choice).getByRole("radio", { name: "Dark" }));
    expect(state.setTheme).toHaveBeenCalledWith("dark");
  });
});
