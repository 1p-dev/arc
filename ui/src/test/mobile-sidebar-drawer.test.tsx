/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import BottomTabBar from "@/components/mobile/BottomTabBar";
import MobileSidebarDrawer from "@/components/mobile/MobileSidebarDrawer";

vi.mock("@/hooks/use-haptic", () => ({
  useHaptic: () => vi.fn(),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn() }),
}));

vi.mock("@/components/Sidebar", () => ({
  default: ({
    presentation,
    onNavigate,
  }: {
    presentation?: string;
    onNavigate?: () => void;
  }) => (
    <nav
      aria-label="Shared sidebar"
      data-testid="shared-sidebar"
      data-presentation={presentation}
    >
      <button type="button" onClick={onNavigate}>
        Dashboard
      </button>
    </nav>
  ),
}));

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function MobileNavigationHarness() {
  const [open, setOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  return (
    <MemoryRouter>
      <button
        ref={menuButtonRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="mobile-navigation-drawer"
      >
        Menu
      </button>
      <BottomTabBar />
      <LocationProbe />
      <MobileSidebarDrawer
        open={open}
        onOpenChange={setOpen}
        triggerRef={menuButtonRef}
      />
    </MemoryRouter>
  );
}

function UnmatchedBottomRouteHarness() {
  return (
    <MemoryRouter initialEntries={["/agents"]}>
      <BottomTabBar />
    </MemoryRouter>
  );
}

describe("mobile sidebar drawer", () => {
  it("opens the shared main sidebar from the header Menu button", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    const bottomNavigation = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(
      within(bottomNavigation)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Chat", "Home", "Automation", "Settings"]);
    expect(menuButton).toHaveAttribute("aria-haspopup", "dialog");
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(menuButton).toHaveAttribute("aria-controls", "mobile-navigation-drawer");

    fireEvent.click(menuButton);

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    expect(drawer).toHaveAttribute("data-mobile-navigation-drawer");
    expect(drawer).toHaveAttribute("id", "mobile-navigation-drawer");
    expect(drawer).toHaveClass("left-0", "h-dvh", "w-[90vw]", "overscroll-contain");
    expect(screen.getByTestId("shared-sidebar")).toHaveAttribute(
      "data-presentation",
      "drawer",
    );
    const closeButton = screen.getByRole("button", { name: "Close navigation menu" });
    expect(closeButton).toHaveClass(
      "bg-white",
      "h-11",
      "text-slate-600",
      "w-11",
    );
    expect(closeButton.parentElement).toHaveClass("absolute", "right-2");
    expect(closeButton.parentElement).toHaveStyle({
      top: "calc(env(safe-area-inset-top, 0px) + 0.5rem)",
    });
    await waitFor(() => {
      expect(closeButton).toHaveFocus();
    });
  });

  it("closes after shared-sidebar navigation and restores focus to Menu", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    fireEvent.click(await screen.findByRole("button", { name: "Dashboard" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveAttribute("aria-expanded", "false");
      expect(menuButton).toHaveFocus();
    });
  });

  it("routes the fourth bottom tab to Settings", () => {
    render(<MobileNavigationHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));

    expect(screen.getByTestId("location")).toHaveTextContent("/settings");
  });

  it("does not mark Chat active on routes outside the four bottom tabs", () => {
    render(<UnmatchedBottomRouteHarness />);

    expect(screen.queryByRole("button", { current: "page" })).not.toBeInTheDocument();
  });

  it("closes on Escape and returns focus to Menu", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    await screen.findByRole("dialog", { name: "Navigation menu" });
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveFocus();
    });
  });

  it("closes when the backdrop is pressed", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    const layer = drawer.closest("[data-easy-modal-layer]");
    const backdrop = layer?.firstElementChild;
    expect(backdrop).not.toBeNull();

    fireEvent.pointerDown(backdrop as Element);

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveAttribute("aria-expanded", "false");
      expect(menuButton).toHaveFocus();
    });
  });
});
